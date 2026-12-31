# Usage accounting, limits and website analytics

The public policy pages are `/terms` and `/privacy`, in English and Traditional
Chinese. Their footer links and analytics settings are shared with the homepage
and data explorer. The project is described as mcp.hk; no unverified legal company
name or private email address is invented. General contact uses the existing
repository issues channel, with instructions not to publish personal information.

## Operational usage

The existing Cloudflare Container Durable Object stores daily aggregate counters
in its own durable SQLite database, separate from the container's public-data
snapshots. Container sleep/replacement does not erase these counters. No new paid
analytics service is required. Counters start at deployment; earlier traffic is
not reconstructed or presented as measured data.

Each completed backend request is grouped by UTC day, HTTP/MCP, allowlisted
operation, dataset/resource identifier when available, HTTP status and outcome.
Recorded measures are requests, request body bytes, observed streamed response
body bytes, returned items when known and total duration in milliseconds.
MCP `isError` and JSON-RPC errors count as failures even with HTTP 200. Cancelled
streams and stream failures retain the bytes observed so far. Bodies are inspected
in memory up to 256 KiB to extract response metadata, then discarded; larger
responses retain byte counts and explicitly unknown item counts. SQL failures
emit only the fixed `usage_write_failed` event and do not expose request bodies.

These are application payload bytes before edge compression, not wire bandwidth,
provider download bytes, billing or unique visitors. Returned items are the
returned page, including catalogue metadata, never `meta.total` for the dataset.
Some metadata-only operations do not have a meaningful item count. A dataset ID
is resolved from a successful resource response or known pack provenance;
failures may only identify the requested resource. Unknown operations are grouped
as `other`, without recording arbitrary URL paths, tool names or arguments.

No query strings, raw arguments, returned records, user-agent strings, individual
event logs or client identifiers are persisted in aggregate usage. Retention is
90 UTC days. Expired counters are removed on activity and hourly maintenance.

Read the authenticated operator report (never put its token in a URL):

```sh
PYTHONPATH=src .venv/bin/python scripts/cloudflare_ops.py usage --days 7
```

This uses `GET /__ops/usage?days=7` with the existing operations Bearer credential.
Unauthenticated access returns 404. The report includes full-period totals, up to
5,000 grouped rows and a `truncated` flag. Request 1–90 days to narrow the report.
The private report is not sent to Google Analytics. Cloudflare observability and
the R2 public-data backup manifest are separate evidence sources.

The public dashboard at `/usage` uses `GET /api/v1/usage`. The feed publishes UTC
daily totals from the same counters for today and the prior 30 days. A day without
an MCP observation has null counts. Recognized tool calls exclude protocol setup,
pings and unclassified operations. Outcome counts distinguish OK responses,
failures or rate limits, and uninspected or interrupted responses. The dashboard
checks for new snapshots every 30 seconds while visible. Named tools are ranked
over completed days, with a five-call minimum and at most eight results. Operator
traffic is included. The feed contains no caller, query, or dataset identifiers.

## Private attribution

`PYTHONPATH=src .venv/bin/python scripts/cloudflare_ops.py attribution --days 7`
reads the authenticated, non-cacheable `GET /__ops/analytics` report. It covers
newly measured MCP tool attempts and HTTP building lookups. Older counters
cannot reconstruct attribution or recover tool names previously grouped as
unknown. Registry parity is tested against the production tool configuration.

Generate a signed five-minute operator header with
`python3 scripts/usage_test_header.py` and attach it to test requests. The
header only labels measurement and grants no access or quota exemption.
Unmarked traffic may include earlier test clients. A recognized product family
is either provided by `X-Mcp-Usage-Client` or inferred from a bounded user-agent
allowlist. The actual header value is discarded.

Clients can opt in with a locally generated random UUIDv4 in
`X-Mcp-Usage-Installation`. The legacy counter keeps a keyed hash and last two UTC observation days, in a table capped at 8,192 installations and retained for
30 reporting days. The report gives distinct and returning installation
counts, along with linking and capacity counts. An installation can belong to
more than one person or be reset by a single person. DNT, GPC and explicit
opt-out suppress client family and installation. Attribution contains no raw
IP address, query text, raw user-agent string, or response body.

