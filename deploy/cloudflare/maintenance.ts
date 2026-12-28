export const EXPECTED_REVIEW_POLICY = 'source-review-20';
export const EXPECTED_RACING_POLICY = 'scoped-holds-4';
export const EXPECTED_PACKING = 'fixed-schema-v1';
export function maintenanceRuntimeReady(value: unknown): boolean {
  return value !== null && typeof value === 'object' && 'sourceReviewPolicy' in value && value.sourceReviewPolicy === EXPECTED_REVIEW_POLICY &&
    'racingQueuePolicy' in value && value.racingQueuePolicy===EXPECTED_RACING_POLICY &&
    'checkpointPacking' in value && value.checkpointPacking===EXPECTED_PACKING;
}

type ScheduledJob = {pack: string; scheduledAt: number; state: 'pending' | 'running' | 'unknown' | 'success' | 'failed'};
type ScheduledJobs = Record<string, ScheduledJob>;
const scheduledKey = 'scheduledMaintenance';
const retainedPacks = ['restaurants', 'population', 'catalogue', 'backup'];

/** Retain infrequent cron work before attempting the shared maintenance lease. */
export async function enqueueScheduled(storage: DurableObjectStorage, pack: string, scheduledAt: number) {
  if(!Number.isSafeInteger(scheduledAt) || scheduledAt<0)throw Error('Invalid scheduled time');
  const minute=Math.floor(scheduledAt/60000);
  return storage.transaction(async txn => {
    if (pack==='resources') {
      const previous=await txn.get<number>('lastResourceMinute');
      if (previous!=null && previous>=minute) return false;
      await txn.put('lastResourceMinute',minute);
      return true;
    }
    if (!retainedPacks.includes(pack)) throw Error('Invalid scheduled pack');
    const jobs = await txn.get<ScheduledJobs>(scheduledKey) || {};
    if (jobs[pack] && Math.floor(jobs[pack].scheduledAt/60000)>=minute) return false;
    jobs[pack] = {pack, scheduledAt, state:'pending'};
    await txn.put(scheduledKey, jobs);
    return true;
  });
}

function pendingJob(jobs: ScheduledJobs) {
  return Object.values(jobs).filter(job=>job.state==='pending')
    .sort((a,b)=>a.scheduledAt-b.scheduledAt)[0];
}

export async function nextScheduled(storage: DurableObjectStorage): Promise<ScheduledJob | undefined> {
  return pendingJob(await storage.get<ScheduledJobs>(scheduledKey) || {});
}

/** Reserve the occurrence before dispatch. Never re-issue an interrupted job. */
export async function startScheduled(storage: DurableObjectStorage, leaseUntil:number) {
  return storage.transaction(async txn=>{
    await checkLease(txn,leaseUntil);
    const jobs=await txn.get<ScheduledJobs>(scheduledKey) || {};
    const job=pendingJob(jobs);
    if (!job) return;
    job.state='running';
    await txn.put(scheduledKey,jobs);
    return job;
  });
}

async function settleJob(txn: DurableObjectTransaction, job: ScheduledJob, state: 'success'|'failed'|'unknown') {
  const jobs = await txn.get<ScheduledJobs>(scheduledKey) || {};
  if (jobs[job.pack]?.scheduledAt === job.scheduledAt) {
    jobs[job.pack] = {...job, state};
    await txn.put(scheduledKey, jobs);
  }
}

export async function settleScheduled(storage: DurableObjectStorage, job: ScheduledJob, state: 'success'|'failed'|'unknown') {
  await storage.transaction(txn=>settleJob(txn,job,state));
}

export async function checkLease(storage: DurableObjectStorage | DurableObjectTransaction, leaseUntil: number) {
  if (await storage.get('maintenanceLease')!==leaseUntil || Date.now()>=leaseUntil) {
    throw Error('Maintenance lease expired');
  }
}

