#!/usr/bin/env node

/**
 * OilPriceAPI MCP Server
 *
 * Source-timestamped oil, gas, and related energy data for Claude, Cursor,
 * VS Code, and any MCP-compatible client.
 *
 * KEYLESS DEMO MODE (#16): when no OILPRICEAPI_KEY is configured, the four
 * price-read tools (opa_get_price, opa_compare_prices, opa_list_commodities,
 * opa_market_overview) serve live data from the keyless /v1/demo/prices
 * endpoint (limited commodity set) with a signup footer. All other tools
 * return a helpful teaser (what the tool does + illustrative response shape +
 * signup link) instead of a raw 401.
 *
 * TIER-LIMIT NUDGES (#17): every 402/403/429 error path surfaces the exact
 * limit/feature gate hit by the API plus an upgrade link (see ApiGateError in
 * makeApiRequest and alertHttpError for the authenticated tools).
 *
 * Tools are registered with the opa_ prefix and exposed by scope:
 *
 * Read-only tools cover reviewed product facts, prices, history, futures, marine
 * fuels, rig counts, drilling, diesel-by-state, LTL and parcel fuel
 * surcharges, storage, OPEC production, forecasts, EIA oil inventories, well
 * permits, well production, and refining spreads.
 *
 * Authenticated price-alert tools (opa_*_price_alert / opa_get_alert_triggers):
 * create/list/delete persistent price alerts tied to the user's account and read
 * recent trigger activity. These wrap the existing /v1/alerts engine and REQUIRE
 * an API key (OILPRICEAPI_KEY).
 *
 * Authenticated agent-subscription and market-brief tools include:
 * opa_get_market_brief (multi-commodity structured + narrative summary) and
 * opa_create_price_subscription / opa_list_subscriptions /
 * opa_delete_subscription / opa_get_subscription_events. Subscriptions
 * ("watches") are PERSISTENT, account-tied, recurring snapshots polled via a
 * per-user cursor — they REQUIRE an API key. These wrap /v1/market-brief and
 * /v1/subscriptions.
 *
 * @see https://oilpriceapi.com
 * @see https://modelcontextprotocol.io
 */

import { requestCredential } from "./requestCredential.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runDoctor, type DoctorReport } from "./doctor.js";
import {
  CLIENT_CONFIG_TARGETS,
  generateClientConfig,
  isClientConfigTarget,
} from "./clientConfig.js";
import { PRODUCT_FACTS_URI, ProductFactsProvider } from "./productFacts.js";
import {
  currentToolAttributionHeaders,
  currentToolAbortSignal,
  withToolTelemetry,
} from "./telemetry.js";
import {
  applyToolConfiguration,
  buildCapabilityManifest,
  getRegisteredToolEntries,
  resolveToolConfiguration,
  type CapabilityBuildMetadata,
  type ToolConfiguration,
} from "./toolRegistry.js";
import {
  describeUnit,
  formatQuote,
  formatQuoteAmount,
  formatQuoteDelta,
} from "./currency.js";
import { withDemoClient } from "./demoClient.js";
import {
  HEADER_CONTENT_SHA256,
  HEADER_KEY_ID,
  HEADER_SIGNATURE,
  HEADER_SIGNATURE_ALGORITHM,
  HEADER_SIGNATURE_TIMESTAMP,
  HEADER_VERIFY_URL,
  canonicalSigningMessage,
  clearJwksCache,
  computeContentSha256,
  decodeSignatureV1,
  extractSignatureHeaders,
  formatSignatureProvenance,
  verifyApiResponseSignature,
  verifyPriceSignature,
  type SignatureProvenance,
} from "./signatureVerification.js";

export {
  HEADER_CONTENT_SHA256,
  HEADER_KEY_ID,
  HEADER_SIGNATURE,
  HEADER_SIGNATURE_ALGORITHM,
  HEADER_SIGNATURE_TIMESTAMP,
  HEADER_VERIFY_URL,
  canonicalSigningMessage,
  clearJwksCache,
  computeContentSha256,
  decodeSignatureV1,
  extractSignatureHeaders,
  formatSignatureProvenance,
  verifyApiResponseSignature,
  verifyPriceSignature,
  type SignatureProvenance,
};

export {
  PINNED_PRODUCT_FACTS,
  PINNED_PRODUCT_FACTS_CHECKSUM,
  PINNED_PRODUCT_FACTS_CONTRACT_CHECKSUM,
  PRODUCT_FACTS_URI,
  ProductFactsContractError,
  ProductFactsProvider,
  validateAndSanitizeProductFacts,
} from "./productFacts.js";

// API Configuration
const API_BASE =
  process.env.OILPRICEAPI_BASE_URL || "https://api.oilpriceapi.com";
const VERIFY_ENDPOINT = "/v1/verify";
export const MCP_VERSION = "3.10.0";
export const CLIENT_MARKER = `oilpriceapi-mcp/${MCP_VERSION}`;
export const USER_AGENT = CLIENT_MARKER;

function configuredClientMarker(): string {
  const marker = process.env.OILPRICEAPI_CLIENT_MARKER?.trim();
  return marker || CLIENT_MARKER;
}

function configuredClientVersion(marker: string): string {
  const version = process.env.OILPRICEAPI_CLIENT_VERSION?.trim();
  if (version) return version;

  const match = marker.match(/\/v?([^/]+)$/);
  return match?.[1] || MCP_VERSION;
}

export function clientAttributionHeaders(): Record<string, string> {
  const marker = configuredClientMarker();

  return {
    "User-Agent": USER_AGENT,
    "X-Api-Client": marker,
    "X-Client-Version": configuredClientVersion(marker),
  };
}

/**
 * Get the API key from the environment. Read dynamically (not captured at
 * module load) so demo-mode behavior is testable and reflects the live env.
 */
export function getApiKey(): string | undefined {
  const context = requestCredential();
  if (context) return context.key;
  return process.env.OILPRICEAPI_KEY || process.env.OIL_PRICE_API_KEY;
}

// Conversion links (#16/#17). utm_source distinguishes demo-mode signups from
// tier-limit upgrade nudges.
export const SIGNUP_URL =
  "https://oilpriceapi.com/auth/signup?utm_source=mcp-demo";
export const UPGRADE_URL =
  "https://oilpriceapi.com/pricing?utm_source=mcp-limit";
export const ACCOUNT_ENTITLEMENT_GUIDANCE =
  "Requires an eligible account entitlement. Use opa_get_plans for current access and pricing; the API response is authoritative.";

// Footer appended to EVERY demo-mode (keyless) response.
export const DEMO_FOOTER = `⚠ Demo data (limited commodity set). Get a free API key for the broader account-enabled catalog: ${SIGNUP_URL}`;

// ---------------------------------------------------------------------------
// Natural language to commodity code mapping
// ---------------------------------------------------------------------------

export const COMMODITY_ALIASES: Record<string, string> = {
  // Crude Oil
  brent: "BRENT_CRUDE_USD",
  "brent oil": "BRENT_CRUDE_USD",
  "brent crude": "BRENT_CRUDE_USD",
  "brent crude oil": "BRENT_CRUDE_USD",
  "north sea oil": "BRENT_CRUDE_USD",
  wti: "WTI_USD",
  "wti oil": "WTI_USD",
  "wti crude": "WTI_USD",
  "west texas": "WTI_USD",
  "us oil": "WTI_USD",
  "american oil": "WTI_USD",
  "russian oil": "URALS_CRUDE_USD",
  urals: "URALS_CRUDE_USD",
  "urals crude": "URALS_CRUDE_USD",
  dubai: "DUBAI_CRUDE_USD",
  "dubai crude": "DUBAI_CRUDE_USD",
  "dubai oil": "DUBAI_CRUDE_USD",
  "middle east oil": "DUBAI_CRUDE_USD",
  "indian basket": "INDIAN_CRUDE_BASKET_USD",
  "indian crude": "INDIAN_CRUDE_BASKET_USD",
  "indian crude basket": "INDIAN_CRUDE_BASKET_USD",

  // Natural Gas
  // Hub names before the generic gas names: "nbp gas price" fuzzy-matched Henry Hub.
  ttf: "DUTCH_TTF_EUR",
  nbp: "NATURAL_GAS_GBP",
  "natural gas": "NATURAL_GAS_USD",
  gas: "NATURAL_GAS_USD",
  "nat gas": "NATURAL_GAS_USD",
  "henry hub": "NATURAL_GAS_USD",
  "us gas": "NATURAL_GAS_USD",
  "us natural gas": "NATURAL_GAS_USD",
  "uk gas": "NATURAL_GAS_GBP",
  "uk natural gas": "NATURAL_GAS_GBP",
  "british gas": "NATURAL_GAS_GBP",
  "european gas": "DUTCH_TTF_EUR",
  "dutch ttf": "DUTCH_TTF_EUR",
  "eu gas": "DUTCH_TTF_EUR",

  // Coal
  coal: "COAL_USD",
  "thermal coal": "COAL_USD",
  "newcastle coal": "NEWCASTLE_COAL_USD",
  "australian coal": "NEWCASTLE_COAL_USD",

  // Refined Products
  diesel: "DIESEL_USD",
  "diesel fuel": "DIESEL_USD",
  gasoline: "GASOLINE_USD",
  petrol: "GASOLINE_USD",
  "gas fuel": "GASOLINE_USD",
  rbob: "GASOLINE_RBOB_USD",
  "rbob gasoline": "GASOLINE_RBOB_USD",
  "jet fuel": "JET_FUEL_USD",
  "aviation fuel": "JET_FUEL_USD",
  kerosene: "JET_FUEL_USD",
  "heating oil": "HEATING_OIL_USD",

  // Precious Metals
  gold: "GOLD_USD",
  "gold am fix": "GOLD_AM_USD",
  "lbma gold am": "GOLD_AM_USD",
  "gold am fix gbp": "GOLD_AM_GBP",
  "gold am fix eur": "GOLD_AM_EUR",
  "gold pm fix": "GOLD_PM_USD",
  "lbma gold pm": "GOLD_PM_USD",
  "gold pm fix gbp": "GOLD_PM_GBP",
  "gold pm fix eur": "GOLD_PM_EUR",
  "silver fix": "SILVER_FIX_USD",
  "lbma silver": "SILVER_FIX_USD",
  "silver fix gbp": "SILVER_FIX_GBP",
  "silver fix eur": "SILVER_FIX_EUR",
  carbon: "EU_CARBON_EUR",
  "eu carbon": "EU_CARBON_EUR",
  "carbon credits": "EU_CARBON_EUR",
  euro: "EUR_USD",
  "eur usd": "EUR_USD",
  pound: "GBP_USD",
  "gbp usd": "GBP_USD",
  sterling: "GBP_USD",
};

// ---------------------------------------------------------------------------
// Commodity metadata for formatting
// ---------------------------------------------------------------------------

export const COMMODITY_INFO: Record<string, { name: string; unit: string }> = {
  BRENT_CRUDE_USD: { name: "Brent Crude Oil", unit: "barrel" },
  WTI_USD: { name: "WTI Crude Oil", unit: "barrel" },
  URALS_CRUDE_USD: { name: "Urals Crude Oil", unit: "barrel" },
  DUBAI_CRUDE_USD: { name: "Dubai Crude Oil", unit: "barrel" },
  NATURAL_GAS_USD: { name: "US Natural Gas (Henry Hub)", unit: "MMBtu" },
  NATURAL_GAS_GBP: { name: "UK Natural Gas", unit: "therm" },
  NATURAL_GAS_NBP_DAY_AHEAD_GBP: {
    name: "UK NBP Natural Gas (next calendar day)",
    unit: "therm",
  },
  DUTCH_TTF_EUR: { name: "European Natural Gas (TTF)", unit: "MWh" },
  COAL_USD: { name: "Coal", unit: "metric ton" },
  NEWCASTLE_COAL_USD: { name: "Newcastle Coal", unit: "metric ton" },
  DIESEL_USD: { name: "Diesel", unit: "gallon" },
  GASOLINE_USD: { name: "Gasoline", unit: "gallon" },
  GASOLINE_RBOB_USD: { name: "RBOB Gasoline", unit: "gallon" },
  JET_FUEL_USD: { name: "Jet Fuel", unit: "gallon" },
  HEATING_OIL_USD: { name: "Heating Oil", unit: "gallon" },
  GOLD_USD: { name: "Gold", unit: "troy oz" },
  GOLD_AM_USD: { name: "LBMA Gold AM Fix", unit: "troy oz" },
  GOLD_AM_GBP: { name: "LBMA Gold AM Fix (GBP)", unit: "troy oz" },
  GOLD_AM_EUR: { name: "LBMA Gold AM Fix (EUR)", unit: "troy oz" },
  GOLD_PM_USD: { name: "LBMA Gold PM Fix", unit: "troy oz" },
  GOLD_PM_GBP: { name: "LBMA Gold PM Fix (GBP)", unit: "troy oz" },
  GOLD_PM_EUR: { name: "LBMA Gold PM Fix (EUR)", unit: "troy oz" },
  SILVER_FIX_USD: { name: "LBMA Silver Fix", unit: "troy oz" },
  SILVER_FIX_GBP: { name: "LBMA Silver Fix (GBP)", unit: "troy oz" },
  SILVER_FIX_EUR: { name: "LBMA Silver Fix (EUR)", unit: "troy oz" },
  EU_CARBON_EUR: { name: "EU Carbon Allowances", unit: "metric ton CO2" },
  EUR_USD: { name: "Euro to USD", unit: "rate" },
  GBP_USD: { name: "British Pound to USD", unit: "rate" },
};

// Available commodity codes (used for input validation)
export const COMMODITY_CODES = [
  "BRENT_CRUDE_USD",
  "WTI_USD",
  "URALS_CRUDE_USD",
  "DUBAI_CRUDE_USD",
  "NATURAL_GAS_USD",
  "NATURAL_GAS_GBP",
  "DUTCH_TTF_EUR",
  "COAL_USD",
  "NEWCASTLE_COAL_USD",
  "DIESEL_USD",
  "GASOLINE_USD",
  "GASOLINE_RBOB_USD",
  "JET_FUEL_USD",
  "HEATING_OIL_USD",
  "GOLD_USD",
  "GOLD_AM_USD",
  "GOLD_AM_GBP",
  "GOLD_AM_EUR",
  "GOLD_PM_USD",
  "GOLD_PM_GBP",
  "GOLD_PM_EUR",
  "SILVER_FIX_USD",
  "SILVER_FIX_GBP",
  "SILVER_FIX_EUR",
  "EU_CARBON_EUR",
  "EUR_USD",
  "GBP_USD",
] as const;

// US state abbreviation lookup for diesel tool
const US_STATES: Record<string, string> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
  "district of columbia": "DC",
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PriceData {
  code: string;
  price: number;
  currency: string;
  /** Unit the price is quoted per, e.g. "barrel", "litre", "rigs" (#100). */
  unit?: string;
  created_at?: string;
  updated_at?: string;
  change_24h?: number;
  change_24h_percent?: number;
}

export interface ApiResponse<T> {
  status?: string;
  data: T;
  meta?: Record<string, unknown>;
}

interface AllPricesData {
  prices: Record<string, PriceData>;
  count: number;
  timestamp: string;
}

interface HistoricalPriceData {
  prices: Array<{
    price: number;
    created_at: string;
    code?: string;
    currency?: string;
    unit?: string;
  }>;
}

// Latest futures response (GET /v1/futures/{slug}). The API returns the object
// at the top level (no { status, data } envelope) with each contract carrying
// `contract_month` + `last_price` (see V1::FuturesController#format_response).
interface FuturesLatestData {
  commodity?: string;
  source?: string;
  updated_at?: string;
  settlement_date?: string;
  front_month?: FuturesLatestContract;
  contracts: FuturesLatestContract[];
}

interface FuturesLatestContract {
  code?: string;
  contract_month: string;
  last_price: number;
  currency?: string;
  change_percent?: number;
  volume?: number;
  is_front_month?: boolean;
}

export interface FuturesCalStrip {
  label: string;
  calendar_year: number;
  average_price: number;
  months_count: number;
  start_month?: string;
  end_month?: string;
}

// Curve response (GET /v1/futures/{slug}/curve). Top-level object with each
// contract carrying `contract_month` + `settlement_price`
// (see Futures::SpreadsCalculationService#futures_curve_analysis).
interface FuturesCurveData {
  analysis_date?: string;
  curve_type?: string;
  currency?: string;
  total_contracts?: number;
  front_month?: FuturesCurveContract;
  back_month?: FuturesCurveContract;
  cal_strips?: FuturesCalStrip[];
  contracts: FuturesCurveContract[];
}

interface FuturesCurveContract {
  contract_month: string;
  contract_code?: string;
  settlement_price: number;
  currency?: string;
  trading_date?: string;
  months_to_expiry?: number;
}

// Supported futures contracts (used by opa_get_futures + opa_get_futures_curve).
// Accepts canonical instrument slugs, contract codes, and legacy venue slugs.
// Every spelling maps to the instrument-generic API path.
// There is NO generic ?contract= route — paths are per-commodity slugs.
export const FUTURES_CONTRACTS = [
  // Crude
  "brent",
  "wti",
  "BZ",
  "CL",
  "ice-brent",
  "ice-wti",
  // Gasoil
  "gasoil",
  "G",
  "QS",
  "ice-gasoil",
  // Natural gas
  "NG",
  "natural-gas",
  // TTF gas
  "TTF",
  "ttf-gas",
  // LNG JKM
  "JKM",
  "lng-jkm",
  // Carbon
  "eu-carbon",
  "EUA",
  "eua-carbon",
  "UKA",
  "uk-carbon",
  // UK NBP gas and Irish SEM baseload power (settlement curves)
  "NBP",
  "nbp-gas",
  "ISEM",
  "irish-power",
] as const;

// Map every accepted contract code/alias to its canonical API slug.
export const FUTURES_CONTRACT_SLUGS: Record<
  (typeof FUTURES_CONTRACTS)[number],
  string
> = {
  brent: "brent",
  wti: "wti",
  BZ: "brent",
  CL: "wti",
  "ice-brent": "brent",
  "ice-wti": "wti",
  gasoil: "gasoil",
  G: "gasoil",
  QS: "gasoil",
  "ice-gasoil": "gasoil",
  NG: "natural-gas",
  "natural-gas": "natural-gas",
  TTF: "ttf-gas",
  "ttf-gas": "ttf-gas",
  JKM: "lng-jkm",
  "lng-jkm": "lng-jkm",
  "eu-carbon": "eu-carbon",
  EUA: "eu-carbon",
  "eua-carbon": "eu-carbon",
  UKA: "uk-carbon",
  "uk-carbon": "uk-carbon",
  NBP: "nbp-gas",
  "nbp-gas": "nbp-gas",
  ISEM: "irish-power",
  "irish-power": "irish-power",
};

export const FUTURES_CONTRACT_NAMES: Record<
  (typeof FUTURES_CONTRACTS)[number],
  string
> = {
  brent: "Brent Crude",
  wti: "WTI Crude",
  BZ: "Brent Crude",
  CL: "WTI Crude",
  "ice-brent": "Brent Crude",
  "ice-wti": "WTI Crude",
  gasoil: "Gasoil",
  G: "Gasoil",
  QS: "Gasoil",
  "ice-gasoil": "Gasoil",
  NG: "Natural Gas",
  "natural-gas": "Natural Gas",
  TTF: "European TTF Natural Gas",
  "ttf-gas": "European TTF Natural Gas",
  JKM: "LNG JKM (Asia)",
  "lng-jkm": "LNG JKM (Asia)",
  "eu-carbon": "EU Carbon Allowance (EUA)",
  EUA: "EU Carbon Allowance (EUA)",
  "eua-carbon": "EU Carbon Allowance (EUA)",
  UKA: "UK Carbon Allowance (UKA)",
  "uk-carbon": "UK Carbon Allowance (UKA)",
  NBP: "UK NBP Natural Gas",
  "nbp-gas": "UK NBP Natural Gas",
  ISEM: "Irish SEM Baseload Power",
  "irish-power": "Irish SEM Baseload Power",
};

// ---------------------------------------------------------------------------
// Settlement-curve families: UK NBP gas and Irish SEM baseload power.
//
// They have two routes only: GET /v1/futures/{slug}?date= (the whole curve for
// one trading date) and /historical?contract=&start_date=&end_date=. There is
// no /curve, and rows carry `contract` + `settlement`, not `contract_month` +
// `last_price`.
// ---------------------------------------------------------------------------

export const SETTLEMENT_CURVE_FAMILIES = ["nbp-gas", "irish-power"] as const;
export type SettlementCurveFamily = (typeof SETTLEMENT_CURVE_FAMILIES)[number];

export function isSettlementCurveFamily(
  slug: string,
): slug is SettlementCurveFamily {
  return (SETTLEMENT_CURVE_FAMILIES as readonly string[]).includes(slug);
}

export const SETTLEMENT_CURVE_NOTES: Record<SettlementCurveFamily, string> = {
  "nbp-gas":
    "Quarters, seasons and years are day-weighted averages derived from the monthly contracts, not exchange settlements.",
  "irish-power":
    "Thinly traded: a settlement may be an exchange estimate set on a day without trades.",
};

interface SettlementCurveContract {
  contract: string;
  period: string;
  delivery_start?: string;
  delivery_end?: string;
  settlement: number;
  derived?: boolean;
}

interface SettlementCurveData {
  unit?: string;
  note?: string;
  trade_date?: string;
  stale?: boolean;
  contracts?: SettlementCurveContract[];
}

interface SettlementHistoryData {
  unit?: string;
  note?: string;
  contract?: string;
  settlements?: Array<{ trade_date: string; settlement: number }>;
}

// ---------------------------------------------------------------------------
// Futures quote basis (#87)
//
// Every futures contract settles in the currency and unit fixed by its
// exchange contract specification — it is not market data and it does not
// vary by response. Rendering a TTF settlement as "$80.15" when the contract
// is EUR/MWh is a WRONG ANSWER, in the same class as returning the wrong
// commodity (#90), because no conversion happened: only the symbol changed.
//
// Currencies below were verified against production on 2026-09-13 via
// GET /v1/futures/{slug} -> front_month.currency:
//   brent USD · wti USD · gasoil USD · natural-gas USD · lng-jkm USD
//   ttf-gas EUR · eu-carbon EUR · uk-carbon GBP
//
// The response currency, where present, always wins over this table. The
// table is the fallback for GET /v1/futures/{slug}/curve, which returns no
// currency field at any level (also verified live the same day). It is NOT an
// FX table and no conversion is ever performed.
// ---------------------------------------------------------------------------

export interface FuturesQuoteBasis {
  currency: string;
  unit: string;
}

export const FUTURES_INSTRUMENT_QUOTE: Record<string, FuturesQuoteBasis> = {
  brent: { currency: "USD", unit: "bbl" },
  wti: { currency: "USD", unit: "bbl" },
  gasoil: { currency: "USD", unit: "tonne" },
  "natural-gas": { currency: "USD", unit: "MMBtu" },
  "ttf-gas": { currency: "EUR", unit: "MWh" },
  "lng-jkm": { currency: "USD", unit: "MMBtu" },
  "eu-carbon": { currency: "EUR", unit: "tonne CO2" },
  "uk-carbon": { currency: "GBP", unit: "tonne CO2" },
  "nbp-gas": { currency: "GBp", unit: "therm" },
  "irish-power": { currency: "EUR", unit: "MWh" },
};

/**
 * Symbol for a currency code. GBp is SUBDIVIDED sterling (pence) and is a
 * hundredth of GBP — rendering it with a pound sign overstates the price by
 * 100x, so it never gets one.
 */
function currencySymbol(currency: string): string {
  if (currency === "USD") return "$";
  if (currency === "EUR") return "\u20ac";
  if (currency === "GBP") return "\u00a3";
  return "";
}

/**
 * Render a futures price with the currency the API reported, falling back to
 * the instrument's contract specification. Never assumes USD; when neither
 * source knows the currency the bare number is returned with an explicit
 * note rather than an invented dollar sign.
 */
export function formatFuturesPrice(
  price: number,
  currency: string | undefined,
  basis: FuturesQuoteBasis | undefined,
): string {
  const code = currency ?? basis?.currency;
  const amount = price.toFixed(2);
  if (!code) return `${amount} (currency not reported by the API)`;
  const symbol = currencySymbol(code);
  if (code === "GBp") return `${amount} GBp (pence sterling)`;
  return symbol ? `${symbol}${amount}` : `${amount} ${code}`;
}

/** One-line statement of the quote basis, e.g. "EUR per MWh". */
export function describeQuoteBasis(
  currency: string | undefined,
  basis: FuturesQuoteBasis | undefined,
): string {
  const code = currency ?? basis?.currency;
  if (!code) return "Quoted in: currency not reported by the API";
  const unit = basis?.unit;
  return unit ? `Quoted in ${code} per ${unit}` : `Quoted in ${code}`;
}

// Shape of GET /v1/prices/marine-fuels/latest as served by the current API (verified
// live 2026-09-13). `prices[]` is a list of PORTS, each nesting its fuels. The
// pre-#120 formatter read a flat `{port, fuel_type, price, currency, unit}`
// record the endpoint has never sent, and threw on `price.toFixed`. Every field
// is optional here because the renderer must state an absence, not assume it.
interface MarineFuelQuote {
  code?: string;
  fuel_type?: string;
  fuel_name?: string;
  price?: number;
  formatted?: string;
  currency?: string;
  unit?: string;
  source?: string;
  timestamp?: string;
  quality_grade?: string;
  as_of?: string;
  collected_at?: string;
  synthetic?: boolean;
  stale?: boolean;
  age_days?: number;
}

interface MarineFuelPort {
  port_code?: string;
  port_name?: string;
  country?: string;
  region?: string;
  fuels?: MarineFuelQuote[];
}

interface MarineFuelsData {
  prices: MarineFuelPort[];
  filters?: { port?: string | null; fuel_type?: string | null };
}

/** Uppercase alphanumerics only: "mgo_05s", "MGO 0.5S" and "MGO05S" compare equal. */
function marineKey(value: unknown): string {
  return typeof value === "string"
    ? value.toUpperCase().replace(/[^A-Z0-9]/g, "")
    : "";
}

/**
 * Trade names for a fuel_type the API reports under another label. IFO380 is
 * the 380 cSt residual fuel the API reports as HFO_380 (ISO 8217 RMG380 in the
 * live `quality_grade`), and the name this tool advertised before #120.
 */
const MARINE_FUEL_ALIASES: Record<string, string> = { IFO380: "HFO380" };

function marinePortMatches(port: MarineFuelPort, wanted: string): boolean {
  const key = marineKey(wanted);
  return (
    key !== "" &&
    (marineKey(port.port_code) === key || marineKey(port.port_name) === key)
  );
}

function marineFuelMatches(fuel: MarineFuelQuote, wanted: string): boolean {
  const raw = marineKey(wanted);
  if (!raw) return false;
  const key = MARINE_FUEL_ALIASES[raw] ?? raw;
  const type = marineKey(fuel.fuel_type);
  // Exact type or code, or a family prefix: "MGO" is the API's MGO_05S.
  return (
    type === key ||
    marineKey(fuel.code) === key ||
    (type !== "" && type.startsWith(key))
  );
}

function marinePortLabel(port: MarineFuelPort): string {
  const name = reportedValue(port.port_name);
  const code = reportedValue(port.port_code);
  if (name === NOT_REPORTED && code === NOT_REPORTED) return NOT_REPORTED;
  if (name === NOT_REPORTED) return code;
  if (code === NOT_REPORTED) return name;
  return `${name} (${code})`;
}

function marineStaleCell(stale: unknown): string {
  if (stale === true) return "**yes**";
  if (stale === false) return "no";
  return NOT_REPORTED;
}

// Canonical latest path (#125). /v1/marine-fuels/latest is a deprecated alias
// in the API route policy. The API caps `limit` at 100 and defaults it to 50
// series rows; asking for the cap keeps a growing port list from truncating.
const MARINE_FUELS_LATEST_PATH = "/v1/prices/marine-fuels/latest?limit=100";

// Shapes of GET /v1/marine-ports and /v1/marine-ports/{code} (verified live
// 2026-10-15). Optional throughout: the renderer states an absence.
interface MarinePortSummary {
  code?: string;
  name?: string;
  country?: string;
  region?: string;
  major_port?: boolean;
  fuel_services?: string[];
  trading_hours?: string;
  timezone?: string;
  recent_prices?: MarineFuelQuote[];
}

/** Fuel series the API carries per port (Price::MARINE_FUEL_PREFIXES). */
const MARINE_FUEL_TYPES = ["VLSFO", "MGO_05S", "HFO_380", "HFO_180"] as const;

function yesNo(value: unknown): string {
  if (value === true) return "yes";
  if (value === false) return "no";
  return NOT_REPORTED;
}

function listCell(values: unknown): string {
  return Array.isArray(values) && values.length
    ? values.map((v) => reportedValue(v)).join(", ")
    : NOT_REPORTED;
}

/** The date part of an ISO timestamp, or NOT_REPORTED. */
function isoDate(value: unknown): string {
  const text = reportedValue(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : NOT_REPORTED;
}

// Shape of GET /v1/rig-counts/latest as served by the current API (verified
// live 2026-09-13). The pre-#115 formatter read oil/gas/total/date — four
// fields this envelope has never carried — so every line of the answer was
// rendered from an absent field while the API was returning a usable count
// (#115). There is no oil/gas split and no week-over-week delta on this
// endpoint; do not reintroduce either without a source that carries it.
interface RigCountData {
  code?: string;
  region?: string;
  count?: number;
  unit?: string;
  source?: string;
  observed_at?: string;
  source_date?: string;
  formatted_date?: string;
}

/**
 * Format the CURRENT live /v1/rig-counts/latest payload (#115). Exported for
 * tests. Every field goes through reportedValue, so an API rename shows up as
 * a stated absence rather than as `undefined` presented as data.
 */
export function formatRigCountData(data: RigCountData): string {
  const unit = typeof data.unit === "string" ? data.unit.trim() : "";
  const count = reportedValue(data.count, (v) =>
    typeof v === "number" ? v.toLocaleString() : String(v),
  );

  let text = `# US Rig Count (Baker Hughes)\n\n`;
  text += `- **Region**: ${reportedValue(data.region)}\n`;
  text += `- **Rig Count**: ${count}${count !== NOT_REPORTED && unit ? ` ${unit}` : ""}\n`;
  text += `- **As Of**: ${reportedValue(data.observed_at ?? data.source_date)}\n`;
  if (data.source !== undefined) {
    text += `- **Source**: ${reportedValue(data.source)}\n`;
  }
  text += `\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;
  return text;
}

// Shape of GET /v1/drilling/latest as served by the current API (verified
// live 2026-07-13). The pre-#31 shape (total_wells/active_rigs/
// region_breakdown/date) is no longer what the endpoint returns.
interface DrillingData {
  rig_counts?: Record<string, number>;
  frac_spread_count?: number;
  well_permits?: {
    last_30d?: number;
    by_state?: Record<string, number>;
  };
  duc_wells_total?: number;
  deltas?: Record<string, number>;
  last_updated?: string;
}

export const FUEL_SURCHARGE_MODES = ["auto", "ltl", "parcel"] as const;
export type FuelSurchargeMode = (typeof FUEL_SURCHARGE_MODES)[number];
type ResolvedFuelSurchargeMode = Exclude<FuelSurchargeMode, "auto">;

const PARCEL_FUEL_SURCHARGE_SLUGS = new Set(["ups", "fedex", "dhl"]);

export const FUEL_SURCHARGE_CARRIER_ALIASES: Record<string, string> = {
  odfl: "odfl",
  "old dominion": "odfl",
  "old dominion freight": "odfl",
  "old dominion freight line": "odfl",
  od: "odfl",
  saia: "saia",
  "saia ltl freight": "saia",
  estes: "estes",
  "estes express": "estes",
  "estes express lines": "estes",
  sefl: "southeastern-freight",
  southeastern: "southeastern-freight",
  "southeastern freight": "southeastern-freight",
  "southeastern freight lines": "southeastern-freight",
  "fedex freight": "fedex-freight",
  "federal express freight": "fedex-freight",
  "r+l": "rl-carriers",
  "r+l carriers": "rl-carriers",
  rl: "rl-carriers",
  "rl carriers": "rl-carriers",
  "abf freight": "abf",
  arcbest: "abf",
  "t force": "tforce",
  "t-force": "tforce",
  "tforce freight": "tforce",
  "xpo logistics": "xpo",
  "averitt express": "averitt",
  "dhl express": "dhl",
  "fed ex": "fedex",
  "federal express": "fedex",
};

interface FuelSurchargeEndpointOptions {
  carrier?: string;
  mode?: FuelSurchargeMode;
  service_level?: string;
  history?: boolean;
  per_page?: number;
}

interface FuelSurchargeEndpointResult {
  endpoint: string;
  resolvedMode: ResolvedFuelSurchargeMode;
  carrier?: string;
  serviceLevel?: string;
}

interface FuelSurchargeRate {
  carrier?: string;
  carrier_name?: string;
  mode?: string;
  service_level?: string;
  surcharge_percent?: number | string | null;
  effective_date?: string;
  doe_diesel_price?: number | string | null;
  diesel_band?: {
    min?: number | string | null;
    max?: number | string | null;
  } | null;
  source?: string;
  retrieved_at?: string;
}

interface FuelSurchargeCarrier extends FuelSurchargeRate {
  service_levels?: FuelSurchargeRate[];
}

interface FuelSurchargeData extends FuelSurchargeCarrier {
  carriers?: FuelSurchargeCarrier[];
  history?: FuelSurchargeRate[];
  meta?: {
    page?: number;
    per_page?: number;
    total_count?: number;
    total_pages?: number;
    [key: string]: unknown;
  };
}

function normalizeFuelSurchargeSlug(input?: string): string | undefined {
  const normalized = input?.trim().toLowerCase();
  if (!normalized) return undefined;

  const alias = FUEL_SURCHARGE_CARRIER_ALIASES[normalized];
  if (alias) return alias;

  return normalized
    .replace(/[^a-z0-9_\s-]/g, "")
    .replace(/[_\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function resolveCarrierSlug(input: string): string {
  return normalizeFuelSurchargeSlug(input) ?? "";
}

function normalizeFuelSurchargeServiceLevel(
  input?: string,
): string | undefined {
  const normalized = input?.trim().toLowerCase();
  if (!normalized) return undefined;

  return normalized
    .replace(/[^a-z0-9_\s-]/g, "")
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

function boundedFuelSurchargePerPage(perPage?: number): number {
  if (!Number.isFinite(perPage)) return 12;
  return Math.min(Math.max(Math.trunc(perPage as number), 1), 100);
}

/**
 * Map MCP fuel-surcharge args to the public API contract (#4790).
 * Auto mode treats UPS/FedEx/DHL as parcel carriers and all other slugs as LTL.
 */
export function fuelSurchargeEndpoint(
  opts: FuelSurchargeEndpointOptions = {},
): FuelSurchargeEndpointResult | { error: string } {
  const requestedMode = opts.mode ?? "auto";
  const carrier = normalizeFuelSurchargeSlug(opts.carrier);

  if (!carrier) {
    return requestedMode === "parcel"
      ? { endpoint: "/v1/fuel-surcharge/parcel", resolvedMode: "parcel" }
      : { endpoint: "/v1/fuel-surcharge", resolvedMode: "ltl" };
  }

  const resolvedMode: ResolvedFuelSurchargeMode =
    requestedMode === "auto"
      ? PARCEL_FUEL_SURCHARGE_SLUGS.has(carrier)
        ? "parcel"
        : "ltl"
      : requestedMode;

  const perPage = boundedFuelSurchargePerPage(opts.per_page);

  if (resolvedMode === "parcel") {
    const serviceLevel = normalizeFuelSurchargeServiceLevel(opts.service_level);
    const base = `/v1/fuel-surcharge/parcel/${encodeURIComponent(carrier)}`;

    if (opts.history) {
      if (!serviceLevel) {
        return {
          error:
            "Parcel fuel-surcharge history requires service_level (for example: ground, air, international_air_export). Call latest without service_level to list available service levels.",
        };
      }

      const params = new URLSearchParams({
        service_level: serviceLevel,
        per_page: String(perPage),
      });
      return {
        endpoint: `${base}/history?${params.toString()}`,
        resolvedMode,
        carrier,
        serviceLevel,
      };
    }

    if (serviceLevel) {
      const params = new URLSearchParams({ service_level: serviceLevel });
      return {
        endpoint: `${base}/latest?${params.toString()}`,
        resolvedMode,
        carrier,
        serviceLevel,
      };
    }

    return { endpoint: `${base}/latest`, resolvedMode, carrier };
  }

  const base = `/v1/fuel-surcharge/${encodeURIComponent(carrier)}`;
  return opts.history
    ? {
        endpoint: `${base}/history?per_page=${perPage}`,
        resolvedMode,
        carrier,
      }
    : { endpoint: `${base}/latest`, resolvedMode, carrier };
}

function fuelSurchargeCarrierLabel(rate: FuelSurchargeRate): string {
  if (rate.carrier_name && rate.carrier) {
    return `${rate.carrier_name} (${rate.carrier})`;
  }
  return rate.carrier_name || rate.carrier || "Carrier";
}

function fuelSurchargeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function formatFuelSurchargePercent(value: unknown): string {
  const percent = fuelSurchargeNumber(value);
  return percent === null ? "n/a" : `${percent.toFixed(2)}%`;
}

function formatFuelSurchargeMoney(value: unknown): string | null {
  const amount = fuelSurchargeNumber(value);
  return amount === null ? null : `$${amount.toFixed(3)}/gal`;
}

function formatFuelSurchargeBand(
  band: FuelSurchargeRate["diesel_band"],
): string | null {
  if (!band) return null;

  const min = fuelSurchargeNumber(band.min);
  const max = fuelSurchargeNumber(band.max);
  if (min === null && max === null) return null;
  if (min !== null && max !== null)
    return `$${min.toFixed(2)}-$${max.toFixed(2)} DOE band`;
  if (min !== null) return `$${min.toFixed(2)}+ DOE band`;
  return `up to $${max!.toFixed(2)} DOE band`;
}

function formatFuelSurchargeLine(rate: FuelSurchargeRate): string {
  const label = rate.service_level
    ? `${rate.service_level}`
    : fuelSurchargeCarrierLabel(rate);
  const parts = [
    `**${label}**: ${formatFuelSurchargePercent(rate.surcharge_percent)}`,
  ];

  if (rate.effective_date) parts.push(`effective ${rate.effective_date}`);

  const dieselPrice = formatFuelSurchargeMoney(rate.doe_diesel_price);
  if (dieselPrice) parts.push(`DOE diesel ${dieselPrice}`);

  const band = formatFuelSurchargeBand(rate.diesel_band);
  if (band) parts.push(band);

  if (rate.source) parts.push(`source ${rate.source}`);
  if (rate.retrieved_at) parts.push(`retrieved ${rate.retrieved_at}`);

  return `- ${parts.join(" · ")}`;
}

function formatFuelSurchargeCarrier(carrier: FuelSurchargeCarrier): string {
  if (carrier.service_levels?.length) {
    const lines = [`## ${fuelSurchargeCarrierLabel(carrier)}`];
    for (const rate of carrier.service_levels) {
      lines.push(
        formatFuelSurchargeLine({
          ...rate,
          carrier: rate.carrier ?? carrier.carrier,
          carrier_name: rate.carrier_name ?? carrier.carrier_name,
          mode: rate.mode ?? carrier.mode,
        }),
      );
    }
    return lines.join("\n");
  }

  return formatFuelSurchargeLine(carrier);
}

/**
 * Format fuel-surcharge API payloads for agent-readable output.
 * The output preserves effective/retrieved dates and source so staleness is
 * visible instead of implying the carrier schedule was updated today.
 */
export function formatFuelSurchargeData(
  data: FuelSurchargeData,
  opts: { mode?: ResolvedFuelSurchargeMode; history?: boolean } = {},
): string {
  const modeLabel = opts.mode === "parcel" ? "Parcel" : "LTL";

  if (data.carriers?.length) {
    const sections = [`# ${modeLabel} Fuel Surcharges\n`];
    for (const carrier of data.carriers) {
      sections.push(formatFuelSurchargeCarrier(carrier), "");
    }
    sections.push("_Data from [OilPriceAPI](https://oilpriceapi.com)_");
    return sections.join("\n");
  }

  if (data.history?.length) {
    const first = data.history[0];
    const sections = [
      `# ${modeLabel} Fuel Surcharge History - ${fuelSurchargeCarrierLabel(first)}\n`,
    ];
    for (const rate of data.history) {
      sections.push(formatFuelSurchargeLine(rate));
    }
    if (data.meta) {
      const total =
        typeof data.meta.total_count === "number"
          ? ` of ${data.meta.total_count}`
          : "";
      sections.push(
        "",
        `_Page ${data.meta.page ?? 1}${data.meta.total_pages ? ` of ${data.meta.total_pages}` : ""}; showing ${data.history.length}${total} rows._`,
      );
    }
    sections.push("", "_Data from [OilPriceAPI](https://oilpriceapi.com)_");
    return sections.join("\n");
  }

  if (data.service_levels?.length) {
    return [
      `# ${modeLabel} Fuel Surcharge - ${fuelSurchargeCarrierLabel(data)}\n`,
      formatFuelSurchargeCarrier(data),
      "",
      "_Data from [OilPriceAPI](https://oilpriceapi.com)_",
    ].join("\n");
  }

  return [
    `# ${modeLabel} Fuel Surcharge - ${fuelSurchargeCarrierLabel(data)}\n`,
    formatFuelSurchargeLine(data),
    "",
    "_Data from [OilPriceAPI](https://oilpriceapi.com)_",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Create server instance
// ---------------------------------------------------------------------------

export const SERVER_INSTRUCTIONS =
  "Use opa_get_product_facts or the oilpriceapi://product-facts resource " +
  "for questions about OilPriceAPI product scope, offers, pricing links, " +
  "freshness, catalog access, authentication, installation, or data rights. " +
  "Do not infer a universal refresh cadence, catalog count, entitlement, " +
  "redistribution right, or execution-feed latency.";

const server = new McpServer(
  {
    name: "oilpriceapi",
    version: MCP_VERSION,
  },
  {
    instructions: SERVER_INSTRUCTIONS,
  },
);

// Instrument every registered tool in one place so new tools cannot silently
// bypass attribution or privacy-safe hit/miss telemetry.
const rawRegisterTool = server.registerTool.bind(server);
server.registerTool = ((
  name: string,
  config: unknown,
  callback: (args: unknown, extra: unknown) => unknown,
) =>
  rawRegisterTool(
    name,
    config as never,
    ((args: unknown, extra: unknown) =>
      withToolTelemetry(
        name,
        args,
        () => callback(args, extra),
        undefined,
        // The MCP SDK hands handlers the host's cancellation signal. Parking
        // it on the tool-call context means every request helper honours it
        // without threading a parameter through every handler (#84).
        (extra as { signal?: AbortSignal } | undefined)?.signal,
      )) as never,
  )) as typeof server.registerTool;

export const productFactsProvider = new ProductFactsProvider({
  url: API_BASE + "/product-facts.json",
  fetchImpl: (input, init) => fetch(input, init),
  requestHeaders: clientAttributionHeaders(),
});

// ---------------------------------------------------------------------------
// Tool annotation presets (MCP ToolAnnotations behavior hints).
//
// - Read tools only fetch data from the external OilPriceAPI service:
//   readOnlyHint (no environment changes) + openWorldHint (external API).
// - Create tools add an alert/subscription on the user's account: not
//   read-only, not destructive, not idempotent (repeat calls create
//   duplicates).
// - Delete tools remove an alert/subscription: destructive, but idempotent
//   (deleting the same id again has no further effect).
// ---------------------------------------------------------------------------

export const READ_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  openWorldHint: true,
} as const;

export const CREATE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export const DELETE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a natural language commodity name to its API code.
 * Returns null if no match found — callers should return an actionable error.
 */
export function resolveCommodityCode(input: string): string | null {
  const normalized = input.toLowerCase().trim();

  // Check if it's already a valid code
  if (
    COMMODITY_CODES.includes(
      normalized.toUpperCase() as (typeof COMMODITY_CODES)[number],
    )
  ) {
    return normalized.toUpperCase();
  }

  // Try exact alias mapping
  const mapped = COMMODITY_ALIASES[normalized];
  if (mapped) {
    return mapped;
  }

  // Code-shaped input passes THROUGH to the API (#8437).
  //
  // COMMODITY_CODES is a hardcoded 27-entry list; the live catalog is ~604.
  // Anything outside the 27 fell to the substring loop below and was matched
  // onto an unrelated commodity, or refused without the API ever being called.
  //
  // The substitutions were silent and wrong. Measured 2026-09-13 against the
  // real module:
  //
  //   NATURAL_GAS_WAHA          -> NATURAL_GAS_USD
  //   RBOB_GASOLINE_USD         -> NATURAL_GAS_USD
  //   NATURAL_GAS_TTF_SPOT_EUR  -> NATURAL_GAS_USD
  //   SINGAPORE_GASOIL_USD      -> NATURAL_GAS_USD
  //
  // Waha is a Permian hub that trades at a deep basis discount to Henry Hub and
  // has settled NEGATIVE; TTF is European gas in EUR/MWh. These are different
  // instruments in different currencies and units, returned with isError:false.
  // An AI agent cannot detect the substitution and will report the number as
  // fact.
  //
  // A real code now passes through to the API, which owns the catalog, a large
  // alias table and a suggestion engine ("did you mean WTI_CRUDE_USD"). The MCP
  // inherits all of it, including future aliases, with no npm release.
  //
  // Deliberately BEFORE the fuzzy loop: a real code must never be fuzzy-matched
  // onto a different commodity. A refusal is recoverable; a wrong number is not.
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(normalized)) {
    return normalized.toUpperCase();
  }

  // Not an alias: the fuzzy loop would match a bare "day ahead" onto NBP.
  if (/\bnbp\b/.test(normalized) && /\bday[ -]ahead\b/.test(normalized)) {
    return "NATURAL_GAS_NBP_DAY_AHEAD_GBP";
  }

  // Fuzzy match — natural language only ("brent crude oil price" -> "brent
  // crude"). Code-shaped input can no longer reach this loop.
  for (const [alias, code] of Object.entries(COMMODITY_ALIASES)) {
    if (normalized.includes(alias) || alias.includes(normalized)) {
      return code;
    }
  }

  // No match found
  return null;
}

/**
 * Find the closest matching alias for an unrecognized input.
 */
function suggestCommodities(input: string): string[] {
  const normalized = input.toLowerCase().trim();
  const suggestions: Array<{ alias: string; code: string; score: number }> = [];

  for (const [alias, code] of Object.entries(COMMODITY_ALIASES)) {
    let score = 0;
    const words = normalized.split(/\s+/);
    for (const word of words) {
      if (alias.includes(word) || word.includes(alias)) {
        score += word.length;
      }
    }
    if (score > 0) {
      suggestions.push({ alias, code, score });
    }
  }

  // Deduplicate by code and return top 3
  const seen = new Set<string>();
  return suggestions
    .sort((a, b) => b.score - a.score)
    .filter((s) => {
      if (seen.has(s.code)) return false;
      seen.add(s.code);
      return true;
    })
    .slice(0, 3)
    .map((s) => `'${s.alias}' (${s.code})`);
}

/**
 * Build an error tool result with isError flag so LLMs can distinguish
 * errors from data.
 */
function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

/**
 * Build a success tool result.
 */
function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
  };
}

/**
 * Handle commodity resolution with helpful error on no match.
 */
function resolveOrError(
  input: string,
): { code: string } | { error: ReturnType<typeof errorResult> } {
  const code = resolveCommodityCode(input);
  if (code) return { code };

  const suggestions = suggestCommodities(input);
  let msg = `Commodity '${input}' not recognized.`;
  if (suggestions.length > 0) {
    msg += ` Did you mean: ${suggestions.join(", ")}?`;
  }
  msg += " Use opa_list_commodities to see all available codes.";
  return { error: errorResult(msg) };
}

// ---------------------------------------------------------------------------
// Absent-field guards (#105)
//
// An MCP tool result is read by an agent that will relay it to a human as
// fact. A field the API did not send must therefore never reach the transcript
// as `undefined`, as `Invalid Date`, or silently replaced by a plausible
// substitute. An answer that states its own gap is recoverable; a confident
// wrong one is not.
// ---------------------------------------------------------------------------

/** The single marker every renderer uses for a field the API did not send. */
export const NOT_REPORTED = "not reported";

/**
 * Render a scalar that came straight off an API payload. Returns NOT_REPORTED
 * for null/undefined/empty rather than letting template interpolation print
 * "undefined" or "null" where a value belongs.
 */
export function reportedValue(
  value: unknown,
  format?: (v: string | number) => string,
): string {
  if (value === null || value === undefined) return NOT_REPORTED;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return NOT_REPORTED;
    return format ? format(value) : String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return NOT_REPORTED;
    return format ? format(trimmed) : trimmed;
  }
  return NOT_REPORTED;
}

/**
 * Format an API timestamp as a UTC display string, or state the gap. Never
 * returns "Invalid Date": source-timestamping is the product's core claim, so
 * a timestamp we cannot parse is reported as unparseable WITH the raw value,
 * which is what makes the problem diagnosable upstream.
 */
export function formatUtcTimestamp(raw: unknown): string {
  if (raw === null || raw === undefined || raw === "") return NOT_REPORTED;
  const date = new Date(raw as string | number);
  if (Number.isNaN(date.getTime())) {
    return `unparseable timestamp from the API (\`${String(raw)}\`)`;
  }
  return `${date.toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  })} UTC`;
}

/**
 * Format a price for display
 */
export function formatPrice(data: PriceData): string {
  const info = COMMODITY_INFO[data.code] || { name: data.code, unit: "unit" };

  let result = `**${info.name}**: ${formatQuote(
    data.price,
    data.currency,
    data.unit,
    info.unit,
  )}`;

  if (data.change_24h !== undefined && data.change_24h_percent !== undefined) {
    const sign = data.change_24h_percent >= 0 ? "+" : "-";
    const absPct = Math.abs(data.change_24h_percent).toFixed(2);
    result += `\n- 24h Change: ${formatQuoteDelta(
      data.change_24h,
      data.currency,
    )} (${sign}${absPct}%)`;
  }

  const timestamp = data.updated_at || data.created_at;
  if (timestamp) {
    result += `\n- Updated: ${formatUtcTimestamp(timestamp)}`;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Tier-limit gate errors (#17)
//
// When the API answers 402/403 (immediately) or 429 (after retries are
// exhausted), we throw an ApiGateError whose message contains the API's own
// limit/feature-gate detail plus an upgrade link. The MCP SDK converts a
// thrown error from a tool handler into an isError tool result carrying
// error.message, so centralizing here gives EVERY read tool the nudge without
// per-tool edits.
// ---------------------------------------------------------------------------

export const HEADER_BILLING_STATUS = "X-OilPriceAPI-Billing-Status";
export const HEADER_BILLING_ACTION = "X-OilPriceAPI-Billing-Action";

const BENIGN_BILLING_STATUSES = new Set(["active", "ok", "healthy", "none"]);

export interface BillingNotice {
  status: string | null;
  action: string | null;
}

export function extractBillingNotice(
  headers?: HeaderSource | null,
): BillingNotice | null {
  if (!headers) return null;
  const status = headerValue(headers, HEADER_BILLING_STATUS)?.trim() || null;
  const action = headerValue(headers, HEADER_BILLING_ACTION)?.trim() || null;
  if (!status && !action) return null;
  if (!action && status && BENIGN_BILLING_STATUSES.has(status.toLowerCase())) {
    return null;
  }
  return { status, action };
}

export function formatBillingNotice(
  notice: BillingNotice | null | undefined,
): string {
  if (!notice || (!notice.status && !notice.action)) return "";
  if (notice.status && notice.action) {
    return `⚠ Billing status (${notice.status}): ${notice.action}`;
  }
  if (notice.status) {
    return `⚠ Billing status: ${notice.status}`;
  }
  return `⚠ Billing action: ${notice.action}`;
}

export class ApiGateError extends Error {
  status: number;
  upgradeUrl?: string;
  checkoutUrl?: string;
  creditPackCheckoutUrl?: string;
  billingNotice?: BillingNotice | null;

  constructor(
    status: number,
    message: string,
    upgradeUrl?: string,
    extra?: {
      checkoutUrl?: string;
      creditPackCheckoutUrl?: string;
      billingNotice?: BillingNotice | null;
    },
  ) {
    super(message);
    this.name = "ApiGateError";
    this.status = status;
    this.upgradeUrl = upgradeUrl;
    this.checkoutUrl = extra?.checkoutUrl;
    this.creditPackCheckoutUrl = extra?.creditPackCheckoutUrl;
    this.billingNotice = extra?.billingNotice ?? null;
  }
}

function safeOilPriceApiUrl(candidate: unknown): string | undefined {
  if (typeof candidate !== "string" || candidate.length > 500) return undefined;
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol === "https:" &&
      (parsed.hostname === "www.oilpriceapi.com" ||
        parsed.hostname === "oilpriceapi.com")
    ) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safeCheckoutUrl(candidate: unknown): string | undefined {
  if (typeof candidate !== "string" || candidate.length > 2048) return undefined;
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol === "https:" &&
      (parsed.hostname === "www.oilpriceapi.com" ||
        parsed.hostname === "oilpriceapi.com" ||
        parsed.hostname === "api.oilpriceapi.com" ||
        parsed.hostname === "checkout.stripe.com" ||
        parsed.hostname === "buy.stripe.com")
    ) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface ExtractedCheckoutUrls {
  upgradeUrl?: string;
  checkoutUrl?: string;
  creditPackCheckoutUrl?: string;
}

function extractCheckoutUrlsFromText(text: string): ExtractedCheckoutUrls {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const asRecord = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    const recommended = asRecord(obj.recommended_plan);
    const upgrade = asRecord(obj.upgrade);
    const agentPlan = asRecord(upgrade?.agent_plan);
    const creditPack = asRecord(obj.credit_pack);
    const recovery = asRecord(obj.recovery);
    const nestedError = asRecord(obj.error);

    const checkoutUrl =
      safeCheckoutUrl(obj.checkout_url) ??
      safeCheckoutUrl(recommended?.checkout_url) ??
      safeCheckoutUrl(upgrade?.checkout_url) ??
      safeCheckoutUrl(recovery?.checkout_url) ??
      safeCheckoutUrl(nestedError?.checkout_url);

    const creditPackCheckoutUrl =
      safeCheckoutUrl(obj.credit_pack_checkout_url) ??
      safeCheckoutUrl(recommended?.credit_pack_checkout_url) ??
      safeCheckoutUrl(upgrade?.credit_pack_checkout_url) ??
      safeCheckoutUrl(creditPack?.checkout_url) ??
      safeCheckoutUrl(recovery?.credit_pack_checkout_url) ??
      safeCheckoutUrl(nestedError?.credit_pack_checkout_url);

    const upgradeUrl =
      safeOilPriceApiUrl(agentPlan?.upgrade_url) ??
      safeOilPriceApiUrl(recommended?.checkout_url) ??
      safeOilPriceApiUrl(obj.upgrade_url) ??
      safeOilPriceApiUrl(upgrade?.url) ??
      checkoutUrl;

    return { upgradeUrl, checkoutUrl, creditPackCheckoutUrl };
  } catch {
    return {};
  }
}

function formatCheckoutSuffix(urls: ExtractedCheckoutUrls): string {
  const primary = urls.upgradeUrl ?? urls.checkoutUrl ?? UPGRADE_URL;
  const parts = [`Upgrade: ${primary}`];
  if (urls.checkoutUrl && urls.checkoutUrl !== primary) {
    parts.push(`Checkout: ${urls.checkoutUrl}`);
  }
  if (urls.creditPackCheckoutUrl) {
    parts.push(`One-time $9 credit pack: ${urls.creditPackCheckoutUrl}`);
  }
  return `${parts.join(" | ")} — compare plans with the opa_get_plans tool; check current usage with opa_get_account_status.`;
}

/** Extract the API's own error/limit message from a response body, if any. */
async function extractErrorDetail(response: Response): Promise<string> {
  try {
    if (typeof response.text !== "function") return "";
    const text = await response.text();
    if (!text) return "";
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      if (typeof obj.message === "string") return obj.message;
      if (typeof obj.error === "string") return obj.error;
      // The API's current error envelope is nested: {"error":{"code":...,
      // "message":"SPR storage data not available","status":404}}. Reading
      // only the top level dropped every one of these messages on the floor
      // (#93), which is how a 404 reached the user as an entitlement hint.
      if (obj.error && typeof obj.error === "object") {
        const nested = obj.error as Record<string, unknown>;
        if (typeof nested.message === "string") return nested.message;
        if (typeof nested.code === "string") return nested.code;
      }
      // JSend "fail" envelope: {"status":"fail","data":{"error":...,
      // "message":...}}. /v1/prices/historical answers every 400 this way
      // (verified live 2026-10-15), and without this the refusal reached the
      // caller as a bare "HTTP 400" (#123).
      if (obj.data && typeof obj.data === "object") {
        const data = obj.data as Record<string, unknown>;
        if (typeof data.message === "string") return data.message;
        if (typeof data.error === "string") return data.error;
      }
      if (obj.errors) return JSON.stringify(obj.errors);
      return "";
    } catch {
      return text.slice(0, 200);
    }
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Retry policy (#86)
//
// Two rules, both about not wasting the caller's time inside an MCP session:
//
//   1. A retry budget. No single backoff may exceed MAX_RETRY_DELAY_MS,
//      whatever Retry-After asks for. A tool call that sleeps for hours is
//      never the right answer — the agent just hangs.
//   2. Durable quota exhaustion is not retried at all. A monthly/daily/trial
//      window does not reopen inside a retry budget, so re-sending the request
//      three more times cannot succeed; it only delays the error the caller
//      needs to see and spends three more requests doing it.
// ---------------------------------------------------------------------------

/** Longest any single backoff may be. Also the durable/transient threshold. */
export const MAX_RETRY_DELAY_MS = 60_000;

/**
 * Parse Retry-After per RFC 9110: either delay-seconds or an HTTP-date.
 * Returns the FULL requested delay in ms (unclamped, for classification), or
 * null when absent or unparseable.
 *
 * parseInt() alone returned NaN for the HTTP-date form and passed negatives
 * straight through. Math.min(NaN, 60) is NaN and setTimeout(fn, NaN) fires in
 * 1ms ("TimeoutNaNWarning: NaN is not a number. Timeout duration was set to
 * 1."), as does a negative delay — so a legal header silently removed the
 * backoff entirely and the server was hit four times in a row.
 */
export function parseRetryAfterMs(
  raw: string | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/** Backoff for one attempt, always finite, positive and within the budget. */
export function boundedRetryDelayMs(
  retryAfterMs: number | null,
  attempt: number,
): number {
  const base =
    retryAfterMs !== null && retryAfterMs > 0
      ? retryAfterMs
      : Math.pow(2, attempt) * 1000;
  return Math.min(Math.max(base, 1000), MAX_RETRY_DELAY_MS);
}

// ---------------------------------------------------------------------------
// Classifying a 429 (#101)
//
// #96 matched a regex against the raw response body. The API's
// enforcement_check_failed 429 says "We couldn't safely verify your current
// QUOTA. Retry shortly" — the word "quota" matched, so an explicitly
// retryable operational failure was thrown after a single fetch and answered
// with "the plan's request limit was hit ... Upgrade". The customer had hit
// nothing. The comment directly above that renderer in oilpriceapi-api says
// so verbatim (base_controller.rb:1337-1339):
//
//   "Enforcement lookup failures are operational failures, not customer
//    exhaustion."
//
// The API publishes a machine-readable signal for exactly this decision, on
// every rate-limit rejection (base_controller.rb:1893-1895, :1979-2013):
//
//   X-RateLimit-State:  exhausted | unavailable | <entitlement state>
//   X-RateLimit-Window: monthly_counter | daily_counter | trial_counter
//                     | hourly_circuit_breaker | enforcement_check
//
// State alone is not enough — the hourly circuit breaker also reports
// "exhausted" — so BOTH are required, exactly as the node SDK does
// (oilpriceapi-node src/client.ts:59-113).
// ---------------------------------------------------------------------------

/** Counter windows whose allowance does not come back within a retry budget. */
const DURABLE_QUOTA_WINDOWS = new Set([
  "daily_counter",
  "monthly_counter",
  "trial_counter",
]);

/**
 * Structured body fields, used only when the headers are missing. These are
 * enum-valued fields the API sets, never prose: `block_reason` and
 * `error_code` from base_controller.rb:1454-1473 and :1899-1901. The degraded
 * rescue path (base_controller.rb:1804-1810) renders a body with no header
 * contract, which is the case this covers.
 */
const DURABLE_BLOCK_REASONS = new Set([
  "request_limit_exceeded",
  "trial_limit_exceeded",
]);
const DURABLE_ERROR_CODES = new Set([
  "MONTHLY_QUOTA_EXCEEDED",
  "TRIAL_LIMIT_EXCEEDED",
  "TRIAL_EXPIRED",
  "EMAIL_CONFIRMATION_REQUIRED",
  "RATE_LIMIT_EXCEEDED",
  "PAYMENT_REQUIRED",
]);
const TRANSIENT_BLOCK_REASONS = new Set([
  "enforcement_check_failed",
  "hourly_circuit_breaker",
]);
const TRANSIENT_ERROR_CODES = new Set([
  "RATE_LIMIT_CHECK_FAILED",
  "HOURLY_CIRCUIT_BREAKER_EXCEEDED",
]);

export type RateLimitClassification = {
  /** "durable_quota" only when the allowance itself is gone. */
  kind: "durable_quota" | "transient";
  /** X-RateLimit-Window, lowercased, or null. */
  window: string | null;
  /** X-RateLimit-State, lowercased, or null. */
  state: string | null;
  /** block_reason from the body, or null. */
  blockReason: string | null;
};

/** Minimal shape of whatever carries the response headers. */
type HeaderSource =
  { get(name: string): string | null } | Record<string, string>;

function headerValue(source: HeaderSource, name: string): string | null {
  if (source && typeof (source as { get?: unknown }).get === "function") {
    const raw = (source as { get(n: string): string | null }).get(name);
    return raw === null || raw === undefined ? null : String(raw);
  }
  const bag = source as Record<string, string>;
  if (!bag) return null;
  const hit = Object.keys(bag).find(
    (key) => key.toLowerCase() === name.toLowerCase(),
  );
  return hit === undefined ? null : String(bag[hit]);
}

function normalize(value: string | null): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

/** Pull `block_reason` / `error_code` out of the body, guarded. */
function structuredReason(body: string): {
  blockReason: string | null;
  errorCode: string | null;
} {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return { blockReason: null, errorCode: null };
    }
    const nested =
      parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>)
        : {};
    const pick = (key: string): string | null => {
      const value = parsed[key] ?? nested[key];
      return typeof value === "string" && value.trim() ? value.trim() : null;
    };
    return {
      blockReason: pick("block_reason"),
      errorCode: pick("error_code")?.toUpperCase() ?? null,
    };
  } catch {
    return { blockReason: null, errorCode: null };
  }
}

/**
 * Decide whether a 429 means the allowance is gone.
 *
 * Fails OPEN: an absent or unrecognised signal is "transient", so an unknown
 * state can never turn a retryable burst into a hard failure — and can never
 * turn one into an upgrade pitch.
 */
export function classifyRateLimit(
  headers: HeaderSource,
  body: string,
): RateLimitClassification {
  const window = normalize(headerValue(headers, "X-RateLimit-Window"));
  const state = normalize(headerValue(headers, "X-RateLimit-State"));
  const { blockReason, errorCode } = structuredReason(body);
  const base = { window, state, blockReason };

  // An explicitly non-exhaustion condition wins over everything. The hourly
  // circuit breaker reports state "exhausted" and is still not a quota.
  if (
    (blockReason && TRANSIENT_BLOCK_REASONS.has(blockReason)) ||
    (errorCode && TRANSIENT_ERROR_CODES.has(errorCode)) ||
    (window && !DURABLE_QUOTA_WINDOWS.has(window))
  ) {
    return { ...base, kind: "transient" };
  }

  if (state === "exhausted" && window && DURABLE_QUOTA_WINDOWS.has(window)) {
    return { ...base, kind: "durable_quota" };
  }

  // No usable header contract — fall back to the body's enum fields.
  if (
    (blockReason && DURABLE_BLOCK_REASONS.has(blockReason)) ||
    (errorCode && DURABLE_ERROR_CODES.has(errorCode))
  ) {
    return { ...base, kind: "durable_quota" };
  }

  return { ...base, kind: "transient" };
}

/**
 * Build the error for a 429 that is NOT durable quota exhaustion.
 *
 * Carries no upgrade copy: the caller has not run out of anything, and for
 * enforcement_check_failed the API's own `recovery.action` is "retry". Telling
 * them to buy more of an allowance they still have is the defect (#101).
 */
/**
 * Name a non-durable 429 for what the API said it is. Shared by the read path
 * (#101) and the authenticated alert/subscription path (#109) so both describe
 * the same condition the same way.
 */
export function rateLimitLabel(
  classification: RateLimitClassification,
): string {
  if (
    classification.window === "enforcement_check" ||
    classification.blockReason === "enforcement_check_failed"
  ) {
    return "Rate limit check unavailable (HTTP 429) — the API could not verify this account's allowance. This is a server-side check failure, not a plan limit";
  }
  if (
    classification.window === "hourly_circuit_breaker" ||
    classification.blockReason === "hourly_circuit_breaker"
  ) {
    return "Hourly safety limit (HTTP 429) — this is a short-window burst guard, not a plan quota, and a larger plan does not lift it";
  }
  return "Rate limit exceeded (HTTP 429) — the API asked for a slower request rate";
}

function buildRateLimitError(
  classification: RateLimitClassification,
  detail: string,
  retryAfterMs: number | null,
  attempts: number,
): ApiGateError {
  const label = rateLimitLabel(classification);
  const retried =
    attempts > 1 ? ` Retried ${attempts} times without success.` : "";
  return new ApiGateError(
    429,
    `${label}${detail ? `: ${detail}` : "."}${resetHint(retryAfterMs)}${retried} Retry shortly; check current usage with opa_get_account_status.`,
  );
}

/** Human reset hint for a durable limit, e.g. "resets in about 8h 47m". */
function resetHint(retryAfterMs: number | null): string {
  if (retryAfterMs === null || retryAfterMs <= 0) return "";
  const totalMinutes = Math.round(retryAfterMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const span =
    hours > 0 ? `${hours}h ${minutes}m` : `${Math.max(totalMinutes, 1)}m`;
  return ` The limit resets in about ${span} (server Retry-After).`;
}

/** Read a response body once, tolerating mocks without text(). */
async function readBodyText(response: Response): Promise<string> {
  try {
    if (typeof response.text !== "function") return "";
    return (await response.text()) ?? "";
  } catch {
    return "";
  }
}

/**
 * buildGateError() consumes the body, so hand it a shim carrying the text we
 * already read. It touches `status`, `text()`, and `headers`.
 */
function replayResponse(
  status: number,
  body: string,
  headers?: HeaderSource,
): Response {
  return { status, headers, text: async () => body } as unknown as Response;
}

/** Build the standard 402/403/429 gate error with the upgrade nudge. */
async function buildGateError(response: Response): Promise<ApiGateError> {
  const rawBody =
    typeof response.text === "function"
      ? await response.text().catch(() => "")
      : "";
  const detail = rawBody
    ? await extractErrorDetail(new Response(rawBody, { status: response.status }))
    : "";
  const urls =
    response.status === 402 ||
    response.status === 403 ||
    response.status === 429
      ? extractCheckoutUrlsFromText(rawBody)
      : {};
  const billingNotice = extractBillingNotice(response.headers);
  const billingSuffix = billingNotice
    ? ` ${formatBillingNotice(billingNotice)}`
    : "";
  const label =
    response.status === 402
      ? "Payment required (HTTP 402) — this data is not included in the current plan"
      : response.status === 403
        ? "Access denied (HTTP 403) — this feature is gated to a higher plan"
        : "Rate limit exceeded (HTTP 429) — the plan's request limit was hit";
  return new ApiGateError(
    response.status,
    `${label}${detail ? `: ${detail}` : "."} ${formatCheckoutSuffix(urls)}${billingSuffix}`,
    urls.upgradeUrl,
    {
      checkoutUrl: urls.checkoutUrl,
      creditPackCheckoutUrl: urls.creditPackCheckoutUrl,
      billingNotice,
    },
  );
}

// ---------------------------------------------------------------------------
// Request deadlines and cancellation (#84)
//
// Nothing in the tool path bounded its fetch: a stalled upstream held a tool
// call open forever from the application's side, hanging the agent with no way
// out. src/doctor.ts and src/productFacts.ts already had a bounded-request
// pattern; this is the same idea, shared, and extended two ways —
//
//   - the signal stays live across the BODY read, not just until headers, so
//     a response that opens and then stalls is still cut off;
//   - it composes with the MCP host's own cancellation signal, so a user who
//     interrupts the agent actually stops the outbound request.
// ---------------------------------------------------------------------------

/** Wall-clock budget for one tool's API work, including retries and backoff. */
export const REQUEST_DEADLINE_MS = 30_000;

/** Thrown when a request is cut off by the deadline or by host cancellation. */
export class ApiTimeoutError extends Error {
  /**
   * Which of the two cut it off. Callers assembling a multi-part answer may
   * degrade gracefully on "timeout" (one leg is missing, say so) but must NOT
   * on "cancelled" — the caller has gone away and wants no answer at all.
   */
  reason: "timeout" | "cancelled";

  constructor(message: string, reason: "timeout" | "cancelled") {
    super(message);
    this.name = "ApiTimeoutError";
    this.reason = reason;
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

interface RequestDeadline {
  signal: AbortSignal;
  /** The budget this deadline was started with, for the timeout message. */
  budgetMs: number;
  /** True once the budget elapsed (as opposed to the host cancelling). */
  timedOut: () => boolean;
  /** Clears the timer and detaches listeners. Always call it. */
  release: () => void;
}

/**
 * A deadline that also honours the current tool call's host signal. The
 * returned signal aborts on whichever happens first.
 */
function startRequestDeadline(
  budgetMs: number = REQUEST_DEADLINE_MS,
): RequestDeadline {
  const controller = new AbortController();
  let expired = false;

  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, budgetMs);
  // Never keep the process alive just for a pending deadline.
  (timer as unknown as { unref?: () => void }).unref?.();

  const host = currentToolAbortSignal();
  const onHostAbort = () => controller.abort();
  if (host) {
    if (host.aborted) controller.abort();
    else host.addEventListener("abort", onHostAbort, { once: true });
  }

  return {
    signal: controller.signal,
    budgetMs,
    timedOut: () => expired,
    release: () => {
      clearTimeout(timer);
      host?.removeEventListener("abort", onHostAbort);
    },
  };
}

/** Message for a cut-off request: says which cause, and what to do next. */
function deadlineError(deadline: RequestDeadline, endpoint: string): Error {
  return deadline.timedOut()
    ? new ApiTimeoutError(
        `The request to ${endpoint} timed out after ${Math.round(deadline.budgetMs / 1000)}s. The API did not respond in time — this is not a plan or permission problem. Retry in a moment; if it persists, check https://status.oilpriceapi.com.`,
        "timeout",
      )
    : new ApiTimeoutError(
        `The request to ${endpoint} was cancelled before it completed.`,
        "cancelled",
      );
}

/** Sleep that wakes early if the deadline or the host cancels. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Make API request to OilPriceAPI with retry and exponential backoff.
 *
 * Throws ApiGateError on 402/403 (immediately) and 429 (after retries are
 * exhausted) so tier-limit gates surface the exact limit + upgrade link (#17).
 * Returns null on other failures (401, 404, 5xx exhausted, network).
 */
/**
 * Why a request did not return data. `status` is the HTTP status (0 on a
 * transport failure) and `detail` is the API's own error message when it sent
 * one. Tools need this to report the REAL cause instead of guessing (#93).
 */
export interface ApiRequestOutcome<T> {
  data: T | null;
  status: number;
  detail: string;
  /**
   * Response headers of a successful (or failed) request. Pagination totals on
   * some endpoints (X-Total, X-Total-Pages on /v1/prices/historical), Ed25519
   * signature headers, and proactive billing notices travel in headers.
   */
  headers?: { get(name: string): string | null };
  /** Exact raw wire bytes when a response carries X-OilPriceAPI-Signature. */
  rawBytes?: Buffer;
  /** Proactive billing notice extracted from X-OilPriceAPI-Billing-* headers. */
  billingNotice?: BillingNotice | null;
}

export async function makeApiRequest<T>(
  endpoint: string,
  fetchFn: typeof fetch = fetch,
): Promise<T | null> {
  return (await requestApi<T>(endpoint, fetchFn)).data;
}

/**
 * The full-fidelity form of {@link makeApiRequest}: identical request, retry
 * and 402/403/429 gate behaviour, but returns WHY it failed rather than a bare
 * null. `makeApiRequest` is a thin wrapper so existing callers are unchanged.
 */
export interface RequestApiOptions {
  /**
   * Wall-clock budget for this request, retries included. Defaults to the
   * tool deadline. A tool that can answer without one leg bounds that leg
   * shorter so it cannot consume the whole deadline (#121).
   */
  budgetMs?: number;
  /**
   * Retry a 5xx. Default true. Set false for a leg whose 5xx is known to
   * arrive at the server's own timeout: a retry cannot succeed and only
   * doubles the wait (#121).
   */
  retryServerErrors?: boolean;
}

export async function requestApi<T>(
  endpoint: string,
  fetchFn: typeof fetch = fetch,
  options: RequestApiOptions = {},
): Promise<ApiRequestOutcome<T>> {
  const headers: Record<string, string> = {
    ...clientAttributionHeaders(),
    ...currentToolAttributionHeaders(),
    Accept: "application/json",
  };

  const apiKey = getApiKey();
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const maxRetries = 3;
  // ONE budget for the whole call — every attempt and every backoff included —
  // so a retrying tool cannot quietly cost 4x the deadline (#84).
  const deadline = startRequestDeadline(options.budgetMs);

  try {
    if (deadline.signal.aborted) throw deadlineError(deadline, endpoint);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await fetchFn(`${API_BASE}${endpoint}`, {
          headers,
          signal: deadline.signal,
        });

        if (response.ok) {
          // Capture exact raw wire bytes before JSON parsing when the response
          // is cryptographically signed, using clone() so response.json() still
          // runs (preserving live-contract-fields Proxy tracing and test mocks).
          let rawBytes: Buffer | undefined;
          const hasSignature = Boolean(
            response.headers && headerValue(response.headers, HEADER_SIGNATURE),
          );
          if (hasSignature && typeof response.clone === "function") {
            try {
              const cloned = response.clone();
              if (typeof cloned.arrayBuffer === "function") {
                rawBytes = Buffer.from(await cloned.arrayBuffer());
              } else if (typeof cloned.text === "function") {
                rawBytes = Buffer.from(await cloned.text(), "utf8");
              }
            } catch {
              // Tolerate minimal test mocks whose clone() is incomplete.
            }
          }
          // The body read stays inside the budget (#84): a response that opens
          // and then stalls mid-body is cut off too.
          return {
            data: (await response.json()) as T,
            status: response.status,
            detail: "",
            headers: response.headers,
            rawBytes,
            billingNotice: extractBillingNotice(response.headers),
          };
        }

        if (response.status === 401) {
          console.error(
            `Authentication failed. Set OILPRICEAPI_KEY environment variable. Get a key at ${SIGNUP_URL}`,
          );
          return {
            data: null,
            status: 401,
            detail: await extractErrorDetail(response),
            headers: response.headers,
            billingNotice: extractBillingNotice(response.headers),
          };
        }

        // Tier/feature gate — surface the exact limit + upgrade link (#17).
        if (response.status === 402 || response.status === 403) {
          throw await buildGateError(response);
        }

        if (response.status === 429) {
          const retryAfterMs = parseRetryAfterMs(
            response.headers.get("Retry-After"),
          );
          // Read the body once: it both classifies the limit and supplies the
          // detail for the gate error.
          const body = await readBodyText(response);
          const classification = classifyRateLimit(response.headers, body);

          // Durable quota exhaustion — stop immediately (#86). Retrying cannot
          // succeed and only spends more of an already-exhausted allowance.
          // This is the ONLY branch that sells an upgrade (#101).
          if (classification.kind === "durable_quota") {
            const gate = await buildGateError(
              replayResponse(429, body, response.headers),
            );
            throw new ApiGateError(
              429,
              gate.message + resetHint(retryAfterMs),
              gate.upgradeUrl,
              {
                checkoutUrl: gate.checkoutUrl,
                creditPackCheckoutUrl: gate.creditPackCheckoutUrl,
                billingNotice: gate.billingNotice,
              },
            );
          }

          const detail = await extractErrorDetail(replayResponse(429, body));

          // The server says recovery is further away than we are willing to
          // wait, so stop — but this is a "come back later", not a quota
          // exhausted, and it must not carry upgrade copy (#101).
          if (retryAfterMs !== null && retryAfterMs > MAX_RETRY_DELAY_MS) {
            throw buildRateLimitError(
              classification,
              detail,
              retryAfterMs,
              attempt + 1,
            );
          }

          if (attempt < maxRetries) {
            await abortableSleep(
              boundedRetryDelayMs(retryAfterMs, attempt),
              deadline.signal,
            );
            if (deadline.signal.aborted)
              throw deadlineError(deadline, endpoint);
            continue;
          }

          // Transient limit, retries exhausted. Still not an upgrade: nothing
          // says this account ran out of anything.
          throw buildRateLimitError(
            classification,
            detail,
            retryAfterMs,
            attempt + 1,
          );
        }

        // Retry on 5xx, with the same bounded delay.
        if (
          response.status >= 500 &&
          attempt < maxRetries &&
          options.retryServerErrors !== false
        ) {
          const retryAfterMs = parseRetryAfterMs(
            response.headers.get("Retry-After"),
          );
          await abortableSleep(
            boundedRetryDelayMs(retryAfterMs, attempt),
            deadline.signal,
          );
          if (deadline.signal.aborted) throw deadlineError(deadline, endpoint);
          continue;
        }

        console.error(
          `HTTP ${response.status}: ${response.statusText} for ${endpoint}`,
        );
        return {
          data: null,
          status: response.status,
          detail: await extractErrorDetail(response),
          headers: response.headers,
          billingNotice: extractBillingNotice(response.headers),
        };
      } catch (error) {
        if (error instanceof ApiGateError) throw error;
        if (error instanceof ApiTimeoutError) throw error;
        // The deadline elapsed or the host cancelled: stop, and do not spend
        // another attempt on a call nobody is waiting for any more (#84).
        if (deadline.signal.aborted || isAbortError(error)) {
          throw deadlineError(deadline, endpoint);
        }
        if (attempt === maxRetries) {
          console.error(
            `API request failed after ${maxRetries + 1} attempts: ${endpoint}`,
            error,
          );
          return {
            data: null,
            status: 0,
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        await abortableSleep(Math.pow(2, attempt) * 1000, deadline.signal);
        if (deadline.signal.aborted) throw deadlineError(deadline, endpoint);
      }
    }

    return { data: null, status: 0, detail: "" };
  } finally {
    deadline.release();
  }
}

const ISSUES_URL = "https://github.com/OilpriceAPI/mcp-server/issues";

/**
 * Turn a failed {@link requestApi} outcome into a sentence naming the ACTUAL
 * cause. Never mentions entitlement: 402/403 throw ApiGateError before they
 * ever reach here, so anything that lands here is a missing dataset, an auth
 * problem, or a server/transport failure — and telling the user to upgrade
 * their plan for any of those is a wrong answer (#93).
 */
export function describeRequestFailure(
  label: string,
  outcome: ApiRequestOutcome<unknown>,
): string {
  const detail = outcome.detail ? `: ${outcome.detail}` : "";
  const billingNotice =
    outcome.billingNotice ?? extractBillingNotice(outcome.headers);
  const billingSuffix = billingNotice
    ? ` ${formatBillingNotice(billingNotice)}`
    : "";
  if (outcome.status === 404) {
    // The API answers a route miss and an empty dataset with the same
    // NOT_FOUND code; only the message tells them apart (#146).
    if (/^no route matches/i.test(outcome.detail)) {
      return `${label} could not be read: the API has no route for the request this server made (HTTP 404${detail}). This is a defect in the MCP server's request path, not a data or plan limit — report it at ${ISSUES_URL}.${billingSuffix}`;
    }
    if (!outcome.detail) {
      return `${label} could not be read: the API returned HTTP 404 with no explanation. This is not an account or plan restriction.${billingSuffix}`;
    }
    return `${label} is not currently available from the API (HTTP 404${detail}). This is a data-availability limit on the API side — not an account or plan restriction.${billingSuffix}`;
  }
  if (outcome.status === 401) {
    return `${label} could not be read because authentication failed (HTTP 401${detail}). Check that OILPRICEAPI_KEY is set to a valid key; get one at ${SIGNUP_URL}.${billingSuffix}`;
  }
  if (outcome.status >= 500) {
    return `${label} could not be read because the API returned HTTP ${outcome.status}${detail}. That is a temporary server-side failure — retry shortly.${billingSuffix}`;
  }
  if (outcome.status === 0) {
    return `${label} could not be read because the request to the API failed${detail || " (network or transport error)"}. Retry shortly.${billingSuffix}`;
  }
  return `${label} could not be read: the API returned HTTP ${outcome.status}${detail}.${billingSuffix}`;
}

/**
 * The single renderer every read tool uses when it has no data to show (#103).
 *
 * Two genuinely different things reach this point and they had been collapsed
 * into one sentence that blamed the account's plan for both:
 *
 *   - the API ANSWERED (`outcome.data` is present) but the payload holds no
 *     usable record. That is a data-availability fact about the dataset.
 *   - the request FAILED (no body at all): 401, 404, 5xx or transport.
 *     {@link describeRequestFailure} names which one.
 *
 * Neither can be an entitlement problem. 402 and 403 throw ApiGateError inside
 * requestApi, and a durable-quota 429 throws its own gate error (#101), so a
 * plan limit never reaches here — it is answered where it actually happens,
 * with the API's own limit text and the upgrade link. Telling a customer whose
 * key is simply wrong that they need a bigger plan is the defect (#103); #94
 * fixed it for opa_get_storage and this closes the rest.
 */
export function describeUnavailable(
  label: string,
  outcome: ApiRequestOutcome<unknown>,
  answeredButEmpty: string,
  coverageHint?: string,
): string {
  if (outcome.data) {
    return coverageHint
      ? `${answeredButEmpty} ${coverageHint}`
      : answeredButEmpty;
  }
  const described = describeRequestFailure(label, outcome);
  // A coverage hint ("beta coverage is limited to…", "valid slugs are…")
  // explains a MISSING DATASET. It is true for a 404 and for an empty answer,
  // and it is noise — or worse, a second wrong cause — on a 401, a 5xx or a
  // dropped connection, so it is withheld there.
  return coverageHint && outcome.status === 404
    ? `${described} ${coverageHint}`
    : described;
}

// ---------------------------------------------------------------------------
// Authenticated request helper (price alerts)
//
// The /v1/alerts endpoints are authenticated and STATEFUL — they create,
// read, and delete persistent records tied to the caller's account. Unlike
// the read tools (where auth is optional and responses are wrapped in
// { status, data }), these endpoints:
//   - REQUIRE an API key (no key => 401),
//   - support POST / PATCH / DELETE,
//   - return the serialized record(s) directly (bare object/array), not an
//     { status, data } envelope.
// So we use a dedicated helper rather than makeApiRequest.
// ---------------------------------------------------------------------------

export interface AuthRequestResult {
  ok: boolean;
  status: number;
  body: unknown;
  /**
   * Response headers, when the transport supplied them. Carried so the error
   * renderer can classify a 429 on the API's own X-RateLimit-* contract rather
   * than on the status code alone (#109). Optional: absent means "no contract
   * available", which classifies as transient — never as an upgrade pitch.
   */
  headers?: HeaderSource;
  /** Raw response body text, for the same classifier (#109). */
  rawBody?: string;
}

/** Accept current { status, data } responses and legacy direct CRUD bodies. */
export function unwrapSuccessData(body: unknown): unknown {
  if (
    body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    "data" in body
  ) {
    return (body as { data: unknown }).data;
  }
  return body;
}

/**
 * Make an authenticated request to a stateful endpoint. Requires API_KEY.
 * Returns { ok, status, body }; callers decide how to render success/error.
 * Returns status 0 on a network/transport failure.
 */
export async function makeAuthRequest(
  endpoint: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
  fetchFn: typeof fetch = fetch,
): Promise<AuthRequestResult> {
  const { method = "GET", body, headers: extraHeaders } = options;

  const headers: Record<string, string> = {
    ...clientAttributionHeaders(),
    ...currentToolAttributionHeaders(),
    Accept: "application/json",
    // The API accepts the customer API key as a bearer token.
    Authorization: `Bearer ${getApiKey()}`,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  // Caller-supplied headers (e.g. MCP attribution: X-OPA-Source / X-OPA-Tool).
  if (extraHeaders) {
    Object.assign(headers, extraHeaders);
  }

  // Bounded and cancellable like the read path, but STILL a single attempt:
  // a write that times out is ambiguous — it may have landed — so it is never
  // re-sent automatically (#84).
  const deadline = startRequestDeadline();
  try {
    const response = await fetchFn(`${API_BASE}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: deadline.signal,
    });

    let parsed: unknown = null;
    // The body read stays inside the budget.
    const text = await response.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    return {
      ok: response.ok,
      status: response.status,
      body: parsed,
      headers: response.headers,
      rawBody: text,
    };
  } catch (error) {
    if (deadline.signal.aborted || isAbortError(error)) {
      console.error(
        `Authenticated request cut off: ${method} ${endpoint}`,
        deadline.timedOut() ? "deadline" : "cancelled",
      );
      return { ok: false, status: 0, body: null };
    }
    console.error(`Authenticated request failed: ${method} ${endpoint}`, error);
    return { ok: false, status: 0, body: null };
  } finally {
    deadline.release();
  }
}

/**
 * Standard keyless guard for authenticated tools: returns the teaser result
 * (what the tool does + illustrative shape + signup link) when no API key is
 * configured, otherwise null. See keylessTeaserResult below (#16).
 */
function requireApiKey(
  toolName: string,
): ReturnType<typeof errorResult> | null {
  if (!getApiKey()) {
    return keylessTeaserResult(toolName);
  }
  return null;
}

/**
 * Map an authenticated-request failure to a clear, agent-readable error.
 * 402/403/429 gate errors carry the API's exact limit plus the upgrade link (#17).
 */
export function alertHttpError(
  result: AuthRequestResult,
  action: string,
): string {
  if (result.status === 0) {
    return `Could not ${action} — the OilPriceAPI service was unreachable. Try again in a moment.`;
  }
  if (result.status === 401) {
    return `Could not ${action}: authentication failed (401). The configured OILPRICEAPI_KEY is missing or invalid. Set a valid key (${SIGNUP_URL}) and retry.`;
  }
  // Surface the API's own error/validation message when present.
  const body = result.body;
  let detail = "";
  if (body && typeof body === "object") {
    const obj = body as Record<string, unknown>;
    if (typeof obj.message === "string") detail = obj.message;
    else if (typeof obj.error === "string") detail = obj.error;
    else if (obj.errors) detail = JSON.stringify(obj.errors);
  }
  // A 429 is classified on the API's own signal, exactly as the read path does
  // since #101/#108 — never on the status code alone. enforcement_check_failed
  // and hourly_circuit_breaker are operational: the caller has not run out of
  // anything, and selling them a bigger plan is a wrong answer (#109). An
  // absent or unrecognised contract fails open to transient, so an unknown
  // signal can never become an upgrade pitch.
  if (result.status === 429) {
    const classification = classifyRateLimit(
      result.headers ?? {},
      result.rawBody ?? "",
    );
    if (classification.kind !== "durable_quota") {
      return `Could not ${action}. ${rateLimitLabel(classification)}${
        detail ? `: ${detail}` : "."
      } Retry shortly; check current usage with opa_get_account_status.`;
    }
  }

  let msg = `Could not ${action} (HTTP ${result.status})${detail ? `: ${detail}` : "."}`;
  // Genuine plan gate (402/403) or durable quota exhaustion (429) — the only
  // cases where a larger plan actually changes the outcome (#17, #109).
  if (result.status === 402 || result.status === 403 || result.status === 429) {
    const bodyText =
      result.rawBody ??
      (result.body && typeof result.body === "object"
        ? JSON.stringify(result.body)
        : "");
    const urls = extractCheckoutUrlsFromText(bodyText);
    msg += ` ${formatCheckoutSuffix(urls)}`;
  }
  const billingNotice = extractBillingNotice(result.headers);
  if (billingNotice) {
    msg += ` ${formatBillingNotice(billingNotice)}`;
  }
  return msg;
}

// Operators accepted by the /v1/alerts engine (PriceAlert::VALID_OPERATORS).
export const ALERT_OPERATORS = [
  "greater_than",
  "less_than",
  "equals",
  "greater_than_or_equal",
  "less_than_or_equal",
] as const;

// ---------------------------------------------------------------------------
// Subscription ("watch") interval mapping (#3245 Phase 2)
//
// The /v1/subscriptions API stores the snapshot cadence as `interval_seconds`
// (an integer), and enforces the account's current interval floor server-side.
// We let agents pass a friendly `interval` like "5m",
// "1h", or "daily" and translate it to seconds here. A bare integer string is
// treated as seconds. If the chosen interval is below the caller's tier floor,
// the API returns a 422 with the exact minimum — we surface that message.
// ---------------------------------------------------------------------------

export const SUBSCRIPTION_INTERVAL_PRESETS: Record<string, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  hourly: 3600,
  "6h": 21600,
  "12h": 43200,
  daily: 86400,
  "1d": 86400,
};

/**
 * Translate a friendly interval ("5m" / "1h" / "daily") or a bare seconds
 * value ("300") into interval_seconds for POST /v1/subscriptions. Returns null
 * for anything unrecognized so the caller can return an actionable error.
 */
export function resolveIntervalSeconds(input: string): number | null {
  const normalized = input.toLowerCase().trim();

  const preset = SUBSCRIPTION_INTERVAL_PRESETS[normalized];
  if (preset) return preset;

  // Bare integer (seconds), e.g. "300".
  if (/^\d+$/.test(normalized)) {
    const seconds = parseInt(normalized, 10);
    return seconds > 0 ? seconds : null;
  }

  // "<n><unit>" shorthand, e.g. "10m", "2h", "3d".
  const match = normalized.match(/^(\d+)\s*(s|m|h|d)$/);
  if (match) {
    const n = parseInt(match[1], 10);
    if (n <= 0) return null;
    const unitSeconds = { s: 1, m: 60, h: 3600, d: 86400 }[match[2]];
    return unitSeconds ? n * unitSeconds : null;
  }

  return null;
}

/**
 * Resolve a US state name or abbreviation to a 2-letter code.
 */
export function resolveStateCode(input: string): string | null {
  const normalized = input.toLowerCase().trim();

  // Already a 2-letter code
  if (/^[a-z]{2}$/i.test(normalized)) {
    const upper = normalized.toUpperCase();
    // Verify it's a real state abbreviation
    if (Object.values(US_STATES).includes(upper) || upper === "DC") {
      return upper;
    }
    return null;
  }

  // Try full name lookup
  return US_STATES[normalized] ?? null;
}

// =========================================================================
// KEYLESS DEMO MODE (#16)
//
// The production API exposes GET /v1/demo/prices — a keyless endpoint with a
// small live commodity set (Brent, WTI, diesel, gasoline, natural gas, gold,
// heating oil, EUR/USD, GBP/USD). When no OILPRICEAPI_KEY is configured:
//   - the four price-read tools serve from this endpoint (with DEMO_FOOTER),
//   - every other tool returns a teaser (keylessTeaserResult) instead of a
//     raw 401.
// =========================================================================

interface DemoPrice {
  code: string;
  name?: string;
  price: number;
  currency?: string;
  updated_at?: string;
  // NOTE: the demo endpoint's change_24h is a PERCENTAGE (e.g. EUR_USD at
  // 1.1428 with change_24h 0.44 can only be 0.44%), unlike /v1/prices/latest
  // where change_24h is absolute and change_24h_percent carries the percent.
  change_24h?: number;
  source?: string;
}

/**
 * Fetch the keyless demo price set. Returns null if unreachable/malformed.
 */
export async function fetchDemoPrices(
  fetchFn: typeof fetch = fetch,
): Promise<DemoPrice[] | null> {
  const deadline = startRequestDeadline();
  try {
    const response = await fetchFn(
      withDemoClient(`${API_BASE}/v1/demo/prices`),
      {
        headers: {
          ...clientAttributionHeaders(),
          ...currentToolAttributionHeaders(),
          Accept: "application/json",
        },
        signal: deadline.signal,
      },
    );
    if (!response.ok) return null;
    const payload = (await response.json()) as ApiResponse<{
      prices: DemoPrice[];
    }> | null;
    if (payload?.status !== "success" || !Array.isArray(payload.data?.prices)) {
      return null;
    }
    return payload.data.prices;
  } catch {
    return null;
  } finally {
    deadline.release();
  }
}

/** Append the mandatory demo footer to a tool result's text. */
function withDemoFooter(text: string) {
  return textResult(`${text}\n\n${DEMO_FOOTER}`);
}

function demoErrorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: `${message}\n\n${DEMO_FOOTER}` }],
    isError: true,
  };
}

function formatDemoPrice(p: DemoPrice): string {
  const info = COMMODITY_INFO[p.code] || {
    name: p.name || p.code,
    unit: "unit",
  };
  let result = `**${info.name}**: ${formatQuote(
    p.price,
    p.currency,
    (p as { unit?: string }).unit,
    info.unit,
  )}`;
  if (typeof p.change_24h === "number") {
    const sign = p.change_24h >= 0 ? "+" : "";
    result += `\n- 24h Change: ${sign}${p.change_24h.toFixed(2)}%`;
  }
  if (p.updated_at) {
    result += `\n- Updated: ${new Date(p.updated_at).toLocaleString("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
    })} UTC`;
  }
  return result;
}

function demoUnreachableResult() {
  return demoErrorResult(
    "Could not reach the keyless demo endpoint. The API may be temporarily unavailable — try again in a moment.",
  );
}

function listDemoCodes(prices: DemoPrice[]): string {
  return prices.map((p) => `\`${p.code}\``).join(", ");
}

/** Keyless opa_get_price: serve a single price from the demo set. */
export async function demoPriceResult(
  commodity: string,
  fetchFn: typeof fetch = fetch,
) {
  const resolved = resolveOrError(commodity);
  if ("error" in resolved) return resolved.error;

  const prices = await fetchDemoPrices(fetchFn);
  if (!prices) return demoUnreachableResult();

  const match = prices.find((p) => p.code === resolved.code);
  if (!match) {
    return demoErrorResult(
      `'${commodity}' (${resolved.code}) is not in the keyless demo commodity set. ` +
        `Demo commodities available without an API key: ${listDemoCodes(prices)}.`,
    );
  }

  return withDemoFooter(formatDemoPrice(match));
}

/** Keyless opa_compare_prices: compare commodities within the demo set. */
export async function demoComparePricesResult(
  commodities: string[],
  fetchFn: typeof fetch = fetch,
) {
  const prices = await fetchDemoPrices(fetchFn);
  if (!prices) return demoUnreachableResult();

  const found: DemoPrice[] = [];
  const missing: string[] = [];
  for (const commodity of commodities) {
    const code = resolveCommodityCode(commodity);
    const match = code ? prices.find((p) => p.code === code) : undefined;
    if (match) found.push(match);
    else missing.push(commodity);
  }

  if (found.length < 2) {
    return demoErrorResult(
      `Could not compare — fewer than 2 of the requested commodities are in the keyless demo set` +
        `${missing.length ? ` (not available in demo: ${missing.join(", ")})` : ""}. ` +
        `Demo commodities available without an API key: ${listDemoCodes(prices)}.`,
    );
  }

  const sections = ["# Price Comparison\n"];
  for (const p of found) {
    sections.push(formatDemoPrice(p));
    sections.push("");
  }

  if (
    found.length === 2 &&
    (found[0].currency || "USD") === (found[1].currency || "USD")
  ) {
    const spread = Math.abs(found[0].price - found[1].price);
    const name0 = COMMODITY_INFO[found[0].code]?.name || found[0].code;
    const name1 = COMMODITY_INFO[found[1].code]?.name || found[1].code;
    sections.push(
      `**Spread**: ${formatQuoteAmount(spread, found[0].currency)} (${name0} vs ${name1})`,
    );
  }

  if (missing.length > 0) {
    sections.push(
      `\n_Not in the demo set (needs an API key): ${missing.join(", ")}._`,
    );
  }

  return withDemoFooter(sections.join("\n"));
}

/** Keyless opa_list_commodities: list the demo commodity set. */
export async function demoListCommoditiesResult(fetchFn: typeof fetch = fetch) {
  const prices = await fetchDemoPrices(fetchFn);
  if (!prices) return demoUnreachableResult();

  const sections = [
    `# Available Commodities — Demo Mode (${prices.length})\n`,
    "No API key is configured, so only the keyless demo commodity set is available:\n",
  ];
  for (const p of prices) {
    const name = COMMODITY_INFO[p.code]?.name || p.name || p.code;
    sections.push(`- \`${p.code}\` — ${name}`);
  }
  sections.push(
    "\n_You can use natural language like 'brent oil' or 'natural gas' — the server translates it to the right code._",
  );

  return withDemoFooter(sections.join("\n"));
}

/** Keyless opa_market_overview: build the overview from the demo set. */
export async function demoMarketOverviewResult(
  category: string = "all",
  fetchFn: typeof fetch = fetch,
) {
  const prices = await fetchDemoPrices(fetchFn);
  if (!prices) return demoUnreachableResult();

  const groups: Record<string, DemoPrice[]> = {
    "Crude Oil": [],
    "Natural Gas": [],
    "Refined Products": [],
    "Precious Metals": [],
    Forex: [],
    Other: [],
  };
  const groupByCategory: Record<string, string> = {
    oil: "Crude Oil",
    gas: "Natural Gas",
    refined: "Refined Products",
    metals: "Precious Metals",
    forex: "Forex",
  };

  for (const p of prices) {
    const code = p.code;
    if (code.includes("CRUDE") || code === "WTI_USD") {
      groups["Crude Oil"].push(p);
    } else if (code.includes("GAS") && code !== "GASOLINE_USD") {
      groups["Natural Gas"].push(p);
    } else if (
      [
        "DIESEL_USD",
        "GASOLINE_USD",
        "HEATING_OIL_USD",
        "JET_FUEL_USD",
      ].includes(code)
    ) {
      groups["Refined Products"].push(p);
    } else if (code.includes("GOLD") || code.includes("SILVER")) {
      groups["Precious Metals"].push(p);
    } else if (code === "EUR_USD" || code === "GBP_USD") {
      groups["Forex"].push(p);
    } else {
      groups["Other"].push(p);
    }
  }

  const wantedGroup = groupByCategory[category];
  const sections = ["# Energy Market Overview (Demo)\n"];
  let shown = 0;

  for (const [group, items] of Object.entries(groups)) {
    if (items.length === 0) continue;
    if (wantedGroup && group !== wantedGroup) continue;

    sections.push(`## ${group}\n`);
    for (const p of items) {
      const name = COMMODITY_INFO[p.code]?.name || p.name || p.code;
      let line = `- **${name}**: ${formatQuoteAmount(p.price, p.currency)}`;
      if (typeof p.change_24h === "number") {
        const sign = p.change_24h >= 0 ? "+" : "";
        line += ` (${sign}${p.change_24h.toFixed(1)}%)`;
      }
      sections.push(line);
      shown++;
    }
    sections.push("");
  }

  if (shown === 0) {
    return demoErrorResult(
      `No demo commodities match the '${category}' category. ` +
        `Demo commodities available without an API key: ${listDemoCodes(prices)}.`,
    );
  }

  return withDemoFooter(sections.join("\n"));
}

// ---------------------------------------------------------------------------
// Keyless teasers for tools with no demo coverage (#16)
//
// One sentence on what the tool does + a one-line ILLUSTRATIVE example of the
// response shape ($XX.XX placeholders — never fabricated prices) + signup
// link. Never a raw "Authentication failed".
// ---------------------------------------------------------------------------

const KEYLESS_TOOL_TEASERS: Record<string, { does: string; example: string }> =
  {
    opa_get_history: {
      does: "Returns historical price statistics (latest, high, low, average, change) for a commodity over a day, week, month, or year.",
      example:
        "Brent Crude Oil — Past Month: Latest $XX.XX · High $XX.XX · Low $XX.XX · Average $XX.XX · Change +X.X% (NN data points)",
    },
    opa_get_history_range: {
      does: "Returns dated price rows (hourly, daily, weekly or monthly) for 1-5 commodities between a start and end date, paged up to 500 rows per page, newest rows on page 1.",
      example:
        "Page 1 of 3 (1,160 rows; newest first) · BRENT_CRUDE_USD — USD per barrel · | YYYY-MM-DD | XX.XX | · | YYYY-MM-DD | XX.XX |",
    },
    opa_get_futures: {
      does: "Returns the latest front-month futures contract price for crude, gasoil, natural gas, TTF, LNG JKM, carbon, UK NBP gas and Irish power contracts.",
      example:
        "Brent Crude Futures (BZ) — Front Month (MMM-YY): $XX.XX (+X.XX%)",
    },
    opa_get_futures_curve: {
      does: "Returns the full futures forward curve across contract months with contango/backwardation analysis. UK NBP gas and Irish power return the settlement curve for one trading date instead.",
      example:
        "Month: MMM-YY → Settlement $XX.XX (× NN contracts) | Market Structure: contango/backwardation",
    },
    opa_get_forward_strip: {
      does: "Returns multi-instrument futures forward strips with Cal+1..Cal+5 calendar strips and monthly contracts in markdown or CSV, preserving each instrument's native currency and unit.",
      example:
        "WTI Crude (USD/bbl): Cal+1 $XX.XX · Cal+2 $XX.XX | Natural Gas (USD/MMBtu): Cal+1 $X.XX · Cal+2 $X.XX",
    },
    opa_get_upstream_deck: {
      does: "Returns an upstream A&D and reserve-based lending underwriting price deck combining WTI and Henry Hub Cal+1..Cal+5 strips, basin differentials (Midland, WCS, Waha, HSC), and the Mont Belvieu NGL basket in markdown or CSV.",
      example:
        "WTI Cal+1 $XX.XX/bbl · HH Cal+1 $X.XX/MMBtu · Midland vs WTI +$X.XX/bbl · WCS vs WTI -$XX.XX/bbl · NGL Basket $XX.XX/bbl (XX.X% WTI)",
    },
    opa_get_futures_history: {
      does: "Returns daily, weekly or monthly OHLC history per contract month for Brent, WTI, NYMEX natural gas or ICE Low Sulphur Gas Oil futures over a date range of up to 730 days, with exchange settlement where the API reports one. UK NBP gas and Irish power return daily settlements for one contract, up to 1830 days.",
      example:
        "Brent futures 2026-12 — USD per bbl · | 2026-09-01 | 88.58 | 92.12 | 88.46 | 91.92 | · 4 trading days",
    },
    opa_get_continuous_futures_history: {
      does: "Returns daily, weekly or monthly OHLC bars for the continuous (auto-rolled) Brent or WTI front-month futures series, from revisable public snapshots rather than exchange settlements.",
      example:
        "Brent continuous front-month futures — daily history · | YYYY-MM-DD | XX.XX | XX.XX | XX.XX | XX.XX | NNNNN |",
    },
    opa_get_natural_gas_storage: {
      does: "Returns the latest EIA Weekly Natural Gas Storage Report for Lower 48 working gas, with the year-ago level, the five-year average and optional weekly history.",
      example:
        "Week ending YYYY-MM-DD · Working gas NNNN.N Bcf (+NN.N Bcf on the week) · Five-year average NNNN.N Bcf",
    },
    opa_get_macro_releases: {
      does: "Lists scheduled BLS, EIA, Fed, OPEC and Baker Hughes data releases over the next 1 to 90 days, with the calendar's coverage status.",
      example:
        "| MMM DD, YYYY, HH:MM AM UTC | eia | EIA Weekly Petroleum Status Report | CUSHING_STORAGE | medium | scheduled (rule) |",
    },
    opa_calculate_fuel_surcharge: {
      does: "Applies your own fuel surcharge schedule (percent bands or USD per mile) to the EIA weekly retail diesel index for the U.S. average, a PADD region or California, for the latest week and a weekly table.",
      example:
        "Latest EIA week YYYY-MM-DD: diesel $X.XXX/gal → surcharge **NN%** · | YYYY-MM-DD | X.XXX | -0.0XX | NN% |",
    },
    opa_test_price_alert: {
      does: "Dry-runs one of your price alerts against the latest price: whether it would trigger now and whether it is in cooldown. Sends nothing and changes nothing.",
      example:
        "Alert `1234` — Condition BRENT_CRUDE_USD > 95.0 · Latest price XX.XX · Would not trigger now · Not in cooldown",
    },
    opa_list_well_permits: {
      does: "Lists US drilling permits from state regulators across one or more states and a permit-date range, newest first, up to 100 rows per page.",
      example:
        "| YYYY-MM-DD | TX | Midland | Operator LLC | WELL NAME 1H | oil | new_drill, approved | 42XXXXXXXXXXXX | texas_rrc |",
    },
    opa_preview_well_permits: {
      does: "Previews up to 25 recent drilling permits for one US state over the last 1 to 90 days, with the data's as-of date and coverage. Works on any API key, including Free.",
      example:
        "Drilling permit preview — TX, last 30 days · Permits shown: 25 · Data as of YYYY-MM-DD (N days old)",
    },
    opa_get_price_statistics: {
      does: "Returns the z-score, percentile and annualized volatility of a commodity's latest price against its trailing window, with interpretations.",
      example:
        "Price statistics — WTI_USD, trailing 30 days · Z-score -X.XX · Percentile X.X · Annualized volatility X.XX%",
    },
    opa_get_price_trend: {
      does: "Returns trend direction and strength, RSI, 20-day SMA, support and resistance and a combined signal for a commodity, or one indicator series (SMA, EMA, RSI, levels).",
      example:
        "Trend and momentum — WTI_USD · Trend bearish, strength NN · RSI NN.N · 20-day SMA XX.XX",
    },
    opa_get_price_correlation: {
      does: "Returns the correlation of daily prices between two commodities with strength, stability and a rolling series, or a correlation matrix for up to 10 commodities.",
      example:
        "Price correlation — WTI_USD vs BRENT_CRUDE_USD · Pearson correlation 0.9XX · Stability 0.XXX",
    },
    opa_get_spread_statistics: {
      does: "Returns a named basis, crack or ratio spread against its trailing distribution (mean, std dev, z-score, percentile), or its daily series.",
      example:
        "Spread distribution — WTI-Brent crude oil basis spread · Current -X.XX USD/barrel · z-score X.XX, percentile NN",
    },
    opa_get_marine_fuels: {
      does: "Returns marine bunker fuel prices (VLSFO, MGO, IFO380) across major shipping ports like Singapore and Rotterdam.",
      example: "SINGAPORE | VLSFO | $XXX.XX | USD | metric ton",
    },
    opa_get_marine_ports: {
      does: "Lists the bunkering ports the API carries with UN/LOCODE, region and fuel services, or one port with its recent prices.",
      example: "| SGSIN | Singapore | Singapore | Asia | yes | MGO_05S, VLSFO, HFO_380 | 24/7 |",
    },
    opa_get_marine_fuel_history: {
      does: "Returns the daily price history of one marine fuel at one port, one row per assessment date.",
      example: "| YYYY-MM-DD | XXX.XX | USD | metric_ton | collected YYYY-MM-DDTHH:MM:SSZ |",
    },
    opa_get_rig_counts: {
      does: "Returns the latest Baker Hughes US total rig count with its region and observation date. No oil/gas split and no prior-week delta — that is opa_get_drilling.",
      example:
        "United States · Rig Count: NNN rigs · As Of: YYYY-MM-DDTHH:MM:SSZ",
    },
    opa_get_drilling: {
      does: "Returns a drilling activity snapshot: US/Canada/international rig counts, frac spread count, well permits (last 30 days, by state), and DUC well totals.",
      example:
        "US Rigs: NNN · Frac Spreads: NNN · Permits (30d): N,NNN · DUC Wells: N,NNN",
    },
    opa_get_diesel_by_state: {
      does: "Returns the AAA average retail diesel price for any US state.",
      example: "Diesel Price — TX: $X.XXX/gallon (24h change ±$0.0XX)",
    },
    opa_get_storage: {
      does: "Returns oil storage/inventory levels for Cushing, Oklahoma and the US Strategic Petroleum Reserve.",
      example:
        "Cushing: NN.N million barrels (±N.N wk/wk) · SPR: NNN.N million barrels",
    },
    opa_get_opec_production: {
      does: "Returns the latest OPEC country-level oil production figures.",
      example:
        "Saudi Arabia: N.NN mb/d · Iraq: N.NN mb/d · ... (per-country output)",
    },
    opa_get_forecasts: {
      does: "Returns energy price forecasts from the EIA Short-Term Energy Outlook.",
      example:
        "Brent 2027 forecast: $XX.XX avg · WTI: $XX.XX · Henry Hub: $X.XX",
    },
    opa_get_oil_inventories: {
      does: "Returns EIA weekly petroleum inventory (stocks) data with builds/draws, optionally summarized or by product.",
      example:
        "Crude stocks: NNN.N million barrels (build/draw ±N.N wk/wk) per product",
    },
    opa_get_well_permits: {
      does: "Returns US oil & gas well drilling permit data, filterable by state or operator.",
      example:
        "TX: NNN permits · NM: NNN permits · ... (latest week, by state/operator)",
    },
    opa_search_well_permits: {
      does: "Searches one state's well permits by county or operator and date range, with measured state freshness and completeness shown before the records.",
      example:
        "State health: available · date coverage NN.N% · N matching permits with source and fetched-at provenance",
    },
    opa_lookup_well: {
      does: "Dereferences a 10-, 12-, or 14-digit API well number into a promoted lifecycle summary and monthly production when exact well-level production is available.",
      example:
        "API NN-NNN-NNNNN-NN-NN · operator · county · permit/spud/production dates · cumulative and monthly production evidence",
    },
    opa_get_well_activity: {
      does: "Returns recent permit activity, top operators/formations, weekly trend, and explicit state-level freshness warnings.",
      example:
        "Last NN days: N,NNN permits · top operators · weekly trend · stale/degraded/attention state warnings",
    },
    opa_get_well_production: {
      does: "Returns US oil & gas well production data (beta coverage): national/state monthly summaries, per-state history, per-well history by API number, top producers, and drill-to-production cycle times.",
      example:
        "TX (YYYY-MM): NNN,NNN,NNN bbl oil · N,NNN,NNN,NNN mcf gas · NNN,NNN,NNN boe",
    },
    opa_get_spread: {
      does: "Returns refining, trading, and power spreads: crack spreads, basis differentials, composite refinery margins, and programmable US/UK/EU spark & clean spark spreads (latest or daily history).",
      example: "ERCOT Houston spark spread: $XX.XX/MWh | 3-2-1 crack spread: $XX.XX/bbl (as of YYYY-MM-DD)",
    },
    opa_get_fuel_surcharge: {
      does: "Returns carrier-published LTL and parcel fuel surcharge percentages with effective dates, retrieval timestamps, diesel bands where applicable, and source provenance.",
      example:
        "UPS ground fuel surcharge: XX.XX% · effective YYYY-MM-DD · source carrier_schedule · retrieved YYYY-MM-DDTHH:MM:SSZ",
    },
    opa_create_price_alert: {
      does: "Creates a persistent price alert on your account that emails (and optionally webhooks) you when a commodity crosses a threshold.",
      example:
        "Price Alert Created — BRENT_CRUDE_USD < XX.XX (id: `uuid`) [enabled]",
    },
    opa_list_price_alerts: {
      does: "Lists all persistent price alerts on your OilPriceAPI account.",
      example:
        "Price Alerts (N): **Brent < XX** (id: `uuid`) — [enabled, N triggers]",
    },
    opa_delete_price_alert: {
      does: "Permanently deletes a price alert from your OilPriceAPI account by id.",
      example:
        "Price alert `uuid` was permanently deleted from the user's account.",
    },
    opa_get_alert_triggers: {
      does: "Shows which of your price alerts have fired recently, how many times, and when.",
      example:
        "Recent Alert Triggers (N): **Brent < XX** — N trigger(s), last at YYYY-MM-DDTHH:MM:SSZ",
    },
    opa_get_market_brief: {
      does: "Returns a multi-commodity market brief in one call: spot prices, 24h changes, 1-month forecasts, and notable spreads, with an optional narrative summary.",
      example:
        "**Brent Crude Oil**: $XX.XX (+X.XX% 24h) — 1m forecast ~$XX.XX · Spreads: Brent-WTI $X.XX",
    },
    opa_create_price_subscription: {
      does: "Creates a persistent recurring watch on your account that snapshots chosen commodities every interval so agents can poll for changes.",
      example:
        "Price Subscription Created — BRENT_CRUDE_USD, WTI_USD, every 1h, active (id: `uuid`)",
    },
    opa_list_subscriptions: {
      does: "Lists all persistent price subscriptions (watches) on your OilPriceAPI account.",
      example:
        "Price Subscriptions (N): **Crude desk hourly** (id: `uuid`) — BRENT_CRUDE_USD, every 1h, active",
    },
    opa_delete_subscription: {
      does: "Permanently deletes a price subscription (watch) from your OilPriceAPI account by id.",
      example:
        "Price subscription `uuid` was permanently deleted from the user's account.",
    },
    opa_get_subscription_events: {
      does: "Polls for new subscription events — the recurring price snapshots and deltas recorded by your watches since the last cursor.",
      example:
        "Event seq NN — YYYY-MM-DDTHH:MM:SSZ (watch `uuid`): { snapshot: {...}, deltas: {...} } · Next cursor: NN",
    },
  };

/**
 * Teaser returned by keyless calls to tools that cannot work without a key:
 * one sentence on what the tool does, a one-line illustrative response shape
 * (clearly marked as NOT real data), and the signup link (#16).
 */
export function keylessTeaserResult(toolName: string) {
  const teaser = KEYLESS_TOOL_TEASERS[toolName];
  const lines = [
    `\`${toolName}\` requires an API key — no OILPRICEAPI_KEY is configured, so this MCP server is running in keyless demo mode.`,
  ];
  if (teaser) {
    lines.push("", teaser.does);
    lines.push("", "Illustrative response shape (NOT real data):");
    lines.push("```", teaser.example, "```");
  }
  lines.push(
    "",
    `Get a free API key for the broader account-enabled catalog; dataset access varies by plan and entitlement: ${SIGNUP_URL}`,
  );
  return errorResult(lines.join("\n"));
}

// =========================================================================
// READ TOOLS (opa_ prefixed to avoid collisions)
// =========================================================================

server.registerTool(
  "opa_get_product_facts",
  {
    title: "Get OilPriceAPI Product Facts",
    description:
      "Get the reviewed, versioned OilPriceAPI product contract for product scope, evaluation offer, pricing URL, freshness policy, catalog and entitlement wording, authentication, canonical first request, keyless demo, and data-rights boundaries. Use this instead of model memory or package prose for questions about OilPriceAPI itself. No API key or paid-data entitlement is required.",
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    try {
      return textResult(
        JSON.stringify(await productFactsProvider.get(), null, 2),
      );
    } catch {
      return errorResult(
        "OilPriceAPI product facts are unavailable. Check the canonical contract at https://api.oilpriceapi.com/product-facts.json.",
      );
    }
  },
);

/**
 * Attach proactive billing notices (X-OilPriceAPI-Billing-Status/Action) and
 * offline-verified Ed25519 cryptographic receipts (X-OilPriceAPI-Signature)
 * when present on a live API response. Returns `text` unchanged when neither
 * header family is present.
 */
async function appendResponseProvenance(
  text: string,
  outcome: Pick<ApiRequestOutcome<unknown>, "headers" | "rawBytes">,
  options: { auditReceipt?: boolean; label?: string } = {},
): Promise<string> {
  const additions: string[] = [];
  const billingNotice = extractBillingNotice(outcome.headers);
  if (billingNotice) {
    additions.push(formatBillingNotice(billingNotice));
  }
  if (outcome.headers && extractSignatureHeaders(outcome.headers)) {
    const provenance = await verifyApiResponseSignature(
      outcome.headers,
      outcome.rawBytes,
      { apiBase: API_BASE },
    );
    if (provenance) {
      additions.push(
        formatSignatureProvenance(provenance, {
          auditReceipt: options.auditReceipt,
          label: options.label,
        }),
      );
    }
  }
  if (additions.length === 0) return text;
  return `${text}\n\n${additions.join("\n\n")}`;
}

server.registerTool(
  "opa_get_price",
  {
    title: "Get Commodity Price",
    description:
      "Get the latest available, source-timestamped value for an energy commodity. Use when the user asks about a single commodity's latest price. Accepts natural language ('brent oil', 'diesel') or API codes ('WTI_USD'). Returns price, currency, available change fields, timestamp, and verified Ed25519 cryptographic receipt metadata when signed by the API. For multiple commodities at once, use opa_market_overview. For price trends, use opa_get_history.",
    inputSchema: {
      commodity: z
        .string()
        .describe(
          "Commodity name or code (e.g., 'brent oil', 'natural gas', 'WTI_USD', 'diesel')",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ commodity }) => {
    // Keyless demo mode (#16): serve from /v1/demo/prices.
    if (!getApiKey()) return demoPriceResult(commodity);

    const resolved = resolveOrError(commodity);
    if ("error" in resolved) return resolved.error;

    const outcome = await requestApi<ApiResponse<PriceData>>(
      `/v1/prices/latest?by_code=${resolved.code}`,
    );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      return errorResult(
        `Could not retrieve price for '${commodity}' (code: ${resolved.code}). The API may be temporarily unavailable — try again in a moment.`,
      );
    }

    const baseText = `${formatPrice(response.data)}\n\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;
    return textResult(
      await appendResponseProvenance(baseText, outcome, {
        auditReceipt: true,
        label: resolved.code,
      }),
    );
  },
);

server.registerTool(
  "opa_market_overview",
  {
    title: "Energy Market Overview",
    description:
      "Get the current prices returned by the API for this account in one call. Use when the user wants a broad market snapshot or asks about overall energy prices. Returns available prices grouped by category (oil, gas, coal, refined products, metals, forex) with 24h changes. Supports filtering by category. Dataset access varies by account entitlement. For a single commodity, use opa_get_price instead.",
    inputSchema: {
      category: z
        .enum(["all", "oil", "gas", "coal", "refined", "metals", "forex"])
        .optional()
        .describe(
          "Filter by commodity category (default: all). Options: oil, gas, coal, refined, metals, forex.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ category = "all" }) => {
    // Keyless demo mode (#16): serve from /v1/demo/prices.
    if (!getApiKey()) return demoMarketOverviewResult(category);

    const outcome =
      await requestApi<ApiResponse<{ data: AllPricesData }>>(
        "/v1/prices/all",
      );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      return errorResult(
        "Could not retrieve market data. The API may be temporarily unavailable — try again in a moment.",
      );
    }

    const prices = response.data.data.prices;

    const categoryFilters: Record<string, string[]> = {
      oil: ["BRENT_CRUDE_USD", "WTI_USD", "URALS_CRUDE_USD", "DUBAI_CRUDE_USD"],
      gas: ["NATURAL_GAS_USD", "NATURAL_GAS_GBP", "DUTCH_TTF_EUR"],
      coal: ["COAL_USD", "NEWCASTLE_COAL_USD"],
      refined: [
        "DIESEL_USD",
        "GASOLINE_USD",
        "GASOLINE_RBOB_USD",
        "JET_FUEL_USD",
        "HEATING_OIL_USD",
      ],
      metals: ["GOLD_USD", "GOLD_AM_USD", "GOLD_PM_USD", "SILVER_FIX_USD"],
      forex: ["EUR_USD", "GBP_USD"],
    };

    const availableCodes = Object.keys(prices);

    let filteredCodes: string[];
    if (category === "all") {
      filteredCodes = availableCodes;
    } else {
      filteredCodes = categoryFilters[category] || [];
    }

    // #104: categoryFilters is a curated 27-code benchmark list. The live
    // catalog is an order of magnitude larger, so a category filter returns a
    // SAMPLE — and the old output said nothing, leaving a caller who asked for
    // an overview to read three rows as the whole market. Whatever is shown,
    // the response now states what was not.
    const requestedButAbsent =
      category === "all" ? [] : filteredCodes.filter((code) => !prices[code]);
    const shownCodes = filteredCodes.filter((code) => prices[code]);

    if (shownCodes.length === 0) {
      // A header and a timestamp read as "the market has nothing in it".
      return errorResult(
        category === "all"
          ? "The API returned no prices for this account."
          : `No '${category}' benchmark is present in the ${availableCodes.length} codes the API returned for this account. The '${category}' filter is a curated benchmark list (${filteredCodes.join(", ")}), not an enumeration of the catalog — use category "all", or opa_list_commodities for the codes this account can actually read.`,
      );
    }

    const sections: string[] = ["# Energy Market Overview\n"];

    const groupedPrices: Record<string, PriceData[]> = {
      "Crude Oil": [],
      "Natural Gas": [],
      Coal: [],
      "Refined Products": [],
      "Precious Metals": [],
      Forex: [],
      Other: [],
    };

    for (const code of filteredCodes) {
      const data = prices[code];
      if (!data) continue;

      if (code.includes("CRUDE") || code === "WTI_USD") {
        groupedPrices["Crude Oil"].push(data);
      } else if (code.includes("GAS") || code.includes("TTF")) {
        groupedPrices["Natural Gas"].push(data);
      } else if (code.includes("COAL")) {
        groupedPrices["Coal"].push(data);
      } else if (
        [
          "DIESEL_USD",
          "GASOLINE_USD",
          "GASOLINE_RBOB_USD",
          "JET_FUEL_USD",
          "HEATING_OIL_USD",
          "ULSD_DIESEL_USD",
        ].includes(code)
      ) {
        groupedPrices["Refined Products"].push(data);
      } else if (code.includes("GOLD") || code.includes("SILVER")) {
        groupedPrices["Precious Metals"].push(data);
      } else if (code === "EUR_USD" || code === "GBP_USD") {
        groupedPrices["Forex"].push(data);
      } else {
        groupedPrices["Other"].push(data);
      }
    }

    for (const [group, items] of Object.entries(groupedPrices)) {
      if (items.length === 0) continue;

      sections.push(`## ${group}\n`);
      for (const item of items) {
        const info = COMMODITY_INFO[item.code] || {
          name: item.code,
          unit: "unit",
        };
        let line = `- **${info.name}**: ${formatQuoteAmount(
          item.price,
          item.currency,
        )}`;

        if (item.change_24h_percent !== undefined) {
          const sign = item.change_24h_percent >= 0 ? "+" : "";
          line += ` (${sign}${item.change_24h_percent.toFixed(1)}%)`;
        }

        sections.push(line);
      }
      sections.push("");
    }

    if (category === "all") {
      sections.push(
        `_Showing all ${shownCodes.length} codes the API returned for this account._`,
      );
    } else {
      sections.push(
        `_Coverage: showing ${shownCodes.length} of the ${availableCodes.length} codes the API returned for this account. The '${category}' filter is a curated benchmark list, not an enumeration of the catalog — use category "all" for everything the API returned, or opa_list_commodities for the full code list._`,
      );
      if (requestedButAbsent.length > 0) {
        sections.push(
          `_Not returned by the API for this account: ${requestedButAbsent.join(", ")}._`,
        );
      }
    }

    sections.push(
      `\n_Updated: ${new Date(response.data.data.timestamp).toLocaleString(
        "en-US",
        { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" },
      )} UTC | Data from [OilPriceAPI](https://oilpriceapi.com)_`,
    );

    return textResult(
      await appendResponseProvenance(sections.join("\n"), outcome, {
        auditReceipt: true,
        label: "market_overview",
      }),
    );
  },
);

server.registerTool(
  "opa_compare_prices",
  {
    title: "Compare Commodity Prices",
    description:
      "Compare current prices between 2-5 commodities side by side. Use when the user asks to compare commodities (e.g., 'Brent vs WTI', 'US gas vs EU gas'). Returns each commodity's price with 24h changes, plus the spread if comparing two same-currency commodities. Accepts natural language or codes.",
    inputSchema: {
      commodities: z
        .array(z.string())
        .min(2)
        .max(5)
        .describe(
          "List of 2-5 commodity names or codes to compare (e.g., ['brent', 'wti'] or ['NATURAL_GAS_USD', 'DUTCH_TTF_EUR'])",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ commodities }) => {
    // Keyless demo mode (#16): compare within the demo set.
    if (!getApiKey()) return demoComparePricesResult(commodities);

    const results: PriceData[] = [];
    const signedLegs: Array<{
      code: string;
      outcome: ApiRequestOutcome<ApiResponse<PriceData>>;
    }> = [];
    let billingNotice: BillingNotice | null = null;
    // #104: what the caller asked for and did not get. Both lists used to be
    // rendered ONLY when fewer than two commodities came back, so a 3-way
    // request that half-succeeded returned a clean 2-way comparison with no
    // trace of the third.
    const errors: string[] = [];
    const unavailable: string[] = [];

    for (const commodity of commodities) {
      const resolved = resolveOrError(commodity);
      if ("error" in resolved) {
        errors.push(commodity);
        continue;
      }

      const outcome = await requestApi<ApiResponse<PriceData>>(
        `/v1/prices/latest?by_code=${resolved.code}`,
      );
      if (!billingNotice) {
        billingNotice =
          outcome.billingNotice ?? extractBillingNotice(outcome.headers);
      }

      if (outcome.data?.status === "success") {
        results.push(outcome.data.data);
        if (outcome.headers && extractSignatureHeaders(outcome.headers)) {
          signedLegs.push({ code: resolved.code, outcome });
        }
        continue;
      }
      unavailable.push(
        resolved.code === commodity
          ? commodity
          : `${commodity} (code: ${resolved.code})`,
      );
    }

    if (results.length < 2) {
      let msg =
        "Could not retrieve enough price data for comparison (need at least 2).";
      if (errors.length > 0) {
        msg += ` Unrecognized commodities: ${errors.join(", ")}. Use opa_list_commodities to see valid codes.`;
      }
      if (unavailable.length > 0) {
        msg += ` No price returned for: ${unavailable.join(", ")}.`;
      }
      return errorResult(msg);
    }

    const complete = errors.length === 0 && unavailable.length === 0;

    const sections = [
      complete
        ? "# Price Comparison\n"
        : `# Price Comparison (${results.length} of ${commodities.length} requested)\n`,
    ];

    for (const data of results) {
      sections.push(formatPrice(data));
      sections.push("");
    }

    if (!complete) {
      sections.push("## Not compared\n");
      if (errors.length > 0) {
        sections.push(
          `- Not recognized as a commodity: ${errors.join(", ")}. Use opa_list_commodities to see valid codes.`,
        );
      }
      if (unavailable.length > 0) {
        sections.push(
          `- Requested, but the API returned no current price: ${unavailable.join(", ")}.`,
        );
      }
      sections.push("");
    }

    // The spread is only ever about the pair the caller NAMED. Computing it
    // from whatever two happened to come back states a number for a different
    // pair than the one asked about, and nothing in the output says so (#104).
    if (commodities.length === 2 && results.length === 2 && complete) {
      const [a, b] = results;
      const info0 = COMMODITY_INFO[a.code]?.name || a.code;
      const info1 = COMMODITY_INFO[b.code]?.name || b.code;
      const quote = (p: PriceData) =>
        `${p.currency ?? "an unreported currency"}${p.unit ? `/${p.unit}` : ""}`;

      if (!a.currency || !b.currency) {
        // Two records that both omit `currency` compared equal under the old
        // `a.currency === b.currency` guard, so a €/MWh gas price could be
        // subtracted from a $/bbl crude price.
        sections.push(
          `_Spread not computed: ${!a.currency ? info0 : info1} did not report a currency, so there is no unit the difference could be stated in._`,
        );
      } else if (a.currency !== b.currency) {
        sections.push(
          `_Spread not computed: ${info0} is quoted in ${quote(a)} and ${info1} in ${quote(b)}. Subtracting across currencies would produce a number in no unit._`,
        );
      } else {
        const spread = Math.abs(a.price - b.price);
        sections.push(
          `**Spread**: ${formatQuoteAmount(spread, a.currency)} (${info0} vs ${info1})`,
        );
      }
    }

    sections.push(`\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`);

    if (billingNotice) {
      sections.push(`\n${formatBillingNotice(billingNotice)}`);
    }
    for (const leg of signedLegs) {
      const provenance = await verifyApiResponseSignature(
        leg.outcome.headers,
        leg.outcome.rawBytes,
        { apiBase: API_BASE },
      );
      if (provenance) {
        sections.push(
          `\n${formatSignatureProvenance(provenance, { auditReceipt: true, label: leg.code })}`,
        );
      }
    }

    return textResult(sections.join("\n"));
  },
);

server.registerTool(
  "opa_list_commodities",
  {
    title: "List Available Commodities",
    description:
      "List the account-visible commodities returned by the live API. Use when the user asks what commodities are available for this account, what codes to use, or when another tool returns a 'commodity not recognized' error. Results are grouped by category. Dataset access varies by account entitlement. No parameters needed.",
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    // Keyless demo mode (#16): list the demo commodity set.
    if (!getApiKey()) return demoListCommoditiesResult();

    // The live catalogue is the ONLY source for this tool. There is no static
    // substitute (#85): the tool promises "the account-visible commodities
    // returned by the live API", and a hardcoded list is neither account-scoped
    // nor current — it was 19 of the 604 codes production serves.
    const outcome = await requestApi<
      ApiResponse<{
        commodities: Array<{
          code: string;
          name: string;
          category: string;
          currency: string;
          unit?: string;
        }>;
      }>
    >("/v1/commodities");
    const response = outcome.data;

    if (response?.status !== "success") {
      return errorResult(
        describeRequestFailure("The commodity catalog", outcome),
      );
    }

    const commodities = response.data?.commodities;
    if (!Array.isArray(commodities)) {
      return errorResult(
        "The commodity catalog could not be read: the API returned a success envelope with no `commodities` list. Retry shortly; if it persists the response shape has changed.",
      );
    }

    if (commodities.length === 0) {
      return textResult(
        "# Available Commodities (0)\n\n" +
          "The API returned an empty catalog for this account — no commodities are currently visible to it. " +
          "This is the account's real catalog, not a failed lookup. " +
          "Check the account's plan and entitlements with opa_get_plans.",
      );
    }

    const grouped: Record<string, Array<{ code: string; name: string }>> = {};

    for (const c of commodities) {
      const cat = c.category || "Other";
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push({ code: c.code, name: c.name });
    }

    const sections = [
      `# Available Commodities (${commodities.length} total)\n`,
    ];

    for (const [category, items] of Object.entries(grouped)) {
      sections.push(`## ${category}`);
      for (const item of items) {
        sections.push(`- \`${item.code}\` — ${item.name}`);
      }
      sections.push("");
    }

    sections.push(
      "_You can use natural language like 'brent oil' or 'natural gas' — the server translates it to the right code._",
    );

    return textResult(sections.join("\n"));
  },
);

server.registerTool(
  "opa_get_history",
  {
    title: "Get Price History",
    description:
      "Get historical price data for a commodity over a time period. Use when the user asks about price trends, historical prices, or how a commodity has performed over time. Returns high, low, average, change, and data point count. Periods: day (24h), week (7d), month (30d), year (365d). Supports point-in-time filtering via stored observation and revision timestamps. Observation-dated bulk backfills may appear in an earlier as_of result because their actual load time cannot be reconstructed. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      commodity: z
        .string()
        .describe("Commodity name or code (e.g., 'brent', 'WTI_USD')"),
      period: z
        .enum(["day", "week", "month", "year"])
        .default("month")
        .describe("Time period: day, week, month, or year (default: month)"),
      as_of: z
        .string()
        .optional()
        .describe(
          "Optional ISO8601 date/datetime for filtering by stored observation and covered revision timestamps, e.g. '2026-06-02'. Must not be in the future. Observation-dated bulk backfills may appear in an earlier as_of result because actual load time cannot be reconstructed. Revision-correction coverage since 2026-07-28.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ commodity, period, as_of }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_history");

    const resolved = resolveOrError(commodity);
    if ("error" in resolved) return resolved.error;

    const asOfQuery = as_of ? `&as_of=${encodeURIComponent(as_of)}` : "";
    const outcome = await requestApi<ApiResponse<HistoricalPriceData>>(
      `/v1/prices/past_${period}?by_code=${resolved.code}${asOfQuery}`,
    );
    const response = outcome.data;

    if (
      !response ||
      response.status !== "success" ||
      !response.data.prices?.length
    ) {
      return errorResult(
        describeUnavailable(
          `Historical data for '${commodity}' (code: ${resolved.code}) over the past ${period}`,
          outcome,
          `No historical data found for '${commodity}' (code: ${resolved.code}) over the past ${period}. The API answered but the series has no observations in this window.`,
        ),
      );
    }

    const info = COMMODITY_INFO[resolved.code] || {
      name: resolved.code,
      unit: "unit",
    };
    const prices = response.data.prices;
    // The code SUFFIX lies: NATURAL_GAS_GBP is quoted in GBp (pence), so
    // "_GBP" -> "£" overstated it 100x. Every history row carries its own
    // `currency` and `unit` — verified live 2026-09-13 on
    // GET /v1/prices/past_week?by_code=NATURAL_GAS_GBP.
    const currency = prices.find((p) => p.currency)?.currency;
    const apiUnit = prices.find((p) => p.unit)?.unit;
    const latest = prices[0];
    const oldest = prices[prices.length - 1];
    const high = Math.max(...prices.map((p) => p.price));
    const low = Math.min(...prices.map((p) => p.price));
    const avg = prices.reduce((sum, p) => sum + p.price, 0) / prices.length;
    const change = latest.price - oldest.price;
    const changePct = (change / oldest.price) * 100;

    const sections = [
      `# ${info.name} — Past ${period.charAt(0).toUpperCase() + period.slice(1)}\n`,
      `- **Latest**: ${formatQuote(latest.price, currency, apiUnit, info.unit)}`,
      `- **High**: ${formatQuoteAmount(high, currency)}`,
      `- **Low**: ${formatQuoteAmount(low, currency)}`,
      `- **Average**: ${formatQuoteAmount(avg, currency)}`,
      `- **Change**: ${formatQuoteDelta(change, currency)} (${change >= 0 ? "+" : ""}${changePct.toFixed(1)}%)`,
      `- **Data Points**: ${prices.length}`,
      `\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`,
    ];

    return textResult(sections.join("\n"));
  },
);

// ---------------------------------------------------------------------------
// Date-range price history (#123)
//
// GET /v1/prices/historical, verified against oilpriceapi-api origin/main
// (V1::PricesController#historical) and live on 2026-10-15:
//   - by_code takes up to HISTORICAL_MAX_CODES = 5 comma-separated codes; a
//     sixth is refused with 422 TOO_MANY_COMMODITIES.
//   - interval is normalised by IntervalNormalizer (raw, hourly, daily,
//     weekly, monthly). Aggregated intervals page up to 500 rows per page;
//     totals travel only in the X-Total / X-Total-Pages headers.
//   - start_date/end_date are ISO dates; a future start_date or start after
//     end is a 400 JSend "fail". There is no maximum range on this endpoint.
//   - The window is clamped to the account's plan history depth
//     (User#historical_depth_limit_days); metadata.start_at reports the
//     effective start, so a clamp is visible only by comparing the two.
//   - Not behind require_paid_tier_for_historical (that gate covers only the
//     past_* windows), so a 402/403 here is whatever the API decides; it is
//     surfaced through requestApi's gate error with the API's own text.
// ---------------------------------------------------------------------------

export const HISTORY_RANGE_MAX_CODES = 5;
export const HISTORY_RANGE_MAX_PER_PAGE = 500;
export const HISTORY_RANGE_DEFAULT_PER_PAGE = 250;
export const HISTORY_RANGE_INTERVALS = [
  "hourly",
  "daily",
  "weekly",
  "monthly",
] as const;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A YYYY-MM-DD string that names a real calendar day, as a UTC Date. */
export function parseIsoDate(value: string): Date | null {
  if (!ISO_DATE.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10) === value ? date : null;
}

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

interface HistoryRangeRow {
  price?: number;
  code?: string;
  currency?: string;
  unit?: string;
  created_at?: string;
}

interface HistoryRangeMissing {
  code?: string;
  reason?: string;
  message?: string;
}

interface HistoryRangeDisclosure {
  instrument?: string;
  display_name?: string;
  contract_reference?: string;
  spot_counterpart?: string;
}

interface HistoryRangeData {
  prices?: HistoryRangeRow[];
  missing?: HistoryRangeMissing[];
  metadata?: {
    interval?: string;
    start_at?: string;
    end_at?: string;
    availability?: { missing?: HistoryRangeMissing[] };
    instrument_disclosures?: HistoryRangeDisclosure[];
  };
}

function headerInt(
  headers: ApiRequestOutcome<unknown>["headers"],
  name: string,
): number | null {
  const raw = headers?.get(name);
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function historyRowLabel(createdAt: string, interval: string): string {
  return interval === "hourly"
    ? `${createdAt.slice(0, 10)} ${createdAt.slice(11, 16)}`
    : createdAt.slice(0, 10);
}

export function formatHistoryRange(options: {
  codes: string[];
  startDate: string;
  endDate: string | undefined;
  interval: string;
  page: number;
  perPage: number;
  data: HistoryRangeData;
  headers?: ApiRequestOutcome<unknown>["headers"];
}): string {
  const { codes, startDate, endDate, interval, page, perPage, data } = options;
  const rows = (data.prices ?? []).filter(
    (row): row is HistoryRangeRow & { price: number; created_at: string } =>
      typeof row.price === "number" &&
      Number.isFinite(row.price) &&
      typeof row.created_at === "string" &&
      row.created_at.length >= 10,
  );
  const metadata = data.metadata ?? {};
  const missing = metadata.availability?.missing ?? data.missing ?? [];
  const total = headerInt(options.headers, "X-Total");
  const totalPages = headerInt(options.headers, "X-Total-Pages");

  const effectiveStart =
    typeof metadata.start_at === "string" ? metadata.start_at.slice(0, 10) : null;
  const effectiveEnd =
    typeof metadata.end_at === "string" ? metadata.end_at.slice(0, 10) : null;

  const lines = [
    `# Price history — ${codes.join(", ")}`,
    "",
    `- **Window requested**: ${startDate} to ${endDate ?? "today"} (${interval}, UTC buckets)`,
  ];
  if (effectiveStart || effectiveEnd) {
    lines.push(
      `- **Window applied by the API**: ${effectiveStart ?? startDate} to ${effectiveEnd ?? endDate ?? "today"}`,
    );
  }
  if (effectiveStart && effectiveStart > startDate) {
    lines.push(
      `- **Note**: the API started this window at ${effectiveStart}, later than the requested ${startDate}. That is the account's plan history depth; rows before ${effectiveStart} were not returned. Check access with opa_get_plans.`,
    );
  }
  const pageLine =
    totalPages !== null
      ? `- **Page**: ${page} of ${totalPages}${total !== null ? ` (${total} rows in the window)` : ""}, ${rows.length} rows on this page`
      : `- **Page**: ${page}, ${rows.length} rows on this page (page size ${perPage})`;
  lines.push(pageLine);
  lines.push(
    "- _Pages run newest first: page 1 holds the most recent rows and higher pages go back in time. Within a page each table is oldest to newest._",
  );

  const byCode = new Map<string, typeof rows>();
  for (const row of rows) {
    const code = row.code ?? codes[0];
    const list = byCode.get(code) ?? [];
    list.push(row);
    byCode.set(code, list);
  }

  const disclosures = metadata.instrument_disclosures ?? [];
  for (const code of [...byCode.keys()]) {
    const list = byCode
      .get(code)!
      .slice()
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    const currency = list.find((r) => r.currency)?.currency;
    const unit = describeUnit(list.find((r) => r.unit)?.unit);
    const basis = [currency, unit ? `per ${unit}` : ""].filter(Boolean).join(" ");
    const name = COMMODITY_INFO[code]?.name;
    lines.push(
      "",
      `## ${name ? `${name} (${code})` : code}${basis ? ` — ${basis}` : ""}`,
      "",
      `${list.length} rows, ${list[0].created_at.slice(0, 10)} to ${list[list.length - 1].created_at.slice(0, 10)}`,
      "",
      `| ${interval === "daily" ? "Date (UTC)" : interval === "hourly" ? "Hour (UTC)" : "Period start (UTC)"} | Price |`,
      "| --- | --- |",
      ...list.map(
        (r) => `| ${historyRowLabel(r.created_at, interval)} | ${r.price} |`,
      ),
    );
  }

  const named = disclosures.filter(
    (d) => typeof d.display_name === "string" && d.display_name.trim(),
  );
  if (named.length) {
    lines.push("", "**Instrument notes from the API**");
    for (const d of named) {
      const parts = [d.display_name!.trim()];
      if (d.contract_reference) parts.push(`(${d.contract_reference})`);
      let line = `- ${parts.join(" ")}`;
      if (d.instrument === "front_month_futures") {
        line += ": an exchange front-month futures series, not a physical spot assessment";
      }
      if (d.spot_counterpart) line += `; spot series: ${d.spot_counterpart}`;
      lines.push(`${line}.`);
    }
  }

  // The API's missing-code probe can time out and report a code as having no
  // rows on the same response that carries its rows (verified live
  // 2026-10-15, OilpriceAPI/oilpriceapi-api#8496). Rows on the page win.
  const missingLines = missing
    .filter((m) => typeof m.code === "string" && !byCode.has(m.code))
    .map(
      (m) =>
        `- ${m.code}: ${m.message?.trim() || m.reason || "no rows returned in this window"}`,
    );
  if (missingLines.length) {
    lines.push("", "**The API reports no rows in this window for**", ...missingLines);
  }

  if (totalPages !== null) {
    if (page < totalPages) {
      lines.push(
        "",
        `⚠ Partial answer: this is page ${page} of ${totalPages}. Call opa_get_history_range again with the same arguments and page: ${page + 1} for the next rows.`,
      );
    } else if (rows.length) {
      lines.push("", `_This page completes the window (page ${page} of ${totalPages})._`);
    }
  } else if (rows.length >= perPage) {
    lines.push(
      "",
      `⚠ This answer may be partial: the page is full (${rows.length} of ${perPage}) and the API did not report a page count. Call again with page: ${page + 1} to check for more rows.`,
    );
  }

  lines.push("", `_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
  return lines.join("\n");
}

server.registerTool(
  "opa_get_history_range",
  {
    title: "Get Price History for a Date Range",
    description:
      "Get dated price rows for up to 5 commodities between a start date and an optional end date (YYYY-MM-DD, UTC), aggregated hourly, daily, weekly or monthly. Use when the user needs the actual series (e.g. daily Brent and heating oil from 2025-01-01 to 2025-06-30) rather than summary statistics over a fixed window, which opa_get_history returns. Results are paged at up to 500 rows per page across all requested codes, newest rows first: page 1 holds the most recent dates and later pages go back in time; within a page each code's rows are listed oldest to newest. The answer states the page count and says when more pages exist. The API clamps the start date to the account's plan history depth and the answer reports the window the API actually applied. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      commodities: z
        .array(z.string().min(1).max(64))
        .min(1)
        .max(HISTORY_RANGE_MAX_CODES)
        .describe(
          "1-5 commodity names or codes (e.g. ['brent', 'HEATING_OIL_USD']). The API refuses more than 5 codes per request.",
        ),
      start_date: z
        .string()
        .regex(ISO_DATE)
        .describe("Inclusive start date, YYYY-MM-DD (UTC). Must not be in the future."),
      end_date: z
        .string()
        .regex(ISO_DATE)
        .optional()
        .describe(
          "Inclusive end date, YYYY-MM-DD (UTC). Defaults to today; a future end date is capped to now by the API.",
        ),
      interval: z
        .enum(HISTORY_RANGE_INTERVALS)
        .default("daily")
        .describe("Aggregation bucket: hourly, daily, weekly or monthly (default: daily)."),
      page: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .default(1)
        .describe("1-based page number (default: 1)."),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(HISTORY_RANGE_MAX_PER_PAGE)
        .default(HISTORY_RANGE_DEFAULT_PER_PAGE)
        .describe(
          `Rows per page across all requested codes, 1-${HISTORY_RANGE_MAX_PER_PAGE} (default: ${HISTORY_RANGE_DEFAULT_PER_PAGE}).`,
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({
    commodities,
    start_date,
    end_date,
    interval: requestedInterval,
    page: requestedPage,
    per_page: requestedPerPage,
  }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_history_range");
    // Defaults are re-applied here: the live-contract run and unit tests call
    // the handler directly, without the schema's defaults.
    const interval = requestedInterval ?? "daily";
    const page = requestedPage ?? 1;
    const per_page = requestedPerPage ?? HISTORY_RANGE_DEFAULT_PER_PAGE;

    const start = parseIsoDate(start_date);
    if (!start) {
      return errorResult(
        `start_date '${start_date}' is not a valid calendar date. Use YYYY-MM-DD.`,
      );
    }
    if (start_date > utcToday()) {
      return errorResult(
        `start_date ${start_date} is in the future (today is ${utcToday()} UTC). History starts no later than today.`,
      );
    }
    if (end_date !== undefined) {
      if (!parseIsoDate(end_date)) {
        return errorResult(
          `end_date '${end_date}' is not a valid calendar date. Use YYYY-MM-DD.`,
        );
      }
      if (start_date > end_date) {
        return errorResult(
          `start_date ${start_date} is after end_date ${end_date}; start_date must be on or before end_date.`,
        );
      }
    }

    const codes: string[] = [];
    for (const commodity of commodities) {
      const resolved = resolveOrError(commodity);
      if ("error" in resolved) return resolved.error;
      if (!codes.includes(resolved.code)) codes.push(resolved.code);
    }

    const query = new URLSearchParams({
      by_code: codes.join(","),
      start_date,
      ...(end_date ? { end_date } : {}),
      interval,
      page: String(page),
      per_page: String(per_page),
    });
    const outcome = await requestApi<ApiResponse<HistoryRangeData>>(
      `/v1/prices/historical?${query.toString().replace(/%2C/g, ",")}`,
    );
    const response = outcome.data;
    const label = `Price history for ${codes.join(", ")} from ${start_date} to ${end_date ?? "today"}`;

    if (!response || response.status !== "success" || !response.data) {
      return errorResult(
        describeUnavailable(
          label,
          outcome,
          `${label} could not be read: the API answered without a success envelope.`,
        ),
      );
    }

    const rows = response.data.prices ?? [];
    if (!Array.isArray(rows) || rows.length === 0) {
      // Review D1: the plan's history-depth clamp can move the start past the
      // requested end. The API then answers 0 rows with metadata.start_at
      // after the requested start (V1::PricesController#historical,
      // oilpriceapi-api f933a69f6). The data exists; the plan excludes it.
      const appliedStart =
        typeof response.data.metadata?.start_at === "string"
          ? response.data.metadata.start_at.slice(0, 10)
          : null;
      if (appliedStart && appliedStart > start_date) {
        return errorResult(
          `The account's plan history depth starts at ${appliedStart}, so the API applied the window from ${appliedStart} instead of ${start_date}. None of the requested range ${start_date} to ${end_date ?? "today"} falls inside it, so no rows were returned for ${codes.join(", ")}. This is a plan limit, not missing data. Check access and longer-history plans with opa_get_plans.`,
        );
      }
      // Review D2: a page past the end is a paging error, not missing data.
      const totalPages = headerInt(outcome.headers, "X-Total-Pages");
      if (totalPages !== null && totalPages > 0 && page > totalPages) {
        const total = headerInt(outcome.headers, "X-Total");
        return errorResult(
          `Page ${page} is past the last page (${totalPages}) for ${codes.join(", ")} between ${start_date} and ${end_date ?? "today"}${total !== null ? ` (${total} rows at ${per_page} per page)` : ""}. Request page ${totalPages} or lower.`,
        );
      }
      const missing =
        response.data.metadata?.availability?.missing ??
        response.data.missing ??
        [];
      const reasons = missing
        .filter((m) => typeof m.code === "string")
        .map((m) => `${m.code}: ${m.message?.trim() || m.reason || "no rows"}`);
      return errorResult(
        `No price rows for ${codes.join(", ")} between ${start_date} and ${end_date ?? "today"} (${interval}, page ${page}). The API answered; this is a data-availability fact about the window.` +
          (reasons.length ? ` ${reasons.join(" ")}` : ""),
      );
    }

    return textResult(
      formatHistoryRange({
        codes,
        startDate: start_date,
        endDate: end_date,
        interval,
        page,
        perPage: per_page,
        data: response.data,
        headers: outcome.headers,
      }),
    );
  },
);

/** Unit, trading date, staleness and caveats for a settlement-curve family. */
function settlementCurveContext(
  slug: SettlementCurveFamily,
  data: SettlementCurveData | SettlementHistoryData,
): { unit: string; lines: string[] } {
  const basis = FUTURES_INSTRUMENT_QUOTE[slug];
  const unit = data.unit ?? `${basis.currency} per ${basis.unit}`;
  const lines = [
    `- **Unit**: ${unit}. No currency conversion is applied.`,
    `- _${SETTLEMENT_CURVE_NOTES[slug]}_`,
  ];
  if (data.note) lines.push(`- _${data.note}_`);
  return { unit, lines };
}

async function settlementCurveResult(
  slug: SettlementCurveFamily,
  view: "nearest" | "curve",
  date?: string,
) {
  const name = FUTURES_CONTRACT_NAMES[slug];
  const outcome = await requestApi<SettlementCurveData>(
    `/v1/futures/${slug}${date ? `?date=${date}` : ""}`,
  );
  const data = outcome.data;
  const contracts = (data?.contracts ?? []).filter((c) =>
    Number.isFinite(c.settlement),
  );
  const nearest = contracts.find((c) => c.period === "month") ?? contracts[0];
  if (!data || !nearest) {
    return errorResult(
      describeUnavailable(
        `${name} settlements${date ? ` for ${date}` : ""}`,
        outcome,
        `No ${name} settlements${date ? ` for ${date}` : ""}. Weekends and exchange holidays have none.`,
      ),
    );
  }

  const { unit, lines } = settlementCurveContext(slug, data);
  const text = [
    `# ${name} Futures${view === "curve" ? " Settlement Curve" : ""}`,
    "",
    ...(view === "nearest"
      ? [
          `**Nearest listed contract (${nearest.contract})**: ${nearest.settlement} ${unit}`,
          "",
        ]
      : []),
    `- **Trading date**: ${reportedValue(data.trade_date)}${data.stale ? " (⚠ stale: no newer curve is available)" : ""}`,
    ...lines,
    ...(view === "curve"
      ? [
          "",
          "| Contract | Period | Delivery | Settlement | Derived |",
          "| --- | --- | --- | --- | --- |",
          ...contracts.map(
            (c) =>
              `| ${c.contract} | ${c.period} | ${reportedValue(c.delivery_start)} to ${reportedValue(c.delivery_end)} | ${c.settlement} | ${c.derived ? "yes" : "no"} |`,
          ),
        ]
      : []),
    "",
    "_Data from [OilPriceAPI](https://oilpriceapi.com)_",
  ].join("\n");

  return textResult(
    await appendResponseProvenance(text, outcome, {
      auditReceipt: true,
      label: `futures/${slug}`,
    }),
  );
}

server.registerTool(
  "opa_get_futures",
  {
    title: "Get Futures Price",
    description:
      "Get the latest front-month futures contract price for energy commodities. Use canonical instrument slugs: brent, wti, gasoil, natural-gas, ttf-gas, lng-jkm, eu-carbon, uk-carbon, nbp-gas, or irish-power. Contract codes and older venue slugs remain compatibility inputs. UK NBP gas (nbp-gas) is quoted in pence per therm and Irish power (irish-power) in EUR per MWh. For the forward curve returned for this account, use opa_get_futures_curve instead. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      contract: z
        .enum(FUTURES_CONTRACTS)
        .default("brent")
        .describe(
          "Canonical instrument slug (recommended): brent, wti, gasoil, natural-gas, ttf-gas, lng-jkm, eu-carbon, uk-carbon, nbp-gas, or irish-power. Contract codes and legacy venue slugs remain accepted for compatibility (default: brent).",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ contract }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_futures");

    const slug = FUTURES_CONTRACT_SLUGS[contract];
    if (isSettlementCurveFamily(slug)) {
      return settlementCurveResult(slug, "nearest");
    }
    // Latest = GET /v1/futures/{slug} (no /latest, no ?contract= query param).
    const outcome = await requestApi<FuturesLatestData>(`/v1/futures/${slug}`);
    const response = outcome.data;

    if (!response || !response.contracts?.length) {
      return errorResult(
        describeUnavailable(
          `Futures data for ${FUTURES_CONTRACT_NAMES[contract]} (${contract})`,
          outcome,
          `No futures data available for ${FUTURES_CONTRACT_NAMES[contract]} (${contract}). The API answered but returned no contracts for this instrument.`,
        ),
      );
    }

    const contractName = FUTURES_CONTRACT_NAMES[contract];
    const front = response.front_month ?? response.contracts[0];
    // The response currency is authoritative; the instrument's contract
    // specification is the fallback. Neither is ever assumed to be USD (#87).
    const basis = FUTURES_INSTRUMENT_QUOTE[slug];

    let text = `# ${contractName} Futures (${contract})\n\n`;
    text += `**Front Month (${reportedValue(front.contract_month)})**: ${formatFuturesPrice(front.last_price, front.currency, basis)}`;
    if (front.change_percent !== undefined && front.change_percent !== null) {
      text += ` (${front.change_percent >= 0 ? "+" : ""}${front.change_percent.toFixed(2)}%)`;
    }
    text += `\n\n_${describeQuoteBasis(front.currency, basis)}. No currency conversion is applied._`;
    if (response.source) {
      text += `\n\n_Source: ${response.source}_`;
    }
    text += `\n\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;

    return textResult(
      await appendResponseProvenance(text, outcome, {
        auditReceipt: true,
        label: `futures/${slug}`,
      }),
    );
  },
);

server.registerTool(
  "opa_get_futures_curve",
  {
    title: "Get Futures Curve",
    description:
      "Get the futures forward-curve contracts returned for this account. Use canonical instrument slugs: brent, wti, gasoil, natural-gas, ttf-gas, lng-jkm, eu-carbon, uk-carbon, nbp-gas, or irish-power. Contract codes and older venue slugs remain compatibility inputs. Returns available contract months with settlement prices plus market-structure analysis. nbp-gas (UK NBP gas, pence per therm) and irish-power (Irish SEM baseload power, EUR per MWh) return daily settlements for one trading date by month, quarter and year, plus seasons for NBP; NBP quarters, seasons and years are averages derived from the months, and Irish power is thinly traded, so a settlement may be an exchange estimate. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      contract: z
        .enum(FUTURES_CONTRACTS)
        .default("brent")
        .describe(
          "Canonical instrument slug (recommended): brent, wti, gasoil, natural-gas, ttf-gas, lng-jkm, eu-carbon, uk-carbon, nbp-gas, or irish-power. Contract codes and legacy venue slugs remain accepted for compatibility (default: brent).",
        ),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe(
          "Trading date, YYYY-MM-DD, for nbp-gas and irish-power only. Defaults to the latest available date.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ contract, date }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_futures_curve");

    const slug = FUTURES_CONTRACT_SLUGS[contract];
    if (date && !isSettlementCurveFamily(slug)) {
      return errorResult(
        "date is supported for nbp-gas and irish-power only. Omit it for the latest curve.",
      );
    }
    if (date && !futuresHistoryDate(date)) {
      return errorResult(
        `date '${date}' is not a valid calendar date. Use YYYY-MM-DD.`,
      );
    }
    if (isSettlementCurveFamily(slug)) {
      return settlementCurveResult(slug, "curve", date);
    }
    // Curve = GET /v1/futures/{slug}/curve (no generic ?contract= route).
    const outcome = await requestApi<FuturesCurveData>(
      `/v1/futures/${slug}/curve`,
    );
    const response = outcome.data;

    if (!response || !response.contracts?.length) {
      return errorResult(
        describeUnavailable(
          `Futures curve data for ${FUTURES_CONTRACT_NAMES[contract]} (${contract})`,
          outcome,
          `No futures curve data available for ${FUTURES_CONTRACT_NAMES[contract]} (${contract}). The API answered but returned no curve points for this instrument.`,
        ),
      );
    }

    const contractName = FUTURES_CONTRACT_NAMES[contract];
    const contracts = response.contracts;
    // The curve endpoint sends no currency field (verified live 2026-09-13),
    // so the instrument's contract specification is the source here. Any
    // currency the API does send still wins (#87).
    const basis = FUTURES_INSTRUMENT_QUOTE[slug];
    const responseCurrency = response.currency ?? contracts[0]?.currency;

    let text = `# ${contractName} Futures Curve (${contract})\n\n`;
    text += `_${describeQuoteBasis(responseCurrency, basis)}. No currency conversion is applied._\n\n`;
    text += `| Month | Settlement |\n|-------|------------|\n`;

    for (const c of contracts) {
      text += `| ${c.contract_month} | ${formatFuturesPrice(c.settlement_price, c.currency ?? responseCurrency, basis)} |\n`;
    }

    const front = contracts[0].settlement_price;
    const back = contracts[contracts.length - 1].settlement_price;
    // Prefer the API's own curve classification when present.
    const structure =
      response.curve_type ?? (front > back ? "backwardation" : "contango");
    text += `\n**Market Structure**: ${structure} (front ${formatFuturesPrice(front, responseCurrency, basis)} vs back ${formatFuturesPrice(back, responseCurrency, basis)})`;
    text += `\n\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;

    return textResult(
      await appendResponseProvenance(text, outcome, {
        auditReceipt: true,
        label: `futures/${slug}/curve`,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Composite forward strip (opa_get_forward_strip) & upstream underwriting
// price deck (opa_get_upstream_deck).
// ---------------------------------------------------------------------------

export const FORWARD_STRIP_LEG_BUDGET_MS = 15_000;
export const UPSTREAM_DECK_LEG_BUDGET_MS = 15_000;

export const FORWARD_STRIP_CANONICAL_SLUGS = [
  "wti",
  "brent",
  "natural-gas",
  "gasoil",
  "ttf-gas",
  "lng-jkm",
  "eu-carbon",
  "uk-carbon",
] as const;

export type ForwardStripSlug = (typeof FORWARD_STRIP_CANONICAL_SLUGS)[number];

const FORWARD_STRIP_USER_SLUGS = [
  "wti",
  "brent",
  "natural-gas",
  "gasoil",
  "ttf",
  "jkm",
  "eu-carbon",
  "uk-carbon",
] as const;

const FORWARD_STRIP_ALIAS_MAP: Record<string, ForwardStripSlug> = {
  wti: "wti",
  cl: "wti",
  "ice-wti": "wti",
  "wti-crude": "wti",
  brent: "brent",
  bz: "brent",
  "ice-brent": "brent",
  "brent-crude": "brent",
  "natural-gas": "natural-gas",
  natural_gas: "natural-gas",
  natgas: "natural-gas",
  "nat-gas": "natural-gas",
  ng: "natural-gas",
  "henry-hub": "natural-gas",
  henry_hub: "natural-gas",
  gasoil: "gasoil",
  g: "gasoil",
  qs: "gasoil",
  "ice-gasoil": "gasoil",
  lsgo: "gasoil",
  ttf: "ttf-gas",
  "ttf-gas": "ttf-gas",
  ttf_gas: "ttf-gas",
  "dutch-ttf": "ttf-gas",
  jkm: "lng-jkm",
  "lng-jkm": "lng-jkm",
  lng_jkm: "lng-jkm",
  "jkm-lng": "lng-jkm",
  "eu-carbon": "eu-carbon",
  eu_carbon: "eu-carbon",
  eua: "eu-carbon",
  "eua-carbon": "eu-carbon",
  "uk-carbon": "uk-carbon",
  uk_carbon: "uk-carbon",
  uka: "uk-carbon",
  "uka-carbon": "uk-carbon",
};

const FORWARD_STRIP_DISPLAY_NAMES: Record<ForwardStripSlug, string> = {
  wti: "WTI Crude",
  brent: "Brent Crude",
  "natural-gas": "Natural Gas (Henry Hub)",
  gasoil: "Gasoil",
  "ttf-gas": "European TTF Natural Gas",
  "lng-jkm": "LNG JKM (Asia)",
  "eu-carbon": "EU Carbon Allowance (EUA)",
  "uk-carbon": "UK Carbon Allowance (UKA)",
};

export function resolveForwardStripSlug(input: string): ForwardStripSlug | null {
  const key = input.trim().toLowerCase().replace(/\s+/g, "-");
  return FORWARD_STRIP_ALIAS_MAP[key] ?? null;
}

function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Resolve Cal+1..Cal+5 calendar strips from API-provided `cal_strips` when
 * present, or compute equal-weighted 12-month calendar year averages directly
 * from `contracts`. Only complete 12-month calendar years (01..12) are emitted.
 */
export function computeCalendarStrips(
  contracts: FuturesCurveContract[],
  options: { analysisDate?: string; apiCalStrips?: unknown } = {},
): FuturesCalStrip[] {
  if (Array.isArray(options.apiCalStrips) && options.apiCalStrips.length > 0) {
    const valid: FuturesCalStrip[] = [];
    for (const item of options.apiCalStrips) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const label = typeof row.label === "string" ? row.label.trim() : "";
      const year =
        typeof row.calendar_year === "number" &&
        Number.isInteger(row.calendar_year)
          ? row.calendar_year
          : NaN;
      const avg =
        typeof row.average_price === "number" &&
        Number.isFinite(row.average_price)
          ? row.average_price
          : NaN;
      const monthsCount =
        typeof row.months_count === "number" ? row.months_count : 12;
      if (
        label &&
        Number.isInteger(year) &&
        Number.isFinite(avg) &&
        monthsCount === 12
      ) {
        valid.push({
          label,
          calendar_year: year,
          average_price: Number(avg.toFixed(4)),
          months_count: 12,
          start_month:
            typeof row.start_month === "string"
              ? row.start_month
              : `${year}-01`,
          end_month:
            typeof row.end_month === "string" ? row.end_month : `${year}-12`,
        });
      }
    }
    if (valid.length > 0) {
      return valid.sort((a, b) => a.calendar_year - b.calendar_year);
    }
  }

  const byYear = new Map<number, Map<number, number>>();
  let earliestYear = Infinity;
  for (const contract of contracts) {
    const monthStr =
      typeof contract?.contract_month === "string"
        ? contract.contract_month.trim()
        : "";
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthStr);
    if (!match) continue;
    const price = contract.settlement_price;
    if (typeof price !== "number" || !Number.isFinite(price)) continue;
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (year < earliestYear) earliestYear = year;
    let months = byYear.get(year);
    if (!months) {
      months = new Map<number, number>();
      byYear.set(year, months);
    }
    months.set(month, price);
  }

  if (byYear.size === 0 || !Number.isFinite(earliestYear)) return [];

  let baseYear: number;
  const dateMatch =
    typeof options.analysisDate === "string"
      ? /^(\d{4})-/.exec(options.analysisDate.trim())
      : null;
  if (dateMatch) {
    baseYear = Number(dateMatch[1]);
  } else {
    const earliestMonths = byYear.get(earliestYear);
    baseYear =
      earliestMonths && earliestMonths.size === 12
        ? earliestYear - 1
        : earliestYear;
  }

  const strips: FuturesCalStrip[] = [];
  for (let offset = 1; offset <= 5; offset++) {
    const year = baseYear + offset;
    const months = byYear.get(year);
    if (!months || months.size !== 12) continue;
    let sum = 0;
    for (const price of months.values()) sum += price;
    strips.push({
      label: `Cal+${offset}`,
      calendar_year: year,
      average_price: Number((sum / 12).toFixed(4)),
      months_count: 12,
      start_month: `${year}-01`,
      end_month: `${year}-12`,
    });
  }
  return strips;
}

function validCurveContracts(
  contracts: FuturesCurveContract[] | undefined,
): FuturesCurveContract[] {
  if (!Array.isArray(contracts)) return [];
  return contracts.filter(
    (c) =>
      c &&
      typeof c === "object" &&
      typeof c.contract_month === "string" &&
      c.contract_month.trim().length > 0 &&
      typeof c.settlement_price === "number" &&
      Number.isFinite(c.settlement_price),
  );
}

server.registerTool(
  "opa_get_forward_strip",
  {
    title: "Get Forward Strip",
    description:
      "Get multi-instrument futures forward strips with Cal+1..Cal+5 calendar strips and monthly contract settlements in markdown or CSV. Accepts 1-8 futures slugs (wti, brent, natural-gas, gasoil, ttf, jkm, eu-carbon, uk-carbon; aliases such as natgas, eua, uka, ttf-gas, lng-jkm are normalized). Preserves each instrument's native currency and unit without FX conversion and degrades gracefully when one leg times out or fails. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      commodities: z
        .array(z.string().trim().min(1).max(40))
        .min(1)
        .max(8)
        .default(["wti", "natural-gas"])
        .describe(
          "1-8 futures instrument slugs: wti, brent, natural-gas, gasoil, ttf, jkm, eu-carbon, uk-carbon (aliases like natgas, eua, uka accepted; default: ['wti', 'natural-gas']).",
        ),
      horizon_months: z
        .number()
        .int()
        .min(1)
        .max(60)
        .default(36)
        .describe(
          "Maximum number of monthly contracts returned per instrument (1-60, default: 36).",
        ),
      format: z
        .enum(["markdown", "csv"])
        .default("markdown")
        .describe(
          "Output format: markdown (default) or csv (header: commodity,contract_month,price,currency,unit,type).",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({
    commodities = ["wti", "natural-gas"],
    horizon_months = 36,
    format = "markdown",
  }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_forward_strip");

    const slugs: ForwardStripSlug[] = [];
    const seen = new Set<ForwardStripSlug>();
    const invalid: string[] = [];

    for (const raw of commodities) {
      const resolved = resolveForwardStripSlug(raw);
      if (!resolved) {
        invalid.push(raw);
        continue;
      }
      if (!seen.has(resolved)) {
        seen.add(resolved);
        slugs.push(resolved);
      }
    }

    if (invalid.length > 0) {
      return errorResult(
        `Unrecognized futures slug(s): ${invalid.join(", ")}. Supported slugs: ${FORWARD_STRIP_USER_SLUGS.join(", ")} (aliases: natgas, eua, uka, ttf-gas, lng-jkm).`,
      );
    }

    const legResults = await Promise.all(
      slugs.map(async (slug) => {
        try {
          const outcome = await requestApi<FuturesCurveData>(
            `/v1/futures/${slug}/curve`,
            undefined,
            {
              budgetMs: FORWARD_STRIP_LEG_BUDGET_MS,
              retryServerErrors: false,
            },
          );
          return {
            slug,
            outcome,
            timeoutError: null as ApiTimeoutError | null,
          };
        } catch (error) {
          if (error instanceof ApiTimeoutError && error.reason === "timeout") {
            return { slug, outcome: null, timeoutError: error };
          }
          throw error;
        }
      }),
    );

    interface LoadedForwardStripLeg {
      slug: ForwardStripSlug;
      name: string;
      basis: FuturesQuoteBasis | undefined;
      responseCurrency: string | undefined;
      currency: string;
      unit: string;
      analysisDate: string | undefined;
      curveType: string | undefined;
      calStrips: FuturesCalStrip[];
      monthlyContracts: FuturesCurveContract[];
      totalContracts: number;
      outcome: ApiRequestOutcome<FuturesCurveData>;
    }

    const loaded: LoadedForwardStripLeg[] = [];
    const unavailable: string[] = [];

    for (const leg of legResults) {
      const label = `${FORWARD_STRIP_DISPLAY_NAMES[leg.slug]} (${leg.slug})`;
      if (leg.timeoutError) {
        unavailable.push(`${label}: ${leg.timeoutError.message}`);
        continue;
      }
      if (!leg.outcome || !leg.outcome.data) {
        unavailable.push(
          `${label}: ${
            leg.outcome
              ? describeRequestFailure(`Forward curve for ${label}`, leg.outcome)
              : "No response received."
          }`,
        );
        continue;
      }
      const response = leg.outcome.data;
      const contracts = validCurveContracts(response.contracts);
      if (contracts.length === 0) {
        unavailable.push(
          `${label}: ${describeUnavailable(
            `Forward curve for ${label}`,
            leg.outcome,
            `No forward curve contracts returned for ${label}.`,
          )}`,
        );
        continue;
      }

      const basis = FUTURES_INSTRUMENT_QUOTE[leg.slug];
      const topCurrency =
        "currency" in response && typeof response.currency === "string"
          ? response.currency
          : undefined;
      const firstCurrency =
        "currency" in contracts[0] && typeof contracts[0].currency === "string"
          ? contracts[0].currency
          : undefined;
      const responseCurrency = topCurrency ?? firstCurrency;
      const analysisDate =
        "analysis_date" in response && typeof response.analysis_date === "string"
          ? response.analysis_date
          : undefined;
      const curveType =
        "curve_type" in response && typeof response.curve_type === "string"
          ? response.curve_type
          : undefined;
      const apiCalStrips =
        "cal_strips" in response ? response.cal_strips : undefined;

      const calStrips = computeCalendarStrips(contracts, {
        analysisDate,
        apiCalStrips,
      });

      loaded.push({
        slug: leg.slug,
        name: FORWARD_STRIP_DISPLAY_NAMES[leg.slug],
        basis,
        responseCurrency,
        currency: responseCurrency ?? basis?.currency ?? NOT_REPORTED,
        unit: basis?.unit ?? NOT_REPORTED,
        analysisDate,
        curveType,
        calStrips,
        monthlyContracts: contracts.slice(0, horizon_months),
        totalContracts: contracts.length,
        outcome: leg.outcome,
      });
    }

    if (loaded.length === 0) {
      return errorResult(unavailable.join("\n"));
    }

    if (format === "csv") {
      const rows = ["commodity,contract_month,price,currency,unit,type"];
      for (const leg of loaded) {
        for (const contract of leg.monthlyContracts) {
          const rowCurrency =
            ("currency" in contract && typeof contract.currency === "string"
              ? contract.currency
              : undefined) ?? leg.currency;
          rows.push(
            [
              csvCell(leg.slug),
              csvCell(contract.contract_month),
              contract.settlement_price.toFixed(4),
              csvCell(rowCurrency),
              csvCell(leg.unit),
              "monthly",
            ].join(","),
          );
        }
        for (const strip of leg.calStrips) {
          rows.push(
            [
              csvCell(leg.slug),
              csvCell(strip.label),
              strip.average_price.toFixed(4),
              csvCell(leg.currency),
              csvCell(leg.unit),
              "cal_strip",
            ].join(","),
          );
        }
      }
      if (unavailable.length > 0) {
        rows.push("");
        for (const note of unavailable) {
          rows.push(`# Not included: ${note}`);
        }
      }
      return textResult(rows.join("\n"));
    }

    const lines: string[] = [
      `# Futures Forward Strip${unavailable.length > 0 ? " (partial)" : ""}`,
      "",
    ];

    for (const leg of loaded) {
      lines.push(`## ${leg.name} (\`${leg.slug}\`)`);
      const basisNote = `${describeQuoteBasis(leg.responseCurrency, leg.basis)}. No currency conversion is applied.`;
      lines.push(
        leg.analysisDate
          ? `_${basisNote} Analysis date: ${leg.analysisDate}._`
          : `_${basisNote}_`,
      );
      lines.push("");

      lines.push("### Calendar Strips (Cal+1..Cal+5)");
      if (leg.calStrips.length > 0) {
        lines.push("| Strip | Calendar Year | Average | Window |");
        lines.push("|-------|---------------|---------|--------|");
        for (const strip of leg.calStrips) {
          const windowLabel =
            strip.start_month && strip.end_month
              ? `${strip.start_month} to ${strip.end_month}`
              : `${strip.calendar_year}-01 to ${strip.calendar_year}-12`;
          lines.push(
            `| ${strip.label} | ${strip.calendar_year} | ${formatFuturesPrice(strip.average_price, leg.responseCurrency, leg.basis)} | ${windowLabel} |`,
          );
        }
      } else {
        lines.push(
          "_No complete 12-month calendar years available in the returned curve._",
        );
      }
      lines.push("");

      const capNote =
        leg.totalContracts > leg.monthlyContracts.length
          ? ` (showing first ${leg.monthlyContracts.length} of ${leg.totalContracts} contracts; horizon_months=${horizon_months})`
          : ` (${leg.monthlyContracts.length} contracts)`;
      lines.push(`### Monthly Strip${capNote}`);
      lines.push("| Month | Settlement |");
      lines.push("|-------|------------|");
      for (const c of leg.monthlyContracts) {
        const rowCurrency =
          "currency" in c && typeof c.currency === "string"
            ? c.currency
            : leg.responseCurrency;
        lines.push(
          `| ${c.contract_month} | ${formatFuturesPrice(c.settlement_price, rowCurrency, leg.basis)} |`,
        );
      }

      if (leg.monthlyContracts.length >= 2) {
        const front = leg.monthlyContracts[0].settlement_price;
        const back =
          leg.monthlyContracts[leg.monthlyContracts.length - 1]
            .settlement_price;
        const structure =
          leg.curveType ?? (front > back ? "backwardation" : "contango");
        lines.push("");
        lines.push(
          `**Market Structure**: ${structure} (front ${formatFuturesPrice(front, leg.responseCurrency, leg.basis)} vs back ${formatFuturesPrice(back, leg.responseCurrency, leg.basis)})`,
        );
      }
      lines.push("");
    }

    if (unavailable.length > 0) {
      lines.push("## Not included");
      lines.push("");
      for (const note of unavailable) {
        lines.push(`- ${note}`);
      }
      lines.push("");
    }

    lines.push("_Data from [OilPriceAPI](https://oilpriceapi.com)_");

    let text = lines.join("\n");
    if (loaded.length === 1) {
      text = await appendResponseProvenance(text, loaded[0].outcome, {
        auditReceipt: true,
        label: `futures/${loaded[0].slug}/curve`,
      });
    } else {
      const firstNotice = loaded
        .map((leg) => extractBillingNotice(leg.outcome.headers))
        .find((notice) => notice !== null);
      if (firstNotice) {
        text = `${text}\n\n${formatBillingNotice(firstNotice)}`;
      }
    }

    return textResult(text);
  },
);

export const UPSTREAM_DECK_SPOT_CODES = [
  "WTI_USD",
  "NATURAL_GAS_USD",
  "WTI_MIDLAND_USD",
  "WCS_CRUDE_USD",
  "NATURAL_GAS_WAHA_USD",
  "NATURAL_GAS_HSC_USD",
  "PROPANE_MONT_BELVIEU_USD",
  "ETHANE_MONT_BELVIEU_USD",
  "NORMAL_BUTANE_MONT_BELVIEU_USD",
  "ISOBUTANE_MONT_BELVIEU_USD",
  "NATURAL_GASOLINE_MONT_BELVIEU_USD",
  "NGL_BASKET_USD",
  "NGL_BASKET_PCT_WTI",
] as const;

interface SpotQuoteEntry {
  price: number;
  currency?: string;
  unit?: string;
  updated_at?: string;
}

interface UpstreamDeckCurveSection {
  analysisDate?: string;
  curveType?: string;
  currency: string;
  unit: string;
  basis: FuturesQuoteBasis;
  calStrips: FuturesCalStrip[];
  contracts: FuturesCurveContract[];
}

interface UpstreamDeckDifferentialRow {
  label: string;
  hubCode: string;
  benchmarkCode: string;
  hubPrice: number | null;
  benchmarkPrice: number | null;
  spread: number | null;
  unit: string;
}

interface UpstreamDeckNglComponentRow {
  label: string;
  code: string;
  perGal: number | null;
  perBbl: number | null;
}

interface UpstreamDeckModel {
  source: "bundle" | "fallback";
  asOf?: string;
  wti: UpstreamDeckCurveSection | null;
  naturalGas: UpstreamDeckCurveSection | null;
  differentials: UpstreamDeckDifferentialRow[];
  nglComponents: UpstreamDeckNglComponentRow[];
  nglBasketPerGal: number | null;
  nglBasketPerBbl: number | null;
  nglBasketPctWti: number | null;
  unavailable: string[];
}

const GALLONS_PER_BARREL = 42;

const NGL_COMPONENT_SPECS: ReadonlyArray<{ label: string; code: string }> = [
  { label: "Propane (Mont Belvieu)", code: "PROPANE_MONT_BELVIEU_USD" },
  { label: "Ethane (Mont Belvieu)", code: "ETHANE_MONT_BELVIEU_USD" },
  {
    label: "Normal Butane (Mont Belvieu)",
    code: "NORMAL_BUTANE_MONT_BELVIEU_USD",
  },
  { label: "Isobutane (Mont Belvieu)", code: "ISOBUTANE_MONT_BELVIEU_USD" },
  {
    label: "Natural Gasoline (Mont Belvieu)",
    code: "NATURAL_GASOLINE_MONT_BELVIEU_USD",
  },
];

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseCurveSection(
  raw: unknown,
  slug: "wti" | "natural-gas",
): UpstreamDeckCurveSection | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const contracts = validCurveContracts(
    obj.contracts as FuturesCurveContract[] | undefined,
  );
  const analysisDate =
    typeof obj.analysis_date === "string" ? obj.analysis_date : undefined;
  const curveType =
    typeof obj.curve_type === "string" ? obj.curve_type : undefined;
  const calStrips = computeCalendarStrips(contracts, {
    analysisDate,
    apiCalStrips: obj.cal_strips,
  });
  if (contracts.length === 0 && calStrips.length === 0) return null;

  const basis = FUTURES_INSTRUMENT_QUOTE[slug];
  const responseCurrency =
    (typeof obj.currency === "string" ? obj.currency : undefined) ??
    (contracts[0] &&
    "currency" in contracts[0] &&
    typeof contracts[0].currency === "string"
      ? contracts[0].currency
      : undefined);

  return {
    analysisDate,
    curveType,
    currency: responseCurrency ?? basis.currency,
    unit: basis.unit,
    basis,
    calStrips,
    contracts,
  };
}

function extractSpotPriceMap(raw: unknown): Map<string, SpotQuoteEntry> {
  const map = new Map<string, SpotQuoteEntry>();
  const addEntry = (codeRaw: unknown, itemRaw: unknown) => {
    const item = asRecord(itemRaw);
    const code =
      typeof codeRaw === "string" && codeRaw.trim()
        ? codeRaw.trim().toUpperCase()
        : item && typeof item.code === "string" && item.code.trim()
          ? item.code.trim().toUpperCase()
          : "";
    if (!code) return;
    const price = item ? finiteNumber(item.price) : finiteNumber(itemRaw);
    if (price === null) return;
    map.set(code, {
      price,
      currency:
        item && typeof item.currency === "string" ? item.currency : undefined,
      unit: item && typeof item.unit === "string" ? item.unit : undefined,
      updated_at:
        item && typeof item.updated_at === "string"
          ? item.updated_at
          : item && typeof item.created_at === "string"
            ? item.created_at
            : undefined,
    });
  };

  if (Array.isArray(raw)) {
    for (const item of raw) addEntry(undefined, item);
    return map;
  }

  const obj = asRecord(raw);
  if (!obj) return map;

  if (Array.isArray(obj.prices)) {
    for (const item of obj.prices) addEntry(undefined, item);
    return map;
  }

  const nestedPrices = asRecord(obj.prices);
  if (nestedPrices) {
    for (const [key, value] of Object.entries(nestedPrices)) {
      addEntry(key, value);
    }
    return map;
  }

  if (typeof obj.code === "string" && finiteNumber(obj.price) !== null) {
    addEntry(obj.code, obj);
    return map;
  }

  for (const [key, value] of Object.entries(obj)) {
    if (/^[A-Z0-9_]+$/i.test(key)) {
      addEntry(key, value);
    }
  }
  return map;
}

function lookupSpot(
  map: Map<string, SpotQuoteEntry>,
  codes: string[],
): SpotQuoteEntry | undefined {
  for (const code of codes) {
    const hit = map.get(code.toUpperCase());
    if (hit) return hit;
  }
  return undefined;
}

function isBarrelUnit(unit: string | undefined): boolean {
  return typeof unit === "string" && /\b(bbl|barrel|barrels)\b/i.test(unit);
}

function isGallonUnit(unit: string | undefined): boolean {
  return typeof unit === "string" && /\b(gal|gallon|gallons)\b/i.test(unit);
}

function buildDifferentials(
  spotMap: Map<string, SpotQuoteEntry>,
  bundleDiffsRaw: unknown,
): UpstreamDeckDifferentialRow[] {
  const diffLookup = new Map<string, Record<string, unknown>>();
  if (Array.isArray(bundleDiffsRaw)) {
    for (const item of bundleDiffsRaw) {
      const rec = asRecord(item);
      if (!rec) continue;
      const key = String(rec.key ?? rec.id ?? rec.name ?? rec.label ?? "")
        .trim()
        .toLowerCase();
      if (key) diffLookup.set(key, rec);
    }
  } else {
    const rec = asRecord(bundleDiffsRaw);
    if (rec) {
      for (const [k, v] of Object.entries(rec)) {
        const entry = asRecord(v);
        if (entry) diffLookup.set(k.trim().toLowerCase(), entry);
      }
    }
  }

  const specs: Array<{
    label: string;
    bundleKeys: string[];
    hubCodes: string[];
    benchmarkCodes: string[];
    unit: string;
  }> = [
    {
      label: "Midland vs WTI",
      bundleKeys: ["midland_vs_wti", "midland", "midland vs wti"],
      hubCodes: ["WTI_MIDLAND_USD"],
      benchmarkCodes: ["WTI_USD"],
      unit: "USD/bbl",
    },
    {
      label: "WCS vs WTI",
      bundleKeys: ["wcs_vs_wti", "wcs", "wcs vs wti"],
      hubCodes: ["WCS_CRUDE_USD"],
      benchmarkCodes: ["WTI_USD"],
      unit: "USD/bbl",
    },
    {
      label: "Waha vs HH",
      bundleKeys: ["waha_vs_hh", "waha_vs_henry_hub", "waha", "waha vs hh"],
      hubCodes: ["NATURAL_GAS_WAHA_USD", "NATURAL_GAS_WAHA"],
      benchmarkCodes: ["NATURAL_GAS_USD"],
      unit: "USD/MMBtu",
    },
    {
      label: "HSC vs HH",
      bundleKeys: ["hsc_vs_hh", "hsc_vs_henry_hub", "hsc", "hsc vs hh"],
      hubCodes: ["NATURAL_GAS_HSC_USD"],
      benchmarkCodes: ["NATURAL_GAS_USD"],
      unit: "USD/MMBtu",
    },
  ];

  return specs.map((spec) => {
    let pre: Record<string, unknown> | undefined;
    for (const key of spec.bundleKeys) {
      pre = diffLookup.get(key);
      if (pre) break;
    }
    const spotHub = lookupSpot(spotMap, spec.hubCodes);
    const spotBench = lookupSpot(spotMap, spec.benchmarkCodes);

    const hubPrice =
      finiteNumber(pre?.hub_price ?? pre?.spot_price ?? pre?.price) ??
      spotHub?.price ??
      null;
    const benchmarkPrice =
      finiteNumber(pre?.benchmark_price ?? pre?.benchmark) ??
      spotBench?.price ??
      null;
    const preSpread = finiteNumber(
      pre?.spread ?? pre?.differential ?? pre?.value,
    );
    const spread =
      preSpread ??
      (hubPrice !== null && benchmarkPrice !== null
        ? Number((hubPrice - benchmarkPrice).toFixed(4))
        : null);

    return {
      label: spec.label,
      hubCode: spec.hubCodes[0],
      benchmarkCode: spec.benchmarkCodes[0],
      hubPrice,
      benchmarkPrice,
      spread,
      unit: typeof pre?.unit === "string" ? pre.unit : spec.unit,
    };
  });
}

function buildNglSection(
  spotMap: Map<string, SpotQuoteEntry>,
  bundleNglRaw: unknown,
  wtiFrontPrice: number | null,
): {
  components: UpstreamDeckNglComponentRow[];
  basketPerGal: number | null;
  basketPerBbl: number | null;
  basketPctWti: number | null;
} {
  const bundleNgl = asRecord(bundleNglRaw);
  const componentMap = new Map<string, SpotQuoteEntry>(spotMap);
  if (bundleNgl && bundleNgl.components) {
    for (const [k, v] of extractSpotPriceMap(bundleNgl.components)) {
      componentMap.set(k, v);
    }
  }

  const components: UpstreamDeckNglComponentRow[] = NGL_COMPONENT_SPECS.map(
    (spec) => {
      const entry = componentMap.get(spec.code);
      if (!entry) {
        return {
          label: spec.label,
          code: spec.code,
          perGal: null,
          perBbl: null,
        };
      }
      if (isBarrelUnit(entry.unit)) {
        return {
          label: spec.label,
          code: spec.code,
          perGal: Number((entry.price / GALLONS_PER_BARREL).toFixed(4)),
          perBbl: Number(entry.price.toFixed(4)),
        };
      }
      return {
        label: spec.label,
        code: spec.code,
        perGal: Number(entry.price.toFixed(4)),
        perBbl: Number((entry.price * GALLONS_PER_BARREL).toFixed(4)),
      };
    },
  );

  let basketPerGal = finiteNumber(
    bundleNgl?.price_per_gal ??
      bundleNgl?.per_gal ??
      bundleNgl?.usd_per_gal ??
      bundleNgl?.basket_per_gal,
  );
  let basketPerBbl = finiteNumber(
    bundleNgl?.price_per_bbl ??
      bundleNgl?.per_bbl ??
      bundleNgl?.usd_per_bbl ??
      bundleNgl?.basket_per_bbl,
  );
  let basketPctWti = finiteNumber(
    bundleNgl?.pct_of_wti ??
      bundleNgl?.pct_wti ??
      bundleNgl?.percent_of_wti,
  );

  const basketSpot = spotMap.get("NGL_BASKET_USD");
  if (basketSpot) {
    if (isGallonUnit(basketSpot.unit)) {
      basketPerGal ??= Number(basketSpot.price.toFixed(4));
      basketPerBbl ??= Number(
        (basketSpot.price * GALLONS_PER_BARREL).toFixed(4),
      );
    } else if (isBarrelUnit(basketSpot.unit)) {
      basketPerBbl ??= Number(basketSpot.price.toFixed(4));
      basketPerGal ??= Number(
        (basketSpot.price / GALLONS_PER_BARREL).toFixed(4),
      );
    } else if (basketSpot.price <= 5) {
      basketPerGal ??= Number(basketSpot.price.toFixed(4));
      basketPerBbl ??= Number(
        (basketSpot.price * GALLONS_PER_BARREL).toFixed(4),
      );
    } else {
      basketPerBbl ??= Number(basketSpot.price.toFixed(4));
      basketPerGal ??= Number(
        (basketSpot.price / GALLONS_PER_BARREL).toFixed(4),
      );
    }
  }

  if (basketPerGal !== null && basketPerBbl === null) {
    basketPerBbl = Number((basketPerGal * GALLONS_PER_BARREL).toFixed(4));
  } else if (basketPerBbl !== null && basketPerGal === null) {
    basketPerGal = Number((basketPerBbl / GALLONS_PER_BARREL).toFixed(4));
  }

  const pctSpot = spotMap.get("NGL_BASKET_PCT_WTI");
  if (basketPctWti === null && pctSpot) {
    basketPctWti = Number(pctSpot.price.toFixed(2));
  }

  const wtiSpot = spotMap.get("WTI_USD")?.price ?? wtiFrontPrice;
  if (
    basketPctWti === null &&
    basketPerBbl !== null &&
    wtiSpot !== null &&
    wtiSpot > 0
  ) {
    basketPctWti = Number(((basketPerBbl / wtiSpot) * 100).toFixed(2));
  }

  return { components, basketPerGal, basketPerBbl, basketPctWti };
}

function normalizeUpstreamDeckFromBundle(
  rawBody: Record<string, unknown>,
): UpstreamDeckModel | null {
  const unwrapped = asRecord(unwrapSuccessData(rawBody)) ?? rawBody;
  const curvesObj = asRecord(unwrapped.curves);
  const wtiRaw = unwrapped.wti_curve ?? curvesObj?.wti ?? unwrapped.wti;
  const ngRaw =
    unwrapped.natural_gas_curve ??
    unwrapped.henry_hub_curve ??
    curvesObj?.["natural-gas"] ??
    curvesObj?.natural_gas ??
    curvesObj?.henry_hub ??
    unwrapped.natural_gas ??
    unwrapped.henry_hub;

  const wti = parseCurveSection(wtiRaw, "wti");
  const naturalGas = parseCurveSection(ngRaw, "natural-gas");
  const spotMap = extractSpotPriceMap(
    unwrapped.spot_prices ?? unwrapped.prices ?? unwrapped.benchmarks ?? {},
  );
  const differentials = buildDifferentials(
    spotMap,
    unwrapped.differentials ?? unwrapped.basin_differentials,
  );
  const wtiFront = wti?.contracts[0]?.settlement_price ?? null;
  const ngl = buildNglSection(
    spotMap,
    unwrapped.ngl_basket ?? unwrapped.ngl ?? unwrapped.mont_belvieu_ngl,
    wtiFront,
  );

  const hasAnyData =
    wti !== null ||
    naturalGas !== null ||
    differentials.some((d) => d.spread !== null || d.hubPrice !== null) ||
    ngl.basketPerBbl !== null ||
    ngl.basketPerGal !== null ||
    ngl.components.some((c) => c.perGal !== null);

  if (!hasAnyData) return null;

  const asOf =
    (typeof unwrapped.as_of === "string" ? unwrapped.as_of : undefined) ??
    (typeof unwrapped.updated_at === "string"
      ? unwrapped.updated_at
      : undefined) ??
    (typeof unwrapped.generated_at === "string"
      ? unwrapped.generated_at
      : undefined) ??
    wti?.analysisDate ??
    naturalGas?.analysisDate;

  return {
    source: "bundle",
    asOf,
    wti,
    naturalGas,
    differentials,
    nglComponents: ngl.components,
    nglBasketPerGal: ngl.basketPerGal,
    nglBasketPerBbl: ngl.basketPerBbl,
    nglBasketPctWti: ngl.basketPctWti,
    unavailable: [],
  };
}

function formatUsdSigned(value: number): string {
  const sign = value >= 0 ? "+" : "-";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatUpstreamDeckMarkdown(
  model: UpstreamDeckModel,
  horizonMonths: number,
): string {
  const lines: string[] = [
    `# Upstream Price Deck (A&D / RBL Underwriting)${model.unavailable.length > 0 ? " (partial)" : ""}`,
    "",
  ];
  const metaParts: string[] = [];
  if (model.asOf) metaParts.push(`As of ${model.asOf}`);
  metaParts.push(
    model.source === "bundle"
      ? "Source: /v1/bundles/upstream-strip"
      : "Source: parallel fallback (WTI & Henry Hub curves + spot benchmarks)",
  );
  metaParts.push(`Horizon: up to ${horizonMonths} months`);
  lines.push(`_${metaParts.join(" · ")}_`);
  lines.push("");

  // 1. Calendar Strips (Cal+1..Cal+5)
  lines.push("## Benchmark Calendar Strips (Cal+1..Cal+5)");
  const wtiStripByYear = new Map(
    (model.wti?.calStrips ?? []).map((s) => [s.calendar_year, s]),
  );
  const ngStripByYear = new Map(
    (model.naturalGas?.calStrips ?? []).map((s) => [s.calendar_year, s]),
  );
  const years = [...new Set([...wtiStripByYear.keys(), ...ngStripByYear.keys()])].sort(
    (a, b) => a - b,
  );
  if (years.length > 0) {
    lines.push(
      "| Strip | Calendar Year | WTI Crude (USD/bbl) | Henry Hub Gas (USD/MMBtu) |",
    );
    lines.push(
      "|-------|---------------|---------------------|---------------------------|",
    );
    for (const year of years) {
      const wStrip = wtiStripByYear.get(year);
      const nStrip = ngStripByYear.get(year);
      const label = wStrip?.label ?? nStrip?.label ?? String(year);
      const wCell = wStrip
        ? formatFuturesPrice(
            wStrip.average_price,
            model.wti?.currency,
            model.wti?.basis,
          )
        : NOT_REPORTED;
      const nCell = nStrip
        ? formatFuturesPrice(
            nStrip.average_price,
            model.naturalGas?.currency,
            model.naturalGas?.basis,
          )
        : NOT_REPORTED;
      lines.push(`| ${label} | ${year} | ${wCell} | ${nCell} |`);
    }
  } else {
    lines.push(
      "_No complete 12-month calendar strips available in the returned curves._",
    );
  }
  lines.push("");

  // 2. Monthly Strip Summary
  lines.push("## Monthly Forward Strip Summary");
  const curveSections: Array<{
    title: string;
    section: UpstreamDeckCurveSection | null;
  }> = [
    { title: "WTI Crude (USD/bbl)", section: model.wti },
    { title: "Henry Hub Natural Gas (USD/MMBtu)", section: model.naturalGas },
  ];
  for (const { title, section } of curveSections) {
    lines.push(`### ${title}`);
    if (!section || section.contracts.length === 0) {
      lines.push(`- Monthly forward strip: ${NOT_REPORTED}`);
      lines.push("");
      continue;
    }
    const sliced = section.contracts.slice(0, horizonMonths);
    const front = sliced[0];
    const back = sliced[sliced.length - 1];
    const structure =
      section.curveType ??
      (sliced.length >= 2
        ? front.settlement_price > back.settlement_price
          ? "backwardation"
          : "contango"
        : NOT_REPORTED);
    lines.push(
      `- **Contracts shown**: ${sliced.length} of ${section.contracts.length} · **Front (${front.contract_month})**: ${formatFuturesPrice(front.settlement_price, section.currency, section.basis)} · **Back (${back.contract_month})**: ${formatFuturesPrice(back.settlement_price, section.currency, section.basis)} · **Structure**: ${structure}`,
    );
    lines.push("");
    lines.push("| Month | Settlement |");
    lines.push("|-------|------------|");
    for (const c of sliced) {
      lines.push(
        `| ${c.contract_month} | ${formatFuturesPrice(c.settlement_price, section.currency, section.basis)} |`,
      );
    }
    lines.push("");
  }

  // 3. Basin Differentials
  lines.push("## Basin Differentials");
  lines.push("| Differential | Hub Spot | Benchmark | Spread | Unit |");
  lines.push("|--------------|----------|-----------|--------|------|");
  for (const d of model.differentials) {
    const hubCell =
      d.hubPrice !== null ? `$${d.hubPrice.toFixed(2)}` : NOT_REPORTED;
    const benchCell =
      d.benchmarkPrice !== null
        ? `$${d.benchmarkPrice.toFixed(2)}`
        : NOT_REPORTED;
    const spreadCell =
      d.spread !== null ? formatUsdSigned(d.spread) : NOT_REPORTED;
    lines.push(
      `| ${d.label} | ${hubCell} | ${benchCell} | ${spreadCell} | ${d.unit} |`,
    );
  }
  lines.push("");

  // 4. Mont Belvieu NGL Basket
  lines.push("## Mont Belvieu NGL Basket");
  lines.push(
    `- **NGL Basket ($/gal)**: ${model.nglBasketPerGal !== null ? `$${model.nglBasketPerGal.toFixed(4)}/gal` : NOT_REPORTED}`,
  );
  lines.push(
    `- **NGL Basket ($/bbl)**: ${model.nglBasketPerBbl !== null ? `$${model.nglBasketPerBbl.toFixed(2)}/bbl` : NOT_REPORTED}`,
  );
  lines.push(
    `- **NGL Basket (% of WTI)**: ${model.nglBasketPctWti !== null ? `${model.nglBasketPctWti.toFixed(2)}%` : NOT_REPORTED}`,
  );
  lines.push("");
  lines.push("| Component | Code | $/gal | $/bbl |");
  lines.push("|-----------|------|-------|-------|");
  for (const c of model.nglComponents) {
    const galCell = c.perGal !== null ? `$${c.perGal.toFixed(4)}` : NOT_REPORTED;
    const bblCell = c.perBbl !== null ? `$${c.perBbl.toFixed(2)}` : NOT_REPORTED;
    lines.push(`| ${c.label} | \`${c.code}\` | ${galCell} | ${bblCell} |`);
  }
  lines.push("");

  if (model.unavailable.length > 0) {
    lines.push("## Not included");
    lines.push("");
    for (const note of model.unavailable) {
      lines.push(`- ${note}`);
    }
    lines.push("");
  }

  lines.push("_Data from [OilPriceAPI](https://oilpriceapi.com)_");
  return lines.join("\n");
}

function formatUpstreamDeckCsv(
  model: UpstreamDeckModel,
  horizonMonths: number,
): string {
  const rows = ["section,item,period,value,currency,unit"];

  const emitCurve = (
    slug: "wti" | "natural-gas",
    section: UpstreamDeckCurveSection | null,
  ) => {
    if (!section) return;
    for (const strip of section.calStrips) {
      rows.push(
        [
          "cal_strip",
          csvCell(slug),
          csvCell(strip.label),
          strip.average_price.toFixed(4),
          csvCell(section.currency),
          csvCell(section.unit),
        ].join(","),
      );
    }
    for (const c of section.contracts.slice(0, horizonMonths)) {
      rows.push(
        [
          "monthly_strip",
          csvCell(slug),
          csvCell(c.contract_month),
          c.settlement_price.toFixed(4),
          csvCell(section.currency),
          csvCell(section.unit),
        ].join(","),
      );
    }
  };

  emitCurve("wti", model.wti);
  emitCurve("natural-gas", model.naturalGas);

  for (const d of model.differentials) {
    rows.push(
      [
        "differential",
        csvCell(d.label),
        "spot",
        d.spread !== null ? d.spread.toFixed(4) : NOT_REPORTED,
        "USD",
        csvCell(d.unit.replace(/^USD\//i, "")),
      ].join(","),
    );
  }

  for (const c of model.nglComponents) {
    rows.push(
      [
        "ngl_component",
        csvCell(c.label),
        "spot_gal",
        c.perGal !== null ? c.perGal.toFixed(4) : NOT_REPORTED,
        "USD",
        "gal",
      ].join(","),
    );
    rows.push(
      [
        "ngl_component",
        csvCell(c.label),
        "spot_bbl",
        c.perBbl !== null ? c.perBbl.toFixed(4) : NOT_REPORTED,
        "USD",
        "bbl",
      ].join(","),
    );
  }

  rows.push(
    [
      "ngl_basket",
      "Mont Belvieu NGL Basket",
      "spot_gal",
      model.nglBasketPerGal !== null
        ? model.nglBasketPerGal.toFixed(4)
        : NOT_REPORTED,
      "USD",
      "gal",
    ].join(","),
  );
  rows.push(
    [
      "ngl_basket",
      "Mont Belvieu NGL Basket",
      "spot_bbl",
      model.nglBasketPerBbl !== null
        ? model.nglBasketPerBbl.toFixed(4)
        : NOT_REPORTED,
      "USD",
      "bbl",
    ].join(","),
  );
  rows.push(
    [
      "ngl_basket",
      "Mont Belvieu NGL Basket",
      "pct_of_wti",
      model.nglBasketPctWti !== null
        ? model.nglBasketPctWti.toFixed(2)
        : NOT_REPORTED,
      "PCT",
      "pct_wti",
    ].join(","),
  );

  if (model.unavailable.length > 0) {
    rows.push("");
    for (const note of model.unavailable) {
      rows.push(`# Not included: ${note}`);
    }
  }

  return rows.join("\n");
}

server.registerTool(
  "opa_get_upstream_deck",
  {
    title: "Get Upstream Price Deck",
    description:
      "Get an upstream A&D, mineral rights, and reserve-based lending (RBL) underwriting price deck combining WTI and Henry Hub Cal+1..Cal+5 calendar strips, monthly strip summaries, basin differentials (Midland vs WTI, WCS vs WTI, Waha vs HH, HSC vs HH), and the Mont Belvieu NGL basket ($/gal, $/bbl, % of WTI). Calls /v1/bundles/upstream-strip first and falls back in parallel to WTI/Henry Hub curves and spot benchmarks if the bundle route returns 404. Supports markdown and CSV output. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      horizon_months: z
        .number()
        .int()
        .min(1)
        .max(60)
        .default(60)
        .describe(
          "Maximum number of monthly contracts shown per benchmark curve (1-60, default: 60).",
        ),
      format: z
        .enum(["markdown", "csv"])
        .default("markdown")
        .describe(
          "Output format: markdown (default) or csv for Excel Power Query / pandas ingestion.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ horizon_months = 60, format = "markdown" }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_upstream_deck");

    const bundleOutcome = await requestApi<Record<string, unknown>>(
      "/v1/bundles/upstream-strip",
      undefined,
      {
        budgetMs: UPSTREAM_DECK_LEG_BUDGET_MS,
        retryServerErrors: false,
      },
    );

    let model: UpstreamDeckModel | null = null;
    let provenanceOutcome: ApiRequestOutcome<unknown> | null = null;

    if (bundleOutcome.data) {
      model = normalizeUpstreamDeckFromBundle(bundleOutcome.data);
      if (!model) {
        return errorResult(
          describeUnavailable(
            "Upstream price deck",
            bundleOutcome,
            "Upstream price deck bundle returned no usable curve, differential, or NGL data.",
          ),
        );
      }
      provenanceOutcome = bundleOutcome;
    } else if (bundleOutcome.status === 404) {
      const spotEndpoint = `/v1/prices/latest?by_code=${UPSTREAM_DECK_SPOT_CODES.join(",")}`;
      const fetchLeg = async <T,>(endpoint: string, label: string) => {
        try {
          const outcome = await requestApi<T>(endpoint, undefined, {
            budgetMs: UPSTREAM_DECK_LEG_BUDGET_MS,
            retryServerErrors: false,
          });
          return {
            label,
            outcome,
            timeoutError: null as ApiTimeoutError | null,
          };
        } catch (error) {
          if (error instanceof ApiTimeoutError && error.reason === "timeout") {
            return { label, outcome: null, timeoutError: error };
          }
          throw error;
        }
      };

      const [wtiLeg, ngLeg, spotLeg] = await Promise.all([
        fetchLeg<FuturesCurveData>("/v1/futures/wti/curve", "WTI forward curve"),
        fetchLeg<FuturesCurveData>(
          "/v1/futures/natural-gas/curve",
          "Henry Hub forward curve",
        ),
        fetchLeg<ApiResponse<Record<string, unknown>>>(
          spotEndpoint,
          "Basin differentials & Mont Belvieu NGL spot prices",
        ),
      ]);

      const unavailable: string[] = [];
      let wti: UpstreamDeckCurveSection | null = null;
      let naturalGas: UpstreamDeckCurveSection | null = null;
      let spotMap = new Map<string, SpotQuoteEntry>();

      if (wtiLeg.timeoutError) {
        unavailable.push(`${wtiLeg.label}: ${wtiLeg.timeoutError.message}`);
      } else if (wtiLeg.outcome?.data) {
        wti = parseCurveSection(wtiLeg.outcome.data, "wti");
        if (!wti) {
          unavailable.push(
            `${wtiLeg.label}: API answered but returned no usable contracts.`,
          );
        }
      } else if (wtiLeg.outcome) {
        unavailable.push(
          `${wtiLeg.label}: ${describeRequestFailure(wtiLeg.label, wtiLeg.outcome)}`,
        );
      }

      if (ngLeg.timeoutError) {
        unavailable.push(`${ngLeg.label}: ${ngLeg.timeoutError.message}`);
      } else if (ngLeg.outcome?.data) {
        naturalGas = parseCurveSection(ngLeg.outcome.data, "natural-gas");
        if (!naturalGas) {
          unavailable.push(
            `${ngLeg.label}: API answered but returned no usable contracts.`,
          );
        }
      } else if (ngLeg.outcome) {
        unavailable.push(
          `${ngLeg.label}: ${describeRequestFailure(ngLeg.label, ngLeg.outcome)}`,
        );
      }

      if (spotLeg.timeoutError) {
        unavailable.push(`${spotLeg.label}: ${spotLeg.timeoutError.message}`);
      } else if (spotLeg.outcome?.data) {
        const spotData = unwrapSuccessData(spotLeg.outcome.data);
        spotMap = extractSpotPriceMap(spotData);
        if (spotMap.size === 0) {
          unavailable.push(
            `${spotLeg.label}: API answered but returned no usable spot prices.`,
          );
        }
      } else if (spotLeg.outcome) {
        unavailable.push(
          `${spotLeg.label}: ${describeRequestFailure(spotLeg.label, spotLeg.outcome)}`,
        );
      }

      if (!wti && !naturalGas && spotMap.size === 0) {
        return errorResult(
          unavailable.length > 0
            ? unavailable.join("\n")
            : "Upstream price deck is unavailable.",
        );
      }

      const differentials = buildDifferentials(spotMap, undefined);
      const ngl = buildNglSection(
        spotMap,
        undefined,
        wti?.contracts[0]?.settlement_price ?? null,
      );

      model = {
        source: "fallback",
        asOf: wti?.analysisDate ?? naturalGas?.analysisDate,
        wti,
        naturalGas,
        differentials,
        nglComponents: ngl.components,
        nglBasketPerGal: ngl.basketPerGal,
        nglBasketPerBbl: ngl.basketPerBbl,
        nglBasketPctWti: ngl.basketPctWti,
        unavailable,
      };
    } else {
      return errorResult(
        describeRequestFailure("Upstream price deck", bundleOutcome),
      );
    }

    if (format === "csv") {
      return textResult(formatUpstreamDeckCsv(model, horizon_months));
    }

    let text = formatUpstreamDeckMarkdown(model, horizon_months);
    if (provenanceOutcome) {
      text = await appendResponseProvenance(text, provenanceOutcome, {
        auditReceipt: true,
        label: "bundles/upstream-strip",
      });
    }
    return textResult(text);
  },
);

// ---------------------------------------------------------------------------
// Futures settlement history (#124)
//
// GET /v1/futures/{brent,wti,natural-gas}/historical, verified against
// oilpriceapi-api origin/main (V1::FuturesController#process_historical and
// Futures::HistoricalDataService) and live on 2026-10-15:
//   - params: from, to (YYYY-MM-DD; defaults 30 days ago / today),
//     contract_month (YYYY-MM or a full code; comma list allowed), interval
//     (daily/weekly/monthly families only — no hourly bars);
//   - from > to, a future date, or a range over 730 days is 400
//     INVALID_PARAMETER;
//   - an empty window is HTTP 200 {error, available_dates{earliest, latest}};
//   - no pagination: without contract_month every listed contract month is
//     returned, so the tool caps what it renders and says so (#113);
//   - daily rows: string open/high/low/close, `close` is the last captured
//     price (close_captured_at), `settlement` is null on most daily rows;
//   - /v1/futures/* sits behind the futures_data feature gate (403 naming the
//     add-on or plan) and the free-tier request cap (429).
// ---------------------------------------------------------------------------

export const FUTURES_HISTORY_INSTRUMENTS = [
  "brent",
  "wti",
  "natural-gas",
  "gasoil",
  "nbp-gas",
  "irish-power",
] as const;
type FuturesHistoryInstrument = (typeof FUTURES_HISTORY_INSTRUMENTS)[number];

// Literal paths, one per published operation: the instrument enum selects a
// path, it is never interpolated into one.
const FUTURES_HISTORY_PATHS: Record<FuturesHistoryInstrument, string> = {
  brent: "/v1/futures/brent/historical",
  wti: "/v1/futures/wti/historical",
  "natural-gas": "/v1/futures/natural-gas/historical",
  gasoil: "/v1/futures/ice-gasoil/historical",
  "nbp-gas": "/v1/futures/nbp-gas/historical",
  "irish-power": "/v1/futures/irish-power/historical",
};

const FUTURES_HISTORY_NAMES: Record<FuturesHistoryInstrument, string> = {
  brent: "ICE Brent crude futures",
  wti: "WTI crude futures",
  "natural-gas": "NYMEX Henry Hub natural gas futures",
  gasoil: "ICE Low Sulphur Gas Oil futures",
  "nbp-gas": "UK NBP natural gas futures",
  "irish-power": "Irish SEM baseload power futures",
};

export const FUTURES_HISTORY_MAX_RANGE_DAYS = 730;
export const SETTLEMENT_HISTORY_MAX_RANGE_DAYS = 1830;
export const FUTURES_HISTORY_MAX_ROWS = 400;
export const FUTURES_HISTORY_INTERVALS = ["daily", "weekly", "monthly"] as const;

const FUTURES_HISTORY_DATE = /^\d{4}-\d{2}-\d{2}$/;
const FUTURES_CONTRACT_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// nbp-gas and irish-power also list quarters and years, and NBP has seasons.
const FUTURES_CONTRACT_PERIOD =
  /^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]|summer|winter))?$/;
const DAY_MS = 86_400_000;

function futuresHistoryDate(value: string): Date | null {
  if (!FUTURES_HISTORY_DATE.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10) === value ? date : null;
}

interface FuturesHistoryRow {
  trading_date?: string;
  period_start?: string;
  period_end?: string;
  open?: string | number | null;
  high?: string | number | null;
  low?: string | number | null;
  close?: string | number | null;
  settlement?: string | number | null;
  volume?: number | null;
  trading_days?: number | null;
}

interface FuturesHistoryContract {
  contract_month?: string;
  contract_code?: string;
  daily_data?: FuturesHistoryRow[];
}

interface FuturesHistoryData {
  error?: string;
  available_dates?: { earliest?: string; latest?: string };
  date_range?: { from?: string; to?: string };
  interval?: string;
  total_records?: number;
  contracts?: FuturesHistoryContract[];
}

function futuresCell(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : NOT_REPORTED;
  if (typeof value === "string" && value.trim()) return value.trim();
  return NOT_REPORTED;
}

export function formatFuturesHistory(options: {
  instrument: FuturesHistoryInstrument;
  from: string;
  to: string;
  contractMonth?: string;
  interval: string;
  data: FuturesHistoryData;
}): string {
  const { instrument, interval, data } = options;
  const basis = FUTURES_INSTRUMENT_QUOTE[instrument];
  const contracts = (data.contracts ?? [])
    .filter((c) => Array.isArray(c.daily_data) && c.daily_data.length > 0)
    .slice()
    .sort((a, b) =>
      String(a.contract_code ?? a.contract_month ?? "").localeCompare(
        String(b.contract_code ?? b.contract_month ?? ""),
      ),
    );
  const totalRows = contracts.reduce((n, c) => n + c.daily_data!.length, 0);
  const daily = interval === "daily";

  const lines = [
    `# ${FUTURES_HISTORY_NAMES[instrument]} — ${interval} history`,
    "",
    `- **Window**: ${data.date_range?.from ?? options.from} to ${data.date_range?.to ?? options.to} (trading days only)`,
    `- **Contracts**: ${options.contractMonth ?? `every contract month the API returned (${contracts.length})`}`,
    `- **Rows returned by the API**: ${totalRows}`,
    `- _${describeQuoteBasis(undefined, basis)} (contract specification; the history response carries no currency field)._`,
  ];
  if (daily) {
    lines.push(
      "- _Close is the last captured price of the trading day. Settlement is the exchange settlement, shown only where the API reports it._",
    );
  }

  let rendered = 0;
  const omitted: string[] = [];
  for (const contract of contracts) {
    const label = FUTURES_CONTRACT_MONTH.test(contract.contract_month ?? "")
      ? contract.contract_month!
      : (contract.contract_code ?? contract.contract_month ?? "unlabelled contract");
    const rows = contract.daily_data!;
    if (rendered >= FUTURES_HISTORY_MAX_ROWS) {
      omitted.push(`${label} (${rows.length})`);
      continue;
    }
    const shown = rows.slice(0, FUTURES_HISTORY_MAX_ROWS - rendered);
    rendered += shown.length;
    const hasSettlement = rows.some(
      (r) => r.settlement !== null && r.settlement !== undefined && r.settlement !== "",
    );
    const hasVolume = rows.some((r) => typeof r.volume === "number" && r.volume > 0);

    const header = [daily ? "Date" : "Period", "Open", "High", "Low", "Close"];
    if (hasSettlement) header.push("Settlement");
    if (!daily) header.push("Trading days");
    if (hasVolume) header.push("Volume");

    lines.push(
      "",
      `## ${label}${contract.contract_code && contract.contract_code !== label ? ` (${contract.contract_code})` : ""}`,
      "",
      `| ${header.join(" | ")} |`,
      `| ${header.map(() => "---").join(" | ")} |`,
    );
    for (const r of shown) {
      const when = daily
        ? futuresCell(r.trading_date)
        : `${futuresCell(r.period_start)} to ${futuresCell(r.period_end)}`;
      const cells = [when, futuresCell(r.open), futuresCell(r.high), futuresCell(r.low), futuresCell(r.close)];
      if (hasSettlement) cells.push(futuresCell(r.settlement));
      if (!daily) cells.push(futuresCell(r.trading_days));
      if (hasVolume) cells.push(futuresCell(r.volume));
      lines.push(`| ${cells.join(" | ")} |`);
    }
    if (shown.length < rows.length) {
      omitted.push(`${label} (${rows.length - shown.length} more)`);
    }
  }

  if (omitted.length) {
    lines.push(
      "",
      `⚠ Partial answer: the API returned ${totalRows} rows and this answer shows the first ${rendered}. Not shown: ${omitted.join(", ")}. Narrow the request with contract_month (YYYY-MM) or a shorter from/to window.`,
    );
  }

  lines.push("", `_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
  return lines.join("\n");
}

async function settlementHistoryResult(
  slug: SettlementCurveFamily,
  contract: string,
  from: string,
  to: string,
) {
  const query = new URLSearchParams({
    contract,
    start_date: from,
    end_date: to,
  });
  const outcome = await requestApi<SettlementHistoryData>(
    `${FUTURES_HISTORY_PATHS[slug]}?${query.toString()}`,
  );
  const label = `${FUTURES_HISTORY_NAMES[slug]} ${contract} settlements from ${from} to ${to}`;
  const rows = outcome.data?.settlements ?? [];
  if (!outcome.data || rows.length === 0) {
    return errorResult(
      describeUnavailable(label, outcome, `No ${label}.`),
    );
  }

  const { unit, lines } = settlementCurveContext(slug, outcome.data);
  const shown = rows.slice(-FUTURES_HISTORY_MAX_ROWS);
  return textResult(
    [
      `# ${FUTURES_HISTORY_NAMES[slug]} ${outcome.data.contract ?? contract} — daily settlements`,
      "",
      `- **Window**: ${from} to ${to} (trading days only)`,
      `- **Rows returned by the API**: ${rows.length}`,
      ...lines,
      "",
      `| Trading date | Settlement (${unit}) |`,
      "| --- | --- |",
      ...shown.map(
        (r) => `| ${futuresCell(r.trade_date)} | ${futuresCell(r.settlement)} |`,
      ),
      ...(shown.length < rows.length
        ? [
            "",
            `⚠ Partial answer: the API returned ${rows.length} rows and this answer shows the newest ${shown.length}. Use a shorter from/to window for the rest.`,
          ]
        : []),
      "",
      "_Data from [OilPriceAPI](https://oilpriceapi.com)_",
    ].join("\n"),
  );
}

server.registerTool(
  "opa_get_futures_history",
  {
    title: "Get Futures Settlement History",
    description:
      "Get daily, weekly or monthly OHLC history per contract month for brent, wti, natural-gas (NYMEX Henry Hub) or gasoil (ICE Low Sulphur Gas Oil, USD per tonne) futures between two dates. Use when the user asks how a futures contract traded over time or for past settlements; opa_get_futures and opa_get_futures_curve return only the current front month and curve. The date range is at most 730 days and cannot include future dates. Pass contract_month (YYYY-MM) for one contract; without it every listed contract month is returned and the answer shows at most 400 rows, saying what it left out. Daily close is the last captured price; exchange settlement is shown where the API reports it. nbp-gas (UK NBP gas, pence per therm) and irish-power (Irish SEM baseload power, EUR per MWh) differ: contract_month is required and also takes a quarter, a year or an NBP season, rows are daily settlements only, and the range may reach 1830 days. NBP quarters, seasons and years are averages derived from the months; Irish power is thinly traded, so a settlement may be an exchange estimate. Futures data sits behind the API's futures entitlement. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      contract: z
        .enum(FUTURES_HISTORY_INSTRUMENTS)
        .default("brent")
        .describe(
          "Instrument: brent, wti, natural-gas, gasoil (ICE Low Sulphur Gas Oil), nbp-gas (UK NBP gas) or irish-power (Irish SEM baseload) (default: brent).",
        ),
      from: z
        .string()
        .regex(FUTURES_HISTORY_DATE)
        .describe("Inclusive start date, YYYY-MM-DD (UTC)."),
      to: z
        .string()
        .regex(FUTURES_HISTORY_DATE)
        .optional()
        .describe(
          "Inclusive end date, YYYY-MM-DD (UTC). Defaults to today. At most 730 days after from (1830 for nbp-gas and irish-power).",
        ),
      contract_month: z
        .string()
        .regex(FUTURES_CONTRACT_PERIOD)
        .optional()
        .describe(
          "Contract month, YYYY-MM (e.g. '2026-12'). Optional, except for nbp-gas and irish-power, which require it and also accept a quarter ('2027-Q1') or year ('2027'); nbp-gas accepts '2027-summer' and '2027-winter'.",
        ),
      interval: z
        .enum(FUTURES_HISTORY_INTERVALS)
        .default("daily")
        .describe(
          "Bar size: daily, weekly or monthly (default: daily). nbp-gas and irish-power are daily only.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ contract: requestedContract, from, to, contract_month, interval: requestedInterval }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_futures_history");
    // Defaults re-applied: the live-contract run and unit tests call the
    // handler directly, without the schema's defaults.
    const instrument = requestedContract ?? "brent";
    const interval = requestedInterval ?? "daily";
    const today = new Date().toISOString().slice(0, 10);
    const end = to ?? today;

    const fromDate = futuresHistoryDate(from);
    if (!fromDate) {
      return errorResult(`from '${from}' is not a valid calendar date. Use YYYY-MM-DD.`);
    }
    const toDate = futuresHistoryDate(end);
    if (!toDate) {
      return errorResult(`to '${end}' is not a valid calendar date. Use YYYY-MM-DD.`);
    }
    if (from > end) {
      return errorResult(`from ${from} is after to ${end}; from must be on or before to.`);
    }
    if (end > today) {
      return errorResult(
        `to ${end} is in the future (today is ${today} UTC). Futures history covers past trading days only.`,
      );
    }
    const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / DAY_MS);
    const maxDays = isSettlementCurveFamily(instrument)
      ? SETTLEMENT_HISTORY_MAX_RANGE_DAYS
      : FUTURES_HISTORY_MAX_RANGE_DAYS;
    if (spanDays > maxDays) {
      return errorResult(
        `The range ${from} to ${end} is ${spanDays} days; the API allows at most ${maxDays} days per request. Split it into shorter windows.`,
      );
    }

    if (isSettlementCurveFamily(instrument)) {
      if (!contract_month) {
        return errorResult(
          `contract_month is required for ${instrument}: a month (2027-01), quarter (2027-Q1) or year (2027)${instrument === "nbp-gas" ? ", or a season (2027-summer, 2027-winter)" : ""}. opa_get_futures_curve lists the available contracts.`,
        );
      }
      if (instrument === "irish-power" && /summer|winter/.test(contract_month)) {
        return errorResult(
          "Irish power has no seasons. Use a month (2027-01), quarter (2027-Q1) or year (2027).",
        );
      }
      if (interval !== "daily") {
        return errorResult(`${instrument} history is daily only.`);
      }
      return settlementHistoryResult(instrument, contract_month, from, end);
    }
    if (contract_month && !FUTURES_CONTRACT_MONTH.test(contract_month)) {
      return errorResult(
        `contract_month for ${instrument} must be YYYY-MM (e.g. '2026-12').`,
      );
    }

    const query = new URLSearchParams({ from, to: end });
    if (contract_month) query.set("contract_month", contract_month);
    query.set("interval", interval);
    const path = FUTURES_HISTORY_PATHS[instrument];
    const outcome = await requestApi<FuturesHistoryData>(`${path}?${query.toString()}`);
    const response = outcome.data;
    const label = `${FUTURES_HISTORY_NAMES[instrument]} history from ${from} to ${end}${contract_month ? ` for ${contract_month}` : ""}`;

    if (!response) {
      return errorResult(
        describeUnavailable(label, outcome, `${label} returned no body.`),
      );
    }

    const hasRows = (response.contracts ?? []).some(
      (c) => Array.isArray(c.daily_data) && c.daily_data.length > 0,
    );
    if (!hasRows) {
      const range = response.available_dates;
      const available =
        range?.earliest || range?.latest
          ? ` The API reports futures history from ${reportedValue(range?.earliest)} to ${reportedValue(range?.latest)}.`
          : "";
      return errorResult(
        `No ${interval} rows for ${label}. The API answered; this is a data-availability fact about the window${contract_month ? " and contract month" : ""}.${available}`,
      );
    }

    return textResult(
      formatFuturesHistory({
        instrument,
        from,
        to: end,
        contractMonth: contract_month,
        interval,
        data: response,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Continuous front-month futures history (ledger v9) — wraps
// GET /v1/futures/continuous/{brent,wti}/historical.
//
// Verified live 2026-11-10 against api.oilpriceapi.com:
//   - a bare object (no {status, data} envelope): commodity, from, to,
//     interval, count, prices[], metadata, summary;
//   - prices[] rows carry numeric date/open/high/low/close/volume, oldest
//     first; open/high/low/volume may be null;
//   - metadata.official_settlement is always false: these are revisable daily
//     bars from collected public snapshots, NOT exchange settlements;
//   - metadata.history_window says when the account's entitlement capped the
//     requested start date (limited/applied_from/message);
//   - 403 without the futures entitlement; 400 on a malformed/reversed range.
// ---------------------------------------------------------------------------

export const CONTINUOUS_FUTURES_INSTRUMENTS = ["brent", "wti"] as const;
type ContinuousFuturesInstrument =
  (typeof CONTINUOUS_FUTURES_INSTRUMENTS)[number];

const CONTINUOUS_FUTURES_PATHS: Record<ContinuousFuturesInstrument, string> = {
  brent: "/v1/futures/continuous/brent/historical",
  wti: "/v1/futures/continuous/wti/historical",
};

const CONTINUOUS_FUTURES_NAMES: Record<ContinuousFuturesInstrument, string> = {
  brent: "Brent continuous front-month futures",
  wti: "WTI continuous front-month futures",
};

// The API's own interval spellings for each bar size.
const CONTINUOUS_INTERVAL_PARAM: Record<
  (typeof FUTURES_HISTORY_INTERVALS)[number],
  string
> = {
  daily: "1d",
  weekly: "1w",
  monthly: "1m",
};

export const CONTINUOUS_FUTURES_MAX_ROWS = 400;

interface ContinuousFuturesBar {
  date?: string;
  price?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  close?: number | null;
  volume?: number | null;
}

interface ContinuousFuturesData {
  commodity?: string;
  from?: string;
  to?: string;
  interval?: string;
  count?: number;
  prices?: ContinuousFuturesBar[];
  metadata?: {
    official_settlement?: boolean;
    daily_price_basis?: string;
    history_available_from?: string;
    history_window?: {
      limited?: boolean;
      requested_from?: string | null;
      applied_from?: string | null;
      message?: string | null;
    };
    roll_method?: string;
    currency?: string;
    unit?: string;
    ticker?: string;
  };
  summary?: {
    first_date?: string | null;
    last_date?: string | null;
    first_price?: number | null;
    last_price?: number | null;
    change?: number | null;
    change_percent?: number | null;
  };
}

export function formatContinuousFuturesHistory(options: {
  instrument: ContinuousFuturesInstrument;
  interval: (typeof FUTURES_HISTORY_INTERVALS)[number];
  from?: string;
  to: string;
  data: ContinuousFuturesData;
}): string {
  const { instrument, interval, data } = options;
  const meta = data.metadata ?? {};
  const bars = (data.prices ?? []).filter(
    (bar) => bar && typeof bar === "object",
  );
  const shown = bars.slice(0, CONTINUOUS_FUTURES_MAX_ROWS);
  const currency = meta.currency ?? FUTURES_INSTRUMENT_QUOTE[instrument]?.currency;
  const unit = meta.unit ?? FUTURES_INSTRUMENT_QUOTE[instrument]?.unit;
  const quote = currency
    ? `Quoted in ${currency}${unit ? ` per ${unit}` : ""}`
    : "Quoted in: currency not reported by the API";

  const lines = [
    `# ${CONTINUOUS_FUTURES_NAMES[instrument]} — ${interval} history`,
    "",
    `- **Window**: ${reportedValue(data.from ?? options.from)} to ${reportedValue(data.to ?? options.to)}`,
    `- **Bars returned by the API**: ${bars.length}`,
    `- _${quote}. Continuous series rolled by the API (${reportedValue(meta.roll_method)}), not one contract month._`,
    "- _These are revisable daily bars from collected public futures snapshots, not official exchange settlements. Use opa_get_futures_history for per-contract settlement history._",
  ];
  const window = meta.history_window;
  if (window?.limited) {
    lines.push(
      `- ⚠ The account's futures entitlement limited the start date: requested ${reportedValue(window.requested_from)}, applied ${reportedValue(window.applied_from)}.${window.message ? ` ${window.message}` : ""}`,
    );
  }
  if (meta.history_available_from) {
    lines.push(
      `- The API reports this series from ${meta.history_available_from}.`,
    );
  }

  const summary = data.summary;
  if (
    summary &&
    typeof summary.first_price === "number" &&
    typeof summary.last_price === "number"
  ) {
    const pct =
      typeof summary.change_percent === "number"
        ? ` (${summary.change_percent >= 0 ? "+" : ""}${summary.change_percent}%)`
        : "";
    const change =
      typeof summary.change === "number"
        ? `${summary.change >= 0 ? "+" : ""}${summary.change}`
        : NOT_REPORTED;
    lines.push(
      `- **Change**: ${summary.first_price} on ${reportedValue(summary.first_date)} to ${summary.last_price} on ${reportedValue(summary.last_date)}: ${change}${pct}`,
    );
  }

  const hasVolume = shown.some((bar) => typeof bar.volume === "number");
  const header = [interval === "daily" ? "Date" : "Period start", "Open", "High", "Low", "Close"];
  if (hasVolume) header.push("Volume");
  lines.push(
    "",
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
  );
  for (const bar of shown) {
    const cells = [
      futuresCell(bar.date),
      futuresCell(bar.open),
      futuresCell(bar.high),
      futuresCell(bar.low),
      futuresCell(bar.close ?? bar.price),
    ];
    if (hasVolume) cells.push(futuresCell(bar.volume));
    lines.push(`| ${cells.join(" | ")} |`);
  }

  if (shown.length < bars.length) {
    lines.push(
      "",
      `⚠ Partial answer: the API returned ${bars.length} bars and this answer shows the first ${shown.length}, through ${reportedValue(shown.at(-1)?.date)}. Narrow the request with a shorter from/to window or a weekly or monthly interval.`,
    );
  }

  lines.push("", `_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
  return lines.join("\n");
}

server.registerTool(
  "opa_get_continuous_futures_history",
  {
    title: "Get Continuous Futures History",
    description:
      "Get daily, weekly or monthly OHLC bars for the continuous (auto-rolled) Brent or WTI front-month futures series between two dates. Use when the user wants one long front-month price series for charting or backtesting, rather than per-contract history. These bars come from collected public futures snapshots and can be revised; they are not official exchange settlements, so use opa_get_futures_history for per-contract settlements. Without from, the API returns its permitted history window; dates cannot be in the future. The answer shows at most 400 bars and says what it left out. Historical depth depends on the account's futures entitlement, and the answer states any start-date cap the API applied. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      contract: z
        .enum(CONTINUOUS_FUTURES_INSTRUMENTS)
        .default("brent")
        .describe("Continuous series: brent or wti (default: brent)."),
      from: z
        .string()
        .regex(FUTURES_HISTORY_DATE)
        .optional()
        .describe(
          "Inclusive start date, YYYY-MM-DD (UTC). Optional; omit for the API's permitted history window.",
        ),
      to: z
        .string()
        .regex(FUTURES_HISTORY_DATE)
        .optional()
        .describe("Inclusive end date, YYYY-MM-DD (UTC). Defaults to today."),
      interval: z
        .enum(FUTURES_HISTORY_INTERVALS)
        .default("daily")
        .describe("Bar size: daily, weekly or monthly (default: daily)."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ contract: requestedContract, from, to, interval: requestedInterval }) => {
    if (!getApiKey()) {
      return keylessTeaserResult("opa_get_continuous_futures_history");
    }
    const instrument = requestedContract ?? "brent";
    const interval = requestedInterval ?? "daily";
    const today = new Date().toISOString().slice(0, 10);
    const end = to ?? today;

    if (from && !futuresHistoryDate(from)) {
      return errorResult(`from '${from}' is not a valid calendar date. Use YYYY-MM-DD.`);
    }
    if (!futuresHistoryDate(end)) {
      return errorResult(`to '${end}' is not a valid calendar date. Use YYYY-MM-DD.`);
    }
    if (from && from > end) {
      return errorResult(`from ${from} is after to ${end}; from must be on or before to.`);
    }
    if (end > today) {
      return errorResult(
        `to ${end} is in the future (today is ${today} UTC). Continuous futures history covers past trading days only.`,
      );
    }

    const query = new URLSearchParams();
    if (from) query.set("from", from);
    query.set("to", end);
    query.set("interval", CONTINUOUS_INTERVAL_PARAM[interval]);
    const outcome = await requestApi<ContinuousFuturesData>(
      `${CONTINUOUS_FUTURES_PATHS[instrument]}?${query.toString()}`,
    );
    const label = `${CONTINUOUS_FUTURES_NAMES[instrument]} history${from ? ` from ${from}` : ""} to ${end}`;
    const response = outcome.data;
    if (!response) {
      return errorResult(
        describeUnavailable(label, outcome, `${label} returned no body.`),
      );
    }
    if (!Array.isArray(response.prices) || response.prices.length === 0) {
      const since = response.metadata?.history_available_from;
      return errorResult(
        `No ${interval} bars for ${label}. The API answered; this is a data-availability fact about the window.${since ? ` The API reports this series from ${since}.` : ""}`,
      );
    }

    return textResult(
      formatContinuousFuturesHistory({
        instrument,
        interval,
        from,
        to: end,
        data: response,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// US physical natural gas hubs (#64) — wraps /v1/natural-gas/hubs (api#1294).
// The API endpoint exists precisely because customers searched for hub codes
// (Waha, SoCal Citygate, Algonquin...) and 404'd; this tool closes the same
// discoverability gap on the MCP surface.
// ---------------------------------------------------------------------------

interface HubQuote {
  hub: string;
  name: string;
  code: string;
  region?: string;
  price: number | null;
  currency?: string;
  unit?: string;
  as_of?: string;
  history_since?: string;
  history_days?: number;
  basis_to_henry?: number | null;
  benchmark_price?: number | null;
  basis_history?: Array<Record<string, unknown>>;
}

interface HubsIndexData {
  benchmark: {
    code: string;
    name: string;
    price: number | null;
    as_of?: string;
  };
  hubs: HubQuote[];
  meta?: Record<string, unknown>;
}

server.registerTool(
  "opa_get_natural_gas_hubs",
  {
    title: "Get US Natural Gas Hub Prices",
    description:
      "Get US physical natural gas hub prices as basis to Henry Hub (USD/MMBtu). Use when the user asks about regional gas prices or hub basis — Waha (West Texas/Permian), SoCal Citygate, Chicago Citygate, Algonquin Citygate, Eastern Gas South (formerly Dominion South), Houston Ship Channel. Without a hub, returns each live hub available to the account plus its basis; with a hub, returns that hub's latest price, basis, and basis history. Hub series differ in depth — check history_days before requesting a long window. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      hub: z
        .string()
        .optional()
        .describe(
          "Optional hub slug: waha, socal, chicago, algonquin, eastern-gas-south, houston-ship-channel. Omit to list all live hubs with their basis to Henry Hub.",
        ),
      past: z
        .string()
        .optional()
        .describe(
          "Optional basis-history window for a single hub, e.g. 30d, 6m, 1y (only used when hub is given).",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ hub, past }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_natural_gas_hubs");

    if (hub) {
      const query = past ? `?past=${encodeURIComponent(past)}` : "";
      const outcome = await requestApi<ApiResponse<HubQuote>>(
        `/v1/natural-gas/hubs/${encodeURIComponent(hub.toLowerCase())}${query}`,
      );
      const response = outcome.data;
      if (!response || response.status !== "success") {
        return errorResult(
          describeUnavailable(
            `Natural gas hub data for '${hub}'`,
            outcome,
            `No data for natural gas hub '${hub}'.`,
            "Valid slugs: waha, socal, chicago, algonquin, eastern-gas-south, houston-ship-channel.",
          ),
        );
      }
      const q = response.data;
      let text = `# ${q.name ?? hub} Natural Gas\n\n`;
      text += "```json\n" + JSON.stringify(q, null, 2) + "\n```\n";
      text +=
        "\n_basis_to_henry = hub price − Henry Hub price on the same gas day (USD/MMBtu) | Data from [OilPriceAPI](https://oilpriceapi.com)_";
      return textResult(text);
    }

    const outcome = await requestApi<ApiResponse<HubsIndexData>>(
      "/v1/natural-gas/hubs",
    );
    const response = outcome.data;
    if (!response || response.status !== "success") {
      return errorResult(
        describeUnavailable(
          "Natural gas hub data",
          outcome,
          "Natural gas hub data is not available: the API answered but returned no hub index.",
        ),
      );
    }
    const { benchmark, hubs } = response.data;
    let text = "# US Natural Gas Hubs — Basis to Henry Hub\n\n";
    if (benchmark) {
      text += `Benchmark: **${benchmark.name}** ${benchmark.price != null ? `$${benchmark.price}` : "n/a"}${benchmark.as_of ? ` (as of ${benchmark.as_of})` : ""}\n\n`;
    }
    text += "| Hub | Price | Basis | History since |\n|---|---|---|---|\n";
    for (const h of hubs ?? []) {
      const price = h.price != null ? `$${h.price}` : "n/a";
      const basis =
        h.basis_to_henry != null
          ? `${h.basis_to_henry >= 0 ? "+" : ""}${h.basis_to_henry}`
          : "n/a";
      text += `| ${h.name} (${h.hub}) | ${price} | ${basis} | ${h.history_since ?? "?"} (${h.history_days ?? "?"}d) |\n`;
    }
    text +=
      "\n_USD/MMBtu; basis = hub − Henry Hub, same gas day. Hub histories differ in depth — check history_days. | Data from [OilPriceAPI](https://oilpriceapi.com)_";
    return textResult(text);
  },
);

// ---------------------------------------------------------------------------
// EIA weekly natural gas storage (ledger v9) — wraps GET /v1/natural-gas/storage.
//
// Verified live 2026-11-10: {success: true, storage: {...}, metadata: {...},
// historical_data?: [...]}, numeric values as decimal strings (Bcf), weeks
// newest first. The API serves it behind a plan gate (403 otherwise) and
// answers 404 when no report is loaded. `weeks` is not bounded by the API;
// the tool bounds it.
// ---------------------------------------------------------------------------

export const NATURAL_GAS_STORAGE_MAX_WEEKS = 52;

interface NaturalGasStorageWeek {
  report_date?: string;
  current_bcf?: string | number | null;
  week_change_bcf?: string | number | null;
  year_ago_bcf?: string | number | null;
  five_year_avg_bcf?: string | number | null;
  surplus_deficit?: string | number | null;
  percentage_of_avg?: string | number | null;
  season?: string | null;
  unusual_change?: boolean | null;
  last_updated?: string | null;
}

interface NaturalGasStorageData {
  success?: boolean;
  storage?: NaturalGasStorageWeek;
  historical_data?: NaturalGasStorageWeek[];
  metadata?: {
    source?: string;
    report_week_ending?: string;
    last_updated?: string;
    next_update?: string;
  };
}

function signedCell(value: unknown): string {
  const cell = futuresCell(value);
  if (cell === NOT_REPORTED) return cell;
  return /^-/.test(cell) ? cell : `+${cell}`;
}

export function formatNaturalGasStorage(data: NaturalGasStorageData): string {
  const latest = data.storage ?? {};
  const meta = data.metadata ?? {};
  const lines = [
    "# EIA Weekly Natural Gas Storage — Lower 48 working gas",
    "",
    `- **Week ending**: ${reportedValue(latest.report_date ?? meta.report_week_ending)}`,
    `- **Working gas in storage**: ${futuresCell(latest.current_bcf)} Bcf (${signedCell(latest.week_change_bcf)} Bcf on the week)`,
    `- **Year ago**: ${futuresCell(latest.year_ago_bcf)} Bcf`,
    `- **Five-year average**: ${futuresCell(latest.five_year_avg_bcf)} Bcf; surplus (+) or deficit (-) against it: ${signedCell(latest.surplus_deficit)} Bcf (${futuresCell(latest.percentage_of_avg)}% of the average)`,
  ];
  if (latest.season) lines.push(`- **Season**: ${latest.season}`);
  if (latest.unusual_change === true) {
    lines.push("- ⚠ The API flags this week's change as unusual.");
  }
  lines.push(
    `- **Source**: ${reportedValue(meta.source)}; stored ${formatUtcTimestamp(meta.last_updated ?? latest.last_updated)}; next scheduled report ${reportedValue(meta.next_update)}`,
  );

  const history = Array.isArray(data.historical_data) ? data.historical_data : [];
  if (history.length > 0) {
    lines.push(
      "",
      `## Last ${history.length} weekly reports (newest first)`,
      "",
      "| Week ending | Working gas (Bcf) | Week change | Year ago | 5-yr avg | vs 5-yr avg |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const week of history) {
      lines.push(
        `| ${futuresCell(week.report_date)} | ${futuresCell(week.current_bcf)} | ${signedCell(week.week_change_bcf)} | ${futuresCell(week.year_ago_bcf)} | ${futuresCell(week.five_year_avg_bcf)} | ${signedCell(week.surplus_deficit)} |`,
      );
    }
  }

  lines.push("", `_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
  return lines.join("\n");
}

server.registerTool(
  "opa_get_natural_gas_storage",
  {
    title: "Get Natural Gas Storage",
    description:
      "Get the latest EIA Weekly Natural Gas Storage Report for Lower 48 working gas: the week's level and change, the year-ago level, the five-year average and the surplus or deficit against it, in Bcf. Set historical=true to add the last N weekly reports. Use when the user asks about US natural gas storage, injections or withdrawals. opa_get_storage covers crude oil at Cushing and the SPR, not gas. This dataset is plan-gated: the API answers HTTP 403 when the account's plan does not include it. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      historical: z
        .boolean()
        .default(false)
        .describe("When true, include the last `weeks` weekly reports (default: false)."),
      weeks: z
        .number()
        .int()
        .min(1)
        .max(NATURAL_GAS_STORAGE_MAX_WEEKS)
        .default(4)
        .describe(
          `Number of weekly reports when historical is true, 1 to ${NATURAL_GAS_STORAGE_MAX_WEEKS} (default: 4).`,
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ historical, weeks }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_natural_gas_storage");
    const query = new URLSearchParams();
    if (historical) {
      query.set("historical", "true");
      query.set("weeks", String(weeks ?? 4));
    }
    const qs = query.toString();
    const outcome = await requestApi<NaturalGasStorageData>(
      `/v1/natural-gas/storage${qs ? `?${qs}` : ""}`,
    );
    const label = "EIA weekly natural gas storage";
    const data = outcome.data;
    if (!data || data.success === false || !data.storage) {
      return errorResult(
        describeUnavailable(
          label,
          outcome,
          `${label}: the API answered but returned no storage report.`,
        ),
      );
    }
    return textResult(formatNaturalGasStorage(data));
  },
);

server.registerTool(
  "opa_get_marine_fuels",
  {
    title: "Get Marine Fuel Prices",
    description:
      "Get latest marine fuel (bunker) prices returned for the account, one row per port and fuel, each with the currency, unit, as-of time, age in days and stale flag the API reports. Use when the user asks about bunker fuel, marine fuel, VLSFO, MGO, IFO380, or shipping fuel costs. Filter by port name or UN/LOCODE (e.g., Singapore or SGSIN, Rotterdam or NLRTM) and/or by the fuel type the API reports: VLSFO, MGO_05S (MGO), HFO_380 (IFO380). " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      port: z
        .string()
        .optional()
        .describe(
          "Filter by port name or UN/LOCODE, case-insensitive (e.g., 'Singapore' or 'SGSIN', 'Houston' or 'USHOU')",
        ),
      fuel_type: z
        .string()
        .optional()
        .describe(
          "Filter by fuel type as the API reports it: VLSFO, MGO_05S (MGO also matches), HFO_380 (IFO380 also matches)",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ port, fuel_type }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_marine_fuels");

    // Always request the full list and filter here (#120). Live on 2026-09-13
    // the API's `port` filter matched UN/LOCODEs only and its `fuel_type`
    // filter matched no fuel_type at all, each answering an empty 200
    // (OilpriceAPI/oilpriceapi-api#7774). Forwarding either turned every
    // filtered call into a confident "no data".
    const outcome = await requestApi<ApiResponse<MarineFuelsData>>(
      MARINE_FUELS_LATEST_PATH,
    );
    const response = outcome.data;
    const ports =
      response &&
      response.status === "success" &&
      Array.isArray(response.data?.prices)
        ? response.data.prices
        : [];

    const unavailable = () =>
      errorResult(
        describeUnavailable(
          "Marine fuel price data",
          outcome,
          "No marine fuel price data available: the API answered but returned no bunker prices for this request.",
        ),
      );
    if (ports.length === 0) return unavailable();

    const rows: Array<{ port: MarineFuelPort; fuel: MarineFuelQuote }> = [];
    const portsWithoutFuels: MarineFuelPort[] = [];
    for (const candidate of ports) {
      if (port && !marinePortMatches(candidate, port)) continue;
      const fuels = Array.isArray(candidate.fuels) ? candidate.fuels : [];
      if (fuels.length === 0) portsWithoutFuels.push(candidate);
      for (const fuel of fuels) {
        if (fuel_type && !marineFuelMatches(fuel, fuel_type)) continue;
        rows.push({ port: candidate, fuel });
      }
    }

    const filters = [
      port ? `port "${port}"` : "",
      fuel_type ? `fuel type "${fuel_type}"` : "",
    ].filter(Boolean);

    if (rows.length === 0) {
      if (filters.length === 0) return unavailable();
      // Name what the API DID return, so the caller can retry with a value
      // that exists instead of concluding the dataset is empty.
      const fuelTypes = [
        ...new Set(
          ports.flatMap((p) =>
            (Array.isArray(p.fuels) ? p.fuels : [])
              .map((f) => reportedValue(f.fuel_type))
              .filter((t) => t !== NOT_REPORTED),
          ),
        ),
      ];
      return errorResult(
        `No marine fuel price matched ${filters.join(" and ")}. The API returned ${ports.length} port(s): ${ports.map(marinePortLabel).join(", ")}; fuel types: ${fuelTypes.join(", ") || NOT_REPORTED}. Match port by name or UN/LOCODE and fuel_type by one of those types.`,
      );
    }

    let text = "# Marine Fuel Prices\n\n";
    if (filters.length) {
      text += `_Filtered by ${filters.join(" and ")} across the ${ports.length} ports the API returned._\n\n`;
    }
    const stale = rows.filter(({ fuel }) => fuel.stale === true).length;
    if (stale > 0) {
      text += `_${stale} of ${rows.length} prices are flagged stale by the API. Check As of and Age before quoting them as current._\n\n`;
    }
    const synthetic = rows.filter(({ fuel }) => fuel.synthetic === true).length;
    if (synthetic > 0) {
      text += `_${synthetic} of ${rows.length} prices carry \`synthetic: true\` from the API._\n\n`;
    }

    // A bare 720 with its currency and unit missing reads as dollars to an
    // agent. Every cell is the API's own value or says it was not reported
    // (#105): no `$`, no assumed unit, no substituted timestamp.
    text += `| Port | Fuel Type | Price | Currency | Unit | As of | Age (days) | Stale |\n`;
    text += `|------|-----------|-------|----------|------|-------|------------|-------|\n`;
    for (const { port: p, fuel } of rows) {
      text += `| ${marinePortLabel(p)} | ${reportedValue(fuel.fuel_type)} | ${reportedValue(fuel.price)} | ${reportedValue(fuel.currency)} | ${reportedValue(fuel.unit)} | ${reportedValue(fuel.as_of)} | ${reportedValue(fuel.age_days)} | ${marineStaleCell(fuel.stale)} |\n`;
    }

    if (portsWithoutFuels.length) {
      text += `\n_${portsWithoutFuels.map(marinePortLabel).join(", ")}: returned by the API with no fuel prices._\n`;
    }

    const portCount = new Set(rows.map(({ port: p }) => p)).size;
    text += `\n_${rows.length} price${rows.length === 1 ? "" : "s"} across ${portCount} port${portCount === 1 ? "" : "s"} | Data from [OilPriceAPI](https://oilpriceapi.com)_`;

    return textResult(
      await appendResponseProvenance(text, outcome, {
        auditReceipt: true,
        label: "marine_fuels",
      }),
    );
  },
);

server.registerTool(
  "opa_get_marine_ports",
  {
    title: "Get Marine Fuel Ports",
    description:
      "List the bunkering ports the API carries (UN/LOCODE, name, country, region, major-port flag, fuel services, trading hours), or read one port with its prices collected in the last 24 hours. Use it to resolve a port name to the UN/LOCODE that opa_get_marine_fuel_history needs, or to check which fuel services a port lists. Works with any valid API key; the API applies its own marine per-minute rate limit. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      port: z
        .string()
        .regex(/^[A-Za-z][A-Za-z ]{1,39}$/, "Port must be a UN/LOCODE or a port name (letters and spaces)")
        .optional()
        .describe("One port by UN/LOCODE or name, e.g. 'SGSIN' or 'Singapore'. Omit to list ports."),
      region: z
        .string()
        .regex(/^[A-Za-z][A-Za-z ]{1,39}$/)
        .optional()
        .describe("List filter: region as the API reports it, e.g. 'Asia', 'Europe', 'Americas', 'Middle East'"),
      country: z
        .string()
        .regex(/^[A-Za-z][A-Za-z .'-]{1,59}$/)
        .optional()
        .describe("List filter: country as the API reports it, e.g. 'Singapore', 'United States'"),
      major_only: z.boolean().optional().describe("List filter: only ports the API flags as major"),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ port, region, country, major_only }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_marine_ports");

    if (port) {
      const code = port.trim().toUpperCase();
      const outcome = await requestApi<ApiResponse<{ port?: MarinePortSummary }>>(
        `/v1/marine-ports/${encodeURIComponent(code)}`,
      );
      if (outcome.status === 404) {
        return errorResult(
          `The API has no marine port "${port}" (HTTP 404). Use opa_get_marine_ports without a port to list the UN/LOCODEs it carries.`,
        );
      }
      const p = outcome.data?.status === "success" ? outcome.data.data?.port : undefined;
      if (!p) {
        return errorResult(
          describeUnavailable(`Marine port "${port}"`, outcome, `The API answered but returned no record for marine port "${port}".`),
        );
      }
      const label = marinePortLabel({ port_code: p.code, port_name: p.name });
      let text = `# Marine Port: ${label}\n\n`;
      text += `Country: ${reportedValue(p.country)} | Region: ${reportedValue(p.region)} | Major port: ${yesNo(p.major_port)}\n`;
      text += `Fuel services: ${listCell(p.fuel_services)}\n`;
      text += `Trading hours: ${reportedValue(p.trading_hours)} | Timezone: ${reportedValue(p.timezone)}\n\n`;
      const prices = Array.isArray(p.recent_prices) ? p.recent_prices : [];
      if (prices.length === 0) {
        text += "_The API returned no prices observed in the last 7 days for this port. Use opa_get_marine_fuels for the latest assessment with its age._\n";
      } else {
        text += "Latest available prices (up to 7 days old):\n\n";
        text += "| Fuel Type | Price | Currency | Unit | Collected | Observed | Age (days) | Stale |\n|-----------|-------|----------|------|-----------|----------|------------|-------|\n";
        for (const f of prices) {
          text += `| ${reportedValue(f.fuel_type)} | ${reportedValue(f.price)} | ${reportedValue(f.currency)} | ${reportedValue(f.unit)} | ${reportedValue(f.collected_at ?? f.timestamp)} | ${reportedValue(f.as_of)} | ${reportedValue(f.age_days)} | ${marineStaleCell(f.stale)} |\n`;
        }
      }
      text += "\n_Data from [OilPriceAPI](https://oilpriceapi.com)_";
      return textResult(text);
    }

    const query = new URLSearchParams();
    if (region) query.set("region", region.trim());
    if (country) query.set("country", country.trim());
    if (major_only) query.set("major_ports", "true");
    const qs = query.toString();
    const outcome = await requestApi<ApiResponse<{ ports?: MarinePortSummary[] }>>(
      `/v1/marine-ports${qs ? `?${qs}` : ""}`,
    );
    const ports =
      outcome.data?.status === "success" && Array.isArray(outcome.data.data?.ports)
        ? outcome.data.data.ports
        : [];
    if (ports.length === 0) {
      const filters = [region && `region "${region}"`, country && `country "${country}"`, major_only && "major ports only"]
        .filter(Boolean)
        .join(", ");
      return errorResult(
        describeUnavailable(
          "The marine port directory",
          outcome,
          `The API returned no marine ports${filters ? ` for ${filters}` : ""}.`,
          filters ? "Retry without filters to see the regions and countries it carries." : undefined,
        ),
      );
    }
    let text = "# Marine Fuel Ports\n\n";
    text += "| Code | Name | Country | Region | Major | Fuel services | Trading hours |\n";
    text += "|------|------|---------|--------|-------|---------------|---------------|\n";
    for (const p of ports) {
      text += `| ${reportedValue(p.code)} | ${reportedValue(p.name)} | ${reportedValue(p.country)} | ${reportedValue(p.region)} | ${yesNo(p.major_port)} | ${listCell(p.fuel_services)} | ${reportedValue(p.trading_hours)} |\n`;
    }
    text += `\n_${ports.length} port${ports.length === 1 ? "" : "s"}. A listed fuel service does not guarantee a priced series; opa_get_marine_fuels shows what is priced. | Data from [OilPriceAPI](https://oilpriceapi.com)_`;
    return textResult(text);
  },
);

server.registerTool(
  "opa_get_marine_fuel_history",
  {
    title: "Get Marine Fuel Price History",
    description:
      "Get the daily price history of one marine fuel at one port: one row per assessment date with price, currency, unit and collection time, plus high/low over the rows returned. Use when the user asks how bunker prices at a port moved over days or months. Needs the port's UN/LOCODE (resolve names with opa_get_marine_ports) and a fuel type: VLSFO, MGO_05S (MGO), HFO_380 (IFO380) or HFO_180. Requires a paid subscription or an active trial; other accounts get HTTP 403. The API rate-limits history more tightly than latest prices and caps the rows per request, so a long window can come back shorter than asked; the answer says when it does. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      port_code: z
        .string()
        .regex(/^[A-Za-z]{5}$/, "port_code must be a 5-letter UN/LOCODE, e.g. SGSIN")
        .describe("Port UN/LOCODE, e.g. 'SGSIN' (Singapore), 'NLRTM' (Rotterdam), 'USHOU' (Houston)"),
      fuel_type: z.enum(MARINE_FUEL_TYPES).describe("Fuel series: VLSFO, MGO_05S (MGO), HFO_380 (IFO380) or HFO_180"),
      days: z.number().int().min(1).max(365).default(30).describe("Days back from now, 1-365 (default 30)"),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ port_code, fuel_type, days = 30 }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_marine_fuel_history");

    const port = port_code.toUpperCase();
    // Send the full series code. A bare `fuel_type=VLSFO` answers an empty 200
    // (live 2026-10-15; OilpriceAPI/oilpriceapi-api#7774), while the series
    // code matches exactly and keeps matching once the API resolves bare types.
    const series = `${fuel_type}_${port}_USD`;
    const outcome = await requestApi<
      ApiResponse<{ prices?: MarineFuelPort[]; metadata?: { period?: { end?: string } } }>
    >(`/v1/prices/marine-fuels/historical?port_code=${port}&fuel_type=${series}&days=${days}`);
    const groups =
      outcome.data?.status === "success" && Array.isArray(outcome.data.data?.prices)
        ? outcome.data.data.prices
        : [];
    const rows = groups.flatMap((g) => (Array.isArray(g.fuels) ? g.fuels : []));
    if (rows.length === 0) {
      return errorResult(
        describeUnavailable(
          `${fuel_type} history at ${port}`,
          outcome,
          `The API returned no ${fuel_type} history at ${port} over the last ${days} days.`,
          "Check the port's fuel services and recent prices with opa_get_marine_ports; a listed service does not guarantee a priced series.",
        ),
      );
    }

    // The API returns every collection, newest first, and can collect one
    // assessment date more than once. Keep the most recently collected value
    // per as_of date; rows without an as_of stay as they are.
    const collected = (f: MarineFuelQuote) => f.collected_at ?? f.timestamp ?? "";
    const byDate = new Map<string, MarineFuelQuote>();
    const undated: MarineFuelQuote[] = [];
    for (const f of rows) {
      const date = isoDate(f.as_of);
      if (date === NOT_REPORTED) {
        undated.push(f);
        continue;
      }
      const held = byDate.get(date);
      if (!held || collected(f) > collected(held)) byDate.set(date, f);
    }
    const dates = [...byDate.keys()].sort().reverse();
    const series_rows = [...dates.map((d) => byDate.get(d)!), ...undated];

    const first = groups[0];
    let text = `# ${fuel_type} History: ${marinePortLabel(first)}\n\n`;
    const units = new Set(series_rows.map((f) => `${reportedValue(f.currency)} ${reportedValue(f.unit)}`));
    const prices = series_rows.map((f) => f.price).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (units.size === 1 && prices.length && !units.values().next().value!.includes(NOT_REPORTED)) {
      text += `High ${Math.max(...prices)} · Low ${Math.min(...prices)} (${units.values().next().value}) over the rows shown.\n\n`;
    }
    const end = Date.parse(outcome.data?.data?.metadata?.period?.end ?? "") || Date.now();
    const windowStart = new Date(end - days * 86_400_000).toISOString().slice(0, 10);
    const earliest = dates.at(-1);
    if (earliest && Date.parse(earliest) - Date.parse(windowStart) > 3 * 86_400_000) {
      text += `_The earliest assessment returned is ${earliest}, later than the requested window start ${windowStart}. The API returned ${rows.length} rows; narrow \`days\` or treat earlier dates as not returned, not as absent from the market._\n\n`;
    }
    const synthetic = series_rows.filter((f) => f.synthetic === true).length;
    if (synthetic) text += `_${synthetic} of ${series_rows.length} rows carry \`synthetic: true\` from the API._\n\n`;

    text += "| Assessment date | Price | Currency | Unit | Collected |\n|-----------------|-------|----------|------|-----------|\n";
    for (const f of series_rows) {
      text += `| ${isoDate(f.as_of)} | ${reportedValue(f.price)} | ${reportedValue(f.currency)} | ${reportedValue(f.unit)} | ${reportedValue(collected(f))} |\n`;
    }
    text += `\n_${dates.length} assessment dates from ${rows.length} rows; where a date was collected more than once, the most recently collected value is shown. | Data from [OilPriceAPI](https://oilpriceapi.com)_`;
    return textResult(
      await appendResponseProvenance(text, outcome, {
        auditReceipt: true,
        label: `${fuel_type}_${port}`,
      }),
    );
  },
);

server.registerTool(
  "opa_get_rig_counts",
  {
    title: "Get US Rig Counts",
    description:
      "Get the latest US rig count (Baker Hughes). Use when the user asks about drilling activity, rig counts, or oil field operations. Returns a single US total rig count with its region and observation date — this source carries no oil/gas split and no prior-week delta. For rigs broken out by US/Canada/international alongside frac spreads and permits, use opa_get_drilling. No parameters needed. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_rig_counts");

    const outcome = await requestApi<ApiResponse<RigCountData>>(
      "/v1/rig-counts/latest",
    );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      return errorResult(
        describeUnavailable(
          "Rig count data",
          outcome,
          "Rig count data is not available: the API answered but returned no rig count record.",
        ),
      );
    }

    return textResult(formatRigCountData(response.data));
  },
);

/**
 * Format the CURRENT live /v1/drilling/latest payload (#31). The old
 * formatter assumed a total_wells/active_rigs/region_breakdown shape the API
 * no longer serves, so every keyed call crashed on
 * `data.total_wells.toLocaleString()`. Exported for tests.
 */
export function formatDrillingData(data: DrillingData): string {
  let text = `# Drilling Activity Snapshot\n\n`;

  if (data.rig_counts && Object.keys(data.rig_counts).length > 0) {
    text += `## Rig Counts\n`;
    for (const [key, value] of Object.entries(data.rig_counts)) {
      const label = key
        .replace(/_/g, " ")
        .toLowerCase()
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .replace(/^Us /, "US ");
      text += `- **${label}**: ${value.toLocaleString()}\n`;
    }
    text += `\n`;
  }

  if (data.frac_spread_count !== undefined) {
    text += `- **Frac Spread Count**: ${data.frac_spread_count.toLocaleString()}\n`;
  }
  if (data.duc_wells_total !== undefined) {
    text += `- **DUC Wells (drilled, uncompleted)**: ${data.duc_wells_total.toLocaleString()}\n`;
  }

  const permits = data.well_permits;
  if (permits?.last_30d !== undefined) {
    text += `- **Well Permits (last 30 days)**: ${permits.last_30d.toLocaleString()}\n`;
  }
  if (permits?.by_state && Object.keys(permits.by_state).length > 0) {
    text += `\n## Permits by State (last 30 days)\n`;
    for (const [state, count] of Object.entries(permits.by_state)) {
      text += `- **${state}**: ${count.toLocaleString()}\n`;
    }
  }

  if (data.deltas && Object.keys(data.deltas).length > 0) {
    text += `\n## Week-over-Week Changes\n`;
    for (const [key, value] of Object.entries(data.deltas)) {
      const sign = value >= 0 ? "+" : "";
      text += `- **${key.replace(/_/g, " ")}**: ${sign}${value.toLocaleString()}\n`;
    }
  }

  if (data.last_updated) {
    text += `\n- **Last Updated**: ${data.last_updated}\n`;
  }

  text += `\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;
  return text;
}

server.registerTool(
  "opa_get_drilling",
  {
    title: "Get Drilling Activity",
    description:
      "Get a drilling activity snapshot: US, Canada, and international rig counts, frac spread count, well permits issued in the last 30 days (with a by-state breakdown), and DUC (drilled-uncompleted) well totals. Use when the user asks about drilling activity, rigs vs frac spreads, or upstream operations. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_drilling");

    const outcome = await requestApi<ApiResponse<DrillingData>>(
      "/v1/drilling/latest",
    );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      return errorResult(
        describeUnavailable(
          "Drilling activity data",
          outcome,
          "Drilling activity data is not available: the API answered but returned no drilling snapshot.",
        ),
      );
    }

    return textResult(formatDrillingData(response.data));
  },
);

// ---------------------------------------------------------------------------
// NEW TOOLS — Sprint 3
// ---------------------------------------------------------------------------

server.registerTool(
  "opa_get_diesel_by_state",
  {
    title: "Get Diesel Price by State",
    description:
      "Get the current average retail diesel price for a US state. Use when the user asks about diesel prices in a specific state, diesel fuel costs by state, or state-level fuel prices. Accepts state names ('California') or 2-letter codes ('CA'). Returns the AAA-sourced state average diesel price. Covers all 50 states plus DC.",
    inputSchema: {
      state: z
        .string()
        .describe(
          "US state name or 2-letter code (e.g., 'California', 'CA', 'Texas', 'TX')",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ state }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_diesel_by_state");

    const stateCode = resolveStateCode(state);
    if (!stateCode) {
      return errorResult(
        `'${state}' is not a recognized US state. Use a full state name (e.g., 'California') or 2-letter code (e.g., 'CA').`,
      );
    }

    const code = `DIESEL_RETAIL_STATE_${stateCode}_USD`;
    const outcome = await requestApi<ApiResponse<PriceData>>(
      `/v1/prices/latest?by_code=${code}`,
    );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      return errorResult(
        `No diesel price data available for ${state} (${stateCode}). State diesel data requires a plan with AAA diesel coverage.`,
      );
    }

    const data = response.data;
    let text = `# Diesel Price — ${stateCode}\n\n`;
    text += `- **Price**: $${data.price.toFixed(3)}/gallon\n`;
    if (data.change_24h !== undefined) {
      const sign = data.change_24h >= 0 ? "+" : "";
      text += `- **24h Change**: ${sign}$${data.change_24h.toFixed(3)}\n`;
    }
    const timestamp = data.updated_at || data.created_at;
    if (timestamp) {
      text += `- **Updated**: ${formatUtcTimestamp(timestamp)}\n`;
    }
    text += `- **Source**: AAA\n`;
    text += `\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;

    return textResult(
      await appendResponseProvenance(text, outcome, {
        auditReceipt: true,
        label: code,
      }),
    );
  },
);

server.registerTool(
  "opa_get_fuel_surcharge",
  {
    title: "Get Fuel Surcharge",
    description:
      "Get carrier-published fuel surcharge percentages for LTL freight and parcel carriers. Use when the user asks about current or historical fuel surcharge rates for carriers like ODFL, Saia, Estes, XPO, ABF, TForce, Averitt, Southeastern Freight, UPS, FedEx, or DHL. Auto mode treats UPS/FedEx/DHL as parcel carriers and other carrier slugs as LTL. Parcel history requires a service_level such as ground, air, or international_air_export.",
    inputSchema: {
      carrier: z
        .string()
        .optional()
        .describe(
          "Optional carrier slug or common name. Examples: odfl, saia, estes, xpo, abf, tforce, averitt, southeastern-freight, ups, fedex, dhl. Omit to list current carriers.",
        ),
      mode: z
        .enum(FUEL_SURCHARGE_MODES)
        .default("auto")
        .describe(
          "Carrier mode: auto (UPS/FedEx/DHL route to parcel; others route to LTL), ltl, or parcel. Default: auto.",
        ),
      service_level: z
        .string()
        .optional()
        .describe(
          "Parcel service level such as ground, air, international_air_export, international_air_import, or international_ground. Optional for latest; required for parcel history.",
        ),
      history: z
        .boolean()
        .default(false)
        .describe(
          "When true, return historical surcharge rows instead of the latest rate. Parcel history requires service_level.",
        ),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(12)
        .describe("History rows to return, from 1 to 100. Default: 12."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ carrier, mode, service_level, history, per_page }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_fuel_surcharge");

    const mapped = fuelSurchargeEndpoint({
      carrier,
      mode,
      service_level,
      history,
      per_page,
    });
    if ("error" in mapped) return errorResult(mapped.error);

    const outcome = await requestApi<ApiResponse<FuelSurchargeData>>(
      mapped.endpoint,
    );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      const target = mapped.carrier
        ? `${mapped.resolvedMode} carrier '${mapped.carrier}'`
        : `${mapped.resolvedMode} carriers`;
      return errorResult(
        `Fuel surcharge data not available for ${target}. Use covered carrier slugs, and include service_level for parcel history. LTL carriers include odfl, saia, estes, xpo, abf, tforce, averitt, and southeastern-freight. Parcel carriers include ups, fedex, and dhl.`,
      );
    }

    const formatted = formatFuelSurchargeData(response.data, {
      mode: mapped.resolvedMode,
      history: Boolean(history),
    });
    return textResult(
      await appendResponseProvenance(formatted, outcome, {
        auditReceipt: true,
        label: mapped.carrier
          ? `fuel_surcharge/${mapped.carrier}`
          : `fuel_surcharge/${mapped.resolvedMode}`,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Fuel surcharge calculator (ledger v9) — wraps GET /v1/fuel-surcharge/calculate.
//
// Verified live 2026-11-10: {status: "success", data: {region, commodity_code,
// index, as_of, stale, stale_reason, inputs, current, weeks[]}}. Any key; no
// plan gate. A missing parameter is HTTP 400 {status: "fail", data: {error,
// errors[]}}; a region with no stored week is 404. The tool checks the
// per-method required inputs itself so the caller gets the fix before a
// metered request is spent.
// ---------------------------------------------------------------------------

export const FUEL_SURCHARGE_CALC_METHODS = ["percent", "per_mile"] as const;
export const FUEL_SURCHARGE_CALC_ROUNDING = ["floor", "ceil", "exact"] as const;
export const FUEL_SURCHARGE_CALC_REGIONS = [
  "national",
  "east-coast",
  "midwest",
  "gulf-coast",
  "rocky-mountain",
  "west-coast",
  "california",
] as const;

interface FuelSurchargeCalcWeek {
  week_of?: string;
  diesel_price?: number | null;
  diesel_change?: number | null;
  retrieved_at?: string | null;
  surcharge_percent?: number | null;
  surcharge_per_mile?: number | null;
}

interface FuelSurchargeCalcData {
  region?: string;
  commodity_code?: string;
  index?: string;
  as_of?: string;
  stale?: boolean;
  stale_reason?: string | null;
  inputs?: Record<string, unknown>;
  current?: FuelSurchargeCalcWeek;
  weeks?: FuelSurchargeCalcWeek[];
}

function surchargeCell(
  week: FuelSurchargeCalcWeek,
  method: (typeof FUEL_SURCHARGE_CALC_METHODS)[number],
): string {
  if (method === "per_mile") {
    return typeof week.surcharge_per_mile === "number"
      ? `$${week.surcharge_per_mile} per mile`
      : NOT_REPORTED;
  }
  return typeof week.surcharge_percent === "number"
    ? `${week.surcharge_percent}%`
    : NOT_REPORTED;
}

function dieselCell(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `$${value}`
    : NOT_REPORTED;
}

export function formatFuelSurchargeCalculation(
  data: FuelSurchargeCalcData,
  method: (typeof FUEL_SURCHARGE_CALC_METHODS)[number],
): string {
  const current = data.current ?? {};
  const inputs = Object.entries(data.inputs ?? {})
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(", ");
  const lines = [
    `# Fuel surcharge calculation — ${reportedValue(data.region)} (${method === "per_mile" ? "USD per mile" : "percent"})`,
    "",
    `- **Index**: ${reportedValue(data.index)} (${reportedValue(data.commodity_code)})`,
    `- **Your schedule, as the API applied it**: ${inputs || NOT_REPORTED}`,
    `- **Latest EIA week**: ${reportedValue(current.week_of ?? data.as_of)}: diesel ${dieselCell(current.diesel_price)}/gal → surcharge **${surchargeCell(current, method)}**`,
  ];
  if (data.stale) {
    lines.push(
      `- ⚠ The API marks the diesel index stale: ${reportedValue(data.stale_reason)}. The latest week may not be the current EIA week.`,
    );
  }
  const weeks = Array.isArray(data.weeks) ? data.weeks : [];
  if (weeks.length > 0) {
    lines.push(
      "",
      `## Last ${weeks.length} EIA week(s), newest first`,
      "",
      "| EIA week | Diesel (USD/gal) | Change | Surcharge | Retrieved |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const week of weeks) {
      const change =
        typeof week.diesel_change === "number"
          ? `${week.diesel_change >= 0 ? "+" : ""}${week.diesel_change}`
          : "-";
      lines.push(
        `| ${reportedValue(week.week_of)} | ${futuresCell(week.diesel_price)} | ${change} | ${surchargeCell(week, method)} | ${formatUtcTimestamp(week.retrieved_at)} |`,
      );
    }
  }
  lines.push(
    "",
    "_Diesel at or below your base price is a 0 surcharge. This applies your own schedule to the EIA index; it is not a carrier-published rate (see opa_get_fuel_surcharge)._",
    "",
    `_Data from [OilPriceAPI](https://oilpriceapi.com)_`,
  );
  return lines.join("\n");
}

server.registerTool(
  "opa_calculate_fuel_surcharge",
  {
    title: "Calculate Fuel Surcharge",
    description:
      "Apply the user's own fuel surcharge schedule to the EIA (DOE) weekly retail on-highway diesel index and return the surcharge for the latest EIA week plus a weekly table. Two methods: percent (completed increments above the base price times the percentage per increment; needs increment and percent_per_increment) and per_mile ((diesel - base) / mpg in USD per mile; needs mpg). Regions are the U.S. average, the EIA PADD regions and California. Use when a shipper or carrier asks what their surcharge is this week under their own schedule; opa_get_fuel_surcharge returns carrier-published rates instead. The answer states when the API marks the index stale. Requires an API key; the API applies no plan gate to this endpoint.",
    inputSchema: {
      base_price: z
        .number()
        .positive()
        .describe("Diesel price (USD/gallon) already built into the base rate, e.g. 1.25."),
      method: z
        .enum(FUEL_SURCHARGE_CALC_METHODS)
        .default("percent")
        .describe("percent (default) or per_mile."),
      increment: z
        .number()
        .min(0.001)
        .optional()
        .describe("Required for percent: diesel step (USD/gallon) per surcharge step, at least 0.001, e.g. 0.05."),
      percent_per_increment: z
        .number()
        .positive()
        .optional()
        .describe("Required for percent: surcharge percentage points added per step, e.g. 1."),
      rounding: z
        .enum(FUEL_SURCHARGE_CALC_ROUNDING)
        .default("floor")
        .describe("percent only: floor (default, completed steps), ceil (a partial step counts) or exact (no banding)."),
      mpg: z
        .number()
        .min(1)
        .optional()
        .describe("Required for per_mile: fleet fuel economy in miles per gallon, at least 1."),
      region: z
        .enum(FUEL_SURCHARGE_CALC_REGIONS)
        .default("national")
        .describe("EIA diesel region (default: national, the U.S. average)."),
      weeks: z
        .number()
        .int()
        .min(1)
        .max(52)
        .default(4)
        .describe("Recent EIA weeks in the table, 1 to 52 (default: 4)."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({
    base_price,
    method: requestedMethod,
    increment,
    percent_per_increment,
    rounding,
    mpg,
    region,
    weeks,
  }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_calculate_fuel_surcharge");
    const method = requestedMethod ?? "percent";
    const missing: string[] = [];
    if (method === "percent") {
      if (increment === undefined) missing.push("increment");
      if (percent_per_increment === undefined) missing.push("percent_per_increment");
    } else if (mpg === undefined) {
      missing.push("mpg");
    }
    if (missing.length > 0) {
      return errorResult(
        `method ${method} needs ${missing.join(" and ")}. Example: ${
          method === "percent"
            ? "base_price 1.25, increment 0.05, percent_per_increment 1"
            : "base_price 1.25, mpg 6.5"
        }.`,
      );
    }

    const query = new URLSearchParams({
      base_price: String(base_price),
      method,
    });
    if (method === "percent") {
      query.set("increment", String(increment));
      query.set("percent_per_increment", String(percent_per_increment));
      query.set("rounding", rounding ?? "floor");
    } else {
      query.set("mpg", String(mpg));
    }
    query.set("region", region ?? "national");
    query.set("weeks", String(weeks ?? 4));

    const outcome = await requestApi<ApiResponse<FuelSurchargeCalcData>>(
      `/v1/fuel-surcharge/calculate?${query.toString()}`,
    );
    const label = `The fuel surcharge calculation for ${region ?? "national"}`;
    const data = outcome.data;
    if (!data || data.status !== "success" || !data.data?.current) {
      return errorResult(
        describeUnavailable(
          label,
          outcome,
          `${label}: the API answered without a latest EIA week.`,
        ),
      );
    }
    return textResult(
      await appendResponseProvenance(
        formatFuelSurchargeCalculation(data.data, method),
        outcome,
        {
          auditReceipt: true,
          label: `fuel_surcharge_calc/${region ?? "national"}`,
        },
      ),
    );
  },
);

server.registerTool(
  "opa_get_storage",
  {
    title: "Get Oil Storage Levels",
    description:
      "Get oil storage and inventory levels for Cushing, Oklahoma (WTI delivery hub) and/or the US Strategic Petroleum Reserve (SPR). Use when the user asks about oil inventories, storage levels, Cushing stocks, or the SPR. Returns current inventory levels with changes. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      facility: z
        .enum(["cushing", "spr", "all"])
        .default("all")
        .describe(
          "Storage facility: cushing (WTI delivery hub), spr (Strategic Petroleum Reserve), or all (default: all)",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ facility }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_storage");

    const sections: string[] = ["# Oil Storage Levels\n"];
    // Every facility the caller asked for that did NOT come back, with the
    // reason the API gave. Previously these were dropped: `all` returned a
    // successful-looking answer with the SPR half silently missing, and `spr`
    // returned an entitlement hint for what is actually an empty dataset (#93).
    const unavailable: string[] = [];
    let hasData = false;

    const facilities: Array<{ key: string; endpoint: string; label: string }> =
      [
        {
          key: "cushing",
          endpoint: "/v1/storage/cushing",
          label: "Cushing, Oklahoma (WTI Hub)",
        },
        {
          key: "spr",
          endpoint: "/v1/storage/spr",
          label: "Strategic Petroleum Reserve (SPR)",
        },
      ];

    for (const f of facilities) {
      if (facility !== f.key && facility !== "all") continue;

      let outcome: ApiRequestOutcome<ApiResponse<Record<string, unknown>>>;
      try {
        outcome = await requestApi<ApiResponse<Record<string, unknown>>>(
          f.endpoint,
        );
      } catch (error) {
        // A deadline on ONE facility must not discard another facility that
        // already succeeded — that would silently drop half the answer, which
        // is the exact failure #93 exists to prevent. Host cancellation is
        // different: the caller wants no answer, so it propagates.
        if (
          error instanceof ApiTimeoutError &&
          error.reason === "timeout" &&
          facility === "all"
        ) {
          unavailable.push(`${f.label} storage data — ${error.message}`);
          continue;
        }
        throw error;
      }

      if (outcome.data?.status === "success") {
        hasData = true;
        sections.push(`## ${f.label}\n`);
        sections.push(
          "```json\n" + JSON.stringify(outcome.data.data, null, 2) + "\n```\n",
        );
        continue;
      }

      unavailable.push(
        outcome.data
          ? `${f.label} — the API answered but returned no usable storage record.`
          : describeRequestFailure(`${f.label} storage data`, outcome),
      );
    }

    if (!hasData) {
      return errorResult(
        unavailable.length > 0
          ? unavailable.join("\n")
          : `No storage facility was requested for '${facility}'.`,
      );
    }

    if (unavailable.length > 0) {
      sections.push("## Not returned\n");
      for (const note of unavailable) sections.push(`- ${note}`);
      sections.push("");
    }

    sections.push("_Data from [OilPriceAPI](https://oilpriceapi.com)_");
    return textResult(sections.join("\n"));
  },
);

server.registerTool(
  "opa_get_opec_production",
  {
    title: "Get OPEC Production",
    description:
      "Get the latest OPEC oil production data. Use when the user asks about OPEC output, production quotas, supply cuts, or OPEC+ compliance. Returns available country-level production figures. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_opec_production");

    const outcome = await requestApi<ApiResponse<Record<string, unknown>>>(
      "/v1/ei/opec_productions/latest",
    );
    const response = outcome.data;

    if (!response || !response.data) {
      return errorResult(
        describeUnavailable(
          "OPEC production data",
          outcome,
          "OPEC production data is not available: the API answered but returned no production record.",
        ),
      );
    }

    let text = "# OPEC Production Data\n\n";
    text += "```json\n" + JSON.stringify(response.data, null, 2) + "\n```\n";
    text += "\n_Data from [OilPriceAPI](https://oilpriceapi.com)_";

    return textResult(text);
  },
);

server.registerTool(
  "opa_get_forecasts",
  {
    title: "Get Price Forecasts",
    description:
      "Get energy price forecasts from EIA Short-Term Energy Outlook (STEO) and other sources. Use when the user asks about price predictions, outlooks, or where oil/gas prices are heading. Returns forecast data available to the account. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_forecasts");

    const outcome = await requestApi<ApiResponse<Record<string, unknown>>>(
      "/v1/ei/forecasts/latest",
    );
    const response = outcome.data;

    if (!response || !response.data) {
      return errorResult(
        describeUnavailable(
          "Forecast data",
          outcome,
          "Forecast data is not available: the API answered but returned no forecast record.",
        ),
      );
    }

    let text = "# Energy Price Forecasts\n\n";
    text += "```json\n" + JSON.stringify(response.data, null, 2) + "\n```\n";
    text +=
      "\n_Source: EIA STEO | Data from [OilPriceAPI](https://oilpriceapi.com)_";

    return textResult(text);
  },
);

// ---------------------------------------------------------------------------
// NEW TOOLS — Sprint 4 (EIA inventories, well permits, refining spreads)
// ---------------------------------------------------------------------------

server.registerTool(
  "opa_get_oil_inventories",
  {
    title: "Get EIA Oil Inventories",
    description:
      "Get the latest EIA weekly petroleum inventory (stocks) data. Use when the user asks about oil inventories, crude stocks, weekly EIA stocks, inventory builds/draws, or product-level inventory levels. Returns the latest weekly figures available to the account; optionally a summary view or a breakdown by petroleum product. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      view: z
        .enum(["latest", "summary", "by_product"])
        .default("latest")
        .describe(
          "Which view to return: latest (most recent weekly snapshot), summary (headline totals + week-over-week change), or by_product (breakdown per petroleum product). Default: latest.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ view }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_oil_inventories");

    const endpointByView: Record<string, string> = {
      latest: "/v1/ei/oil_inventories/latest",
      summary: "/v1/ei/oil_inventories/summary",
      by_product: "/v1/ei/oil_inventories/by_product",
    };

    const outcome = await requestApi<ApiResponse<Record<string, unknown>>>(
      endpointByView[view],
    );
    const response = outcome.data;

    if (!response || !response.data) {
      return errorResult(
        describeUnavailable(
          "EIA oil inventory data",
          outcome,
          "EIA oil inventory data is not available: the API answered but returned no inventory record for this view.",
        ),
      );
    }

    let text = `# EIA Weekly Oil Inventories (${view})\n\n`;
    text += "```json\n" + JSON.stringify(response.data, null, 2) + "\n```\n";
    text +=
      "\n_Source: EIA Weekly Petroleum Status Report | Data from [OilPriceAPI](https://oilpriceapi.com)_";

    return textResult(text);
  },
);

// ---------------------------------------------------------------------------
// Macro and energy data release calendar (ledger v9) — wraps
// GET /v1/macro/releases.
//
// Verified live 2026-11-10: {status: "success", data: {releases: [...],
// meta: {count, period, calendar: {status, coverage_start, coverage_end,
// forward_coverage_days}, generated_at}}}. Any valid key; no plan gate.
// meta.calendar.status decides whether an empty list can be trusted:
// ok = coverage spans the window, gap = coverage ends early, not_loaded = no
// calendar held.
// ---------------------------------------------------------------------------

export const MACRO_RELEASE_SOURCES = [
  "bls",
  "eia",
  "fed",
  "opec",
  "baker_hughes",
] as const;
export const MACRO_RELEASE_IMPORTANCE = ["high", "medium", "low"] as const;

interface MacroRelease {
  source?: string;
  indicator_code?: string;
  name?: string;
  release_date?: string;
  importance?: string;
  released?: boolean;
  schedule_basis?: string;
  actual?: number | null;
  previous?: number | null;
  consensus?: number | null;
  surprise?: number | null;
}

interface MacroReleasesData {
  releases?: MacroRelease[];
  meta?: {
    count?: number;
    period?: string;
    calendar?: {
      status?: string;
      coverage_start?: string | null;
      coverage_end?: string | null;
      forward_coverage_days?: number | null;
    };
    generated_at?: string;
  };
}

function calendarCaveat(meta: MacroReleasesData["meta"]): string | null {
  const calendar = meta?.calendar;
  const status = calendar?.status;
  if (status === "ok") return null;
  if (status === "gap") {
    return `⚠ The API's release calendar ends at ${formatUtcTimestamp(calendar?.coverage_end)}, before the end of this window. Releases after that date are not listed, so their absence is not evidence that none are scheduled.`;
  }
  if (status === "not_loaded") {
    return "⚠ The API holds no release calendar right now (calendar status not_loaded), so an empty or short list says nothing about what is scheduled.";
  }
  return `⚠ The API did not report calendar coverage (status ${reportedValue(status)}), so an empty or short list cannot be trusted as complete.`;
}

export function formatMacroReleases(options: {
  days: number;
  importance?: string;
  source?: string;
  data: MacroReleasesData;
}): string {
  const { data } = options;
  const releases = Array.isArray(data.releases) ? data.releases : [];
  const filters = [
    options.source ? `source ${options.source}` : null,
    options.importance ? `${options.importance} importance` : null,
  ].filter(Boolean);
  const lines = [
    `# Scheduled economic and energy data releases — next ${options.days} days`,
    "",
    `- **Releases listed**: ${releases.length}${filters.length ? ` (${filters.join(", ")})` : ""}`,
    `- **Calendar coverage**: ${reportedValue(data.meta?.calendar?.status)}, ${formatUtcTimestamp(data.meta?.calendar?.coverage_start)} to ${formatUtcTimestamp(data.meta?.calendar?.coverage_end)}`,
    "- _Times are UTC. Actual, previous, consensus and surprise appear once the API knows them._",
  ];
  const caveat = calendarCaveat(data.meta);
  if (caveat) lines.push("", caveat);

  if (releases.length === 0) {
    lines.push("", "No releases are scheduled in this window.");
  } else {
    const hasValues = releases.some((r) =>
      [r.actual, r.previous, r.consensus, r.surprise].some(
        (v) => typeof v === "number",
      ),
    );
    const header = ["Release (UTC)", "Source", "Release", "Indicator", "Importance", "Status"];
    if (hasValues) header.push("Actual", "Previous", "Consensus", "Surprise");
    lines.push(
      "",
      `| ${header.join(" | ")} |`,
      `| ${header.map(() => "---").join(" | ")} |`,
    );
    for (const r of releases) {
      const status =
        r.released === true
          ? "released"
          : r.released === false
            ? `scheduled (${reportedValue(r.schedule_basis)})`
            : NOT_REPORTED;
      const cells = [
        formatUtcTimestamp(r.release_date),
        reportedValue(r.source),
        reportedValue(r.name),
        reportedValue(r.indicator_code),
        reportedValue(r.importance),
        status,
      ];
      if (hasValues) {
        for (const v of [r.actual, r.previous, r.consensus, r.surprise]) {
          cells.push(typeof v === "number" ? String(v) : "-");
        }
      }
      lines.push(`| ${cells.join(" | ")} |`);
    }
  }

  lines.push("", `_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
  return lines.join("\n");
}

server.registerTool(
  "opa_get_macro_releases",
  {
    title: "Get Macro Release Calendar",
    description:
      "List scheduled economic and energy data releases from BLS, EIA, the Fed, OPEC and Baker Hughes over the next 1 to 90 days, in release order (UTC). Use when the user asks when the next EIA inventory report, CPI print, Fed decision, OPEC report or rig count comes out. Actual, previous, consensus and surprise values appear once the API knows them. The answer states the API's calendar coverage, so an empty list is only reported as 'nothing scheduled' when coverage spans the window. Requires an API key; the API applies no plan gate to this endpoint.",
    inputSchema: {
      days: z
        .number()
        .int()
        .min(1)
        .max(90)
        .default(30)
        .describe("Look-ahead window in days, 1 to 90 (default: 30)."),
      importance: z
        .enum(MACRO_RELEASE_IMPORTANCE)
        .optional()
        .describe("Only releases of this importance: high, medium or low."),
      source: z
        .enum(MACRO_RELEASE_SOURCES)
        .optional()
        .describe("Only releases from this publisher: bls, eia, fed, opec or baker_hughes."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ days, importance, source }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_macro_releases");
    const window = days ?? 30;
    const query = new URLSearchParams({ days: String(window) });
    if (importance) query.set("importance", importance);
    if (source) query.set("source", source);
    const outcome = await requestApi<ApiResponse<MacroReleasesData>>(
      `/v1/macro/releases?${query.toString()}`,
    );
    const label = "The macro release calendar";
    const data = outcome.data;
    if (!data || data.status !== "success" || !data.data) {
      return errorResult(
        describeUnavailable(
          label,
          outcome,
          `${label}: the API answered without a release list.`,
        ),
      );
    }
    return textResult(
      formatMacroReleases({ days: window, importance, source, data: data.data }),
    );
  },
);

server.registerTool(
  "opa_get_well_permits",
  {
    title: "Get Well Permits",
    description:
      "Get the latest US oil & gas well drilling permit data. Use when the user asks about well permits, new drilling permits, permitting activity, or upstream permit trends. Returns available permits; optionally filtered/aggregated by state or by operator. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      view: z
        .enum(["latest", "by_state", "by_operator"])
        .default("latest")
        .describe(
          "Which view to return: latest (most recent permits), by_state (counts aggregated per state), or by_operator (counts aggregated per operator). Default: latest.",
        ),
      state: z
        .string()
        .optional()
        .describe(
          "Optional US state name or 2-letter code to filter permits (e.g., 'Texas', 'TX'). Applies to the latest and by_state views.",
        ),
      operator: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "Operator name for the by_operator view. For richer filters and explicit freshness metadata, use opa_search_well_permits.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ view, state, operator }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_well_permits");

    const pathByView: Record<string, string> = {
      latest: "/v1/ei/well-permits/latest",
      by_state: "/v1/ei/well-permits/by-state",
      by_operator: "/v1/ei/well-permits/by-operator",
    };

    let endpoint = pathByView[view];
    const query = new URLSearchParams();

    if (state) {
      const stateCode = resolveStateCode(state);
      if (!stateCode) {
        return errorResult(
          `'${state}' is not a recognized US state. Use a full state name (e.g., 'Texas') or 2-letter code (e.g., 'TX').`,
        );
      }
      if (view === "by_state") query.set("state", stateCode);
      else query.set("states", stateCode);
    }

    if (view === "by_operator") {
      if (!operator) {
        return errorResult(
          "The by_operator view requires an operator parameter. Use opa_search_well_permits for operator search with explicit state-health metadata.",
        );
      }
      query.set("operator", operator);
    }

    const queryString = query.toString();
    if (queryString) endpoint += `?${queryString}`;

    const outcome =
      await requestApi<ApiResponse<Record<string, unknown>>>(endpoint);
    const response = outcome.data;

    if (!response || response.status !== "success") {
      return errorResult(
        describeUnavailable(
          "Well permit data",
          outcome,
          "Well permit data is not available: the API answered but returned no permit records for this request.",
        ),
      );
    }

    let text = `# US Well Permits (${view})\n\n`;
    text += "```json\n" + JSON.stringify(response.data, null, 2) + "\n```\n";
    text += "\n_Data from [OilPriceAPI](https://oilpriceapi.com)_";

    return textResult(text);
  },
);

export interface WellPermitSearchOptions {
  state: string;
  county?: string;
  operator?: string;
  start_date?: string;
  end_date?: string;
  page?: number;
  per_page?: number;
}

function validIsoDate(value: string | undefined): boolean {
  if (!value) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().startsWith(value);
}

/**
 * Map a bounded permit search onto the existing core routes. Operator and
 * county are intentionally exclusive because the core exposes them through
 * separate query paths; silently dropping either filter would be misleading.
 */
export function wellPermitSearchEndpoint(
  options: WellPermitSearchOptions,
): { endpoint: string; stateCode: string } | { error: string } {
  const stateCode = resolveStateCode(options.state);
  if (!stateCode) {
    return {
      error:
        "state must be a recognized US state name or 2-letter code (for example, Texas or TX).",
    };
  }
  if (options.operator && options.county) {
    return {
      error:
        "operator and county cannot be combined yet because the core API exposes them on separate search routes. Run one search for each filter.",
    };
  }
  if (!validIsoDate(options.start_date) || !validIsoDate(options.end_date)) {
    return { error: "start_date and end_date must use YYYY-MM-DD." };
  }
  if (
    options.start_date &&
    options.end_date &&
    options.start_date > options.end_date
  ) {
    return { error: "start_date must be on or before end_date." };
  }

  const query = new URLSearchParams();
  query.set("states", stateCode);
  if (options.start_date) query.set("start_date", options.start_date);
  if (options.end_date) query.set("end_date", options.end_date);
  query.set("page", String(options.page ?? 1));
  query.set("per_page", String(options.per_page ?? 25));

  if (options.operator) {
    query.set("operator", options.operator);
    return {
      endpoint: `/v1/ei/well-permits/by-operator?${query.toString()}`,
      stateCode,
    };
  }
  if (options.county) query.set("county", options.county);
  return {
    endpoint: `/v1/ei/well-permits/search?${query.toString()}`,
    stateCode,
  };
}

interface WellPermitStateHealth {
  state_code?: string;
  status?: string;
  recommended_use?: string;
  record_count?: number;
  permit_date_coverage_pct?: number;
  latest_permit_date?: string | null;
  latest_fetched_at?: string | null;
  future_permit_date_count?: number;
  note?: string;
}

function permitHealthFromResponse(
  response: ApiResponse<Record<string, unknown>>,
): WellPermitStateHealth | null {
  const value = response.data?.state;
  return value && typeof value === "object"
    ? (value as WellPermitStateHealth)
    : null;
}

function formatPermitHealth(health: WellPermitStateHealth): string {
  return [
    `- Status: **${health.status ?? "unknown"}**`,
    `- Recommended use: ${health.recommended_use ?? "No recommendation supplied."}`,
    `- Records: ${health.record_count ?? "unknown"}`,
    `- Permit-date coverage: ${health.permit_date_coverage_pct ?? "unknown"}%`,
    `- Latest permit date: ${health.latest_permit_date ?? "unknown"}`,
    `- Latest fetched at: ${health.latest_fetched_at ?? "unknown"}`,
    `- Future-dated records: ${health.future_permit_date_count ?? "unknown"}`,
  ].join("\n");
}

server.registerTool(
  "opa_search_well_permits",
  {
    title: "Search Well Permits",
    description:
      "Search well permits in one US state by county or operator and optional permit-date range. The tool checks the core API's measured state-health gate first, fails closed for unavailable/attention states, and always returns freshness, date coverage, source provenance, and any staleness/degradation caveat with the records. Operator and county filters currently require separate searches.",
    inputSchema: {
      state: z
        .string()
        .describe("Required US state name or 2-letter code, e.g. Texas or TX."),
      county: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "Optional county-name search. Cannot be combined with operator.",
        ),
      operator: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "Optional operator-name search. Cannot be combined with county.",
        ),
      start_date: z
        .string()
        .optional()
        .describe("Optional inclusive permit-date lower bound (YYYY-MM-DD)."),
      end_date: z
        .string()
        .optional()
        .describe("Optional inclusive permit-date upper bound (YYYY-MM-DD)."),
      page: z.number().int().min(1).default(1),
      per_page: z.number().int().min(1).max(100).default(25),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async (options) => {
    if (!getApiKey()) return keylessTeaserResult("opa_search_well_permits");

    const mapped = wellPermitSearchEndpoint(options);
    if ("error" in mapped) return errorResult(mapped.error);

    const healthResponse = await makeApiRequest<
      ApiResponse<Record<string, unknown>>
    >(`/v1/ei/well-permits/states/${mapped.stateCode}`);
    if (!healthResponse || healthResponse.status !== "success") {
      return errorResult(
        `State health for ${mapped.stateCode} is unavailable, so the permit search was not run. This tool fails closed rather than returning records without a freshness gate.`,
      );
    }

    const health = permitHealthFromResponse(healthResponse);
    if (!health) {
      return errorResult(
        `State health for ${mapped.stateCode} was malformed, so the permit search was not run.`,
      );
    }
    if (health.status === "unavailable" || health.status === "attention") {
      return errorResult(
        `Permit search blocked by the ${mapped.stateCode} state-health gate (${health.status}). ${health.recommended_use ?? "Use the state-health endpoint for recovery guidance."}`,
      );
    }
    if (
      (options.start_date || options.end_date) &&
      typeof health.permit_date_coverage_pct === "number" &&
      health.permit_date_coverage_pct < 50
    ) {
      return errorResult(
        `Date-based permit search blocked for ${mapped.stateCode}: only ${health.permit_date_coverage_pct}% of records have a permit date. ${health.recommended_use ?? ""}`.trim(),
      );
    }

    const outcome = await requestApi<ApiResponse<Record<string, unknown>>>(
      mapped.endpoint,
    );
    const response = outcome.data;
    if (!response || response.status !== "success") {
      return errorResult(
        describeUnavailable(
          `Well-permit search for ${mapped.stateCode}`,
          outcome,
          `No safe well-permit search result is available for ${mapped.stateCode}: the API answered but returned no matching permits.`,
        ),
      );
    }

    return textResult(
      [
        `# Well Permit Search — ${mapped.stateCode}`,
        "",
        "## Measured state health",
        formatPermitHealth(health),
        "",
        health.status === "available"
          ? "_Health gate passed._"
          : `_Caveat: state status is ${health.status}; treat these records according to the recommendation above._`,
        "",
        "## Results",
        "```json",
        JSON.stringify(response.data, null, 2),
        "```",
        "",
        "_Data and state-health measurement from [OilPriceAPI](https://oilpriceapi.com)_",
      ].join("\n"),
    );
  },
);

// ---------------------------------------------------------------------------
// Permit list and Free-key preview (ledger v9):
//   GET /v1/ei/well-permits          opa_list_well_permits
//   GET /v1/ei/well-permits/preview  opa_preview_well_permits
//
// Verified live 2026-11-10. Both answer {status: "success", data:
// {well_permits: [...], meta}}; each row carries api_number, state_code,
// county, permit_number, permit_type, permit_status, permit_date, operator{},
// well{}, location{}, target{} and provenance{source, fetched_at}. The list's
// meta is {total_count, page, per_page, total_pages}; it needs a Well Permits
// subscription (403 with upgrade_url otherwise). The preview's meta carries
// as_of, data_age_days, stale and per-state data_quality; any key can call it,
// capped at 25 permits from one state over at most 90 days. An unsupported
// preview state is 400 listing the supported codes.
// ---------------------------------------------------------------------------

interface StateWellPermit {
  api_number?: string | null;
  state_code?: string | null;
  county?: string | null;
  permit_number?: string | null;
  permit_type?: string | null;
  permit_status?: string | null;
  permit_date?: string | null;
  operator?: { name?: string | null; name_normalized?: string | null } | null;
  well?: { name?: string | null; number?: string | null; type?: string | null } | null;
  target?: { formation?: string | null; total_depth_proposed?: number | null } | null;
  provenance?: { source?: string | null; fetched_at?: string | null } | null;
}

interface WellPermitListData {
  well_permits?: StateWellPermit[];
  meta?: {
    total_count?: number;
    page?: number;
    per_page?: number;
    total_pages?: number;
  };
}

interface WellPermitPreviewData {
  well_permits?: StateWellPermit[];
  meta?: {
    state?: string;
    days?: number;
    count?: number;
    row_cap?: number;
    as_of?: string | null;
    data_age_days?: number | null;
    stale?: boolean;
    data_quality?: Record<
      string,
      { date_coverage?: string; source?: string; note?: string }
    >;
    upgrade?: { message?: string; upgrade_url?: string };
  };
}

/** A table cell for an optional permit field: "-" for an absent value. */
function permitCell(value: unknown): string {
  if (value === null || value === undefined) return "-";
  const text = String(value).replace(/\s+/g, " ").replace(/\|/g, "/").trim();
  return text || "-";
}

export function formatPermitRows(permits: StateWellPermit[]): string[] {
  const lines = [
    "| Permit date | State | County | Operator | Well | Well type | Permit | API number | Source |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const p of permits) {
    const operator = p.operator?.name_normalized ?? p.operator?.name;
    const well = [p.well?.name, p.well?.number].filter(Boolean).join(" ");
    const permit = [p.permit_type, p.permit_status].filter(Boolean).join(", ");
    lines.push(
      `| ${permitCell(p.permit_date)} | ${permitCell(p.state_code)} | ${permitCell(p.county)} | ${permitCell(operator)} | ${permitCell(well)} | ${permitCell(p.well?.type)} | ${permitCell(permit)} | ${permitCell(p.api_number)} | ${permitCell(p.provenance?.source)} |`,
    );
  }
  return lines;
}

export function formatWellPermitList(
  data: WellPermitListData,
  filters: { states: string[]; start_date?: string; end_date?: string },
): string {
  const permits = Array.isArray(data.well_permits) ? data.well_permits : [];
  const meta = data.meta ?? {};
  const scope = [
    filters.states.length ? `states ${filters.states.join(", ")}` : "every covered state",
    filters.start_date ? `from ${filters.start_date}` : null,
    filters.end_date ? `to ${filters.end_date}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const lines = [
    "# US Drilling Permits — list",
    "",
    `- **Scope**: ${scope}, newest permit date first`,
    `- **Matching permits**: ${reportedValue(meta.total_count)}; page ${reportedValue(meta.page)} of ${reportedValue(meta.total_pages)} (${permits.length} on this page)`,
    "- _Rows come from state regulators; '-' marks a field the regulator did not supply._",
  ];
  if (permits.length === 0) {
    lines.push("", "No permits match these filters on this page.");
  } else {
    lines.push("", ...formatPermitRows(permits));
    if (
      typeof meta.page === "number" &&
      typeof meta.total_pages === "number" &&
      meta.page < meta.total_pages
    ) {
      lines.push(
        "",
        `More permits match: request page ${meta.page + 1}, or narrow states or the date range.`,
      );
    }
  }
  lines.push("", `_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
  return lines.join("\n");
}

export function formatWellPermitPreview(data: WellPermitPreviewData): string {
  const permits = Array.isArray(data.well_permits) ? data.well_permits : [];
  const meta = data.meta ?? {};
  const lines = [
    `# Drilling permit preview — ${reportedValue(meta.state)}, last ${reportedValue(meta.days)} days`,
    "",
    `- **Permits shown**: ${permits.length} (the preview returns at most ${reportedValue(meta.row_cap)}, newest first)`,
    `- **Data as of**: ${reportedValue(meta.as_of)} (${reportedValue(meta.data_age_days)} days old${meta.stale ? "; the API marks it stale" : ""})`,
  ];
  for (const [state, quality] of Object.entries(meta.data_quality ?? {})) {
    lines.push(
      `- **${state} coverage**: ${reportedValue(quality.date_coverage)} date coverage from ${reportedValue(quality.source)}${quality.note ? `. ${quality.note}` : ""}`,
    );
  }
  if (meta.stale) {
    lines.push(
      "- ⚠ The API marks this state's permit data stale, so recent permits may be missing.",
    );
  }
  if (permits.length === 0) {
    lines.push("", "No permits in this state and window.");
  } else {
    lines.push("", ...formatPermitRows(permits));
  }
  lines.push(
    "",
    "_This is a bounded preview. Full history, every covered state and operator or county search need a Well Permits subscription (opa_list_well_permits, opa_search_well_permits)._",
    "",
    `_Data from [OilPriceAPI](https://oilpriceapi.com)_`,
  );
  return lines.join("\n");
}

server.registerTool(
  "opa_list_well_permits",
  {
    title: "List Well Permits",
    description:
      "List US drilling permits from state regulators across one or more states and an optional permit-date range, newest permit date first, paged up to 100 rows per page. Each row has the permit date, state, county, operator, well, permit type and status, API number and source regulator. Use when the user wants raw permit records across several states or a date window; opa_search_well_permits adds a per-state freshness gate and county/operator search, and opa_get_well_activity summarises counts. Requires a Well Permits subscription (an add-on, or included in some plans); the API answers HTTP 403 without it, and opa_preview_well_permits works on any key. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      states: z
        .array(z.string())
        .max(30)
        .optional()
        .describe(
          "Optional US state names or 2-letter codes, e.g. ['TX', 'New Mexico']. Omit for every covered state.",
        ),
      start_date: z
        .string()
        .optional()
        .describe("Earliest permit date to include, YYYY-MM-DD."),
      end_date: z
        .string()
        .optional()
        .describe("Latest permit date to include, YYYY-MM-DD."),
      page: z.number().int().min(1).default(1).describe("Page number, from 1 (default: 1)."),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(25)
        .describe("Rows per page, 1 to 100 (default: 25)."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ states, start_date, end_date, page, per_page }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_list_well_permits");

    const codes: string[] = [];
    for (const state of states ?? []) {
      const code = resolveStateCode(state);
      if (!code) {
        return errorResult(
          `'${state}' is not a recognized US state. Use a full state name (e.g., 'Texas') or 2-letter code (e.g., 'TX').`,
        );
      }
      if (!codes.includes(code)) codes.push(code);
    }
    if (!validIsoDate(start_date) || !validIsoDate(end_date)) {
      return errorResult("start_date and end_date must be valid dates in YYYY-MM-DD form.");
    }
    if (start_date && end_date && start_date > end_date) {
      return errorResult("start_date must be on or before end_date.");
    }

    const query = new URLSearchParams();
    if (codes.length) query.set("states", codes.join(","));
    if (start_date) query.set("start_date", start_date);
    if (end_date) query.set("end_date", end_date);
    query.set("page", String(page ?? 1));
    query.set("per_page", String(per_page ?? 25));

    const outcome = await requestApi<ApiResponse<WellPermitListData>>(
      `/v1/ei/well-permits?${query.toString()}`,
    );
    const response = outcome.data;
    if (!response || response.status !== "success" || !response.data) {
      return errorResult(
        describeUnavailable(
          "The well permit list",
          outcome,
          "The well permit list is not available: the API answered without a permit list.",
        ),
      );
    }
    return textResult(
      formatWellPermitList(response.data, { states: codes, start_date, end_date }),
    );
  },
);

server.registerTool(
  "opa_preview_well_permits",
  {
    title: "Preview Well Permits",
    description:
      "Preview the most recent US drilling permits for one state: at most 25 permits from the last 1 to 90 days, newest first, with the data's as-of date, age and the state's date coverage. Any API key can call it, including the Free plan. Use when the user wants a quick look at recent permits in a state, or when the account has no Well Permits subscription. Full history, multiple states and county or operator search need the subscription (opa_list_well_permits, opa_search_well_permits). Requires an API key.",
    inputSchema: {
      state: z
        .string()
        .default("TX")
        .describe("US state name or 2-letter code (default: TX)."),
      days: z
        .number()
        .int()
        .min(1)
        .max(90)
        .default(90)
        .describe("Trailing window in days, 1 to 90 (default: 90)."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ state, days }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_preview_well_permits");
    const requested = state ?? "TX";
    const code = resolveStateCode(requested);
    if (!code) {
      return errorResult(
        `'${requested}' is not a recognized US state. Use a full state name (e.g., 'Texas') or 2-letter code (e.g., 'TX').`,
      );
    }
    const query = new URLSearchParams({ state: code, days: String(days ?? 90) });
    const outcome = await requestApi<ApiResponse<WellPermitPreviewData>>(
      `/v1/ei/well-permits/preview?${query.toString()}`,
    );
    const response = outcome.data;
    if (!response || response.status !== "success" || !response.data) {
      return errorResult(
        describeUnavailable(
          `The ${code} permit preview`,
          outcome,
          `The ${code} permit preview is not available: the API answered without a permit list.`,
        ),
      );
    }
    return textResult(formatWellPermitPreview(response.data));
  },
);

export function wellLookupEndpoint(
  apiNumber: string,
  state?: string,
): { endpoint: string; normalizedApi: string } | { error: string } {
  const normalizedApi = apiNumber.replace(/\D/g, "");
  if (![10, 12, 14].includes(normalizedApi.length)) {
    return {
      error:
        "api_number must contain a valid 10-, 12-, or 14-digit API well number.",
    };
  }
  const query = new URLSearchParams();
  if (state) {
    const stateCode = resolveStateCode(state);
    if (!stateCode) {
      return { error: "state must be a recognized US state name or code." };
    }
    query.set("state", stateCode);
  }
  const queryString = query.toString();
  const suffix = queryString ? `?${queryString}` : "";
  return {
    endpoint: `/v1/well-lifecycle/wells/${normalizedApi}${suffix}`,
    normalizedApi,
  };
}

server.registerTool(
  "opa_lookup_well",
  {
    title: "Look Up Well by API Number",
    description:
      "Look up a well by 10-, 12-, or 14-digit API number using the core API's promoted lifecycle summaries. Returns operator, county, lifecycle dates, cumulative production and evidence; for a 14-digit API number it also includes exact monthly well-production history when available. Optional state disambiguates API numbers that occur across source contexts. Unpromoted or ambiguous records fail closed.",
    inputSchema: {
      api_number: z
        .string()
        .min(1)
        .describe(
          "10-, 12-, or 14-digit API well number; punctuation is allowed.",
        ),
      state: z
        .string()
        .optional()
        .describe(
          "Optional state name/code used to disambiguate source records.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ api_number, state }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_lookup_well");

    const mapped = wellLookupEndpoint(api_number, state);
    if ("error" in mapped) return errorResult(mapped.error);

    const lifecycle = await makeApiRequest<
      ApiResponse<Record<string, unknown>>
    >(mapped.endpoint);
    if (
      !lifecycle ||
      lifecycle.status !== "success" ||
      !lifecycle.data ||
      typeof lifecycle.data !== "object"
    ) {
      return errorResult(
        `No promoted lifecycle summary is available for API number ${mapped.normalizedApi}. The record may be outside current coverage, unpromoted, or require a state/source disambiguator. Use opa_search_well_permits to discover verified records.`,
      );
    }

    let monthlyProduction: Record<string, unknown> | null = null;
    let productionNote =
      "Exact monthly well production was not requested because this is not a 14-digit API number.";
    if (mapped.normalizedApi.length === 14) {
      try {
        const production = await makeApiRequest<
          ApiResponse<Record<string, unknown>>
        >(`/v1/well-production/wells/${mapped.normalizedApi}`);
        if (
          production?.status === "success" &&
          production.data &&
          typeof production.data === "object"
        ) {
          monthlyProduction = production.data;
          productionNote =
            "Exact monthly well-level production is included below.";
        } else {
          productionNote =
            "No exact monthly well-level production history is currently available; the promoted lifecycle production evidence remains authoritative for this response.";
        }
      } catch (error) {
        if (!(error instanceof ApiGateError)) throw error;
        productionNote = `Monthly well production is separately plan-gated (HTTP ${error.status}); lifecycle evidence is included.`;
      }
    }

    return textResult(
      [
        `# Well Lookup — API ${mapped.normalizedApi}`,
        "",
        productionNote,
        "",
        "```json",
        JSON.stringify(
          {
            lifecycle: lifecycle.data,
            monthly_production: monthlyProduction,
          },
          null,
          2,
        ),
        "```",
        "",
        "_Only promoted lifecycle summaries are returned. Data from [OilPriceAPI](https://oilpriceapi.com)._",
      ].join("\n"),
    );
  },
);

/**
 * How long opa_get_well_activity waits for /v1/ei/well-permits/states before
 * answering with the summary alone (#121). Live on 2026-09-13 the per-state
 * route answered in 2.8-3.4s; the index 500s at the server's 25s timeout. This
 * leaves the summary its full REQUEST_DEADLINE_MS.
 */
export const WELL_ACTIVITY_STATE_HEALTH_BUDGET_MS = 10_000;

server.registerTool(
  "opa_get_well_activity",
  {
    title: "Get Recent Well Activity",
    description:
      "Get recent US well-permit activity including counts by state, top operators and formations, permit types, and weekly trend. The response also includes every non-available state-health record so stale, degraded, unavailable, or attention states are explicit; rankings must not be treated as complete national coverage when warnings exist. If the state-health index cannot be loaded, the activity summary is still returned, headed as partial, with the reason the health gate is missing.",
    inputSchema: {
      days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .default(30)
        .describe("Recent activity window in days (1-365)."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ days }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_well_activity");

    // The state-health index is bounded and not retried on a 5xx (#121): live
    // on 2026-09-13 it answered HTTP 500 only after the server's own 25s
    // timeout, every time, so waiting on it (and retrying it) cost the whole
    // 30s tool deadline and threw away a summary that had loaded in ~3s.
    const startedAt = Date.now();
    const [activityOutcome, healthLeg] = await Promise.all([
      requestApi<ApiResponse<Record<string, unknown>>>(
        `/v1/ei/well-permits/summary?days=${days}`,
      ),
      requestApi<ApiResponse<Record<string, unknown>>>(
        "/v1/ei/well-permits/states",
        undefined,
        {
          budgetMs: WELL_ACTIVITY_STATE_HEALTH_BUDGET_MS,
          retryServerErrors: false,
        },
      ).then(
        (outcome) => ({ outcome, elapsedMs: Date.now() - startedAt }),
        (error: unknown) => {
          // Only OUR bound degrades to a partial answer. A host cancellation
          // wants no answer, and a plan gate is answered where it happens.
          if (error instanceof ApiTimeoutError && error.reason === "timeout") {
            return { outcome: null, elapsedMs: Date.now() - startedAt };
          }
          throw error;
        },
      ),
    ]);

    const activity = activityOutcome.data;
    if (
      !activity ||
      activity.status !== "success" ||
      !activity.data ||
      typeof activity.data !== "object"
    ) {
      return errorResult(
        describeUnavailable(
          "Recent well activity",
          activityOutcome,
          "Recent well activity is unavailable: the API answered but returned no activity summary.",
        ),
      );
    }

    const healthResponse = healthLeg.outcome?.data;
    const healthLoaded =
      !!healthResponse &&
      healthResponse.status === "success" &&
      !!healthResponse.data &&
      typeof healthResponse.data === "object";

    if (!healthLoaded) {
      const leg = healthLeg.outcome;
      const seconds = (healthLeg.elapsedMs / 1000).toFixed(1);
      const why = !leg
        ? `/v1/ei/well-permits/states did not answer within ${Math.round(WELL_ACTIVITY_STATE_HEALTH_BUDGET_MS / 1000)}s`
        : leg.data
          ? "/v1/ei/well-permits/states answered without a state-health record"
          : leg.status === 0
            ? `/v1/ei/well-permits/states could not be reached (${leg.detail || "network or transport error"})`
            : `/v1/ei/well-permits/states returned HTTP ${leg.status} after ${seconds}s`;
      const freshness =
        "by_state_as_of" in activity.data
          ? " The summary's own `by_state_as_of` dates are included below; they are freshness stamps, not the health gate."
          : "";

      // The #113 pattern: say in the heading that this is not the whole
      // answer, and say what is missing and why. No "all gates available" line
      // is printed, because nothing was checked.
      return textResult(
        [
          `# Recent US Well Activity — ${days} days (partial: state-health gate unavailable)`,
          "",
          `_Incomplete answer: the activity summary loaded, but the per-state health gate did not, so stale, degraded, unavailable or attention states are NOT flagged here. Treat the rankings as directional, not as complete national coverage, and do not read the absence of warnings as all states healthy.${freshness}_`,
          "",
          "```json",
          JSON.stringify({ activity: activity.data }, null, 2),
          "```",
          "",
          "## Not included",
          "",
          `- Per-state health: ${why}. For one state, opa_search_well_permits checks that state's health gate before searching.`,
          "",
          "_Data from [OilPriceAPI](https://oilpriceapi.com)._",
        ].join("\n"),
      );
    }

    const states =
      healthResponse.data?.states &&
      typeof healthResponse.data.states === "object"
        ? (healthResponse.data.states as Record<string, WellPermitStateHealth>)
        : {};
    const warnings = Object.values(states).filter(
      (stateHealth) => stateHealth.status !== "available",
    );

    return textResult(
      [
        `# Recent US Well Activity — ${days} days`,
        "",
        warnings.length === 0
          ? "_All reported state-health gates are currently available._"
          : `_Coverage warning: ${warnings.length} state(s) are stale, degraded, unavailable, or need attention. Rankings below are directional, not a complete national league table._`,
        "",
        "```json",
        JSON.stringify(
          {
            activity: activity.data,
            state_health_warnings: warnings,
            state_health_as_of: healthResponse.data.meta,
          },
          null,
          2,
        ),
        "```",
        "",
        "_Data and health gates from [OilPriceAPI](https://oilpriceapi.com)._",
      ].join("\n"),
    );
  },
);

// ---------------------------------------------------------------------------
// Well production (#31) — /v1/well-production*
//
// BETA COVERAGE: monthly state-level production (EIA + selected state
// regulators) plus well-level histories for selected states only. This is
// NOT complete US well-level production — descriptions and output say so.
// ---------------------------------------------------------------------------

export const WELL_PRODUCTION_VIEWS = [
  "summary",
  "states",
  "state",
  "well",
  "top_producers",
  "cycle_time",
  "cohorts",
] as const;

export type WellProductionView = (typeof WELL_PRODUCTION_VIEWS)[number];

export const WELL_PRODUCTION_BETA_NOTE =
  "_Beta coverage: monthly state-level production (EIA + selected state regulators) and well-level histories for selected states only — NOT complete US well-level production. Data from [OilPriceAPI](https://oilpriceapi.com)_";

interface WellProductionMonth {
  period?: string;
  oil_bbl?: number | null;
  oil_bpd?: number | null;
  gas_mcf?: number | null;
  water_bbl?: number | null;
  boe?: number | null;
  days_producing?: number | null;
  source?: string;
  state?: string;
}

interface WellProductionSummaryData {
  national?: WellProductionMonth;
  top_states?: WellProductionMonth[];
}

interface WellProductionStatesData {
  period?: string;
  count?: number;
  states?: WellProductionMonth[];
}

interface WellProductionSeriesData {
  state?: string;
  api_number?: string;
  operator?: string;
  well_name?: string;
  period?: { start?: string; end?: string };
  count?: number;
  data?: WellProductionMonth[];
}

interface WellProductionTopProducersData {
  state?: string;
  period?: { start?: string; end?: string };
  count?: number;
  producers?: Array<{
    api_number?: string;
    operator?: string;
    well_name?: string;
    total_oil_bbl?: number;
    total_gas_mcf?: number;
    months_producing?: number;
  }>;
}

/**
 * Map a well-production view + options to the API endpoint (#31).
 * Returns { endpoint } or { error } with an actionable message.
 * Exported for tests.
 */
export function wellProductionEndpoint(
  view: WellProductionView,
  opts: { state?: string; api_number?: string } = {},
): { endpoint: string } | { error: string } {
  const resolveState = (): { code: string } | { error: string } => {
    const code = resolveStateCode(opts.state!);
    if (!code) {
      return {
        error: `'${opts.state}' is not a recognized US state. Use a full state name (e.g., 'Texas') or 2-letter code (e.g., 'TX').`,
      };
    }
    return { code };
  };

  switch (view) {
    case "summary":
      return { endpoint: "/v1/well-production" };
    case "states":
      return { endpoint: "/v1/well-production/states" };
    case "state": {
      if (!opts.state) {
        return {
          error:
            "The 'state' view requires a state parameter (e.g., state: 'TX').",
        };
      }
      const resolved = resolveState();
      if ("error" in resolved) return resolved;
      return { endpoint: `/v1/well-production/states/${resolved.code}` };
    }
    case "well": {
      const api = (opts.api_number ?? "").replace(/[^0-9]/g, "");
      if (api.length !== 14) {
        return {
          error:
            "The 'well' view requires a 14-digit API well number (api_number), e.g. '42329447130000'. Use the top_producers or cycle_time views to discover API numbers.",
        };
      }
      return { endpoint: `/v1/well-production/wells/${api}` };
    }
    case "top_producers":
    case "cycle_time": {
      const base =
        view === "top_producers"
          ? "/v1/well-production/top-producers"
          : "/v1/well-production/cycle-time";
      if (opts.state) {
        const resolved = resolveState();
        if ("error" in resolved) return resolved;
        return { endpoint: `${base}?state=${resolved.code}` };
      }
      return { endpoint: base };
    }
    case "cohorts":
      return { endpoint: "/v1/well-production/cycle-time/cohorts" };
  }
}

function formatProductionMonthLine(m: WellProductionMonth): string {
  const parts: string[] = [];
  if (typeof m.oil_bbl === "number")
    parts.push(`oil ${m.oil_bbl.toLocaleString()} bbl`);
  if (typeof m.oil_bpd === "number")
    parts.push(`(${m.oil_bpd.toLocaleString()} b/d)`);
  if (typeof m.gas_mcf === "number")
    parts.push(`gas ${m.gas_mcf.toLocaleString()} mcf`);
  if (typeof m.water_bbl === "number")
    parts.push(`water ${m.water_bbl.toLocaleString()} bbl`);
  if (typeof m.boe === "number") parts.push(`${m.boe.toLocaleString()} boe`);
  if (typeof m.days_producing === "number")
    parts.push(`${m.days_producing} days`);
  if (m.source) parts.push(`[${m.source}]`);
  return parts.join(" · ") || "(no data)";
}

/**
 * Format a well-production API payload for the given view (#31).
 * Always ends with the beta coverage note. Exported for tests.
 */
export function formatWellProduction(
  view: WellProductionView,
  data: Record<string, unknown>,
): string {
  let text = `# US Well Production (${view})\n\n`;

  if (view === "summary") {
    const d = data as WellProductionSummaryData;
    if (d.national) {
      const n = d.national;
      const reported =
        (typeof n.oil_bbl === "number" && n.oil_bbl > 0) ||
        (typeof n.gas_mcf === "number" && n.gas_mcf > 0);
      text += `## National (${n.period ?? "latest"})\n`;
      text += reported
        ? `- ${formatProductionMonthLine(n)}\n`
        : `- Not yet reported for ${n.period ?? "the current period"} (national figures lag; see top states below).\n`;
      text += `\n`;
    }
    if (d.top_states?.length) {
      text += `## Top Producing States\n`;
      for (const s of d.top_states) {
        text += `- **${reportedValue(s.state)}** (${reportedValue(s.period)}): ${formatProductionMonthLine(s)}\n`;
      }
    }
  } else if (view === "states") {
    const d = data as WellProductionStatesData;
    const rows = d.states ?? [];
    text += `Period ${d.period ?? "latest"} — ${d.count ?? rows.length} states reporting.\n\n`;
    for (const s of rows) {
      text += `- **${reportedValue(s.state)}**: ${formatProductionMonthLine(s)}\n`;
    }
    if (rows.length === 0) {
      // A count with no rows is a gap, not a listing (#105).
      text += `_The API reported a state count but returned no state rows; the per-state figures are unavailable for this period._\n`;
    }
  } else if (view === "state" || view === "well") {
    const d = data as WellProductionSeriesData;
    if (view === "well") {
      text += `**Well**: ${d.well_name ?? "n/a"} · **Operator**: ${d.operator ?? "n/a"} · **API #**: ${d.api_number ?? "n/a"} · **State**: ${d.state ?? "n/a"}\n\n`;
    } else {
      text += `**State**: ${d.state ?? "n/a"}`;
      if (d.period?.start || d.period?.end) {
        text += ` · **Window**: ${d.period?.start ?? "?"} → ${d.period?.end ?? "?"}`;
      }
      text += `\n\n`;
    }
    text += `## Monthly Production (${d.count ?? d.data?.length ?? 0} months)\n`;
    for (const m of d.data ?? []) {
      text += `- **${reportedValue(m.period)}**: ${formatProductionMonthLine(m)}\n`;
    }
  } else if (view === "top_producers") {
    const d = data as WellProductionTopProducersData;
    if (d.state) text += `**State**: ${d.state}\n`;
    if (d.period?.start || d.period?.end) {
      text += `**Window**: ${d.period?.start ?? "?"} → ${d.period?.end ?? "?"}\n`;
    }
    text += `\n## Top Producers (${d.count ?? d.producers?.length ?? 0})\n`;
    for (const p of d.producers ?? []) {
      const parts: string[] = [];
      if (typeof p.total_oil_bbl === "number")
        parts.push(`oil ${p.total_oil_bbl.toLocaleString()} bbl`);
      if (typeof p.total_gas_mcf === "number")
        parts.push(`gas ${p.total_gas_mcf.toLocaleString()} mcf`);
      if (typeof p.months_producing === "number")
        parts.push(`${p.months_producing} months`);
      text += `- **${p.well_name ?? p.api_number}** — ${p.operator ?? "unknown operator"} (API ${p.api_number}): ${parts.join(" · ")}\n`;
    }
  } else {
    // cycle_time / cohorts — nested stats objects; render as JSON.
    text += "```json\n" + JSON.stringify(data, null, 2) + "\n```\n";
  }

  text += `\n${WELL_PRODUCTION_BETA_NOTE}`;
  return text;
}

server.registerTool(
  "opa_get_well_production",
  {
    title: "Get Well Production",
    description:
      "Get US oil & gas well production data (BETA coverage: monthly state-level production from EIA + selected state regulators, and well-level histories for selected states only — NOT complete US well-level production). Views: summary (national + top states), states (reporting states returned by the API, latest month), state (monthly history for one state), well (monthly history for one well by 14-digit API number), top_producers (highest-output wells, optionally by state), cycle_time (permit-to-production cycle time stats, optionally by state), cohorts (cycle times by spud quarter). Use when the user asks about oil/gas production volumes by state or well, top producing wells, or drill-to-production cycle times. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      view: z
        .enum(WELL_PRODUCTION_VIEWS)
        .default("summary")
        .describe(
          "Which view to return: summary (national + top states), states (all reporting states), state (one state's monthly history — requires 'state'), well (one well's monthly history — requires 'api_number'), top_producers, cycle_time, or cohorts. Default: summary.",
        ),
      state: z
        .string()
        .optional()
        .describe(
          "US state name or 2-letter code (e.g., 'Texas', 'TX'). Required for the state view; optional filter for top_producers and cycle_time.",
        ),
      api_number: z
        .string()
        .optional()
        .describe(
          "14-digit API well number (e.g., '42329447130000'). Required for the well view.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ view, state, api_number }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_well_production");

    const mapped = wellProductionEndpoint(view, { state, api_number });
    if ("error" in mapped) return errorResult(mapped.error);

    const outcome = await requestApi<ApiResponse<Record<string, unknown>>>(
      mapped.endpoint,
    );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      if (view === "state") {
        return errorResult(
          describeUnavailable(
            `Well production data for '${state}'`,
            outcome,
            `No well production data available for '${state}'.`,
            "Beta coverage is limited to states reporting via EIA or selected state regulators — try the states view to see which states currently report.",
          ),
        );
      }
      if (view === "well") {
        return errorResult(
          describeUnavailable(
            `Production history for API number '${api_number}'`,
            outcome,
            `No production history found for API number '${api_number}'.`,
            "Well-level coverage is beta and limited to selected states — the number may be valid but outside current coverage.",
          ),
        );
      }
      return errorResult(
        describeUnavailable(
          "Well production data",
          outcome,
          "Well production data is not available: the API answered but returned no production records for this view.",
        ),
      );
    }

    return textResult(formatWellProduction(view, response.data));
  },
);

// #169 — the backend contract for /v1/spreads/{crack,basis,margin}, read from
// oilpriceapi-api app/controllers/v1/spreads_controller.rb and the
// CrackSpreadCalculator / BasisSpreadCalculator / RefineryMarginCalculator
// constants on origin/main (2026-10-15), and confirmed live the same day.
export const SPREAD_BASIS_PAIRS = [
  "WAHA_HH",
  "BRENT_WTI",
  "BRENT_DUBAI",
  "JKM_HH",
  "TTF_HH",
  "BRENT_OMAN",
] as const;
export const SPREAD_CRACK_TYPES = [
  "3-2-1",
  "jet",
  "diesel",
  "gasoline",
] as const;
export const SPREAD_CRACK_CRUDES = [
  "BRENT_CRUDE_USD",
  "WTI_USD",
  "BRENT_SPOT_USD",
  "WTI_SPOT_USD",
] as const;
export const SPREAD_MARGIN_INDICES = ["usgc", "singapore", "nwe"] as const;
export const SPREAD_SPARK_MARKETS = ["us", "uk", "eu"] as const;
export const SPREAD_SPARK_ZONES = [
  "houston",
  "mid_atlantic",
  "new_england",
  "nyc",
  "midwest",
  "louisiana",
  "southwest",
  "socal",
  "norcal",
  "northwest",
  "gb",
  "de_lu",
  "fr",
  "nl",
  "it_north",
  "es",
  "be",
  "at",
  "pl",
  "dk1",
  "se3",
  "no2",
] as const;

export const SPREAD_BUYER_SEGMENTS = [
  "utility_ccgt",
  "peaker_trading",
  "btm_ai_datacenter",
  "industrial_chp",
] as const;

export interface SpreadRequestOptions {
  type: "crack" | "basis" | "margin" | "spark";
  pair?: string;
  crack_type?: string;
  crude?: string;
  index?: string;
  zone?: string;
  market?: string;
  heat_rate?: number;
  efficiency?: number;
  carbon_price?: number;
  chp_thermal_efficiency?: number;
  capacity_mw?: number;
  include_components?: boolean;
  include_decision?: boolean;
  buyer_segment?: (typeof SPREAD_BUYER_SEGMENTS)[number];
  start_date?: string;
  end_date?: string;
}

/**
 * Build the /v1/spreads request for opa_get_spread. A parameter that does not
 * apply to the chosen type is refused rather than silently dropped, so the
 * model learns the contract instead of getting a default it did not ask for.
 */
export function spreadEndpoint(
  options: SpreadRequestOptions,
): { endpoint: string } | { error: string } {
  const { type } = options;
  const owner: Record<string, SpreadRequestOptions["type"]> = {
    pair: "basis",
    crack_type: "crack",
    crude: "crack",
    index: "margin",
    zone: "spark",
    market: "spark",
    heat_rate: "spark",
    efficiency: "spark",
    carbon_price: "spark",
    chp_thermal_efficiency: "spark",
    capacity_mw: "spark",
    include_components: "spark",
    include_decision: "spark",
    buyer_segment: "spark",
  };
  for (const [param, applies] of Object.entries(owner)) {
    const val = options[param as keyof SpreadRequestOptions];
    if (val !== undefined && val !== "" && applies !== type) {
      return {
        error: `Invalid argument: ${param} only applies to type=${applies}; it was passed with type=${type}.`,
      };
    }
  }
  if (!validIsoDate(options.start_date) || !validIsoDate(options.end_date)) {
    return {
      error:
        "start_date and end_date must be valid dates in YYYY-MM-DD format.",
    };
  }
  if (
    options.start_date &&
    options.end_date &&
    options.start_date > options.end_date
  ) {
    return { error: "start_date must be on or before end_date." };
  }

  const historical = Boolean(options.start_date || options.end_date);
  const query = new URLSearchParams();
  if (type === "basis") {
    if (!options.pair) {
      if (historical) {
        return {
          error: `pair must be set for basis history. Valid pairs: ${SPREAD_BASIS_PAIRS.join(", ")}.`,
        };
      }
      return { endpoint: "/v1/spreads/basis/all" };
    }
    query.set("pair", options.pair);
  } else if (type === "crack") {
    if (options.crack_type) query.set("type", options.crack_type);
    if (options.crude) query.set("crude", options.crude);
  } else if (type === "spark") {
    if (options.heat_rate !== undefined && options.efficiency !== undefined) {
      return {
        error:
          "Invalid argument: specify either heat_rate or efficiency for type=spark, not both.",
      };
    }
    if (!options.zone) {
      if (historical) {
        return {
          error: `zone must be set for spark spread history. Valid zones: ${SPREAD_SPARK_ZONES.join(", ")}.`,
        };
      }
      if (options.carbon_price !== undefined) {
        return {
          error:
            "Invalid argument: carbon_price requires zone for type=spark (not supported on /spark/all).",
        };
      }
      if (
        options.include_decision !== undefined ||
        options.buyer_segment !== undefined
      ) {
        return {
          error:
            "Invalid argument: include_decision and buyer_segment require zone for type=spark (not supported on /spark/all).",
        };
      }
      if (options.market) query.set("market", options.market);
      if (options.heat_rate !== undefined)
        query.set("heat_rate", String(options.heat_rate));
      if (options.efficiency !== undefined)
        query.set("efficiency", String(options.efficiency));
      if (options.chp_thermal_efficiency !== undefined)
        query.set(
          "chp_thermal_efficiency",
          String(options.chp_thermal_efficiency),
        );
      if (options.capacity_mw !== undefined)
        query.set("capacity_mw", String(options.capacity_mw));
      if (options.include_components !== undefined)
        query.set("include_components", String(options.include_components));
      const allQs = query.toString();
      return {
        endpoint: allQs ? `/v1/spreads/spark/all?${allQs}` : "/v1/spreads/spark/all",
      };
    }
    if (options.market) {
      return {
        error:
          "Invalid argument: market only applies when zone is omitted (/spark/all).",
      };
    }
    if (
      historical &&
      (options.chp_thermal_efficiency !== undefined ||
        options.capacity_mw !== undefined ||
        options.include_components !== undefined ||
        options.include_decision !== undefined ||
        options.buyer_segment !== undefined)
    ) {
      return {
        error:
          "Invalid argument: chp_thermal_efficiency, capacity_mw, include_components, include_decision, and buyer_segment apply to latest type=spark only, not historical series.",
      };
    }
    query.set("zone", options.zone);
    if (options.heat_rate !== undefined)
      query.set("heat_rate", String(options.heat_rate));
    if (options.efficiency !== undefined)
      query.set("efficiency", String(options.efficiency));
    if (options.carbon_price !== undefined)
      query.set("carbon_price", String(options.carbon_price));
    if (options.chp_thermal_efficiency !== undefined)
      query.set(
        "chp_thermal_efficiency",
        String(options.chp_thermal_efficiency),
      );
    if (options.capacity_mw !== undefined)
      query.set("capacity_mw", String(options.capacity_mw));
    if (options.include_components !== undefined)
      query.set("include_components", String(options.include_components));
    if (options.include_decision !== undefined)
      query.set("include_decision", String(options.include_decision));
    if (options.buyer_segment !== undefined)
      query.set("buyer_segment", options.buyer_segment);
  } else if (options.index) {
    query.set("index", options.index);
  }
  if (options.start_date) query.set("start_date", options.start_date);
  if (options.end_date) query.set("end_date", options.end_date);

  const path = historical
    ? `/v1/spreads/${type}/historical`
    : `/v1/spreads/${type}`;
  const qs = query.toString();
  return { endpoint: qs ? `${path}?${qs}` : path };
}

server.registerTool(
  "opa_get_spread",
  {
    title: "Get Refining, Trading & Power Spark Spreads",
    description:
      "Get refining, trading, and power generation spreads: crack spreads (refining margin proxy), basis spreads (regional price differentials), refinery margins, and programmable US/UK/EU spark & clean spark spreads, latest or as a daily history. Use when the user asks about crack spreads, 3-2-1 crack, refining margins, Brent-WTI, Waha or JKM/TTF vs Henry Hub basis, or US/UK/EU spark spreads, clean spark spreads, CHP cogeneration margins, or behind-the-meter gas power dispatch. " +
      `crack: crack_type ${SPREAD_CRACK_TYPES.join("|")} (default 3-2-1) against crude ${SPREAD_CRACK_CRUDES.join("|")} (default BRENT_CRUDE_USD). ` +
      `basis: pair ${SPREAD_BASIS_PAIRS.join("|")}; omit pair to list every pair (/basis/all). ` +
      `margin: index ${SPREAD_MARGIN_INDICES.join("|")} (default usgc). ` +
      `spark: zone ${SPREAD_SPARK_ZONES.join("|")} (omit zone to list every available zone via /spark/all, optionally filtered by market ${SPREAD_SPARK_MARKETS.join("|")}); optional heat_rate (4..15 MMBtu/MWh) OR efficiency (0.22..0.85 or 22..85%), carbon_price, chp_thermal_efficiency, and capacity_mw. ` +
      "Pass start_date and/or end_date (YYYY-MM-DD) for daily history (backend default: last 30 days, capped at 2 years); basis history needs a pair and spark history needs a zone. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      type: z
        .enum(["crack", "basis", "margin", "spark"])
        .describe(
          "Spread type: crack (refining crack spread, e.g. 3-2-1), basis (regional/grade price differential), margin (composite refinery margin), or spark (US/UK/EU spark & clean spark spread).",
        ),
      pair: z
        .enum(SPREAD_BASIS_PAIRS)
        .optional()
        .describe(
          "type=basis only. Hub/grade pair, e.g. BRENT_WTI, WAHA_HH, JKM_HH. Omit to list all pairs.",
        ),
      crack_type: z
        .enum(SPREAD_CRACK_TYPES)
        .optional()
        .describe(
          "type=crack only. 3-2-1 composite (default), or single-product jet, diesel (heating oil), gasoline (RBOB).",
        ),
      crude: z
        .enum(SPREAD_CRACK_CRUDES)
        .optional()
        .describe(
          "type=crack only. Crude leg; default BRENT_CRUDE_USD (futures). *_SPOT_USD are spot.",
        ),
      index: z
        .enum(SPREAD_MARGIN_INDICES)
        .optional()
        .describe(
          "type=margin only. usgc (US Gulf Coast, default), singapore, or nwe (NW Europe).",
        ),
      zone: z
        .enum(SPREAD_SPARK_ZONES)
        .optional()
        .describe(
          "type=spark only. Power hub or bidding zone (e.g. houston, mid_atlantic, socal, gb, de_lu, fr, nl, it_north). Omit to list all zones (/spark/all).",
        ),
      market: z
        .enum(SPREAD_SPARK_MARKETS)
        .optional()
        .describe(
          "type=spark only (when zone is omitted). Filter /spark/all by market: us, uk, or eu.",
        ),
      heat_rate: z
        .number()
        .min(4)
        .max(15)
        .optional()
        .describe(
          "type=spark only. Plant heat rate in MMBtu/MWh (4.0 to 15.0; US benchmark default 7.0). Mutually exclusive with efficiency.",
        ),
      efficiency: z
        .number()
        .min(0.22)
        .max(85)
        .optional()
        .describe(
          "type=spark only. Plant thermal efficiency as decimal (0.22..0.85) or percent (22..85; UK/EU benchmark default 52%). Mutually exclusive with heat_rate.",
        ),
      carbon_price: z
        .number()
        .min(0)
        .max(1000)
        .optional()
        .describe(
          "type=spark only (requires zone). Optional carbon allowance override in zone currency per tCO2.",
        ),
      chp_thermal_efficiency: z
        .number()
        .min(0.05)
        .max(60)
        .optional()
        .describe(
          "type=spark latest only. Optional CHP waste-heat recovery efficiency (0.05..0.60 or 5..60%) for boiler-displaced CHP effective spread.",
        ),
      capacity_mw: z
        .number()
        .min(0.1)
        .max(10000)
        .optional()
        .describe(
          "type=spark latest only. Optional plant or behind-the-meter campus capacity in MW for hourly, daily, and annualized fleet economics.",
        ),
      include_components: z
        .boolean()
        .optional()
        .describe(
          "type=spark latest only. Set false to omit underlying leg prices and cost breakdowns, returning strictly derived spread, dispatch regime, and 90-day z-score/percentile outputs (default true).",
        ),
      include_decision: z
        .boolean()
        .optional()
        .describe(
          "type=spark latest with zone only. Set true to include deterministic dispatch verdict plus calibrated Grid & Regime Intelligence (margin_driver, compression_risk_72h, hedge_attractiveness) scored from 90-day z-score and live physical grid telemetry.",
        ),
      buyer_segment: z
        .enum(SPREAD_BUYER_SEGMENTS)
        .optional()
        .describe(
          "type=spark latest with zone only. Operating profile when include_decision=true: utility_ccgt, peaker_trading, btm_ai_datacenter, or industrial_chp.",
        ),
      start_date: z
        .string()
        .optional()
        .describe(
          "Optional history start (YYYY-MM-DD). Switches to the daily historical series.",
        ),
      end_date: z
        .string()
        .optional()
        .describe(
          "Optional history end (YYYY-MM-DD). Switches to the daily historical series.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async (args) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_spread");

    const { type } = args;
    const built = spreadEndpoint(args);
    if ("error" in built) return errorResult(built.error);

    const outcome = await requestApi<ApiResponse<Record<string, unknown>>>(
      built.endpoint,
    );
    const response = outcome.data;

    if (!response || response.status !== "success") {
      const label = `${type.charAt(0).toUpperCase() + type.slice(1)} spread data`;
      return errorResult(
        describeUnavailable(
          label,
          outcome,
          `${label} is not available: the API answered but returned no spread records.`,
        ),
      );
    }

    let text = `# ${type.charAt(0).toUpperCase() + type.slice(1)} Spread\n\n`;
    text += "```json\n" + JSON.stringify(response.data, null, 2) + "\n```\n";
    text += "\n_Data from [OilPriceAPI](https://oilpriceapi.com)_";

    return textResult(text);
  },
);

// ---------------------------------------------------------------------------
// Computed price analytics (ledger v9) — wraps the four /v1/analytics
// operations:
//   GET /v1/analytics/statistics   opa_get_price_statistics
//   GET /v1/analytics/trend        opa_get_price_trend
//   GET /v1/analytics/correlation  opa_get_price_correlation
//   GET /v1/analytics/spread       opa_get_spread_statistics
//
// Verified live 2026-11-10 with the Scale smoke key. Bodies are bare objects
// (no {status, data} envelope). Every operation is plan-gated: other plans
// get HTTP 403 with upgrade_url (statistics also carries a labelled
// `sample_data` object, which this server never renders as data). An unknown
// code or spread is 404 {error, ...}; a missing code is 400.
//
// The bodies also carry a `tier` field. On 2026-11-10 it read "free" for a
// Scale account (oilpriceapi-api analytics_controller#current_user_tier does
// not map Gen-2 plans), so it is not rendered.
// ---------------------------------------------------------------------------

const ANALYTICS_GATE =
  "Analytics are plan-gated: the API answers HTTP 403 when the account's plan does not include them.";
export const ANALYTICS_MAX_ROWS = 400;

function analyticsNumber(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : NOT_REPORTED;
}

function analyticsList(values: unknown): string {
  return Array.isArray(values) && values.length
    ? values.map(analyticsNumber).join(", ")
    : "none reported";
}

/** Render a dated series of {date, <valueKey>, price?} rows, capped. */
function analyticsSeries(
  rows: unknown,
  columns: Array<{ key: string; label: string }>,
): string[] {
  const list = Array.isArray(rows)
    ? (rows as Array<Record<string, unknown>>)
    : [];
  if (list.length === 0) return ["", "The API returned no series rows."];
  const shown = list.slice(-ANALYTICS_MAX_ROWS);
  const lines = [
    "",
    `| Date | ${columns.map((c) => c.label).join(" | ")} |`,
    `| --- | ${columns.map(() => "---").join(" | ")} |`,
  ];
  for (const row of shown) {
    lines.push(
      `| ${reportedValue(row.date as string | undefined)} | ${columns.map((c) => analyticsNumber(row[c.key])).join(" | ")} |`,
    );
  }
  if (shown.length < list.length) {
    lines.push(
      "",
      `⚠ Partial answer: the API returned ${list.length} rows and this answer shows the latest ${shown.length}. Shorten period to see fewer.`,
    );
  }
  return lines;
}

const ANALYTICS_FOOTER = [
  "",
  "_Computed by the API from OilPriceAPI's stored daily prices; an analytic, not a forecast._",
  "",
  `_Data from [OilPriceAPI](https://oilpriceapi.com)_`,
];

/**
 * Shared request path: resolve nothing, call, and turn a non-2xx into the
 * right sentence. 403 never reaches here (requestApi throws the gate error).
 */
async function analyticsRequest<T>(
  path: string,
  label: string,
): Promise<{ data: T } | { error: ReturnType<typeof errorResult> }> {
  const outcome = await requestApi<T>(path);
  if (!outcome.data) {
    return {
      error: errorResult(
        describeUnavailable(label, outcome, `${label}: the API returned no body.`),
      ),
    };
  }
  return { data: outcome.data };
}

interface StatisticsData {
  code?: string;
  period?: number;
  statistics?: {
    z_score?: number;
    z_score_interpretation?: string;
    percentile?: number;
    percentile_interpretation?: string;
    volatility?: number;
    volatility_interpretation?: string;
    calculated_at?: string;
  };
}

export function formatPriceStatistics(data: StatisticsData): string {
  const s = data.statistics ?? {};
  return [
    `# Price statistics — ${reportedValue(data.code)}, trailing ${reportedValue(data.period)} days`,
    "",
    `- **Z-score of the latest price**: ${analyticsNumber(s.z_score)} — ${reportedValue(s.z_score_interpretation)}`,
    `- **Percentile within the window**: ${analyticsNumber(s.percentile)} — ${reportedValue(s.percentile_interpretation)}`,
    `- **Annualized volatility**: ${analyticsNumber(s.volatility)}% — ${reportedValue(s.volatility_interpretation)}`,
    `- **Calculated**: ${formatUtcTimestamp(s.calculated_at)}`,
    ...ANALYTICS_FOOTER,
  ].join("\n");
}

interface TrendData {
  type?: string;
  code?: string;
  period?: number;
  window?: number;
  values?: Array<Record<string, unknown>>;
  trend?: {
    direction?: string;
    strength?: number;
    strength_interpretation?: string;
    slope_per_day?: number;
    price_change_pct?: number;
    short_term_change_pct?: number;
    momentum?: string;
    period_days?: number;
  };
  momentum?: { rsi?: number; rsi_interpretation?: string };
  moving_averages?: { sma_20?: number; price_vs_sma?: string };
  levels?: { support?: number[]; resistance?: number[]; pivot_point?: number };
  signal?: { value?: number; interpretation?: string; confidence?: string };
  current_price?: number;
  support?: number[];
  resistance?: number[];
  pivot_point?: number;
  range?: { high?: number; low?: number; spread?: number; spread_pct?: number };
  quartiles?: { q1?: number; median?: number; q3?: number };
  price_position?: string;
  calculated_at?: string;
}

export function formatPriceTrend(data: TrendData): string {
  const type = data.type ?? "analysis";
  const code = reportedValue(data.code);
  if (type === "sma" || type === "ema" || type === "rsi") {
    return [
      `# ${type.toUpperCase()} — ${code}, ${reportedValue(data.window)}-day window`,
      ...analyticsSeries(data.values, [
        { key: type, label: type.toUpperCase() },
        { key: "price", label: "Price" },
      ]),
      ...ANALYTICS_FOOTER,
    ].join("\n");
  }
  if (type === "levels") {
    return [
      `# Support and resistance — ${code}, trailing ${reportedValue(data.period)} days`,
      "",
      `- **Current price**: ${analyticsNumber(data.current_price)} (${reportedValue(data.price_position)} of the range)`,
      `- **Support**: ${analyticsList(data.support)}`,
      `- **Resistance**: ${analyticsList(data.resistance)}`,
      `- **Pivot point**: ${analyticsNumber(data.pivot_point)}`,
      `- **Range**: low ${analyticsNumber(data.range?.low)}, high ${analyticsNumber(data.range?.high)} (${analyticsNumber(data.range?.spread_pct)}%)`,
      `- **Quartiles**: Q1 ${analyticsNumber(data.quartiles?.q1)}, median ${analyticsNumber(data.quartiles?.median)}, Q3 ${analyticsNumber(data.quartiles?.q3)}`,
      ...ANALYTICS_FOOTER,
    ].join("\n");
  }
  const t = data.trend ?? {};
  return [
    `# Trend and momentum — ${code}, trailing ${reportedValue(t.period_days ?? data.period)} days`,
    "",
    `- **Trend**: ${reportedValue(t.direction)}, strength ${analyticsNumber(t.strength)} (${reportedValue(t.strength_interpretation)}), slope ${analyticsNumber(t.slope_per_day)} per day`,
    `- **Price change over the window**: ${analyticsNumber(t.price_change_pct)}%; short term ${analyticsNumber(t.short_term_change_pct)}%; momentum ${reportedValue(t.momentum)}`,
    `- **RSI**: ${analyticsNumber(data.momentum?.rsi)} (${reportedValue(data.momentum?.rsi_interpretation)})`,
    `- **20-day SMA**: ${analyticsNumber(data.moving_averages?.sma_20)} (price ${reportedValue(data.moving_averages?.price_vs_sma)})`,
    `- **Support**: ${analyticsList(data.levels?.support)}; **resistance**: ${analyticsList(data.levels?.resistance)}; **pivot**: ${analyticsNumber(data.levels?.pivot_point)}`,
    `- **Combined signal**: ${analyticsNumber(data.signal?.value)} (${reportedValue(data.signal?.interpretation)}, ${reportedValue(data.signal?.confidence)} confidence)`,
    `- **Calculated**: ${formatUtcTimestamp(data.calculated_at)}`,
    ...ANALYTICS_FOOTER,
  ].join("\n");
}

interface CorrelationData {
  type?: string;
  code1?: string;
  code2?: string;
  codes?: string[];
  period?: number;
  period_days?: number;
  window?: number;
  correlation?: number;
  correlation_interpretation?: string;
  strength?: string;
  direction?: string;
  stability?: number;
  stability_interpretation?: string;
  data_points?: number;
  rolling_correlation?: Array<Record<string, unknown>>;
  matrix?: Record<string, Record<string, number>>;
  calculated_at?: string;
}

export function formatPriceCorrelation(data: CorrelationData): string {
  const type = data.type ?? "analysis";
  const pair = `${reportedValue(data.code1)} vs ${reportedValue(data.code2)}`;
  if (type === "matrix") {
    const codes = Array.isArray(data.codes)
      ? data.codes
      : Object.keys(data.matrix ?? {});
    const lines = [
      `# Correlation matrix — trailing ${reportedValue(data.period)} days`,
      "",
      `| | ${codes.join(" | ")} |`,
      `| --- | ${codes.map(() => "---").join(" | ")} |`,
    ];
    for (const row of codes) {
      lines.push(
        `| ${row} | ${codes.map((col) => analyticsNumber(data.matrix?.[row]?.[col])).join(" | ")} |`,
      );
    }
    return [...lines, ...ANALYTICS_FOOTER].join("\n");
  }
  if (type === "rolling") {
    return [
      `# Rolling correlation — ${pair}, ${reportedValue(data.window)}-day window over ${reportedValue(data.period)} days`,
      ...analyticsSeries(data.rolling_correlation, [
        { key: "correlation", label: "Correlation" },
      ]),
      ...ANALYTICS_FOOTER,
    ].join("\n");
  }
  return [
    `# Price correlation — ${pair}, trailing ${reportedValue(data.period_days ?? data.period)} days`,
    "",
    `- **Pearson correlation of daily prices**: ${analyticsNumber(data.correlation)} — ${reportedValue(data.correlation_interpretation)}`,
    `- **Strength / direction**: ${reportedValue(data.strength)}, ${reportedValue(data.direction)}`,
    `- **Stability**: ${analyticsNumber(data.stability)} — ${reportedValue(data.stability_interpretation)}`,
    `- **Data points**: ${analyticsNumber(data.data_points)}`,
    `- **Calculated**: ${formatUtcTimestamp(data.calculated_at)}`,
    "",
    "## Rolling correlation",
    ...analyticsSeries(data.rolling_correlation, [
      { key: "correlation", label: "Correlation" },
    ]),
    ...ANALYTICS_FOOTER,
  ].join("\n");
}

interface SpreadAnalyticsData {
  type?: string;
  available_spreads?: Array<{
    name?: string;
    type?: string;
    description?: string;
    unit?: string;
  }>;
  spread?: string;
  spread_name?: string;
  code1?: string;
  code2?: string;
  price1?: number;
  price2?: number;
  current_spread?: number;
  unit?: string;
  period?: number;
  historical?: {
    mean?: number;
    std_dev?: number;
    min?: number;
    max?: number;
    percentile?: number;
    z_score?: number;
    data_points?: number;
  };
  interpretation?: string;
  data?: Array<Record<string, unknown>>;
  calculated_at?: string;
}

export function formatSpreadStatistics(
  data: SpreadAnalyticsData,
  period: number,
): string {
  if (Array.isArray(data.available_spreads) && !data.type) {
    const lines = [
      "# Spreads available for distribution analysis",
      "",
      "| Spread | Type | Description | Unit |",
      "| --- | --- | --- | --- |",
    ];
    for (const s of data.available_spreads) {
      lines.push(
        `| \`${reportedValue(s.name)}\` | ${reportedValue(s.type)} | ${reportedValue(s.description)} | ${reportedValue(s.unit)} |`,
      );
    }
    lines.push(
      "",
      "Pass one of these names as `spread` to get its current value against its trailing distribution.",
      "",
      `_Data from [OilPriceAPI](https://oilpriceapi.com)_`,
    );
    return lines.join("\n");
  }
  if (data.type === "historical") {
    return [
      `# Daily spread series — \`${reportedValue(data.spread)}\`, trailing ${reportedValue(data.period ?? period)} days`,
      ...analyticsSeries(data.data, [
        { key: "spread", label: "Spread" },
        { key: "price1", label: "Leg 1" },
        { key: "price2", label: "Leg 2" },
      ]),
      ...ANALYTICS_FOOTER,
    ].join("\n");
  }
  const h = data.historical ?? {};
  return [
    `# Spread distribution — ${reportedValue(data.spread_name)}, trailing ${period} days`,
    "",
    `- **Current spread**: ${analyticsNumber(data.current_spread)} ${reportedValue(data.unit)} (${reportedValue(data.code1)} ${analyticsNumber(data.price1)} vs ${reportedValue(data.code2)} ${analyticsNumber(data.price2)})`,
    `- **Window**: mean ${analyticsNumber(h.mean)}, std dev ${analyticsNumber(h.std_dev)}, min ${analyticsNumber(h.min)}, max ${analyticsNumber(h.max)} (${analyticsNumber(h.data_points)} data points)`,
    `- **Position**: z-score ${analyticsNumber(h.z_score)}, percentile ${analyticsNumber(h.percentile)}`,
    `- **Interpretation**: ${reportedValue(data.interpretation)}`,
    `- **Calculated**: ${formatUtcTimestamp(data.calculated_at)}`,
    ...ANALYTICS_FOOTER,
  ].join("\n");
}

const ANALYTICS_PERIOD = z
  .number()
  .int()
  .min(1)
  .max(365)
  .default(30)
  .describe("Trailing window in days, 1 to 365 (default: 30).");

server.registerTool(
  "opa_get_price_statistics",
  {
    title: "Get Price Statistics",
    description:
      "Get the z-score, percentile and annualized volatility of a commodity's latest price against its trailing window of daily prices, each with a plain-language interpretation. Use when the user asks whether a price is unusually high or low, or how volatile it has been. opa_get_history returns the underlying series. " +
      ANALYTICS_GATE +
      " " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      commodity: z
        .string()
        .describe("Commodity name or code (e.g. 'brent', 'WTI_USD')."),
      period: ANALYTICS_PERIOD,
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ commodity, period }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_price_statistics");
    const resolved = resolveOrError(commodity);
    if ("error" in resolved) return resolved.error;
    const query = new URLSearchParams({
      code: resolved.code,
      period: String(period ?? 30),
    });
    const result = await analyticsRequest<StatisticsData>(
      `/v1/analytics/statistics?${query.toString()}`,
      `Price statistics for ${resolved.code}`,
    );
    if ("error" in result) return result.error;
    return textResult(formatPriceStatistics(result.data));
  },
);

export const TREND_TYPES = ["analysis", "sma", "ema", "rsi", "levels"] as const;

server.registerTool(
  "opa_get_price_trend",
  {
    title: "Get Price Trend",
    description:
      "Get trend and momentum for a commodity from its daily prices: trend direction and strength, RSI, 20-day SMA, support and resistance levels and a combined signal (type=analysis, the default), or one indicator series: sma, ema or rsi (dated values with the price), or levels (support, resistance, pivot, range and quartiles). Indicator types use at least 90 days of history. Use when the user asks about technical trend, momentum or support and resistance. These are computed indicators, not forecasts. " +
      ANALYTICS_GATE +
      " " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      commodity: z
        .string()
        .describe("Commodity name or code (e.g. 'brent', 'WTI_USD')."),
      period: ANALYTICS_PERIOD,
      type: z
        .enum(TREND_TYPES)
        .default("analysis")
        .describe("analysis (default), sma, ema, rsi or levels."),
      window: z
        .number()
        .int()
        .min(2)
        .max(200)
        .optional()
        .describe("Indicator window in days for sma/ema (API default 20) or rsi (API default 14)."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ commodity, period, type, window }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_price_trend");
    const resolved = resolveOrError(commodity);
    if ("error" in resolved) return resolved.error;
    const kind = type ?? "analysis";
    const query = new URLSearchParams({
      code: resolved.code,
      period: String(period ?? 30),
      type: kind,
    });
    if (window !== undefined && ["sma", "ema", "rsi"].includes(kind)) {
      query.set("window", String(window));
    }
    const result = await analyticsRequest<TrendData>(
      `/v1/analytics/trend?${query.toString()}`,
      `Price trend for ${resolved.code}`,
    );
    if ("error" in result) return result.error;
    return textResult(formatPriceTrend(result.data));
  },
);

export const CORRELATION_TYPES = ["analysis", "rolling", "matrix"] as const;

server.registerTool(
  "opa_get_price_correlation",
  {
    title: "Get Price Correlation",
    description:
      "Get the Pearson correlation of daily prices between two commodities over a trailing window, with strength, direction, stability and a rolling series (type=analysis, the default); only the rolling series for a chosen window (type=rolling); or a correlation matrix for 2 to 10 commodities (type=matrix with commodities). Use when the user asks how closely two prices move together. " +
      ANALYTICS_GATE +
      " " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      commodity1: z.string().describe("First commodity name or code (e.g. 'wti')."),
      commodity2: z.string().describe("Second commodity name or code (e.g. 'brent')."),
      period: ANALYTICS_PERIOD,
      type: z
        .enum(CORRELATION_TYPES)
        .default("analysis")
        .describe("analysis (default), rolling or matrix."),
      window: z
        .number()
        .int()
        .min(2)
        .max(90)
        .optional()
        .describe("Rolling window in days for type=rolling (API default 7)."),
      commodities: z
        .array(z.string())
        .min(2)
        .max(10)
        .optional()
        .describe("For type=matrix: 2 to 10 commodity names or codes."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ commodity1, commodity2, period, type, window, commodities }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_price_correlation");
    const kind = type ?? "analysis";
    const first = resolveOrError(commodity1);
    if ("error" in first) return first.error;
    const second = resolveOrError(commodity2);
    if ("error" in second) return second.error;
    const query = new URLSearchParams({
      code1: first.code,
      code2: second.code,
      period: String(period ?? 30),
      type: kind,
    });
    if (kind === "rolling" && window !== undefined) {
      query.set("window", String(window));
    }
    if (kind === "matrix") {
      if (!commodities || commodities.length < 2) {
        return errorResult(
          "type=matrix needs commodities: a list of 2 to 10 commodity names or codes.",
        );
      }
      const codes: string[] = [];
      for (const name of commodities) {
        const resolved = resolveOrError(name);
        if ("error" in resolved) return resolved.error;
        if (!codes.includes(resolved.code)) codes.push(resolved.code);
      }
      query.set("codes", codes.join(","));
    }
    const result = await analyticsRequest<CorrelationData>(
      `/v1/analytics/correlation?${query.toString()}`,
      `Price correlation for ${first.code} and ${second.code}`,
    );
    if ("error" in result) return result.error;
    return textResult(formatPriceCorrelation(result.data));
  },
);

export const SPREAD_ANALYTICS_TYPES = ["current", "historical"] as const;

server.registerTool(
  "opa_get_spread_statistics",
  {
    title: "Get Spread Statistics",
    description:
      "Get a named basis, crack or ratio spread (for example wti_brent, 321, diesel_crack, lng_us_europe) against its trailing distribution: current value and legs, mean, standard deviation, min, max, z-score and percentile (type=current, the default), or its daily series (type=historical). Omit spread to list the available spread names. Use when the user asks whether a spread is wide or narrow relative to recent history; opa_get_spread returns current crack, basis and margin values without the distribution. " +
      ANALYTICS_GATE +
      " " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      spread: z
        .string()
        .regex(/^[a-z0-9_]{1,40}$/)
        .optional()
        .describe("Spread name, e.g. 'wti_brent'. Omit to list available spreads."),
      period: ANALYTICS_PERIOD,
      type: z
        .enum(SPREAD_ANALYTICS_TYPES)
        .default("current")
        .describe("current (default) or historical."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ spread, period, type }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_spread_statistics");
    const days = period ?? 30;
    const query = new URLSearchParams();
    if (spread) {
      query.set("spread", spread);
      query.set("period", String(days));
      query.set("type", type ?? "current");
    }
    const qs = query.toString();
    const outcome = await requestApi<SpreadAnalyticsData>(
      `/v1/analytics/spread${qs ? `?${qs}` : ""}`,
    );
    const label = spread ? `Spread statistics for ${spread}` : "The spread list";
    if (!outcome.data) {
      return errorResult(
        describeUnavailable(
          label,
          outcome,
          `${label}: the API returned no body.`,
          spread
            ? "Call opa_get_spread_statistics without spread to list valid names."
            : undefined,
        ),
      );
    }
    return textResult(formatSpreadStatistics(outcome.data, days));
  },
);

// =========================================================================
// PRICE ALERT TOOLS (authenticated, stateful — require OILPRICEAPI_KEY)
//
// These wrap the existing /v1/alerts engine. They create and manage
// PERSISTENT alerts tied to the user's OilPriceAPI account, and require an
// API key. The alert engine evaluates eligible source updates against the
// user's conditions and notifies them when conditions are met.
// =========================================================================

interface AlertRecord {
  id?: string;
  name?: string;
  commodity_code?: string;
  condition_operator?: string;
  condition_value?: number | string;
  condition?: string;
  summary?: string;
  enabled?: boolean;
  webhook_url?: string | null;
  has_webhook?: boolean;
  cooldown_minutes?: number;
  trigger_count?: number;
  last_triggered_at?: string | null;
  created_at?: string;
  [key: string]: unknown;
}

function formatAlertLine(a: AlertRecord): string {
  const label =
    a.summary ||
    a.condition ||
    `${a.commodity_code} ${a.condition_operator} ${a.condition_value}`;
  const status = a.enabled === false ? "disabled" : "enabled";
  const triggers =
    typeof a.trigger_count === "number" ? `, ${a.trigger_count} triggers` : "";
  const last = a.last_triggered_at
    ? `, last triggered ${a.last_triggered_at}`
    : "";
  return `- **${a.name || label}** (id: \`${a.id}\`) — ${label} [${status}${triggers}${last}]`;
}

// ---------------------------------------------------------------------------
// Agent self-service (#63 follow-through): let an agent answer "what plan am I
// on, what is left, and what would an upgrade cost" WITHOUT probing gated
// tools. Status reads the authenticated /v1/dashboard; plans reads the public
// /v1/pricing (live source of truth — prices are never hardcoded here).
// ---------------------------------------------------------------------------

interface DashboardUsage {
  current_month?: {
    used?: number;
    limit?: number;
    effective_limit?: number;
    remaining?: number;
    percentage_used?: number;
    reset_at?: string;
    usage_window?: string;
  };
  subscription_tier?: string;
}

interface DashboardData {
  usage?: DashboardUsage;
  user?: { email?: string; created_at?: string };
  feature_access?: Record<string, unknown> | null;
}

server.registerTool(
  "opa_get_account_status",
  {
    title: "Get Account Status",
    description:
      "Get the current API account's plan tier, request usage, remaining quota, and reset date. Use before calling gated tools, when the user asks about their plan/limits/usage, or after any 402/403/429 to explain what the current plan covers. Works on every plan including free.",
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_account_status");

    const outcome =
      await requestApi<ApiResponse<DashboardData>>("/v1/dashboard");
    const response = outcome.data;
    if (!response || response.status !== "success") {
      return errorResult(
        describeRequestFailure("Account status", outcome),
      );
    }
    const usage = response.data.usage ?? {};
    const month = usage.current_month ?? {};
    const tier = usage.subscription_tier ?? "free";
    let text = "# OilPriceAPI Account Status\n\n";
    text += `- **Plan tier:** ${tier}\n`;
    if (month.limit != null) {
      text += `- **Requests this period:** ${month.used ?? 0} of ${month.effective_limit ?? month.limit} (${month.percentage_used ?? 0}% used, ${month.remaining ?? "?"} remaining)\n`;
    }
    if (month.reset_at) text += `- **Quota resets:** ${month.reset_at}\n`;
    text +=
      "\nTo see what higher plans include, call opa_get_plans. Gated tools state their required plan in their descriptions.";
    return textResult(await appendResponseProvenance(text, outcome));
  },
);

interface PricingPlan {
  id?: string;
  name?: string;
  monthlyPrice?: number;
  yearlyPrice?: number;
  requestLimit?: number;
  features?: string[];
  popular?: boolean;
}

server.registerTool(
  "opa_get_plans",
  {
    title: "Get Plans & Pricing",
    description:
      "Get OilPriceAPI's current subscription plans: monthly/yearly price, request limits, and included features for each tier. Use when the user asks what an upgrade costs, which plan unlocks a gated tool (history, futures, natural gas hubs...), or how the tiers compare. Live pricing from the API — no key required.",
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    const response =
      await makeApiRequest<ApiResponse<{ plans?: PricingPlan[] }>>(
        "/v1/pricing",
      );
    const plans = response?.data?.plans;
    if (!response || response.status !== "success" || !plans?.length) {
      return errorResult(
        `Could not load live plan data. Current plans are listed at ${UPGRADE_URL}`,
      );
    }
    let text = "# OilPriceAPI Plans\n\n";
    text += "| Plan | Monthly | Yearly | Requests/mo | Key features |\n";
    text += "|---|---|---|---|---|\n";
    for (const p of plans) {
      // #104: this was .slice(0, 4). It dropped "Well permits (all US
      // states)" from Scale and "WebSocket updates for supported price
      // streams" from Professional — exactly the entitlement lines this tool
      // exists to answer, and the ones #94/#103 send customers here to read.
      const feats = (p.features ?? []).join("; ");
      text += `| ${p.name}${p.popular ? " ★" : ""} | $${p.monthlyPrice} | $${p.yearlyPrice} | ${p.requestLimit?.toLocaleString?.() ?? p.requestLimit} | ${feats} |\n`;
    }
    const productFacts = await productFactsProvider.get();
    const freeLimit = productFacts.facts.offer.freeRequestLimit;
    const freeWindow = productFacts.facts.offer.freeRequestWindow;
    text += `\nFree tier: ${freeLimit.toLocaleString()} requests/${freeWindow}. ${productFacts.facts.offer.qualification}\n`;
    text += `\nTo subscribe or upgrade, open: ${UPGRADE_URL} (checkout takes ~1 minute). Check the current plan with opa_get_account_status.`;
    return textResult(text);
  },
);

// ---------------------------------------------------------------------------
// Data-quality reports — wraps /v1/data-quality/{summary,reports/:code}.
// Provenance surface: per-series grades and dimension scores, so an agent can
// answer "how reliable is the series I am about to depend on" from the API
// itself. Catalogue summary is available on any key; per-commodity reports are
// paid (require_paid_subscription in data_quality_reports_controller).
// ---------------------------------------------------------------------------

server.registerTool(
  "opa_get_data_quality",
  {
    title: "Get Data Quality Report",
    description:
      "Get OilPriceAPI's own data-quality grades. With a commodity code: that series' quality report — overall grade/score plus dimension scores (completeness, freshness, and more) for the current period. Without a code: the API's available catalog summary (grade distribution by category). Use when the user asks how reliable/complete a series is, or which series carry the highest quality grades. The summary works on any valid key; per-commodity access varies. " +
      ACCOUNT_ENTITLEMENT_GUIDANCE,
    inputSchema: {
      commodity: z
        .string()
        .optional()
        .describe(
          "Optional commodity name or code (e.g., 'brent', 'NATURAL_GAS_USD') for a per-series report. Omit for the catalogue-wide summary.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ commodity }) => {
    if (!getApiKey()) return keylessTeaserResult("opa_get_data_quality");

    if (commodity) {
      const resolved = resolveOrError(commodity);
      if ("error" in resolved) return resolved.error;
      const outcome = await requestApi<
        ApiResponse<{ report?: Record<string, unknown> }>
      >(`/v1/data-quality/reports/${encodeURIComponent(resolved.code)}`);
      const response = outcome.data;
      if (!response || response.status !== "success" || !response.data.report) {
        return errorResult(
          describeUnavailable(
            `Data-quality report for '${commodity}' (code: ${resolved.code})`,
            outcome,
            `No data-quality report for '${commodity}' (code: ${resolved.code}). The API answered but has not published a report for this series.`,
          ),
        );
      }
      let text = `# Data Quality — ${resolved.code}\n\n`;
      text +=
        "```json\n" + JSON.stringify(response.data.report, null, 2) + "\n```\n";
      text +=
        "\n_Grades are computed per period from measured completeness/freshness — not marketing copy. | [OilPriceAPI](https://oilpriceapi.com)_";
      return textResult(text);
    }

    const response = await makeApiRequest<
      ApiResponse<{ summary?: Record<string, unknown> }>
    >("/v1/data-quality/summary");
    if (!response || response.status !== "success" || !response.data.summary) {
      return errorResult("Data-quality summary not available right now.");
    }
    let text = "# OilPriceAPI Data Quality — Catalogue Summary\n\n";
    text +=
      "```json\n" + JSON.stringify(response.data.summary, null, 2) + "\n```\n";
    text +=
      "\n_Per-commodity reports: access varies by account entitlement; use opa_get_plans for current details. | [OilPriceAPI](https://oilpriceapi.com)_";
    return textResult(text);
  },
);

// ---------------------------------------------------------------------------
// Service status (ledger v9) — wraps GET /v1/status. No API key required.
//
// Verified live 2026-11-10: {status: "success", data: {operational, status,
// score, grade, message, components{}, affected_components[], last_checked,
// tiers{realtime, daily, weekly, monthly}}}; include=commodities adds each
// tier's per-code breakdown. The API answers 503 with unknown health and
// Retry-After: 60 when its snapshot is missing or at least 15 minutes old, so
// a 503 here is itself the answer "health unknown" and is not retried.
// ---------------------------------------------------------------------------

interface StatusTierCommodity {
  code?: string;
  name?: string;
  status?: string;
  freshness_status?: string;
  last_updated_at?: string;
}

interface StatusTier {
  status?: string;
  score?: number | null;
  grade?: string;
  commodities?: StatusTierCommodity[];
}

interface ServiceStatusData {
  operational?: boolean;
  status?: string;
  score?: number | null;
  grade?: string;
  message?: string;
  components?: Record<string, string>;
  affected_components?: string[];
  last_checked?: string;
  tiers?: Record<string, StatusTier>;
}

export const SERVICE_STATUS_MAX_LISTED = 25;

export function formatServiceStatus(
  data: ServiceStatusData,
  includeCommodities: boolean,
): string {
  const lines = [
    "# OilPriceAPI service status",
    "",
    `- **Status**: ${reportedValue(data.status)}${data.operational === false ? " (not operational)" : ""} — ${reportedValue(data.message)}`,
    `- **Health score**: ${reportedValue(data.score)} (grade ${reportedValue(data.grade)})`,
    `- **Calculated**: ${formatUtcTimestamp(data.last_checked)} (the API's last health calculation, not the time of this request)`,
  ];
  const affected = Array.isArray(data.affected_components)
    ? data.affected_components
    : [];
  lines.push(
    `- **Affected components**: ${affected.length ? affected.join(", ") : "none"}`,
  );
  const components = Object.entries(data.components ?? {});
  if (components.length) {
    lines.push("", "| Component | Status |", "| --- | --- |");
    for (const [name, state] of components) {
      lines.push(`| ${name} | ${reportedValue(state)} |`);
    }
  }
  const tiers = Object.entries(data.tiers ?? {});
  if (tiers.length) {
    lines.push(
      "",
      "| Update tier | Status | Score | Grade |",
      "| --- | --- | --- | --- |",
    );
    for (const [name, tier] of tiers) {
      lines.push(
        `| ${name} | ${reportedValue(tier.status)} | ${reportedValue(tier.score)} | ${reportedValue(tier.grade)} |`,
      );
    }
  }
  if (includeCommodities) {
    for (const [name, tier] of tiers) {
      const rows = Array.isArray(tier.commodities) ? tier.commodities : [];
      const unhealthy = rows.filter(
        (row) =>
          (row.status && row.status !== "healthy") ||
          (row.freshness_status && row.freshness_status !== "current"),
      );
      lines.push(
        "",
        `## ${name}: ${rows.length} series, ${unhealthy.length} not healthy or not current`,
      );
      const listed = unhealthy.slice(0, SERVICE_STATUS_MAX_LISTED);
      for (const row of listed) {
        lines.push(
          `- \`${reportedValue(row.code)}\` ${reportedValue(row.name)}: ${reportedValue(row.status)}, freshness ${reportedValue(row.freshness_status)}, last updated ${formatUtcTimestamp(row.last_updated_at)}`,
        );
      }
      if (unhealthy.length > listed.length) {
        lines.push(`- …and ${unhealthy.length - listed.length} more not listed.`);
      }
    }
  }
  lines.push(
    "",
    "_This is the API's own operational health snapshot. For one series' freshness, use that series' price tool or opa_get_data_quality._",
    "",
    `_Data from [OilPriceAPI](https://oilpriceapi.com)_`,
  );
  return lines.join("\n");
}

server.registerTool(
  "opa_get_service_status",
  {
    title: "Get Service Status",
    description:
      "Get OilPriceAPI's own operational status: overall health score and grade, component status, and per-update-tier (realtime, daily, weekly, monthly) health from the API's latest background health calculation. Set include_commodities=true to list the series in each tier that are not healthy or not current. Use when the user asks whether OilPriceAPI is up or degraded, or why data looks delayed. This is service health, not market data. Works without an API key. When the API's snapshot is missing or at least 15 minutes old it answers HTTP 503 and this tool reports health as unknown.",
    inputSchema: {
      include_commodities: z
        .boolean()
        .default(false)
        .describe(
          "When true, list series in each tier that are not healthy or not current (default: false).",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ include_commodities }) => {
    const include = include_commodities === true;
    const outcome = await requestApi<ApiResponse<ServiceStatusData>>(
      include ? "/v1/status?include=commodities" : "/v1/status",
      fetch,
      { retryServerErrors: false },
    );
    const data = outcome.data;
    if (outcome.status === 503) {
      return errorResult(
        `OilPriceAPI service health is unknown right now: the status endpoint answered HTTP 503${outcome.detail ? ` (${outcome.detail})` : ""}, which it does when its health snapshot is missing or at least 15 minutes old. Retry in about a minute. This is not an account or plan restriction.`,
      );
    }
    if (!data || data.status !== "success" || !data.data) {
      return errorResult(
        describeUnavailable(
          "OilPriceAPI service status",
          outcome,
          "OilPriceAPI service status: the API answered without a status snapshot.",
        ),
      );
    }
    return textResult(formatServiceStatus(data.data, include));
  },
);

export interface OpaEowScenarioPayload {
  label?: string;
  projected_eow_p10?: number;
  projected_eow_p50?: number;
  projected_eow_p90?: number;
  prob_below_critical_pct?: number;
}

export interface OpaEowRegionPayload {
  index_code?: string;
  region?: string;
  location?: string;
  status?: string;
  reason?: string;
  current_storage_pct?: number;
  current_storage_volume?: number;
  storage_capacity?: number;
  capacity_basis?: string;
  storage_unit?: string;
  critical_threshold_pct?: number;
  projected_eow_p10?: number | null;
  projected_eow_p50?: number | null;
  projected_eow_p90?: number | null;
  prob_below_critical_pct?: number | null;
  prob_shift_pp?: number | null;
  regime_shift_flag?: boolean;
  ensemble_model_label?: string;
  ensemble_members?: number;
  trajectory_paths?: number;
  scenarios?: Record<string, OpaEowScenarioPayload>;
  next_winter_tracking_starts?: string;
  storage_as_of?: string;
  end_of_winter_date?: string;
  collected_at?: string;
}

export interface OpaEowApiPayload {
  signal?: string;
  regions?: Record<string, OpaEowRegionPayload>;
  rights?: string;
}

export function formatGasStorageRegime(data: OpaEowApiPayload): string {
  const lines = [
    "# OilPriceAPI Analytical Signal: OPA-EOW",
    "End-of-Winter (March 31) Gas Storage Regime Risk (15-day ECMWF IFS 00Z/12Z & NOAA GEFS Seamless ensembles convolved with 10 historical winter analogs + EU LNG supply scenarios over GIE AGSI+ & EIA Lower 48 storage).",
    "",
  ];
  const entries = Object.entries(data.regions ?? {});
  if (entries.length === 0) {
    lines.push("No regional ensemble snapshots are currently available.");
  } else {
    for (const [key, r] of entries) {
      lines.push(`## ${r.index_code ?? `OPA-EOW-${key.toUpperCase()}`} — ${r.location ?? key.toUpperCase()}`);
      if (r.status === "off_season") {
        lines.push(`- Status: off_season (injection season; current fill ${r.current_storage_pct ?? "—"}%, winter tracking resumes ${r.next_winter_tracking_starts ?? "November 1"})`);
      } else if (r.status !== "ok") {
        lines.push(`- Status: unavailable (${r.reason ?? "unavailable"})`);
      } else {
        lines.push(`- Current storage fill: ${r.current_storage_pct}% (as of ${r.storage_as_of ?? "unavailable"})`);
        if (r.capacity_basis) {
          lines.push(`- Capacity denominator: ${r.capacity_basis}`);
        }
        lines.push(`- Projected Mar 31 (${r.end_of_winter_date ?? "EOW"}): P10 ${r.projected_eow_p10}% | P50 ${r.projected_eow_p50}% | P90 ${r.projected_eow_p90}%`);
        lines.push(`- Probability below ${r.critical_threshold_pct}% critical threshold: ${r.prob_below_critical_pct}%`);
        if (r.scenarios && Object.keys(r.scenarios).length > 0) {
          const summary = Object.values(r.scenarios)
            .map((s) => `${s.label ?? "scenario"}: P50 ${s.projected_eow_p50}% (breach ${s.prob_below_critical_pct}%)`)
            .join(" | ");
          lines.push(`- LNG scenarios: ${summary}`);
        }
        if (r.regime_shift_flag) {
          const signedShift = typeof r.prob_shift_pp === "number" && r.prob_shift_pp > 0 ? `+${r.prob_shift_pp}` : `${r.prob_shift_pp}`;
          lines.push(`- Regime Shift Alert: YES (${signedShift}pp shift vs prior snapshot)`);
        }
        if (r.ensemble_model_label) {
          const paths = r.trajectory_paths ? `, ${r.trajectory_paths} paths` : "";
          lines.push(`- Weather model: ${r.ensemble_model_label} (${r.ensemble_members ?? "—"} members${paths})`);
        }
      }
      lines.push("");
    }
  }
  lines.push("Dashboard & SVG card: https://www.oilpriceapi.com/signals/eu-gas-winter-risk");
  return lines.join("\n");
}

export interface OpaOowApiPayload {
  index_code?: string;
  signal_name?: string;
  status?: string;
  message?: string;
  as_of?: string;
  five_basin_floating_storage_bbl?: number | null;
  five_basin_floating_storage_mmbbl?: number | null;
  global_floating_storage_bbl?: number | null;
  global_floating_storage_mmbbl?: number | null;
  week_change_mmbbl?: number | null;
  floating_tanker_count?: number | null;
  lng_floating_count?: number | null;
  basins?: Record<
    string,
    {
      code?: string;
      name?: string;
      status?: string;
      floating_storage_mmbbl?: number | null;
      floating_tanker_count?: number | null;
    }
  >;
  chokepoints?: Array<{
    index_code?: string;
    code?: string;
    name?: string;
    bpd_capacity?: number | null;
    bpd_reference_source?: string;
    latest_observation?: {
      vessel_count?: number;
      tanker_count?: number;
      anomaly_flag?: boolean;
      observed_at?: string;
    } | null;
  }>;
}

export function formatOilOnTheWater(data: OpaOowApiPayload): string {
  const totalMmbbl = data.five_basin_floating_storage_mmbbl ?? data.global_floating_storage_mmbbl;
  const lines = [
    "# OilPriceAPI Analytical Signal: OPA-OOW (5-Basin Floating Storage & Chokepoints)",
    "Stationary tanker floating storage across 5 core anchorage basins (excludes moving oil in transit and uncovered regions) + 9 maritime energy chokepoints (EIA 1H 2025 reference benchmarks).",
    "",
  ];
  if (data.status !== "ok") {
    lines.push(`- Status: ${data.status ?? "awaiting_ais_ingestion"}`);
    if (data.message) lines.push(`- Note: ${data.message}`);
    lines.push("- 5-basin floating storage: unavailable (never fabricated as zero)");
  } else {
    lines.push(`- 5-basin floating storage: ${totalMmbbl} MMbbl (${data.floating_tanker_count ?? "—"} laden tankers, ${data.lng_floating_count ?? 0} LNG carriers)`);
    if (data.week_change_mmbbl != null) {
      lines.push(`- Week-over-week change: ${data.week_change_mmbbl >= 0 ? "+" : ""}${data.week_change_mmbbl} MMbbl`);
    }
    if (data.as_of) lines.push(`- As of: ${data.as_of}`);
  }
  const basins = Object.values(data.basins ?? {});
  if (basins.length > 0) {
    lines.push("", "## 5 Core Floating Storage Basins");
    for (const b of basins) {
      const val = b.floating_storage_mmbbl != null ? `${b.floating_storage_mmbbl} MMbbl (${b.floating_tanker_count ?? 0} tankers)` : "awaiting AIS";
      lines.push(`- ${b.name ?? b.code}: ${val}`);
    }
  }
  const chokepoints = Array.isArray(data.chokepoints) ? data.chokepoints : [];
  if (chokepoints.length > 0) {
    lines.push("", "## 9 Maritime Energy Chokepoints (EIA 1H 2025 Ref)");
    for (const cp of chokepoints) {
      const ref = typeof cp.bpd_capacity === "number" ? ` [${(cp.bpd_capacity / 1_000_000).toFixed(1)}M b/d EIA 1H25 ref]` : " [AIS count only]";
      const obs = cp.latest_observation
        ? `${cp.latest_observation.tanker_count} tankers / ${cp.latest_observation.vessel_count} vessels${cp.latest_observation.anomaly_flag ? " [ANOMALY >30%]" : ""}`
        : "awaiting initial AIS snapshot";
      lines.push(`- ${cp.index_code ?? cp.code} (${cp.name})${ref}: ${obs}`);
    }
  }
  lines.push("", "Dashboard & SVG card: https://www.oilpriceapi.com/signals/oil-on-the-water");
  return lines.join("\n");
}

server.registerTool(
  "opa_get_gas_storage_regime",
  {
    title: "Get End-of-Winter Gas Storage Regime Risk (OPA-EOW)",
    description:
      "Get OilPriceAPI's OPA-EOW analytical signal: EU-27 (50-member ECMWF IFS 00Z/12Z + GIE AGSI+ + LNG supply scenarios) and US Lower 48 (30-member NOAA GEFS Seamless + EIA, 4,683 Bcf design capacity denominator) March 31 end-of-winter gas storage P10/P50/P90 percentiles convolved with 10 historical winter analogs, critical-floor breach probability, and regime-shift alerts (>=15pp). Works without an API key via the cached public summary endpoint; uses the authenticated endpoint when OILPRICEAPI_KEY is configured.",
    inputSchema: {
      region: z
        .enum(["all", "eu", "us"])
        .default("all")
        .describe("Region filter: 'eu', 'us', or 'all' (default: 'all')."),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ region }) => {
    const hasKey = Boolean(getApiKey());
    const qs = region && region !== "all" ? `?region=${encodeURIComponent(region)}` : "";
    const endpoint = hasKey
      ? `/v1/signals/gas-storage-regime${qs}`
      : withDemoClient(`/v1/demo/signals/gas-storage-regime${qs}`);
    const outcome = await requestApi<ApiResponse<OpaEowApiPayload>>(endpoint);
    if (!outcome.data || outcome.data.status !== "success" || !outcome.data.data) {
      return errorResult(
        describeUnavailable(
          "OPA-EOW gas storage regime signal",
          outcome,
          "OPA-EOW gas storage regime signal is currently unavailable.",
        ),
      );
    }
    return textResult(formatGasStorageRegime(outcome.data.data));
  },
);

server.registerTool(
  "opa_get_oil_on_the_water",
  {
    title: "Get 5-Basin Floating Storage & Chokepoints (OPA-OOW, Pre-Launch)",
    description:
      "Get OilPriceAPI's pre-launch OPA-OOW analytical signal: stationary tanker floating storage across 5 core basins (Persian Gulf/Fujairah, Singapore/Malacca, USGC, ARA/North Sea, West Africa — excludes moving cargo in transit and uncovered basins; requires verified registry design draught >=70% and 7-day dwell) plus 9 maritime energy chokepoints with sourced EIA 1H 2025 reference benchmarks. Works without an API key via the cached public summary endpoint; uses the authenticated endpoint when OILPRICEAPI_KEY is configured.",
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    const hasKey = Boolean(getApiKey());
    const endpoint = hasKey
      ? "/v1/signals/oil-on-the-water"
      : withDemoClient("/v1/demo/signals/oil-on-the-water");
    const outcome = await requestApi<ApiResponse<OpaOowApiPayload>>(endpoint);
    if (!outcome.data || outcome.data.status !== "success" || !outcome.data.data) {
      return errorResult(
        describeUnavailable(
          "OPA-OOW 5-basin floating storage signal",
          outcome,
          "OPA-OOW 5-basin floating storage signal is currently unavailable.",
        ),
      );
    }
    return textResult(formatOilOnTheWater(outcome.data.data));
  },
);

server.registerTool(
  "opa_verify_price_signature",
  {
    title: "Verify Ed25519 Price Signature",
    description:
      "Cryptographically verify a signed OilPriceAPI response (audit-ready price, diesel, bunker, or fuel-surcharge receipt) using Ed25519. Verifies offline via Node.js node:crypto against cached https://api.oilpriceapi.com/.well-known/jwks.json, with optional POST /v1/verify online verification fallback. Canonical signed message: `${X-OilPriceAPI-Signature-Timestamp}.${X-OilPriceAPI-Content-SHA256}` (UTF-8), signature header format `v1=<base64url>`. Requires no API key.",
    inputSchema: {
      signature: z
        .string()
        .min(1)
        .describe(
          "Signature header value (`v1=<base64url>`) from X-OilPriceAPI-Signature.",
        ),
      timestamp: z
        .string()
        .min(1)
        .describe(
          "Signing timestamp from X-OilPriceAPI-Signature-Timestamp (ISO-8601 UTC).",
        ),
      body: z
        .string()
        .optional()
        .describe(
          "Exact raw JSON response body bytes received from OilPriceAPI. Provide body and/or content_sha256.",
        ),
      content_sha256: z
        .string()
        .optional()
        .describe(
          "Lowercase 64-character hex SHA-256 digest of the raw response body (X-OilPriceAPI-Content-SHA256).",
        ),
      key_id: z
        .string()
        .optional()
        .describe(
          "Optional key identifier from X-OilPriceAPI-Key-Id. When omitted, every published Ed25519 key in JWKS is tried.",
        ),
      algorithm: z
        .string()
        .optional()
        .describe(
          "Optional signature algorithm from X-OilPriceAPI-Signature-Algorithm (expected: Ed25519).",
        ),
      verify_url: z
        .string()
        .optional()
        .describe(
          "Optional verification endpoint URL from X-OilPriceAPI-Verify-URL (defaults to https://api.oilpriceapi.com/v1/verify).",
        ),
      mode: z
        .enum(["auto", "offline", "online"])
        .default("auto")
        .describe(
          "Verification mode: auto (offline JWKS with POST /v1/verify fallback), offline (JWKS only), or online (POST /v1/verify).",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({
    signature,
    timestamp,
    body,
    content_sha256,
    key_id,
    algorithm,
    verify_url,
    mode,
  }) => {
    if (body === undefined && !content_sha256?.trim()) {
      return errorResult(
        "Provide at least one of `body` (exact raw response text) or `content_sha256` (64-char hex SHA-256 digest).",
      );
    }

    const result = await verifyPriceSignature(
      {
        signature,
        timestamp,
        body,
        content_sha256,
        key_id,
        algorithm,
        verify_url: verify_url ?? `${API_BASE}${VERIFY_ENDPOINT}`,
        mode: mode ?? "auto",
      },
      { apiBase: API_BASE },
    );

    const summary = formatSignatureProvenance(result, { auditReceipt: true });
    return textResult(
      `${summary}\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``,
    );
  },
);

server.registerTool(
  "opa_create_price_alert",
  {
    title: "Create Price Alert",
    description:
      "Create a PERSISTENT price alert tied to the user's OilPriceAPI account. " +
      "The alert engine evaluates eligible source updates and notifies the user (by " +
      "email, plus webhook if a URL is given) when the commodity price crosses the " +
      "threshold. Use when the user asks to be alerted/notified when a price goes " +
      "above or below a level (e.g. 'tell me when Brent drops below $70'). " +
      "REQUIRES an API key (OILPRICEAPI_KEY) — this writes to the user's account. " +
      "Alerts persist until deleted; manage them with opa_list_price_alerts and " +
      "opa_delete_price_alert.",
    inputSchema: {
      commodity: z
        .string()
        .describe(
          "Commodity name or code to watch (e.g., 'brent', 'natural gas', 'WTI_USD').",
        ),
      operator: z
        .enum(ALERT_OPERATORS)
        .describe(
          "Threshold comparison: greater_than, less_than, equals, greater_than_or_equal, or less_than_or_equal. The alert fires when (current price) <operator> (threshold).",
        ),
      threshold: z
        .number()
        .positive()
        .describe(
          "The price threshold to compare against, in the commodity's native currency (e.g., 70 for $70/barrel).",
        ),
      name: z
        .string()
        .optional()
        .describe(
          "Optional human-readable label for the alert. If omitted, a descriptive name is generated.",
        ),
      notify: z
        .string()
        .url()
        .optional()
        .describe(
          "Optional HTTPS webhook URL to POST to when the alert triggers (in addition to email). Must start with https://.",
        ),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
  },
  async ({ commodity, operator, threshold, name, notify }) => {
    const keyErr = requireApiKey("opa_create_price_alert");
    if (keyErr) return keyErr;

    const resolved = resolveOrError(commodity);
    if ("error" in resolved) return resolved.error;

    const operatorText: Record<string, string> = {
      greater_than: ">",
      less_than: "<",
      equals: "=",
      greater_than_or_equal: ">=",
      less_than_or_equal: "<=",
    };
    const defaultName = `${resolved.code} ${operatorText[operator]} ${threshold}`;

    const alert: Record<string, unknown> = {
      name: name || defaultName,
      commodity_code: resolved.code,
      condition_operator: operator,
      condition_value: threshold,
      // Attribution: stamp the alert as MCP-created via the alert's metadata
      // (the API permits a free-form metadata object on price alerts).
      metadata: { source: "mcp" },
    };
    if (notify) alert.webhook_url = notify;

    const result = await makeAuthRequest("/v1/alerts", {
      method: "POST",
      body: { price_alert: alert },
    });

    if (!result.ok) {
      return errorResult(alertHttpError(result, "create the price alert"));
    }

    const created = result.body as AlertRecord;
    let text = "# Price Alert Created\n\n";
    text += formatAlertLine(created);
    text +=
      "\n\nThis alert is now active on the user's account and will notify them when the condition is met. " +
      "Use `opa_list_price_alerts` to see all alerts or `opa_delete_price_alert` to remove it.";
    text += `\n\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;
    return textResult(text);
  },
);

server.registerTool(
  "opa_list_price_alerts",
  {
    title: "List Price Alerts",
    description:
      "List all PERSISTENT price alerts on the user's OilPriceAPI account. Use when " +
      "the user asks what alerts they have set up, or to find an alert's id before " +
      "deleting it. REQUIRES an API key (OILPRICEAPI_KEY) — alerts are account-scoped. " +
      "No parameters needed.",
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    const keyErr = requireApiKey("opa_list_price_alerts");
    if (keyErr) return keyErr;

    const result = await makeAuthRequest("/v1/alerts");
    if (!result.ok) {
      return errorResult(alertHttpError(result, "list price alerts"));
    }

    const alerts = Array.isArray(result.body)
      ? (result.body as AlertRecord[])
      : [];

    if (alerts.length === 0) {
      return textResult(
        "No price alerts are set up on this account yet. Use `opa_create_price_alert` to create one.",
      );
    }

    const sections = [`# Price Alerts (${alerts.length})\n`];
    for (const a of alerts) sections.push(formatAlertLine(a));
    sections.push(`\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
    return textResult(sections.join("\n"));
  },
);

server.registerTool(
  "opa_delete_price_alert",
  {
    title: "Delete Price Alert",
    description:
      "Permanently delete a price alert from the user's OilPriceAPI account by id. " +
      "Use when the user wants to remove/cancel/stop an existing alert. Get the id " +
      "from opa_list_price_alerts first. This permanently removes the alert from the " +
      "user's account. REQUIRES an API key (OILPRICEAPI_KEY).",
    inputSchema: {
      id: z
        .string()
        .describe(
          "The id of the alert to delete (a UUID, as returned by opa_list_price_alerts or opa_create_price_alert).",
        ),
    },
    annotations: DELETE_TOOL_ANNOTATIONS,
  },
  async ({ id }) => {
    const keyErr = requireApiKey("opa_delete_price_alert");
    if (keyErr) return keyErr;

    const result = await makeAuthRequest(
      `/v1/alerts/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );

    if (result.status === 404) {
      return errorResult(
        `No alert found with id \`${id}\` on this account. Use opa_list_price_alerts to see valid ids.`,
      );
    }
    if (!result.ok) {
      return errorResult(alertHttpError(result, "delete the price alert"));
    }

    return textResult(
      `Price alert \`${id}\` was permanently deleted from the user's account.`,
    );
  },
);

server.registerTool(
  "opa_get_alert_triggers",
  {
    title: "Get Alert Triggers",
    description:
      "Get recent trigger activity for the user's price alerts — which alerts have " +
      "fired, how many times, and when they last triggered. Use when the user asks " +
      "whether any alerts have gone off or about recent alert activity. REQUIRES an " +
      "API key (OILPRICEAPI_KEY). Note: the API tracks trigger history as per-alert " +
      "counters (trigger_count / last_triggered_at) rather than a separate event " +
      "feed, so this returns alerts that have triggered.",
    inputSchema: {
      since: z
        .string()
        .optional()
        .describe(
          "Optional ISO 8601 date/time (e.g., '2026-06-01' or '2026-06-01T00:00:00Z'). Only alerts last triggered on or after this time are shown.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ since }) => {
    const keyErr = requireApiKey("opa_get_alert_triggers");
    if (keyErr) return keyErr;

    let sinceTime: number | null = null;
    if (since) {
      const parsed = Date.parse(since);
      if (Number.isNaN(parsed)) {
        return errorResult(
          `'${since}' is not a valid date. Use an ISO 8601 date like '2026-06-01' or '2026-06-01T00:00:00Z'.`,
        );
      }
      sinceTime = parsed;
    }

    const result = await makeAuthRequest("/v1/alerts");
    if (!result.ok) {
      return errorResult(alertHttpError(result, "fetch alert triggers"));
    }

    const alerts = Array.isArray(result.body)
      ? (result.body as AlertRecord[])
      : [];

    const everTriggered = alerts.filter(
      (a) => typeof a.trigger_count === "number" && a.trigger_count > 0,
    );

    // An alert with trigger_count > 0 but no parseable last_triggered_at HAS
    // fired; we simply cannot place it in the requested window. Dropping it
    // silently produced the success text "No price alerts have triggered
    // since X" for an alert that had triggered four times (#105).
    const undated: AlertRecord[] = [];
    let triggered = everTriggered;

    if (sinceTime !== null) {
      triggered = [];
      for (const a of everTriggered) {
        const t = a.last_triggered_at ? Date.parse(a.last_triggered_at) : NaN;
        if (Number.isNaN(t)) {
          undated.push(a);
        } else if (t >= sinceTime) {
          triggered.push(a);
        }
      }
    }

    if (triggered.length === 0 && undated.length === 0) {
      return textResult(
        since
          ? `No price alerts have triggered since ${since}.`
          : "No price alerts have triggered yet.",
      );
    }

    triggered.sort((a, b) => {
      const ta = a.last_triggered_at ? Date.parse(a.last_triggered_at) : 0;
      const tb = b.last_triggered_at ? Date.parse(b.last_triggered_at) : 0;
      return tb - ta;
    });

    const describe = (a: AlertRecord) => {
      const label =
        a.summary ||
        a.condition ||
        `${reportedValue(a.commodity_code)} ${reportedValue(a.condition_operator)} ${reportedValue(a.condition_value)}`;
      const last = a.last_triggered_at
        ? formatUtcTimestamp(a.last_triggered_at)
        : NOT_REPORTED;
      return `- **${a.name || label}** (id: \`${reportedValue(a.id)}\`) — ${reportedValue(a.trigger_count)} trigger(s), last at ${last}`;
    };

    const sections = [
      `# Recent Alert Triggers (${triggered.length + undated.length})\n`,
    ];
    if (since && undated.length > 0) {
      sections.push(`## Triggered since ${since} (${triggered.length})\n`);
    }
    for (const a of triggered) sections.push(describe(a));

    if (undated.length > 0) {
      sections.push(
        `\n## Triggered, but not placeable in the requested window (${undated.length})\n`,
      );
      sections.push(
        `_These alerts report a trigger count but no usable \`last_triggered_at\`, so it cannot be determined whether they fired since ${since}. They are NOT evidence that nothing triggered._\n`,
      );
      for (const a of undated) sections.push(describe(a));
    }

    sections.push(`\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
    return textResult(sections.join("\n"));
  },
);

// POST /v1/alerts/{alert_id}/test (ledger v9). Verified live 2026-11-10 on a
// synthetic alert: {alert_id, condition, current_price: {value, timestamp},
// would_trigger, in_cooldown, result}; an unknown id is 404 {"error":"Alert
// not found"}. The API evaluates without sending anything and changes no
// state, but the call reads a live price and is metered like a data request.
interface AlertTestResult {
  alert_id?: number | string;
  condition?: string;
  current_price?: { value?: number | null; timestamp?: string | null };
  would_trigger?: boolean;
  in_cooldown?: boolean;
  result?: string;
}

export function formatAlertTest(body: AlertTestResult): string {
  const price = body.current_price ?? {};
  const verdict =
    body.would_trigger === true
      ? "**Would trigger now**: the condition is met at the latest price."
      : body.would_trigger === false
        ? "**Would not trigger now**: the condition is not met at the latest price."
        : `**Would trigger**: ${NOT_REPORTED}.`;
  const lines = [
    `# Price Alert Test — alert \`${reportedValue(body.alert_id)}\``,
    "",
    `- **Condition**: ${reportedValue(body.condition)}`,
    `- **Latest price**: ${reportedValue(price.value)} at ${formatUtcTimestamp(price.timestamp)}`,
    `- ${verdict}`,
  ];
  if (body.in_cooldown === true) {
    lines.push(
      "- ⚠ The alert is in its cooldown window, so a real crossing right now would not notify until the cooldown ends.",
    );
  } else if (body.in_cooldown === false) {
    lines.push("- Not in cooldown.");
  }
  lines.push(
    "",
    "_Dry run: the API sent no email or webhook and changed nothing on the alert._",
    "",
    `_Data from [OilPriceAPI](https://oilpriceapi.com)_`,
  );
  return lines.join("\n");
}

server.registerTool(
  "opa_test_price_alert",
  {
    title: "Test Price Alert",
    description:
      "Dry-run one of the user's price alerts against the latest price for its commodity: reports the condition, the latest price and its timestamp, whether the alert would trigger now, and whether it is in its cooldown window. Nothing is sent and the alert is not changed. Use when the user wants to check an alert is set correctly before relying on it. Get the id from opa_list_price_alerts. REQUIRES an API key (OILPRICEAPI_KEY); the call reads a live price, so it counts against the account's request quota like a data request.",
    inputSchema: {
      id: z
        .string()
        .regex(/^\d+$/)
        .describe(
          "The numeric id of the alert to test, as returned by opa_list_price_alerts or opa_create_price_alert (e.g. '1234').",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ id }) => {
    const keyErr = requireApiKey("opa_test_price_alert");
    if (keyErr) return keyErr;

    const result = await makeAuthRequest(
      `/v1/alerts/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    );

    if (result.status === 404) {
      const detail =
        result.body && typeof result.body === "object"
          ? (result.body as { error?: unknown }).error
          : undefined;
      if (typeof detail === "string" && /no price/i.test(detail)) {
        return errorResult(
          `Alert \`${id}\` exists, but the API has no latest price for its commodity, so it cannot be evaluated (HTTP 404: ${detail}). This is a data-availability limit, not a plan restriction.`,
        );
      }
      return errorResult(
        `No alert found with id \`${id}\` on this account. Use opa_list_price_alerts to see valid ids.`,
      );
    }
    if (!result.ok) {
      return errorResult(alertHttpError(result, "test the price alert"));
    }
    return textResult(formatAlertTest(result.body as AlertTestResult));
  },
);

// =========================================================================
// AGENT SUBSCRIPTION + MARKET BRIEF TOOLS (#3245 Phase 2)
//
// These activate the agent loop: a multi-commodity market brief plus
// PERSISTENT, recurring "watches" (subscriptions) that the API snapshots every
// interval. Agents POLL for new events via a per-user cursor — there is NO
// always-on connection; nothing is pushed to the agent.
//
//   - opa_get_market_brief         GET    /v1/market-brief
//   - opa_create_price_subscription POST  /v1/subscriptions
//   - opa_list_subscriptions       GET    /v1/subscriptions
//   - opa_delete_subscription      DELETE /v1/subscriptions/:id
//   - opa_get_subscription_events  GET    /v1/subscriptions/events?since=<seq>
//
// Subscriptions are account-scoped and REQUIRE an API key. Per-tier limits
// (max active watches, interval floor, codes per watch) are enforced
// server-side; the API returns a 422 with the exact limit/minimum, which we
// surface verbatim.
// =========================================================================

interface BriefCommodity {
  code?: string;
  name?: string;
  price?: number;
  currency?: string;
  unit?: string;
  change_24h_pct?: number | null;
  change_24h_abs?: number | null;
  as_of?: string;
  stale?: boolean;
  forecast_1m?: {
    point?: number;
    low?: number;
    high?: number;
    confidence?: number;
  };
}

interface BriefData {
  as_of?: string;
  codes?: string[];
  commodities?: BriefCommodity[];
  spreads?: Array<{
    pair?: string;
    label?: string;
    value?: number;
    currency?: string;
  }>;
  summary?: string;
  context?: {
    disruptions?: Array<{ title?: string; severity?: string; region?: string }>;
    top_indicators?: Array<{
      code?: string;
      value?: number;
      change_pct?: number | null;
    }>;
  };
}

interface WatchRecord {
  id?: string;
  name?: string | null;
  codes?: string[];
  interval_seconds?: number;
  status?: string;
  deliver_webhook?: boolean;
  source?: string;
  tool_name?: string | null;
  last_evaluated_at?: string | null;
  next_run_at?: string | null;
  created_at?: string | null;
}

function describeInterval(seconds?: number): string {
  if (!seconds || seconds <= 0) return "n/a";
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

function formatWatchLine(w: WatchRecord): string {
  const codes = Array.isArray(w.codes) ? w.codes.join(", ") : "—";
  const every = describeInterval(w.interval_seconds);
  const status = w.status || "active";
  return (
    `- **${w.name || codes}** (id: \`${w.id}\`) — ${codes}, every ${every}, ${status}` +
    (w.next_run_at ? `, next run ${w.next_run_at}` : "")
  );
}

server.registerTool(
  "opa_get_market_brief",
  {
    title: "Multi-Commodity Market Brief",
    description:
      "Get a multi-commodity market brief: latest spot prices, 24h changes, " +
      "1-month forecasts (for Brent/WTI/Natural Gas), and notable spreads — for " +
      "several commodities in ONE call. Use when the user wants a market snapshot, " +
      "morning brief, or an at-a-glance read across multiple commodities. Set " +
      "`narrative: true` to also get a plain-English summary plus market context " +
      "(active supply disruptions, key economic indicators). Accepts natural " +
      "language ('brent', 'us gas') or API codes. REQUIRES an API key " +
      "(OILPRICEAPI_KEY); counts as 1 request. Per-account code limits apply and " +
      "the API response is authoritative. For a single price use opa_get_price; for ongoing recurring " +
      "monitoring use opa_create_price_subscription.",
    inputSchema: {
      codes: z
        .array(z.string())
        .min(1)
        .describe(
          "Commodity names or codes to include (e.g., ['brent', 'wti'] or " +
            "['BRENT_CRUDE_USD', 'NATURAL_GAS_USD']). The API returns the current account limit if exceeded.",
        ),
      narrative: z
        .boolean()
        .optional()
        .describe(
          "If true, also include a plain-English summary + market context " +
            "(disruptions, indicators). Default: false (structured data only).",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ codes, narrative }) => {
    const keyErr = requireApiKey("opa_get_market_brief");
    if (keyErr) return keyErr;

    const resolvedCodes: string[] = [];
    const unresolved: string[] = [];
    for (const c of codes) {
      const r = resolveCommodityCode(c);
      if (r) resolvedCodes.push(r);
      else unresolved.push(c);
    }

    if (resolvedCodes.length === 0) {
      return errorResult(
        `None of the requested commodities were recognized: ${unresolved.join(", ")}. ` +
          "Use opa_list_commodities to see valid codes.",
      );
    }

    const params = new URLSearchParams();
    params.set("codes", resolvedCodes.join(","));
    if (narrative) params.set("narrative", "true");

    const result = await makeAuthRequest(
      `/v1/market-brief?${params.toString()}`,
    );
    if (!result.ok) {
      return errorResult(alertHttpError(result, "get the market brief"));
    }

    const envelope = result.body as ApiResponse<BriefData> | null;
    const data = envelope?.data;
    if (!data || !Array.isArray(data.commodities)) {
      return errorResult(
        "The market brief returned no data. Try again in a moment.",
      );
    }

    const sections = ["# Market Brief\n"];
    if (data.as_of) sections.push(`_As of ${data.as_of}_\n`);

    for (const c of data.commodities) {
      const price =
        typeof c.price === "number"
          ? formatQuoteAmount(c.price, c.currency)
          : "n/a";
      let line = `- **${c.name || c.code}**: ${price}`;
      if (typeof c.change_24h_pct === "number") {
        const sign = c.change_24h_pct >= 0 ? "+" : "";
        line += ` (${sign}${c.change_24h_pct.toFixed(2)}% 24h)`;
      }
      if (c.stale) line += " ⚠️ stale";
      if (c.forecast_1m && typeof c.forecast_1m.point === "number") {
        line += ` — 1m forecast ~${formatQuoteAmount(
          c.forecast_1m.point,
          c.currency,
        )}`;
      }
      sections.push(line);
    }

    if (Array.isArray(data.spreads) && data.spreads.length > 0) {
      sections.push("\n## Spreads");
      for (const s of data.spreads) {
        sections.push(
          `- **${s.label || s.pair}**: ${
            typeof s.value === "number"
              ? formatQuoteAmount(s.value, s.currency)
              : "n/a"
          }`,
        );
      }
    }

    if (data.summary) {
      sections.push(`\n## Summary\n${data.summary}`);
    }

    if (data.context) {
      const disruptions = data.context.disruptions ?? [];
      if (disruptions.length > 0) {
        sections.push("\n## Active Disruptions");
        for (const d of disruptions) {
          sections.push(
            `- ${d.title}${d.severity ? ` (${d.severity})` : ""}${d.region ? ` — ${d.region}` : ""}`,
          );
        }
      }
    }

    if (unresolved.length > 0) {
      sections.push(
        `\n_Note: skipped unrecognized commodities: ${unresolved.join(", ")}._`,
      );
    }

    sections.push(`\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
    return textResult(sections.join("\n"));
  },
);

server.registerTool(
  "opa_create_price_subscription",
  {
    title: "Create Price Subscription",
    description:
      "Create a PERSISTENT, recurring price subscription (a 'watch') tied to the " +
      "user's OilPriceAPI account. The API snapshots the watched commodities every " +
      "`interval` and records an event each time — so the agent can come back later " +
      "and poll for what changed via opa_get_subscription_events. Use when the user " +
      "wants ONGOING monitoring of one or more commodities (e.g. 'keep watching " +
      "Brent and WTI every hour'). This is different from a price alert: a watch " +
      "ALWAYS emits an event every interval (a running log), whereas an alert only " +
      "fires when a threshold is crossed. REQUIRES an API key (OILPRICEAPI_KEY) — " +
      "this writes to the user's account. Events are POLLED, not pushed: there is " +
      "no always-on connection. Manage watches with opa_list_subscriptions and " +
      "opa_delete_subscription. Per-account watch, code, and cadence limits apply; " +
      "the API response is authoritative and returns the current limit if exceeded.",
    inputSchema: {
      codes: z
        .array(z.string())
        .min(1)
        .describe(
          "Commodity names or codes to watch (e.g., ['brent', 'wti'] or " +
            "['BRENT_CRUDE_USD']). The API returns the current account limit if exceeded.",
        ),
      interval: z
        .string()
        .describe(
          "How often to snapshot: a friendly interval like '5m', '1h', '6h', " +
            "'daily', or a bare number of seconds ('3600'). The minimum allowed " +
            "interval depends on the account entitlement. If below the floor the API " +
            "returns the exact minimum.",
        ),
      name: z
        .string()
        .optional()
        .describe(
          "Optional human-readable label for the watch (e.g., 'Crude desk hourly').",
        ),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
  },
  async ({ codes, interval, name }) => {
    const keyErr = requireApiKey("opa_create_price_subscription");
    if (keyErr) return keyErr;

    const intervalSeconds = resolveIntervalSeconds(interval);
    if (intervalSeconds === null) {
      return errorResult(
        `'${interval}' is not a valid interval. Use a friendly value like '5m', ` +
          "'1h', '6h', 'daily', or a number of seconds (e.g. '3600').",
      );
    }

    const resolvedCodes: string[] = [];
    const unresolved: string[] = [];
    for (const c of codes) {
      const r = resolveCommodityCode(c);
      if (r) resolvedCodes.push(r);
      else unresolved.push(c);
    }
    if (resolvedCodes.length === 0) {
      return errorResult(
        `None of the requested commodities were recognized: ${unresolved.join(", ")}. ` +
          "Use opa_list_commodities to see valid codes.",
      );
    }

    const subscription: Record<string, unknown> = {
      codes: resolvedCodes,
      interval_seconds: intervalSeconds,
    };
    if (name) subscription.name = name;

    // Attribution: stamp this as an MCP-created watch via the dedicated headers
    // the API reads (X-OPA-Source / X-OPA-Tool) for MCP funnel analytics.
    const result = await makeAuthRequest("/v1/subscriptions", {
      method: "POST",
      body: subscription,
      headers: {
        "X-OPA-Source": "mcp",
        "X-OPA-Tool": "opa_create_price_subscription",
      },
    });

    if (!result.ok) {
      return errorResult(
        alertHttpError(result, "create the price subscription"),
      );
    }

    const created = (
      unwrapSuccessData(result.body) as { subscription?: WatchRecord } | null
    )?.subscription;
    let text = "# Price Subscription Created\n\n";
    text += created
      ? formatWatchLine(created)
      : `- Watching ${resolvedCodes.join(", ")} every ${describeInterval(intervalSeconds)}`;
    text +=
      "\n\nThis is a PERSISTENT, recurring watch. The API snapshots these " +
      "commodities each interval and records an event. Poll for new events with " +
      "`opa_get_subscription_events` (events are polled, not pushed — there is no " +
      "always-on connection). List or remove watches with `opa_list_subscriptions` " +
      "and `opa_delete_subscription`.";
    if (unresolved.length > 0) {
      text += `\n\n_Note: skipped unrecognized commodities: ${unresolved.join(", ")}._`;
    }
    text += `\n\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`;
    return textResult(text);
  },
);

server.registerTool(
  "opa_list_subscriptions",
  {
    title: "List Price Subscriptions",
    description:
      "List all PERSISTENT price subscriptions ('watches') on the user's " +
      "OilPriceAPI account. Use when the user asks what they're monitoring, or to " +
      "find a watch's id before deleting it. Each watch is a recurring, " +
      "account-tied snapshot job. REQUIRES an API key (OILPRICEAPI_KEY). No " +
      "parameters needed.",
    inputSchema: {},
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async () => {
    const keyErr = requireApiKey("opa_list_subscriptions");
    if (keyErr) return keyErr;

    const result = await makeAuthRequest("/v1/subscriptions");
    if (!result.ok) {
      return errorResult(alertHttpError(result, "list subscriptions"));
    }

    const watches =
      (
        unwrapSuccessData(result.body) as {
          subscriptions?: WatchRecord[];
        } | null
      )?.subscriptions ?? [];

    if (watches.length === 0) {
      return textResult(
        "No price subscriptions are set up on this account yet. Use " +
          "`opa_create_price_subscription` to create a recurring watch.",
      );
    }

    const sections = [`# Price Subscriptions (${watches.length})\n`];
    for (const w of watches) sections.push(formatWatchLine(w));
    sections.push(`\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
    return textResult(sections.join("\n"));
  },
);

server.registerTool(
  "opa_delete_subscription",
  {
    title: "Delete Price Subscription",
    description:
      "Permanently delete a price subscription ('watch') from the user's " +
      "OilPriceAPI account by id. Use when the user wants to stop/cancel/remove an " +
      "ongoing watch. Get the id from opa_list_subscriptions first. This " +
      "permanently removes the recurring watch (and its event history) from the " +
      "account. REQUIRES an API key (OILPRICEAPI_KEY).",
    inputSchema: {
      id: z
        .string()
        .describe(
          "The id of the subscription to delete (a UUID, as returned by " +
            "opa_list_subscriptions or opa_create_price_subscription).",
        ),
    },
    annotations: DELETE_TOOL_ANNOTATIONS,
  },
  async ({ id }) => {
    const keyErr = requireApiKey("opa_delete_subscription");
    if (keyErr) return keyErr;

    const result = await makeAuthRequest(
      `/v1/subscriptions/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );

    if (result.status === 404) {
      return errorResult(
        `No subscription found with id \`${id}\` on this account. Use ` +
          "opa_list_subscriptions to see valid ids.",
      );
    }
    if (!result.ok) {
      return errorResult(alertHttpError(result, "delete the subscription"));
    }

    return textResult(
      `Price subscription \`${id}\` was permanently deleted from the user's account.`,
    );
  },
);

server.registerTool(
  "opa_get_subscription_events",
  {
    title: "Poll Subscription Events",
    description:
      "Poll for new subscription events — the recurring snapshots recorded by the " +
      "user's watches. Use this to catch up on what changed since the last poll: " +
      "pass the `since` cursor (the seq number) returned by the previous call to " +
      "get only newer events. Events are POLLED, not pushed — there is no always-on " +
      "connection, so call this periodically to stay current. Each event carries a " +
      "price snapshot plus per-code deltas vs the prior snapshot. The returned " +
      "`cursor` is what you pass as `since` next time. REQUIRES an API key " +
      "(OILPRICEAPI_KEY). This poll does NOT count against the monthly request " +
      "quota.",
    inputSchema: {
      since: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          "Cursor: only return events with a seq greater than this. Use the " +
            "`cursor` from the previous call. Omit (or 0) to get the earliest " +
            "available events.",
        ),
    },
    annotations: READ_TOOL_ANNOTATIONS,
  },
  async ({ since }) => {
    const keyErr = requireApiKey("opa_get_subscription_events");
    if (keyErr) return keyErr;

    const params = new URLSearchParams();
    if (typeof since === "number") params.set("since", String(since));
    const qs = params.toString();

    const result = await makeAuthRequest(
      `/v1/subscriptions/events${qs ? `?${qs}` : ""}`,
    );
    if (!result.ok) {
      return errorResult(alertHttpError(result, "poll subscription events"));
    }

    const envelope = result.body as ApiResponse<{
      cursor?: number;
      has_more?: boolean;
      events?: Array<{
        id?: string;
        seq?: number;
        watch_id?: string;
        observed_at?: string;
        snapshot?: Record<string, unknown>;
        deltas?: Record<string, unknown>;
      }>;
    }> | null;

    const data = envelope?.data;
    const events = data?.events ?? [];
    // The cursor drives a loop the agent will actually run. Falling back to
    // the caller's own `since` (or 0) made the agent re-read the same events
    // forever and report each replay as new (#105). A cursor the API did not
    // send is reported as missing, never substituted.
    const cursor = typeof data?.cursor === "number" ? data.cursor : null;

    if (events.length === 0) {
      if (cursor === null) {
        return textResult(
          `No new subscription events since cursor ${since ?? 0}. ` +
            "The API did not return a next cursor, so there is no newer position to advance to — " +
            `poll again later with the same \`since\` value (${since ?? 0}).`,
        );
      }
      return textResult(
        `No new subscription events since cursor ${since ?? 0}. Cursor is ${cursor}. ` +
          "Poll again later for new snapshots.",
      );
    }

    const sections = [`# Subscription Events (${events.length})\n`];
    for (const e of events) {
      sections.push(
        `## Event seq ${reportedValue(e.seq)}${e.observed_at ? ` — ${e.observed_at}` : ""} (watch \`${reportedValue(e.watch_id)}\`)`,
      );
      sections.push("```json");
      sections.push(
        JSON.stringify({ snapshot: e.snapshot, deltas: e.deltas }, null, 2),
      );
      sections.push("```");
    }
    if (cursor === null) {
      sections.push(
        "\n**Next cursor**: not returned by the API for this batch.",
      );
      sections.push(
        `\n_Do NOT re-poll with \`since: ${since ?? 0}\` — that would return these same ${events.length} event(s) again and they would read as new. Retry this call; if the cursor is still absent, report the missing cursor rather than advancing the loop._`,
      );
    } else {
      sections.push(
        `\n**Next cursor**: \`${cursor}\`${data?.has_more ? " (more events available — poll again)" : ""}`,
      );
      sections.push(
        "\n_Pass the next cursor as `since` on your next poll to get only newer events._",
      );
    }
    sections.push(`\n_Data from [OilPriceAPI](https://oilpriceapi.com)_`);
    return textResult(sections.join("\n"));
  },
);

// =========================================================================
// RESOURCES — reviewed product contract + price snapshots
// =========================================================================

server.registerResource(
  "product-facts",
  PRODUCT_FACTS_URI,
  {
    title: "OilPriceAPI Reviewed Product Facts",
    description:
      "Versioned OilPriceAPI offer, freshness, catalog, authentication, integration, and data-rights contract. No API key required.",
    mimeType: "application/json",
  },
  async () => {
    try {
      const result = await productFactsProvider.get();
      return {
        contents: [
          {
            uri: PRODUCT_FACTS_URI,
            mimeType: "application/json",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch {
      return {
        contents: [
          {
            uri: PRODUCT_FACTS_URI,
            mimeType: "application/json",
            text: JSON.stringify({
              error: "OilPriceAPI product facts are unavailable.",
              canonicalUrl: "https://api.oilpriceapi.com/product-facts.json",
            }),
          },
        ],
      };
    }
  },
);

server.resource(
  "price-brent",
  "price://brent",
  {
    description: "Current Brent Crude oil price (global benchmark)",
    mimeType: "application/json",
  },
  async () => {
    const response = await makeApiRequest<ApiResponse<PriceData>>(
      "/v1/prices/latest?by_code=BRENT_CRUDE_USD",
    );
    return {
      contents: [
        {
          uri: "price://brent",
          mimeType: "application/json",
          text: JSON.stringify(
            response?.data ?? { error: "unavailable" },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.resource(
  "price-wti",
  "price://wti",
  {
    description: "Current WTI Crude oil price (US benchmark)",
    mimeType: "application/json",
  },
  async () => {
    const response = await makeApiRequest<ApiResponse<PriceData>>(
      "/v1/prices/latest?by_code=WTI_USD",
    );
    return {
      contents: [
        {
          uri: "price://wti",
          mimeType: "application/json",
          text: JSON.stringify(
            response?.data ?? { error: "unavailable" },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.resource(
  "price-natural-gas",
  "price://natural-gas",
  {
    description: "Current US Natural Gas (Henry Hub) price",
    mimeType: "application/json",
  },
  async () => {
    const response = await makeApiRequest<ApiResponse<PriceData>>(
      "/v1/prices/latest?by_code=NATURAL_GAS_USD",
    );
    return {
      contents: [
        {
          uri: "price://natural-gas",
          mimeType: "application/json",
          text: JSON.stringify(
            response?.data ?? { error: "unavailable" },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.resource(
  "market-overview",
  "price://all",
  {
    description: "Account-visible current energy prices returned by the API",
    mimeType: "application/json",
  },
  async () => {
    const response =
      await makeApiRequest<ApiResponse<{ data: AllPricesData }>>(
        "/v1/prices/all",
      );
    return {
      contents: [
        {
          uri: "price://all",
          mimeType: "application/json",
          text: JSON.stringify(
            response?.data?.data ?? { error: "unavailable" },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.resource(
  "price-diesel",
  "price://diesel",
  {
    description: "Current US national average diesel price",
    mimeType: "application/json",
  },
  async () => {
    const response = await makeApiRequest<ApiResponse<PriceData>>(
      "/v1/prices/latest?by_code=DIESEL_USD",
    );
    return {
      contents: [
        {
          uri: "price://diesel",
          mimeType: "application/json",
          text: JSON.stringify(
            response?.data ?? { error: "unavailable" },
            null,
            2,
          ),
        },
      ],
    };
  },
);

// =========================================================================
// PROMPTS — pre-built analyst templates
// =========================================================================

server.prompt(
  "daily-briefing",
  "Energy market daily briefing with key prices, changes, and notable movements",
  {},
  () => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "Give me today's energy market briefing. Use opa_market_overview to get the current account-visible market data, then provide:\n1. Available price levels for Brent, WTI, and Natural Gas\n2. Biggest available movers (largest 24h % changes)\n3. Available notable spreads (Brent-WTI, US gas vs EU gas)\n4. Brief market context\nState when requested data is unavailable. Format as a concise analyst briefing.",
        },
      },
    ],
  }),
);

server.prompt(
  "brent-wti-spread",
  "Analyze the Brent-WTI crude oil spread",
  {},
  () => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "Use opa_compare_prices with ['brent', 'wti'] to compare Brent and WTI crude oil prices. Calculate the spread and explain what it means for the market. Is the spread widening or narrowing based on the 24h changes?",
        },
      },
    ],
  }),
);

server.prompt(
  "gas-market-analysis",
  "Compare US vs European natural gas markets",
  {},
  () => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "Use opa_compare_prices with ['natural gas', 'uk gas', 'european gas'] to compare the three gas markets:\n1. Current price levels in their native currencies\n2. 24h changes\n3. Which market is moving most?\n4. What does the transatlantic gas price gap suggest about supply/demand dynamics?",
        },
      },
    ],
  }),
);

server.prompt(
  "commodity-report",
  "Detailed report on a specific commodity",
  {
    commodity: z
      .string()
      .describe(
        "Commodity to analyze (e.g., 'brent', 'diesel', 'natural gas')",
      ),
  },
  ({ commodity }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Use opa_get_price for ${commodity} and opa_get_history for its past month, then provide a detailed report:\n1. Current price and currency\n2. 24h price change (absolute and percentage)\n3. Monthly trend (high, low, average)\n4. Key factors that typically affect this commodity's price\n5. Who are the main consumers and producers?`,
        },
      },
    ],
  }),
);

server.prompt(
  "diesel-cost-analysis",
  "Compare diesel prices across US states for fleet cost planning",
  {},
  () => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "Use opa_get_diesel_by_state to get diesel prices for the top 5 trucking corridor states (TX, CA, FL, PA, IL). Compare prices and identify the cheapest and most expensive states. Calculate the cost difference for a 200-gallon fill-up between the cheapest and most expensive state.",
        },
      },
    ],
  }),
);

server.prompt(
  "supply-analysis",
  "Analyze oil supply fundamentals using production, rig counts, and storage data",
  {},
  () => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "Use opa_get_opec_production, opa_get_rig_counts, and opa_get_storage to analyze current oil supply fundamentals:\n1. OPEC production levels and recent changes\n2. US rig count trends\n3. Cushing and SPR inventory levels\n4. Overall supply outlook — bullish or bearish for prices?",
        },
      },
    ],
  }),
);

const DEFAULT_TOOL_CONFIGURATION = resolveToolConfiguration({
  argv: [],
  env: {},
});
applyToolConfiguration(server, DEFAULT_TOOL_CONFIGURATION);

// Smithery sandbox export for server scanning. Reset to the safe default for
// every caller unless a test/integration explicitly requests another scope.
export function createSandboxServer(configuration?: ToolConfiguration) {
  applyToolConfiguration(server, configuration ?? DEFAULT_TOOL_CONFIGURATION);
  return server;
}

interface PackageJsonMetadata {
  name: string;
  version: string;
  engines?: { node?: string };
  repository?: { url?: string };
}

interface GeneratedBuildMetadata {
  sourceCommit?: string;
  generatedAt?: string;
}

function loadCapabilityBuildMetadata(): CapabilityBuildMetadata {
  const packageJson = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as PackageJsonMetadata;
  let generated: GeneratedBuildMetadata = {};
  try {
    generated = JSON.parse(
      readFileSync(new URL("./build-metadata.json", import.meta.url), "utf8"),
    ) as GeneratedBuildMetadata;
  } catch {
    // Source imports do not have build metadata yet. The all-zero commit keeps
    // local inspection schema-valid without claiming a source revision.
  }

  return {
    name: packageJson.name,
    version: packageJson.version,
    minimumNodeVersion: packageJson.engines?.node || ">=20.19.0",
    repository:
      packageJson.repository?.url ||
      "https://github.com/OilpriceAPI/mcp-server",
    sourceCommit:
      generated.sourceCommit || "0000000000000000000000000000000000000000",
    generatedAt: generated.generatedAt || "1970-01-01T00:00:00.000Z",
  };
}

function hasFlag(argv: string[], flag: string): boolean {
  return argv.includes(flag);
}

function cliOption(argv: string[], name: string): string | undefined {
  const equalsPrefix = `${name}=`;
  const equals = argv.find((value) => value.startsWith(equalsPrefix));
  if (equals) return equals.slice(equalsPrefix.length);
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

function formatDoctor(report: DoctorReport): string {
  const lines = [`OilPriceAPI MCP doctor (${report.mode})`];
  for (const check of report.checks) {
    lines.push(`${check.status.toUpperCase()} ${check.id}: ${check.message}`);
    if (check.recovery) lines.push(`  Recovery: ${check.recovery}`);
  }
  if (report.account) {
    lines.push(`Plan: ${report.account.plan}`);
    const locked = Object.entries(report.account.features)
      .filter(([, enabled]) => !enabled)
      .map(([name]) => name)
      .sort();
    lines.push(
      locked.length > 0
        ? `Locked features: ${locked.join(", ")}`
        : "Locked features: none reported",
    );
  }
  lines.push(report.ok ? "Doctor result: PASS" : "Doctor result: FAIL");
  return lines.join("\n");
}

function directExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

function validateCliArguments(argv: string[]): void {
  const optionsWithValues = new Set([
    "--scope",
    "--profile",
    "--categories",
    "--config",
  ]);
  const standalone = new Set([
    "--version",
    "--list-tools",
    "--capabilities",
    "--json",
    "--demo",
    "doctor",
  ]);
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (
      standalone.has(value) ||
      [...optionsWithValues].some((name) => value.startsWith(`${name}=`))
    ) {
      continue;
    }
    if (optionsWithValues.has(value)) {
      const optionValue = argv[index + 1];
      if (!optionValue || optionValue.startsWith("--")) {
        throw new Error(`${value} requires a value.`);
      }
      index += 1;
      continue;
    }
    throw new Error(
      `Unknown argument '${value}'. Run --list-tools or doctor --demo for diagnostics.`,
    );
  }
}

// Main entry point
export async function main(argv = process.argv.slice(2)): Promise<void> {
  validateCliArguments(argv);
  const configuration = resolveToolConfiguration({ argv, env: process.env });
  const enabledTools = applyToolConfiguration(server, configuration);
  const metadata = loadCapabilityBuildMetadata();

  if (hasFlag(argv, "--version")) {
    process.stdout.write(`${metadata.name} ${metadata.version}\n`);
    return;
  }

  const configTarget = cliOption(argv, "--config");
  if (configTarget !== undefined) {
    if (!isClientConfigTarget(configTarget)) {
      throw new Error(
        `Unknown MCP client '${configTarget}'. Expected one of: ${Object.keys(CLIENT_CONFIG_TARGETS).join(", ")}.`,
      );
    }
    process.stdout.write(
      `${JSON.stringify(
        generateClientConfig({
          client: configTarget,
          scope: configuration.scope,
          profile: configuration.profile,
          ...(configuration.categoriesSource === "allowlist"
            ? { categories: configuration.categories }
            : {}),
          demo: hasFlag(argv, "--demo"),
        }),
        null,
        2,
      )}\n`,
    );
    return;
  }

  if (hasFlag(argv, "--capabilities")) {
    const manifest = buildCapabilityManifest(server, metadata);
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }

  if (hasFlag(argv, "--list-tools")) {
    const manifest = buildCapabilityManifest(server, metadata);
    const enabled = new Set(enabledTools);
    const tools = manifest.tools.filter((tool) => enabled.has(tool.name));
    if (hasFlag(argv, "--json")) {
      process.stdout.write(
        `${JSON.stringify(
          {
            scope: configuration.scope,
            profile: configuration.profile,
            categories: configuration.categories,
            tools,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(
        [
          `OilPriceAPI MCP tools (scope=${configuration.scope}, profile=${configuration.profile}, count=${tools.length})`,
          ...tools.map(
            (tool) =>
              `${tool.name}\t${tool.access}\t${tool.category}\t${tool.title}`,
          ),
        ].join("\n") + "\n",
      );
    }
    return;
  }

  if (argv.includes("doctor")) {
    const report = await runDoctor({
      baseUrl: API_BASE,
      apiKey: getApiKey(),
      demo: hasFlag(argv, "--demo"),
      entryPoint: fileURLToPath(import.meta.url),
    });
    process.stdout.write(
      hasFlag(argv, "--json")
        ? `${JSON.stringify(report, null, 2)}\n`
        : `${formatDoctor(report)}\n`,
    );
    if (!report.ok) process.exitCode = 1;
    return;
  }

  console.error(
    formatStartupInventory(
      configuration,
      enabledTools.length,
      getRegisteredToolEntries(server).length,
    ),
  );
  if (!getApiKey()) {
    // stderr only — stdout is the MCP protocol channel.
    console.error(
      "OilPriceAPI MCP: no OILPRICEAPI_KEY set — running in DEMO MODE. " +
        "Price tools serve a limited live commodity set from the keyless demo " +
        "endpoint; most other tools are limited. " +
        `Get a free API key for the broader account-enabled catalog: ${SIGNUP_URL}`,
    );
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`OilPriceAPI MCP Server v${MCP_VERSION} running on stdio`);
}

export function formatStartupInventory(
  configuration: ToolConfiguration,
  enabledCount: number,
  registeredCount: number,
): string {
  return `OilPriceAPI MCP: scope=${configuration.scope} profile=${configuration.profile} tools=${enabledCount}/${registeredCount}`;
}

if (directExecution()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown failure";
    const key = getApiKey();
    const redacted = key ? message.split(key).join("[REDACTED]") : message;
    console.error(`OilPriceAPI MCP failed: ${redacted}`);
    process.exitCode = 1;
  });
}
