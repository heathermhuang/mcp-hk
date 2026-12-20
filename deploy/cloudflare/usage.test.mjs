import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {UsageStore,clientKey,describeRequest,inspectResponse,meterResponse,LIMITS} from './usage.ts';
const now = Date.UTC(2026,9,17,10,0,10), rid='e34a14f5c386e36b39bdbcadfa1dda15';
function store(){const db=new DatabaseSync(':memory:');const sql={exec(query,...values){const statement=db.prepare(query);return /^SELECT/i.test(query)?statement.all(...values):(statement.run(...values),[]);}};return {db,sql,usage:new UsageStore(sql)};}
const op={protocol:'mcp',operation:'hk_resource_query',resource:rid,dataset:'',sourceCalls:0};
test('global durable quota rejects the 61st request and resets at the actual minute',()=>{
  const {usage}=store();for(let i=0;i<60;i++)assert.equal(usage.quota('daily-hash',0,now).allowed,true);
  assert.equal(usage.quota('daily-hash',0,now,false).allowed,false);
  const denied=usage.quota('daily-hash',0,now);assert.equal(denied.allowed,false);assert.equal(denied.retryAfter,50);
  assert.equal(usage.quota('daily-hash',0,now+50000).allowed,true);
  assert.equal(usage.quota('other-hash',0,now).allowed,true);
  for(let i=0;i<100;i++)assert.equal(usage.quota('preview-only',0,now,false).allowed,true);
  assert.equal(usage.quota('preview-only',0,now).remaining,59);
});
test('shared daily source/request budgets cannot be bypassed by changing client key',()=>{
  const {db,usage}=store(),day=Math.floor(now/86400000);
  db.prepare('INSERT INTO daily VALUES (?,?,?)').run(day,10,10000);
  assert.equal(usage.quota('new-client',1,now).scope,'shared_daily_budget');
  assert.equal(usage.quota('new-client',0,now).allowed,true);
  db.prepare('UPDATE daily SET calls=50000 WHERE day=?').run(day);
  assert.equal(usage.quota('another-client',0,now).allowed,false);
});
test('client quota keys are secret-dependent, daily HMAC values without the IP',async()=>{
  const a=await clientKey('203.0.113.3','test-secret',now);
  assert.match(a,/^[a-f0-9]{64}$/);assert.notEqual(a,await clientKey('203.0.113.3','other-secret',now));
  assert.notEqual(a,await clientKey('203.0.113.3','test-secret',now+86400000));
});
test('request dimensions omit search text, coordinates, arbitrary tool names and extra arguments',()=>{
  const body=new TextEncoder().encode(JSON.stringify({method:'tools/call',params:{name:'hk_resource_query',arguments:{resourceId:rid,q:'private query',lat:22.3}}}));
  assert.deepEqual(describeRequest(new Request('https://mcp.hk/mcp'),body),op);
  assert.doesNotMatch(JSON.stringify(describeRequest(new Request('https://mcp.hk/api/v1/addresses/search?q=private-query&lat=22.3'))),/private|22\.3/);
  assert.equal(describeRequest(new Request('https://mcp.hk/mcp'),new TextEncoder().encode('{"method":"tools/call","params":{"name":"a-secret"}}')).operation,'unclassified_tool');
});
test('MCP tool errors are errors despite HTTP 200, and returned counts never use dataset total',()=>{
  assert.equal(inspectResponse('data: '+JSON.stringify({result:{isError:true,content:[{text:'sensitive error'}]}})+'\n\n',op,200).outcome,'error');
  assert.equal(inspectResponse(': keepalive\n\nevent: message\ndata: {"method":"notifications/progress","params":{"progress":1}}\n\nevent: message\ndata: {"result":{"isError":true}}\n\n',op,200).outcome,'error');
  const payload={resource:{id:rid,datasetId:'ff-fortune-schedule2'},data:{items:[{eta:'12:00'},{eta:'12:10'}]},meta:{total:10000}};
  const result=inspectResponse(JSON.stringify({result:{structuredContent:payload}}),op,200);
  assert.equal(result.items,2);assert.equal(result.op.dataset,'ff-fortune-schedule2');
  assert.equal(inspectResponse(JSON.stringify({result:{structuredContent:{data:{items:[]},provenance:[{sourceId:'restaurants'}]}}}),op,200).op.dataset,'restaurants');
});
test('stream accounting preserves UTF-8 payload and counts exact observed body bytes',async()=>{
  const bytes=new TextEncoder().encode(JSON.stringify({result:{structuredContent:{data:{items:[{name:'港產🚢'}]}}}}));let saved;
  const stream=new ReadableStream({start(c){c.enqueue(bytes.slice(0,50));c.enqueue(bytes.slice(50));c.close();}});
  const metered=meterResponse(new Response(stream),op,42,Date.now(),(...args)=>{saved=args;});
  assert.deepEqual(new Uint8Array(await metered.response.arrayBuffer()),bytes);await metered.done;
  assert.equal(saved[4],bytes.length);assert.equal(saved[3],42);assert.equal(saved[5],1);
});
test('large/unknown responses and cancellations do not invent returned-item counts',async()=>{
  let saved;const bytes=new Uint8Array(300000);
  const a=meterResponse(new Response(bytes),op,0,Date.now(),(...args)=>{saved=args;});await a.response.arrayBuffer();await a.done;
  assert.equal(saved[4],300000);assert.equal(saved[5],null);assert.equal(saved[2],'uninspected');
  const b=meterResponse(new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(5));}})),op,0,Date.now(),(...args)=>{saved=args;});
  const reader=b.response.body.getReader();await reader.read();await reader.cancel();await b.done;assert.equal(saved[2],'cancelled');assert.equal(saved[5],null);
});
test('aggregate retention, restart persistence, byte totals and throttles are reportable without identities',()=>{
  const {db,sql,usage}=store();usage.record(op,200,'error',42,100,0,12,now);usage.record(op,429,'rate_limited',10,30,0,2,now);
  usage.record(op,200,'ok',10,50,2,3,now-91*86400000);
  const report=new UsageStore(sql).report(90,now);assert.equal(report.totals.requests,2);assert.equal(report.totals.response_bytes,130);
  assert.equal(report.rows.length,2);assert.equal(db.prepare('SELECT count(*) n FROM usage_daily').get().n,2);
  assert.doesNotMatch(JSON.stringify(report.rows),/private-query|203\.0\.113|test-secret/);
  assert.equal(report.limits.perMinute,LIMITS.perMinute);
});

