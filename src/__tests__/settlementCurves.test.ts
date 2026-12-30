import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createSandboxServer,
  formatPrice,
  resolveCommodityCode,
} from "../index.js";
import { executeEnergyTool } from "../energyPlugin.js";

// UK NBP gas and Irish SEM baseload power expose only two routes:
//   GET /v1/futures/{slug}             whole settlement curve for one date
//   GET /v1/futures/{slug}/historical  one contract by trading date
// There is no /curve route and no last_price or contract_month field. NBP is in
// GBp (pence per therm), so a pound sign would overstate it 100x.

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

const server = createSandboxServer();
const tools = (
  server as unknown as {
    _registeredTools: Record<
      string,
      {
        inputSchema?: unknown;
        handler: (
          args: Record<string, unknown>,
          extra: Record<string, unknown>,
        ) => Promise<ToolResult>;
      }
    >;
  }
)._registeredTools;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");
const row = (
  contract: string,
  period: string,
  settlement: number,
  derived = false,
) => ({
  contract,
  period,
  delivery_start: "2027-01-01",
  delivery_end: "2027-01-31",
  settlement,
  derived,
});

const NBP = {
  name: "UK NBP Natural Gas Futures",
  source: "market_reporting",
  currency: "GBp",
  unit: "pence per therm",
  trade_date: "2026-12-23",
  stale: false,
  contracts: [
    row("2027-01", "month", 163.21),
    row("2027-02", "month", 162.4),
    row("2027-Q1", "quarter", 161.734, true),
  ],
};
const IRISH = {
  name: "Irish SEM Baseload Power Futures",
  source: "market_reporting",
  currency: "EUR",
  unit: "EUR per MWh",
  note: "Thinly traded. On days without trades the exchange may set the settlement from other price sources.",
  trade_date: "2026-12-23",
  stale: false,
  contracts: [
    row("2027-01", "month", 141.5),
    row("2027-Q1", "quarter", 138.2),
    row("2027", "year", 121.9),
  ],
};

