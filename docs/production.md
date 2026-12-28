# Production: Cloudflare Containers + R2

The Python service remains the data/MCP implementation. A small Cloudflare Worker
serves static assets and forwards API/MCP traffic to one named Durable Object and
one `standard-1` container (half a vCPU, 4 GiB memory, maximum one instance). It
sleeps after ten idle minutes, longer than the five-minute resource review cadence. All state needed to recover accepted data is restored from a private R2
checkpoint on startup; the container's local disk is not considered durable.

## Deploy

```sh
cd deploy/cloudflare
npm ci
npm run types
npm run check
python3 ../../scripts/build_discovery.py
wrangler deploy --secrets-file .ops-secrets.json --var RELEASE_COMMIT:<verified-git-sha>
```

`OPS_TOKEN` is the dedicated maintenance/edge credential. Keep it in the ignored,
owner-only `.ops-secrets.json` file and the Worker secret binding; never place it
in a URL, image layer, repository, connection example or log. The container receives
it at runtime. Public data clients do not need this secret or any server API key.

The `mcp.hk` zone's Cloudflare Search for Agents setting serves
`GET /.well-known/search?q={query}` and injects the search metadata into HTML.
MCP.HK adds the same discovery fields to its own Markdown page representations.
After changing search configuration, verify the endpoint against live public
pages in both languages and check discovery in HTML and Markdown.

The initial seed is a SQLite backup-API copy plus retained content-addressed source
captures, packed as a tar.gz with SHA256. `scripts/prepare_seed.py` restore-tests it
before upload. From the repository root:

```sh
uv run python scripts/prepare_seed.py
uv run python scripts/cloudflare_ops.py seed
uv run python scripts/cloudflare_ops.py restore-test
```

The operator helper reads its credential from the ignored file and refuses redirects
or destinations other than the known mcp.hk/Worker origins. Recovery validates the
outer checksum, archive paths/file types, source capture hashes, SQLite integrity,
and the presence of both accepted data packs before replacing the database. It runs
before the HTTP port opens. No startup model calls or full government re-import is
required to recover a sleeping or replaced container.

## Scheduled operations

Cloudflare Cron Triggers invoke the single controller, protected by a durable
maintenance lease:

| Operation | UTC cron | Hong Kong time |
|---|---|---|
| Backup | `0 1 * * *` | Daily 09:00 |
| Restaurant refresh + backup | `0 2 * * *` | Daily 10:00 |
| Population check + backup | `0 3 * * SUN` | Sunday 11:00 |
| Reconciled catalogue sync + backup | `0 4 * * SUN` | Sunday 12:00 |
| Cadence-aware resource review + backup | `2-59/5 * * * *` | Every five minutes at minutes 2,7,...57 |

Every successful operation stores an immutable checkpoint, then publishes
`latest.snapshot.tar.gz` and `latest.json` for recovery. Only complete, validated
imports can advance an accepted generation. A failed refresh retains the prior
data and backup, and records failure in the durable maintenance status. Re-run
only after investigating a changed condition. There is no model-based recurring
automation.

Daily/weekly jobs are recorded durably before attempting the shared lease. If
another job holds the lease, the next resource tick services the oldest pending
job instead of starting another resource batch. Selection happens only after
acquiring the normal lease. Each of the four infrequent jobs retains its latest
scheduled time and pending/success/failed state in private diagnostics. Duplicate
cron delivery does not requeue a settled job. Known source/checkpoint failures
settle as failed and are not retried by resource ticks; the next regular schedule
or an investigated operator action is required. Interrupted requests never clear
leases, and a newer schedule cannot be erased by an older completion.

Automatic resource reviews without a racing candidate retain 48 hours of
checkpoint history under `rolling-resource-checkpoints/`. The existing `backups/`
prefix retains its 30-day window for historical objects, daily and operator
checkpoints, imports, and racing checkpoints. After a successful checkpoint, the
controller prunes the rolling history under the maintenance lease and protects
the immutable objects named by both recovery references. Missing or invalid
recovery references stop rolling cleanup. Existing history ages out on its
original schedule, so billed storage falls as those objects expire.

Local pruning retains active and previous generations, all recently retired
generations for a 48-hour pagination window, associated source captures, and
unexpired address cache entries. Full R2 checkpoints recover database and captures
together. Test an offsite restore after deployment:

```sh
uv run python scripts/cloudflare_ops.py backup
uv run python scripts/cloudflare_ops.py restore-test
uv run python scripts/cloudflare_ops.py status
```

## Boundaries and operational checks

- Only the one named controller can forward traffic. It enforces 60 requests/minute/IP,
  50,000 API/MCP requests/day and 10,000 address-tool requests/day in durable storage.
  Static assets do not start the container. Address budgets conservatively count
  tool requests, including cache hits, and therefore survive container restarts.
- The Worker replaces forwarded client identity and injects an edge credential.
  Container edge mode rejects requests without that credential. No forwarded header
  supplied by a public caller is trusted directly by the Python process.
- `__ops` endpoints require a constant-time credential comparison. They are not MCP
  tools or public OpenAPI operations. Unsigned traffic receives 404.
- The backup bucket is private. `/api/v1/operations` exposes only backup and schedule
  metadata, never archive bytes or credentials. Source failure/freshness remain on
  `/api/v1/status` independently of service health.
- Invocation logs are disabled so raw address query strings are not retained by the
  Worker invocation logger. Application access logging remains disabled. Structured
  operation receipts contain no user query or credential.
- `/healthz` indicates process health; `/readyz` requires accepted restaurant and
  population packs; `X-Mcp-Release` identifies the deployed source commit.
- Cloudflare manages public TLS for the custom domains. `www.mcp.hk` redirects to
  `mcp.hk`. The registrar delegation must match the owning Cloudflare zone.

For rollback, deploy the previously verified image/Worker source and retain the R2
checkpoint. For data rollback, restore a previously validated archive through the
operator seed path while the service is stopped, then restart and verify readiness,
source counts, MCP tool calls and the browser journey. Do not overwrite a live WAL
database. A code rollback does not itself reverse data.

Hosting is metered on the existing Cloudflare account; maximum one instance and the
durable daily request budgets bound application capacity. They are not a provider
hard billing cap. Review actual usage after launch before raising limits.

## Independent Plate.hk pack

