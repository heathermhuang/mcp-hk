import assert from 'node:assert/strict';
import {test} from 'node:test';
import {maintenanceResponse, maintenanceRuntimeReady, EXPECTED_RACING_POLICY, EXPECTED_PACKING, EXPECTED_REVIEW_POLICY, scheduledMaintenance, enqueueScheduled, nextScheduled, settleScheduled, scheduledStatus} from './maintenance.ts';
import {readFileSync} from 'node:fs';
import {safeOperationError} from './backup.ts';
const redact=error=>safeOperationError(error,'test-token');

test('a held lease reports 409 and its deadline without clearing or restarting anything',async()=>{
  let calls=0;
  const app={async maintain(){calls++;throw Error('Maintenance already running');},async operationDiagnostics(){return {leaseUntil:125000};}};
  const r=await maintenanceResponse(app,'resources',redact,100000);
  assert.equal(r.status,409);assert.equal(r.headers.get('Retry-After'),'25');assert.equal((await r.json()).error.code,'MAINTENANCE_BUSY');assert.equal(calls,1);
});
test('failed operations are structured and redact credentials; success receipts remain intact',async()=>{
  const app={async maintain(){throw Error('failed test-token Bearer another-token');},async operationDiagnostics(){return {leaseUntil:null};}};
  const r=await maintenanceResponse(app,'backup',redact);assert.equal(r.status,503);const body=await r.text();assert.doesNotMatch(body,/test-token|another-token/);assert.match(body,/MAINTENANCE_FAILED/);
  const success=await maintenanceResponse({...app,async maintain(){return {sha256:'accepted-checkpoint'};}},'backup',redact);assert.equal(success.status,200);assert.equal((await success.json()).sha256,'accepted-checkpoint');
});

test('maintenance requires the matching runtime policy and the Python/Worker contract stays aligned',()=>{
  assert.equal(maintenanceRuntimeReady({status:'ok',sourceReviewPolicy:EXPECTED_REVIEW_POLICY}),false);
  assert.equal(maintenanceRuntimeReady({status:'ok',sourceReviewPolicy:EXPECTED_REVIEW_POLICY,checkpointPacking:EXPECTED_PACKING}),false);
  assert.equal(maintenanceRuntimeReady({status:'ok',sourceReviewPolicy:EXPECTED_REVIEW_POLICY,checkpointPacking:EXPECTED_PACKING,racingQueuePolicy:EXPECTED_RACING_POLICY}),true);
  const api=readFileSync(new URL('../../src/mcp_open_data_hk/api.py',import.meta.url),'utf8');
  assert.ok(api.includes('"racingQueuePolicy": "' + EXPECTED_RACING_POLICY + '"'));
  const packing=readFileSync(new URL('../../src/mcp_open_data_hk/operations.py',import.meta.url),'utf8');
  assert.ok(packing.includes('CHECKPOINT_PACKING = "' + EXPECTED_PACKING + '"'));
  assert.equal(maintenanceRuntimeReady({status:'ok',sourceReviewPolicy:'source-review-1'}),false);
  assert.equal(maintenanceRuntimeReady(null),false);
  const source=readFileSync(new URL('../../src/mcp_open_data_hk/quality.py',import.meta.url),'utf8');
  assert.equal(source.match(/REVISION = "([^"]+)"/)[1],EXPECTED_REVIEW_POLICY);
});
test('an image still rolling out is reported as recovering rather than claiming a busy lease',async()=>{
  const app={async maintain(){throw Error('DATA_RUNTIME_NOT_READY');},async operationDiagnostics(){throw Error('must not be needed');}};
  const response=await maintenanceResponse(app,'resources',redact);assert.equal(response.status,503);assert.equal((await response.json()).error.code,'SERVICE_RECOVERING');assert.equal(response.headers.get('Retry-After'),'30');
});

