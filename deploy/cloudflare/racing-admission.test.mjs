import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import {RacingAdmission} from './racing-admission.ts';
const now=Date.UTC(2026,9,25,12),id=n=>n.toString(16).padStart(32,'0');
function store(){const db=new DatabaseSync(':memory:');const sql={exec(q,...v){const s=db.prepare(q);return /^SELECT/i.test(q)?s.all(...v):(s.run(...v),[]);}};return {db,sql,admission:new RacingAdmission(sql)};}
test('unknown reservations survive replacement of container/handler and UTC rollover',()=>{
 const {admission,sql}=store();assert.equal(admission.reserve(id(1),now).allowed,true);
 assert.equal(new RacingAdmission(sql).reserve(id(2),now+86400000).code,'RACING_SOURCE_HELD');
});
test('success settles bytes while all 200 attempts remain charged',()=>{
 const {admission}=store();for(let n=1;n<=200;n++){assert.equal(admission.reserve(id(n),now).allowed,true);admission.settle(id(n),'success',100,null);}
 assert.equal(admission.reserve(id(201),now).code,'RACING_DAILY_BUDGET');assert.equal(admission.report(now).attempts,200);assert.equal(admission.report(now).chargedBytes,20000);
 assert.equal(admission.reserve(id(202),now+86400000).allowed,true);
});
test('known provider denials cannot be cleared as parser fixes',()=>{
 const {admission}=store();admission.reserve(id(1),now);admission.settle(id(1),'held',409600,'DEVELOPMENT_HTTP_403');
 assert.throws(()=>admission.settle(id(1),'reviewed_parser',409600,'DEVELOPMENT_HTTP_403'),/NOT_REVIEWABLE/);assert.equal(admission.reserve(id(2),now+86400000).allowed,false);
});
test('reviewed parser correction preserves the charge and unblocks only that known failure',()=>{
 const {admission}=store();admission.reserve(id(1),now);admission.settle(id(1),'held',409600,'UNKNOWN_RESULT_CODE');admission.settle(id(1),'reviewed_parser',409600,'UNKNOWN_RESULT_CODE');
 assert.equal(admission.report(now).chargedBytes,409600);assert.equal(admission.reserve(id(2),now).allowed,true);
});
test('import receipts deduplicate and never erase outstanding reservations',()=>{
 const {admission}=store(),events=[{id:'import-'+'a'.repeat(64),at:now,bytes:123}];admission.seed(events,now);admission.seed(events,now);assert.equal(admission.report(now).attempts,1);
 admission.reserve(id(1),now);admission.seed(events,now);assert.equal(admission.reserve(id(2),now).code,'RACING_SOURCE_HELD');
});
test('profile imports verify two already charged completed reads without reseeding or clearing holds',()=>{
 const {admission}=store();admission.reserve(id(1),now);admission.settle(id(1),'success',100,'PROFILE_INSPECTION_COMPLETE');admission.reserve(id(2),now);admission.settle(id(2),'success',200,'PROFILE_INSPECTION_COMPLETE');
 const captures=[{bytes:100},{bytes:200}],ids=[id(1),id(2)];admission.verifyProfileImport(captures,ids);assert.equal(admission.report(now).attempts,2);
 assert.throws(()=>admission.verifyProfileImport([{bytes:101},captures[1]],ids),/NOT_SETTLED/);
 assert.throws(()=>admission.verifyProfileImport(captures,[id(1),id(1)]),/REQUIRED/);
 admission.reserve(id(3),now);admission.settle(id(3),'held',409600,'DEVELOPMENT_HTTP_302');admission.verifyProfileImport(captures,ids);assert.equal(admission.reserve(id(4),now).code,'RACING_SOURCE_HELD');
 assert.throws(()=>admission.verifyProfileImport(captures,[id(1),id(3)]),/NOT_SETTLED/);
});
test('one charged diagnostic of a known 302 retains the old hold and cannot repeat',()=>{
 const {admission,sql}=store();admission.reserve(id(1),now);admission.settle(id(1),'held',409600,'DEVELOPMENT_HTTP_302');
 assert.equal(admission.reserveRedirectInspection(id(1),id(2),now).allowed,true);assert.equal(admission.report(now).attempts,2);
 assert.equal([...sql.exec('SELECT state FROM racing_admissions WHERE id=?',id(1))][0].state,'held');
 admission.settle(id(2),'success',90,'REDIRECT_INSPECTION_COMPLETE');
 assert.equal(admission.reserveRedirectInspection(id(1),id(3),now).code,'RACING_INSPECTION_ALREADY_ADMITTED');
 assert.equal(admission.reserve(id(4),now).code,'RACING_SOURCE_HELD');
});
test('the original collector first-settled HTTP_302 code remains eligible without being relabelled',()=>{
 const {admission,sql}=store();admission.reserve(id(1),now);admission.settle(id(1),'held',409600,'HTTP_302');admission.settle(id(1),'held',409600,'DEVELOPMENT_HTTP_302');
 assert.equal([...sql.exec('SELECT code FROM racing_admissions WHERE id=?',id(1))][0].code,'HTTP_302');
 assert.equal(admission.reserveRedirectInspection(id(1),id(2),now).allowed,true);
 assert.equal([...sql.exec('SELECT state,code FROM racing_admissions WHERE id=?',id(1))][0].code,'HTTP_302');
});
test('diagnostics refuse denials, unknowns, other outstanding requests and quota exhaustion',()=>{
 for(const code of ['DEVELOPMENT_HTTP_403','SOURCE_HTTP_429','DEVELOPMENT_REQUEST_UNCERTAIN']){
  const {admission}=store();admission.reserve(id(1),now);admission.settle(id(1),'held',409600,code);assert.equal(admission.reserveRedirectInspection(id(1),id(2),now).code,'RACING_INSPECTION_NOT_ELIGIBLE');assert.equal(admission.report(now).attempts,1);
 }
 const {admission,sql}=store();admission.reserve(id(1),now);admission.settle(id(1),'held',409600,'DEVELOPMENT_HTTP_302');sql.exec("INSERT INTO racing_admissions VALUES(?,?,?,?,'pending',NULL)",id(2),Math.floor(now/86400000),now,409600);assert.equal(admission.reserveRedirectInspection(id(1),id(3),now).code,'RACING_SOURCE_HELD');
 const full=store().admission;for(let n=1;n<200;n++){full.reserve(id(n),now);full.settle(id(n),'success',1,null);}full.reserve(id(200),now);full.settle(id(200),'held',409600,'DEVELOPMENT_HTTP_302');assert.equal(full.reserveRedirectInspection(id(200),id(201),now).code,'RACING_DAILY_BUDGET');
});
test('one routing-shape read requires the completed first diagnostic and retains the original hold',()=>{
 const {admission}=store();admission.reserve(id(1),now);admission.settle(id(1),'held',409600,'HTTP_302');
 assert.equal(admission.reserveRedirectInspection(id(1),id(2),now,true).code,'RACING_INSPECTION_PRIOR_PROOF_REQUIRED');
 admission.reserveRedirectInspection(id(1),id(2),now);assert.equal(admission.reserveRedirectInspection(id(1),id(3),now,true).code,'RACING_INSPECTION_PRIOR_PROOF_REQUIRED');
 admission.settle(id(2),'success',200,'REDIRECT_INSPECTION_COMPLETE');assert.equal(admission.reserveRedirectInspection(id(1),id(3),now,true).allowed,true);
 admission.settle(id(3),'success',200,'REDIRECT_INSPECTION_COMPLETE');assert.equal(admission.reserveRedirectInspection(id(1),id(4),now,true).code,'RACING_INSPECTION_ALREADY_ADMITTED');
 assert.equal(admission.report(now).attempts,3);assert.deepEqual(admission.report(now).unresolved.map(r=>({...r})),[{state:'held',records:1}]);assert.equal(admission.reserve(id(5),now).code,'RACING_SOURCE_HELD');
});
function archiveProof(){
 const s=store(),a=s.admission;a.reserve(id(1),now);a.settle(id(1),'held',409600,'HTTP_302');
 a.reserveRedirectInspection(id(1),id(2),now);a.settle(id(2),'success',200,'REDIRECT_INSPECTION_COMPLETE');
 a.reserveRedirectInspection(id(1),id(3),now,true);a.settle(id(3),'success',200,'REDIRECT_INSPECTION_COMPLETE');return s;
}
test('archive review keeps original error and full charge with immutable idempotent evidence',()=>{
 const {admission,sql}=archiveProof(),before=admission.report(now);
 assert.deepEqual(admission.reviewArchiveRedirect(id(1),id(3),'a'.repeat(64)),{reviewed:true});
 assert.deepEqual(admission.reviewArchiveRedirect(id(1),id(3),'a'.repeat(64)),{reviewed:true});
 const after=admission.report(now);assert.equal(after.attempts,before.attempts);assert.equal(after.chargedBytes,before.chargedBytes);assert.deepEqual(after.unresolved,[]);
 assert.equal([...sql.exec('SELECT code FROM racing_admissions WHERE id=?',id(1))][0].code,'HTTP_302');
 assert.equal([...sql.exec('SELECT original_bytes FROM racing_redirect_reviews WHERE reference_id=?',id(1))][0].original_bytes,409600);
 assert.throws(()=>admission.reviewArchiveRedirect(id(1),id(3),'b'.repeat(64)),/CONFLICT/);
 assert.equal(admission.reserve(id(4),now).allowed,true);
});
test('archive review refuses missing or unknown inspection settlement and other unresolved dispatches',()=>{
 const missing=store().admission;missing.reserve(id(1),now);missing.settle(id(1),'held',409600,'HTTP_302');assert.throws(()=>missing.reviewArchiveRedirect(id(1),id(3),'a'.repeat(64)),/SETTLEMENT_REQUIRED/);
 const {admission,sql}=archiveProof();sql.exec("UPDATE racing_admissions SET state='pending' WHERE id=?",id(3));assert.throws(()=>admission.reviewArchiveRedirect(id(1),id(3),'a'.repeat(64)),/SETTLEMENT_REQUIRED/);
 sql.exec("UPDATE racing_admissions SET state='settled' WHERE id=?",id(3));sql.exec("INSERT INTO racing_admissions VALUES(?,?,?,?,'pending',NULL)",id(4),Math.floor(now/86400000),now,409600);assert.throws(()=>admission.reviewArchiveRedirect(id(1),id(3),'a'.repeat(64)),/OTHER_UNRESOLVED/);
});
test('archive review cannot reconcile an actual denial even with old diagnostic rows',()=>{
 const {admission,sql}=archiveProof();sql.exec("UPDATE racing_admissions SET code='HTTP_403' WHERE id=?",id(1));assert.throws(()=>admission.reviewArchiveRedirect(id(1),id(3),'a'.repeat(64)),/NOT_REVIEWABLE/);assert.equal(admission.report(now).unresolved[0].records,1);
});
test('meeting isolation preserves the charge, exact parser and all unrelated source holds',()=>{
 const {admission}=store(),digest='a'.repeat(64);
 admission.reserve(id(1),now);
 assert.throws(()=>admission.isolateMeeting(id(1),digest));
 admission.settle(id(1),'held',409600,'PUBLIC_PARTICIPANT_ID_REQUIRED');
 assert.equal(admission.isolateMeeting(id(1),digest).isolated,true);
 assert.equal(admission.isolateMeeting(id(1),digest).isolated,true);
 assert.throws(()=>admission.isolateMeeting(id(1),'b'.repeat(64)));
 assert.equal(admission.report(now).chargedBytes,409600);
 assert.equal(admission.reserve(id(2),now).allowed,true);
 admission.settle(id(2),'held',409600,'HTTP_403');
 assert.throws(()=>admission.isolateMeeting(id(2),digest));
 assert.equal(admission.reserve(id(3),now).allowed,false);
});

