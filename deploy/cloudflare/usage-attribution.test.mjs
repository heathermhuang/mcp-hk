import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {AttributionStore, requestAttribution} from './usage-attribution.ts';
import {describeRequest, inspectResponse} from './usage.ts';
import tools from './mcp-tool-names.json' with {type: 'json'};

const secret = 'test-only-attribution-key';
const request = headers => new Request('https://mcp.hk/mcp', {headers});
const day = 86_400_000;
const now = Date.UTC(2026, 10, 25, 3);
const installationId = randomUUID();

function marker(timestamp) {
  const issued = String(Math.floor(timestamp / 1000));
  return issued + '.' + createHmac('sha256', secret).update('mcp.hk:usage-test:v1:' + issued).digest('hex');
}

function sqlite() {
  const db = new DatabaseSync(':memory:');
  const sql = {exec(query, ...bindings) {
    const statement = db.prepare(query);
    if (!query.trimStart().startsWith('SELECT')) return statement.run(...bindings);
    return {toArray: () => statement.all(...bindings), one: () => statement.get(...bindings)};
  }};
  return {db, store: new AttributionStore(sql)};
}

test('registered tool names map exactly and arbitrary labels stay unclassified', () => {
  assert.equal(new Set(tools).size, tools.length);
  for (const name of [...tools, 'user-supplied-label']) {
    const body = Buffer.from(JSON.stringify({method:'tools/call',params:{name,arguments:{query:'private phrase'}}}));
    const op = describeRequest(request({}),body);
    assert.equal(op.operation,tools.includes(name) ? name : 'unclassified_tool');
    assert.doesNotMatch(JSON.stringify(op),/private phrase|user-supplied-label/);
  }
});

test('test attribution requires a fresh signature, and opt-out suppresses identity', async () => {
  const headers = {'X-Mcp-Usage-Test':marker(now), 'X-Mcp-Usage-Installation':installationId, 'User-Agent':'codex-cli'};
  const {excludedHash,...testFacts}=await requestAttribution(request(headers),secret,now);
  assert.match(excludedHash,/^[a-f0-9]{64}$/);
  assert.deepEqual(testFacts,
    {traffic:'operator_test',client:'codex',evidence:'user_agent',installation:null});
  const expired = await requestAttribution(request({...headers,'X-Mcp-Usage-Test':marker(now-301_000)}),secret,now);
  assert.equal(expired.traffic,'unmarked');
  assert.equal(expired.installation,null);
  assert.equal(expired.excludedHash,excludedHash);
  assert.equal((await requestAttribution(request(headers),'wrong secret',now)).traffic,'unmarked');
  for (const privacy of [{DNT:'1'},{'Sec-GPC':'1'},{Cookie:'__Host-mhk_analytics=off'},{'X-Mcp-Analytics-Opt-Out':'1'}]) {
    const optOut = await requestAttribution(request({...headers,'X-Mcp-Usage-Test':'1',...privacy}),secret,now);
    assert.deepEqual(optOut,{traffic:'privacy_opt_out',client:'unknown',evidence:'none',installation:null});
  }
});

test('private store reports marked traffic and returning opt-in installations without exposing hashes', async () => {
  const {db,store} = sqlite();
  const optIn = await requestAttribution(request({'X-Mcp-Usage-Installation':installationId,'X-Mcp-Usage-Client':'claude-code'}),secret,now);
  store.record('mcp','hk_property_building',optIn,'not_found',now-2*day);
  store.record('mcp','hk_property_building',optIn,'empty_result',now);
  store.record('mcp','hk_property_building',{...optIn,traffic:'operator_test',installation:null},'invalid_query',now);
  store.record('http','property_building',{...optIn,traffic:'privacy_opt_out',installation:null},'provider_timeout',now);
  const report = store.report(7,now);
  assert.equal(report.clientTraffic.find(row=>row.protocol==='mcp' && row.traffic==='unmarked' && row.client==='claude-code').calls,2);
  assert.equal(report.installations.distinct,1);
  assert.equal(report.installations.returning,1);
  assert.equal(report.installations.linkedCalls,2);
  assert.equal(store.report(1,now).installations.returning,0);
  assert.deepEqual(new Set(report.traffic.map(item=>item.traffic)),new Set(['unmarked','operator_test','privacy_opt_out']));
  assert.doesNotMatch(JSON.stringify(report),new RegExp(installationId+'|'+optIn.installation+'|'+secret));
  store.cleanup(now+31*day);
  assert.equal(db.prepare('SELECT count(*) AS n FROM usage_installations').get().n,0);
  assert.equal(store.report(30,now+31*day).traffic.length,0);
  db.close();
});