test('scheduled cold readiness retries are bounded and preserve the eventual receipt', async()=>{
  let calls=0;const delays=[];
  const result=await scheduledMaintenance({async maintain(){if(++calls<3)throw Error('DATA_RUNTIME_NOT_READY');return {sha256:'accepted'};}},'resources',async ms=>{delays.push(ms);});
  assert.equal(calls,3);assert.deepEqual(delays,[30000,30000]);assert.equal(result.sha256,'accepted');
  calls=0;await assert.rejects(scheduledMaintenance({async maintain(){calls++;throw Error('DATA_RUNTIME_NOT_READY');}},'resources',async()=>{}),/DATA_RUNTIME_NOT_READY/);assert.equal(calls,3);
});
test('scheduled maintenance never retries a held lease or a source/checkpoint failure',async()=>{
  for(const message of ['Maintenance already running','Maintenance failed; previous backup retained']){
    let calls=0;await assert.rejects(scheduledMaintenance({async maintain(){calls++;throw Error(message);}},'resources',async()=>{throw Error('must not wait');}));assert.equal(calls,1);
  }
});
test('idle timeout spans at least two review periods to avoid cold restore on every cron',()=>{
  const source=readFileSync(new URL('./worker.ts',import.meta.url),'utf8');const minutes=Number(source.match(/sleepAfter = '(\d+)m'/)[1]);
  const config=readFileSync(new URL('../../src/mcp_open_data_hk/review_config.py',import.meta.url),'utf8');const period=Number(config.match(/SCHEDULE_SECONDS = (\d+)/)[1]);assert.ok(minutes*60>=period*2);
});

function queueStore() {
  const values=new Map();
  const storage={async delete(key){return values.delete(key);},async get(key){return structuredClone(values.get(key));},async put(key,value){values.set(key,structuredClone(value));},async transaction(fn){return fn(storage);}};
  return storage;
}
test('a busy daily refresh remains pending for the next resource tick',async()=>{
  const storage=queueStore();await enqueueScheduled(storage,'restaurants',1000);
  await assert.rejects(scheduledMaintenance({async maintain(){throw Error('Maintenance already running');}},'scheduled'),/Maintenance already running/);
  // A new caller with the same durable storage can drain after acquiring the lease.
  await enqueueScheduled(storage,'resources',2000);
  assert.deepEqual(await nextScheduled(storage),{pack:'restaurants',scheduledAt:1000,state:'pending'});
  await settleScheduled(storage,await nextScheduled(storage),'success');
  assert.equal(await nextScheduled(storage),undefined);
  await enqueueScheduled(storage,'restaurants',1000);
  assert.equal(await nextScheduled(storage),undefined,'duplicate event must not requeue a settled refresh');
});
test('known source failures settle once; newer schedules survive an older completion',async()=>{
  const storage=queueStore();await enqueueScheduled(storage,'restaurants',1000);
  const first=await nextScheduled(storage);await settleScheduled(storage,first,'failed');
  await enqueueScheduled(storage,'resources',2000);assert.equal(await nextScheduled(storage),undefined);
  await enqueueScheduled(storage,'restaurants',123000);await settleScheduled(storage,first,'success');
  assert.equal((await nextScheduled(storage)).scheduledAt,123000);
  await enqueueScheduled(storage,'population',2500);assert.equal((await nextScheduled(storage)).pack,'population');
  assert.equal((await scheduledStatus(storage)).length,2);
});

test('a confirmed overlap defers only that tick and retains pending work and its lease', async()=>{
 const {runScheduledTick}=await import('./maintenance.ts');
 const storage=queueStore(),lease=Date.now()+60000;
 await storage.put('maintenanceLease',lease);
 await enqueueScheduled(storage,'restaurants',42);
 const run=async()=>{throw Error('Maintenance already running');};
 assert.equal((await runScheduledTick(storage,'restaurants',42,run)).status,'deferred');
 assert.equal((await nextScheduled(storage)).pack,'restaurants');
 assert.equal(await storage.get('maintenanceLease'),lease);
 await storage.put('maintenanceLease',1);
 await assert.rejects(runScheduledTick(storage,'resources',43,run),/already running/);
 for(let n=0;n<21;n++)await assert.rejects(runScheduledTick(storage,'resources',n,async()=>{throw Error('secret query');}));
 const issues=await storage.get('recentScheduleIssues');
 assert.equal(issues.length,20);assert.equal(issues[0].scheduledAt,20);
 assert.doesNotMatch(JSON.stringify(issues),/secret query/);
});
test('www and plaintext redirects resolve in one hop',async()=>{
 const {canonicalRedirect}=await import('./maintenance.ts');
 const target=canonicalRedirect(new URL('http://www.mcp.hk/usage?lang=zh'));
 assert.equal(target,'https://mcp.hk/usage?lang=zh');
 assert.equal(canonicalRedirect(new URL(target)),null);
 assert.equal(canonicalRedirect(new URL('http://localhost:8765/')),null);
});