function stubApi(body: unknown, status = 200) {
  vi.stubEnv("OILPRICEAPI_KEY", "test-key-123");
  const spy = vi.fn().mockResolvedValue({
    ok: status < 400,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}
const urlOf = (spy: ReturnType<typeof vi.fn>) =>
  new URL(String(spy.mock.calls[0][0]));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("opa_get_futures_curve for settlement-curve families", () => {
  it.each([
    ["nbp-gas", "nbp-gas", NBP],
    ["NBP", "nbp-gas", NBP],
    ["irish-power", "irish-power", IRISH],
    ["ISEM", "irish-power", IRISH],
  ])("%s uses the base route, never /curve", async (contract, slug, body) => {
    const spy = stubApi(body);
    const result = await tools.opa_get_futures_curve.handler({ contract }, {});
    expect(result.isError).toBeUndefined();
    expect(urlOf(spy).pathname).toBe(`/v1/futures/${slug}`);
    expect(urlOf(spy).search).toBe("");
  });

  it("renders NBP in pence per therm and marks derived averages", async () => {
    const spy = stubApi(NBP);
    const body = text(
      await tools.opa_get_futures_curve.handler(
        { contract: "nbp-gas", date: "2026-12-23" },
        {},
      ),
    );
    expect(urlOf(spy).searchParams.get("date")).toBe("2026-12-23");
    expect(body).toContain("pence per therm");
    expect(body).toContain("2026-12-23");
    expect(body).toMatch(/\| 2027-01 \| month \|.*\| 163\.21 \| no \|/);
    expect(body).toMatch(/\| 2027-Q1 \| quarter \|.*\| 161\.734 \| yes \|/);
    expect(body).toContain("day-weighted averages");
    expect(body).not.toMatch(/[£$€]/);
    expect(body).not.toMatch(/contango|backwardation|undefined|real-time/i);
  });

  it("renders Irish power in EUR per MWh with the thin-trading note", async () => {
    stubApi(IRISH);
    const body = text(
      await tools.opa_get_futures_curve.handler(
        { contract: "irish-power" },
        {},
      ),
    );
    expect(body).toContain("EUR per MWh");
    expect(body).toContain("Thinly traded");
    expect(body).toMatch(/\| 2027 \| year \|.*\| 121\.9 \| no \|/);
    expect(body).not.toContain("day-weighted averages");
  });

  it("says when the newest curve is stale", async () => {
    stubApi({ ...NBP, stale: true });
    expect(
      text(
        await tools.opa_get_futures_curve.handler({ contract: "nbp-gas" }, {}),
      ),
    ).toMatch(/stale/i);
  });

  it("refuses date for families whose route ignores it, before any call", async () => {
    const spy = stubApi(NBP);
    const result = await tools.opa_get_futures_curve.handler(
      { contract: "brent", date: "2026-12-23" },
      {},
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("nbp-gas");
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses an impossible date before any call", async () => {
    const spy = stubApi(NBP);
    const result = await tools.opa_get_futures_curve.handler(
      { contract: "nbp-gas", date: "2026-02-31" },
      {},
    );
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it("a date without settlements (404) is an error, not an empty curve", async () => {
    stubApi(
      {
        error: {
          code: "DATA_NOT_AVAILABLE",
          message: "No nbp-gas settlements for 2026-12-25.",
        },
      },
      404,
    );
    const result = await tools.opa_get_futures_curve.handler(
      { contract: "nbp-gas", date: "2026-12-25" },
      {},
    );
    expect(result.isError).toBe(true);
  });
});

describe("opa_get_futures for settlement-curve families", () => {
  it("returns the nearest listed month from settlement, not last_price", async () => {
    const spy = stubApi(NBP);
    const body = text(
      await tools.opa_get_futures.handler({ contract: "NBP" }, {}),
    );
    expect(urlOf(spy).pathname).toBe("/v1/futures/nbp-gas");
    expect(body).toContain("2027-01");
    expect(body).toContain("163.21 pence per therm");
    expect(body).not.toMatch(/[£$€]|undefined|NaN/);
  });
});

describe("opa_get_futures_history for settlement-curve families", () => {
  const history = {
    name: NBP.name,
    source: NBP.source,
    currency: "GBp",
    unit: "pence per therm",
    contract: "2027-Q1",
    period: "quarter",
    derived: true,
    start_date: "2026-12-01",
    end_date: "2026-12-23",
    count: 2,
    settlements: [
      { trade_date: "2026-12-22", settlement: 160.1 },
      { trade_date: "2026-12-23", settlement: 161.734 },
    ],
  };
  const call = (args: Record<string, unknown>) =>
    tools.opa_get_futures_history.handler(
      { from: "2025-12-01", to: "2025-12-23", ...args },
      {},
    );

  it("sends contract/start_date/end_date and renders settlements", async () => {
    const spy = stubApi(history);
    const result = await call({
      contract: "nbp-gas",
      contract_month: "2027-Q1",
    });
    const url = urlOf(spy);
    expect(url.pathname).toBe("/v1/futures/nbp-gas/historical");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      contract: "2027-Q1",
      start_date: "2025-12-01",
      end_date: "2025-12-23",
    });
    const body = text(result);
    expect(body).toContain("pence per therm");
    expect(body).toContain("| 2026-12-23 | 161.734 |");
    expect(body).toContain("day-weighted averages");
    expect(body).not.toMatch(/[£$€]/);
  });

  it("allows the API's 1830-day window for these families", async () => {
    const spy = stubApi(history);
    const result = await call({
      contract: "nbp-gas",
      contract_month: "2027-01",
      from: "2021-12-20",
    });
    expect(result.isError).toBeUndefined();
    expect(spy).toHaveBeenCalledOnce();
  });

  it("caps the rendered rows and says so", async () => {
    const settlements = Array.from({ length: 401 }, (_, i) => ({
      trade_date: `row-${i}`,
      settlement: i,
    }));
    stubApi({ ...history, count: 401, settlements });
    const body = text(
      await call({ contract: "nbp-gas", contract_month: "2027-Q1" }),
    );
    expect(body.split("\n").filter((l) => l.startsWith("| row-"))).toHaveLength(
      400,
    );
    expect(body).toContain("| row-400 |");
    expect(body).toMatch(/Partial answer/);
  });

  it.each([
    ["no contract", { contract: "nbp-gas" }, /contract_month/],
    [
      "an Irish season",
      { contract: "irish-power", contract_month: "2027-summer" },
      /no seasons/i,
    ],
    [
      "a non-daily interval",
      { contract: "nbp-gas", contract_month: "2027", interval: "weekly" },
      /daily/,
    ],
    [
      "a quarter on Brent",
      { contract: "brent", contract_month: "2027-Q1" },
      /YYYY-MM/,
    ],
    [
      "more than 1830 days",
      { contract: "nbp-gas", contract_month: "2027", from: "2019-01-01" },
      /1830/,
    ],
  ])("refuses %s before any network call", async (_label, args, message) => {
    const spy = stubApi(history);
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(message);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("energy_futures_curve for settlement-curve families", () => {
  const run = async (body: unknown, args: Record<string, unknown>) => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const result = await executeEnergyTool("energy_futures_curve", args, {
      key: "credential",
      fetchImpl,
    });
    return {
      fetchImpl,
      isError: result.isError,
      data: result.structuredContent as any,
    };
  };

  it("uses the base route and preserves settlement, period and derived", async () => {
    const { fetchImpl, isError, data } = await run(NBP, {
      instrument: "nbp-gas",
    });
    expect(isError).toBeUndefined();
    expect(new URL(String(fetchImpl.mock.calls[0][0])).pathname).toBe(
      "/v1/futures/nbp-gas",
    );
    expect(data).toMatchObject({
      currency: "GBp",
      unit: "pence per therm",
      trade_date: "2026-12-23",
      quote_basis: { currency: "GBp", unit: "therm" },
    });
    expect(data.contracts[2]).toMatchObject({
      contract: "2027-Q1",
      period: "quarter",
      settlement: 161.734,
      derived: true,
      availability: "available",
    });
    expect(data.curve_summary).toBeUndefined();
  });

  it("filters by period so quarters are reachable under the row limit", async () => {
    const { data } = await run(IRISH, {
      instrument: "irish-power",
      period: "quarter",
    });
    expect(data.contracts.map((c: any) => c.contract)).toEqual(["2027-Q1"]);
    expect(data.series_note).toMatch(/thinly traded/i);
  });

  it("does not count a contract without a numeric settlement as usable", async () => {
    const { data, isError } = await run(
      { ...NBP, contracts: [{ ...NBP.contracts[0], settlement: null }] },
      { instrument: "nbp-gas" },
    );
    expect(data.contracts[0]).toMatchObject({
      settlement: null,
      availability: "unavailable",
    });
    expect(isError).toBe(true);
  });

  it("rejects a period filter on families that have only months", async () => {
    const { fetchImpl, data } = await run(NBP, {
      instrument: "brent",
      period: "quarter",
    });
    expect(data.outcome).toBe("invalid_argument");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("NBP day-ahead price", () => {
  it.each(["nbp day ahead", "NBP day-ahead", "nbp day ahead gas price"])(
    "resolves %s to the day-ahead code",
    (input) => {
      expect(resolveCommodityCode(input)).toBe(
        "NATURAL_GAS_NBP_DAY_AHEAD_GBP",
      );
    },
  );

  it.each(["day ahead", "day-ahead", "day", "ahead"])(
    "does not guess NBP from a bare %s",
    (input) => {
      expect(resolveCommodityCode(input)).toBeNull();
    },
  );

  it("still resolves the first hub named when two are compared", () => {
    expect(resolveCommodityCode("ttf vs nbp")).toBe("DUTCH_TTF_EUR");
  });

  it("leaves the existing gas names alone", () => {
    expect(resolveCommodityCode("natural gas")).toBe("NATURAL_GAS_USD");
    expect(resolveCommodityCode("uk gas")).toBe("NATURAL_GAS_GBP");
  });

  it("never answers an NBP question with Henry Hub", () => {
    for (const input of ["nbp", "nbp gas", "nbp gas price"]) {
      expect(resolveCommodityCode(input)).toBe("NATURAL_GAS_GBP");
    }
  });

  it("is shown in pence per therm, not pounds", () => {
    const body = formatPrice({
      code: "NATURAL_GAS_NBP_DAY_AHEAD_GBP",
      price: 98.4,
      currency: "GBp",
    });
    expect(body).toContain("NBP");
    expect(body).toContain("therm");
    expect(body).not.toContain("£");
  });
});