The adapter reads Plate.hk’s existing public API; Plate.hk owns its auction-data
refreshes. No second auction crawler or refresh schedule is installed in mcp.hk.
Validated queries have a 300-second cache, capped at 200 cached responses and 5,000
uncached reads per UTC day, with three concurrent source reads. Cache entries and
source-check receipts use the existing SQLite store and backup path. The new pack
is optional for readiness: Plate.hk downtime does not disable the government packs.
An expired query cache never disguises a provider failure as an empty result.

Expanded inventory recovery uses streamed R2 checkpoints, capped at 150 MB compressed, 500 MB SQLite and 750 MB total restored bytes. Checkpoints carry the authenticated producer checksum; bootstrap independently verifies it. Fixed-length streaming rejects truncated/overflowed uploads before recovery pointers advance. The first expanded restore test recovered a 55 MB checkpoint; see resource contracts for cache and query bounds.

The full audit grew its restore-tested checkpoint to 71 MB before finishing. Streaming remains bounded without holding the archive in Worker memory; the larger bound accommodates full receipts and two metadata generations. The host remains one container; its current size is `standard-1`.

After uploading a restore-tested operator seed, `scripts/cloudflare_ops.py restart`
restarts only the named mcp.hk container against the exact accepted checkpoint SHA.
The private authenticated endpoint checks the R2 object and acquires the maintenance
lease before stopping; the next request performs normal authenticated bootstrap.
A missing or changed checkpoint prevents the stop. Use this controlled recovery
path to adopt a new inventory seed without waiting for an incidental idle shutdown.

Private `/__ops/diagnostics` reports maintenance lease expiry and whether a seed
lease is held, without the lease owner or credentials. Seed errors identify lease,
upload or release phase to the authenticated operator; credentials are redacted.
A lease conflict returns 409 and never changes the accepted recovery pointer.

Hosted checkpoint responses use a transform stream. Workerd rejected native
`pipeTo()` between that response and `FixedLengthStream`, although direct operator
seed streams worked. Checkpoint transfer therefore uses an explicit bounded
reader/writer pump, aborts both sides on failure, and advances recovery pointers only
after immutable storage succeeds. Regression tests cover the unsupported pipe and
retain the previous pointer on truncation.

Checkpoint copies use shared archive compression for inventory JSON and retain the
existing lossless compressed encoding for schema JSON. Earlier copies expanded both
tables, which eventually left only 52 MB of restored-database headroom. The bounded
backlog pilot restored 311,255,040 bytes of SQLite from a 106,745,164-byte archive,
with all 36 tables' logical values and multiplicities unchanged. Compressing both
tables was rejected because its 145 MB archive left too little transfer headroom.
The actual hosted fast-compression setting produced a 116,289,086-byte archive of
the same 311,255,040-byte database, leaving 33,710,914 archive bytes of headroom.
Only the isolated backup copy changes; live rows and the 4 MB record cache remain.
Readers retain compatibility with both older expanded and compressed metadata.
The 150/500/750 MB limits remain unchanged. See the measured recovery receipts in
`docs/verification/backlog-20261105/`. Cold MCP startup still requires a 120-second client
window; a real cold Codex test passed after the default 30-second window timed out.

Transient container proxy responses (plain-text 502/503/504) are converted to the
JSON `SERVICE_RECOVERING` envelope with `Retry-After`. Existing JSON source errors
keep their own codes. The coverage explorer retries only that recovery signal,
with at most three attempts; out-of-order searches/resource lists cannot replace
newer selections. It never retries unchanged provider or schema failures.

### Public pages and language

`/docs` serves a bilingual first-request guide and searchable API reference in the
shared site shell. Its HTML is localized before JavaScript. Search uses the actual
runtime OpenAPI paths/methods plus bilingual labels and shared family keywords;
parameter and response definitions remain original schema data. Viewing/searching
the page does not query source records or change source gates.

The original Swagger UI 5.34.0 console remains available under progressive
disclosure; its JavaScript/CSS load only when opened or following an existing
Swagger deep link. `api-docs-page.js` initializes it with the same unmodified runtime
schema. The original `api-docs.js` launcher is retained for cached HTML and the
Worker/container rollout handoff. The API's `script-src 'self'` policy remains intact; all assets use the
same-origin `/assets` paths. No runtime CDN, inline-script allowance or external
schema validator is needed. `/redoc` redirects to this reference. Vendored files originate from the npm
`swagger-ui-dist@5.34.0` archive. Its Apache-2.0 license, NOTICE and bundled
third-party license notices are preserved alongside the assets.
SHA-256: bundle `3f6abf70480db7e07914df4c98a77385f22ea585eaf457a3e6415ba0eae2d167`;
CSS `c3cfe8248c4b0b89673600fb829924eafbac6de4bc4b2b06f5f5243483074d0a`.
For upgrades, obtain a pinned package, preserve its license, update these hashes,
and verify a real docs request under the production security headers.

The homepage reads `/assets/overview.json` for dated catalogue, resource and
validated-queryable counts. The Worker serves a compact R2 summary without calling
the query container; if it is missing or R2 is unavailable, a verified, dated release
snapshot is served from static assets. The original packs are example workflows, not the full library. Topic links
open the resource explorer with a search query. A failed coverage request shows an
unavailable state rather than a hard-coded count.

All public landing/demo/explorer pages share `i18n.js` and `translations.js`.
`?lang=en` or `?lang=zh-Hant` takes precedence over the saved language; the switch
updates both the URL and local preference. Internal links retain the language and
existing query parameters. UI copy, status messages, form labels and connection help
are translated; original records, source titles and API identifiers retain source text.

The existing maintenance jobs publish the summary after saving their checkpoints.
A failed summary update retains the prior publication and is recorded under
`maintenanceStatus.overview`; the UI always shows the summary timestamp. To republish
manually, run `python scripts/cloudflare_ops.py publish-overview` from the project
environment. No browser request triggers publication or warms the container. Source
status is requested only when the Sources page is opened. Actual resource queries
and the detailed coverage explorer still use the backend.


The resource maintenance job now chooses due eligible sources rather than advancing
through held IDs. Each run has a 256-attempt/90-second bound, six concurrent reviews (two per host),
and a persisted 50,000-attempt UTC-day maintenance budget. Two independent source
slots remain available to interactive reads. Short recovery batches save an accepted
checkpoint after each run; the legacy recovery name is an alias for one such batch. Query-cache expiry and cadence-based review debt are
reported separately. Source status also exposes failed/overdue government refreshes
while retaining accepted snapshots and source-label quality counts.


