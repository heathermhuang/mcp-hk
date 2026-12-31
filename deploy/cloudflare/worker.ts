import {hkexDailyBackup,hkexDailyBackupAdmission} from './hkex-daily-backup';
import {sfcBackup,sfcBackupAdmission} from './sfc-backup';
import {officialBackup,officialBackupAdmission} from './official-backup';
import {companyDownloads,publishCompanyDownload} from './company-downloads';
import { Container } from '@cloudflare/containers';
import { DurableObject } from 'cloudflare:workers';
import {AgentAuthService,isAgentAuthPath,protectedDataPath,dataRequestHeaders,poppyDiscovery} from './agent-auth';
import {discoveryTarget,discoveryLinks} from './discovery';
import { scheduledPack } from './cron';
import {ownScheduled, scheduledReview, deliverScheduled, ScheduledOwners, type DeliveryFailure, canonicalRedirect, runScheduledTick, claimMaintenance, markMaintenance, finishMaintenance, maintenanceFailure} from './maintenance';
import {maintenanceResponse, maintenanceRuntimeReady, EXPECTED_RACING_POLICY, scheduledMaintenance, maintenancePackForRequest, EXPECTED_PACKING, EXPECTED_REVIEW_POLICY, enqueueScheduled, startScheduled, checkLease, commitMaintenance, scheduledStatus} from './maintenance';
import {probePublicSource} from './source-probe';
import {relayApprovedSource} from './source-relay';
import {saveOverview, serveOverview} from './overview';
import {normalizeBackendResponse, recoveringResponse} from './recovery';
import {committedBackup, saveBackup, requireCheckpoint, safeOperationError, pruneCheckpoints, RESOURCE_CHECKPOINT_RETENTION_HOURS} from './backup';
import {completeRacingPublication} from './racing-publication';
import {RacingAdmission} from './racing-admission';
import {curatedContainerEnv} from './curated';
import {UsageStore, LIMITS, UNCLASSIFIED_TOOL, clientKey, describeRequest, isTrackedTool, meterResponse} from './usage';
import {AttributionStore, requestAttribution, usageOptOut} from './usage-attribution';

function usageIngressHeaders(request: Request): Headers {
  const headers = dataRequestHeaders(request);
  if (usageOptOut(request)) headers.set('x-mcp-analytics-opt-out', '1');
  return headers;
}


async function authorized(request: Request, token: string): Promise<boolean> {
  if (!token) return false;
  const encoder = new TextEncoder();
  const a = await crypto.subtle.digest('SHA-256', encoder.encode(request.headers.get('authorization') || ''));
  const b = await crypto.subtle.digest('SHA-256', encoder.encode(`Bearer ${token}`));
  return crypto.subtle.timingSafeEqual(a, b);
}

class BodyLimitError extends Error {
  bytesRead: number;
  constructor(bytesRead: number) {super('Body exceeds limit');this.bytesRead=bytesRead;}
}
async function boundedBody(request: Request | Response, limit: number): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = []; let length = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) { await reader.cancel(); throw new BodyLimitError(length); }
    parts.push(value);
  }
  const result = new Uint8Array(length); let offset = 0;
  for (const p of parts) { result.set(p, offset); offset += p.length; }
  return result;
}

export class AgentAuth extends DurableObject<Env> {
  private service: AgentAuthService;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx,env);
    this.service=new AgentAuthService(ctx.storage.sql,env.PUBLIC_ORIGIN);
    ctx.blockConcurrencyWhile(()=>this.service.init());
  }
  async fetch(request: Request): Promise<Response> {
    if(!await this.ctx.storage.getAlarm())await this.ctx.storage.setAlarm(Date.now()+3600000);
    return this.service.handle(request);
  }
  async alarm(): Promise<void> {
    this.service.cleanup();
    if(this.service.hasExpiringRecords())await this.ctx.storage.setAlarm(Date.now()+3600000);
  }
  async revokeAll(): Promise<void> {this.service.revokeAll();}
}

