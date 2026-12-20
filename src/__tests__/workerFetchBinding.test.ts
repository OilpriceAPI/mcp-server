import { createHash } from "node:crypto";
import { createServer as createProbeServer } from "node:http";
import { describe, it, expect, vi, afterEach } from "vitest";
import { PluginOAuth } from "../pluginOAuth.js";
import { createRemoteServer } from "../remote.js";
import { ProductFactsProvider } from "../productFacts.js";

/**
 * Simulates Cloudflare Workers (`workerd`) native `fetch`, which throws
 * `TypeError: Illegal invocation` whenever invoked with a non-global `this`
 * receiver (for example via `this.fetchImpl(...)` on a class instance).
 */
function makeWorkerdStrictFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return function strictFetch(
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Illegal invocation");
    }
    return handler(input, init);
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("workerd strict-this fetch compatibility", () => {
  it("invokes fetch without a class receiver in PluginOAuth.completeLink", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const origin = "https://mcp.example";
    const resource = new URL(origin + "/mcp");
    const verifier = "a".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const strictFetch = makeWorkerdStrictFetch(async () =>
      new Response(JSON.stringify({ status: "success", data: { usage: {} } })),
    );

    const oauth = new PluginOAuth(origin, strictFetch, {
      backgroundPrune: false,
    });
    try {
      const client = await oauth.clientsStore.registerClient({
        redirect_uris: ["http://127.0.0.1:8976/callback"],
        token_endpoint_auth_method: "none",
      });
      let flow = "";
      const res = {
        cookie: (_n: string, v: string) => {
          flow = v;
        },
        setHeader: vi.fn(),
        type: () => res,
        send: vi.fn(),
      };
      await oauth.authorize(
        client,
        {
          resource,
          codeChallenge: challenge,
          redirectUri: client.redirect_uris[0],
          scopes: ["energy:read"],
          state: "s",
        },
        res as any,
      );

      const redirect = await oauth.completeLink(
        flow,
        flow,
        "valid-key-value-123456",
      );
      expect(new URL(redirect).searchParams.get("code")).toBeTruthy();
    } finally {
      oauth.close();
    }
  });

  it("invokes fetch without a class receiver in PluginOAuth CIMD lookup", async () => {
    const cimdUrl = "https://client.example/oauth/metadata.json";
    const strictFetch = makeWorkerdStrictFetch(async () =>
      new Response(
        JSON.stringify({
          client_id: cimdUrl,
          client_name: "Strict CIMD Client",
          redirect_uris: ["https://client.example/callback"],
          token_endpoint_auth_method: "none",
        }),
      ),
    );
    const oauth = new PluginOAuth("https://mcp.example", strictFetch, {
      backgroundPrune: false,
    });
    try {
      const client = await oauth.clientsStore.getClient(cimdUrl);
      expect(client?.client_id).toBe(cimdUrl);
    } finally {
      oauth.close();
    }
  });

  it("invokes fetch without a class receiver in ApiKeyValidationCache (Bearer API key auth)", async () => {
    const probe = createProbeServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const strictFetch = makeWorkerdStrictFetch(async (input) => {
      const url = String(input);
      if (url.includes("/v1/dashboard")) {
        return new Response(
          JSON.stringify({ status: "success", data: { plan: "pro" } }),
        );
      }
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            code: "WTI_USD",
            name: "WTI Crude",
            price: 70.5,
            currency: "USD",
            updated_at: "2026-12-20T18:00:00Z",
          },
        }),
      );
    });

    const server = createRemoteServer({
      publicUrl: `https://127.0.0.1:${port}`,
      fetchImpl: strictFetch,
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
          Authorization: "Bearer valid_api_key_1234567890",
          "X-OPA-Telemetry-Exclude": "1",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "energy_get_latest", arguments: { code: "WTI_USD" } },
        }),
      });
      expect(response.status).toBe(200);
      const payload = (await response.json()) as any;
      expect(payload.result?.isError).not.toBe(true);
      expect(payload.result?.structuredContent?.observations?.[0]?.price).toBe(
        70.5,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("invokes fetch without a class receiver in ProductFactsProvider", async () => {
    let called = false;
    const strictFetch = makeWorkerdStrictFetch(async () => {
      called = true;
      return new Response("upstream unavailable", { status: 503 });
    });
    const provider = new ProductFactsProvider({
      fetchImpl: strictFetch,
      timeoutMs: 1_000,
    });
    const result = await provider.get();
    expect(called).toBe(true);
    expect(result.delivery.source).toBe("pinned");
  });
});