A held maintenance lease returns operator HTTP 409 `MAINTENANCE_BUSY` with
`Retry-After`, rather than a generic Worker 500. The helper prints the bounded
code/deadline without response bodies or credentials. Wait for expiry; never clear
a lease just because a rollout interrupted an operator response. Other maintenance
failures return a structured, redacted 503 and retain their owning failure receipt.


Maintenance also checks the backend's source-review policy handshake before
acquiring its lease. A Worker whose matching data image is still rolling out gets
`SERVICE_RECOVERING`/503 without taking a lease. The Python/Worker policy contract
is regression-tested, so a source-policy update cannot silently start maintenance
against the previous image. Active leases still expire naturally and are never
cleared merely to speed a deployment.

## Coordinating container and controller releases

Pause the resource cron using `wrangler triggers deploy` with a temporary config
that removes only that cron; preserve the other four schedules. Cloudflare cron
changes can take up to 15 minutes to propagate. Wait for both propagation and any
existing job's accepted checkpoint/lease release before replacing Worker or
Durable Object code. Never clear a lease after an interrupted response.

Static `X-Mcp-Release` headers do not prove controller adoption. Read the private
controller diagnostics and the actual backend `/healthz` policy. A controller can
continue executing an older release after the public Worker changes. A matching
policy guard protects maintenance only after that controller version is active.
Keep the temporary four-cron configuration throughout the Worker/container rollout,
verify both versions, and then restore the original five schedules using
`wrangler triggers deploy` with the checked-in configuration.

Retain uncertain/failed receipts and the last accepted R2 checkpoint. Do not label
a completed source-review phase as a saved checkpoint. After adoption, resume only
the missing bounded review work and test a fresh accepted snapshot's checksum,
SQLite integrity, accepted packs and source registry in isolation.

Reference: https://developers.cloudflare.com/workers/configuration/cron-triggers/

## Optional agent authorization state

The `AgentAuth` SQLite Durable Object, bound as `AGENT_AUTH`, is separate from the
data container and R2 backups. Its durable signing key and revocation/claim state
survive Worker changes. Deploy migration `v2-agent-auth` once; retain that migration
and namespace in later rollouts. Anonymous public reads remain available if the
optional auth service is unavailable. See [agent-auth.md](agent-auth.md) for
credential lifetimes, private bulk revocation, recovery caveats and smoke checks.

## Official company observations (P6)

The dedicated curated host owns `curated.official_*` state. Its independent
`mcp-hk-official.timer` runs at 05:00 UTC daily (13:00 HKT), with persistent catch-up
and a 15-minute service deadline. Install the checked-in units from
`deploy/curated/systemd/` after deploying the reviewed source to `/opt/mcp-hk`.
`run-official.sh` uses the existing owner-only `/etc/mcp-hk-curated/owner.env` inside
an ephemeral collector container on the existing private Docker network; the public
backend retains its SELECT-only role. Grant SELECT on new curated tables directly
to that existing role after schema creation. Do not put owner credentials in the
backend or gateway. No new host or paid service is required.

The collector enforces 48 requests, 64 MiB response bytes, six weekly CSV/XLS pairs,
four lender CSV/XLS pairs and at most 20 exact tracked BRN address reads per run.
A source failure retains the accepted official pointer. Individually rejected
addresses retain their previous observation and appear as explicit gaps while
independent verified weekly/lender files may publish. Discovered weeks and accepted
weeks are distinct; previous published versions remain available. Interrupted
`running` receipts are evidence of an incomplete run, never success. The advisory
writer lock is released by connection termination, without operator lease clearing.

`backup-official.sh` creates an immutable custom-format logical dump of the curated
metadata schema, including all official source bytes, verification bytes, records,
run receipts, versions and accepted pointer. It verifies its archive index and
retains local copies for 30 days. The existing weekly provider snapshot policy
covers `/srv/mcp-hk-curated/` and these database/backups; do not claim a future
provider snapshot has occurred. Release qualification copies a fresh dump to the
existing private R2 bucket, retrieves and checksum-verifies it, then restores into
a fresh isolated database. The original immutable Enigma model and complete export
retain their separately qualified backup/download paths. Daily collection stops
before a run if host free space falls below 10 GiB.

For data rollback, invoke the collector image with the existing owner configuration
and `python -m mcp_open_data_hk.curated.official_ingest --rollback <accepted-version>`.
The writer lock and version-existence check protect the pointer; no historical
capture is deleted. Verify search/get parity against the chosen version afterward.
To suspend only these updates, stop `mcp-hk-official.timer`; do not alter gateway
schedules or unrelated host timers. A failed scheduled collection or backup makes
the systemd unit fail and leaves its durable run receipt and journal evidence.

### Company maintenance continuation

The additive `curated/migrations/001_official_maintenance.sql` retains the original
captures, versions and pointers and labels their original transform. New captures
include the explicit transform code hash in their identity, separately from raw
SHA-256. The packaged migration is applied by the owner collector; serving roles
remain SELECT only. Grant SELECT on the additional tables before swapping readers.

`python -m mcp_open_data_hk.curated.official_ingest` accepts `freshness` (default),
`backfill`, `addresses`, `publish`, `plan` and `verify-run`. Pass an explicit
`--scheduled-for` occurrence with timezone for ordinary scheduler work; duplicate
family/operation/occurrence cannot execute again. A running receipt left by an
interruption stays unknown until the owning process is known to have stopped.
Do not delete a receipt to retry or clear another writer's lock. `plan` uses stored
inventory and makes no network reads. `backfill --pairs 1` is the initial pilot;
maximum `--pairs 4` reads 16 objects and stages complete local/foreign groups.
It never calls the lender/address/daily collector. Discovery must be under 36 hours
old. At most 12 batches/day, one sequential source read, 64 MiB/batch and 8 MiB/object
apply. Failed and uncertain requests consume the shared 500/day CR budget; Retry-After
on 429/503 sets a persisted shared hold. Interrupted requests retain byte reservations.

