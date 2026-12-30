import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  ALERT_OPERATORS,
  ApiGateError,
  COMMODITY_INFO,
  FUEL_SURCHARGE_CALC_METHODS,
  FUEL_SURCHARGE_CALC_REGIONS,
  FUEL_SURCHARGE_CALC_ROUNDING,
  FUEL_SURCHARGE_MODES,
  FUTURES_INSTRUMENT_QUOTE,
  isSettlementCurveFamily,
  SETTLEMENT_CURVE_NOTES,
  clientAttributionHeaders,
  fuelSurchargeEndpoint,
  productFactsProvider,
  requestApi,
  resolveIntervalSeconds,
  resolveStateCode,
} from "./index.js";
import { withRequestCredential } from "./requestCredential.js";
import { withDemoClient } from "./demoClient.js";
import { createHash } from "node:crypto";

export const PLUGIN_VERSION = "0.2.0";
export const WEBSITE_URL = "https://www.oilpriceapi.com/";
export const ENERGY_CODES = [
  "BRENT_CRUDE_USD",
  "WTI_USD",
  "NATURAL_GAS_USD",
  "DIESEL_USD",
  "GASOLINE_USD",
  "HEATING_OIL_USD",
] as const;
const benchmark = z.enum(ENERGY_CODES);
const catalogCode = z.string().regex(/^[A-Z0-9_]{2,64}$/);
const portCode = z.string().regex(/^[A-Z]{5}$/);

const schemas = {
  energy_get_price: z.object({ benchmark }).strict(),
  energy_market_overview: z
    .object({
      category: z
        .enum(["all", "crude", "natural_gas", "refined"])
        .default("all"),
    })
    .strict(),
  energy_compare: z
    .object({
      benchmarks: z
        .array(benchmark)
        .min(2)
        .max(5)
        .refine(
          (v) => new Set(v).size === v.length,
          "Benchmarks must be distinct",
        ),
    })
    .strict(),
  energy_search_catalog: z
    .object({
      query: z
        .string()
        .trim()
        .min(2)
        .max(60)
        .regex(/^[\p{L}\p{N} ._\-/&()]+$/u),
      limit: z.number().int().min(1).max(10).default(10),
    })
    .strict(),
  energy_product_facts: z.object({}).strict(),
  energy_get_latest: z.object({ code: catalogCode }).strict(),
  energy_history: z
    .object({
      benchmark: catalogCode,
      days: z.number().int().min(1).max(30).default(30),
      limit: z.number().int().min(1).max(100).default(31),
    })
    .strict(),
  energy_futures_curve: z
    .object({
      instrument: z.enum([
        "brent",
        "wti",
        "natural-gas",
        "gasoil",
        "ttf-gas",
        "lng-jkm",
        "eua-carbon",
        "uk-carbon",
        "nbp-gas",
        "irish-power",
      ]),
      period: z
        .enum(["month", "quarter", "season", "year"])
        .describe("nbp-gas and irish-power only: return one contract period.")
        .optional(),
      limit: z.number().int().min(1).max(12).default(12),
    })
    .strict(),
  energy_marine_fuels: z
    .object({
      ports: z
        .array(portCode)
        .min(1)
        .max(4)
        .refine((v) => new Set(v).size === v.length, "Ports must be distinct"),
      grade: z.enum(["VLSFO", "MGO_05S", "HFO_380"]),
    })
    .strict(),
  energy_drilling: z
    .object({
      geography: z
        .enum(["US", "Canada", "international", "Permian"])
        .default("US"),
    })
    .strict(),
  energy_market_brief: z
    .object({
      codes: z
        .array(catalogCode)
        .min(1)
        .max(15)
        .refine((v) => new Set(v).size === v.length, "Codes must be distinct")
        .optional(),
    })
    .strict(),
  energy_fuel_surcharge: z
    .object({
      operation: z.enum(["rates", "calculate"]).default("rates"),
      carrier: z.string().trim().min(2).max(60).optional(),
      mode: z.enum(FUEL_SURCHARGE_MODES).default("auto"),
      service_level: z.string().trim().min(2).max(60).optional(),
      history: z.boolean().optional(),
      per_page: z.number().int().min(1).max(25).default(12),
      method: z.enum(FUEL_SURCHARGE_CALC_METHODS).optional(),
      freight_charge: z.number().positive().max(10_000_000).optional(),
      miles: z.number().positive().max(100_000).optional(),
      base_price: z.number().positive().max(50).optional(),
      increment: z.number().positive().max(10).optional(),
      step_rate: z.number().positive().max(100).optional(),
      mpg: z.number().positive().max(100).optional(),
      region: z.enum(FUEL_SURCHARGE_CALC_REGIONS).optional(),
      rounding: z.enum(FUEL_SURCHARGE_CALC_ROUNDING).optional(),
    })
    .strict(),
  energy_analytics: z
    .object({
      operation: z.enum(["statistics", "trend", "correlation", "spread"]),
      code: catalogCode,
      code2: catalogCode.optional(),
      days: z.number().int().min(7).max(365).default(30),
      type: z
        .enum(["analysis", "sma", "ema", "rsi", "levels", "rolling", "current", "historical"])
        .optional(),
    })
    .strict(),
  energy_supply_intelligence: z
    .object({
      dataset: z.enum([
        "oil_inventories",
        "cushing_storage",
        "spr_storage",
        "opec_production",
        "diesel_by_state",
      ]),
      state: z.string().trim().min(2).max(40).optional(),
    })
    .strict(),
  energy_manage_alerts: z
    .object({
      action: z.enum(["list", "triggers", "create", "delete"]),
      name: z.string().trim().min(1).max(80).optional(),
      commodity_code: catalogCode.optional(),
      condition_operator: z.enum(ALERT_OPERATORS).optional(),
      condition_value: z.number().finite().optional(),
      cooldown_minutes: z.number().int().min(1).max(10_080).optional(),
      alert_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    })
    .strict(),
  energy_manage_watches: z
    .object({
      action: z.enum(["list", "poll_events", "create", "delete"]),
      name: z.string().trim().min(1).max(80).optional(),
      codes: z.array(catalogCode).min(1).max(15).optional(),
      interval: z.string().trim().min(1).max(20).optional(),
      subscription_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
      since: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(100).default(25),
    })
    .strict(),
};

export type EnergyTool = keyof typeof schemas;

// Tools that need a linked account or API key. Anonymous calls to these get an
// HTTP 401 challenge at the transport (see remote.ts) so clients can start sign-in.
export const ACCOUNT_TOOLS: ReadonlySet<string> = new Set<EnergyTool>([
  "energy_get_latest",
  "energy_history",
  "energy_futures_curve",
  "energy_marine_fuels",
  "energy_drilling",
  "energy_market_brief",
  "energy_fuel_surcharge",
  "energy_analytics",
  "energy_supply_intelligence",
  "energy_manage_alerts",
  "energy_manage_watches",
]);

export const WRITE_CAPABLE_TOOLS: ReadonlySet<string> = new Set<EnergyTool>([
  "energy_manage_alerts",
  "energy_manage_watches",
]);

const WRITE_ACTIONS = new Set(["create", "delete"]);

/** Returns true when a tool call mutates account state and requires energy:write. */
export function requiresWriteScope(toolName: string, args: unknown): boolean {
  if (!WRITE_CAPABLE_TOOLS.has(toolName)) return false;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const action = (args as Record<string, unknown>).action;
  return typeof action === "string" && WRITE_ACTIONS.has(action);
}

