import { createHmac } from "node:crypto";
import { createServer as createProbeServer } from "node:http";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createDemoProxyFetch,
  MCP_DEMO_PROXY_SIGNATURE_HEADER,
  MCP_DEMO_PROXY_TIMESTAMP_HEADER,
  signDemoProxyRequest,
} from "../demoProxyAuth.js";
import { createRemoteServer } from "../remote.js";

const SECRET = "shared-mcp-bridge-secret-32-bytes";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("demoProxyAuth (oilpriceapi-api#12475)", () => {
  it("computes the exact canonical v1 HMAC-SHA256 payload expected by V1::DemoController", () => {
    const ts = "1797770500";
    const expected = createHmac("sha256", SECRET)
      .update("v1\nmcp-demo\nGET\n/v1/demo/prices\n1797770500")
      .digest("hex");
    expect(signDemoProxyRequest(SECRET, "get", "/v1/demo/prices", ts)).toBe(
      expected,
    );
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  it("signs keyless /v1/demo/* fetches to api.oilpriceapi.com excluding query string from signed path", async () => {
    const baseFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ status: "success", data: { prices: [] } })),
    );
    const wrapped = createDemoProxyFetch(baseFetch, {
      secret: SECRET,
      nowSeconds: () => 1797770500,
    });

    await wrapped("https://api.oilpriceapi.com/v1/demo/prices?client=mcp", {
      headers: { Accept: "application/json", "X-Api-Client": "test" },
    });

    expect(baseFetch).toHaveBeenCalledTimes(1);
    const [, init] = baseFetch.mock.calls[0];
    const sent = new Headers(init?.headers);
    expect(sent.get("accept")).toBe("application/json");
    expect(sent.get("x-api-client")).toBe("test");
    expect(sent.get(MCP_DEMO_PROXY_TIMESTAMP_HEADER)).toBe("1797770500");
    expect(sent.get(MCP_DEMO_PROXY_SIGNATURE_HEADER)).toBe(
      signDemoProxyRequest(SECRET, "GET", "/v1/demo/prices", "1797770500"),
    );
  });

  it("fails closed without adding headers when secret is missing or under 16 bytes", async () => {
    const baseFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
    for (const secret of [undefined, "", "too-short-15byt"]) {
      const wrapped = createDemoProxyFetch(baseFetch, { secret });
      expect(wrapped).toBe(baseFetch);
    }
  });

  it("never signs non-demo endpoints, authenticated requests, or third-party origins", async () => {
    const baseFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
    const wrapped = createDemoProxyFetch(baseFetch, {
      secret: SECRET,
      nowSeconds: () => 1797770500,
    });

    await wrapped("https://api.oilpriceapi.com/v1/prices/latest?by_code=WTI_USD");
    await wrapped("https://api.oilpriceapi.com/v1/demo/prices?client=mcp", {
      headers: { Authorization: "Bearer user-key-1234567890" },
    });
    await wrapped("https://evil.example/v1/demo/prices?client=mcp");

    expect(baseFetch).toHaveBeenCalledTimes(3);
    for (const [, init] of baseFetch.mock.calls) {
      const sent = new Headers(init?.headers);
      expect(sent.get(MCP_DEMO_PROXY_TIMESTAMP_HEADER)).toBeNull();
      expect(sent.get(MCP_DEMO_PROXY_SIGNATURE_HEADER)).toBeNull();
    }
  });

  it("wires HMAC headers through createRemoteServer on anonymous energy_compare without leaking the secret", async () => {
    const probe = createProbeServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const capturedHeaders: Headers[] = [];
    const server = createRemoteServer({
      publicUrl: `https://127.0.0.1:${port}`,
      demoProxySecret: SECRET,
      fetchImpl: async (_url, init) => {
        capturedHeaders.push(new Headers(init?.headers));
        return new Response(
          JSON.stringify({
            status: "success",
            data: {
              prices: [
                {
                  code: "BRENT_CRUDE_USD",
                  name: "ICE Brent Crude Front-Month Futures",
                  price: 75.25,
                  currency: "USD",
                  updated_at: "2026-12-20T12:00:00Z",
                },
                {
                  code: "WTI_USD",
                  name: "WTI Crude Front-Month Futures",
                  price: 71.1,
                  currency: "USD",
                  updated_at: "2026-12-20T12:00:00Z",
                },
              ],
            },
          }),
        );
      },
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    try {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-OPA-Telemetry-Exclude": "1",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "energy_compare",
            arguments: { benchmarks: ["BRENT_CRUDE_USD", "WTI_USD"] },
          },
        }),
      });
      const rawText = await response.text();
      expect(response.status).toBe(200);
      expect(rawText).not.toContain(SECRET);
      expect(capturedHeaders).toHaveLength(1);
      const ts = capturedHeaders[0].get(MCP_DEMO_PROXY_TIMESTAMP_HEADER);
      const sig = capturedHeaders[0].get(MCP_DEMO_PROXY_SIGNATURE_HEADER);
      expect(ts).toMatch(/^\d{10}$/);
      expect(sig).toBe(
        signDemoProxyRequest(SECRET, "GET", "/v1/demo/prices", ts!),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