test('a charged unknown timeout cannot be rewritten by a late ordinary success',()=>{
 const {admission}=store();
 admission.reserve(id(1),now);
 admission.settle(id(1),'unknown',409600,'ConnectTimeout');
 assert.throws(()=>admission.settle(id(1),'success',0,null),/UNKNOWN/);
 assert.equal(admission.reserve(id(2),now+86400000).allowed,false);
 assert.equal(admission.report(now).chargedBytes,409600);
});

test('operator timeout comparison returns only a boolean and never changes a hold',()=>{
 const {admission}=store();
 admission.reserve(id(1),now);
 assert.deepEqual(admission.verifyTimeout(id(1)),{matches:false});
 admission.settle(id(1),'unknown',409600,'ConnectTimeout');
 const before=admission.report(now);
 assert.deepEqual(admission.verifyTimeout(id(1)),{matches:true});
 assert.deepEqual(admission.verifyTimeout(id(2)),{matches:false});
 assert.deepEqual(admission.report(now),before);
});

test('one exact timeout remains pending and fully charged while only other dated results can run',()=>{
 const {admission,sql}=store(),t=Date.UTC(2026,11,20,15,37,16),later=t+6*86400000;
 admission.reserve(id(1),t);admission.settle(id(1),'unknown',409600,'ConnectTimeout');
 assert.equal(admission.reserve(id(2),later,id(1),'2026-11-18').allowed,false);
 assert.throws(()=>admission.isolateTimeout(id(1),'2026-11-18'));
 assert.deepEqual(admission.isolateTimeout(id(1),'2026-11-22'),{isolated:true});
 const reopened=new RacingAdmission(sql);
 assert.deepEqual(reopened.isolateTimeout(id(1),'2026-11-22'),{isolated:true});
 for(const [reference,day] of [[undefined,undefined],[id(1),'2026-11-22'],[id(3),'2026-11-18'],[id(1),'2099-01-01']]){
  assert.equal(reopened.reserve(id(2),later,reference,day).allowed,false);
 }
 assert.equal(reopened.reserve(id(2),later,id(1),'2026-11-18').allowed,true);
 assert.equal(reopened.reserve(id(3),later,id(1),'2026-11-14').allowed,false);
 reopened.settle(id(2),'success',123,null);
 assert.equal(reopened.report(t).chargedBytes,409600);
 assert.equal(reopened.report(later).chargedBytes,123);
 assert.deepEqual(reopened.verifyTimeout(id(1)),{matches:true});
 assert.equal(reopened.reserve(id(3),later,id(1),'2026-11-14').allowed,false);
 assert.equal(reopened.reserve(id(3),later,id(1),'2026-11-11').allowed,true);
 reopened.settle(id(3),'held',409600,'HTTP_403');
 assert.throws(()=>reopened.isolateTimeout(id(1),'2026-11-22'));
 assert.equal(reopened.reserve(id(4),later,id(1),'2026-11-10').allowed,false);
});
test('timeout scope refuses mismatched time, unrelated transport failures and HTTP denials',()=>{
 for(const [at,state,code] of [[now,'unknown','ConnectTimeout'],[Date.UTC(2026,11,20,15,37,16),'unknown','ReadTimeout'],[Date.UTC(2026,11,20,15,37,16),'held','HTTP_403']]){
  const {admission}=store();admission.reserve(id(1),at);admission.settle(id(1),state,409600,code);
  assert.throws(()=>admission.isolateTimeout(id(1),'2026-11-22'));
  assert.equal(admission.reserve(id(2),at+86400000,id(1),'2026-11-18').allowed,false);
 }
});