Property outcome categories distinguish invalid queries, missing buildings,
provider errors and successful empty listing sets. A valid building can have
zero qualifying listings. HTTP status alone cannot express MCP tool errors.

## Enforced limits

`GET /api/v1/limits` returns the current policy. Admission is serialized through
the one production Durable Object, across Cloudflare locations. Limits are:

- 60 backend requests per network IP per fixed UTC minute;
- 50,000 admitted backend requests per UTC day, shared across clients;
- 10,000 address requests per UTC day, shared across clients;
- 65,536 request-body bytes, enforced while reading, including chunked bodies;
- one JSON-RPC operation per MCP request (batch arrays are rejected).

`RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` are exposed to browser
clients; Reset is seconds until the fixed window ends. A 429 includes
`Retry-After` and `scope=client_minute` or `shared_daily_budget`. Daily exhaustion
retries at the next UTC day, not after an arbitrary minute. Shared networks share
an allowance. Static pages/assets and private maintenance bypass these backend
limits. Rejected requests are still counted as failures/throttles; the daily
admission budget counts admitted requests, so the two totals need not match.

The edge replaces any client-supplied `x-mcp-client-ip` with Cloudflare's network
identity before calling the object. Its quota key is a daily HMAC using the
existing secret; raw IPs are not stored in new quota buckets. Buckets cover up to
three minutes and expired entries are pruned on traffic or hourly maintenance.
This is not an individual-user identity or unique-visitor estimate.

## Google Analytics activation

`GA_MEASUREMENT_ID` is a non-secret production configuration value. The dedicated
GA4 property is `mcp.hk` (property `559386431`, account `39547952`), with web stream
`mcp.hk web` (`16147472136`) and measurement ID `G-Y1PSQCCW4C`. It uses Hong Kong
reporting time and HKD currency. Enhanced Measurement was disabled with explicit
owner approval on 2026-10-17. Google Signals and user-provided data collection
were confirmed off. Current GA4 retention settings are 2 months for event data,
14 months for user data, with reset on new user activity enabled. These controls
do not cap aggregated standard reports.
Never copy an ID from a different project or invent one. `/assets/site-config.json`
exposes only a validated `G-…` value, with no operations credential. A missing ID
disables the Allow analytics button and sends no Google requests.

Before activation, configure the GA4 stream with Enhanced Measurement disabled
(including automatic page changes, site search, form interactions and outbound
clicks), advertising/Google Signals disabled and the desired event-retention
setting. The app sends explicit page views for document and in-app navigation.
Do not claim receipt in the correct GA property from merely loading the script.
Verify the stream's Realtime/DebugView after an approved fresh-browser test.
Verify that rejection, DNT and GPC suppress collection and that a preview host
does not load the tag.

On HTTPS mcp.hk, a configured tag starts automatically on a fresh visit without
writing a browser preference. GPC or DNT keeps it off. Events use only origin
and pathname, an empty referrer and the generic mcp.hk title. API/MCP calls,
query parameters, URL fragments and returned records are excluded. The
affirmative preference and Analytics cookies have a 180-day lifetime.
An explicit rejection stays in place until changed. Rejection disables the tag,
clears first-party `_ga` cookies and reloads a page with an active tag.

