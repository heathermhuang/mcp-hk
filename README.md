# mcp.hk — Hong Kong. One connection.

MCP.HK is an independent open-source Hong Kong public data explorer,
HTTP API, and MCP server covering government and independent sources.

## Connect and check your first result

Use the read-only endpoint `https://mcp.hk/mcp`. No MCP.HK API key is required.

[ChatGPT](https://mcp.hk/connect?client=chatgpt#client-settings) · [Codex](https://mcp.hk/connect?client=codex#client-settings) · [Claude Code](https://mcp.hk/connect?client=claude#client-settings) · [Cursor](https://mcp.hk/connect?client=cursor#client-settings) · [繁體中文](https://mcp.hk/connect?lang=zh-Hant)

> Use MCP.HK to run hk_district_statistics with districtId central-western. Give me the population, reference year and original source link.

Check that your client actually calls the tool. Compare the result with the
[public API](https://mcp.hk/api/v1/districts/central-western/statistics).

[Try five more tasks](docs/connect.md#five-tasks-to-try) or [browse without an AI client](https://mcp.hk/playground).

MCP.HK began as a fork of
[mcp-open-data-hk](https://github.com/mcp-open-data-hk/mcp-open-data-hk).
The original MIT licence and copyright notice are preserved in [LICENSE](LICENSE).

Public data exploration: [/playground](https://mcp.hk/playground) provides bilingual source choices, visual exact filters, page-scoped views and bounded evidence downloads. See [the workspace guide](docs/data-playground.md) for capabilities and source limits.

## Public interfaces

- **Addresses:** bilingual DPO ALS lookup and candidate selection.
- **Restaurants:** complete validated FEHD/CSDI licence snapshots, text/district/radius
  queries, stable pagination and full-result summaries. Imports use CSDI's official
  single-response GeoJSON download because its paginated API can serve mixed
  source editions. Source record dates remain separate from validation time;
  source status exposes the actual download URL. Invalid collections, duplicate
  licence IDs, low coordinate coverage and large row-count drops retain the
  previously accepted snapshot.
- **District population:** all 18 districts, published reference year, population in
  persons, area and density.
- **Racing:** stored HKJC factual results and participant identities, explicit coverage, pinned REST/MCP and CSV/JSON downloads. [Racing explorer](https://mcp.hk/racing); [pipeline and limits](docs/verification/racing-20261025/PRODUCTION.md).
- **SeeHouse / 睇樓:** Hong Kong building search, source-linked sale/rental listings,
  observed asking-price changes and coverage from our existing pipeline. [Search properties](https://mcp.hk/properties). [Pack contract](docs/seehouse.md).
- **Plate.hk (first external pack):** independent auction-history index, historical
  comparisons and dataset coverage, with original source links. [Search Plate.hk](https://mcp.hk/coverage?q=Plate.hk&access=all).
- **Real-time transport:** source-timestamp-validated MTR, bus, green-minibus and ferry arrival adapters, short caches and explicit coverage scope. See [request contracts and live verification](docs/transport.md).
- **Generic resources:** reconciled DATA.GOV.HK/CSDI inventory, source schema inspection and bounded record queries across CSV, JSON, GeoJSON, Excel, XML and API families. See [resource contracts and honest coverage](docs/resources.md) and [the coverage explorer](https://mcp.hk/coverage).
- **Developer interfaces:** catalogue, resource and specialist tools over
  remote Streamable HTTP, local stdio, REST and OpenAPI.
- **Discovery:** one bilingual search covers connected queries and source datasets, including independent providers. Guided queries and the neighbourhood explorer use the real HTTP
  API, with source citations, error/empty states and equivalent HTTP/MCP/JSON views.

Hosted service: **https://mcp.hk** · [Browse data](https://mcp.hk/coverage) · [Connect your AI](https://mcp.hk/connect).

Remote MCP: `https://mcp.hk/mcp` (Streamable HTTP, public read-only, no server API key).
See [client connection examples](docs/connect.md) and [production recovery/schedules](docs/production.md).
Optional hosted agent registration, read-only credentials and owner-controlled revocation
are documented in [auth.md](https://mcp.hk/auth.md) and [the auth runbook](docs/agent-auth.md).
Anonymous public MCP/API access remains available.
Importing data locally does not modify the hosted service.
No model key or Cloudflare account is required. Runtime databases/captures are not
bundled or relicensed as MIT data.

## Quickstart

```sh
git clone https://github.com/heathermhuang/mcp-hk.git
cd mcp-hk
uv sync --extra test --extra dev
uv run mcp-hk-refresh all
uv run mcp-hk-http
```

Open `http://127.0.0.1:8000/demo`, `/sources` or `/docs`.
Set `MCP_HK_DATABASE` to use a different persistent database path.

```sh
curl 'http://127.0.0.1:8000/api/v1/addresses/search?q=Central%20Government%20Offices'
curl 'http://127.0.0.1:8000/api/v1/restaurants?lat=22.28046&lon=114.16537&radiusM=500&includeSummary=true'
curl 'http://127.0.0.1:8000/api/v1/districts/central-western/statistics'
curl 'http://127.0.0.1:8000/api/v1/plates/search?q=AA88'
curl 'http://127.0.0.1:8000/api/v1/plates/comparables?q=AH168'
curl 'http://127.0.0.1:8000/api/v1/packs'
```

For local stdio use `uv run mcp-hk`; the original `mcp-open-data-hk` command remains
available. For remote MCP connect to `http://127.0.0.1:8000/mcp` after starting the
HTTP server. Host/Origin allowlists must be configured for another hostname.

See [source field contracts and attribution](docs/sources.md),
[operations, Docker and release gates](docs/operations.md), and
[the upstream README](docs/upstream-readme.md) for the eight original tools.

For offline preparation of historical corporate packs, see the
[Enigma archive audit](docs/enigma-audit.md). This operator workflow acquires,
inspects and verifies the original release in isolation; it does not publish a
new data pack or modify the serving application.

## Contribute and verify

```sh
uv run pytest
uv run black --check src tests
uv run flake8 src tests
uv run python -m build
```

Keep source connectors, shared services and transport adapters separate. Add a small
attributed fixture and a deterministic failure test when changing a source schema.
Never expose arbitrary upstream URLs, SQL, ingestion controls or credentials through
public tools. Existing live network probes are opt-in with `pytest --live`; they do
not replace deterministic regression tests.

See [Plate.hk pack examples, semantics and limits](docs/platehk.md). Government
metadata discovery stays on `/api/v1/datasets`. Unified discovery uses
`/api/v1/catalogue/datasets` or `hk_catalogue_search`, with `access=all`,
`connected` or `sources`. Connected results include direct user actions and
HTTP/MCP methods; native source results include resource capability summaries.
The pack-only `/api/v1/packs` and `hk_data_packs` remain available.
See [the discovery UX contract and next onboarding priorities](docs/discovery-ux.md).

Public [developer guides](https://mcp.hk/guides) cover the HTTP API, MCP connections,
source citations and freshness in English and Traditional Chinese. See the
[search and AI discovery contract](docs/search-and-ai-discovery.md) for canonical
pages, the sitemap, crawler checks and owner indexing/citation measurement.

Agents can discover the existing MCP and HTTP services through well-known
catalogues, request Markdown representations and use read-only browser tools.
See [agent discovery contracts and validation](docs/agent-readiness.md).

The detailed expansion plan and acceptance criteria are in [the engineering plan](docs/plans/government-expansion.md). Inventory discovery is not full government data onboarding; consult live coverage for validation, failures and remaining work.

The optional [Hong Kong archival entity read model](docs/curated-read-model.md) provides offline normalization, indexed PostgreSQL queries, a private backend and opt-in REST/MCP company tools. Production requires a configured, restore-qualified backend.

Official company observations are maintained separately from Enigma. Use
`hk_company_search` / `hk_company_get` with `view="latest_observed"`, or
`GET /api/v1/companies?q=HONG%20KONG&view=latest_observed`. Official record IDs
are namespaced strings; use the exact returned `entity_id` and pin its `version`.
`hk_company_updates_status` and `/api/v1/companies/updates/status` report accepted
weeks, missing backfill, the address subset denominator, monthly lender cutoff and
recent ingestion outcomes. `/companies` provides both official and archival views.
See the [P6 source and operating plan](docs/data/official-company-updates-plan.md).