test('an interrupted request keeps its lease and last phase across a controller restart',async()=>{
  const {claimMaintenance,markMaintenance,finishMaintenance}=await import('./maintenance.ts');
  const storage=queueStore();
  const lease=await claimMaintenance(storage,'scheduled');
  await markMaintenance(storage,lease,'resources','backup');
  await assert.rejects(claimMaintenance(storage,'scheduled'),/already running/);
  assert.equal(await storage.get('maintenanceLease'),lease);
  const original=Date.now;
  try {
    Date.now=()=>lease+1;
    const next=await claimMaintenance(storage,'scheduled');
    const [unknown]=await storage.get('interruptedMaintenance');
    assert.equal(unknown.phase,'backup');
    assert.equal(unknown.pack,'resources');
    assert.equal(unknown.leaseUntil,lease);
    await assert.rejects(markMaintenance(storage,lease,'resources','cleanup'),/expired/);
    await finishMaintenance(storage,lease);
    assert.equal(await storage.get('maintenanceLease'),next);
    await finishMaintenance(storage,next);
    assert.equal(await storage.get('maintenanceLease'),undefined);
    assert.equal(await storage.get('maintenanceProgress'),undefined);
    assert.deepEqual(await storage.get('interruptedMaintenance'),[unknown]);
  } finally {Date.now=original;}
});

test('container errors carry only an approved failure stage and category',async()=>{
  const {maintenanceFailure}=await import('./maintenance.ts');
  for(const [label,expected] of [['review/sqlite',' (review/sqlite)'],['checkpoint/limit',' (checkpoint/limit)'],['racing/secret',''],['review/sqlite extra',''],['','']]){
    const response=new Response('private response',{status:500,headers:{'X-Mcp-Maintenance-Failure':label}});
    assert.equal(maintenanceFailure(response),'Maintenance source returned 500'+expected);
  }
});

test('an interrupted RPC reports only safe flags on a fresh connection and remains failed',async()=>{
  const {deliverScheduled,recordDeliveryFailure}=await import('./maintenance.ts');
  const storage=queueStore();
  const interrupted=Object.assign(new Error('private query or token'),{retryable:true,remote:true});
  let connections=0,attempts=0;
  const connect=()=>{
    const connection=++connections;
    return {
      async runScheduled(){attempts++;throw interrupted;},
      async recordDeliveryFailure(entry){
        assert.equal(connection,2);
        await recordDeliveryFailure(storage,entry);
        await recordDeliveryFailure(storage,entry);
      },
    };
  };
  await assert.rejects(deliverScheduled(connect,'resources',123),err=>err===interrupted);
  assert.equal(attempts,1);
  assert.equal(connections,2);
  const rows=await storage.get('scheduleDeliveryFailures');
  assert.equal(rows.length,1);
  assert.equal(rows[0].retryable,true);
  assert.equal(rows[0].remote,true);
  assert.doesNotMatch(JSON.stringify(rows),/private|token|query/);
  for(let i=0;i<24;i++)await recordDeliveryFailure(storage,{...rows[0],scheduledAt:i});
  assert.equal((await storage.get('scheduleDeliveryFailures')).length,20);
});

test('scheduled success uses one call and no failure receipt',async()=>{
  const {deliverScheduled}=await import('./maintenance.ts');
  let calls=0;
  await deliverScheduled(()=>({async runScheduled(){calls++;},async recordDeliveryFailure(){assert.fail();}}),'backup',456);
  assert.equal(calls,1);
});

