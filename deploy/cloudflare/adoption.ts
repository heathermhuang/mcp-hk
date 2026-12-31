// Reporting uses UTC calendar days, with no records or client identifiers in the response.
const DAY = 86_400_000;
const date = (day: number) => new Date(day * DAY).toISOString().slice(0,10);
const success = "outcome IN ('ok','catalogue_snapshot')";
const failure = "outcome NOT IN ('ok','catalogue_snapshot','empty_result','selection_required','uninspected','cancelled')";

export function initAdoption(sql: SqlStorage) {
  sql.exec('CREATE TABLE IF NOT EXISTS adoption_start (id INTEGER PRIMARY KEY CHECK(id=1), since INTEGER)');
  sql.exec(`CREATE TABLE IF NOT EXISTS adoption_days (
    day INTEGER, hash TEXT, cohort TEXT, attempts INTEGER, successes INTEGER, failures INTEGER,
    PRIMARY KEY(day,hash,cohort))`);
  sql.exec('CREATE INDEX IF NOT EXISTS adoption_lookup ON adoption_days(hash,day)');
}

export function recordAdoption(sql: SqlStorage, now: number, hash: string, cohort: string, outcome: string) {
  const ok = ['ok','catalogue_snapshot'].includes(outcome);
  const failed = !ok && !['empty_result','selection_required','uninspected','cancelled'].includes(outcome);
  sql.exec(`INSERT INTO adoption_days VALUES (?,?,?,1,?,?)
    ON CONFLICT(day,hash,cohort) DO UPDATE SET attempts=attempts+1,
    successes=successes+excluded.successes,failures=failures+excluded.failures`,
    Math.floor(now/DAY),hash,cohort,Number(ok),Number(failed));
}

export function adoptionReport(sql: SqlStorage, now: number) {
  const today = Math.floor(now/DAY);
  const monday = today - (today+3)%7;
  sql.exec('INSERT OR IGNORE INTO adoption_start VALUES (1,?)',now);
  const since = sql.exec<{since:number}>('SELECT since FROM adoption_start WHERE id=1').one().since;
  function period(start: number, end: number) {
    const measurable = since < Math.min(end*DAY,now+1);
    const complete = since <= start*DAY && end<=today;
    const traffic = sql.exec<{traffic:string; attempts:number; successful:number; failures:number; capped:number}>(`
      SELECT traffic, SUM(calls) attempts, SUM(CASE WHEN ${success} THEN calls ELSE 0 END) successful,
        SUM(CASE WHEN ${failure} THEN calls ELSE 0 END) failures, SUM(capped_calls) capped
      FROM usage_attribution_daily WHERE day>=? AND day<? AND protocol='mcp' AND operation!='unclassified_tool'
      GROUP BY traffic ORDER BY traffic`,start,end).toArray();
    const count = (kind:string) => traffic.find(r=>r.traffic===kind)?.attempts ?? 0;
    const registered = traffic.reduce((s,r)=>s+r.attempts,0);
    function cohort(kind: string) {
      if (!measurable) return null;
      // Earlier activity only establishes retention for the same evidence tier.
      // Never promote a previous unverified call when a client is later confirmed.
      const data = sql.exec<{active:number;repeat:number;retained:number;attempts:number;successful:number;failures:number}>(`
        SELECT COUNT(CASE WHEN days>0 THEN 1 END) active,
          COUNT(CASE WHEN days>=2 THEN 1 END) repeat,
          COUNT(CASE WHEN days>0 AND prior>0 THEN 1 END) retained,
          COALESCE(SUM(attempts),0) attempts,COALESCE(SUM(successful),0) successful,
          COALESCE(SUM(failures),0) failures FROM (
          SELECT hash,
            SUM(CASE WHEN day>=? AND successes>0 THEN 1 ELSE 0 END) days,
            SUM(CASE WHEN day<? THEN successes ELSE 0 END) prior,
            SUM(CASE WHEN day>=? THEN attempts ELSE 0 END) attempts,
            SUM(CASE WHEN day>=? THEN successes ELSE 0 END) successful,
            SUM(CASE WHEN day>=? THEN failures ELSE 0 END) failures
          FROM adoption_days d WHERE day>=? AND day<? AND cohort=?
            AND NOT EXISTS (SELECT 1 FROM adoption_days b WHERE b.hash=d.hash AND b.cohort='excluded' AND b.day>=?)
          GROUP BY hash)`,start,start,start,start,start,start-7,end,kind,today-29).one();
      return {...data, retained: since <= (start-7)*DAY ? data.retained : null};
    }
    const verified=cohort('verified'), declared=cohort('declared');
    const excluded=count('operator_test')+count('internal_agent')+count('internal_check');
    return {start:date(start), through:date(end-1), complete, verified, declared,
      registered, excluded, privacyOptOut:count('privacy_opt_out'),
      unattributed:registered-excluded-count('privacy_opt_out')-(verified?.attempts??0)-(declared?.attempts??0),
      capped:traffic.reduce((s,r)=>s+r.capped,0),traffic};
  }
  return {version:1,timeZone:'UTC',asOf:new Date(now).toISOString(),since:new Date(since).toISOString(),
    previous:period(monday-14,monday-7),latest:period(monday-7,monday),current:period(monday,today+1)};
}