test('property measurement separates malformed IDs, missing buildings, provider errors and empty results', () => {
  const op = {protocol:'mcp',operation:'hk_property_building',resource:'',dataset:'',sourceCalls:0};
  const toolError = text => JSON.stringify({result:{isError:true,content:[{type:'text',text}]}});
  for (const [message,category] of [
    ['INVALID_QUERY: substitute identifier', 'invalid_query'],
    ["Error calling tool 'hk_property_building': NOT_FOUND: private payload", 'not_found'],
    ["Error calling tool 'hk_property_building': UPSTREAM_TIMEOUT: retry", 'provider_timeout'],
    ["Error calling tool 'hk_property_building': SOURCE_SCHEMA_CHANGED: schema changed", 'provider_schema_error'],
    ['ordinary application error mentions NOT_FOUND', 'error'],
  ]) {
    const fact = inspectResponse(toolError(message),op,200);
    assert.equal(fact.outcome,'error');
    assert.equal(fact.category,category);
    assert.doesNotMatch(JSON.stringify(fact),/private payload/);
  }
  const empty = inspectResponse(JSON.stringify({result:{structuredContent:{data:{listings:[]},provenance:[{sourceId:'seehouse'}]}}}),op,200);
  assert.equal(empty.outcome,'ok');
  assert.equal(empty.category,'empty_result');
});

test('selection, empty results, unconfirmed streams and failures stay distinct by traffic',()=>{
  const {db,store}=sqlite();
  const op={protocol:'mcp',operation:'hk_resource_schema',resource:'',dataset:'',sourceCalls:0};
  const facts={traffic:'unmarked',client:'unknown',installation:null,evidence:'none'};
  for(const [body,category] of [[{selectionRequired:'parameters'},'selection_required'],[{items:[]},'empty_result'],[{items:[],connected:{}},'ok'],[{error:{code:'INVALID_RECORD_PATH'}},'invalid_record_path']]){
    assert.equal(inspectResponse(JSON.stringify({result:{structuredContent:body}}),op,200).category,category);
    store.record('mcp',op.operation,facts,category,now);
  }
  store.record('mcp','unclassified_tool',facts,'error',now);
  store.record('mcp',op.operation,facts,'cancelled',now);
  store.record('mcp',op.operation,{...facts,traffic:'operator_test'},'error',now);
  const report=store.report(7,now);
  assert.equal(report.independentUsage,null);
  assert.deepEqual({...report.toolActivity.find(r=>r.traffic==='unmarked')},{traffic:'unmarked',attempts:5,unknownClient:5,ok:1,empty:1,needsSelection:1,failed:1,unconfirmed:1});
  db.close();
});

test('managed agent label is purpose-bound and ordinary Codex requests remain unmarked', async () => {
  const managed = createHmac('sha256', secret).update('mcp.hk:internal-agent:v1:managed').digest('hex');
  const headers = {'User-Agent':'Codex','X-Mcp-Usage-Installation':installationId};
  const marked = {...headers,'X-Mcp-Usage-Internal':managed};
  const {excludedHash,...internalFacts}=await requestAttribution(request(marked),secret,now);
  assert.match(excludedHash,/^[a-f0-9]{64}$/);
  assert.deepEqual(internalFacts,
    {traffic:'internal_agent', client:'codex', evidence:'user_agent', installation:null});
  assert.equal((await requestAttribution(request({...marked,DNT:'1'}),secret,now)).client,'unknown');
  for (const value of ['',marker(now).split('.')[1],'bad']) {
    assert.equal((await requestAttribution(request({...headers,'X-Mcp-Usage-Internal':value}),secret,now)).traffic,'unmarked');
  }
  assert.equal((await requestAttribution(request(marked),'another',now)).traffic,'unmarked');
  assert.equal((await requestAttribution(request({...marked,'X-Mcp-Usage-Test':marker(now)}),secret,now)).traffic,'operator_test');
});