test('two deliveries of the same scheduled occurrence admit only one dispatch',async()=>{
  const storage=queueStore();
  for(const pack of ['resources','backup']){
    assert.equal(await enqueueScheduled(storage,pack,120000),true);
    assert.equal(await enqueueScheduled(storage,pack,120000),false);
    assert.equal(await enqueueScheduled(storage,pack,120300),false);
    assert.equal(await enqueueScheduled(storage,pack,60000),false);
    assert.equal(await enqueueScheduled(storage,pack,420000),true);
  }
});

test('a late completion cannot replace a newer success or settle its job',async()=>{
  const {commitMaintenance}=await import('./maintenance.ts');
  const storage=queueStore(), owner=Date.now()+900000;
  await enqueueScheduled(storage,'backup',60000);
  const job=await nextScheduled(storage);
  await storage.put('maintenanceLease',owner);
  await storage.put('maintenanceStatus',{status:'success',sha256:'prior'});
  await assert.rejects(commitMaintenance(storage,owner-1,job,{status:'failed'}),/expired/);
  assert.equal((await storage.get('maintenanceStatus')).sha256,'prior');
  assert.equal((await nextScheduled(storage)).state,'pending');
  await commitMaintenance(storage,owner,job,{status:'success',sha256:'current'});
  assert.equal(await nextScheduled(storage),undefined);
  assert.equal((await storage.get('maintenanceStatus')).sha256,'current');
});

test('an interrupted infrequent pack is unknown after expiry, never silently retried',async()=>{
  const {claimMaintenance,startScheduled,markMaintenance,commitMaintenance}=await import('./maintenance.ts');
  const storage=queueStore();
  await enqueueScheduled(storage,'restaurants',60000);
  const first=await claimMaintenance(storage,'scheduled');
  const owner=await startScheduled(storage,first);
  await markMaintenance(storage,first,owner.pack,'container');
  assert.equal(owner.state,'running');
  assert.equal(await nextScheduled(storage),undefined);
  const original=Date.now;
  try {
    Date.now=()=>first+1;
    const second=await claimMaintenance(storage,'scheduled');
    assert.equal((await scheduledStatus(storage))[0].state,'unknown');
    assert.equal(await startScheduled(storage,second),undefined);
    assert.equal(await enqueueScheduled(storage,'restaurants',60000),false);
    await assert.rejects(commitMaintenance(storage,first,owner,{status:'success'}),/expired/);
    await enqueueScheduled(storage,'restaurants',86460000);
    const next=await startScheduled(storage,second);
    await commitMaintenance(storage,second,next,{status:'success'});
    assert.equal((await scheduledStatus(storage))[0].state,'success');
  }finally{Date.now=original;}
});

test('split resource review binds the checkpoint to one backend acknowledgement and lease',async()=>{
 const {scheduledReview}=await import('./maintenance.ts');
 const calls=[];
 const response=await scheduledReview(async(path,ticket)=>{
  calls.push([path,ticket]);return path.includes('refresh')?new Response(null,{status:204}):new Response('backup');
 },async()=>{calls.push(['checked'])});
 assert.equal(await response.text(),'backup');
 assert.deepEqual(calls.map(c=>c[0]),['/__ops/refresh?pack=resources','checked','/__ops/backup']);
 assert.match(calls[0][1],/^[a-f0-9]{32}$/);
 assert.equal(calls[0][1],calls[2][1]);
});
test('a lost lease, ambiguous response or interrupted leg never repeats source work',async()=>{
 const {scheduledReview}=await import('./maintenance.ts');
 for(const fault of ['lease','response','disconnect']){
  const paths=[];
  await assert.rejects(scheduledReview(async path=>{
   paths.push(path);
   if(fault==='disconnect')throw Error('lost');
   return new Response(null,{status:fault==='response'?200:204});
  },async()=>{throw Error('expired')}));
  assert.deepEqual(paths,['/__ops/refresh?pack=resources']);
 }
 const denied=await scheduledReview(async()=>new Response(null,{status:503}),async()=>assert.fail());
 assert.equal(denied.status,503);
});