Freshness checks the latest two pairs and the four-file same-period lender group.
An unrelated failed group cannot suppress verified staging. Daily publication
merges staged membership after acquiring the writer lock and comparing its base;
accepted state and its successful job receipt commit atomically. Normal publication
occurs at most once per UTC date. Backfilled staged counts remain distinct from
public accepted counts. Missing catalogue entries are retained as discovery gaps.
No new public version is promised by a successful staged-only batch.

The address due queue is keyed by register plus exact BRN; it selects indexed SQL
pages and preserves prior successful observations after provider/empty/schema
failure. Repeated unchanged addresses have new check evidence without an invented
move. Changed observations retain previous accepted memberships. `latestAddress`
is queried separately so the detail response's first 100 observations cannot hide
it. The address stage remains 20/day until offsite recovery and measured 100/day
qualification pass. No reader starts collection.

The host runner enforces 512 MiB/one CPU on collectors, requires 1 GiB available
memory and 10 GiB disk, and records local backup independently after collection,
even on partial/failure. Health units compare a bounded expected occurrence at
05:20 UTC and again at 06:00 only when the earlier result was running. Missing,
interrupted, collection, publication and backup failures remain distinct. No
staffed alert channel or daily offsite RPO is implied. A manual unit start is not
scheduled success: retain timer LastTriggerUSec and unit start/end evidence.

Install/enable the health timer only after a manual no-network verifier probe.
The checked-in backfill timer is a deployment template and remains disabled until
pilot, recovery/headroom and provider-backup-window qualification. Do not enable
it simply because code passed CI. Existing daily local retention stays 30 days;
this release adds no public-version/raw-history pruning. Do not prune unresolved
receipts or the only verified recovery copy.

Daily offsite uploads and source-gated Gazette/SFC/HKEX integrations require the
explicit decisions in [the unsent briefs](data/qualification/company-permission-briefs.md).
Release-time R2 upload/retrieval and restore do not establish unattended daily RPO.
Synthetic contract fixtures neither grant source permissions nor implement a live
connector. Rollback stops only newly installed timers, preserves staged/raw/job
state and restores an accepted pointer separately from code. Old version/cursor
windows and the immutable archive remain retained.

Host source ownership: an earlier release populated `/opt/mcp-hk` while its Git
metadata remained at the original archive configuration commit. Treat that dirty
checkout as owned work. Deploy this continuation into a new immutable
`/opt/mcp-hk-releases/<main-commit>` directory and point only
`/opt/mcp-hk-maintenance-current` and the official units at it. Use Compose project
`curated` when building/replacing only its backend. Leave the existing PostgreSQL
and proxy services, configuration, source checkout and their mounts intact.
The runner resolves its own release directory rather than assuming `/opt/mcp-hk`.

Official address history is available through
`GET /api/v1/companies/<exact-cr-entity>/addresses?view=latest_observed` and
`hk_company_address_history`, with bounded signed pagination and selected-version
pinning. Occurrence IDs are distinct from reusable raw payload IDs, preserving
A→B→A reversion order. The six archival tools and their integer Webb IDs remain.

Approved uploader activation uses only a newly generated host capability in
owner-only `/etc/mcp-hk-curated/official-uploader.json` and the distinct Worker
secret `OFFICIAL_BACKUP_TOKEN`. Never reuse OPS_TOKEN or host an R2 parent token.
The offsite unit runs at 05:17 UTC, independently of collection. It creates an
immutable dump plus complete table/raw-checksum metadata, uploads/retrieves both,
then writes/retrieves the immutable manifest. Its job and last attempt/success
are independent of publication/local backup. A failed attempt retains the prior
offsite pointer and closes the growth gate. An interrupted upload stays unknown.

`official_offsite_job qualify-restore` accepts operator restore evidence only for
the exact latest dump checksum and records the qualified schema hashes. Catch-up
requires a successful offsite attempt within 24 hours and that restored schema;
known upload failure or schema drift closes the gate. Public status separately
reports present offsite coverage, observed normal daily cadence and target RPO.
A scheduled qualification probe is labelled `qualification`, not normal daily
cadence. The target daily RPO stays unqualified until a normal daily upload is
actually observed. The next daily trigger remains visible independently.

Catch-up compares the stored inventory before work and does no collection/backup
when unchanged and complete. It respects the checked host provider-window policy
and the shared host maintenance lock. Around 10%, 50% and full qualification it
starts the independent milestone service: checksum-verified retrieval, isolated
restore, every table/raw checksum, bounded staged prefix/identifier/detail/page
queries and p95 below one second. A restore/performance failure closes the growth
gate and retains its clone and receipts. The publisher holds new historical weeks
while allowing independently valid existing weeks/lenders/addresses to advance.
Successful disposable clones are removed only by their validated owning job name;
production, public-version history and offsite objects remain retained.

The dedicated capability also has persisted aggregate daily upload/read budgets
in the existing controller: at most 16 PUT attempts and 1 GiB plus 8 MiB metadata,
64 read admissions and 2 GiB retrieved bytes. Failed attempts consume admission;
caller-selected object names do not reset it. A recovery manifest requires its
exact stored dump/source sizes and provider-verified checksums. No auth token or
query text is stored in these counters. Host restoration reserves 10 GiB plus a
20-times compressed-size forecast before creating its disposable database.

Verified retrieved offsite duplicates also have a 30-day local grace. Bounded
pruning considers at most four expired copies per run, preserves the latest two
qualified copies, requires matching restore proof, local SHA-256 and a still-
present checksum/size-matching offsite object, and never deletes R2 objects or
unverified/failed evidence. No public version, cursor, original archive or other
bucket prefix is pruned by this workflow.

Address expansion is a persisted owner policy, initially 20/day. Both new check
rows and pre-migration address source reads count, including failed attempts.
`official_address_stage --set 100` requires the recovery gate. Admission to 250
requires at least 100 observed same-day attempts, at most 5% settled identity/no-
match failures, no network/hold/schema failures, at least 50 timed source samples,
mean at most 7.5 seconds and p95 at most 20 seconds (within the 780-second sequential
100-read envelope), memory below 512 MiB and a fresh enlarged-state restore after
the latest address attempt. A failed gate retains the qualified prior stage.
The 09/10/11 HKT address timer requests at most 100 per batch; the durable daily
policy yields 100/100/50 at 250, and later deliveries become no-ops. Freshness also
uses the same remaining address policy and 500/day CR provider budget. Publication
seeds new exact identities into the queue without changing existing due/hold state.

