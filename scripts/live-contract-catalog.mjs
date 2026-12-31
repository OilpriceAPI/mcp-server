// Representative production contracts for every MCP tool. The generated
// matrix is joined to build/capabilities.json, which is produced from the same
// registered server instance used by tools/list. Keep this file declarative so
// CI can prove that every published tool has an explicit live disposition.
//
// `args` (#118): the arguments the live run passes to the tool's REAL handler
// so its formatter is exercised against the live response. They are inputs,
// not a field list — the fields checked are whatever the formatter reads. The
// handler must request `path` with these args or the run fails, so `path` and
// `args` cannot drift apart silently.

const read = (path, shape, entitlement = "conditional", extra = {}) => ({
  mode: "network-read",
  method: "GET",
  path,
  shape,
  entitlement,
  ...extra,
});

export const LIVE_CONTRACT_CATALOG = {
  opa_get_product_facts: {
    mode: "non-network",
    classification: "packaged-reviewed-contract",
    reason:
      "The tool reads the packaged, checksum-verified product-facts artifact; its public origin is covered by the separate live product-facts smoke.",
  },
  opa_verify_price_signature: {
    mode: "non-network",
    classification: "offline-ed25519-verifier",
    reason:
      "Verifies Ed25519 price receipts offline via node:crypto and cached /.well-known/jwks.json with optional POST /v1/verify fallback; covered by unit tests.",
  },
  opa_get_price: read(
    "/v1/prices/latest?by_code=BRENT_CRUDE_USD",
    "success-envelope",
    "ungated",
    { args: { commodity: "BRENT_CRUDE_USD" } },
  ),
  opa_market_overview: read("/v1/prices/all", "success-envelope", "ungated", {
    args: { category: "all" },
  }),
  opa_compare_prices: read(
    "/v1/prices/latest?by_code=WTI_USD",
    "success-envelope",
    "ungated",
    { args: { commodities: ["WTI_USD", "BRENT_CRUDE_USD"] } },
  ),
  opa_list_commodities: read("/v1/commodities", "success-envelope", "ungated", {
    args: {},
  }),
  opa_get_history: read(
    "/v1/prices/past_week?by_code=BRENT_CRUDE_USD",
    "success-envelope",
    "conditional",
    { args: { commodity: "BRENT_CRUDE_USD", period: "week" } },
  ),
  // #123: a fixed, closed window so the contract is deterministic. The path
  // is byte-for-byte the request the handler builds from these args.
  opa_get_history_range: read(
    "/v1/prices/historical?by_code=BRENT_CRUDE_USD,HEATING_OIL_USD&start_date=2026-09-01&end_date=2026-09-10&interval=daily&page=1&per_page=250",
    "success-envelope",
    "conditional",
    {
      args: {
        commodities: ["BRENT_CRUDE_USD", "HEATING_OIL_USD"],
        start_date: "2026-09-01",
        end_date: "2026-09-10",
        interval: "daily",
        page: 1,
        per_page: 250,
      },
    },
  ),
  opa_get_futures: read("/v1/futures/brent", "futures-latest"),
  opa_get_futures_curve: read("/v1/futures/brent/curve", "futures-curve"),
  opa_get_forward_strip: read(
    "/v1/futures/wti/curve",
    "futures-curve",
    "conditional",
    {
      args: {
        commodities: ["wti"],
        horizon_months: 12,
        format: "markdown",
      },
    },
  ),
  opa_get_upstream_deck: read("/v1/futures/wti/curve", "futures-curve"),
  // #124: a closed past window on one contract month, so the contract is
  // deterministic. The path is byte-for-byte the request the handler builds.
  opa_get_futures_history: read(
    "/v1/futures/brent/historical?from=2026-09-01&to=2026-09-05&contract_month=2026-12&interval=daily",
    "futures-history",
    "conditional",
    {
      args: {
        contract: "brent",
        from: "2026-09-01",
        to: "2026-09-05",
        contract_month: "2026-12",
        interval: "daily",
      },
    },
  ),
  // #195: a closed past window, so the contract is deterministic. The path is
  // byte-for-byte the request the handler builds from these args.
  opa_get_continuous_futures_history: read(
    "/v1/futures/continuous/brent/historical?from=2026-10-20&to=2026-10-24&interval=1d",
    "continuous-futures-history",
    "conditional",
    {
      args: {
        contract: "brent",
        from: "2026-10-20",
        to: "2026-10-24",
        interval: "daily",
      },
    },
  ),
  opa_get_natural_gas_hubs: read(
    "/v1/natural-gas/hubs",
    "success-envelope",
    "conditional",
    { args: {} },
  ),
  opa_get_natural_gas_storage: read(
    "/v1/natural-gas/storage?historical=true&weeks=2",
    "natural-gas-storage",
    "conditional",
    { args: { historical: true, weeks: 2 } },
  ),
  opa_get_marine_fuels: read(
    "/v1/prices/marine-fuels/latest?limit=100",
    "success-envelope",
    "conditional",
    { args: {} },
  ),
  opa_get_marine_ports: read(
    "/v1/marine-ports/SGSIN",
    "success-envelope",
    "conditional",
    { args: { port: "SGSIN" } },
  ),
  opa_get_marine_fuel_history: read(
    "/v1/prices/marine-fuels/historical?port_code=SGSIN&fuel_type=VLSFO_SGSIN_USD&days=7",
    "success-envelope",
    "conditional",
    { args: { port_code: "SGSIN", fuel_type: "VLSFO", days: 7 } },
  ),
  opa_get_rig_counts: read(
    "/v1/rig-counts/latest",
    "success-envelope",
    "conditional",
    { args: {} },
  ),
  opa_get_drilling: read(
    "/v1/drilling/latest",
    "success-envelope",
    "conditional",
    { args: {} },
  ),
  opa_get_diesel_by_state: read(
    "/v1/prices/latest?by_code=DIESEL_RETAIL_STATE_TX_USD",
    "success-envelope",
    "conditional",
    { args: { state: "TX" } },
  ),
  opa_get_fuel_surcharge: read(
    "/v1/fuel-surcharge",
    "success-envelope",
    "conditional",
    { args: { mode: "auto", history: false, per_page: 12 } },
  ),
  // #195: the path is byte-for-byte the request the handler builds.
  opa_calculate_fuel_surcharge: read(
    "/v1/fuel-surcharge/calculate?base_price=1.25&method=percent&increment=0.05&percent_per_increment=1&rounding=floor&region=national&weeks=4",
    "success-envelope",
    "ungated",
    {
      args: {
        base_price: 1.25,
        method: "percent",
        increment: 0.05,
        percent_per_increment: 1,
        rounding: "floor",
        region: "national",
        weeks: 4,
      },
    },
  ),
  opa_get_storage: read(
    "/v1/storage/cushing",
    "success-envelope",
    "conditional",
    { args: { facility: "cushing" } },
  ),
  opa_get_opec_production: read(
    "/v1/ei/opec_productions/latest",
    "data-envelope",
  ),
  opa_get_forecasts: read("/v1/ei/forecasts/latest", "data-envelope"),
  opa_get_oil_inventories: read(
    "/v1/ei/oil_inventories/latest",
    "data-envelope",
  ),
  opa_get_macro_releases: read(
    "/v1/macro/releases?days=30",
    "success-envelope",
    "ungated",
    { args: { days: 30 } },
  ),
  opa_get_well_permits: read(
    "/v1/ei/well-permits/latest",
    "success-envelope",
    "conditional",
    { args: { view: "latest" } },
  ),
  // The path is the request the tool actually makes. It was
  // `search?state=TX&limit=1`, a URL the tool never sends (it sends `states=`
  // with page/per_page), so the contract covered a different request (#118).
  opa_search_well_permits: read(
    "/v1/ei/well-permits/search?states=TX&page=1&per_page=1",
    "success-envelope",
    "conditional",
    { args: { state: "TX", page: 1, per_page: 1 } },
  ),
  // #195: the paths are byte-for-byte the requests the handlers build.
  opa_list_well_permits: read(
    "/v1/ei/well-permits?states=TX&start_date=2026-10-01&end_date=2026-10-31&page=1&per_page=5",
    "success-envelope",
    "conditional",
    {
      args: {
        states: ["TX"],
        start_date: "2026-10-01",
        end_date: "2026-10-31",
        page: 1,
        per_page: 5,
      },
    },
  ),
  opa_preview_well_permits: read(
    "/v1/ei/well-permits/preview?state=TX&days=30",
    "success-envelope",
    "ungated",
    { args: { state: "TX", days: 30 } },
  ),
  opa_lookup_well: read(
    "/v1/well-lifecycle/wells/:promoted-sample",
    "well-lifecycle-lookup",
  ),
  opa_get_well_activity: read(
    "/v1/ei/well-permits/summary?days=30",
    "success-envelope",
    "conditional",
    { args: { days: 30 } },
  ),
  opa_get_well_production: read(
    "/v1/well-production",
    "success-envelope",
    "conditional",
    { args: { view: "summary" } },
  ),
  opa_get_spread: read("/v1/spreads/crack", "success-envelope", "conditional", {
    args: { type: "crack" },
  }),
  // #195: the paths are byte-for-byte the requests the handlers build.
  opa_get_price_statistics: read(
    "/v1/analytics/statistics?code=WTI_USD&period=30",
    "analytics",
    "conditional",
    { args: { commodity: "WTI_USD", period: 30 } },
  ),
  opa_get_price_trend: read(
    "/v1/analytics/trend?code=WTI_USD&period=30&type=analysis",
    "analytics",
    "conditional",
    { args: { commodity: "WTI_USD", period: 30, type: "analysis" } },
  ),
  opa_get_price_correlation: read(
    "/v1/analytics/correlation?code1=WTI_USD&code2=BRENT_CRUDE_USD&period=30&type=analysis",
    "analytics",
    "conditional",
    {
      args: {
        commodity1: "WTI_USD",
        commodity2: "BRENT_CRUDE_USD",
        period: 30,
        type: "analysis",
      },
    },
  ),
  opa_get_spread_statistics: read(
    "/v1/analytics/spread?spread=wti_brent&period=30&type=current",
    "analytics",
    "conditional",
    { args: { spread: "wti_brent", period: 30, type: "current" } },
  ),
  opa_get_account_status: read("/v1/dashboard", "success-envelope", "ungated", {
    args: {},
  }),
  opa_get_plans: read("/v1/pricing", "success-envelope", "ungated", {
    args: {},
  }),
  opa_get_data_quality: read(
    "/v1/data-quality/summary",
    "success-envelope",
    "conditional",
    { args: {} },
  ),
  opa_get_service_status: read("/v1/status", "success-envelope", "ungated", {
    args: { include_commodities: false },
  }),
  opa_get_gas_storage_regime: read(
    "/v1/signals/gas-storage-regime",
    "success-envelope",
    "ungated",
    { args: { region: "all" } },
  ),
  opa_get_oil_on_the_water: read(
    "/v1/signals/oil-on-the-water",
    "success-envelope",
    "ungated",
    { args: {} },
  ),
  opa_get_market_brief: read(
    "/v1/market-brief?codes=BRENT_CRUDE_USD",
    "success-envelope",
    "ungated",
    { args: { codes: ["BRENT_CRUDE_USD"] } },
  ),
  opa_list_price_alerts: {
    ...read("/v1/alerts", "array", "ungated"),
    lifecycle: "price-alert",
  },
  opa_get_alert_triggers: {
    ...read("/v1/alerts", "array", "ungated"),
    lifecycle: "price-alert",
  },
  // #195: a dry run on the synthetic alert the price-alert lifecycle creates.
  // POST, but it changes nothing, so it is a read-scope tool.
  opa_test_price_alert: {
    ...read("/v1/alerts/:id/test", "alert-test", "ungated"),
    method: "POST",
    lifecycle: "price-alert",
  },
  opa_create_price_alert: {
    mode: "network-write",
    method: "POST",
    path: "/v1/alerts",
    lifecycle: "price-alert",
    cleanup: "DELETE /v1/alerts/:id",
  },
  opa_delete_price_alert: {
    mode: "network-write",
    method: "DELETE",
    path: "/v1/alerts/:id",
    lifecycle: "price-alert",
    cleanup: "self",
  },
  opa_list_subscriptions: {
    ...read("/v1/subscriptions", "subscriptions", "ungated"),
    lifecycle: "subscription",
  },
  opa_get_subscription_events: {
    ...read("/v1/subscriptions/events?since=0", "events", "ungated"),
    lifecycle: "subscription",
  },
  opa_create_price_subscription: {
    mode: "network-write",
    method: "POST",
    path: "/v1/subscriptions",
    lifecycle: "subscription",
    cleanup: "DELETE /v1/subscriptions/:id",
  },
  opa_delete_subscription: {
    mode: "network-write",
    method: "DELETE",
    path: "/v1/subscriptions/:id",
    lifecycle: "subscription",
    cleanup: "self",
  },
};