export class McpContainer extends Container<Env> {
  racingAdmission(input:{action:string;id?:string;isolationId?:string;layoutId?:string;meetingDay?:string;referenceId?:string;inspectionId?:string;evidenceSha256?:string;state?:string;bytes?:number;code?:string|null}){
    const admission=new RacingAdmission(this.ctx.storage.sql);
    if(input.action==='verify_timeout')return admission.verifyTimeout(String(input.id));
    if(input.action==='isolate_timeout')return admission.isolateTimeout(String(input.id),String(input.meetingDay));
    if(input.action==='verify_layout')return admission.verifyLayout(String(input.id),String(input.isolationId));
    if(input.action==='isolate_layout')return admission.isolateLayout(String(input.id),String(input.isolationId),String(input.meetingDay));
    if(input.action==='reserve')return admission.reserve(String(input.id),Date.now(),input.isolationId,input.meetingDay,input.layoutId);
    if(input.action==='inspect_redirect')return admission.reserveRedirectInspection(String(input.referenceId),String(input.id));
    if(input.action==='inspect_redirect_shape')return admission.reserveRedirectInspection(String(input.referenceId),String(input.id),Date.now(),true);
    if(input.action==='isolate_incomplete_meeting')return admission.isolateMeeting(String(input.id),String(input.evidenceSha256));
    if(input.action==='review_archive_redirect')return admission.reviewArchiveRedirect(String(input.id),String(input.inspectionId),String(input.evidenceSha256));
    if(input.action==='settle')return admission.settle(String(input.id),String(input.state),Number(input.bytes),input.code??null);
    if(input.action==='status')return admission.report();
    throw new Error('RACING_ADMISSION_ACTION');
  }
  private downloads = companyDownloads(this.env.BACKUPS);
  defaultPort = 8000;
  // Keep the runtime warm across the five-minute review cadence.
  sleepAfter = '10m';
  envVars = {
    ...curatedContainerEnv(this.env,this.env.CURATED_BACKEND_ORIGIN),
    MCP_HK_DATABASE: '/data/mcp-hk.sqlite3', HOST: '0.0.0.0', PORT: '8000',
    MCP_HK_OPS_TOKEN: this.env.OPS_TOKEN,
    MCP_HK_BOOTSTRAP_URL: `${this.env.BOOTSTRAP_ORIGIN}/__ops/snapshot`,
    MCP_HK_EDGE_MODE: 'true',
    MCP_HK_ALLOWED_HOSTS: 'mcp.hk,mcp-hk.measurable.workers.dev,localhost,127.0.0.1,container',
    MCP_HK_ALLOWED_ORIGINS: 'https://mcp.hk,https://mcp-hk.measurable.workers.dev,http://localhost:8000',
  };
  entrypoint = ['mcp-hk-container'];

  hkexDailyBackupAdmission(bytes:number,write:boolean):boolean {return hkexDailyBackupAdmission(this.ctx.storage.sql,bytes,write);}
  sfcBackupAdmission(bytes:number,write:boolean):boolean {return sfcBackupAdmission(this.ctx.storage.sql,bytes,write);}

  officialBackupAdmission(bytes:number,write:boolean):boolean {return officialBackupAdmission(this.ctx.storage.sql,bytes,write);}

  usageReport(days: number) { return new UsageStore(this.ctx.storage.sql).report(days); }

  private attribution?: AttributionStore;

  private attributionStore() {
    return this.attribution ??= new AttributionStore(this.ctx.storage.sql);
  }

  adoptionReport() {
    const report = this.attributionStore().adoption();
    const reconcile = (week: typeof report.latest) => {
      const day = (date: string) => Date.parse(date) / 86_400_000;
      const rows = this.ctx.storage.sql.exec<{operation:string;n:number}>(
        "SELECT operation,SUM(requests) n FROM usage_daily WHERE protocol='mcp' AND day BETWEEN ? AND ? GROUP BY operation",
        day(week.start), day(week.through));
      let total=0;
      for (const row of rows) if (isTrackedTool(row.operation)) total+=row.n;
      const observedDays = this.ctx.storage.sql.exec<{n:number}>(
        "SELECT COUNT(DISTINCT day) n FROM usage_daily WHERE protocol='mcp' AND day BETWEEN ? AND ?",
        day(week.start), day(week.through)).one().n;
      return {...week,observedDays,attributionGap:total-week.registered};
    };
    return {...report,previous:reconcile(report.previous),latest:reconcile(report.latest),current:reconcile(report.current)};
  }

  attributionReport(days: number) {
    const now = Date.now();
    return {...this.attributionStore().report(days,now), mcpTraffic:new UsageStore(this.ctx.storage.sql).mcpTraffic(days,now)};
  }

  private usageSnapshot?: {until: number; report: ReturnType<UsageStore['publicReport']>};

  publicUsageReport() {
    const now = Date.now();
    if (!this.usageSnapshot || now >= this.usageSnapshot.until) {
      this.usageSnapshot = {until: now + 10_000, report: new UsageStore(this.ctx.storage.sql).publicReport(now)};
    }
    return this.usageSnapshot.report;
  }

  async publishCompanyExport(input: unknown) {
    const owner = await this.claimSeedLease();
    try {return await publishCompanyDownload(this.env.BACKUPS,input);}
    finally {await this.releaseSeedLease(owner);}
  }

