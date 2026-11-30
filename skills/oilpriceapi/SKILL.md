---
name: oilpriceapi
description: Fetch source-timestamped crude oil, natural gas (Henry Hub, Waha, TTF, JKM), refined products, marine bunker fuels, futures curves, and drilling data via OilPriceAPI MCP or REST/SDKs.
---

# OilPriceAPI Agent Skill

Use this skill whenever the user asks for current or historical energy market data, commodity spreads, regional natural gas hubs (such as Waha, Henry Hub, Dutch TTF, JKM LNG), marine bunker fuels (VLSFO, MGO, HFO by port), futures forward curves, refining/crack spreads, carrier fuel surcharges, or drilling activity.

Do not answer current energy prices from model memory when OilPriceAPI tools or endpoints are reachable.

## 1. Fastest Connection: Hosted Remote MCP (Zero Install)

Connect any Streamable HTTP MCP client directly to:

```text
https://mcp.oilpriceapi.com/mcp
```

- **Keyless (no signup required):**
  - `energy_get_price` — latest benchmark price (Brent, WTI, Henry Hub, Diesel, Gasoline, Heating Oil)
  - `energy_market_overview` — grouped snapshot of up to 6 supported benchmarks
  - `energy_compare` — compare 2–5 benchmarks with separate timestamps, units, and currencies
  - `energy_search_catalog` — search the full commodity catalog (for example `waha`, `ttf`, `jkm`, `vlsfo`) to discover exact codes
- **Connected account (OAuth 2.1 + PKCE):**
  - `energy_get_latest` — latest price for any exact catalog code returned by `energy_search_catalog`
  - `energy_history` — daily history up to 30 days
  - `energy_futures_curve` — forward curve up to 12 contracts (`brent`, `wti`, `natural-gas`, `gasoil`, `ttf-gas`, `lng-jkm`)
  - `energy_marine_fuels` — bunker quotes by port (`NLRTM`, `SGSIN`, `USHOU`) and grade (`VLSFO`, `MGO_05S`, `HFO_380`)
  - `energy_drilling` — drilling intelligence by geography (`US`, `Canada`, `international`, `Permian`)

Discovery manifest: `https://www.oilpriceapi.com/.well-known/mcp.json`

## 2. Full Local Stdio MCP (`oilpriceapi-mcp`)

For the full 50+ `opa_*` tool catalog (analytics, spreads, well permits, storage, fuel surcharges, market briefs, and persistent price watches), run:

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
- **Agent primitives:** `GET /v1/market-brief` (multi-commodity brief) and `POST /v1/subscriptions` + `GET /v1/subscriptions/events` (unmetered cursor poll for threshold crossings)
- **Official SDKs:** `pip install oilpriceapi`, `npm install oilpriceapi`, `go get github.com/OilpriceAPI/oilpriceapi-go`, `composer require oilpriceapi/oilpriceapi`

## 4. Data Integrity, Freshness & Error Handling

1. **Preserve units, currency, and source timestamps.** Use `as_of` for source observation time and `collected_at` for ingestion time; never fabricate a timestamp or substitute `created_at` when `as_of` is missing.
2. **Surface stale or synthetic flags.** Always disclose `stale: true`, `data_status: "stale"`, or `synthetic: true` when present. Unavailable means unavailable, never `0`.
3. **Never loop on durable errors:**
   - `401` / `402` / `403`: Stop retrying. Show the user the exact dataset/plan boundary and hand them the returned `signup_url`, `pricing_url`, `upgrade.url`, or `handoff_url`. Never ask the user to paste an API key into chat.
   - `429`: Inspect `X-RateLimit-State` and `Retry-After`. Stop immediately on exhausted daily/monthly quotas; only back off and retry bounded times on transient burst limits.
4. **Accurate positioning:** OilPriceAPI sells normalized API access, reliability, coverage, format, and delivery — never claim or imply ownership, display rights, or redistribution rights over underlying source data.