const descriptions: Record<EnergyTool, string> = {
  energy_get_price:
    "Read one supported latest energy benchmark. Preserve dataset name, currency, unit and all available source/freshness fields. Latest benchmarks may be futures; never relabel them spot or settlement. Demo is available without signup.",
  energy_market_overview:
    "Read a grouped snapshot of at most six supported energy benchmarks. Catalog enumeration and bulk extraction are outside this plugin. Missing values remain unavailable.",
  energy_compare:
    "Compare 2–5 distinct supported energy benchmarks with separate timestamps, dataset context, units and currencies. No currency conversion or timestamp alignment is implied.",
  energy_search_catalog:
    "Search the OilPriceAPI commodity catalog (crude grades, regional natural gas hubs such as Waha, refined products, power, coal, metals, freight and more) by name or code. Returns at most 10 matching codes with name, category, unit and update frequency. Available without signup to discover commodity codes; reading latest prices outside the demo benchmarks via energy_get_latest requires a connected OilPriceAPI account.",
  energy_product_facts:
    "Read OilPriceAPI's versioned reviewed product contract covering offer structure, freshness semantics, authentication, and data-rights boundaries. Available without signup.",
  energy_get_latest:
    "Read the latest price for one exact commodity code from the catalog (find codes with energy_search_catalog). Preserve dataset name, currency, unit and all source/freshness fields; latest is not necessarily spot or settlement. Requires a connected account; access follows the account's plan.",
  energy_history:
    "Read one authenticated commodity's daily historical observations over at most 30 days and 100 rows, plus a server-computed summary derived strictly from returned observations. Accepts any catalog code. No pagination or anonymous history.",
  energy_futures_curve:
    "Read an authenticated energy or carbon forward curve, at most 12 contracts, plus front-to-back curve structure summary. Preserve contract month, trading date and expiration semantics. Missing expiration or source dates remain unreported. nbp-gas (UK NBP gas, pence per therm) and irish-power (Irish SEM baseload power, EUR per MWh) return daily settlements by month, quarter and year, plus NBP seasons, with an optional period filter; NBP quarters, seasons and years are averages derived from the months, and Irish power is thinly traded, so a settlement may be an exchange estimate. Account entitlement is enforced by OilPriceAPI.",
  energy_marine_fuels:
    "Read authenticated bunker quotes for 1–4 UN/LOCODE ports (for example NLRTM, SGSIN, USHOU, AEFJR) and one exact grade: VLSFO, MGO_05S or HFO_380. Preserve port, grade and per-quote freshness. No substitution when a quote is unavailable. Account entitlement is enforced by OilPriceAPI.",
  energy_drilling:
    "Read authenticated drilling intelligence for a supported geography. Preserve report dates and geography. Permian basin counts and prior-report changes are unavailable unless explicitly supplied; do not substitute US totals. Account entitlement is enforced by OilPriceAPI.",
  energy_market_brief:
    "Read a single-request structured and narrative multi-commodity market brief (up to 15 codes) for fast agent briefings. Preserves per-series timestamps, currencies and units. Account entitlement is enforced by OilPriceAPI.",
  energy_fuel_surcharge:
    "Read LTL or parcel carrier fuel surcharge schedules (operation=rates) or calculate a shipment fuel surcharge from current DOE diesel bands (operation=calculate). Preserves effective dates, DOE diesel price and source. Account entitlement is enforced by OilPriceAPI.",
  energy_analytics:
    "Compute authenticated market analytics for one or two catalog codes: statistics, trend/technical indicators, correlation, or spread analysis over 7–365 days. Account entitlement is enforced by OilPriceAPI.",
  energy_supply_intelligence:
    "Read authenticated energy supply and retail datasets: EIA oil inventories, Cushing storage, US SPR storage, OPEC production, or US state retail diesel prices. Account entitlement is enforced by OilPriceAPI.",
  energy_manage_alerts:
    "List account price alerts or trigger history (energy:read), or create/delete persistent price threshold alerts (requires energy:write scope). Account entitlement is enforced by OilPriceAPI.",
  energy_manage_watches:
    "List persistent agent price watches or poll cursor-based watch events (energy:read), or create/delete watches (requires energy:write scope). Account entitlement is enforced by OilPriceAPI.",
};

const titles: Record<EnergyTool, string> = {
  energy_get_price: "Get Energy Price",
  energy_market_overview: "Energy Market Overview",
  energy_compare: "Compare Energy Benchmarks",
  energy_search_catalog: "Search Commodity Catalog",
  energy_product_facts: "OilPriceAPI Product Facts",
  energy_get_latest: "Get Latest Price by Code",
  energy_history: "Energy Price History",
  energy_futures_curve: "Futures Curve",
  energy_marine_fuels: "Marine Fuel Prices",
  energy_drilling: "Drilling Activity",
  energy_market_brief: "Energy Market Brief",
  energy_fuel_surcharge: "Carrier Fuel Surcharges",
  energy_analytics: "Energy Market Analytics",
  energy_supply_intelligence: "Energy Supply Intelligence",
  energy_manage_alerts: "Manage Price Alerts",
  energy_manage_watches: "Manage Price Watches",
};

export const HOSTED_TOOL_SUMMARIES = (Object.keys(schemas) as EnergyTool[]).map(
  (name) => ({
    name,
    title: titles[name],
    description: descriptions[name],
    requiresAccount: ACCOUNT_TOOLS.has(name),
    writeCapable: WRITE_CAPABLE_TOOLS.has(name),
  }),
);

// Standard JSON Schema 2020-12 / draft-7 outputSchema for structuredContent.
const baseOutputSchema = {
  type: "object",
  properties: {
    availability: { type: "string", enum: ["available", "unavailable"] },
    access: { type: "string", enum: ["demo", "authenticated"] },
    dataset: { type: "string" },
    outcome: { type: "string" },
    message: { type: "string" },
    website_url: { type: "string" },
    handoff_url: { type: "string" },
    upgrade_url: { type: "string" },
  },
  required: ["website_url", "handoff_url"],
  additionalProperties: true,
} as const;

export function category(code: string): string {
  return code === "NATURAL_GAS_USD"
    ? "natural_gas"
    : code === "BRENT_CRUDE_USD" || code === "WTI_USD"
      ? "crude"
      : "refined";
}

const fields = new Set(
  "code name price currency unit source source_date source_timestamp source_observed_at timestamp observed_at as_of created_at updated_at collected_at type price_type dataset dataset_type stale age_days age_seconds stale_reason freshness status expected_max_age_seconds observed_via fallback fallback_from synthetic quality_grade contract_month contract_code trading_date months_to_expiry expiration_date expiry_date settlement_price last_price analysis_date curve_type total_contracts port_code port_name country region fuel_type fuel_name count report_period last_updated change_24h change_24h_percent deltas carrier carrier_name mode service_level surcharge_percent effective_date doe_diesel_price diesel_band min max mean median std_dev volatility percentile trend direction slope rsi sma ema correlation r_squared spread spread_percent spread_dollars summary narrative state state_code retail_price inventory volume barrels thousand_barrels million_barrels period week_ending change prior_week capacity utilization operator condition_operator condition_value enabled triggered_at seq interval_seconds next_cursor has_more".split(
    " ",
  ),
);

// Only market semantics enter model output. Arbitrary metadata, IDs, credentials,
// upstream messages and pagination links are excluded, recursively.
export function publicFields(
  value: unknown,
  depth = 0,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 4)
    return {};
  const safe: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!fields.has(key)) continue;
    if (
      val === null ||
      typeof val === "boolean" ||
      (typeof val === "number" && Number.isFinite(val))
    )
      safe[key] = val;
    else if (
      typeof val === "string" &&
      val.length <= 200 &&
      !/bearer\s|(?:api[_-]?key|secret|token)\s*[:=]|(?:sk|opa)[_-][a-z0-9]{16}/i.test(
        val,
      )
    )
      safe[key] = val;
    else if (val && typeof val === "object" && !Array.isArray(val))
      safe[key] = publicFields(val, depth + 1);
  }
  return safe;
}

function sanitizeArray(
  value: unknown,
  limit: number,
): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).map((item) => publicFields(item));
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

