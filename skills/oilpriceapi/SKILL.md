---
name: oilpriceapi
description: Fetch source-timestamped crude oil, natural gas (Henry Hub, Waha, TTF, JKM), refined products, marine bunker fuels, futures curves, carrier fuel surcharges, market analytics, and supply intelligence via OilPriceAPI MCP or REST/SDKs.
---

# OilPriceAPI Agent Skill

Use this skill whenever the user asks for current or historical energy market data, commodity spreads, regional natural gas hubs (such as Waha, Henry Hub, Dutch TTF, JKM LNG), marine bunker fuels (VLSFO, MGO, HFO by UN/LOCODE port), futures forward curves, refining/crack spreads, carrier fuel surcharges, EIA inventories, OPEC production, or drilling activity.

Do not answer current energy prices from model memory when OilPriceAPI tools or endpoints are reachable.

## 1. Fastest Connection: Hosted Remote MCP (Zero Install)

Connect any Streamable HTTP MCP client (ChatGPT, Claude, Grok, Perplexity, Cursor, VS Code, Claude Code, OpenAI Responses API, Gemini ADK, LangChain, PydanticAI) directly to:

```text
https://mcp.oilpriceapi.com/mcp
```

- **Authentication (multi-mode):**
  - **Keyless demo:** Omit credentials for supported latest benchmarks, catalog search, and reviewed product facts.
  - **Interactive OAuth 2.1 + PKCE (CIMD + DCR):** Supported automatically by ChatGPT, Claude, Grok, Perplexity, Smithery, and IDE connectors (`energy:read` default; step-up `energy:write` for creating/deleting alerts and watches).
  - **Direct API key headers (server-to-server agents):** Pass `Authorization: Token ${OILPRICEAPI_KEY}`, `Authorization: Bearer ${OILPRICEAPI_KEY}`, or `X-API-Key: ${OILPRICEAPI_KEY}`.
- **Keyless tools (no signup required):**
  - `energy_get_price` — latest benchmark price (Brent, WTI, Henry Hub, Diesel, Gasoline, Heating Oil)
  - `energy_market_overview` — grouped snapshot of supported demo benchmarks
  - `energy_compare` — compare 2–5 benchmarks with separate timestamps, units, and currencies
  - `energy_search_catalog` — search the commodity catalog (for example `waha`, `ttf`, `jkm`, `vlsfo`) to discover exact codes
  - `energy_product_facts` — versioned reviewed offer, freshness, authentication, and data-rights contract
- **Connected account tools (OAuth 2.1 or API key):**
  - `energy_get_latest` — latest price for any exact catalog code returned by `energy_search_catalog`
  - `energy_history` — daily history up to 30 days for any catalog code, with server-computed summary metrics
  - `energy_futures_curve` — forward curve up to 12 contracts (`brent`, `wti`, `natural-gas`, `gasoil`, `ttf-gas`, `lng-jkm`, `eua-carbon`, `uk-carbon`) with contango/backwardation summary; `nbp-gas` (UK NBP gas, pence per therm) and `irish-power` (Irish SEM baseload, EUR per MWh, thinly traded so a settlement may be an exchange estimate) return daily settlements, with `period` set to `month`, `quarter`, `season` (NBP) or `year`. NBP quarters, seasons and years are derived averages
  - `energy_marine_fuels` — bunker quotes by UN/LOCODE port (for example `NLRTM`, `SGSIN`, `USHOU`, `AEFJR`) and grade (`VLSFO`, `MGO_05S`, `HFO_380`)
  - `energy_drilling` — drilling intelligence by geography (`US`, `Canada`, `international`)
  - `energy_market_brief` — single-request multi-commodity structured + narrative briefing
  - `energy_fuel_surcharge` — LTL/parcel carrier fuel surcharge schedules and shipment surcharge calculator
  - `energy_analytics` — statistics, trend indicators, correlation, and spread analysis
  - `energy_supply_intelligence` — EIA oil inventories, Cushing/SPR storage, OPEC production, and US state retail diesel
  - `energy_manage_alerts` / `energy_manage_watches` — list alerts/watches/events (`energy:read`) or create/delete (`energy:write`)
- **MCP Resources & Prompts:** `oilpriceapi://product-facts`, `oilpriceapi://demo/benchmarks`, `oilpriceapi://benchmarks/{code}`, plus `morning-energy-brief`, `brent-wti-spread-analysis`, `freight-fuel-surcharge-audit`, and `bunker-voyage-comparison`.

Pre-connection discovery:
- Server Card: `https://mcp.oilpriceapi.com/.well-known/mcp/server-card.json`
- MCP Manifest: `https://www.oilpriceapi.com/.well-known/mcp.json`
- A2A Agent Card: `https://www.oilpriceapi.com/.well-known/agent-card.json`

## 2. Full Local Stdio MCP (`oilpriceapi-mcp`)

For the broader local `opa_*` stdio package (including well permits, well production, and custom profiles), run:

```bash
npx -y oilpriceapi-mcp
```

- Read-only by default (`--scope read`); pass `--scope write` only when the user explicitly authorizes creating/deleting alerts or price watches.
- Generate client configs directly: `npx -y oilpriceapi-mcp --config <claude-desktop|claude-code|cursor|vscode|cline|windsurf> [--demo]`
- Verify local setup: `npx -y oilpriceapi-mcp doctor --demo`

## 3. Direct REST API & SDKs

- **Base URL:** `https://api.oilpriceapi.com`
- **Machine-readable OpenAPI:** `https://api.oilpriceapi.com/.well-known/openapi.json`
- **Keyless demo:** `GET https://api.oilpriceapi.com/v1/demo/prices`
- **Authenticated header:** `Authorization: Token ${OILPRICEAPI_KEY}`
- **Single benchmark:** `GET /v1/prices/latest?by_code=BRENT_CRUDE_USD` (returns flat `data.price` float)
- **Batch (1 request):** `POST /v1/prices/batch` with `{"codes":["BRENT_CRUDE_USD","WTI_USD","NATURAL_GAS_USD"]}`
- **Agent primitives:** `GET /v1/market-brief` (multi-commodity brief) and `POST /v1/subscriptions` + `GET /v1/subscriptions/events` (cursor poll for threshold crossings)
- **Official SDKs:** `pip install oilpriceapi`, `npm install oilpriceapi`, `go get github.com/OilpriceAPI/oilpriceapi-go`, `composer require oilpriceapi/oilpriceapi`

## 4. Data Integrity, Freshness & Error Handling

1. **Preserve units, currency, and source timestamps.** Use `as_of` for source observation time and `collected_at` for ingestion time; never fabricate a timestamp or substitute `created_at` when `as_of` is missing.
2. **Surface stale or synthetic flags.** Always disclose `stale: true`, `data_status: "stale"`, or `synthetic: true` when present. Unavailable means unavailable, never `0`.
3. **Never loop on durable errors:**
   - `401` / `402` / `403`: Stop retrying. Show the user the exact dataset/plan boundary and hand them the returned `signup_url`, `pricing_url`, `upgrade_url`, or `handoff_url`. Never ask the user to paste an API key into chat.
   - `429`: Inspect `X-RateLimit-State` and `Retry-After`. Stop immediately on exhausted quotas; only back off and retry bounded times on transient burst limits.
4. **Accurate positioning:** OilPriceAPI sells normalized API access, reliability, coverage, format, and delivery — never claim or imply ownership, display rights, or redistribution rights over underlying source data.