export async function commitMaintenance(
  storage: DurableObjectStorage, leaseUntil:number, job:ScheduledJob|undefined,
  receipt: {status:'success'|'failed'|'unknown'; [key:string]:unknown},
) {
  await storage.transaction(async txn=>{
    await checkLease(txn,leaseUntil);
    if(job)await settleJob(txn,job,receipt.status);
    const progress=await txn.get<Progress>('maintenanceProgress');
    if(progress?.leaseUntil===leaseUntil && progress.scheduledAt!==undefined){
      const end=Date.now();
      const timing={
        scheduledAt:progress.scheduledAt,
        elapsedMs:Math.max(0,end-progress.startedAt),
        phases:phaseDurations(progress,end),
      };
      const triggerPack=progress.triggerPack;
      await txn.put('maintenanceStatus',{...receipt,timing,...(triggerPack ? {triggerPack} : {})});
      // Only a caller loss needs an additional history update. Do not copy
      // response details, internal keys, or a later job's result.
      if(progress.deliveryLost && triggerPack){
        const rows=await txn.get<DeliveryFailure[]>('scheduleDeliveryFailures') || [];
        const row=rows.find(r=>r.scheduledAt===progress.scheduledAt && r.pack===triggerPack);
        if(row){
          row.completion={status:receipt.status,elapsedMs:timing.elapsedMs};
          await txn.put('scheduleDeliveryFailures',rows);
        }
      }
    } else {
      await txn.put('maintenanceStatus',receipt);
    }
  });
}

export async function scheduledStatus(storage: DurableObjectStorage) {
  return Object.values(await storage.get<ScheduledJobs>(scheduledKey) || {});
}

type Controller = {
  maintain(pack: string): Promise<unknown>;
  operationDiagnostics(): Promise<{leaseUntil: number | null}>;
};

/** Keep HTTP operator calls within the known-working, checkpointed batch window. */
export function maintenancePackForRequest(pack: string): string {
  return pack === 'resources-recovery' ? 'resources' : pack;
}

/** Cold restore happens before acquiring a lease. Retry readiness only. */
export async function scheduledMaintenance(
  app: Pick<Controller, 'maintain'>,
  pack: string,
  pause: (ms: number) => Promise<void> = ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
) {
  for (let attempt=0; attempt<3; attempt++) {
    try { return await app.maintain(pack); }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes('DATA_RUNTIME_NOT_READY') || attempt === 2) throw error;
      await pause(30000);
    }
  }
}

/** Report a held safety lease without clearing it or disguising it as an outage. */
export async function maintenanceResponse(app: Controller, pack: string, redact: (error: unknown) => string, now = Date.now()) {
  try { return Response.json(await app.maintain(pack)); }
  catch (error) {
    const message = redact(error);
    if (message.includes('DATA_RUNTIME_NOT_READY')) return Response.json({error:{code:'SERVICE_RECOVERING',message:'The data runtime is not ready for this maintenance version.'}},{status:503,headers:{'Retry-After':'30','Cache-Control':'no-store'}});
    if (message.includes('Maintenance already running')) {
      let retryAfter = 60;
      try {
        const state = await app.operationDiagnostics();
        retryAfter = Math.max(1, Math.min(900, Math.ceil(((state.leaseUntil || now + 60000) - now) / 1000)));
      } catch { /* A missing diagnostic never authorizes clearing the lease. */ }
      return Response.json({error: {code: 'MAINTENANCE_BUSY', message: 'A maintenance safety lease is held; retry after it expires.', retryAfterSeconds: retryAfter}}, {status: 409, headers: {'Retry-After': String(retryAfter), 'Cache-Control': 'no-store'}});
    }
    return Response.json({error: {code: 'MAINTENANCE_FAILED', message}}, {status: 503, headers: {'Cache-Control': 'no-store'}});
  }
}

/** One hop for HTTP + www, preserving the path and query. */
export function canonicalRedirect(url: URL) {
  if (url.hostname === 'www.mcp.hk') return 'https://mcp.hk' + url.pathname + url.search;
  if (url.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(url.hostname)) {
    return 'https://' + url.host + url.pathname + url.search;
  }
  return null;
}

// The RPC and the controller lifetime share the *same* promise. A lost
// reply cannot arrange another dispatch. The RPC still awaits the full
// result and propagates failures, including loss of the ownership lease.
export function ownScheduled<T>(
  ctx: Pick<DurableObjectState,'waitUntil'>, run:()=>Promise<T>,
):Promise<T>{
  const task=run();
  ctx.waitUntil(task.then(()=>undefined,()=>undefined));
  return task;
}