References: [GA4 configuration](https://developers.google.com/analytics/devguides/collection/ga4/reference/config),
[Cloudflare Durable Object SQL](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
[PCPD policy guidance](https://www.pcpd.org.hk/misc/dpoc/files/pics_and_pps.pdf).

## Automatic website analytics — 5 November 2026

The production browser starts GA4 on a fresh public visit without an opt-in
prompt or a stored affirmative choice. Existing explicit refusals and DNT/GPC
remain effective. Settings open only on request. Page paths exclude queries and
fragments; API arguments and records never enter GA4. API usage accounting
continues independently. No historic traffic is reconstructed.

### Reading the private breakdown

Compare mcpTraffic (all observed protocol requests in the UTC window) with
toolActivity (registered attempts since attribution began, split by marker).
Unknown clients overlap outcomes. A selection prompt, confirmed empty page,
failure and unconfirmed stream are distinct. Some older categories predate
these distinctions. Unclassified throttles may occur before reading a body.
Do not attribute them to a particular tool. Installations cover voluntary
linked activity across measured operations, including building lookups.
independentUsage stays null without separate evidence.

### Optional client configuration

On /connect, the default copy action includes no installation header.
For Codex and Cursor, the separate optional copy action generates a new
UUIDv4 locally per client on this page and adds it only to the private configuration copied to the clipboard alongside an external declaration. Do not commit that configuration. Remove the
`X-Mcp-Usage-Installation` and `X-Mcp-Usage-External` headers and reload the client to stop sending it.
Changing a website preference cannot edit a configuration already copied.

The page disables the optional action for DNT, GPC and explicit opt-outs.
It never sends the generated value to a browser analytics service or saves
it to web storage. The server ignores the header on signed operator tests.
A voluntary returning installation is evidence of repeated use of one
configuration. Independent customer use requires separate confirmation.

### Internal attribution and tool recovery

The transport and capability verification scripts mint short-lived test labels
for each production MCP request when the operator file is present in the primary
checkout. Other clients do not need the file. Never distribute it. For a managed
client that only supports fixed HTTP headers, run
`python3 scripts/usage_test_header.py --internal-agent` privately and install
only the returned header on the MCP.HK connection. Reload that connection.
The label classifies calls until the operations key rotates. Reissue it on
rotation and remove it before sharing a configuration. Neither label authorizes
a request. Both are stripped before the Python service and take precedence over
installation linking. Tests take priority if both labels are present.

In the private attribution report, exclude both `operator_test` and
`internal_agent` for adoption analysis. A user-agent string alone never marks
internal traffic. Unmarked and privacy opt-out totals cannot prove independent
use. Public totals still include operator activity.

For legacy English dataset search and details, a provider timeout or outage
can return accepted catalogue metadata with a `recovery` notice, generation,
check time and upstream reason. The private outcome is `catalogue_snapshot`.
Plain keyword recovery is limited to ten terms and 100 results per page.
Missing matches, unsupported queries, tracking requests and incomplete details
retain an error. No fallback supplies observation values or asserts freshness.

### Weekly external adoption

Run `python3 scripts/weekly_adoption.py` from the operator checkout. The report
uses the authenticated, no-store `GET /__ops/adoption` endpoint. It compares
completed Monday–Sunday UTC weeks with a separate current interval in JSON.
Check coverage, registered-call reconciliation and capacity before reading trends.
Before the rollout, linked external counts are unavailable. Never backfill them
from anonymous calls or GA4. Public traffic includes tests.

* Verified counts require an independently confirmed outside integration and
  its consent. Provision a unique private pair of metadata headers with
  `python3 scripts/external_installation.py --confirmed-external-opt-in --out /absolute/private/path`.
  Use only for the verified external integration. These headers grant no
  permissions. Never test a real external installation or reuse its configuration.
  Reissue after operations key rotation. Attribute a configuration, never a person.
* Visitors who voluntarily copy the external settings from Connect provide
  their own declaration. These results remain separate even if client names match.
  Other clients may opt in with a private UUIDv4 in `X-Mcp-Usage-Installation`
  and `declared` in `X-Mcp-Usage-External`. Removing both stops measurement.
* Internal or test markers, even stale ones, exclude the installation from
  adoption during the retained window. Internal checkers without a signing key
  must send `X-Mcp-Usage-Exclude: verification`. Explicit privacy signals suppress
  linking. Unknown callers, HTTP API lookups, setup events, protocol calls and
  user-agent claims cannot establish external use.
* Active means one successful registered MCP result (including an explicitly
  identified catalogue recovery). Repeat requires at least two UTC days that
  week. Retained means active in both adjacent weeks at the same evidence level.
  Empty results, selection prompts, uninspected streams and failures cannot activate.
  Daily counts use only a keyed installation hash, day and evidence class, with
  30-day retention and capacity limits. No query or per-install tool history
  is included. Do not add the two cohorts to infer unique people.