test('SeeHouse operations retain only bounded names and count returned rows, never coverage totals',()=>{
  for(const name of ['hk_property_search','hk_property_building','hk_property_price_history','hk_property_coverage']){
    const body=new TextEncoder().encode(JSON.stringify({method:'tools/call',params:{name,arguments:{q:'private query',buildingId:'private-id'}}}));
    const described=describeRequest(new Request('https://mcp.hk/mcp'),body);
    assert.equal(described.operation,name);assert.doesNotMatch(JSON.stringify(described),/private/);
  }
  assert.equal(describeRequest(new Request('https://mcp.hk/api/v1/properties/building?buildingId=private-id')).operation,'properties');
  for(const key of ['candidates','listings','events']){
    const result=inspectResponse(JSON.stringify({data:{[key]:[{},{}]},meta:{total:999},provenance:[{sourceId:'seehouse'}]}),{...op,protocol:'http'},200);
    assert.equal(result.items,2);assert.equal(result.op.dataset,'seehouse');
  }
});

test('racing counts returned result rows rather than coverage denominators',()=>{
 const op={protocol:'http',operation:'racing',dataset:'racing',resource:'',sourceCalls:0};
 assert.equal(inspectResponse(JSON.stringify({data:{results:[{},{}]},coverage:{resultRows:100000}}),op,200).items,2);
});