### Address outcomes and sustainable cohorts

Migration `007_official_address_queue.sql` adds per-check outcome receipts and an
explicit priority flag; it leaves all accepted addresses and migration 001 intact.
Only the exact Registry address search's HTTP 400 JSON response with integer
`status=400` and `message="No result found."` is `SOURCE_NO_MATCH`. Other 400s,
malformed JSON, extra fields, HTML and access denials remain failures. Error-body
evidence is bounded to 4 KiB; truncated/interrupted reads retain their full byte
reservation. A no-match neither deletes an address nor establishes dissolution.

The persisted queue turn allocates saturated capacity to priority (20%), due
successful-address refresh (40%), never-attempted backlog (30%) and due unsuccessful
retries (10%). Empty cohorts lend their slots. The turn persists before each read,
including across one-read batches. Admission still uses the measured address stage
and the shared 500/day CR cap. Pre-dispatch address checks remain `unknown` after a
crash and count against the address allowance. Success is due after 90 days,
qualified no-match after 30 days, transient/budget failures after one day, and
schema/unresolved failures after seven days, subject to the shared source hold.

With the 26 October baseline of 133,108 companies and 250 attempts/day, one complete
first pass needs **at least 533 days**. A whole-subset 90-day cycle needs at least
1,479 successful reads/day and cannot be promised within current quotas. Public
status separates unattempted/unobserved, due refresh, cohort ages, recent achieved
attempts, no-matches, interruptions and the optimistic capacity bound. The 90-day
refresh target is capacity-dependent and applies to observed/tracked cohorts.

An operator may track only an existing exact queue identity with
`python -m mcp_open_data_hk.curated.official_address_queue cr:local:NNNNNNNN` using
the existing owner environment; `--untrack` reverses that priority. This uses the
ordinary writer lock and performs no source read. It does not raise quotas.

A retained January 2025 workbook exposed an Excel XF `f123Prefix` difference:
one CSV company-name value starts with an apostrophe while the XLS logical text
omits it and explicitly flags the prefix. Transform `official-v3` reads formatting
metadata and permits only an unambiguous full-row match by reconstructing one
apostrophe on flagged text cells. Unflagged or unrelated differences still fail;
raw CSV values, IDs, dates and multiplicities are unchanged. See the
[Microsoft XLS XF definition](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-xls/993d15c4-ec04-43e9-ba36-594dfb336c6d).
Saved-byte replay supplies the original `fetchedAt`; `reparsedAt` identifies the
later transform. Old rejected captures and accepted public versions remain intact.

### UX release adoption observation (25 October 2026)

For the source-aware UX release, public headers and the new gateway capability
were current while the controller still reported its old environment. The CLI's
immediate flag and a same-version activation did not establish adoption. With
resource cron already paused, propagation complete and no maintenance/seed lease,
setting `durable_objects.code_update_strategy` to `{"mode":"immediate"}` in the
**temporary** four-schedule config and activating the verified version produced the
expected private `controllerContract` and release. Preserve the normal checked-in
schedules/defaults; this is not permission to force code adoption during maintenance.
Always verify actual diagnostics, backend readiness and required recovery before
restoring the five schedules. See `docs/verification/ux-20261025/RELEASED.md`.

### SFC archive and collector build

The bilingual SFC page queries the attributed Webb archive by exact corporate CE,
with version-pinned corporate licence intervals and original date precision. The
operator collector supports a private `connector_development` purpose which cannot
enable public output modes. This working build needs no licence enquiry as an
engineering prerequisite.

This gateway release installs no production SFC schema or scheduler and changes no
accepted PostgreSQL pointer. Fresh official-source publication remains a separate
activation: qualify the real cohort, routes/parser/output modes, atomic source
pointer, source-scoped offsite restore and ordinary occurrence. Do not apply
`003_sfc.sql`, enable collection, or add SFC to CR offsite inventory during an
unrelated gateway release. Build proof: [SFC verification](verification/sfc-build-first-20261025/README.md).

Persisted SFC serving now uses the installed source schema and source-scoped reader
when available; the fallback without a backend remains an honest unavailable mode.
See [the wiring and operator procedure](verification/four-datasets-20261026/SFC-WIRING.md).
An active checksum-pinned policy must be adopted by both private backend and gateway,
and actual register captures must pass independent restore/publication before data
surfaces are usable. No public request installs a schema, activates a policy or
collects. Source scheduling and source-specific offsite qualification must be
completed separately before claiming ordinary live operation.

## Racing factual results

The [racing pipeline](verification/racing-20261025/PRODUCTION.md) uses source-specific
SQLite tables in the existing full R2 checkpoint, with Durable Object admission
before each provider request. A candidate is restored from R2 and compared before
its accepted pointer advances. Racing reads never collect. The existing five
schedules are preserved; resource maintenance performs one bounded racing step.

### Company offsite dump transport

Once a custom-format dump exceeds 64 MiB, the scoped company uploader uses at
most four immutable 64 MiB parts. The existing 256 MiB dump ceiling, 16 PUT/day,
1 GiB upload/day and 2 GiB read/day budgets remain unchanged. Every part is
uploaded and independently retrieved; the local reconstructed dump must match its
complete checksum before the manifest can be published. The gateway independently
streams and hashes the ordered parts, charging the full verification read to the
existing budget, and rejects missing, reordered, mixed or inconsistent parts.

The manifest retains the `official.dump` complete checksum/size contract and lists
its ordered parts. Existing scoped `HEAD`/`GET official.dump` clients receive the
verified complete logical object through that manifest. Prior single-object backups
remain readable. No manifest, accepted pointer or growth qualification advances on
partial transfer. Failed/unknown artifacts and the prior recovery copy remain.
This avoids the current zone's 100 MB request-body ceiling without a plan upgrade.

Company prefix reads select eligible identity/capture keys with the existing
`text_pattern_ops` indexes before fetching the bounded returned JSON records.
Numeric, English and Chinese prefixes use the same literal range semantics; `%`,
`_` and backslashes are ordinary characters. Retained-dump qualification can use
`official_offsite_job requalify-retained-restore --scheduled-for <aware-occurrence>
--receipt <exact-proof-file>` after a measured read repair. The proof must bind
the unchanged dataset, latest dump, current schema/query code and real restore/
performance checks. It creates a new qualification receipt and preserves the
original failure and upload time; it does not count as ordinary daily operation.