test('one controller task stays owned when its caller disconnects during a checkpoint',async()=>{
 const {ownScheduled,claimMaintenance,markMaintenance,finishMaintenance,commitMaintenance,recordDeliveryFailure}=await import('./maintenance.ts');
 const storage=queueStore();
 const now=Date.now(),scheduledAt=Math.floor(now/60000)*60000;
 let calls=0,release,owned,lease;
 const transfer=new Promise(resolve=>{release=resolve;});
 const response=ownScheduled({waitUntil(promise){owned=promise;}},async()=>{
  calls++;
  lease=await claimMaintenance(storage,'scheduled',scheduledAt);
  await markMaintenance(storage,lease,'resources','container');
  await markMaintenance(storage,lease,'resources','checkpoint');
  await transfer;
  await markMaintenance(storage,lease,'resources','backup');
  await commitMaintenance(storage,lease,undefined,{status:'success',sha256:'verified'});
  await finishMaintenance(storage,lease);
  return 'verified';
 });
 await new Promise(resolve=>setImmediate(resolve));
 assert.ok(owned instanceof Promise);
 const failure={pack:'resources',scheduledAt,elapsedMs:134406,remote:false,retryable:true,overloaded:false};
 await recordDeliveryFailure(storage,failure);
 const [entry]=await storage.get('scheduleDeliveryFailures');
 assert.equal(entry.phase,'checkpoint');
 assert.ok(entry.phaseElapsedMs>=0);
 assert.equal(await storage.get('maintenanceStatus'),undefined);
 await assert.rejects(claimMaintenance(storage,'scheduled'),/already running/);
 release();
 await owned;
 assert.equal(await response,'verified');
 assert.equal(calls,1);
 const receipt=await storage.get('maintenanceStatus');
 assert.equal(receipt.sha256,'verified');
 assert.equal(receipt.timing.scheduledAt,scheduledAt);
 assert.ok(receipt.timing.elapsedMs>=0);
 assert.ok(receipt.timing.phases.checkpoint>=0);
 assert.equal(await storage.get('maintenanceLease'),undefined);
 assert.equal((await storage.get('scheduleDeliveryFailures')).length,1);
});

test('a lost checkpoint remains unknown and cannot release a newer lease',async()=>{
 const {ownScheduled,claimMaintenance,markMaintenance,commitMaintenance,recordDeliveryFailure}=await import('./maintenance.ts');
 const storage=queueStore();
 let owned;
 const first=await claimMaintenance(storage,'scheduled',60000);
 await markMaintenance(storage,first,'resources','checkpoint');
 const task=ownScheduled({waitUntil(promise){owned=promise;}},async()=>{
  throw Error('simulated disconnect');
 });
 await assert.rejects(task,/simulated disconnect/);
 await owned;
 assert.equal(await storage.get('maintenanceLease'),first);
 const original=Date.now;
 try{
  Date.now=()=>first+1;
  const next=await claimMaintenance(storage,'scheduled',120000);
  await assert.rejects(commitMaintenance(storage,first,undefined,{status:'success'}),/expired/);
  await recordDeliveryFailure(storage,{pack:'resources',scheduledAt:60000,elapsedMs:134406,remote:false,overloaded:false,retryable:true});
  assert.equal((await storage.get('scheduleDeliveryFailures'))[0].phase,undefined);
  assert.equal((await storage.get('interruptedMaintenance'))[0].phase,'checkpoint');
  assert.equal(await storage.get('maintenanceLease'),next);
 } finally {Date.now=original;}
});

