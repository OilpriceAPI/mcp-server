# OilPriceAPI MCP Server

> Give compatible AI clients source-timestamped oil, gas, LNG, carbon, fuel, and related energy data through MCP. No API key is needed to try the limited demo.

[![npm](https://img.shields.io/npm/v/oilpriceapi-mcp)](https://www.npmjs.com/package/oilpriceapi-mcp)
[![Downloads](https://img.shields.io/npm/dm/oilpriceapi-mcp)](https://www.npmjs.com/package/oilpriceapi-mcp)
[![license](https://img.shields.io/npm/l/oilpriceapi-mcp)](LICENSE)

[![Rhine Kaub Water Level](https://live.oilpriceapi.com/badge/rhine-kaub.svg)](https://www.oilpriceapi.com/live/rhine-kaub-water-level) [![Panama Canal Tanker Transits](https://live.oilpriceapi.com/badge/panama-chokepoint.svg)](https://www.oilpriceapi.com/live/global-maritime-chokepoints)

**[Get a Free API Key](https://www.oilpriceapi.com/auth/signup?utm_source=mcp-readme)** · **[Documentation](https://docs.oilpriceapi.com)** · **[API Explorer](https://api.oilpriceapi.com/swagger)** · **[Pricing](https://www.oilpriceapi.com/pricing?utm_source=mcp-readme)**

Backed by [OilPriceAPI](https://oilpriceapi.com), a normalized REST API for energy dashboards, fleet and logistics tools, maritime workflows, and market research.

**Canonical sources:** [Public product facts](https://api.oilpriceapi.com/product-facts.json) · [Hosted MCP Registry (`hosted-energy`)](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.OilpriceAPI%2Fhosted-energy/versions/latest) · [Stdio MCP Registry (`mcp-server`)](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.OilpriceAPI%2Fmcp-server/versions/latest) · [MCP Guide](https://www.oilpriceapi.com/mcp)

## Hosted Remote MCP (Zero Install)

Connect any Streamable HTTP MCP client (Claude, ChatGPT, Cursor, LangChain, PydanticAI, or custom agents) directly with no local package install:

```text
https://mcp.oilpriceapi.com/mcp
```

- **Keyless demo:** Read supported latest energy benchmarks (`energy_get_price`, `energy_compare`, `energy_market_overview`) and search the commodity catalog (`energy_search_catalog`) without an API key or signup.
- **Connected account (OAuth 2.1 + PKCE):** Unlock historical series (`energy_history`), forward curves (`energy_futures_curve`), bunker ports (`energy_marine_fuels`), drilling counts (`energy_drilling`), and catalog-wide lookups (`energy_get_latest`).
- **Agent Skill (`SKILL.md`):** Installable for Claude Code, Codex, and Cursor at [`skills/oilpriceapi/SKILL.md`](skills/oilpriceapi/SKILL.md).
- **Need local stdio tools (energy intelligence, spreads, analytics, fuel surcharges, alerts, watches)?** Use `npx oilpriceapi-mcp` below.

## Features

- **Reviewed product facts** — a keyless read-only tool and stable resource for offer, freshness, authentication, catalog, entitlement, and data-rights questions
- **Data and workflow tools** — latest values, history, futures, marine fuels, fuel surcharges, energy intelligence, alerts, market briefs, and persistent watches
- **Resources** — the reviewed product contract plus subscribable price snapshots
- **Prompts** — analyst templates for briefings, spread analysis, gas markets, diesel costs, and supply analysis
- **Natural language** — ask for "brent oil" or "natural gas", not codes
- **Broad catalog** — oil, gas, coal, refined products, metals, forex, bunker fuels, state diesel, and selected energy-intelligence datasets; access varies by plan and account
- **Ed25519 cryptographic receipts** — live signed responses include verified cryptographic provenance (`signed`, `signature_verified`, `key_id`, `verify_url`), and `opa_verify_price_signature` verifies receipts offline via `node:crypto` against `/.well-known/jwks.json` or online via `POST /v1/verify`
- **Smart errors & billing recovery** — unrecognized commodities get suggestions, proactive `X-OilPriceAPI-Billing-Status` / `X-OilPriceAPI-Billing-Action` headers surface early warnings, and HTTP 402 responses surface one-time `$9` `credit_pack_checkout_url` alongside `checkout_url`

## Quick Start

```bash
npx oilpriceapi-mcp
```

The default scope is **read-only**. Account mutations are not listed and direct
mutation calls are rejected unless write scope is explicitly enabled:

```bash
npx oilpriceapi-mcp --scope write
```

Inspect the package without opening an MCP stdio session:

```bash
npx oilpriceapi-mcp --version
npx oilpriceapi-mcp --list-tools
npx oilpriceapi-mcp --list-tools --json --profile core
npx oilpriceapi-mcp doctor --demo
npx oilpriceapi-mcp doctor
npx oilpriceapi-mcp --capabilities --json
npx oilpriceapi-mcp --config claude-code
npx oilpriceapi-mcp --config vscode
```

`--config` generates client-native, copy/paste-valid JSON for
`claude-desktop`, `claude-code`, `cursor`, `vscode`, `cline`, or `windsurf`.
It never reads or prints the configured API key. Claude Code, VS Code, and
Windsurf outputs use their supported environment or secure-input references;
Claude Desktop, Cursor, and Cline use an explicit local replacement marker.
Add `--demo` to omit API-key configuration entirely. Scope, profile, and
category options are preserved in the generated server arguments.

## What can your agent get?

Example commodity codes:

| Code              | What it is               | Typical agent use              |
| ----------------- | ------------------------ | ------------------------------ |
| `BRENT_CRUDE_USD` | Brent crude (global)     | market briefings, dashboards   |
| `WTI_USD`         | WTI crude (US)           | trading context, macro models  |
| `NATURAL_GAS_USD` | Henry Hub natural gas    | energy analytics               |
| `DUTCH_TTF_EUR`   | TTF gas (Europe)         | European energy, LNG analysis  |
| `JKM_LNG_USD`     | JKM LNG (Asia)           | LNG trading & shipping         |
| `EU_CARBON_EUR`   | EU ETS carbon allowances | CBAM, maritime compliance, ESG |
| `DIESEL_USD`      | Diesel (Gulf Coast)      | fleet & fuel-surcharge math    |
| `JET_FUEL_USD`    | Jet fuel                 | aviation ops                   |
| `VLSFO_USD`       | Marine bunker fuel       | voyage costing                 |
| `GOLD_USD`        | Gold                     | macro & portfolio context      |

## Installation

### Try it without an API key

The server works out of the box in **keyless demo mode** — just omit `OILPRICEAPI_KEY` from the configs below. The price tools (`opa_get_price`, `opa_compare_prices`, `opa_list_commodities`, `opa_market_overview`) serve latest available values for a limited demo commodity set, and every other data tool explains its account requirements. Demo responses are marked with a footer. For the broader account-enabled catalog, history, futures, and alerts, [get a free API key](https://oilpriceapi.com/auth/signup?utm_source=mcp-demo) and add it to your config.

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "oilpriceapi": {
      "command": "npx",
      "args": ["-y", "oilpriceapi-mcp"],
      "env": {
        "OILPRICEAPI_KEY": "your-api-key-here"
      }
    }
  }
}
```

### Claude Code

Add to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "oilpriceapi": {
      "command": "npx",
      "args": ["-y", "oilpriceapi-mcp"],
      "env": {
        "OILPRICEAPI_KEY": "your-api-key-here"
      }
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` in your project root:

```json
{
  "mcpServers": {
    "oilpriceapi": {
      "command": "npx",
      "args": ["-y", "oilpriceapi-mcp"],
      "env": {
        "OILPRICEAPI_KEY": "your-api-key-here"
      }
    }
  }
}
```

### VS Code + Cline

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "oilpriceapi": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "oilpriceapi-mcp"],
      "env": {
        "OILPRICEAPI_KEY": "your-api-key-here"
      }
    }
  }
}
```

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "oilpriceapi": {
      "command": "npx",
      "args": ["-y", "oilpriceapi-mcp"],
      "env": {
        "OILPRICEAPI_KEY": "your-api-key-here"
      }
    }
  }
}
```

### Global Install

```bash
npm install -g oilpriceapi-mcp
```

### Build the Container

Container builds require the source revision and commit timestamp so the image,
capability manifest, and build metadata are traceable to the same checkout:

```bash
docker build \
  --build-arg SOURCE_COMMIT="$(git rev-parse HEAD)" \
  --build-arg SOURCE_DATE_EPOCH="$(git show -s --format=%ct HEAD)" \
  -t oilpriceapi-mcp .
docker run --rm oilpriceapi-mcp --version
docker run --rm oilpriceapi-mcp --capabilities --json
```

The runtime image uses the unprivileged `node` user. Omit `OILPRICEAPI_KEY` for
the limited keyless demo, or inject it with your container platform's secret
manager. Do not bake credentials into the image.

## Transport

This server runs locally over stdio only. Its MCP Registry record lists the npm
package and no remote endpoint.

The hosted connector at `https://mcp.oilpriceapi.com/mcp` is not this server.
It is a separate, smaller set of `energy_*` tools with OAuth account linking,
used by hosted clients that cannot launch a local process. Use this package for
the full `opa_*` tool set. The hosted connector has its own MCP Registry
record, `io.github.OilpriceAPI/hosted-energy`, defined in `server.hosted.json`
and published by the manual `registry-hosted.yml` workflow.

## Environment Variables

| Variable                     | Required | Description                                                                                                                                                                                                                                                                                            |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OILPRICEAPI_KEY`            | No       | API key from [oilpriceapi.com/auth/signup](https://www.oilpriceapi.com/auth/signup?utm_source=npm&utm_medium=mcp&utm_campaign=readme). After the core trial, use the [public product facts](https://api.oilpriceapi.com/product-facts.json) or your account response for the current Free allowance and reset window. Dataset access and limits vary by plan and entitlement. Without a key, the server uses the limited demo. |
| `OILPRICEAPI_BASE_URL`       | No       | Override API base URL (for staging/testing). Default: `https://api.oilpriceapi.com`                                                                                                                                                                                                                    |
| `OILPRICEAPI_MCP_SCOPE`      | No       | `read` (default) hides and blocks create/delete tools. Set `write` only when account mutations are intended.                                                                                                                                                                                           |
| `OILPRICEAPI_MCP_PROFILE`    | No       | Stable inventory profile: `all` (default), `core`, `market`, or `automation`.                                                                                                                                                                                                                          |
| `OILPRICEAPI_MCP_CATEGORIES` | No       | Comma-separated category allowlist (`core`, `market`, `automation`). Overrides the selected profile.                                                                                                                                                                                                   |

## Tool Scope and Profiles

`read` scope includes all non-mutating tools, including alert history,
subscription listing, and subscription event polling. The four create/delete
tools require `--scope write` or `OILPRICEAPI_MCP_SCOPE=write`. Unknown scope,
profile, or category values fail closed before stdio starts.

Profiles reduce tool overload without replacing first-class MCP actions:

| Profile      | Included categories      |
| ------------ | ------------------------ |
| `all`        | core, market, automation |
| `core`       | core                     |
| `market`     | core, market             |
| `automation` | core, automation         |

For example, a read-only price and product-facts server can use:

```json
{
  "command": "npx",
  "args": ["-y", "oilpriceapi-mcp", "--scope", "read", "--profile", "core"]
}
```

## Doctor and Capability Contract

`doctor` checks the Node runtime, package entry point, API reachability, key
validity, current plan, and reported feature gates. `doctor --demo` performs a
bounded keyless request. Failures distinguish missing configuration, 401, 402,
403, 429, timeout, DNS/TLS, and upstream 5xx responses. The API key is never
printed.

Every package includes `build/capabilities.json`. It is generated from the same
SDK registry used by `tools/list` and records the package/version/source commit,
minimum Node version, scopes, profiles, exact inventories, per-tool annotations,
key/entitlement requirements, resources, commands, and support URLs. Website and
docs consumers should pin a package version, validate `schemaVersion` and
`sourceCommit`, and update the artifact only through an explicit dependency
upgrade. They should not scrape CLI prose or hard-code tool counts.

### API-to-MCP capability ledger

`capability-ledger.json` records an explicit decision for every operation in
the published OilPriceAPI contract (`https://api.oilpriceapi.com/openapi.json`).
Each operation is either `exposed`, naming the registered tool(s), or
`not_exposed` with a disposition (`selected`, `deferred`, `alias`,
`unsupported`, `internal`) and a one-line reason. Families group operations into
workflows, including preview API families the server calls that are not in the
canonical contract yet.

`npm run build && npm run check:capability-ledger` compares the ledger with the
live contract, `build/capabilities.json` and the REST paths `src/index.ts`
calls. It exits 1 on drift, such as a new API operation with no decision, a
removed one, or an unrecorded tool or path. It exits 2 when it cannot check: the
contract is unreachable, the build manifest is missing, or the route-policy
snapshot is older than its stated threshold. CI runs it on every pull request
and daily. When a decision changes, bump `ledgerVersion`, append to `changes`,
and link that change from the release notes.

## Tools

All tools are prefixed with `opa_` to avoid name collisions when multiple MCP servers are loaded.

| Tool                      | Description                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| `opa_get_product_facts`   | Reviewed product, offer, freshness, auth, integration, entitlement, and data-rights contract    |
| `opa_get_price`           | Current spot price for a single commodity                                                       |
| `opa_market_overview`     | Account-visible current prices returned by the API, grouped by category                         |
| `opa_compare_prices`      | Side-by-side comparison of 2-5 commodities with spread                                          |
| `opa_list_commodities`    | Account-visible commodity catalog returned by the live API                                      |
| `opa_get_history`         | Historical prices with high/low/avg/change (day/week/month/year)                                |
| `opa_get_history_range`   | Dated price rows for 1-5 commodities over a start/end date range, hourly to monthly, paged      |
| `opa_get_futures`         | Front-month futures (Brent, WTI, gasoil, TTF, JKM, EU carbon, UK NBP gas, Irish power)          |
| `opa_get_futures_curve`   | Full forward curve with contango/backwardation analysis; settlement curve by trading date for UK NBP gas and Irish power |
| `opa_get_forward_strip`   | Multi-instrument futures forward strips (`Cal+1..Cal+5` calendar strips and monthly contracts) in markdown or CSV, preserving each instrument's currency and unit |
| `opa_get_upstream_deck`   | Upstream A&D / RBL underwriting price deck: WTI and Henry Hub `Cal+1..Cal+5` strips, basin differentials (Midland, WCS, Waha, HSC), and Mont Belvieu NGL basket in markdown or CSV |
| `opa_get_futures_history` | Brent, WTI, NYMEX natural gas, ICE gasoil OHLC history per contract month, up to 730 days; UK NBP gas and Irish power daily settlements per contract, up to 1830 days |
| `opa_get_continuous_futures_history` | Continuous front-month Brent or WTI daily/weekly/monthly bars (revisable snapshots, not settlements) |
| `opa_get_marine_fuels`    | Bunker fuel prices by port and fuel type (VLSFO/MGO/IFO380)                                     |
| `opa_get_marine_ports`    | Bunkering port directory (UN/LOCODE, region, fuel services) or one port with recent prices      |
| `opa_get_marine_fuel_history` | Daily history of one marine fuel at one port; paid subscription or active trial            |
| `opa_get_rig_counts`      | Baker Hughes US total rig count with region and observation date                                |
| `opa_get_drilling`        | Drilling snapshot: rig counts, frac spreads, 30-day permits, DUCs                               |
| `opa_get_diesel_by_state` | AAA retail diesel price for any US state (50 states + DC)                                       |
| `opa_get_fuel_surcharge`  | LTL and parcel carrier fuel surcharge percentages with effective dates and source provenance    |
| `opa_calculate_fuel_surcharge` | Your own surcharge schedule (percent or per mile) applied to the EIA weekly diesel index     |
| `opa_get_storage`         | Cushing and SPR oil storage/inventory levels                                                    |
| `opa_get_opec_production` | OPEC country-level production data                                                              |
| `opa_get_forecasts`       | EIA STEO energy price forecasts                                                                 |
| `opa_get_oil_inventories` | EIA weekly petroleum stocks (latest/summary/by_product)                                         |
| `opa_get_macro_releases`  | Scheduled BLS, EIA, Fed, OPEC and Baker Hughes releases over 1-90 days, with calendar coverage  |
| `opa_get_well_permits`    | US well drilling permits (latest/by_state/by_operator)                                          |
| `opa_search_well_permits` | State-scoped permit search by county/operator/date with measured freshness gate                  |
| `opa_list_well_permits`   | Paged permit records across states and a permit-date range; Well Permits subscription           |
| `opa_preview_well_permits` | Up to 25 recent permits for one state over 1-90 days, with as-of date; any API key incl. Free  |
| `opa_lookup_well`         | API-number lookup with promoted lifecycle and exact monthly production when available            |
| `opa_get_well_activity`   | Recent permit counts/top operators/trends with explicit state-health warnings                    |
| `opa_get_well_production` | US well production — beta coverage (summary/states/state/well/top_producers/cycle_time/cohorts) |
| `opa_get_spread`          | Crack (type, crude), basis (pair, or all pairs), margin (index), spark (US/UK/EU, clean/carbon); optional date-range history |
| `opa_get_price_statistics` | Z-score, percentile and volatility of the latest price vs its trailing window; plan-gated |
| `opa_get_price_trend`     | Trend, RSI, SMA, support/resistance and signal, or one indicator series; plan-gated     |
| `opa_get_price_correlation` | Correlation of two commodities (rolling series) or a matrix of up to 10; plan-gated   |
| `opa_get_spread_statistics` | Named basis/crack/ratio spread vs its trailing distribution, or its daily series; plan-gated |
| `opa_get_natural_gas_hubs` | US physical gas hub prices as basis to Henry Hub (Waha, SoCal, Chicago and more)              |
| `opa_get_natural_gas_storage` | EIA weekly Lower 48 working gas: level, change, year-ago, five-year average; plan-gated    |
| `opa_get_data_quality`    | OilPriceAPI's own data-quality grades per series (completeness, freshness and more)            |
| `opa_get_service_status`  | OilPriceAPI's own operational health by component and update tier; no API key needed           |
| `opa_verify_price_signature` | Verify an Ed25519 cryptographic price receipt offline via cached JWKS or online via `POST /v1/verify`; no API key needed |
| `opa_get_gas_storage_regime` | OilPriceAPI OPA-EOW EU-27 & US Lower 48 (4,683 Bcf design cap) end-of-winter gas storage P10/P50/P90 risk, LNG scenarios, and regime shifts; no API key needed |
| `opa_get_oil_on_the_water` | OilPriceAPI OPA-OOW (Pre-Launch) 5-basin stationary tanker floating storage (excludes moving cargo in transit) and 9 maritime chokepoints (EIA 1H 2025 ref); no API key needed |
| `opa_get_account_status`  | Plan tier, request usage, remaining quota and reset date for the configured key                |
| `opa_get_plans`           | Current subscription plans: price, request limits and included features                        |

### Price Alert Tools (authenticated)

These tools create and manage **persistent** price alerts tied to your OilPriceAPI account, so they **require an API key** (`OILPRICEAPI_KEY`). The alert engine evaluates eligible source updates and notifies you (by email, plus webhook if you provide one) when a condition is met.

| Tool                     | Description                                                                  |
| ------------------------ | ---------------------------------------------------------------------------- |
| `opa_create_price_alert` | Create a persistent alert (commodity, operator, threshold, optional webhook) |
| `opa_list_price_alerts`  | List all alerts on the account                                               |
| `opa_delete_price_alert` | Permanently delete an alert by id                                            |
| `opa_get_alert_triggers` | Recent alert trigger activity (optionally filtered by `since`)               |
| `opa_test_price_alert`   | Dry-run one alert against the latest price (would it trigger, cooldown)      |

### Market Brief & Subscription Tools (authenticated)

The market brief gives a multi-commodity snapshot in one call. Subscriptions ("watches") are **persistent, recurring** snapshots tied to your account — the API records an event every interval, and the agent **polls** for new events via a per-user cursor (events are polled, not pushed — there is no always-on connection). These **require an API key** (`OILPRICEAPI_KEY`). A subscription differs from an alert: a watch always emits an event each interval (a running log), whereas an alert fires only on a threshold crossing. Per-account code, watch, and cadence limits apply; the API response is authoritative and returns the current limit when exceeded.

| Tool                            | Description                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `opa_get_market_brief`          | Multi-commodity brief: prices, 24h changes, 1m forecasts, spreads, optional narrative |
| `opa_create_price_subscription` | Create a persistent recurring watch (codes, interval like `5m`/`1h`/`daily`)          |
| `opa_list_subscriptions`        | List all subscriptions on the account                                                 |
| `opa_delete_subscription`       | Permanently delete a subscription by id                                               |
| `opa_get_subscription_events`   | Poll for new watch events since a cursor (`since`); returns snapshots + deltas        |

## Example Questions

```
"What's the current Brent oil price?"
"Compare Brent and WTI crude"
"Show me oil prices for the past month"
"What's diesel cost in California vs Texas?"
"Give me a market overview of refined products"
"What's the Brent futures curve look like?"
"How many rigs are active in the US?"
"What are OPEC production levels?"
"What are bunker fuel prices in Singapore?"
"Show me Cushing storage levels"
"What were the latest EIA crude oil inventories?"
"How many well permits were issued in Texas?"
"What's the current 3-2-1 crack spread?"
"What's the UPS ground fuel surcharge?"
"Show me the gasoil futures curve"
"Show me the UK NBP gas curve for 2026-12-23"
"How has the Irish power 2027-Q1 contract settled since 1 December?"
```

UK NBP gas (`nbp-gas`) is quoted in pence per therm; its quarters, seasons and years are averages derived from the monthly contracts. Irish SEM baseload power (`irish-power`) is quoted in EUR per MWh and is thinly traded, so a settlement may be an exchange estimate. Both are end-of-day values, one per trading date.

## Resources

Subscribable price data (JSON):

| Resource      | URI                           | Description                                 |
| ------------- | ----------------------------- | ------------------------------------------- |
| Product Facts | `oilpriceapi://product-facts` | Reviewed, versioned public product contract |
| Brent Crude   | `price://brent`               | Global benchmark crude oil price            |
| WTI Crude     | `price://wti`                 | US benchmark crude oil price                |
| Natural Gas   | `price://natural-gas`         | US Henry Hub natural gas price              |
| Diesel        | `price://diesel`              | US national average diesel price            |
| Market View   | `price://all`                 | Account-visible current prices from the API |

### Product Facts and Model Knowledge

`opa_get_product_facts` and `oilpriceapi://product-facts` improve accuracy for a connected MCP session. They do not retrain a model or update its general knowledge. The server prefers the canonical keyless contract, uses a bounded cache, and labels any checksum-verified package fallback with source and warning metadata.

## Prompts

Pre-built analyst templates:

| Prompt                 | Description                                               |
| ---------------------- | --------------------------------------------------------- |
| `daily-briefing`       | Energy market daily briefing with key prices and movers   |
| `brent-wti-spread`     | Analyze the Brent-WTI crude oil spread                    |
| `gas-market-analysis`  | Compare US vs European natural gas markets                |
| `commodity-report`     | Detailed report on a specific commodity (parameterized)   |
| `diesel-cost-analysis` | Compare diesel prices across US states for fleet planning |
| `supply-analysis`      | Analyze supply using OPEC production, rig counts, storage |

## Natural Language Support

| You say                     | We understand   |
| --------------------------- | --------------- |
| "brent oil", "brent crude"  | BRENT_CRUDE_USD |
| "wti", "us oil"             | WTI_USD         |
| "natural gas", "henry hub"  | NATURAL_GAS_USD |
| "european gas", "ttf"       | DUTCH_TTF_EUR   |
| "diesel"                    | DIESEL_USD      |
| "gold"                      | GOLD_USD        |
| "jet fuel", "aviation fuel" | JET_FUEL_USD    |
| "carbon", "carbon credits"  | EU_CARBON_EUR   |

## Development

```bash
npm install
npm run build
npm test
OILPRICEAPI_KEY=your-key node build/index.js
```

## Breaking Changes in v3.0.0

- The default tool scope is now read-only. Create/delete alert and subscription
  tools require explicit `--scope write` or `OILPRICEAPI_MCP_SCOPE=write`.
- Invalid scope/profile/category configuration now fails before MCP stdio starts.
- Use `--list-tools --json` or `--capabilities --json` instead of relying on a
  hard-coded inventory.

## Breaking Changes in v2.0.0

- All tool names now use `opa_` prefix (e.g., `get_commodity_price` -> `opa_get_price`)
- Unrecognized commodity names now return an error with suggestions instead of silently defaulting to Brent
- `list_commodities` now fetches live from the API (falls back to static list if unavailable)

## The whole OilPriceAPI toolbox

Same data, every stack:

| Tool                                                                            | Install                                        |
| ------------------------------------------------------------------------------- | ---------------------------------------------- |
| [Python SDK](https://github.com/OilpriceAPI/python-sdk)                         | `pip install oilpriceapi`                      |
| [Node/TypeScript SDK](https://github.com/OilpriceAPI/oilpriceapi-node)          | `npm install oilpriceapi`                      |
| [PHP SDK](https://github.com/OilpriceAPI/oilpriceapi-php)                       | `composer require oilpriceapi/oilpriceapi`     |
| [Go SDK](https://github.com/OilpriceAPI/oilpriceapi-go)                         | `go get github.com/OilpriceAPI/oilpriceapi-go` |
| [WordPress plugin](https://github.com/OilpriceAPI/oilpriceapi-wordpress-plugin) | no-code price widgets                          |

## Explore the API

- 🧭 **Interactive explorer**: [api.oilpriceapi.com/swagger](https://api.oilpriceapi.com/swagger) — try every endpoint in the browser (demo mode, no key needed)
- 📜 **OpenAPI spec**: [swagger.json](https://api.oilpriceapi.com/swagger.json)

## Privacy Policy

This MCP server runs locally on your machine and only communicates with the OilPriceAPI service:

- **What is sent**: tool requests are translated into HTTPS calls to `api.oilpriceapi.com` (commodity codes, query parameters such as time period or state, carrier slugs and service-level inputs for fuel surcharges, and — for alert/subscription tools — the alert parameters you specify), authenticated with your API key. **No conversation content is transmitted** — only the structured tool inputs above.
- **API key storage**: your key is stored locally in your MCP client's configuration (or the `OILPRICEAPI_KEY` environment variable). It is sent only to `api.oilpriceapi.com` as an Authorization header.
- **Logging and demand telemetry**: each tool emits a local structured hit/miss event to stderr and attributes its API request with the tool name plus a deliberately lossy argument shape. Commodity codes, intervals, state codes, and bounded numeric controls may be retained; free text, prompts, names, IDs, API well numbers, coordinates, and thresholds are reduced to `provided`. API request logging follows the [OilPriceAPI Privacy Policy](https://www.oilpriceapi.com/privacy).
- **Third parties**: no data is shared with third parties beyond what that policy describes.
- **Demo mode**: without an API key, price tools call the keyless demo endpoint on the same host; no key or account data is involved.

Questions: [support@oilpriceapi.com](mailto:support@oilpriceapi.com)

## Pricing Boundary (HTTP 402)

Where the free/paid line sits for this server (#10):

- **Always open**: the MCP server itself (MIT), setup, docs, discovery (tool listing), and keyless demo mode for low-volume evaluation.
- **API key**: use the [public product facts](https://api.oilpriceapi.com/product-facts.json) and your account response for the current trial, allowance, reset window, and dataset entitlement. Keyless demo mode remains available for a limited dataset.
- **Behind the paywall**: high-volume usage and premium datasets (futures, energy intelligence, well permits/production, alerts at scale). When a request crosses that boundary the API returns a standard **HTTP 402/403/429 with the exact limit or feature gate in the body**, and this server surfaces that message plus an upgrade link — agents get a machine-readable stop, never a silent failure.
- **x402 protocol**: per-request crypto micropayments via the [x402 protocol](https://www.x402.org/) are **not currently supported** — payment is by account plan (Stripe), authenticated with your API key.

## License

MIT

## Links

- [OilPriceAPI](https://www.oilpriceapi.com)
- [API Documentation](https://docs.oilpriceapi.com)
- [Pricing](https://www.oilpriceapi.com/pricing?utm_source=npm&utm_medium=mcp&utm_campaign=pricing)
- [MCP Protocol](https://modelcontextprotocol.io)

## Also Available As

- **[Python SDK](https://pypi.org/project/oilpriceapi/)** - Python client with Pandas integration
- **[Node.js SDK](https://www.npmjs.com/package/oilpriceapi)** - TypeScript/JavaScript SDK
- **[Go SDK](https://github.com/OilpriceAPI/oilpriceapi-go)** - Idiomatic Go client
- **[OpenBB Integration](https://pypi.org/project/openbb-oilpriceapi/)** - OpenBB Platform provider