The official health runner takes a nonblocking host maintenance lock before
reading or persisting health. When a collector/offsite owner holds the exclusive
lock, health records a host-only deferral and lets the existing follow-up run;
it never changes the database during the dump consistency interval. The 06:00
follow-up also compares a bounded recovery checkpoint after an earlier failure.
Run production health through `verify-official.sh` so this coordination is retained.
HKEX host jobs read typed systemd monotonic microseconds through `busctl` and bind
timer work to the canonical scheduled UTC occurrence. Existing operator starts
remain distinct and no old provenance receipt is overwritten.

## Data playground candidate rollout

The local playground candidate changes the resource query service and generated
static assets together. Its contract and family qualification are documented in
[data playground](data-playground.md) and its [candidate evidence](verification/playground-20261029/README.md).
Local verification does not authorize publication or prove live headroom/usability.

Before an authorized release, bind the exact committed candidate to green CI for
Python 3.10/3.11/3.12, formatting/lint, Worker types/tests, distributable build and UX
browser checks. Rebuild bilingual discovery assets; confirm `/playground`, directory
recipes, no-JS links, canonical/filtered metadata and asset versions in both paths.

Use the coordinated controller/container procedure above: pause **only** the resource
cron, preserve the other four schedules, wait through propagation and any owning
lease/checkpoint, and never clear a lease after an interrupted response. Keep the
pause through adoption. Verify actual controller and Python backend adoption, then
probe legacy and typed HTTP/MCP queries (including an unsafe integer), version drift,
source holds, expired arrivals and the bounded download. A static release header is
insufficient. Avoid treating the new static UI reaching an older backend as adoption.
Restore all five configured schedules only after the matching backend/assets pass.

Measure real read/maintenance headroom without raising quotas. Retain failed or
unknown receipts and the last accepted checkpoint. Obtain a fresh accepted backup
and perform the documented isolated checksum/SQLite/accepted-pack/source-registry
restore. Rollback code and generated assets together; additive query fields preserve
legacy clients. Never roll back accepted source facts to hide a UI failure.

The five-person, nontechnical find/filter/share pilot remains separate: target four
unaided completions, with source/current-vs-historical understanding for all five.
Record real outcomes and small-sample limitations; do not infer them from automation.

### Company logical dump retention

The company collector and uploader run `deploy/curated/expire-local.py --apply`
under the existing exclusive maintenance lock before checking the free-space
reserve. A blocked collector can therefore recover as local dumps age out.
The script checks the active checksum and two newer valid copies before
expiring up to 16 local pairs older than 30 full days (31 days, matching the
previous find policy). Missing or mismatched checksums are preserved. For a
read-only count, run the script without `--apply` under the same lock.
This applies only to official-backups, never official-offsite, restore evidence,
database contents or object storage. On recovery, check the host reserve again
and verify fresh collection, upload and independent restore receipts separately.

### Scheduled review diagnostics and partial racing coverage

The private diagnostics response keeps the 20 most recent scheduler issues.
A tick that finds a confirmed live lease returns deferred and leaves pending
work intact. Other exceptions remain failures. Large checkpoint builds process
inventory metadata in 256-row batches and stream the archive checksum.

For a completed results response rejected specifically for an absent public
participant ID, the operator may submit `isolate_incomplete_meeting` through
the existing authenticated racing operation with the exact attempt and the
SHA-256 of the deployed public_results.py and normalize.py bytes, in that
order. Both ledgers must identify the same parser rejection. The incomplete
meeting stays held and visible, its charge and failure remain recorded, and
only meetings blocked by the shared hold are resumed. No provider request is
made by isolation. HTTP denials, unknown attempts and missing receipts block it.

The company uploader estimates today's consumed PUTs from its local UTC receipts
under the writer lock. It reserves room for a whole multipart upload before
starting a new job. A deferral creates no fake success and does not replace the
last verified restore. The gateway still enforces its own read and write quotas.
When two exceptional recovery uploads use the daily budget before the ordinary
timer, schedule one qualification after midnight UTC and before the prior
24-hour recovery window closes. Retain the ordinary 05:17 UTC timer.

### P0 and P1 recovery plan, 20 December 2026

1. Check the accepted company pointer, the verified offsite restore and the
   102 staged or published weekly pairs separately. Preserve one public version
   per UTC day. Use the next eligible publication and verify the newly visible
   coverage date through the API and a pinned company search. Never count a
   staging receipt as a publication. Confirm that host maintenance remains on
   the intended immutable checkout and that the daily budget guard still runs.
2. Verify the queue on a restored production copy. Policy source-review-12
   replays sourceSelection, not the parsed output path. Legacy Census table
   links default to the adapter's built-in dataSet path. Reopen only stale
   non-source cooldowns on previously queryable data. Leave actual source
   holds, daily quotas and per-host concurrency intact. Record aggregate outcome
   counts and check both overdue counts and actual validations after deployment.
3. Run the normal coordinated release. Verify both policy versions, MCP and
   HTTP queries, the five schedules and a new isolated restore. Monitor
   schedule failures separately from access restrictions and missed deadlines.
4. A manual HKEX summary review needs a new approval digest and the exact
   inspection ledger ID. Under the source writer lock, use collect with manual
   provenance, lookback=1 and summary_review containing ledger_id and
   approval_sha. Only an unchanged, fully inspected legacy redirect is eligible.
   The filing path remains excluded. Allow one menu and the four current
   reports. Stop on unexpected responses, never follow redirects and never
   repeat a claimed inspection. If staged, the normal host job must restore,
   qualify and publish the candidate before backing up the accepted pointer.
5. Preserve unresolved company addresses. Two consecutive identical truncated
   HTTP 400 receipts allow only the oldest due retry per registry scope and
   response fingerprint in a batch. Independent priority, refresh and new
   identity reads remain eligible. A successful exact response is still
   mandatory to publish an address.
6. For an isolated racing meeting, retry_isolated_meeting requires the recorded
   attempt and the changed parser's transformSha256. Preserve the earlier error.
   The WV withdrawal marker may have an unlinked three-dash jockey value only
   when both languages agree. All other participant, result, budget, capture,
   checksum and publication requirements still apply.

### Maintenance interruption evidence, 22 December 2026