test('a replacement receipt connection waits only for the matching original task and preserves delivery failure',async()=>{
 const {ScheduledOwners,deliverScheduled,claimMaintenance,markMaintenance,commitMaintenance,finishMaintenance}=await import('./maintenance.ts');
 const storage=queueStore(), owners=new ScheduledOwners(), at=Date.now();
 let release, dispatches=0, reported=false;
 const paused=new Promise(resolve=>{release=resolve;});
 const lost=Object.assign(Error('disconnect'),{retryable:true});
 const job=owners.run('resources',at,async()=>{
   dispatches++;
   const lease=await claimMaintenance(storage,'scheduled',at,'resources');
   await markMaintenance(storage,lease,'resources','container');
   await paused;
   await commitMaintenance(storage,lease,undefined,{status:'success',sha256:'preserved'});
   await finishMaintenance(storage,lease);
 });
 await new Promise(resolve=>setImmediate(resolve));
 const stub={
   async runScheduled(){throw lost;},
   async recordDeliveryFailure(entry){await owners.report(storage,entry);reported=true;},
 };
 const call=assert.rejects(deliverScheduled(()=>stub,'resources',at),err=>err===lost);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(reported,false);
 const [receipt]=await storage.get('scheduleDeliveryFailures');
 assert.equal(receipt.phase,'container');
 assert.equal(receipt.completion,undefined);
 await owners.report(storage,{...receipt,pack:'backup'});
 await owners.report(storage,{...receipt,scheduledAt:at+1});
 release();
 await Promise.all([job,call]);
 assert.equal(dispatches,1);
 assert.equal(reported,true);
 const rows=await storage.get('scheduleDeliveryFailures');
 assert.equal(rows.length,3);
 assert.deepEqual(rows.map(r=>r.completion?.status),[undefined,undefined,'success']);
 assert.equal(rows[2].completion.elapsedMs,(await storage.get('maintenanceStatus')).timing.elapsedMs);
 assert.equal(await storage.get('maintenanceLease'),undefined);
});

test('a lost owner remains unknown, later jobs cannot answer for it, and a late failure can see its own commit',async()=>{
 const {ScheduledOwners,claimMaintenance,commitMaintenance,finishMaintenance}=await import('./maintenance.ts');
 const storage=queueStore(), owners=new ScheduledOwners(), at=Date.now();
 const entry={pack:'resources',scheduledAt:at,elapsedMs:39000,retryable:true,remote:false,overloaded:false};
 const old=await claimMaintenance(storage,'scheduled',at,'resources');
 await owners.report(storage,entry);
 assert.equal(await storage.get('maintenanceLease'),old);
 const original=Date.now;
 try{
   Date.now=()=>old+100;
   const next=await claimMaintenance(storage,'scheduled',old,'resources');
   await commitMaintenance(storage,next,undefined,{status:'failed',error:'private'});
   await finishMaintenance(storage,next);
   await owners.report(storage,{...entry,scheduledAt:old});
   const rows=await storage.get('scheduleDeliveryFailures');
   assert.equal(rows[0].completion.status,'failed');
   assert.equal(rows[1].completion,undefined);
   assert.equal((await storage.get('interruptedMaintenance'))[0].scheduledAt,at);
   assert.doesNotMatch(JSON.stringify(rows),/private/);
 }finally{Date.now=original;}
});

test('resource trigger executing pending daily work keeps both identities on disconnect',async()=>{
 const {ScheduledOwners,claimMaintenance,markMaintenance,commitMaintenance,startScheduled}=await import('./maintenance.ts');
 const storage=queueStore(), owners=new ScheduledOwners(), at=Date.now();
 await enqueueScheduled(storage,'backup',at-120000);
 const lease=await claimMaintenance(storage,'scheduled',at,'resources');
 const job=await startScheduled(storage,lease);
 await markMaintenance(storage,lease,'backup','backup');
 await owners.report(storage,{pack:'resources',scheduledAt:at,elapsedMs:129206,retryable:true,remote:false,overloaded:false});
 await commitMaintenance(storage,lease,job,{status:'unknown',error:'private'});
 const [row]=await storage.get('scheduleDeliveryFailures');
 assert.equal(row.pack,'resources');
 assert.equal(row.phase,'backup');
 assert.equal(row.completion.status,'unknown');
 assert.equal((await scheduledStatus(storage))[0].state,'unknown');
 assert.equal(await storage.get('maintenanceLease'),lease);
 assert.doesNotMatch(JSON.stringify(row),/private/);
});