/** Keep a bounded private record of failures even after the next good checkpoint. */
export async function runScheduledTick(
  storage: DurableObjectStorage, pack: string, scheduledAt: number, run: () => Promise<unknown>,
) {
  const start = Date.now();
  try { return await run(); }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    const lease = await storage.get<number>('maintenanceLease');
    const deferred = message === 'Maintenance already running' && !!lease && lease > Date.now();
    const reason = deferred ? 'busy' : message === 'DATA_RUNTIME_NOT_READY' ? 'not_ready'
      : message === 'Maintenance failed; previous backup retained' ? 'maintenance_failed' : 'runtime_error';
    const last = await storage.get<{status:string;attemptedAt?:string;error?:string}>('maintenanceStatus');
    const failure = (last?.status === 'failed' || last?.status === 'unknown') && Date.parse(last.attemptedAt || '') >= start
      ? last.error : undefined;
    const entry = {pack, scheduledAt, reason, leaseUntil:lease || null, elapsedMs:Date.now()-start, failure};
    await storage.transaction(async txn => {
      const issues = await txn.get<unknown[]>('recentScheduleIssues') || [];
      await txn.put('recentScheduleIssues', [entry,...issues.slice(0,19)]);
    });
    // Infrequent work was already durably enqueued. No retry or lease change here.
    if (deferred) return {status:'deferred',reason,leaseUntil:lease};
    throw error;
  }
}

type Phase = 'select' | 'container' | 'checkpoint' | 'backup' | 'racing' | 'overview' | 'cleanup';
type Progress = {
  pack:string; phase:Phase; startedAt:number; leaseUntil:number;
  scheduledAt?:number; triggerPack?:string; deliveryLost?:boolean; phaseStartedAt?:number; phases?:Partial<Record<Phase,number>>;
};

function phaseDurations(progress:Progress,now:number){
  return {...progress.phases,
    [progress.phase]:Math.max(0,now-(progress.phaseStartedAt??progress.startedAt)),
  };
}

export function maintenanceFailure(response: Response) {
  const detail = response.headers.get('X-Mcp-Maintenance-Failure') || '';
  return 'Maintenance source returned ' + response.status +
    (response.status === 500 && /^(racing|review|prune|checkpoint)\/(sqlite|io|validation|limit|internal)$/.test(detail)
      ? ' (' + detail + ')' : '');
}

// The deadline doubles as the ownership token. A terminated invocation cannot
// run a catch/finally block. Preserve its last confirmed phase on the next claim.
export async function claimMaintenance(storage: DurableObjectStorage, pack: string, scheduledAt?:number, triggerPack?:string) {
  return storage.transaction(async txn => {
    const startedAt = Date.now();
    if ((await txn.get<number>('maintenanceLease') || 0) > startedAt) throw Error('Maintenance already running');
    const prior = await txn.get<Progress>('maintenanceProgress');
    if (prior) {
      const jobs=await txn.get<ScheduledJobs>(scheduledKey) || {};
      for (const job of Object.values(jobs)) {
        if (job.state==='running') job.state='unknown';
      }
      await txn.put(scheduledKey,jobs);
      const history = await txn.get<Progress[]>('interruptedMaintenance') || [];
      await txn.put('interruptedMaintenance', [prior, ...history.slice(0,19)]);
    }
    const leaseUntil = startedAt + 15 * 60000;
    await txn.delete('seedOwner');
    await txn.put('maintenanceLease', leaseUntil);
    await txn.put('maintenanceProgress', {pack, phase:'select', startedAt, leaseUntil, ...(scheduledAt!==undefined ? {scheduledAt} : {}),...(triggerPack ? {triggerPack} : {})});
    return leaseUntil;
  });
}

export async function markMaintenance(storage: DurableObjectStorage, leaseUntil: number, pack: string, phase: Phase) {
  await storage.transaction(async txn => {
    const prior = await txn.get<Progress>('maintenanceProgress');
    if (prior?.leaseUntil !== leaseUntil || (await txn.get('maintenanceLease')) !== leaseUntil || Date.now() >= leaseUntil) {
      throw Error('Maintenance lease expired');
    }
    const phaseStartedAt=Date.now();
    await txn.put('maintenanceProgress', {...prior,pack,phase,phaseStartedAt,
      phases:phaseDurations(prior,phaseStartedAt)});
  });
}

export async function finishMaintenance(storage: DurableObjectStorage, leaseUntil: number) {
  await storage.transaction(async txn => {
    if (await txn.get('maintenanceLease') !== leaseUntil || Date.now() >= leaseUntil) return;
    await txn.delete('maintenanceProgress');
    await txn.delete('maintenanceLease');
  });
}

// An interrupted RPC can bypass the controller's catch block entirely.
// Record only transport flags on a fresh stub. Never replay collection.
export type DeliveryFailure = {
  pack:string; scheduledAt:number; elapsedMs:number;
  retryable:boolean; overloaded:boolean; remote:boolean;
  completion?:{status:'success'|'failed'|'unknown';elapsedMs:number};
};