test('public usage exposes only aggregate results and ranks tools over completed days', () => {
  const {usage} = store();
  const day = 86_400_000;
  const record = (operation, outcome, when, protocol = 'mcp') => usage.record(
    {protocol, operation, resource: rid, dataset: 'private-dimension', sourceCalls: 0},
    outcome === 'rate_limited' ? 429 : 200, outcome, 42, 100, 1, 4, when,
  );
  for (const outcome of ['ok', 'ok', 'error', 'rate_limited', 'uninspected', 'cancelled']) {
    record('hk_resource_query', outcome, now - day);
  }
  for (let i = 0; i < 5; i++) record('search_datasets', 'ok', now - 8 * day);
  for (let i = 0; i < 4; i++) record('hk_restaurant_search', 'ok', now - day);
  for (let i = 0; i < 8; i++) record('hk_restaurant_search', 'ok', now);
  record('ping', 'ok', now - 2 * day);
  record('initialize', 'ok', now - day);
  record('unknown-custom-name', 'ok', now - day);
  record('hk_resource_query', 'ok', now - day, 'http');
  record('hk_resource_query', 'ok', now - 31 * day);

  const report = usage.publicReport(now);
  const dateAt = offset => new Date(now - offset * day).toISOString().slice(0, 10);
  assert.equal(report.days.length, 31);
  assert.equal(report.days[0].date, dateAt(30));
  assert.deepEqual(report.days.at(-1), {date: dateAt(0), mcpRequests: 8, calls: 8, ok: 8, failed: 0, unconfirmed: 0});
  assert.deepEqual(report.days.at(-2), {date: dateAt(1), mcpRequests: 12, calls: 10, ok: 6, failed: 2, unconfirmed: 2});
  assert.deepEqual(report.days.at(-3), {date: dateAt(2), mcpRequests: 1, calls: 0, ok: 0, failed: 0, unconfirmed: 0});
  assert.deepEqual(report.days.at(-4), {date: dateAt(3), mcpRequests: null, calls: null, ok: null, failed: null, unconfirmed: null});
  assert.deepEqual(report.topTools[7], [{name: 'hk_resource_query', calls: 6}]);
  assert.deepEqual(report.topTools[30], [{name: 'hk_resource_query', calls: 6}, {name: 'search_datasets', calls: 5}]);
  assert.doesNotMatch(JSON.stringify(report), /private-dimension|unknown-custom-name|initialize|request_bytes|item_count|response_bytes|duration_ms|e34a14f5/);

  const afterMidnight = usage.publicReport(Date.UTC(2026, 9, 18));
  assert.equal(afterMidnight.days.at(-1).calls, null);
  assert.deepEqual(afterMidnight.topTools[7][0], {name: 'hk_restaurant_search', calls: 12});
});

test('private errors and HTTP families are bounded and omit raw queries',()=>{
 for(const [code,category] of Object.entries({RESOURCE_NOT_FOUND:'resource_not_found',UNKNOWN_FIELD:'unknown_field',SCHEMA_DRIFT:'schema_drift',INVALID_FILTER:'invalid_filter',RESOURCE_VERSION_CHANGED:'version_changed',ARBITRARY_PRIVATE:'error'})){
  const result=inspectResponse(JSON.stringify({result:{isError:true,content:[{text:code+': private'}]}}),op,200);
  assert.equal(result.category,category);assert.equal(result.outcome,'error');
  assert.doesNotMatch(JSON.stringify(result),/private/i);
 }
 assert.equal(describeRequest(new Request('https://mcp.hk/api/v1/transport/journeys?q=secret')).operation,'transport');
 assert.equal(describeRequest(new Request('https://mcp.hk/api/v1/secret')).operation,'other_api');
});

test('protocol setup, unclassified throttles and unknown tools never count as registered attempts',()=>{
  const {usage,db}=store();
  for(const [operation,outcome] of [['ping','ok'],['initialize','ok'],['tools/list','ok'],['other','rate_limited'],['other','ok'],['unclassified_tool','error'],['hk_resource_query','error']]){
    usage.record({operation,protocol:'mcp',dataset:'',resource:'',sourceCalls:0},200,outcome,0,0,null,1);
  }
  assert.deepEqual(usage.mcpTraffic(7),{registeredToolAttempts:1,unknownToolAttempts:1,setupAndPing:3,other:1,unclassifiedThrottles:1});
  db.close();
});
