/** Durable source admission precedes HTTP. Container checkpoints cannot erase
 * charged attempts, unresolved requests or provider/parser holds. No source URLs,
 * user queries, credentials or page bodies are stored here. */
type Sql = {exec(query:string,...args:unknown[]):Iterable<Record<string,unknown>>};
const MAX_BODY=409600,MAX_BYTES=64*1024*1024;
export class RacingAdmission {
  private sql:Sql;
  constructor(sql:Sql){this.sql=sql;sql.exec('CREATE TABLE IF NOT EXISTS racing_admissions(id TEXT PRIMARY KEY,day INTEGER,at INTEGER,bytes INTEGER,state TEXT,code TEXT)');sql.exec('CREATE INDEX IF NOT EXISTS racing_admissions_day ON racing_admissions(day)');sql.exec("CREATE INDEX IF NOT EXISTS racing_admissions_unresolved ON racing_admissions(state) WHERE state IN ('pending','held')");sql.exec('CREATE TABLE IF NOT EXISTS racing_redirect_inspections(reference_id TEXT PRIMARY KEY,inspection_id TEXT UNIQUE NOT NULL)');sql.exec('CREATE TABLE IF NOT EXISTS racing_redirect_shape_inspections(reference_id TEXT PRIMARY KEY,inspection_id TEXT UNIQUE NOT NULL)');}
  reserveRedirectInspection(reference:string,id:string,now=Date.now(),shape=false){
    if(!/^[a-f0-9]{32}$/.test(reference)||!/^[a-f0-9]{32}$/.test(id)||reference===id)throw new Error('RACING_INSPECTION_ID');
    const held=[...this.sql.exec('SELECT state,code FROM racing_admissions WHERE id=?',reference)][0];
    if(!held||held.state!=='held'||!['HTTP_302','DEVELOPMENT_HTTP_302'].includes(String(held.code)))return {allowed:false,code:'RACING_INSPECTION_NOT_ELIGIBLE'};
    if(shape){
      const prior=[...this.sql.exec('SELECT a.state,a.code FROM racing_redirect_inspections r JOIN racing_admissions a ON a.id=r.inspection_id WHERE r.reference_id=?',reference)][0];
      if(!prior||prior.state!=='settled'||prior.code!=='REDIRECT_INSPECTION_COMPLETE')return {allowed:false,code:'RACING_INSPECTION_PRIOR_PROOF_REQUIRED'};
    }
    const table=shape?'racing_redirect_shape_inspections':'racing_redirect_inspections';
    if([...this.sql.exec('SELECT reference_id FROM '+table+' WHERE reference_id=?',reference)].length)return {allowed:false,code:'RACING_INSPECTION_ALREADY_ADMITTED'};
    if([...this.sql.exec('SELECT id FROM racing_admissions WHERE id=?',id)].length)return {allowed:false,code:'RACING_RESERVATION_EXISTS'};
    if([...this.sql.exec("SELECT id FROM racing_admissions WHERE state IN ('pending','held') AND id<>? LIMIT 1",reference)].length)return {allowed:false,code:'RACING_SOURCE_HELD'};
    const day=Math.floor(now/86400000),usage=[...this.sql.exec('SELECT count(*) n,coalesce(sum(bytes),0) bytes FROM racing_admissions WHERE day=?',day)][0];
    if(Number(usage.n)>=200||Number(usage.bytes)+MAX_BODY>MAX_BYTES)return {allowed:false,code:'RACING_DAILY_BUDGET'};
    this.sql.exec("INSERT INTO racing_admissions VALUES(?,?,?,?,'pending','REDIRECT_INSPECTION')",id,day,now,MAX_BODY);
    this.sql.exec('INSERT INTO '+table+' VALUES(?,?)',reference,id);
    return {allowed:true,id,originalHoldRetained:true};
  }
  isolateMeeting(id:string,parser:string){
    if(!/^[a-f0-9]{32}$/.test(id)||!/^[a-f0-9]{64}$/.test(parser))throw Error('RACING_ISOLATION_INPUT');
    const row=[...this.sql.exec('SELECT state,code,bytes FROM racing_admissions WHERE id=?',id)][0];
    if(!row||row.code!=='PUBLIC_PARTICIPANT_ID_REQUIRED'||Number(row.bytes)!==MAX_BODY)throw Error('RACING_ISOLATION_REFUSED');
    if(row.state==='meeting_held:'+parser)return {isolated:true};
    if(row.state!=='held'||[...this.sql.exec("SELECT id FROM racing_admissions WHERE state IN ('pending','held') AND id<>? LIMIT 1",id)].length)throw Error('RACING_ISOLATION_REFUSED');
    this.sql.exec("UPDATE racing_admissions SET state=? WHERE id=? AND state='held'",'meeting_held:'+parser,id);
    return {isolated:true};
  }
  reviewArchiveRedirect(id:string,inspectionId:string,evidence:string){
    if(!/^[a-f0-9]{32}$/.test(id)||!/^[a-f0-9]{32}$/.test(inspectionId)||!/^[a-f0-9]{64}$/.test(evidence))throw new Error('RACING_REDIRECT_REVIEW_INPUT');
    this.sql.exec('CREATE TABLE IF NOT EXISTS racing_redirect_reviews(reference_id TEXT PRIMARY KEY,inspection_id TEXT NOT NULL,evidence_sha256 TEXT NOT NULL,original_code TEXT NOT NULL,original_bytes INTEGER NOT NULL)');
    const saved=[...this.sql.exec('SELECT inspection_id,evidence_sha256 FROM racing_redirect_reviews WHERE reference_id=?',id)][0];
    if(saved){if(saved.inspection_id!==inspectionId||saved.evidence_sha256!==evidence)throw new Error('RACING_REDIRECT_REVIEW_CONFLICT');return {reviewed:true};}
    const old=[...this.sql.exec('SELECT state,code,bytes FROM racing_admissions WHERE id=?',id)][0];
    if(!old||old.state!=='held'||!['HTTP_302','DEVELOPMENT_HTTP_302'].includes(String(old.code)))throw new Error('RACING_REDIRECT_NOT_REVIEWABLE');
    for(const table of ['racing_redirect_inspections','racing_redirect_shape_inspections']){
      const proof=[...this.sql.exec('SELECT r.inspection_id,a.state,a.code FROM '+table+' r JOIN racing_admissions a ON a.id=r.inspection_id WHERE r.reference_id=?',id)][0];
      if(!proof||proof.state!=='settled'||proof.code!=='REDIRECT_INSPECTION_COMPLETE'||table==='racing_redirect_shape_inspections'&&proof.inspection_id!==inspectionId)throw new Error('RACING_REDIRECT_SETTLEMENT_REQUIRED');
    }
    if([...this.sql.exec("SELECT id FROM racing_admissions WHERE state IN ('pending','held') AND id<>? LIMIT 1",id)].length)throw new Error('RACING_REDIRECT_OTHER_UNRESOLVED');
    this.sql.exec('INSERT INTO racing_redirect_reviews VALUES(?,?,?,?,?)',id,inspectionId,evidence,old.code,old.bytes);
    // Keep the original code and conservative full charge. This classifies an
    // observed redirect, not a results fetch and not a parser correction.
    this.sql.exec("UPDATE racing_admissions SET state='settled' WHERE id=?",id);
    return {reviewed:true};
  }
  cleanup(now=Date.now()){this.sql.exec("DELETE FROM racing_admissions WHERE day<? AND state='settled'",Math.floor(now/86400000)-90);}
  isolateTimeout(id:string,meetingDay:string) {
    // Never settle or refund the original reservation. Only this one
    // ConnectTimeout may be scoped down to the Nov 22 results meeting.
    if (meetingDay!=='2026-11-22'||!this.verifyTimeout(id).matches) throw Error('RACING_TIMEOUT_NOT_APPROVED');
    const [request]=this.sql.exec("SELECT at FROM racing_admissions WHERE id=?",id);
    if (!request || Math.abs(Number(request.at)-Date.UTC(2026,11,20,15,37,16))>30000 ||
        [...this.sql.exec("SELECT 1 FROM racing_admissions WHERE state IN ('pending','held') AND id<>? LIMIT 1",id)].length) {
      throw Error('RACING_TIMEOUT_MISMATCH');
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS racing_timeout_scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1),original TEXT NOT NULL,meeting_day TEXT NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO racing_timeout_scope VALUES(1,?,?)",id,meetingDay);
    const [scope]=this.sql.exec("SELECT original,meeting_day FROM racing_timeout_scope");
    if (scope.original!==id || scope.meeting_day!==meetingDay) throw Error('RACING_TIMEOUT_CONFLICT');
    return {isolated:true};
  }

