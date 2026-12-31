import { createServer } from "node:http";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  executeEnergyTool,
  DemoCache,
  publicFields,
  observation,
} from "../energyPlugin.js";
import { getApiKey } from "../index.js";
import { withRequestCredential } from "../requestCredential.js";

const quote = {
  code: "BRENT_CRUDE_USD",
  name: "Brent Front-Month Futures",
  price: 98.33,
  currency: "USD",
  updated_at: "2026-10-01T07:05:49Z",
  source: "OilPriceAPI",
};
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status });
const body = (result: Awaited<ReturnType<typeof executeEnergyTool>>) =>
  result.structuredContent as any;
afterEach(() => vi.restoreAllMocks());
describe("public energy facade", () => {
  it("cancels an upstream that stalls after opening its response body", async () => {
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"status":');
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const port = (upstream.address() as { port: number }).port;
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(), 100);
    try {
      const data = body(
        await executeEnergyTool(
          "energy_get_price",
          { benchmark: quote.code },
          {
            key: "credential",
            signal: cancel.signal,
            fetchImpl: (_url, init) => fetch(`http://127.0.0.1:${port}`, init),
          },
        ),
      );
      expect(data.outcome).toBe("upstream_error");
    } finally {
      clearTimeout(timer);
      await new Promise<void>((resolve) => {
        // Stop accepting connections before terminating sockets; Undici may
        // otherwise reconnect between closeAllConnections() and close().
        upstream.close(() => resolve());
        upstream.closeAllConnections();
      });
    }
  });
  it("stops at once when cancelled before the upstream sends headers (#172)", async () => {
    // A fetch that never answers until its signal aborts. Before the fix the
    // abort was rewrapped as a plain transport error, so requestApi retried
    // with 1 s + 2 s + 4 s backoff on a call nobody was waiting for.
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const fail = () =>
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
          if (signal?.aborted) return fail();
          signal?.addEventListener("abort", fail, { once: true });
        }),
    );
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(), 20);
    const started = Date.now();
    try {
      const data = body(
        await executeEnergyTool(
          "energy_get_price",
          { benchmark: quote.code },
          { key: "credential", signal: cancel.signal, fetchImpl },
        ),
      );
      expect(data.outcome).toBe("upstream_error");
      expect(Date.now() - started).toBeLessThan(900);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      clearTimeout(timer);
    }
  });
  it("does not count malformed futures contracts as usable data", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        contracts: [{ contract_month: "2026-11", settlement_price: null }],
      }),
    );
    const data = await executeEnergyTool(
      "energy_futures_curve",
      { instrument: "brent" },
      { key: "credential", fetchImpl },
    );
    expect(data.isError).toBe(true);
    expect((data.structuredContent as any).contracts[0]).toMatchObject({
      availability: "unavailable",
      settlement_price: null,
    });
  });

  it("redacts a credential reflected in an otherwise allowed market field", async () => {
    const key = "caller-key-value-1234";
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        response({ status: "success", data: { ...quote, name: key } }),
      );
    const data = await executeEnergyTool(
      "energy_get_price",
      { benchmark: quote.code },
      { key, fetchImpl },
    );
    expect(JSON.stringify(data)).not.toContain(key);
  });
  it("returns only the requested geography without inventing a report period or delta", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        status: "success",
        data: {
          rig_counts: { US_RIG_COUNT: 540, CANADA_RIG_COUNT: 123 },
          last_updated: "2026-10-01",
          deltas: { rig_counts: 25 },
        },
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_drilling",
        { geography: "US" },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data).toMatchObject({
      geography: "US",
      count: 540,
      unit: "rigs",
      report_period: null,
      updated_at: "2026-10-01",
      prior_report_change: null,
    });
  });

  it("preserves demo dataset identity without inventing observation time", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        response({ status: "success", data: { prices: [quote] } }),
      );
    const data = body(
      await executeEnergyTool(
        "energy_get_price",
        { benchmark: quote.code },
        { fetchImpl },
      ),
    );
    expect(data.observations[0]).toMatchObject({
      price: 98.33,
      currency: "USD",
      unit: "barrel",
      dataset_context: quote.name,
      source_timestamp: null,
      updated_at: quote.updated_at,
    });
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });
  it("marks absent comparison rows unavailable instead of zero", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        response({ status: "success", data: { prices: [quote] } }),
      );
    const data = body(
      await executeEnergyTool(
        "energy_compare",
        { benchmarks: [quote.code, "WTI_USD"] },
        { fetchImpl },
      ),
    );
    expect(data.observations[1]).toMatchObject({
      availability: "unavailable",
      price: null,
    });
    expect(data.observations[0].price).toBe(98.33);
  });
  it.each([
    ["energy_compare", { benchmarks: Array(6).fill(quote.code) }],
    ["energy_compare", { benchmarks: [quote.code, quote.code] }],
    ["energy_history", { benchmark: quote.code, days: 31 }],
    ["energy_history", { benchmark: quote.code, limit: 101 }],
    ["energy_history", { benchmark: quote.code, page: 2 }],
    [
      "energy_marine_fuels",
      { ports: ["NLRTM", "SGSIN", "USHOU", "AEFJR", "GBLON"], grade: "VLSFO" },
    ],
    ["energy_marine_fuels", { ports: ["UNKNOWN"], grade: "VLSFO" }],
    ["energy_get_price", { benchmark: "GOLD_USD" }],
  ] as const)("rejects invalid/bulk inputs %s", async (tool, args) => {
    const fetchImpl = vi.fn();
    expect(
      body(await executeEnergyTool(tool, args, { fetchImpl })).outcome,
    ).toBe("invalid_argument");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([
    "energy_history",
    "energy_futures_curve",
    "energy_marine_fuels",
    "energy_drilling",
  ] as const)("gates anonymous %s without calling upstream", async (tool) => {
    const args = {
      energy_history: { benchmark: quote.code },
      energy_futures_curve: { instrument: "natural-gas" },
      energy_marine_fuels: { ports: ["NLRTM"], grade: "VLSFO" },
      energy_drilling: { geography: "Permian" },
    }[tool];
    const fetchImpl = vi.fn();
    const result = await executeEnergyTool(tool, args, {
      fetchImpl,
      resourceUrl: "https://plugin.example/mcp",
    });
    expect(body(result)).toMatchObject({
      outcome: "entitlement",
      website_url: "https://www.oilpriceapi.com/",
    });
    expect(result).not.toHaveProperty("_meta.mcp/www_authenticate");
    expect(body(result).handoff_url).toMatch(
      /^https:\/\/plugin\.example\/handoff\//,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([401, 402, 403, 404, 500])(
    "fails closed on upstream %s without exposing messages or secrets",
    async (status) => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(
          response(
            { error: "opa_abcdefghijklmnop secret=raw", internal_id: 900 },
            status,
          ),
        );
      const result = await executeEnergyTool(
        "energy_get_price",
        { benchmark: quote.code },
        { key: "caller-credential-one", fetchImpl },
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("abcdefghijklmnop");
      expect(JSON.stringify(result)).not.toContain("caller-credential-one");
    },
  );
  it("reports explicit upstream 429 without an upgrade claim", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response('{"error":"slow down"}', {
        status: 429,
        headers: { "Retry-After": "120" },
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_get_price",
        { benchmark: quote.code },
        { fetchImpl },
      ),
    );
    expect(data.outcome).toBe("rate_limit");
    expect(data.message).not.toContain("upgrade");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("rejects a wrong-code successful response", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        response({ status: "success", data: { ...quote, code: "WTI_USD" } }),
      );
    const data = body(
      await executeEnergyTool(
        "energy_get_price",
        { benchmark: quote.code },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.observations[0]).toMatchObject({
      availability: "unavailable",
      price: null,
    });
  });
  it("preserves authenticated freshness and source fields", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        status: "success",
        data: {
          ...quote,
          unit: "bbl",
          as_of: "2026-09-30T18:00:00Z",
          stale: true,
          freshness: {
            status: "stale",
            source_observed_at: "2026-09-30T18:00:00Z",
          },
        },
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_get_price",
        { benchmark: quote.code },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.observations[0]).toMatchObject({
      source_timestamp: "2026-09-30T18:00:00Z",
      stale: true,
      unit: "bbl",
      freshness: { status: "stale" },
    });
  });
  it("caps history at one bounded daily page", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        status: "success",
        data: {
          prices: Array(50).fill({
            ...quote,
            // Inside the 30-day window regardless of the run date.
            as_of: new Date(Date.now() - 10 * 86_400_000)
              .toISOString()
              .slice(0, 10),
          }),
        },
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_history",
        { benchmark: quote.code, days: 30, limit: 3 },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.observations).toHaveLength(3);
    expect(fetchImpl.mock.calls[0][0]).toContain(
      "interval=1d&per_page=3&page=1",
    );
  });
  it("rejects history outside the requested window even when upstream ignores filters", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        status: "success",
        data: {
          prices: [
            { ...quote, as_of: "2020-01-01" },
            { ...quote, as_of: "2099-01-01" },
            { ...quote, as_of: "not-a-date" },
            { ...quote },
          ],
        },
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_history",
        { benchmark: quote.code, days: 1 },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.observations).toEqual([]);
    expect(data.window_start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
  it("rejects a successful futures response for a different instrument", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        instrument: "wti",
        contracts: [{ contract_month: "2026-11", settlement_price: 42 }],
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_futures_curve",
        { instrument: "brent" },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.outcome).toBe("unavailable");
  });
  it("preserves futures contract semantics and non-USD basis", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        analysis_date: "2026-10-01",
        contracts: [
          {
            contract_month: "2026-11",
            settlement_price: 42,
            trading_date: "2026-09-30",
            months_to_expiry: 1,
          },
        ],
        internal_id: "private",
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_futures_curve",
        { instrument: "ttf-gas" },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.quote_basis).toEqual({ currency: "EUR", unit: "MWh" });
    expect(data.contracts[0]).toMatchObject({
      contract_month: "2026-11",
      trading_date: "2026-09-30",
      months_to_expiry: 1,
    });
    expect(data.internal_id).toBeUndefined();
  });
  it("preserves exact marine port/grade and never substitutes", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        status: "success",
        data: {
          prices: [
            {
              port_code: "NLRTM",
              port_name: "Rotterdam",
              fuels: [
                {
                  fuel_type: "VLSFO",
                  price: 612,
                  currency: "USD",
                  unit: "tonne",
                  as_of: "2026-09-30",
                  stale: true,
                },
                { fuel_type: "MGO_05S", price: 900 },
              ],
            },
          ],
        },
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_marine_fuels",
        { ports: ["NLRTM", "SGSIN"], grade: "VLSFO" },
        { key: "credential", fetchImpl },
      ),
    );
    // #146: the canonical path, not the deprecated /v1/marine-fuels alias.
    expect(new URL(String(fetchImpl.mock.calls[0][0])).pathname).toBe(
      "/v1/prices/marine-fuels/latest",
    );
    expect(data.quotes[0]).toMatchObject({
      port: "NLRTM",
      grade: "VLSFO",
      price: 612,
      source_timestamp: "2026-09-30",
      stale: true,
    });
    expect(data.quotes[1]).toMatchObject({
      port: "SGSIN",
      grade: "VLSFO",
      price: null,
      availability: "unavailable",
    });
  });
  it("never substitutes national counts for Permian", async () => {
    const fetchImpl = vi.fn();
    expect(
      body(
        await executeEnergyTool(
          "energy_drilling",
          { geography: "Permian" },
          { key: "credential", fetchImpl },
        ),
      ).outcome,
    ).toBe("unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("isolates concurrent callers and explicit anonymous context from environment", async () => {
    vi.stubEnv("OILPRICEAPI_KEY", "server-secret");
    try {
      expect(getApiKey()).toBe("server-secret");
      const values = await Promise.all([
        withRequestCredential("one", async () => {
          await new Promise((r) => setTimeout(r, 5));
          return getApiKey();
        }),
        withRequestCredential("two", async () => {
          await Promise.resolve();
          return getApiKey();
        }),
        withRequestCredential(undefined, async () => getApiKey()),
      ]);
      expect(values).toEqual(["one", "two", undefined]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("coalesces concurrent demo requests and caches within disclosed interval", async () => {
    const cache = new DemoCache();
    const load = vi.fn().mockResolvedValue({ prices: [quote] });
    await Promise.all([cache.get(load), cache.get(load)]);
    await cache.get(load);
    expect(load).toHaveBeenCalledTimes(1);
  });
  it("does not cache upstream failure as data", async () => {
    const cache = new DemoCache();
    await expect(
      cache.get(async () => {
        throw Error("offline");
      }),
    ).rejects.toThrow();
    const load = vi.fn().mockResolvedValue({});
    await cache.get(load);
    expect(load).toHaveBeenCalledTimes(1);
  });
  it("emits operational telemetry only and survives analytics failure", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        response({ status: "success", data: { prices: [quote] } }),
      );
    const writeEvent = vi.fn().mockImplementation(() => {
      throw Error("analytics down");
    });
    const data = body(
      await executeEnergyTool(
        "energy_get_price",
        { benchmark: quote.code },
        { fetchImpl, writeEvent },
      ),
    );
    expect(data.availability).toBe("available");
    // Keyless demo request is attributed to MCP (oilpriceapi-api#9388).
    const demoUrl = new URL(String(fetchImpl.mock.calls[0][0]));
    expect(demoUrl.pathname).toBe("/v1/demo/prices");
    expect(demoUrl.searchParams.get("client")).toBe("mcp");
    expect(writeEvent.mock.calls[0][0]).toMatchObject({
      event: "plugin_tool_call",
      tool: "energy_get_price",
      access: "demo",
      result_count: 1,
    });
    expect(JSON.stringify(writeEvent.mock.calls)).not.toContain(quote.name);
  });
  it("excludes private identifiers and treats invalid values as unavailable", () => {
    expect(
      publicFields({
        price: 5,
        api_key: "key",
        id: 123,
        metadata: { email: "private" },
        source: "secret=key",
      }),
    ).toEqual({ price: 5 });
    expect(observation({ price: null, currency: "USD" })).toMatchObject({
      price: null,
      availability: "unavailable",
    });
    expect(observation({ price: 0, currency: "USD" })).toMatchObject({
      price: 0,
      availability: "available",
    });
  });
});

describe("catalog lookup", () => {
  const catalog = {
    status: "success",
    data: {
      commodities: [
        {
          code: "NATURAL_GAS_USD",
          name: "Henry Hub Natural Gas",
          category: "natural_gas",
          unit: "MMBtu",
          currency: "USD",
          update_frequency: "daily",
          has_data: true,
          api_key: "should-not-leak",
        },
        {
          code: "NATURAL_GAS_WAHA",
          name: "Waha Natural Gas",
          category: "natural_gas",
          unit: "MMBtu",
          currency: "USD",
          update_frequency: "daily",
          has_data: true,
        },
        {
          code: "US_RIG_COUNT",
          name: "US Rig Count",
          category: "drilling_intelligence",
          description: "Weekly active drilling rig count",
          unit: "rigs",
          currency: "COUNT",
        },
      ],
    },
  };
  it("finds Waha by name and returns only listed fields", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(catalog));
    const data = body(
      await executeEnergyTool(
        "energy_search_catalog",
        { query: "waha" },
        { key: "catalog-key-1", fetchImpl },
      ),
    );
    expect(data.matches).toEqual([
      {
        code: "NATURAL_GAS_WAHA",
        name: "Waha Natural Gas",
        category: "natural_gas",
        unit: "MMBtu",
        currency: "USD",
        update_frequency: "daily",
        has_data: true,
      },
    ]);
    expect(data.catalog_size).toBe(3);
    expect(JSON.stringify(data)).not.toContain("should-not-leak");
    expect(String(fetchImpl.mock.calls[0][0])).toContain("/v1/commodities");
  });
  it("ranks an exact code first and requires every token", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(catalog));
    const exact = body(
      await executeEnergyTool(
        "energy_search_catalog",
        { query: "natural gas usd" },
        { key: "catalog-key-2", fetchImpl },
      ),
    );
    expect(exact.matches[0].code).toBe("NATURAL_GAS_USD");
    const none = body(
      await executeEnergyTool(
        "energy_search_catalog",
        { query: "waha rigs" },
        { key: "catalog-key-2", fetchImpl },
      ),
    );
    expect(none.matches).toEqual([]);
    // Second search for the same credential is served from cache.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("rejects injection-shaped queries and codes before any request", async () => {
    const fetchImpl = vi.fn();
    for (const [tool, args] of [
      ["energy_search_catalog", { query: "a" }],
      ["energy_search_catalog", { query: "<script>" }],
      ["energy_get_latest", { code: "WTI_USD&by_code=X" }],
      ["energy_get_latest", { code: "wti_usd" }],
    ] as const) {
      const data = body(
        await executeEnergyTool(tool, args, {
          key: "k-123456789012345",
          fetchImpl,
        }),
      );
      expect(data.outcome).toBe("invalid_argument");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("reads the latest price for an exact code and refuses a wrong-code reply", async () => {
    const waha = {
      code: "NATURAL_GAS_WAHA",
      name: "Waha Natural Gas",
      price: 1.67,
      currency: "USD",
      unit: "MMBtu",
      created_at: "2026-10-02T20:30:31Z",
    };
    const ok = body(
      await executeEnergyTool(
        "energy_get_latest",
        { code: "NATURAL_GAS_WAHA" },
        {
          key: "latest-key-1",
          fetchImpl: vi
            .fn()
            .mockResolvedValue(response({ status: "success", data: waha })),
        },
      ),
    );
    expect(ok.observations[0]).toMatchObject({
      code: "NATURAL_GAS_WAHA",
      availability: "available",
      price: 1.67,
      unit: "MMBtu",
    });
    const wrong = await executeEnergyTool(
      "energy_get_latest",
      { code: "NATURAL_GAS_WAHA" },
      {
        key: "latest-key-1",
        fetchImpl: vi
          .fn()
          .mockResolvedValue(
            response({ status: "success", data: { ...waha, code: "WTI_USD" } }),
          ),
      },
    );
    expect(wrong.isError).toBe(true);
    expect(body(wrong).observations[0]).toMatchObject({
      availability: "unavailable",
      price: null,
    });
  });
  it("searches the demo catalog anonymously without requiring an API key (#206)", async () => {
    const groupedCatalog = {
      status: "success",
      data: {
        commodities: {
          gas: [
            {
              code: "NATURAL_GAS_WAHA",
              name: "WAHA Natural Gas Hub",
              category: "gas",
              unit: "mmbtu",
              currency: "USD",
              update_frequency: "weekday",
            },
          ],
          crude: [
            {
              code: "WTI_USD",
              name: "WTI Crude Oil",
              category: "crude",
              unit: "barrel",
              currency: "USD",
              update_frequency: "daily",
            },
          ],
        },
      },
    };
    const fetchImpl = vi.fn().mockResolvedValue(response(groupedCatalog));
    const data = body(
      await executeEnergyTool(
        "energy_search_catalog",
        { query: "waha" },
        { fetchImpl },
      ),
    );
    expect(data.access).toBe("demo");
    expect(data.catalog_size).toBe(2);
    expect(data.matches).toEqual([
      {
        code: "NATURAL_GAS_WAHA",
        name: "WAHA Natural Gas Hub",
        category: "gas",
        unit: "mmbtu",
        currency: "USD",
        update_frequency: "weekday",
        has_data: null,
      },
    ]);
    const url = new URL(String(fetchImpl.mock.calls[0][0]));
    expect(url.pathname).toBe("/v1/demo/commodities");
    expect(url.searchParams.get("client")).toBe("mcp");
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });
  it("gates anonymous energy_get_latest without calling upstream", async () => {
    const fetchImpl = vi.fn();
    const data = body(
      await executeEnergyTool(
        "energy_get_latest",
        { code: "NATURAL_GAS_WAHA" },
        { fetchImpl },
      ),
    );
    expect(data.outcome).toBe("entitlement");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("agentic v0.2 hosted tools and 2026 MCP primitives", () => {
  it("returns reviewed product facts without requiring a key", async () => {
    const data = body(await executeEnergyTool("energy_product_facts", {}, {}));
    expect(data).toMatchObject({
      dataset: "product_facts",
      access: "demo",
      availability: "available",
      website_url: "https://www.oilpriceapi.com/",
    });
    expect(data.facts).toBeTruthy();
  });

  it("supports arbitrary catalog codes and server-computed summaries in energy_history", async () => {
    const recent = new Date(Date.now() - 2 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const recent2 = new Date(Date.now() - 86_400_000)
      .toISOString()
      .slice(0, 10);
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        status: "success",
        data: {
          prices: [
            { code: "NATURAL_GAS_WAHA", price: 2.0, currency: "USD", as_of: recent },
            { code: "NATURAL_GAS_WAHA", price: 2.5, currency: "USD", as_of: recent2 },
          ],
        },
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_history",
        { benchmark: "NATURAL_GAS_WAHA", days: 14 },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.benchmark).toBe("NATURAL_GAS_WAHA");
    expect(data.summary).toEqual({
      valid_count: 2,
      first_price: 2,
      last_price: 2.5,
      min_price: 2,
      max_price: 2.5,
      change: 0.5,
      pct_change: 25,
    });
  });

  it("computes contango/backwardation summary in energy_futures_curve", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response({
        analysis_date: "2026-11-30",
        contracts: [
          { contract_month: "2027-01", settlement_price: 70.0 },
          { contract_month: "2027-06", settlement_price: 73.5 },
        ],
      }),
    );
    const data = body(
      await executeEnergyTool(
        "energy_futures_curve",
        { instrument: "eua-carbon" },
        { key: "credential", fetchImpl },
      ),
    );
    expect(data.curve_summary).toEqual({
      valid_contracts: 2,
      front_month: "2027-01",
      front_price: 70,
      back_month: "2027-06",
      back_price: 73.5,
      front_to_back_spread: 3.5,
      structure: "contango",
    });
  });

  it("serves carrier fuel surcharge schedules and market briefs", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          status: "success",
          data: {
            carrier: "odfl",
            carrier_name: "Old Dominion Freight Line",
            surcharge_percent: 29.5,
            effective_date: "2026-11-25",
            doe_diesel_price: 3.62,
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          status: "success",
          data: {
            narrative: "Brent steady.",
            prices: [{ code: "BRENT_CRUDE_USD", price: 72.4, currency: "USD" }],
          },
        }),
      );
    const surcharge = body(
      await executeEnergyTool(
        "energy_fuel_surcharge",
        { operation: "rates", carrier: "old dominion" },
        { key: "credential", fetchImpl },
      ),
    );
    expect(surcharge).toMatchObject({
      dataset: "fuel_surcharge_rates",
      carrier: "odfl",
      surcharge_percent: 29.5,
    });
    const brief = body(
      await executeEnergyTool(
        "energy_market_brief",
        { codes: ["BRENT_CRUDE_USD"] },
        { key: "credential", fetchImpl },
      ),
    );
    expect(brief).toMatchObject({
      dataset: "market_brief",
      narrative: "Brent steady.",
    });
    expect(brief.observations[0].price).toBe(72.4);
  });

  it("enforces energy:write scope on alert mutations and emits URL-mode elicitation on 402/403", async () => {
    const denied = await executeEnergyTool(
      "energy_manage_alerts",
      {
        action: "create",
        name: "Brent > 85",
        commodity_code: "BRENT_CRUDE_USD",
        condition_operator: "greater_than",
        condition_value: 85,
      },
      {
        key: "credential",
        scopes: ["energy:read"],
        resourceUrl: "https://mcp.oilpriceapi.com/mcp",
      },
    );
    expect(denied.isError).toBe(true);
    expect(body(denied).outcome).toBe("insufficient_scope");
    expect((denied as any)._meta?.["mcp/www_authenticate"]?.[0]).toContain(
      'error="insufficient_scope"',
    );

    const gatedFetch = vi.fn().mockResolvedValue(
      response(
        {
          error: "futures_data_required",
          upgrade_url:
            "https://www.oilpriceapi.com/plans/agent?utm_source=mcp&utm_medium=403",
        },
        403,
      ),
    );
    const gated = await executeEnergyTool(
      "energy_futures_curve",
      { instrument: "brent" },
      { key: "credential", fetchImpl: gatedFetch },
    );
    expect(gated.isError).toBe(true);
    expect(body(gated).upgrade_url).toBe(
      "https://www.oilpriceapi.com/plans/agent?utm_source=mcp&utm_medium=403",
    );
    expect((gated as any)._meta?.["mcp/elicitation"]).toMatchObject({
      mode: "url",
      url: "https://www.oilpriceapi.com/plans/agent?utm_source=mcp&utm_medium=403",
    });
  });

  it("emits JSON Schema patterns compatible with non-Unicode ECMA-262 / RE2 validators across all hosted tools", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import(
      "@modelcontextprotocol/sdk/inMemory.js"
    );
    const { createEnergyServer } = await import("../energyPlugin.js");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = createEnergyServer();
    const client = new Client({ name: "schema-test", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const { tools } = await client.listTools();
      const collectPatterns = (node: unknown, out: string[] = []): string[] => {
        if (!node || typeof node !== "object") return out;
        if (typeof (node as Record<string, unknown>).pattern === "string") {
          out.push((node as Record<string, unknown>).pattern as string);
        }
        for (const value of Object.values(node as Record<string, unknown>)) {
          collectPatterns(value, out);
        }
        return out;
      };
      const allPatterns: string[] = [];
      for (const tool of tools) {
        const patterns = collectPatterns(tool.inputSchema);
        for (const p of patterns) {
          allPatterns.push(p);
          expect(p).not.toContain("\\p{");
          expect(() => new RegExp(p)).not.toThrow();
        }
      }
      expect(allPatterns.length).toBeGreaterThan(0);
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("source-timestamped energy market data");
      expect(instructions).not.toMatch(/web search|upgrade link|clickable source link/i);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