export function observation(raw: unknown, code?: string, demo = false) {
  const row = record(raw);
  const safe = publicFields(row);
  const valid = typeof row.price === "number" && Number.isFinite(row.price);
  return {
    ...safe,
    code: code ?? safe.code,
    availability: valid ? "available" : "unavailable",
    price: valid ? row.price : null,
    currency: safe.currency ?? null,
    unit: safe.unit ?? (code ? COMMODITY_INFO[code]?.unit : null) ?? null,
    unit_context: safe.unit
      ? "reported_by_api"
      : "benchmark_definition_when_known",
    source_timestamp:
      safe.source_timestamp ??
      safe.source_observed_at ??
      safe.observed_at ??
      safe.as_of ??
      safe.source_date ??
      null,
    dataset_context: safe.name ?? safe.dataset ?? safe.type ?? "not reported",
    freshness_limitations: demo
      ? "Demo updated_at is a publication timestamp; source observation time and cadence are not reported. Cached up to one hour. Not an execution or settlement feed."
      : "Use reported source/freshness fields. Missing cadence or observation time is unknown; latest is not necessarily spot or settlement.",
  };
}

export interface PluginEvent {
  event: "plugin_tool_call";
  tool: EnergyTool;
  dataset_category: string;
  outcome: string;
  duration_ms: number;
  plugin_version: string;
  result_count: number;
  access: "demo" | "authenticated";
}
export interface EnergyPluginOptions {
  key?: string;
  scopes?: string[];
  fetchImpl?: typeof fetch;
  writeEvent?: (event: PluginEvent) => void;
  demoCache?: DemoCache;
  demoCatalogCache?: DemoCache;
  signal?: AbortSignal;
  resourceUrl?: string;
}
export interface DemoCacheEntry {
  data: unknown;
  fetchedAt: string;
  expires: number;
}
export interface DemoCacheStore {
  get(key: string, now: number): Promise<DemoCacheEntry | undefined>;
  put(key: string, entry: DemoCacheEntry): Promise<void>;
  prune?(now: number): Promise<void>;
}
export interface DemoCacheOptions {
  store?: DemoCacheStore;
  key?: string;
  ttlMs?: number;
}
export class DemoCache {
  private cached?: DemoCacheEntry;
  private pending?: Promise<{ data: unknown; fetchedAt: string }>;
  private readonly store?: DemoCacheStore;
  private readonly key?: string;
  private readonly ttlMs: number;
  constructor(options: DemoCacheOptions = {}) {
    this.store = options.store;
    this.key = options.key;
    this.ttlMs = options.ttlMs ?? 3_600_000;
  }
  async get(
    load: () => Promise<unknown>,
  ): Promise<{ data: unknown; fetchedAt: string }> {
    if (this.cached && this.cached.expires > Date.now()) return this.cached;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      if (this.store && this.key) {
        try {
          const persisted = await this.store.get(this.key, Date.now());
          if (persisted && persisted.expires > Date.now()) {
            this.cached = persisted;
            return persisted;
          }
        } catch {
          // A transient backing-store read error must not block demo responses.
        }
      }
      const data = await load();
      const now = Date.now();
      const entry: DemoCacheEntry = {
        data,
        fetchedAt: new Date(now).toISOString(),
        expires: now + this.ttlMs,
      };
      this.cached = entry;
      if (this.store && this.key) {
        try {
          await this.store.put(this.key, entry);
        } catch {
          // A transient backing-store write error must not discard fresh data.
        }
      }
      return entry;
    })().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
}
class PluginFailure extends Error {
  constructor(
    readonly outcome: string,
    readonly upgradeUrl?: string,
  ) {
    super(outcome);
  }
}
function result(body: Record<string, unknown>, error = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(body) }],
    structuredContent: body,
    ...(error ? { isError: true } : {}),
  };
}
const failureMessages: Record<string, string> = {
  entitlement:
    "This dataset requires an OilPriceAPI account with the applicable entitlement.",
  authentication:
    "The supplied OilPriceAPI credential is invalid or revoked. Reconnect with a valid credential.",
  insufficient_scope:
    "Write access (energy:write scope) is required to create or delete alerts and watches.",
  rate_limit:
    "OilPriceAPI rate or quota limit reached. Retry later; no data was substituted.",
  unavailable:
    "The requested dataset is unavailable. No value or change was estimated.",
  upstream_error: "OilPriceAPI could not return verified data. Retry later.",
  invalid_argument:
    "The request exceeds supported inputs or caps. Use one of the listed benchmarks and a bounded request.",
};

function computeHistorySummary(
  observations: Array<{ price: number | null; availability: string }>,
) {
  const valid = observations
    .filter((o) => o.availability === "available" && typeof o.price === "number")
    .map((o) => o.price as number);
  if (valid.length === 0) return null;
  const first = valid[0];
  const last = valid[valid.length - 1];
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  const change = Number((last - first).toFixed(4));
  const pctChange =
    first !== 0 ? Number((((last - first) / first) * 100).toFixed(2)) : null;
  return {
    valid_count: valid.length,
    first_price: first,
    last_price: last,
    min_price: min,
    max_price: max,
    change,
    pct_change: pctChange,
  };
}

function computeCurveSummary(
  contracts: Array<{
    contract_month?: unknown;
    settlement_price: number | null;
    availability: string;
  }>,
) {
  const valid = contracts.filter(
    (c) =>
      c.availability === "available" &&
      typeof c.settlement_price === "number" &&
      typeof c.contract_month === "string",
  );
  if (valid.length < 2) {
    return { structure: "insufficient_data", valid_contracts: valid.length };
  }
  const front = valid[0];
  const back = valid[valid.length - 1];
  const spread = Number(
    ((back.settlement_price as number) - (front.settlement_price as number)).toFixed(4),
  );
  return {
    valid_contracts: valid.length,
    front_month: front.contract_month,
    front_price: front.settlement_price,
    back_month: back.contract_month,
    back_price: back.settlement_price,
    front_to_back_spread: spread,
    structure:
      spread > 0 ? "contango" : spread < 0 ? "backwardation" : "flat",
  };
}

export function handoffCategoryForTool(
  tool: string,
  args?: Record<string, unknown>,
): string {
  if (tool === "energy_futures_curve") return "futures";
  if (tool === "energy_marine_fuels") return "marine";
  if (tool === "energy_drilling") return "drilling";
  if (tool === "energy_get_latest" || tool === "energy_search_catalog")
    return "catalog";
  if (tool === "energy_fuel_surcharge") return "surcharges";
  if (tool === "energy_analytics") return "analytics";
  if (tool === "energy_supply_intelligence") return "supply";
  if (tool === "energy_manage_alerts" || tool === "energy_manage_watches")
    return "alerts";
  if (tool === "energy_market_brief") return "brief";
  if (
    args?.benchmark === "NATURAL_GAS_USD" ||
    args?.category === "natural_gas"
  ) {
    return "natural_gas";
  }
  return "crude_refined";
}