  private timeoutScoped(id:string) {
    if(![...this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='racing_timeout_scope'")].length)return false;
    return [...this.sql.exec("SELECT 1 FROM racing_timeout_scope WHERE singleton=1 AND original=? AND meeting_day='2026-11-22'",id)].length===1;
  }

  private layoutScope() {
    if(![...this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='racing_layout_scope'")].length)return undefined;
    return [...this.sql.exec('SELECT original,timeout_id FROM racing_layout_scope WHERE singleton=1')][0];
  }

  verifyLayout(id:string,timeout:string) {
    if(!/^[a-f0-9]{32}$/.test(id)||!this.timeoutScoped(timeout)||!this.verifyTimeout(timeout).matches)return {matches:false};
    const [row]=this.sql.exec("SELECT at FROM racing_admissions WHERE id=? AND state='held' AND code='PUBLIC_RESULTS_LAYOUT_DRIFT' AND bytes=?",id,MAX_BODY);
    const other=[...this.sql.exec("SELECT 1 FROM racing_admissions WHERE state IN ('pending','held') AND id NOT IN (?,?) LIMIT 1",id,timeout)];
    return {matches:!!row && Math.abs(Number(row.at)-Date.UTC(2026,11,26,11,12,16))<=30000 && !other.length};
  }

  isolateLayout(id:string,timeout:string,day:string) {
    if(day!=='2026-11-14'||!this.verifyLayout(id,timeout).matches)throw Error('RACING_LAYOUT_NOT_APPROVED');
    // The original full charges remain in the admission ledger. A stale
    // backend missing either scope cannot make a new reservation.
    this.sql.exec("CREATE TABLE IF NOT EXISTS racing_layout_scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1),original TEXT NOT NULL,timeout_id TEXT NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO racing_layout_scope VALUES(1,?,?)",id,timeout);
    const scope=this.layoutScope();
    if(scope?.original!==id || scope.timeout_id!==timeout)throw Error('RACING_LAYOUT_CONFLICT');
    return {isolated:true};
  }

  reserve(id:string,now=Date.now(),isolationId?:string,meetingDay?:string,layoutId?:string){
    if(!/^[a-f0-9]{32}$/.test(id))throw new Error('RACING_ADMISSION_ID');
    if([...this.sql.exec('SELECT id FROM racing_admissions WHERE id=?',id)].length)return {allowed:false,code:'RACING_RESERVATION_EXISTS'};
    const scope=this.layoutScope();
    const pending=[...this.sql.exec("SELECT 1 FROM racing_admissions WHERE state IN ('pending','held') LIMIT 1")];
    if(pending.length || isolationId || meetingDay || layoutId || scope){
      const blocked={allowed:false,code:'RACING_SOURCE_HELD'};
      if(!isolationId || !meetingDay || !/^20\d{2}-\d{2}-\d{2}$/.test(meetingDay)
          || meetingDay==='2026-11-22' || meetingDay==='2026-11-14'
          || meetingDay>=new Date(now).toISOString().slice(0,10))return blocked;
      if(scope || layoutId){
        if(!layoutId || scope?.original!==layoutId || scope.timeout_id!==isolationId ||
           !this.verifyLayout(layoutId,isolationId).matches)return blocked;
      } else if(!this.timeoutScoped(isolationId) || !this.verifyTimeout(isolationId).matches ||
        [...this.sql.exec("SELECT 1 FROM racing_admissions WHERE state IN ('pending','held') AND id<>? LIMIT 1",isolationId)].length)return blocked;
    }
    const day=Math.floor(now/86400000),usage=[...this.sql.exec('SELECT count(*) n,coalesce(sum(bytes),0) bytes FROM racing_admissions WHERE day=?',day)][0];
    if(Number(usage.n)>=200||Number(usage.bytes)+MAX_BODY>MAX_BYTES)return {allowed:false,code:'RACING_DAILY_BUDGET'};
    this.sql.exec("INSERT INTO racing_admissions VALUES(?,?,?,?,'pending',NULL)",id,day,now,MAX_BODY);
    return {allowed:true,id};
  }
  // Exact read-only check against the private SQLite-to-controller mapping.
  // A match confirms the charged unknown, never whether delivery occurred.
  verifyTimeout(id:string){
    if(!/^[a-f0-9]{32}$/.test(id))throw Error('INVALID_RACING_RECEIPT');
    const rows=this.sql.exec("SELECT 1 FROM racing_admissions WHERE id=? AND state='pending' AND code='ConnectTimeout' AND bytes=?",id,MAX_BODY);
    return {matches:[...rows].length===1};
  }
  settle(id:string,state:string,bytes:number,code:string|null){
    if(!['success','held','unknown','reviewed_parser'].includes(state)||!Number.isInteger(bytes)||bytes<0||bytes>MAX_BODY||code!==null&&!/^[A-Za-z0-9_]{1,80}$/.test(code))throw new Error('RACING_ADMISSION_SETTLEMENT');
    const row=[...this.sql.exec('SELECT state,code,at FROM racing_admissions WHERE id=?',id)][0];
    if(!row)throw new Error('RACING_ADMISSION_NOT_FOUND');
    if(row.state==='pending' && row.code!==null && row.code!=='REDIRECT_INSPECTION'){
      if(state==='unknown' && row.code===code && bytes===MAX_BODY)return {settled:false};
      throw Error('RACING_UNKNOWN_REQUIRES_RECONCILIATION');
    }
    if(state==='unknown'){
      bytes=MAX_BODY;
      if(!code || code==='REDIRECT_INSPECTION')code='REQUEST_UNKNOWN';
    }
    if(state==='reviewed_parser'){
      if(this.layoutScope()?.original===id || (row.code==='PUBLIC_RESULTS_LAYOUT_DRIFT' &&
          Math.abs(Number(row.at)-Date.UTC(2026,11,26,11,12,16))<=30000))throw Error('RACING_MEETING_ON_HOLD');
      if(row.state==='settled'&&['PUBLIC_RESULTS_LAYOUT_DRIFT','INVALID_RACING_ID','UNKNOWN_RESULT_CODE'].includes(String(row.code)))return {settled:true};
      if(row.state!=='held'||!['PUBLIC_RESULTS_LAYOUT_DRIFT','INVALID_RACING_ID','UNKNOWN_RESULT_CODE'].includes(String(row.code)))throw new Error('RACING_HOLD_NOT_REVIEWABLE');
    }else if(row.state!=='pending')return {settled:row.state==='settled'};
    const next=state==='success'||state==='reviewed_parser'?'settled':state==='unknown'?'pending':'held';
    this.sql.exec('UPDATE racing_admissions SET state=?,bytes=?,code=? WHERE id=?',next,bytes,code,id);
    return {settled:next==='settled'};
  }
  seed(events:{id:string;at:number;bytes:number}[],now=Date.now()){
    if(events.length>200)throw new Error('RACING_SEED_LIMIT');
    for(const e of events){
      if(!/^import-[a-f0-9]{64}$/.test(e.id)||!Number.isFinite(e.at)||e.at>now+300000||!Number.isInteger(e.bytes)||e.bytes<0||e.bytes>MAX_BODY)throw new Error('RACING_SEED_INVALID');
    }
    for(const e of events)this.sql.exec("INSERT OR IGNORE INTO racing_admissions VALUES(?,?,?,?,'settled','IMPORTED_RECEIPT')",e.id,Math.floor(e.at/86400000),e.at,e.bytes);
  }
  report(now=Date.now()){
    const day=Math.floor(now/86400000),usage=[...this.sql.exec('SELECT count(*) attempts,coalesce(sum(bytes),0) chargedBytes FROM racing_admissions WHERE day=?',day)][0];
    const unresolved=[...this.sql.exec("SELECT state,count(*) records FROM racing_admissions WHERE state IN ('pending','held') GROUP BY state")];
    return {...usage,unresolved,limits:{attempts:200,bytes:MAX_BYTES},resetsAt:new Date((day+1)*86400000).toISOString(),durable:true};
  }
  verifyProfileImport(captures:{bytes:number}[],ids:string[]){
    if(!Array.isArray(captures)||captures.length!==2||!Array.isArray(ids)||ids.length!==2||new Set(ids).size!==2)throw new Error('PROFILE_ADMISSION_REQUIRED');
    for(let i=0;i<2;i++){
      if(!/^[a-f0-9]{32}$/.test(ids[i])||!Number.isInteger(captures[i].bytes)||captures[i].bytes<1||captures[i].bytes>MAX_BODY)throw new Error('PROFILE_ADMISSION_REQUIRED');
      const row=[...this.sql.exec('SELECT state,bytes FROM racing_admissions WHERE id=?',ids[i])][0];
      if(!row||row.state!=='settled'||Number(row.bytes)!==captures[i].bytes)throw new Error('PROFILE_ADMISSION_NOT_SETTLED');
    }
  }
}