Policy source-review-14 keeps the last started phase alongside the existing
maintenance lease. Private diagnostics expose maintenanceProgress and the
20 most recent interruptedMaintenance entries. A new claim after expiry moves
the previous unfinished phase to that history. A phase alone does not prove
that an operation finished or a backup was saved. Compare the scheduled job,
accepted manifest, immutable checksum and maintenance receipt before recovery.
An interrupted transfer keeps its original lease. Never clear it for a retry.

A resource HTTP 500 can include an allowlisted phase and failure category
in the controller receipt. The backend returns no exception text. Failures
without that detail remain unresolved. A successful later tick does not
change an earlier failure. Use the exact time range for Worker errors.

The review queue skips WMS imagery on record reads and preserves the source
checks and outstanding accepted debt. Policy updates after version 12 retain
selection cooldowns. A reserved, unknown or held racing source attempt stops
automatic collection before unrelated meetings can be relabelled. Existing
held meetings, request charges and accepted results remain intact.

### Scheduled delivery and retained fixtures

Use the private scheduleDeliveryFailures history to correlate an exception at
the calling Worker with recentScheduleIssues and interruptedMaintenance. Match
the pack and scheduled timestamp before counting events. A fresh connection
records only error flags and timing after a failed call. It never resends the
maintenance operation. Overload skips the extra call. If the Worker itself is
terminated there may be no delivery receipt. Neither a missing flag nor a
later successful checkpoint establishes the cause of an interruption.

During a racing source hold, retained calendar entries with a positive race
count can become pending when their date passes. They require no network
request. A pending entry does not establish results. Existing jobs, holds,
charges and published meetings are unchanged.

### Recovery ownership and address admission, 24 December 2026

The controller admits each pack once per scheduled UTC minute. Busy infrequent
jobs remain pending. After dispatch starts, an interrupted occurrence becomes
unknown and cannot be dispatched again by another tick. An expired owner cannot
finish another owner's lease or write its receipt. Match the original occurrence,
last phase and accepted manifest before any operator recovery.

The committed recovery pointer is `latest.json`. Snapshot downloads and restarts
use its immutable archive after checking the key, size and checksum metadata.
The full restore still verifies the bytes and accepted packs. The legacy
`latest.snapshot.tar.gz` mirror exists for older images. Conditional writes
and a lease check before each pointer prevent stale replacement. If the mirror
and manifest differ, keep both immutable objects and diagnose the interrupted
publication before any rollback to a mirror-based reader.

Source-review-15 rotates only long-failing, never-validated app.legco.gov.hk
resources. After seven or more failures, a due unavailable item with a
transport failure gets one slot per dataset per batch, oldest deadline first.
No cooldown is shortened. Aggregate transport categories exclude raw error
text and request parameters. Compare ordinary validation and overdue totals
separately from these failures.

The private racing admission action `verify_timeout` checks an exact mapped
reservation for a fully charged, unresolved ConnectTimeout. It returns only
a boolean. Neither a match nor a mismatch authorizes a retry. Ordinary late
success cannot replace a recorded unknown outcome.

The company collector admits provider budget and the address claim within
one transaction. Require more than one configured HTTP timeout (30 seconds)
before reserving and again before committing an address claim. A slow
response can still exceed the batch deadline after dispatch. Rejection before
dispatch leaves the queue turn and both budgets untouched. The job reports
a deferral separately. Once admitted, interruptions and failed reads retain
their charges. Never rewrite historical receipts to account for this change.

### Sparse numeric company prefixes

If an isolated company restore fails its read deadline, keep the dump, owning
clone and original receipt. Compare the effective membership plan for the
numeric, English and Chinese fixture prefixes on the clone. The prefix reader
tests capture membership without multiplying historical rows. For a numeric
prefix the name restriction stays inside a subquery with OFFSET 0 so a small
page limit does not favor a long entity index scan. Both the public reader
and the restore verifier select this path. The 2-second query timeout and
subsecond p95 requirement are unchanged.

For each immutable host release verify the contents against the source commit
and write that commit to the release root's .release-commit file before
activating the symlink. Never retrofit a commit into an old dump receipt.

### Gateway checkpoint packing

The gateway uses `fixed-schema-v1` for the private SQLite backup copy.
The existing schema BLOBs remain independent zlib streams. Fixed Huffman
codes let the outer gzip archive compress repeated field descriptions across
otherwise distinct rows. Existing fixed single-block streams are validated
and reused. Expanded inventory text, record caches, captures, review history
and all accepted versions keep their previous contracts.

For large metadata databases the private copy switches to rollback journal
mode before vacuuming with 16 KiB pages. This reduces wasted space between
metadata records. The live source is never repaged or vacuumed by this step.
Restored databases use WAL on service initialization. The archive format
and all three byte ceilings are unchanged. Older readers can restore the new
files. Rollback must still compare both stored pointers and the accepted SHA.

For a rollout require the same checkpointPacking value in controller
diagnostics and Python health. Verify the next ordinary committed snapshot
against the manifest, measure its compressed and restored sizes, check
capture hashes and database integrity, and confirm the accepted packs.
Compare sizes on the same input when evaluating a change. Different
maintenance ticks can contain different resource caches and captures.

### Resource maintenance and the November 22 timeout, 26 December 2026

Verify source-review-16 and scoped-timeout-3 on the backend. Scheduled resource
maintenance separates review from checkpoint creation under the same lease.
A 204 acknowledges review only. The next phase, checkpoint, requires the
same process and a single-use ticket. A 409 or interrupted transfer retains
ownership until expiry. Never replay either leg. Check the manifest, digest
and isolated restore before reporting success.

The original operator-authorized exception applies only to the 2026-11-22 Sha Tin
race 7 ConnectTimeout at 2026-12-20 15:37:16 UTC. While the resource trigger
is paused and the controller idle, match the local attempt to its pending
durable receipt with verify_timeout. Use the private racing operator action
isolate_timeout with that local attempt and meetingDay 2026-11-22. Check the
accepted snapshot before resuming scheduled work. If a response is lost,
inspect both ledgers and the accepted snapshot before taking further action.
Never resend the source request, settle the unknown or refund its charge.

After isolation, data.isolatedTimeouts in racing status records the
unverified date and retry prohibition. Only unrelated, queued, past meetings
can advance, one results request per ordinary resource tick under existing
limits. No calendar or profile fetch is authorized. A new unresolved request
still stops collection. Check that the restored queue retains the original
hold, that only unrelated dates advance and that published coverage counts
only accepted results.

