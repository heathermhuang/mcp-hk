import {initAdoption,recordAdoption,adoptionReport} from './adoption.ts';
import {isTrackedTool} from './usage.ts';

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const INSTALLATION_LIMIT = 8192;
const TEST_MAX_AGE_SECONDS = 300;
const encoder = new TextEncoder();
const knownClients = ['claude-code', 'claude', 'codex', 'chatgpt', 'cursor', 'windsurf', 'vscode', 'fastmcp', 'python-httpx', 'python-requests', 'curl'];

export type Attribution = {
  traffic: 'operator_test' | 'internal_agent' | 'internal_check' | 'unmarked' | 'privacy_opt_out';
  client: string;
  evidence: 'reported' | 'user_agent' | 'none';
  installation: string | null;
  cohort?: 'verified' | 'declared';
  excludedHash?: string;
};

export function usageOptOut(request: Request): boolean {
  return request.headers.get('DNT') === '1' || request.headers.get('Sec-GPC') === '1' ||
    request.headers.get('x-mcp-analytics-opt-out') === '1' ||
    /(?:^|;\s*)__Host-mhk_analytics=off(?:;|$)/.test(request.headers.get('Cookie') ?? '');
}

const key = (secret: string) => crypto.subtle.importKey(
  'raw', encoder.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify'],
);
const hex = (value: ArrayBuffer): string =>
  Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, '0')).join('');