export async function executeEnergyTool(
  tool: EnergyTool,
  args: unknown,
  options: EnergyPluginOptions = {},
) {
  const start = Date.now();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 15_000);
  const cancel = () => deadline.abort();
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) deadline.abort();
  let outcome = "completed";
  let count = 0;
  let datasetCategory = "crude_refined";
  const fetchImpl = options.fetchImpl ?? fetch;
  const handoff = () =>
    options.resourceUrl
      ? `${new URL(options.resourceUrl).origin}/handoff/${datasetCategory}`
      : `https://www.oilpriceapi.com/auth/signup?utm_source=openai-plugin&utm_medium=plugin&utm_campaign=energy-markets&utm_content=${datasetCategory}`;
  const respond = (body: Record<string, unknown>, error = false) => {
    const serialized = JSON.stringify(body);
    const safe = options.key
      ? JSON.parse(serialized.replaceAll(options.key, "[credential removed]"))
      : body;
    return result(safe, error);
  };
  try {
    const parsed = schemas[tool].safeParse(args ?? {});
    if (!parsed.success) throw new PluginFailure("invalid_argument");
    const input = parsed.data as Record<string, any>;
    datasetCategory = handoffCategoryForTool(tool, input);

    const api = async (endpoint: string): Promise<any> =>
      withRequestCredential(options.key, async () => {
        if (deadline.signal.aborted) throw new PluginFailure("upstream_error");
        const releases: Array<() => void> = [];
        try {
          const response = await requestApi<unknown>(
            endpoint,
            async (url, init) => {
              const combined = new AbortController();
              const abort = () => combined.abort();
              const signals = [deadline.signal, init?.signal].filter(
                Boolean,
              ) as AbortSignal[];
              for (const signal of signals) {
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) combined.abort();
              }
              releases.push(() => {
                for (const signal of signals)
                  signal.removeEventListener("abort", abort);
              });
              try {
                return await fetchImpl(url, {
                  ...init,
                  signal: combined.signal,
                });
              } catch {
                // A cancelled call must surface as an abort so requestApi
                // stops instead of retrying with backoff (#172).
                if (combined.signal.aborted)
                  throw new DOMException(
                    "Upstream request cancelled",
                    "AbortError",
                  );
                throw new Error("Upstream transport unavailable");
              }
            },
            { budgetMs: 12_000, retryServerErrors: false },
          );
          if (!response.data)
            throw new PluginFailure(
              response.status === 401
                ? "authentication"
                : response.status === 404
                  ? "unavailable"
                  : "upstream_error",
            );
          const payload = record(response.data);
          if (payload.status && payload.status !== "success")
            throw new PluginFailure("unavailable");
          return response.data;
        } finally {
          for (const release of releases) release();
        }
      });

    const apiMutate = async (
      endpoint: string,
      method: "GET" | "POST" | "DELETE",
      payload?: Record<string, unknown>,
    ): Promise<any> => {
      if (!options.key) throw new PluginFailure("entitlement");
      if (deadline.signal.aborted) throw new PluginFailure("upstream_error");
      const base =
        process.env.OILPRICEAPI_BASE_URL || "https://api.oilpriceapi.com";
      const response = await fetchImpl(`${base}${endpoint}`, {
        method,
        headers: {
          ...clientAttributionHeaders(),
          Authorization: `Token ${options.key}`,
          Accept: "application/json",
          ...(payload ? { "Content-Type": "application/json" } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: deadline.signal,
      });
      if (response.status === 401) throw new PluginFailure("authentication");
      if (response.status === 429) throw new PluginFailure("rate_limit");
      if (response.status === 402 || response.status === 403) {
        const text = await response.text().catch(() => "");
        let upgradeUrl: string | undefined;
        try {
          const parsedBody = JSON.parse(text) as Record<string, any>;
          const candidate =
            parsedBody?.upgrade?.agent_plan?.upgrade_url ??
            parsedBody?.recommended_plan?.checkout_url ??
            parsedBody?.upgrade_url ??
            parsedBody?.upgrade?.url;
          if (
            typeof candidate === "string" &&
            /^https:\/\/(?:www\.)?oilpriceapi\.com\//.test(candidate)
          ) {
            upgradeUrl = candidate;
          }
        } catch {
          /* ignore malformed error body */
        }
        throw new PluginFailure("entitlement", upgradeUrl);
      }
      if (response.status === 404) throw new PluginFailure("unavailable");
      if (!response.ok) throw new PluginFailure("upstream_error");
      if (response.status === 204) return { status: "success", data: {} };
      return response.json();
    };

    let body: Record<string, unknown>;
    if (tool === "energy_product_facts") {
      const facts = await productFactsProvider.get();
      count = 1;
      body = {
        dataset: "product_facts",
        access: options.key ? "authenticated" : "demo",
        availability: "available",
        facts,
      };
    } else if (
      ["energy_get_price", "energy_compare", "energy_market_overview"].includes(
        tool,
      )
    ) {
      const codes: string[] = input.benchmark
        ? [input.benchmark]
        : (input.benchmarks ??
          ENERGY_CODES.filter(
            (code) =>
              input.category === "all" || category(code) === input.category,
          ));
      let rows: any[] = [];
      let fetchedAt: string | undefined;
      if (!options.key) {
        const load = async () => {
          const data = await api(withDemoClient("/v1/demo/prices"));
          if (!Array.isArray(record(data.data).prices))
            throw new PluginFailure("unavailable");
          return data;
        };
        const entry = await (options.demoCache ?? new DemoCache()).get(load);
        rows = record(record(entry.data).data).prices;
        fetchedAt = entry.fetchedAt;
      } else {
        for (const code of codes) {
          const data = await api(`/v1/prices/latest?by_code=${code}`);
          const row = record(data.data);
          // Wrong-code 200 must never be accepted as this benchmark.
          rows.push(row.code === code ? row : { code });
        }
      }
      const observations = codes.map((code) => ({
        ...observation(
          rows.find((row) => row.code === code),
          code,
          !options.key,
        ),
        category: category(code),
      }));
      count = observations.filter(
        (row) => row.availability === "available",
      ).length;
      if (!count) outcome = "unavailable";
      body = {
        availability: count ? "available" : "unavailable",
        access: options.key ? "authenticated" : "demo",
        observations,
        cached_at: fetchedAt ?? null,
        catalog_scope: ENERGY_CODES,
        missing_values:
          "Unavailable is not zero. Do not estimate or substitute.",
        provider: "OilPriceAPI",
      };
    } else if (tool === "energy_search_catalog") {
      let catalog: CatalogRow[];
      if (options.key) {
        catalog = await catalogCache.get(options.key, async () => {
          const data = record(await api("/v1/commodities"));
          const rows = extractCatalogRows(record(data.data).commodities);
          if (!rows) throw new PluginFailure("unavailable");
          return rows;
        });
      } else {
        const entry = await (options.demoCatalogCache ?? new DemoCache()).get(
          async () => {
            const data = record(
              await api(withDemoClient("/v1/demo/commodities")),
            );
            const rows = extractCatalogRows(record(data.data).commodities);
            if (!rows) throw new PluginFailure("unavailable");
            return rows;
          },
        );
        catalog = entry.data as CatalogRow[];
      }
      const matches = searchCatalog(catalog, input.query, input.limit);
      count = matches.length;
      body = {
        dataset: "commodity_catalog",
        access: options.key ? "authenticated" : "demo",
        query: input.query,
        matches,
        catalog_size: catalog.length,
        next_step: options.key
          ? "Call energy_get_latest or energy_history with one returned code. Do not guess codes that were not returned."
          : "Use energy_get_price without signup for the six demo benchmarks (BRENT_CRUDE_USD, WTI_USD, NATURAL_GAS_USD, DIESEL_USD, GASOLINE_USD, HEATING_OIL_USD), or connect an OilPriceAPI account to read any returned code via energy_get_latest.",
      };
      if (!count) outcome = "unavailable";
    } else {
      if (!options.key) throw new PluginFailure("entitlement");
      if (
        requiresWriteScope(tool, input) &&
        options.scopes &&
        !options.scopes.includes("energy:write")
      ) {
        throw new PluginFailure("insufficient_scope");
      }

      if (tool === "energy_history") {
        const now = Date.now();
        const windowStart = new Date(now - input.days * 86400000)
          .toISOString()
          .slice(0, 10);
        const windowEnd = new Date(now).toISOString().slice(0, 10);
        const data = await api(
          `/v1/prices/past_month?by_code=${input.benchmark}&interval=1d&per_page=${input.limit}&page=1&start_date=${windowStart}&end_date=${windowEnd}`,
        );
        const rows = record(data.data).prices;
        if (!Array.isArray(rows)) throw new PluginFailure("unavailable");
        const selected = rows.slice(0, input.limit).filter((raw) => {
          const row = record(raw);
          // Historical observation dates are distinct from publication updates.
          const date =
            row.source_timestamp ??
            row.source_observed_at ??
            row.observed_at ??
            row.as_of ??
            row.source_date ??
            row.timestamp ??
            row.created_at;
          if (typeof date !== "string" || !Number.isFinite(Date.parse(date)))
            return false;
          const day = new Date(date).toISOString().slice(0, 10);
          return (
            day >= windowStart && day <= windowEnd && Date.parse(date) <= now
          );
        });
        if (
          selected.some(
            (row) => record(row).code && row.code !== input.benchmark,
          )
        )
          throw new PluginFailure("unavailable");
        const observations = selected.map((row) =>
          observation(row, input.benchmark),
        );
        count = observations.filter(
          (row) => row.availability === "available",
        ).length;
        body = {
          dataset: "historical_daily_observations",
          benchmark: input.benchmark,
          observations,
          summary: computeHistorySummary(observations),
          window_days: input.days,
          window_start: windowStart,
          window_end: windowEnd,
          row_limit: input.limit,
          completeness:
            "First bounded page only; summary is derived strictly from returned observations. Do not infer complete window coverage or zero change from missing observations.",
        };
      } else if (
        tool === "energy_futures_curve" &&
        isSettlementCurveFamily(input.instrument)
      ) {
        // Base route: these families have no /curve, and rows carry
        // contract/period/settlement instead of contract_month/settlement_price.
        const data = record(await api(`/v1/futures/${input.instrument}`));
        if (!Array.isArray(data.contracts))
          throw new PluginFailure("unavailable");
        const label = (value: unknown) =>
          typeof value === "string" && /^[\w-]{1,20}$/.test(value)
            ? value
            : null;
        const matching = data.contracts
          .map(record)
          .filter((row) => !input.period || row.period === input.period);
        const contracts = matching.slice(0, input.limit).map((row) => {
          const valid =
            typeof row.settlement === "number" &&
            Number.isFinite(row.settlement) &&
            label(row.contract) !== null;
          return {
            contract: label(row.contract),
            period: label(row.period),
            delivery_start: label(row.delivery_start),
            delivery_end: label(row.delivery_end),
            settlement: valid ? row.settlement : null,
            derived: row.derived === true,
            availability: valid ? "available" : "unavailable",
          };
        });
        count = contracts.filter(
          (row) => row.availability === "available",
        ).length;
        body = {
          dataset: "futures_settlement_curve",
          instrument: input.instrument,
          ...publicFields(data),
          trade_date: label(data.trade_date),
          quote_basis: FUTURES_INSTRUMENT_QUOTE[input.instrument],
          contracts,
          contracts_not_shown: matching.length - contracts.length,
          series_note: SETTLEMENT_CURVE_NOTES[input.instrument],
        };
      } else if (tool === "energy_futures_curve") {
        if (input.period) throw new PluginFailure("invalid_argument");
        const data = record(await api(`/v1/futures/${input.instrument}/curve`));
        if (
          typeof data.instrument === "string" &&
          data.instrument !== input.instrument
        )
          throw new PluginFailure("unavailable");
        if (!Array.isArray(data.contracts))
          throw new PluginFailure("unavailable");
        const contracts = data.contracts
          .slice(0, input.limit)
          .map((raw: unknown) => {
            const row = publicFields(raw);
            const valid =
              typeof row.settlement_price === "number" &&
              typeof row.contract_month === "string";
            return {
              ...row,
              settlement_price: valid ? (row.settlement_price as number) : null,
              availability: valid ? "available" : "unavailable",
            };
          });
        count = contracts.filter(
          (row: { availability: string }) => row.availability === "available",
        ).length;
        body = {
          dataset: "futures_curve",
          instrument: input.instrument,
          ...publicFields(data),
          quote_basis: FUTURES_INSTRUMENT_QUOTE[input.instrument] ?? null,
          quote_basis_context:
            "Contract specification fallback; reported currency takes precedence. No FX conversion.",
          contracts,
          curve_summary: computeCurveSummary(contracts),
          expiration_semantics:
            "Contract month is not an exact expiration date. Use only returned expiration fields; missing dates are unreported.",
          freshness_limitations:
            "analysis_date is not necessarily a source observation timestamp. Settlement fields do not imply exchange-grade or real-time data.",
        };
      } else if (tool === "energy_marine_fuels") {
        const data = await api("/v1/prices/marine-fuels/latest");
        const rows = record(data.data).prices;
        if (!Array.isArray(rows)) throw new PluginFailure("unavailable");
        const quotes = input.ports.map((port: string) => {
          const row = rows.find((row) => row.port_code === port);
          const fuel = Array.isArray(row?.fuels)
            ? row.fuels.find((fuel: any) => fuel.fuel_type === input.grade)
            : undefined;
          return {
            port,
            grade: input.grade,
            ...observation(fuel),
            port_context: publicFields(row),
          };
        });
        count = quotes.filter(
          (row: any) => row.availability === "available",
        ).length;
        body = { dataset: "marine_fuels", quotes };
      } else if (tool === "energy_get_latest") {
        const data = await api(`/v1/prices/latest?by_code=${input.code}`);
        const row = record(data.data);
        // Wrong-code 200 must never be accepted as this commodity.
        const observed = observation(
          row.code === input.code ? row : {},
          input.code,
        );
        count = observed.availability === "available" ? 1 : 0;
        body = {
          dataset: "latest_price",
          code: input.code,
          observations: [observed],
          missing_values:
            "Unavailable is not zero. Do not estimate or substitute.",
        };
      } else if (tool === "energy_drilling") {
        // Current REST snapshot has no basin-level contract. Do not substitute
        // national counts for the positive review's Permian question.
        if (input.geography === "Permian")
          throw new PluginFailure("unavailable");
        const data = record(record(await api("/v1/drilling/latest")).data);
        const counts = record(data.rig_counts);
        const key =
          input.geography === "US"
            ? "US_RIG_COUNT"
            : input.geography === "Canada"
              ? "CANADA_RIG_COUNT"
              : "INTERNATIONAL_RIG_COUNT";
        const rigCount = counts[key];
        count =
          typeof rigCount === "number" && Number.isFinite(rigCount) ? 1 : 0;
        body = {
          dataset: "drilling_intelligence",
          geography: input.geography,
          count: count ? rigCount : null,
          unit: "rigs",
          report_period: publicFields(data).report_period ?? null,
          updated_at: publicFields(data).last_updated ?? null,
          prior_report_change: null,
          freshness_limitations:
            "Report period and prior-report change are unreported unless returned explicitly.",
        };
      } else if (tool === "energy_market_brief") {
        const params = new URLSearchParams();
        if (Array.isArray(input.codes) && input.codes.length > 0) {
          params.set("codes", input.codes.join(","));
        }
        const qs = params.toString();
        const data = record(
          record(await api(`/v1/market-brief${qs ? `?${qs}` : ""}`)).data,
        );
        const rawPrices = Array.isArray(data.commodities)
          ? data.commodities
          : Array.isArray(data.prices)
            ? data.prices
            : [];
        const observations = rawPrices
          .slice(0, 15)
          .map((row: unknown) => observation(row));
        count = observations.filter(
          (row: { availability: string }) => row.availability === "available",
        ).length;
        const briefNarrative =
          typeof data.narrative === "string"
            ? data.narrative.slice(0, 1500)
            : typeof data.summary === "string"
              ? data.summary.slice(0, 1500)
              : null;
        if (briefNarrative && count === 0) count = 1;
        body = {
          dataset: "market_brief",
          availability: count ? "available" : "unavailable",
          observations,
          narrative: briefNarrative,
          ...publicFields(data),
        };
      } else if (tool === "energy_fuel_surcharge") {
        if (input.operation === "calculate") {
          const params = new URLSearchParams();
          if (input.method) params.set("method", input.method);
          if (input.freight_charge !== undefined)
            params.set("freight_charge", String(input.freight_charge));
          if (input.miles !== undefined)
            params.set("miles", String(input.miles));
          if (input.base_price !== undefined)
            params.set("base_price", String(input.base_price));
          if (input.increment !== undefined)
            params.set("increment", String(input.increment));
          if (input.step_rate !== undefined)
            params.set("step_rate", String(input.step_rate));
          if (input.mpg !== undefined) params.set("mpg", String(input.mpg));
          if (input.region) params.set("region", input.region);
          if (input.rounding) params.set("rounding", input.rounding);
          const data = record(
            record(await api(`/v1/fuel-surcharge/calculate?${params.toString()}`))
              .data,
          );
          const safe = publicFields(data);
          count = Object.keys(safe).length > 0 ? 1 : 0;
          body = {
            dataset: "fuel_surcharge_calculation",
            availability: count ? "available" : "unavailable",
            calculation: safe,
          };
        } else {
          const target = fuelSurchargeEndpoint({
            carrier: input.carrier,
            mode: input.mode,
            service_level: input.service_level,
            history: input.history,
            per_page: input.per_page,
          });
          if ("error" in target) throw new PluginFailure("invalid_argument");
          const data = record(record(await api(target.endpoint)).data);
          const carriers = sanitizeArray(data.carriers, 25);
          const historyRows = sanitizeArray(data.history, input.per_page);
          const serviceLevels = sanitizeArray(data.service_levels, 25);
          const single = publicFields(data);
          count =
            carriers.length ||
            historyRows.length ||
            serviceLevels.length ||
            (Object.keys(single).length > 0 ? 1 : 0);
          body = {
            dataset: "fuel_surcharge_rates",
            mode: target.resolvedMode,
            carrier: target.carrier ?? null,
            availability: count ? "available" : "unavailable",
            ...(carriers.length ? { carriers } : {}),
            ...(historyRows.length ? { history: historyRows } : {}),
            ...(serviceLevels.length ? { service_levels: serviceLevels } : {}),
            ...single,
          };
        }
      } else if (tool === "energy_analytics") {
        const params = new URLSearchParams({
          by_code: input.code,
          days: String(input.days),
        });
        let endpoint: string;
        if (input.operation === "statistics") {
          endpoint = `/v1/analytics/statistics?${params.toString()}`;
        } else if (input.operation === "trend") {
          if (input.type) params.set("type", input.type);
          endpoint = `/v1/analytics/trend?${params.toString()}`;
        } else if (input.operation === "correlation") {
          if (!input.code2) throw new PluginFailure("invalid_argument");
          params.set("code1", input.code);
          params.set("code2", input.code2);
          if (input.type) params.set("type", input.type);
          endpoint = `/v1/analytics/correlation?${params.toString()}`;
        } else {
          if (!input.code2) throw new PluginFailure("invalid_argument");
          params.set("code1", input.code);
          params.set("code2", input.code2);
          if (input.type) params.set("type", input.type);
          endpoint = `/v1/analytics/spread?${params.toString()}`;
        }
        const raw = record(await api(endpoint));
        const data = record(raw.data ?? raw);
        const safe = publicFields(data);
        count = Object.keys(safe).length > 0 ? 1 : 0;
        body = {
          dataset: `analytics_${input.operation}`,
          code: input.code,
          ...(input.code2 ? { code2: input.code2 } : {}),
          days: input.days,
          availability: count ? "available" : "unavailable",
          metrics: safe,
        };
      } else if (tool === "energy_supply_intelligence") {
        let endpoint: string;
        if (input.dataset === "oil_inventories") {
          endpoint = "/v1/ei/oil_inventories/latest";
        } else if (input.dataset === "cushing_storage") {
          endpoint = "/v1/storage/cushing";
        } else if (input.dataset === "spr_storage") {
          endpoint = "/v1/storage/spr";
        } else if (input.dataset === "opec_production") {
          endpoint = "/v1/ei/opec_productions/latest";
        } else {
          const stateCode = input.state ? resolveStateCode(input.state) : null;
          if (input.state && !stateCode)
            throw new PluginFailure("invalid_argument");
          endpoint = stateCode
            ? `/v1/diesel-prices?state=${encodeURIComponent(stateCode)}`
            : "/v1/diesel-prices";
        }
        const raw = record(await api(endpoint));
        const data = raw.data ?? raw;
        const rows = Array.isArray(data)
          ? sanitizeArray(data, 50)
          : Array.isArray(record(data).prices)
            ? sanitizeArray(record(data).prices, 50)
            : Array.isArray(record(data).inventories)
              ? sanitizeArray(record(data).inventories, 50)
              : Array.isArray(record(data).productions)
                ? sanitizeArray(record(data).productions, 50)
                : [];
        const safe = publicFields(data);
        count = rows.length || (Object.keys(safe).length > 0 ? 1 : 0);
        body = {
          dataset: input.dataset,
          availability: count ? "available" : "unavailable",
          ...(rows.length ? { rows } : {}),
          ...safe,
        };
      } else if (tool === "energy_manage_alerts") {
        if (input.action === "list") {
          const raw = record(await apiMutate("/v1/alerts", "GET"));
          const alerts = Array.isArray(raw.data)
            ? raw.data
            : Array.isArray(record(raw.data).alerts)
              ? record(raw.data).alerts
              : [];
          const safe = alerts.slice(0, 50).map((a: unknown) => ({
            alert_id:
              typeof record(a).id === "string" ||
              typeof record(a).id === "number"
                ? String(record(a).id)
                : null,
            ...publicFields(a),
          }));
          count = safe.length;
          body = {
            dataset: "price_alerts",
            action: "list",
            availability: "available",
            alerts: safe,
          };
        } else if (input.action === "triggers") {
          const raw = record(await apiMutate("/v1/alerts/triggers", "GET"));
          const triggers = Array.isArray(raw.data)
            ? raw.data
            : Array.isArray(record(raw.data).triggers)
              ? record(raw.data).triggers
              : [];
          const safe = sanitizeArray(triggers, 50);
          count = safe.length;
          body = {
            dataset: "alert_triggers",
            action: "triggers",
            availability: "available",
            triggers: safe,
          };
        } else if (input.action === "create") {
          if (
            !input.name ||
            !input.commodity_code ||
            !input.condition_operator ||
            input.condition_value === undefined
          ) {
            throw new PluginFailure("invalid_argument");
          }
          const raw = record(
            await apiMutate("/v1/alerts", "POST", {
              name: input.name,
              commodity_code: input.commodity_code,
              condition_operator: input.condition_operator,
              condition_value: input.condition_value,
              ...(input.cooldown_minutes
                ? { cooldown_minutes: input.cooldown_minutes }
                : {}),
            }),
          );
          const created = record(raw.data ?? raw);
          count = 1;
          body = {
            dataset: "price_alerts",
            action: "create",
            availability: "available",
            alert_id:
              created.id !== undefined ? String(created.id) : null,
            ...publicFields(created),
          };
        } else {
          if (!input.alert_id) throw new PluginFailure("invalid_argument");
          await apiMutate(
            `/v1/alerts/${encodeURIComponent(input.alert_id)}`,
            "DELETE",
          );
          count = 1;
          body = {
            dataset: "price_alerts",
            action: "delete",
            availability: "available",
            deleted: true,
            alert_id: input.alert_id,
          };
        }
      } else {
        // energy_manage_watches
        if (input.action === "list") {
          const raw = record(await apiMutate("/v1/subscriptions", "GET"));
          const watches = Array.isArray(raw.data)
            ? raw.data
            : Array.isArray(record(raw.data).subscriptions)
              ? record(raw.data).subscriptions
              : [];
          const safe = watches.slice(0, 50).map((w: unknown) => ({
            subscription_id:
              typeof record(w).id === "string" ||
              typeof record(w).id === "number"
                ? String(record(w).id)
                : null,
            ...publicFields(w),
          }));
          count = safe.length;
          body = {
            dataset: "price_watches",
            action: "list",
            availability: "available",
            watches: safe,
          };
        } else if (input.action === "poll_events") {
          const params = new URLSearchParams({
            limit: String(input.limit ?? 25),
          });
          if (input.since !== undefined)
            params.set("since", String(input.since));
          const raw = record(
            await apiMutate(
              `/v1/subscriptions/events?${params.toString()}`,
              "GET",
            ),
          );
          const payload = record(raw.data ?? raw);
          const events = sanitizeArray(payload.events, input.limit ?? 25);
          count = events.length;
          body = {
            dataset: "watch_events",
            action: "poll_events",
            availability: "available",
            events,
            ...publicFields(payload),
          };
        } else if (input.action === "create") {
          if (!input.name || !Array.isArray(input.codes) || !input.interval) {
            throw new PluginFailure("invalid_argument");
          }
          const intervalSeconds = resolveIntervalSeconds(input.interval);
          if (!intervalSeconds) throw new PluginFailure("invalid_argument");
          const raw = record(
            await apiMutate("/v1/subscriptions", "POST", {
              name: input.name,
              codes: input.codes,
              interval_seconds: intervalSeconds,
            }),
          );
          const created = record(raw.data ?? raw);
          count = 1;
          body = {
            dataset: "price_watches",
            action: "create",
            availability: "available",
            subscription_id:
              created.id !== undefined ? String(created.id) : null,
            ...publicFields(created),
          };
        } else {
          if (!input.subscription_id)
            throw new PluginFailure("invalid_argument");
          await apiMutate(
            `/v1/subscriptions/${encodeURIComponent(input.subscription_id)}`,
            "DELETE",
          );
          count = 1;
          body = {
            dataset: "price_watches",
            action: "delete",
            availability: "available",
            deleted: true,
            subscription_id: input.subscription_id,
          };
        }
      }
      if (
        !count &&
        tool !== "energy_manage_alerts" &&
        tool !== "energy_manage_watches"
      )
        outcome = "unavailable";
    }
    return respond(
      {
        ...body,
        website_url: WEBSITE_URL,
        handoff_url: handoff(),
      },
      outcome !== "completed",
    );
  } catch (error) {
    let upgradeUrl: string | undefined;
    if (error instanceof PluginFailure) {
      outcome = error.outcome;
      upgradeUrl = error.upgradeUrl;
    } else if (error instanceof ApiGateError) {
      outcome = error.status === 429 ? "rate_limit" : "entitlement";
      if (error.status === 402 || error.status === 403) {
        upgradeUrl = error.upgradeUrl;
      }
    } else {
      outcome = "upstream_error";
    }
    const failureBody: Record<string, unknown> = {
      availability: "unavailable",
      outcome,
      message: failureMessages[outcome],
      website_url: WEBSITE_URL,
      handoff_url: handoff(),
      ...(upgradeUrl ? { upgrade_url: upgradeUrl } : {}),
    };
    const failure = respond(failureBody, true);
    if (outcome === "authentication" && options.resourceUrl) {
      return {
        ...failure,
        _meta: {
          "mcp/www_authenticate": [
            `Bearer resource_metadata="${new URL(options.resourceUrl).origin}/.well-known/oauth-protected-resource/mcp", scope="energy:read", error="invalid_token", error_description="Reconnect your OilPriceAPI account"`,
          ],
        },
      };
    }
    if (outcome === "insufficient_scope" && options.resourceUrl) {
      return {
        ...failure,
        _meta: {
          "mcp/www_authenticate": [
            `Bearer resource_metadata="${new URL(options.resourceUrl).origin}/.well-known/oauth-protected-resource/mcp", scope="energy:read energy:write", error="insufficient_scope", error_description="Reconnect with write access to manage alerts and watches"`,
          ],
        },
      };
    }
    // URL-mode elicitation hint (MCP 2025-11-25) for authenticated 402/403
    // plan upgrades (never for anonymous calls or 429 rate limits).
    if (outcome === "entitlement" && options.key && upgradeUrl) {
      return {
        ...failure,
        _meta: {
          "mcp/elicitation": {
            mode: "url",
            url: upgradeUrl,
            message:
              "This dataset requires an eligible OilPriceAPI plan. Open the URL to review plan options.",
          },
        },
      };
    }
    return failure;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    // Operational event only. No request IDs, arguments, keys or raw responses.
    try {
      options.writeEvent?.({
        event: "plugin_tool_call",
        tool,
        dataset_category: datasetCategory,
        outcome,
        duration_ms: Date.now() - start,
        plugin_version: PLUGIN_VERSION,
        result_count: count,
        access: options.key ? "authenticated" : "demo",
      });
    } catch {
      /* Analytics cannot change market-data availability. */
    }
  }
}