LegCo reviews on app.legco.gov.hk use the locked CA bundle with certificate
and hostname verification. Check lastLegcoReview on the resource receipt
for bounded failure categories on the ordinary rotation. Preserve failures
and cooldowns. Do not run extra probes or infer validation from an attempt.

Policy source-review-17 distinguishes an issuer failure on a single presented
certificate from one on a longer chain. The issuerHints counters use a closed
list of public authority categories, with other and unavailable fallbacks.
They describe unverified claims from the original failed handshake. Do not
trust them for authentication or start a second connection. No certificate,
subject, raw issuer, serial, URL or response content enters the counters.

### LegCo intermediate certificate

On Dec 26 the ordinary review recorded six single-certificate issuer failures
for app.legco.gov.hk naming Hongkong Post e-Cert SSL CA 3 - 17. Policy
source-review-18 supplies just the [public intermediate](https://www1.ecert.gov.hk/root/ecert_ssl_ca_3-17_pem.crt)
on this exact host. The DER SHA-256 must match the
[Hongkong Post CA audit, page 10](https://www.ecert.gov.hk/product/cps/ecert/img/HKPCA_WebTrust_CA_2025.pdf#page=10).
The full chain must verify to an existing trust root with hostname checking.
Partial-chain trust is disabled. No runtime issuer download or second request
is permitted. The intermediate expires 3 June 2032. For rotation, check the
ordinary receipt, verify the replacement against authority documentation and
the existing roots, and re-run the isolated TLS tests. Never assume a failed
handshake proves identity or that successful TLS implies valid source data.


### Second racing hold, 27 December 2026

The only additional exception is the English Sha Tin race 6 results layout
rejection for 2026-11-14 at 2026-12-26 11:12:16 UTC. Keep both the layout
rejection and the 2026-11-22 timeout unresolved and fully charged. Never
retry either request or classify the layout as repaired. Neither held
meeting can be refreshed or published.

With the resource trigger paused, verify scoped-holds-4 on the controller
and backend, idle leases and the accepted manifest. Match both local
receipts to the durable admissions using verify_timeout and verify_layout.
The authenticated racing action isolate_layout accepts the exact local
attempt and meetingDay 2026-11-14. It makes no source request. A lost
response requires inspection of both ledgers and the accepted backup
before any further action. A missing or changed receipt stops admission.

Restore the exact operator checkpoint. Compare the two original charges,
queue, accepted results and attempt count against the prior state. Check
data.isolatedLayouts and data.isolatedTimeouts over HTTP and MCP. Restore
the five schedules and verify only unrelated past results progress on
ordinary ticks. Every other unresolved request still blocks collection.

### LegCo record checks, 27 December 2026

Policy source-review-19 keeps the original source deadlines and access
limits. Persistent unvalidated LegCo HTTP and transport failures share the
same one-per-dataset retry rotation. The last review carries bounded HTTP
status, size and transport categories. An HTTP error does not establish
a missing record. Keep restricted and oversized resources held.

The LegCo XML reader handles the inventoried OData endpoints only. Count
top-level Atom entries and retain inline relationships as nested data.
Reject partial pages, conflicting counts and duplicate fields. Only a new
read using the entry reader can establish entry counts. Existing envelope
observations retain their original timestamps and history. Directory
metadata labels them feed_only and omits an inferred entry total.

LegCo JSON uses a single transfer with the existing streamed file ceiling,
keeping small responses on the in-memory reader. The directory may offer
a separately validated alternateFormat for the same dataset, endpoint and
filter selection. It must not substitute the format automatically or update
the original validation. Check both formats through catalogue HTTP and MCP.
Use the next ordinary source review for upstream acceptance. Do not request
an extra read to qualify a held source.

### Scheduled maintenance lifetime

Controller contract checkpoint-ownership-3 registers the same maintenance
promise with the Durable Object's waitUntil and the calling RPC. This allows
the controller to keep working after caller disconnection. A process reset
can still interrupt execution. Never send a second review or release a lease
on the strength of a delivery failure.

The existing maintenance receipt includes the triggering scheduledAt, elapsedMs
and milliseconds per phase. When the controller still has progress matching
that occurrence, the bounded delivery history includes phase and phaseElapsedMs.
Treat a missing phase as unknown. Check the occurrence, committed manifest,
restore and current lease together. A caller failure remains a failure even
when that occurrence later commits. No new trigger, retry or polling operation
is involved.

### Address evidence and LegCo pagination, 28 December 2026

The official collector rejects duplicate JSON fields in both address results and
negative responses. The private addressShape receipt distinguishes non-list,
empty, malformed-row and multiple-row responses using only shape and counts.
When multiple rows all carry the exact requested BRN, the rejected capture is
retained for offline investigation. Mixed identities retain aggregate evidence
only. No multiple-row response advances an observation, even for identical rows.
Inspect rejected bytes only in the private store. Do not print identities,
refund charges, change deadlines or infer a negative from ambiguous data.

Policy source-review-20 checks the LegCo OData JSON envelope on the original
transfer, including spooled files. A continuation link, conflicting count or
duplicate field prevents acceptance. No next link is followed. The revised
reader uses a separate cache key and compares the prior schema for drift.
Earlier JSON counts still describe the received rows. The directory marks
paginationChecked false until a qualifying review, including on alternate
formats. Check the ordinary receipt and preserve all size and access holds.

### Matching interrupted deliveries, 29 December 2026

Controller contract checkpoint-ownership-4 awaits scheduled delivery in the
cron handler. The existing fresh connection records a lost reply before
waiting for the exact same in-flight promise, matched by triggering pack
and scheduled time. A resource tick can execute a pending daily job, so use
the trigger pack for correlation and the maintenance pack for the work.
A process reset loses the in-memory promise. Never re-dispatch, clear
the safety lease or assume a disconnected caller stopped the controller.

The original caller error remains a failure. The private delivery receipt
can also carry completion.status and completion.elapsedMs if the same
occurrence commits. This covers a failure recorded before commit and a
late receipt that still matches the latest committed status. Missing
completion is inconclusive. Check the manifest, phase, interrupted lease
history and restore separately. No new trigger or polling loop is required.