async function isOperatorTest(marker: string, secret: string, now: number): Promise<boolean> {
  const match = /^(\d{10})\.([0-9a-f]{64})$/.exec(marker);
  if (!match || !secret) return false;
  const age = Math.floor(now / 1000) - Number(match[1]);
  if (age < -15 || age > TEST_MAX_AGE_SECONDS) return false;
  const signature = Uint8Array.from(match[2].match(/../g)!, pair => Number.parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', await key(secret), signature, encoder.encode(`mcp.hk:usage-test:v1:${match[1]}`));
}

// A managed client cannot refresh a per-call header. This separate purpose
// identifies operator-owned traffic only. It is never an authorization signal.
async function isInternalAgent(request: Request, secret: string): Promise<boolean> {
  const value = request.headers.get('x-mcp-usage-internal') ?? '';
  if (!secret || !/^[0-9a-f]{64}$/.test(value)) return false;
  const signature = Uint8Array.from(value.match(/../g)!, pair => Number.parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', await key(secret), signature, encoder.encode('mcp.hk:internal-agent:v1:managed'));
}

export async function requestAttribution(request: Request, secret: string, now = Date.now()): Promise<Attribution> {
  const optedOut = usageOptOut(request);
  const operator = await isOperatorTest(request.headers.get('x-mcp-usage-test') ?? '', secret, now);
  const internal = !operator && await isInternalAgent(request, secret);
  const excluded = request.headers.has('x-mcp-usage-exclude');
  const traffic = operator ? 'operator_test' : internal ? 'internal_agent' : excluded ? 'internal_check' : optedOut ? 'privacy_opt_out' : 'unmarked';
  if (optedOut) return {traffic, client: 'unknown', evidence: 'none', installation: null};

  const reported = (request.headers.get('x-mcp-usage-client') ?? '').toLowerCase();
  const ua = (request.headers.get('User-Agent') ?? '').slice(0, 256).toLowerCase();
  const inferred = knownClients.find(client => ua.includes(client));
  const recognized = knownClients.includes(reported);
  const id = request.headers.get('x-mcp-usage-installation') ?? '';
  const hash = secret && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)
    ? hex(await crypto.subtle.sign('HMAC', await key(secret), encoder.encode(`mcp.hk:usage-install:v1:${id.toLowerCase()}`)))
    : null;
  const audience = request.headers.get('x-mcp-usage-external');
  const marked = excluded || request.headers.has('x-mcp-usage-internal') || request.headers.has('x-mcp-usage-test');
  const installation = marked ? null : hash;
  const facts: Attribution = {traffic, client: recognized ? reported : inferred ?? 'unknown', evidence: recognized ? 'reported' : inferred ? 'user_agent' : 'none', installation};
  if (!hash) return facts;
  if (marked) {
    // A stale, invalid or overlapping operator label is never external.
    facts.excludedHash = hash;
    return facts;
  }
  if (audience==='declared') facts.cohort='declared';
  else if (audience && /^[0-9a-f]{64}$/.test(audience)) {
    const signature = Uint8Array.from(audience.match(/../g)!, pair => Number.parseInt(pair, 16));
    if (await crypto.subtle.verify('HMAC', await key(secret), signature,
      encoder.encode('mcp.hk:external:v1:'+id.toLowerCase()))) facts.cohort='verified';
  }
  return facts;
}

export class AttributionStore {
  private sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.sql = sql;
    initAdoption(sql);
    sql.exec(`CREATE TABLE IF NOT EXISTS usage_attribution_daily (
      day INTEGER, protocol TEXT, operation TEXT, traffic TEXT, client TEXT, evidence TEXT, outcome TEXT,
      calls INTEGER, installation_calls INTEGER, capped_calls INTEGER,
      PRIMARY KEY(day,protocol,operation,traffic,client,evidence,outcome))`);
    sql.exec('CREATE TABLE IF NOT EXISTS usage_installations (hash TEXT PRIMARY KEY, last_day INTEGER, previous_day INTEGER)');
    sql.exec('CREATE INDEX IF NOT EXISTS usage_installations_last_day ON usage_installations(last_day)');
    sql.exec('CREATE TABLE IF NOT EXISTS usage_attribution_meta (id INTEGER PRIMARY KEY CHECK (id=1), since INTEGER)');
  }

  cleanup(now = Date.now()) {
    const start = Math.floor(now / DAY_MS) - WINDOW_DAYS + 1;
    this.sql.exec('DELETE FROM adoption_days WHERE day < ?', start);
    this.sql.exec('DELETE FROM usage_attribution_daily WHERE day < ?', start);
    this.sql.exec('DELETE FROM usage_installations WHERE last_day < ?', start);
    this.sql.exec('UPDATE usage_installations SET previous_day=NULL WHERE previous_day < ?', start);
  }

  record(protocol: string, operation: string, facts: Attribution, outcome: string, now = Date.now()) {
    const day = Math.floor(now / DAY_MS);
    this.sql.exec('INSERT OR IGNORE INTO usage_attribution_meta VALUES (1,?)', now);
    this.sql.exec('INSERT OR IGNORE INTO adoption_start VALUES (1,?)',now);
    let installed = 0, capped = 0;
    if (facts.installation) {
      const known = this.sql.exec('SELECT last_day FROM usage_installations WHERE hash=?', facts.installation).toArray().length > 0;
      if (known || this.sql.exec<{n: number}>('SELECT COUNT(*) AS n FROM usage_installations').one().n < INSTALLATION_LIMIT) {
        this.sql.exec(`INSERT INTO usage_installations VALUES (?,?,NULL)
          ON CONFLICT(hash) DO UPDATE SET previous_day=last_day,last_day=excluded.last_day
          WHERE last_day < excluded.last_day`, facts.installation, day);
        installed = 1;
      } else {
        capped = 1;
      }
    }
    if (protocol==='mcp' && isTrackedTool(operation)) {
      if (facts.excludedHash) {
        const known=this.sql.exec('SELECT day FROM adoption_days WHERE hash=? LIMIT 1',facts.excludedHash).toArray().length;
        if (known || this.sql.exec<{n:number}>("SELECT COUNT(DISTINCT hash) n FROM adoption_days WHERE cohort='excluded'").one().n < INSTALLATION_LIMIT)
          recordAdoption(this.sql,now,facts.excludedHash,'excluded',outcome);
        else capped=1;
      } else if (installed && facts.installation && facts.traffic==='unmarked' && facts.cohort) {
        recordAdoption(this.sql,now,facts.installation,facts.cohort,outcome);
      }
    }
    this.sql.exec(`INSERT INTO usage_attribution_daily VALUES (?,?,?,?,?,?,?,1,?,?)
      ON CONFLICT(day,protocol,operation,traffic,client,evidence,outcome) DO UPDATE SET
        calls=calls+1,installation_calls=installation_calls+excluded.installation_calls,capped_calls=capped_calls+excluded.capped_calls`,
    day, protocol, operation, facts.traffic, facts.client, facts.evidence, outcome, installed, capped);
  }

  adoption(now = Date.now()) {
    this.cleanup(now);
    return adoptionReport(this.sql,now);
  }

  report(days: number, now = Date.now()) {
    days = Math.max(1, Math.min(WINDOW_DAYS, Math.floor(days) || 7));
    const start = Math.floor(now / DAY_MS) - days + 1;
    const by = (columns: 'protocol,traffic' | 'protocol,traffic,client,evidence' | 'client,evidence' | 'protocol,operation,traffic,outcome') =>
      this.sql.exec(`SELECT ${columns}, SUM(calls) AS calls FROM usage_attribution_daily WHERE day>=? GROUP BY ${columns} ORDER BY calls DESC, ${columns}`, start).toArray();
    // One row per traffic class. No client strings, installation IDs or tool
    // arguments appear in this breakdown. Unknown clients overlap outcomes.
    const toolActivity = this.sql.exec(`SELECT traffic, SUM(calls) AS attempts,
      SUM(CASE WHEN client='unknown' THEN calls ELSE 0 END) AS unknownClient,
      SUM(CASE WHEN outcome IN ('ok','catalogue_snapshot') THEN calls ELSE 0 END) AS ok,
      SUM(CASE WHEN outcome='empty_result' THEN calls ELSE 0 END) AS empty,
      SUM(CASE WHEN outcome='selection_required' THEN calls ELSE 0 END) AS needsSelection,
      SUM(CASE WHEN outcome IN ('uninspected','cancelled') THEN calls ELSE 0 END) AS unconfirmed,
      SUM(CASE WHEN outcome NOT IN ('ok','catalogue_snapshot','empty_result','selection_required','uninspected','cancelled') THEN calls ELSE 0 END) AS failed
      FROM usage_attribution_daily WHERE day>=? AND protocol='mcp' AND operation!='unclassified_tool'
      GROUP BY traffic ORDER BY traffic`,start).toArray();
    const installs = this.sql.exec<{distinct: number; returning: number}>(
      'SELECT COUNT(*) AS "distinct", COUNT(CASE WHEN previous_day>=? THEN 1 END) AS "returning" FROM usage_installations WHERE last_day>=?', start, start,
    ).one();
    const optIn = this.sql.exec(
      'SELECT COALESCE(SUM(installation_calls),0) AS linkedCalls, COALESCE(SUM(capped_calls),0) AS cappedCalls FROM usage_attribution_daily WHERE day>=?', start,
    ).one();
    const since = this.sql.exec<{since: number}>('SELECT since FROM usage_attribution_meta WHERE id=1').toArray()[0]?.since;
    return {
      version: 1, asOf: new Date(now).toISOString(), since: since == null ? null : new Date(since).toISOString(), timeZone: 'UTC', days, retentionDays: WINDOW_DAYS,
      toolActivity, independentUsage: null,
      traffic: by('protocol,traffic'), clientTraffic: by('protocol,traffic,client,evidence'), clients: by('client,evidence'), outcomes: by('protocol,operation,traffic,outcome'),
      installations: {...installs, ...optIn, capacity: INSTALLATION_LIMIT},
      definitions: {
        scope: 'Attributable MCP tool attempts and HTTP property-building lookups observed after deployment. mcpTraffic separately counts protocol requests including setup and unclassified throttles.',
        toolActivity: 'Registered tools only since attribution began. Unknown client overlaps outcomes. Selection may require a corrected input.',
        independentUsage: 'No independent confirmation. Unmarked calls and returning installations cannot establish separate customers.',
        operator_test: 'A valid short-lived signed operator marker was present.',
        internal_check: 'Self-excluded verification traffic. No authentication effect.',
        internal_agent: 'Managed client with a verified operator-only usage label. Excluded from installation counts.',
        unmarked: 'No valid internal or test marker. May include external activity or earlier test clients.',
        privacy_opt_out: 'Privacy signal present. Client family and installation were not retained.',
        installations: 'Voluntarily supplied IDs, not people. Returning means activity on at least two UTC days within the selected window.',
      },
    };
  }
}