type ScheduledControllerStub = {
  runScheduled(pack:string,scheduledAt:number):Promise<unknown>;
  recordDeliveryFailure(entry:DeliveryFailure):Promise<void>;
};

export async function deliverScheduled(
  connect:()=>ScheduledControllerStub, pack:string,scheduledAt:number,
) {
  const started = Date.now();
  try {
    await connect().runScheduled(pack,scheduledAt);
  } catch (error) {
    const flags: Partial<Pick<DeliveryFailure,"retryable"|"overloaded"|"remote">> =
      error instanceof Error ? error as Error & Partial<DeliveryFailure> : {};
    const entry = {
      pack,scheduledAt,elapsedMs:Date.now()-started,
      retryable:flags.retryable===true, overloaded:flags.overloaded===true, remote:flags.remote===true,
    };
    // Avoid sending more work to an overloaded object.
    if (!entry.overloaded) {
      try { await connect().recordDeliveryFailure(entry); }
      catch { console.error(JSON.stringify({event:'schedule_receipt_unavailable',...entry})); }
    } else {
      console.error(JSON.stringify({event:'schedule_overload',...entry}));
    }
    throw error;
  }
}

export async function recordDeliveryFailure(storage:DurableObjectStorage, entry:DeliveryFailure) {
  await storage.transaction(async txn=>{
    const rows=await txn.get<DeliveryFailure[]>('scheduleDeliveryFailures') || [];
    if(rows.some(row=>row.pack===entry.pack && row.scheduledAt===entry.scheduledAt)) return;
    const progress=await txn.get<Progress>('maintenanceProgress');
    // A failure receipt can arrive after another job has taken ownership.
    const {pack,scheduledAt,elapsedMs,retryable,overloaded,remote}=entry;
    const observed:DeliveryFailure & {phase?:Phase;phaseElapsedMs?:number}=
      {pack,scheduledAt,elapsedMs,retryable,overloaded,remote};
    if(progress?.scheduledAt===scheduledAt && (!progress.triggerPack || progress.triggerPack===pack)){
      observed.phase=progress.phase;
      observed.phaseElapsedMs=Math.max(0,Date.now()-(progress.phaseStartedAt??progress.startedAt));
      if(progress.triggerPack)await txn.put('maintenanceProgress',{...progress,deliveryLost:true});
    }
    // A commit can beat the fresh connection, even before lease release.
    const last=await txn.get<{triggerPack?:string;status:'success'|'failed'|'unknown';
      timing?:{scheduledAt:number;elapsedMs:number}}>('maintenanceStatus');
    if(last?.triggerPack===pack && last.timing?.scheduledAt===scheduledAt){
      observed.completion={status:last.status,elapsedMs:last.timing.elapsedMs};
    }
    await txn.put('scheduleDeliveryFailures',[observed,...rows.slice(0,19)]);
  });
}


// Only the live owner can proceed. Each leg is sent once. A 204 means that
// review completed on one backend, never that an R2 backup was committed.
export async function scheduledReview(
  request:(path:string,ticket:string)=>Promise<Response>,
  beforeCheckpoint:()=>Promise<void>,
) {
  const ticket=crypto.randomUUID().replaceAll('-','');
  const review=await request('/__ops/refresh?pack=resources',ticket);
  if(!review.ok)return review;
  if(review.status!==204){
    await review.body?.cancel();
    throw Error('Review acknowledgement missing');
  }
  await beforeCheckpoint();
  return request('/__ops/backup',ticket);
}

// Keep the existing failure-report RPC open for the one task it observed.
// This object is instance-local. After a reset there is nothing to join;
// persisted progress and the original lease remain the sole authority.
export class ScheduledOwners {
  private readonly running=new Map<string,Promise<void>>();

  async run<T>(pack:string,at:number,dispatch:()=>Promise<T>):Promise<T>{
    const key=pack+':'+at;
    if(this.running.has(key))throw Error('Duplicate scheduled owner');
    const task=Promise.resolve().then(dispatch);
    this.running.set(key,task.then(()=>undefined,()=>undefined));
    try{return await task;}
    finally{this.running.delete(key);}
  }

  async report(storage:DurableObjectStorage,entry:DeliveryFailure){
    const original=this.running.get(entry.pack+':'+entry.scheduledAt);
    await recordDeliveryFailure(storage,entry);
    // Await only. No new invocation, lease change or retry. The caller
    // still propagates the first error regardless of controller outcome.
    if(original)await original;
  }
}