test('snapshot recovery is measurable and does not silently convert failures to success',()=>{
  const {db,store}=sqlite();
  const op={protocol:'mcp',operation:'search_datasets',resource:'',dataset:'',sourceCalls:0};
  const facts={traffic:'unmarked',client:'unknown',installation:null,evidence:'none'};
  const recovery={source:'DATA.GOV.HK'};
  const snapshot=inspectResponse(JSON.stringify({result:{structuredContent:{results:[{}],recovery}}}),op,200);
  assert.equal(snapshot.category,'catalogue_snapshot');
  store.record('mcp',op.operation,facts,snapshot.category,now);
  for(const [code,category] of [['PACK_UNAVAILABLE','pack_unavailable'],['UPSTREAM_UNAVAILABLE','provider_unavailable'],['SCHEMA_DRIFT','schema_drift'],['NOT_APPROVED','error']]) {
    const failure=inspectResponse(JSON.stringify({result:{isError:true,structuredContent:{recovery},content:[{text:code+': private'}]}}),op,200);
    assert.equal(failure.category,category);
    store.record('mcp',op.operation,facts,failure.category,now);
  }
  const report=store.report(1,now);
  assert.equal(report.toolActivity[0].ok,1);
  assert.equal(report.toolActivity[0].failed,4);
  db.close();
});

test('calendar adoption counts successful days, cross-week retention and explicit evidence only', async () => {
  const {db,store}=sqlite();
  const monday=Date.UTC(2027,0,18);
  const stamp=uid=>createHmac('sha256',secret).update('mcp.hk:external:v1:'+uid).digest('hex');
  const facts=(uid,external,headers={})=>requestAttribution(request({'X-Mcp-Usage-Installation':uid,'X-Mcp-Usage-External':external,...headers}),secret,monday);
  const verified=await facts(installationId,stamp(installationId));
  const declared=await facts(randomUUID(),'declared');
  const second=randomUUID(), once=await facts(second,stamp(second));
  const call=(f,delta,result='ok',tool='hk_district_statistics')=>store.record('mcp',tool,f,result,monday+delta*day);
  store.adoption(monday-24*day);
  call(verified,-10); call(verified,-7);call(verified,-7);call(verified,-1,'catalogue_snapshot');
  call(once,-2);call(once,-2);call(once,-1,'invalid_query');
  call(declared,-3);call(declared,-1);call(declared,-1,'empty_result');
  call(verified,0);call(verified,1);
  call(await facts(randomUUID(),stamp(installationId)),-4);
  call(await facts(randomUUID(),'declared',{'Sec-GPC':'1'}),-4);
  call(await facts(randomUUID(),'declared',{'X-Mcp-Usage-Exclude':'verification'}),-5);
  call(await facts(randomUUID(),'declared',{'X-Mcp-Usage-Test':marker(monday)}),-5);
  call(await requestAttribution(request({'User-Agent':'Codex'}),secret),-5);
  call(await facts(randomUUID(),'declared'),-5,'ok','unclassified_tool');
  store.record('http','property_building',once,'ok',monday-day);
  const report=store.adoption(monday+day);
  assert.equal(report.latest.complete,true);
  assert.equal(report.latest.start,'2027-01-11');
  assert.equal(report.latest.through,'2027-01-17');
  assert.deepEqual(report.latest.verified,{active:2,repeat:1,retained:1,attempts:6,successful:5,failures:1});
  assert.deepEqual(report.latest.declared,{active:1,repeat:1,retained:0,attempts:3,successful:2,failures:0});
  assert.equal(report.latest.privacyOptOut,1);
  assert.equal(report.latest.excluded,2);
  assert.equal(report.latest.unattributed,2);
  assert.equal(report.previous.verified.active,1);
  assert.equal(report.current.verified.repeat,1);
  assert.equal(report.current.complete,false);
  assert.doesNotMatch(JSON.stringify(report),new RegExp(installationId+'|'+secret+'|'+verified.installation));
  db.close();
});

test('internal overlap and stale markers suppress linked history, missing weeks stay unknown',async()=>{
  const {db,store}=sqlite(), monday=Date.UTC(2027,0,18);
  const fields={'X-Mcp-Usage-Installation':installationId,'X-Mcp-Usage-External':'declared'};
  const plain=await requestAttribution(request(fields),secret,monday);
  store.record('mcp','hk_district_statistics',plain,'ok',monday-day);
  const first=store.adoption(monday);
  assert.equal(first.previous.verified,null);
  assert.equal(first.latest.complete,false);
  assert.equal(first.latest.declared.active,1);
  assert.equal(first.latest.declared.retained,null);
  const mixed=await requestAttribution(request({...fields,'X-Mcp-Usage-Internal':'expired'}),secret,monday);
  assert.equal(mixed.installation,null);
  store.record('mcp','hk_district_statistics',mixed,'ok',monday);
  assert.equal(store.adoption(monday).latest.declared.active,0);
  store.cleanup(monday+31*day);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM adoption_days').get().n,0);
  db.close();
});