  private async acceptRacingCandidate(response: Response, receipt: Awaited<ReturnType<typeof saveBackup>>, guard:()=>Promise<void>) {
    return completeRacingPublication(response,receipt,
      (version,digest)=>this.containerFetch(`${this.env.PUBLIC_ORIGIN}/__ops/racing/qualify`,{method:'POST',headers:{'Authorization':`Bearer ${this.env.OPS_TOKEN}`,'x-mcp-edge-token':this.env.OPS_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({version,backupSha256:digest})}),
      accepted=>saveBackup(this.env,accepted,'racing-accepted',false,guard));
  }

  async racingOperation(body: Uint8Array) {
    const health=await this.containerFetch(`${this.env.PUBLIC_ORIGIN}/healthz`,{headers:{'x-mcp-edge-token':this.env.OPS_TOKEN},signal:AbortSignal.timeout(15000)});
    if(!health.ok||JSON.parse(new TextDecoder().decode(await boundedBody(health,2000))).racingPipeline!=='results-r2-v1')throw new Error('RACING_PIPELINE_RUNTIME_NOT_READY');
    const owner=await this.claimSeedLease();
    try {
      const input=JSON.parse(new TextDecoder().decode(body));
      if(input.action==='profile_import')new RacingAdmission(this.ctx.storage.sql).verifyProfileImport(input.captures,input.admissions);
      if(input.action==='import'){
        const attempts=input.bundle?.attempts;if(!Array.isArray(attempts)||attempts.length>200)throw new Error('RACING_IMPORT_ATTEMPTS');
        const events=[];
        for(const attempt of attempts){
          if(typeof attempt.url!=='string'||!attempt.url.startsWith('https://racing.hkjc.com/')||!['success','reviewed_parser','reviewed_layout','reviewed_input'].includes(attempt.state))throw new Error('RACING_IMPORT_RECEIPT');
          const raw=new TextEncoder().encode(attempt.url+'\0'+attempt.at),hash=await crypto.subtle.digest('SHA-256',raw);
          events.push({id:'import-'+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join(''),at:Number(attempt.at)*1000,bytes:Number(attempt.bytes)});
        }
        new RacingAdmission(this.ctx.storage.sql).seed(events);
      }
      const response=await this.containerFetch(`${this.env.PUBLIC_ORIGIN}/__ops/racing`,{method:'POST',headers:{'Authorization':`Bearer ${this.env.OPS_TOKEN}`,'x-mcp-edge-token':this.env.OPS_TOKEN,'Content-Type':'application/json'},body});
      if(!response.ok){await response.body?.cancel();throw new Error('RACING_OPERATION_REJECTED');}
      const inspection=response.headers.get('X-Racing-Inspection');
      if(inspection&&inspection.length>4096){await response.body?.cancel();throw new Error('RACING_INSPECTION_RECEIPT_BOUND');}
      let inspectionReceipt;
      try {
        inspectionReceipt=inspection===null?undefined:JSON.parse(inspection);
        if(inspection!==null&&(!inspectionReceipt||typeof inspectionReceipt!=='object'||Array.isArray(inspectionReceipt)||!['inspect_redirect','inspect_redirect_shape'].includes(input.action)||inspectionReceipt.originalAttempt!==input.attempt||inspectionReceipt.originalHoldRetained!==true))throw new Error('invalid');
      } catch {await response.body?.cancel();throw new Error('RACING_INSPECTION_RECEIPT_INVALID');}
      const guard=()=>this.checkSeedLease(owner);
      const receipt=await saveBackup(this.env,response,'racing-operator',false,guard);
      return {...await this.acceptRacingCandidate(response,receipt,guard),...(inspectionReceipt?{inspection:inspectionReceipt}:{})};
    } finally {await this.releaseSeedLease(owner);}
  }

  private readonly scheduledOwners=new ScheduledOwners();

  async recordDeliveryFailure(entry: DeliveryFailure) {
    await this.scheduledOwners.report(this.ctx.storage,entry);
  }

  async runScheduled(pack: string, scheduledAt: number) {
    return ownScheduled(this.ctx,async()=>{
      if (!await enqueueScheduled(this.ctx.storage, pack, scheduledAt)) return {status:'duplicate'};
      const owner={maintain:(name:string)=>this.maintain(name,scheduledAt,pack)};
      return this.scheduledOwners.run(pack,scheduledAt,()=>
        runScheduledTick(this.ctx.storage, pack, scheduledAt, () => scheduledMaintenance(owner,'scheduled')));
    });
  }

  async fetch(request: Request): Promise<Response> {
    const started = Date.now(), url = new URL(request.url);
    if (url.pathname.startsWith('/__ops/')) return new Response('Not found', {status: 404});
    const usage = new UsageStore(this.ctx.storage.sql);
    let observation: {operation: string; facts: Awaited<ReturnType<typeof requestAttribution>>} | undefined;
    const save: Parameters<typeof meterResponse>[4] = (op,status,outcome,bytesIn,bytesOut,items,duration,category) => {
      const now = Date.now();
      usage.record(op,status,outcome,bytesIn,bytesOut,items,duration,now);
      if (!observation) return;
      try {
        const store = this.attributionStore();
        const {operation, facts} = observation;
        this.ctx.storage.transactionSync(() => store.record(op.protocol,operation,facts,category,now));
      } catch { console.error(JSON.stringify({event:'usage_attribution_write_failed'})); }
    };
    const key = await clientKey(request.headers.get('x-mcp-client-ip') || 'unknown',this.env.OPS_TOKEN);
    const preliminary=usage.quota(key,0,Date.now(),false);
    if (!preliminary.allowed) {
      const response=Response.json({error:{code:'RATE_LIMITED',scope:preliminary.scope}},{status:429,headers:{'Retry-After':String(preliminary.retryAfter),'RateLimit-Limit':String(LIMITS.perMinute),'RateLimit-Remaining':'0','RateLimit-Reset':String(preliminary.retryAfter),'Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After'}});
      const metered=meterResponse(response,describeRequest(request),0,started,save);
      this.ctx.waitUntil(metered.done);return metered.response;
    }
    let body: Uint8Array | undefined;
    if (!['GET','HEAD'].includes(request.method)) {
      try { body = await boundedBody(request, LIMITS.bodyBytes); }
      catch (error) {
        const admission=usage.quota(key,0);
        const response=admission.allowed ? Response.json({error:{code:'BODY_TOO_LARGE'}},{status:413,headers:{'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}}) : Response.json({error:{code:'RATE_LIMITED',scope:admission.scope}},{status:429,headers:{'Retry-After':String(admission.retryAfter),'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}});
        const metered=meterResponse(response,describeRequest(request),error instanceof BodyLimitError ? error.bytesRead : 0,started,save);
        this.ctx.waitUntil(metered.done);return metered.response;
      }
    }
    const op = describeRequest(request,body);
    const observedOperation = op.protocol === 'mcp' && (isTrackedTool(op.operation) || op.operation === UNCLASSIFIED_TOOL)
      ? op.operation : url.pathname === '/api/v1/properties/building' && request.method === 'GET' ? 'property_building' : null;
    if (observedOperation) {
      try {
        observation = {operation: observedOperation, facts: await requestAttribution(request,this.env.OPS_TOKEN,started)};
      } catch { console.error(JSON.stringify({event:'usage_attribution_classification_failed'})); }
    }
    const quota = usage.quota(key,op.sourceCalls);
    const rateHeaders = {'RateLimit-Limit':String(LIMITS.perMinute),'RateLimit-Remaining':String(quota.remaining),'RateLimit-Reset':String(Math.max(1,Math.ceil(quota.reset-Date.now()/1000))),'Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, MCP-Protocol-Version, Mcp-Session-Id'};
    if (!quota.allowed) {
      const response = Response.json({error:{code:'RATE_LIMITED',message:'Request or source budget exceeded',scope:quota.scope}},{status:429,headers:{...rateHeaders,'Retry-After':String(quota.retryAfter)}});
      const metered = meterResponse(response,op,body?.length || 0,started,save);
      this.ctx.waitUntil(metered.done); return metered.response;
    }
    if (url.pathname === '/mcp' && body) {
      let batch = false;
      try { batch = Array.isArray(JSON.parse(new TextDecoder().decode(body))); } catch { /* Backend handles JSON-RPC parse errors. */ }
      if (batch) {
        const response = Response.json({error:{code:'BATCH_NOT_SUPPORTED',message:'Send one JSON-RPC operation per request'}},{status:400,headers:rateHeaders});
        const metered = meterResponse(response,op,body.length,started,save);
        this.ctx.waitUntil(metered.done); return metered.response;
      }
    }
    // Repeat the boundary at the data-controller hop, retaining only the identity
    // already replaced by the trusted edge Worker for quota accounting.
    const headers = dataRequestHeaders(request,request.headers.get('x-mcp-client-ip')||'unknown');
    for (const header of ['x-mcp-usage-exclude','x-mcp-usage-external','x-mcp-usage-internal','x-mcp-usage-test','x-mcp-usage-client','x-mcp-usage-installation','x-mcp-analytics-opt-out']) headers.delete(header);
    headers.set('x-mcp-edge-token', this.env.OPS_TOKEN);
    headers.set('x-mcp-racing-budget',JSON.stringify(new RacingAdmission(this.ctx.storage.sql).report()));
    const forwarded = new Request(request.url, {method: request.method, headers, body: body ?? request.body, redirect:'manual'});
    let response: Response;
    try { response = await this.downloads(forwarded) || await this.containerFetch(forwarded); }
    catch { response = recoveringResponse(this.env.RELEASE_COMMIT); }
    response = await normalizeBackendResponse(response,this.env.RELEASE_COMMIT);
    const result = new Response(response.body,response);
    for (const [name,value] of Object.entries(rateHeaders)) result.headers.set(name,value);
    result.headers.set('Access-Control-Expose-Headers','RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, MCP-Protocol-Version, Mcp-Session-Id');
    const metered = meterResponse(result,op,body?.length || 0,started,save);
    this.ctx.waitUntil(metered.done); return metered.response;
  }

  async maintain(pack: string, scheduledAt?:number, triggerPack?:string) {
    new UsageStore(this.ctx.storage.sql).cleanup();
    try { this.attributionStore().cleanup(); }
    catch { console.error(JSON.stringify({event:'usage_attribution_cleanup_failed'})); }
    new RacingAdmission(this.ctx.storage.sql).cleanup();
    const now = Date.now();
    const lease = await this.ctx.storage.get<number>('maintenanceLease');
    if (lease && lease > now) throw new Error('Maintenance already running');
    // A rollout can serve the new Worker before the data image is ready. Never
    // claim a long safety lease for a job that cannot run on that image yet.
    try {
      const response = await this.containerFetch(`${this.env.PUBLIC_ORIGIN}/healthz`, {headers:{'x-mcp-edge-token':this.env.OPS_TOKEN},signal:AbortSignal.timeout(15000)});
      const bytes = await boundedBody(response, 2000);
      if (!response.ok || !maintenanceRuntimeReady(JSON.parse(new TextDecoder().decode(bytes)))) throw new Error('DATA_RUNTIME_NOT_READY');
    } catch { throw new Error('DATA_RUNTIME_NOT_READY'); }
    const leaseUntil = await claimMaintenance(this.ctx.storage, pack, scheduledAt, triggerPack);
    const phase = (step: Parameters<typeof markMaintenance>[3]) => markMaintenance(this.ctx.storage,leaseUntil,pack,step);
    let interrupted = false;
    let scheduled;
    try {
      const automatic = pack === 'scheduled';
      if (automatic) {
        scheduled = await startScheduled(this.ctx.storage,leaseUntil);
        pack = scheduled?.pack || 'resources';
      }
      await phase('container');
      interrupted = true;
      const path = pack === 'backup' ? '/__ops/backup' : `/__ops/refresh?pack=${pack}`;
      const invoke = (endpoint:string,ticket?:string) => this.containerFetch(
        this.env.PUBLIC_ORIGIN+endpoint, {method:'POST',headers:{
          'Authorization': 'Bearer '+this.env.OPS_TOKEN, 'x-mcp-edge-token':this.env.OPS_TOKEN,
          ...(ticket ? {'X-Mcp-Review-Ticket':ticket} : {}),
        }});
      const response = automatic && pack==='resources'
        ? await scheduledReview(invoke,()=>phase('checkpoint'))
        : await invoke(path);
      if (!response.ok) {
        interrupted = response.status===409;
        await response.body?.cancel().catch(() => {});
        throw new Error(maintenanceFailure(response));
      }
      await phase('backup');
      const guard=()=>checkLease(this.ctx.storage,leaseUntil);
      const saved = await saveBackup(this.env, response, pack, automatic, guard);
      await phase('racing');
      const receipt = await this.acceptRacingCandidate(response,saved,guard);
      interrupted = false;
      await phase('overview');
      let overview;
      try { overview = await this.publishOverview(); }
      catch (error) { overview = {status: 'failed', error: safeOperationError(error, this.env.OPS_TOKEN)}; }
      await phase('cleanup');
      await commitMaintenance(this.ctx.storage,leaseUntil,scheduled,{status:'success',...receipt,overview});
      try { await pruneCheckpoints(this.env.BACKUPS, this.ctx.storage); }
      catch (error) { console.error(JSON.stringify({event:'checkpoint_cleanup_failed', error:safeOperationError(error,this.env.OPS_TOKEN)})); }
      return receipt;
    } catch (error) {
      await commitMaintenance(this.ctx.storage,leaseUntil,scheduled,{status: interrupted ? 'unknown' : 'failed', attemptedAt: new Date().toISOString(), pack, error: safeOperationError(error, this.env.OPS_TOKEN)});
      throw new Error('Maintenance failed; previous backup retained');
    } finally {
      // No completed container/backup response: keep the lease and phase until expiry.
      if (!interrupted) await finishMaintenance(this.ctx.storage,leaseUntil);
    }
  }

  async publishOverview() {
    const response = await this.containerFetch(`${this.env.PUBLIC_ORIGIN}/api/v1/coverage`, {headers: {'x-mcp-edge-token': this.env.OPS_TOKEN}, signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error(`Coverage returned ${response.status}`);
    const bytes = await boundedBody(response, 100000);
    return saveOverview(this.env, JSON.parse(new TextDecoder().decode(bytes)));
  }

  async claimSeedLease() {
    const owner = crypto.randomUUID();
    const acquired = await this.ctx.storage.transaction(async txn => {
      if ((await txn.get<number>('maintenanceLease') || 0) > Date.now()) return false;
      await txn.put('maintenanceLease', Date.now() + 15 * 60000);
      await txn.put('seedOwner', owner); return true;
    });
    if (!acquired) throw new Error('Maintenance already running');
    return owner;
  }

  async checkSeedLease(owner: string) {
    await this.ctx.storage.transaction(async txn=>{
      if (!owner || (await txn.get('seedOwner'))!==owner ||
          (await txn.get<number>('maintenanceLease')||0)<=Date.now()) throw Error('Seed lease expired');
    });
  }

  async releaseSeedLease(owner: string) {
    await this.ctx.storage.transaction(async txn => {
      if (await txn.get<string>('seedOwner') !== owner) return;
      await txn.delete('seedOwner'); await txn.delete('maintenanceLease');
    });
  }

  async restartFromCheckpoint(sha256: string) {
    const owner=await this.claimSeedLease();
    try {
      await requireCheckpoint(this.env, sha256);
      await this.checkSeedLease(owner);
      await this.stop();
      return {status: 'stopped', checkpointSha256: sha256, recovery: 'Next request restores the accepted R2 checkpoint'};
    } finally { await this.releaseSeedLease(owner); }
  }

  async operationDiagnostics() {
    return {workerRelease: this.env.RELEASE_COMMIT || null, controllerContract:'checkpoint-ownership-4', credentialBoundary:'edge-and-controller-v1', maintenancePolicy: EXPECTED_REVIEW_POLICY, racingQueuePolicy: EXPECTED_RACING_POLICY, checkpointPacking: EXPECTED_PACKING, idleTimeout: this.sleepAfter, leaseUntil: await this.ctx.storage.get<number>('maintenanceLease') || null,
      seedLease: Boolean(await this.ctx.storage.get<string>('seedOwner')),
      maintenanceProgress: await this.ctx.storage.get('maintenanceProgress') || null,
      interruptedMaintenance: await this.ctx.storage.get('interruptedMaintenance') || [],
      scheduleDeliveryFailures: await this.ctx.storage.get('scheduleDeliveryFailures') || [],
      recentScheduleIssues: (await this.ctx.storage.get('recentScheduleIssues')) || [],
      now: Date.now(), maintenance: await this.operationsStatus(), scheduled: await scheduledStatus(this.ctx.storage)};
  }

  async operationsStatus() { return await this.ctx.storage.get('maintenanceStatus') || {status: 'not_run'}; }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if(isAgentAuthPath(url.pathname)&&url.origin!==env.PUBLIC_ORIGIN)return new Response('Use the canonical mcp.hk origin',{status:400,headers:{'Cache-Control':'no-store'}});
    const canonical=canonicalRedirect(url);
    if(canonical) return Response.redirect(canonical,308);
    if (url.pathname === '/.well-known/poppy.json') return poppyDiscovery(request, env.PUBLIC_ORIGIN);
    if(url.pathname.startsWith('/__sfc-backup/'))return sfcBackup(request,env,(bytes,write)=>env.APP.get(env.APP.idFromName('production')).sfcBackupAdmission(bytes,write));
    if(url.pathname.startsWith('/__hkex-daily-backup/'))return hkexDailyBackup(request,env,(bytes,write)=>env.APP.get(env.APP.idFromName('production')).hkexDailyBackupAdmission(bytes,write));
    if(url.pathname.startsWith('/__company-backup/'))return officialBackup(request,env,(bytes,write)=>env.APP.get(env.APP.idFromName('production')).officialBackupAdmission(bytes,write));
    if (isAgentAuthPath(url.pathname)) {
      // Credentials/cookies belong only to the canonical host. Never redirect POST secrets.
      const headers=new Headers(request.headers);
      headers.set('x-auth-client-key',await clientKey(request.headers.get('cf-connecting-ip')||'unknown',env.OPS_TOKEN));
      const response=await env.AGENT_AUTH.get(env.AGENT_AUTH.idFromName('production')).fetch(new Request(request,{headers}));
      const target=protectedDataPath(url.pathname);
      if(!target||!response.ok){const result=new Response(response.body,response);result.headers.set('X-Mcp-Release',env.RELEASE_COMMIT);return result;}
      // Auth is checked durably on every request. Keep existing IP/shared data budgets.
      await response.body?.cancel();url.pathname=target;
      const result=await env.APP.get(env.APP.idFromName('production')).fetch(new Request(url,{method:request.method,headers:usageIngressHeaders(request),redirect:'manual'}));
      return normalizeBackendResponse(result,env.RELEASE_COMMIT);
    }
    if (url.pathname.startsWith('/__ops/')) {
      if (!(await authorized(request, env.OPS_TOKEN))) return new Response('Not found', {status: 404});
      if(url.pathname==='/__ops/racing'&&request.method==='POST') {
        try {
          const body=await boundedBody(request,16*1024*1024);
          return Response.json(await env.APP.get(env.APP.idFromName('production')).racingOperation(body),{headers:{'Cache-Control':'no-store'}});
        } catch {return Response.json({error:{code:'RACING_OPERATION_NOT_CONFIRMED',message:'Inspect the preserved source/candidate receipt and owning lease before retrying.'}},{status:409,headers:{'Cache-Control':'no-store'}});}
      }
      if(url.pathname==='/__ops/racing/admission'&&request.method==='POST'){
        try {const input=JSON.parse(new TextDecoder().decode(await boundedBody(request,1024)));return Response.json(await env.APP.get(env.APP.idFromName('production')).racingAdmission(input),{headers:{'Cache-Control':'no-store'}});}
        catch {return Response.json({error:{code:'RACING_ADMISSION_NOT_CONFIRMED'}},{status:409});}
      }
      if(url.pathname==='/__ops/agent-auth/revoke-all'&&request.method==='POST') {
        await env.AGENT_AUTH.get(env.AGENT_AUTH.idFromName('production')).revokeAll();
        return Response.json({revoked:true},{headers:{'Cache-Control':'no-store'}});
      }
      if (url.pathname === '/__ops/company-downloads/publish' && request.method === 'POST') {
        try {
          const bytes=await boundedBody(request,4096);
          const receipt=await env.APP.get(env.APP.idFromName('production')).publishCompanyExport(JSON.parse(new TextDecoder().decode(bytes)));
          return Response.json(receipt,{headers:{'Cache-Control':'no-store'}});
        } catch {return Response.json({error:{code:'EXPORT_PUBLICATION_FAILED',message:'Publication was not confirmed. Inspect current pointers and the owning lease before retrying.'}},{status:409,headers:{'Cache-Control':'no-store'}});}
      }
      if (url.pathname === '/__ops/source-relay') return relayApprovedSource(request);
      if (url.pathname === '/__ops/source-probe' && request.method === 'GET') {
        const response=await probePublicSource(url.searchParams.get('source') || 'xpms');
        response.headers.set('X-Mcp-Release',env.RELEASE_COMMIT);return response;
      }
      if (url.pathname === '/__ops/snapshot' && request.method === 'GET') {
        const object = await committedBackup(env).catch(()=>null);
        if (!object) return new Response('No accepted snapshot', {status: 503});
        return new Response(object.body, {headers: {'Content-Type': 'application/gzip', 'X-Snapshot-SHA256': object.customMetadata?.sha256 || '', 'Cache-Control': 'no-store'}});
      }
      if (url.pathname === '/__ops/snapshot' && request.method === 'POST') {
        const app = env.APP.get(env.APP.idFromName('production'));
        let owner: string | undefined, receipt: unknown, failure: {phase: string; message: string} | undefined;
        let phase = 'lease';
        try {
          owner = await app.claimSeedLease(); phase = 'upload';
          receipt = await saveBackup(env, request, 'operator-seed', false, () => app.checkSeedLease(owner!));
        } catch (error) { failure = {phase, message: safeOperationError(error, env.OPS_TOKEN)}; }
        if (owner) {
          try { await app.releaseSeedLease(owner); }
          catch (error) { failure ||= {phase: 'release', message: safeOperationError(error, env.OPS_TOKEN)}; }
        }
        return failure ? Response.json({error: {code: 'CHECKPOINT_OPERATION_FAILED', ...failure}}, {status: failure.phase === 'lease' ? 409 : 500}) : Response.json(receipt);
      }
      if (url.pathname === '/__ops/run' && request.method === 'POST') {
        const pack = maintenancePackForRequest(url.searchParams.get('pack') || 'backup');
        if (!['backup', 'restaurants', 'population', 'all', 'catalogue', 'resources', 'racing'].includes(pack)) return new Response('Invalid pack', {status: 400});
        return maintenanceResponse(env.APP.get(env.APP.idFromName('production')), pack, error => safeOperationError(error, env.OPS_TOKEN));
      }
      if (url.pathname === '/__ops/publish-overview' && request.method === 'POST') return Response.json(await env.APP.get(env.APP.idFromName('production')).publishOverview());
      if (url.pathname === '/__ops/restart' && request.method === 'POST') return Response.json(await env.APP.get(env.APP.idFromName('production')).restartFromCheckpoint(request.headers.get('x-snapshot-sha256') || ''));
      if (url.pathname === '/__ops/diagnostics') return Response.json(await env.APP.get(env.APP.idFromName('production')).operationDiagnostics());
      if (url.pathname === '/__ops/usage' && request.method === 'GET') return Response.json(await env.APP.get(env.APP.idFromName('production')).usageReport(Number(url.searchParams.get('days') || 7)),{headers:{'Cache-Control':'no-store'}});
      if (url.pathname === '/__ops/adoption' && request.method === 'GET') return Response.json(await env.APP.get(env.APP.idFromName('production')).adoptionReport(),{headers:{'Cache-Control':'no-store'}});
      if (url.pathname === '/__ops/analytics' && request.method === 'GET') return Response.json(await env.APP.get(env.APP.idFromName('production')).attributionReport(Number(url.searchParams.get('days') || 7)),{headers:{'Cache-Control':'no-store'}});
      if (url.pathname === '/__ops/status') return Response.json(await env.APP.get(env.APP.idFromName('production')).operationsStatus());
      return new Response('Not found', {status: 404});
    }
    if (url.pathname === '/api/v1/limits') return Response.json({...LIMITS,window:'UTC fixed minute/day',dailyBudgets:'shared across all clients',mcpBatch:'one JSON-RPC operation per request'},{headers:{'Cache-Control':'public, max-age=300'}});
    if (url.pathname === '/api/v1/usage') {
      if (!['GET', 'HEAD'].includes(request.method)) {
        return new Response(null, {status: 405, headers: {Allow: 'GET, HEAD', 'Cache-Control': 'no-store'}});
      }
      const key = new Request(url.origin + url.pathname);
      let response = await caches.default.match(key).catch(() => undefined);
      if (!response) {
        try {
          const report = await env.APP.get(env.APP.idFromName('production')).publicUsageReport();
          response = Response.json(report, {headers: {
            'Cache-Control': 'public, max-age=15',
            'Access-Control-Allow-Origin': '*',
            'X-Content-Type-Options': 'nosniff',
          }});
          ctx.waitUntil(caches.default.put(key, response.clone()).catch(() => {}));
        } catch {
          return Response.json({error: {code: 'USAGE_UNAVAILABLE'}}, {status: 503, headers: {'Cache-Control': 'no-store'}});
        }
      }
      return request.method === 'HEAD' ? new Response(null, response) : response;
    }
    if (url.pathname === '/assets/site-config.json') return Response.json({googleAnalyticsId:/^G-[A-Z0-9]{4,20}$/.test(env.GA_MEASUREMENT_ID) ? env.GA_MEASUREMENT_ID : ''},{headers:{'Cache-Control':'no-store'}});
    if (url.pathname === '/assets/overview.json') return serveOverview(env, request);
    const discovery = discoveryTarget(url,request.headers.get('Accept') || '');
    if (discovery.redirect) return Response.redirect(url.origin + discovery.redirect, 308);
    if (discovery.asset || url.pathname.startsWith('/assets/')) {
      const rawAsset = url.pathname.startsWith('/assets/');
      url.pathname = discovery.asset || url.pathname.slice(7);
      // Assets are selected by the public route/locale, never by an arbitrary query.
      url.search = '';
      const response = await env.ASSETS.fetch(new Request(url, request));
      const secured = new Response(response.body, response);
      if (discovery.contentType) secured.headers.set('Content-Type',discovery.contentType+'; charset=utf-8');
      if (discovery.asset) {
        secured.headers.set('Link',discoveryLinks);
        secured.headers.set('Access-Control-Allow-Origin','*');
      }
      if (discovery.page) {
        const vary=secured.headers.get('Vary');
        secured.headers.set('Vary',vary ? vary+', Accept' : 'Accept');
        secured.headers.set('Content-Language',discovery.language || 'en');
      }
      if (discovery.noindex || (rawAsset && /\.(html|json)$/.test(url.pathname))) secured.headers.set('X-Robots-Tag', 'noindex, follow');
      secured.headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self' https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com; img-src 'self' data: https://www.google-analytics.com https://hk.app/badges/; frame-ancestors 'none'; base-uri 'none'");
      secured.headers.set('X-Content-Type-Options', 'nosniff');
      secured.headers.set('Referrer-Policy', 'no-referrer');
      secured.headers.set('X-Mcp-Release', env.RELEASE_COMMIT);
      secured.headers.set('Strict-Transport-Security', 'max-age=31536000');
      return secured;
    }
    if (url.pathname === '/api/v1/operations') {
      const manifest = await env.BACKUPS.get('latest.json');
      return Response.json({backup: manifest ? await manifest.json() : null, maintenance: await env.APP.get(env.APP.idFromName('production')).operationsStatus(), schedules: {catalogue: 'Sunday 12:00 Asia/Hong_Kong', resources: 'every five minutes at minutes 2,7,...57; up to 256 reviews, 90 seconds, six concurrent/two per host, 50000 review attempts/day', restaurants: 'daily 10:00 Asia/Hong_Kong', population: 'Sunday 11:00 Asia/Hong_Kong', backup: 'daily 09:00 Asia/Hong_Kong'}, retentionDays: 30, resourceCheckpointRetentionHours: RESOURCE_CHECKPOINT_RETENTION_HOURS});
    }
    const headers = usageIngressHeaders(request);
    try {
      const response = await env.APP.get(env.APP.idFromName('production')).fetch(new Request(request, {headers}));
      return normalizeBackendResponse(response, env.RELEASE_COMMIT);
    } catch {
      return recoveringResponse(env.RELEASE_COMMIT);
    }
  },
  async scheduled(controller: ScheduledController, env: Env) {
    const pack = scheduledPack(controller.cron);
    await deliverScheduled(() => env.APP.get(env.APP.idFromName('production')),pack,controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