function twoHolds() {
 const {admission,sql,db}=store(),first=Date.UTC(2026,11,20,15,37,16),second=Date.UTC(2026,11,26,11,12,16);
 admission.reserve(id(1),first);
 admission.settle(id(1),'unknown',409600,'ConnectTimeout');
 admission.isolateTimeout(id(1),'2026-11-22');
 // The existing reservation predates the new policy.
 sql.exec("INSERT INTO racing_admissions VALUES(?,?,?,409600,'held','PUBLIC_RESULTS_LAYOUT_DRIFT')",id(2),Math.floor(second/86400000),second);
 return {admission,sql,db,first,second};
}

test('both original requests stay blocked, fully charged and unresolved across replacement',()=>{
 const {admission,sql,first,second}=twoHolds(),t=second+86400000;
 const before=[admission.report(first),admission.report(second)];
 assert.deepEqual(admission.verifyLayout(id(2),id(1)),{matches:true});
 assert.equal(admission.reserve(id(3),t,id(1),'2026-11-11',id(2)).allowed,false);
 assert.throws(()=>admission.isolateLayout(id(2),id(1),'2026-11-22'));
 assert.throws(()=>admission.isolateLayout(id(2),id(4),'2026-11-14'));
 for(let n=0;n<2;n++)assert.deepEqual(admission.isolateLayout(id(2),id(1),'2026-11-14'),{isolated:true});
 const reopened=new RacingAdmission(sql);
 for(const day of ['2026-11-14','2026-11-22',undefined,'2026-12-31']){
  assert.equal(reopened.reserve(id(3),t,id(1),day,id(2)).allowed,false);
 }
 for(const layout of [undefined,id(5)])assert.equal(reopened.reserve(id(3),t,id(1),'2026-11-11',layout).allowed,false);
 assert.throws(()=>reopened.settle(id(2),'reviewed_parser',0,'PUBLIC_RESULTS_LAYOUT_DRIFT'));
 assert.deepEqual([reopened.report(first),reopened.report(second)],before);
 assert.equal(reopened.reserve(id(3),t,id(1),'2026-11-11',id(2)).allowed,true);
 assert.equal(reopened.reserve(id(4),t,id(1),'2026-11-08',id(2)).allowed,false);
 reopened.settle(id(3),'held',409600,'HTTP_403');
 assert.equal(reopened.reserve(id(4),t,id(1),'2026-11-08',id(2)).allowed,false);
 assert.throws(()=>reopened.isolateLayout(id(2),id(1),'2026-11-14'));
});

test('a different hold, charge, timestamp or missing time-out cannot use the layout exception',()=>{
 for(const change of ["code='HTTP_403'","at=0","bytes=1","state='pending'"]){
  const {admission,sql}=twoHolds();
  sql.exec("UPDATE racing_admissions SET "+change+" WHERE id=?",id(2));
  assert.throws(()=>admission.isolateLayout(id(2),id(1),'2026-11-14'));
 }
 const {admission,sql,second}=twoHolds();
 admission.isolateLayout(id(2),id(1),'2026-11-14');
 sql.exec("DELETE FROM racing_admissions WHERE id=?",id(1));
 assert.equal(admission.reserve(id(3),second,id(1),'2026-11-11',id(2)).allowed,false);
});