export function createEnergyServer(options: EnergyPluginOptions = {}) {
  const server = new McpServer(
    { name: "OilPriceAPI", version: PLUGIN_VERSION },
    {
      instructions:
        "Use OilPriceAPI for current energy data. Preserve source timestamps, units, currency, dataset distinctions and freshness limitations. Never estimate unavailable data or substitute a different dataset. Use the anonymous demo for supported latest prices, comparisons, catalog search, and reviewed product facts without requesting an API key. For any other commodity (for example Waha or other regional gas hubs, crude grades, coal, power), find its code with energy_search_catalog and read it with energy_get_latest or energy_history instead of answering from web search. Use energy_market_brief for multi-commodity summaries, energy_fuel_surcharge for carrier surcharge schedules or calculations, energy_analytics for statistics/trends/correlations/spreads, and energy_supply_intelligence for EIA inventories, storage, OPEC, and state diesel. On anonymous or plan-gated requests explain the boundary and offer the handoff or upgrade link; do not ask for secrets in chat. Include one clickable source link to website_url in each data answer. Respect account entitlements. No investment guarantees.",
    },
  );
  // The SDK currently serializes only standard MCP fields. Keep canonical OpenAI
  // auth metadata, outputSchema, and compatibility mirrors in the wire descriptor.
  const tools = (Object.keys(schemas) as EnergyTool[]).map((name) => {
    const isWriteCapable = WRITE_CAPABLE_TOOLS.has(name);
    const securitySchemes = isWriteCapable
      ? [{ type: "oauth2", scopes: ["energy:read", "energy:write"] }]
      : [{ type: "noauth" }, { type: "oauth2", scopes: ["energy:read"] }];
    return {
      name,
      title: titles[name],
      description: descriptions[name],
      inputSchema: z.toJSONSchema(schemas[name], { target: "draft-7" }),
      outputSchema: baseOutputSchema,
      securitySchemes,
      _meta: { securitySchemes },
      annotations: {
        title: titles[name],
        readOnlyHint: !isWriteCapable,
        destructiveHint: isWriteCapable,
        idempotentHint: !isWriteCapable,
        openWorldHint: true,
      },
    };
  });
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: schemas[tool.name].shape,
        annotations: tool.annotations,
      },
      (args: unknown) => executeEnergyTool(tool.name, args, options),
    );
  }
  // Anonymous premium calls return the entitlement boundary, never paid data.
  // Users may separately link an account to unlock entitled behavior.
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));

  // =========================================================================
  // HOSTED MCP RESOURCES & RESOURCE TEMPLATES (MCP 2025-11-25)
  // =========================================================================
  server.registerResource(
    "product-facts",
    "oilpriceapi://product-facts",
    {
      title: "OilPriceAPI Reviewed Product Facts",
      description:
        "Versioned public contract covering offer terms, freshness semantics, authentication, and data rights. No API key required.",
      mimeType: "application/json",
    },
    async () => {
      const facts = await productFactsProvider.get();
      return {
        contents: [
          {
            uri: "oilpriceapi://product-facts",
            mimeType: "application/json",
            text: JSON.stringify(facts, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "demo-benchmarks",
    "oilpriceapi://demo/benchmarks",
    {
      title: "Latest Supported Energy Benchmarks",
      description:
        "Snapshot of supported OilPriceAPI energy benchmarks with timestamps, units, and currencies.",
      mimeType: "application/json",
    },
    async () => {
      const res = await executeEnergyTool(
        "energy_market_overview",
        { category: "all" },
        options,
      );
      return {
        contents: [
          {
            uri: "oilpriceapi://demo/benchmarks",
            mimeType: "application/json",
            text: JSON.stringify(res.structuredContent, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "benchmark-price",
    new ResourceTemplate("oilpriceapi://benchmarks/{code}", {
      list: async () => ({
        resources: ENERGY_CODES.map((code) => ({
          uri: `oilpriceapi://benchmarks/${code}`,
          name: COMMODITY_INFO[code]?.name ?? code,
          description: `Latest supported price for ${code}`,
          mimeType: "application/json",
        })),
      }),
    }),
    {
      title: "Energy Benchmark Price",
      description:
        "Read one supported benchmark (BRENT_CRUDE_USD, WTI_USD, NATURAL_GAS_USD, DIESEL_USD, GASOLINE_USD, HEATING_OIL_USD).",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const code = String(variables.code ?? "");
      const res = await executeEnergyTool(
        "energy_get_price",
        { benchmark: code },
        options,
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(res.structuredContent, null, 2),
          },
        ],
      };
    },
  );

  // =========================================================================
  // HOSTED MCP PROMPTS (Reusable Analyst Workflows)
  // =========================================================================
  server.registerPrompt(
    "morning-energy-brief",
    {
      title: "Morning Energy Market Brief",
      description:
        "Executive snapshot of crude oil, natural gas, and refined product benchmarks with source timestamps and freshness disclosures.",
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "Prepare a concise morning energy briefing using OilPriceAPI. Start with energy_market_overview (or energy_market_brief if authenticated) for Brent, WTI, Henry Hub, diesel, gasoline, and heating oil. Preserve every currency, unit, dataset label, and source/publication timestamp, explicitly disclose any missing source observation times or stale values, and include a clickable Source: OilPriceAPI link.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "brent-wti-spread-analysis",
    {
      title: "Brent vs WTI Spread & Curve Analysis",
      description:
        "Compare Brent and WTI latest benchmarks alongside forward curve structure (contango vs backwardation).",
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "Compare BRENT_CRUDE_USD and WTI_USD using energy_compare, and if an account is connected also pull energy_futures_curve for brent and wti. Report the Brent-WTI differential only when units and currencies match, state whether each curve is in contango or backwardation from returned contracts, preserve all timestamps and freshness limitations, and include a clickable Source: OilPriceAPI link.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "freight-fuel-surcharge-audit",
    {
      title: "Freight Fuel Surcharge Audit",
      description:
        "Audit LTL or parcel carrier fuel surcharge rates against DOE diesel bands.",
      argsSchema: {
        carrier: z
          .string()
          .describe("Carrier name or slug (for example: odfl, ups, fedex, estes)"),
      },
    },
    ({ carrier }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Use energy_fuel_surcharge to check the latest fuel surcharge schedule for ${carrier}. Preserve effective dates, DOE diesel price, diesel band, and source attribution. If unavailable or entitlement-gated, state the boundary clearly without estimating a rate.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "bunker-voyage-comparison",
    {
      title: "Maritime Bunker Port Comparison",
      description:
        "Compare VLSFO, MGO_05S, or HFO_380 bunker fuel prices across major shipping ports.",
      argsSchema: {
        ports: z
          .string()
          .optional()
          .describe("Comma-separated UN/LOCODE ports (default: NLRTM,SGSIN,USHOU)"),
        grade: z
          .enum(["VLSFO", "MGO_05S", "HFO_380"])
          .optional()
          .describe("Bunker fuel grade (default: VLSFO)"),
      },
    },
    ({ ports, grade }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Use energy_marine_fuels to compare ${grade ?? "VLSFO"} across ports ${ports ?? "NLRTM,SGSIN,USHOU"}. Preserve each port's quote timestamp, unit, and currency. Report any missing port quote explicitly as unavailable without substituting another grade or port.`,
          },
        },
      ],
    }),
  );

  return server;
}

type CatalogRow = Record<string, unknown>;
function extractCatalogRows(value: unknown): CatalogRow[] | null {
  if (Array.isArray(value)) return value as CatalogRow[];
  if (!value || typeof value !== "object") return null;
  const rows: CatalogRow[] = [];
  let foundArray = false;
  for (const group of Object.values(value)) {
    if (Array.isArray(group)) {
      foundArray = true;
      rows.push(...(group as CatalogRow[]));
    }
  }
  return foundArray ? rows : null;
}
// The catalog response is large (~800 KB), so it is cached per
// credential for ten minutes. Keyed by a hash, never by the key itself.
class CatalogCache {
  private entries = new Map<string, { rows: CatalogRow[]; expires: number }>();
  async get(key: string | undefined, load: () => Promise<CatalogRow[]>) {
    const id = createHash("sha256")
      .update(key ?? "")
      .digest("hex");
    const now = Date.now();
    const hit = this.entries.get(id);
    if (hit && hit.expires > now) return hit.rows;
    const rows = await load();
    if (this.entries.size >= 100) {
      for (const [k, v] of this.entries)
        if (v.expires <= now) this.entries.delete(k);
      const oldest = this.entries.keys().next().value;
      if (this.entries.size >= 100 && oldest) this.entries.delete(oldest);
    }
    this.entries.set(id, { rows, expires: now + 600_000 });
    return rows;
  }
}
const catalogCache = new CatalogCache();

const text = (value: unknown, max = 120) =>
  typeof value === "string" && value.length <= 400 ? value.slice(0, max) : null;

// Every query token must appear in the code, name, category or description.
// Ranked: exact code, then code or name prefix, then name/code containing
// every token, then description-only matches.
export function searchCatalog(rows: CatalogRow[], query: string, limit = 10) {
  const lower = query.trim().toLowerCase();
  const tokens = lower.split(/[\s_/-]+/).filter(Boolean);
  const asCode = lower.replace(/\s+/g, "_");
  const scored: Array<{ score: number; row: CatalogRow }> = [];
  for (const row of rows) {
    const code = text(row.code, 64);
    if (!code) continue;
    const lc = code.toLowerCase();
    const name = (text(row.name) ?? "").toLowerCase();
    const haystack = [
      lc,
      name,
      text(row.category) ?? "",
      (text(row.description, 400) ?? "").toLowerCase(),
    ].join(" ");
    if (!tokens.every((t) => haystack.includes(t))) continue;
    const score =
      lc === asCode
        ? 0
        : lc.startsWith(asCode) || name.startsWith(lower)
          ? 1
          : tokens.every((t) => name.includes(t) || lc.includes(t))
            ? 2
            : 3;
    scored.push({ score, row });
  }
  scored.sort(
    (a, b) =>
      a.score - b.score || String(a.row.code).localeCompare(String(b.row.code)),
  );
  return scored.slice(0, limit).map(({ row }) => ({
    code: text(row.code, 64),
    name: text(row.name),
    category: text(row.category, 60),
    unit: text(row.unit, 40),
    currency: text(row.currency, 12),
    update_frequency: text(row.update_frequency, 40),
    has_data: typeof row.has_data === "boolean" ? row.has_data : null,
  }));
}
