import { createHash } from "node:crypto";
import { PluginOAuth } from "../pluginOAuth.js";
import { createServer as createProbeServer, request } from "node:http";
import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createRemoteServer, VelocityLimit } from "../remote.js";
async function service(
  test: (base: string) => Promise<void>,
  rateLimit?: VelocityLimit,
  oauthEnabled = false,
  writeEvent?: (event: unknown) => void,
  oauthRateLimit?: VelocityLimit,
) {
  const probe = createProbeServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const oauth = oauthEnabled
    ? new PluginOAuth(
        `https://127.0.0.1:${port}`,
        async () =>
          new Response(
            JSON.stringify({
              status: "success",
              data: { price: 90, code: "WTI_USD" },
            }),
          ),
      )
    : undefined;
  const server = createRemoteServer({
    oauth,
    writeEvent,
    publicUrl: `https://127.0.0.1:${port}`,
    rateLimit,
    oauthRateLimit,
    challenge: "verbatim-value\n",
    fetchImpl: async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes("/commodities")
            ? {
                status: "success",
                data: {
                  commodities: {
                    crude: [
                      {
                        code: "WTI_USD",
                        name: "WTI Futures",
                        category: "crude",
                        currency: "USD",
                        unit: "barrel",
                        update_frequency: "daily",
                      },
                    ],
                  },
                },
              }
            : {
                status: "success",
                data: {
                  prices: [
                    {
                      code: "WTI_USD",
                      name: "WTI Futures",
                      price: 90,
                      currency: "USD",
                      updated_at: "2026-10-01",
                    },
                  ],
                },
              },
        ),
      ),
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  const address = server.address() as { port: number };
  try {
    await test(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const headers = { Host: "plugin.example" };
describe("Streamable HTTP service", () => {
  it("challenges anonymous account-tool calls with 401 so clients can start sign-in", async () => {
    const events: any[] = [];
    await service(
      async (base) => {
        const call = (name: string, args: object) =>
          fetch(base + "/mcp", {
            method: "POST",
            headers: {
              ...headers,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          });
        for (const [name, args, expectedCategory] of [
          [
            "energy_history",
            { benchmark: "BRENT_CRUDE_USD", days: 7 },
            "crude_refined",
          ],
          ["energy_futures_curve", { instrument: "brent" }, "futures"],
          [
            "energy_marine_fuels",
            { ports: ["SGSIN"], grade: "VLSFO" },
            "marine",
          ],
          ["energy_drilling", { geography: "US" }, "drilling"],
          ["energy_get_latest", { code: "NATURAL_GAS_WAHA" }, "catalog"],
        ] as const) {
          const challenged = await call(name, args);
          expect(challenged.status).toBe(401);
          const header = challenged.headers.get("www-authenticate")!;
          expect(header).toMatch(/^Bearer /);
          expect(header).toContain('resource_metadata="https://127.0.0.1:');
          expect(header).toContain("/.well-known/oauth-protected-resource/mcp");
          expect(header).toContain('scope="energy:read"');
          const body = await challenged.json();
          expect(body).toMatchObject({
            error: "invalid_token",
            pricing_url:
              "https://www.oilpriceapi.com/pricing?utm_source=mcp&utm_medium=hosted_401",
            signup_url:
              "https://www.oilpriceapi.com/auth/signup?utm_source=mcp&utm_medium=hosted_401",
          });
          expect(body.handoff_url).toMatch(
            new RegExp(`^https://127\\.0\\.0\\.1:\\d+/handoff/${expectedCategory}$`),
          );
        }
        const catalogSearch = await call("energy_search_catalog", {
          query: "wti",
        });
        expect(catalogSearch.status).toBe(200);
        expect(catalogSearch.headers.get("www-authenticate")).toBeNull();
        const demo = await call("energy_get_price", {
          benchmark: "WTI_USD",
        });
        expect(demo.status).toBe(200);
        expect(demo.headers.get("www-authenticate")).toBeNull();
      },
      undefined,
      true,
      (event: unknown) => events.push(event),
    );
    expect(
      events
        .filter((e) => e.event === "plugin_auth_challenge")
        .map((e) => e.tool),
    ).toEqual([
      "energy_history",
      "energy_futures_curve",
      "energy_marine_fuels",
      "energy_drilling",
      "energy_get_latest",
    ]);
  });
  it("keeps the in-band entitlement result when OAuth is not configured", async () =>
    service(async (base) => {
      const response = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "energy_history",
            arguments: { benchmark: "BRENT_CRUDE_USD", days: 7 },
          },
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("entitlement");
    }));
  it("logs edge rejections so server-to-server failures are visible", async () => {
    const events: any[] = [];
    await service(
      async (base) => {
        const origin = await fetch(base + "/register", {
          method: "POST",
          headers: {
            Origin: "https://attacker.invalid",
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        expect(origin.status).toBe(403);
        const missing = await fetch(base + "/nope?token=secret");
        expect(missing.status).toBe(404);
      },
      undefined,
      true,
      (event: unknown) => events.push(event),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "remote_edge_rejected",
        status: 403,
        reason: "origin",
        path: "/register",
        origin: "https://attacker.invalid",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "remote_edge_rejected",
        status: 404,
        path: "/nope",
      }),
    );
    expect(JSON.stringify(events)).not.toContain("secret");
  });
  it("ignores untrusted forwarding headers on OAuth without logging a proxy misconfiguration", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await service(
        async (base) => {
          const response = await fetch(base + "/register", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Forwarded-For": "192.0.2.1",
            },
            body: JSON.stringify({
              redirect_uris: ["http://127.0.0.1:8976/callback"],
              token_endpoint_auth_method: "none",
            }),
          });
          expect(response.status).toBe(201);
          expect(errors).not.toHaveBeenCalled();
        },
        undefined,
        true,
      );
    } finally {
      errors.mockRestore();
    }
  });
  it("globally caps OAuth across rotating claimed client addresses", async () =>
    service(
      async (base) => {
        for (let i = 0; i < 2; i++) {
          const response = await fetch(
            base + "/.well-known/oauth-authorization-server",
            { headers: { "X-Forwarded-For": `192.0.2.${i}` } },
          );
          expect(response.status).toBe(200);
        }
        const limited = await fetch(
          base + "/.well-known/oauth-authorization-server",
          { headers: { "X-Forwarded-For": "198.51.100.1" } },
        );
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBe("60");
      },
      undefined,
      true,
      undefined,
      new VelocityLimit(2),
    ));
  it("attributes only deliberate browser handoffs and prevents open redirects", async () => {
    const events: unknown[] = [];
    await service(
      async (base) => {
        const path = base + "/handoff/futures";
        const plain = await fetch(path, { redirect: "manual" });
        expect(plain.status).toBe(303);
        expect(plain.headers.get("location")).toBe(
          "https://www.oilpriceapi.com/auth/signup?utm_source=openai-plugin&utm_medium=plugin&utm_campaign=energy-markets&utm_content=futures",
        );
        expect(events).toHaveLength(0);
        const navigate = (excluded = false) =>
          new Promise<number>((resolve) =>
            request(
              path,
              {
                headers: {
                  "Sec-Fetch-Mode": "navigate",
                  "Sec-Fetch-Dest": "document",
                  "Sec-Fetch-User": "?1",
                  ...(excluded ? { "X-OPA-Telemetry-Exclude": "1" } : {}),
                },
              },
              (res) => {
                res.resume();
                resolve(res.statusCode!);
              },
            ).end(),
          );
        expect(await navigate()).toBe(303);
        expect(events).toEqual([
          {
            event: "plugin_handoff_visit",
            dataset_category: "futures",
            plugin_version: "0.2.0",
            population: "browser_navigation_proxy",
          },
        ]);
        await navigate(true);
        expect(events).toHaveLength(1);
        expect(
          (
            await fetch(path + "?redirect=https://evil.example", {
              redirect: "manual",
            })
          ).status,
        ).toBe(404);
        expect(
          (await fetch(base + "/handoff/private", { redirect: "manual" }))
            .status,
        ).toBe(404);
      },
      undefined,
      false,
      (event) => events.push(event),
    );
  });

  it("initializes, lists curated tools with outputSchema, resources and prompts, and calls demo end to end", async () =>
    service(async (base) => {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
          requestInit: { headers },
        }),
      );
      try {
        const tools = await client.listTools();
        expect(tools.tools.map((t) => t.name).sort()).toEqual([
          "energy_analytics",
          "energy_compare",
          "energy_drilling",
          "energy_fuel_surcharge",
          "energy_futures_curve",
          "energy_get_latest",
          "energy_get_price",
          "energy_history",
          "energy_manage_alerts",
          "energy_manage_watches",
          "energy_marine_fuels",
          "energy_market_brief",
          "energy_market_overview",
          "energy_product_facts",
          "energy_search_catalog",
          "energy_supply_intelligence",
        ]);
        const writeTools = new Set([
          "energy_manage_alerts",
          "energy_manage_watches",
        ]);
        expect(
          tools.tools
            .filter((t) => !writeTools.has(t.name))
            .every((t) => t.annotations?.readOnlyHint),
        ).toBe(true);
        expect(
          tools.tools
            .filter((t) => writeTools.has(t.name))
            .every(
              (t) =>
                t.annotations?.readOnlyHint === false &&
                t.annotations?.destructiveHint === true,
            ),
        ).toBe(true);
        // Claude's directory requires annotations.title on every tool.
        for (const tool of tools.tools) {
          expect(tool.annotations?.title).toMatch(/^[A-Z][A-Za-z ]+$/);
          expect(tool.title).toBe(tool.annotations?.title);
        }
        const wireTools = await client.request(
          { method: "tools/list" },
          z.object({
            tools: z.array(
              z.looseObject({
                name: z.string(),
                inputSchema: z.looseObject({}),
                outputSchema: z.looseObject({}),
              }),
            ),
          }),
        );
        for (const tool of wireTools.tools) {
          const expectedSchemes = writeTools.has(tool.name)
            ? [{ type: "oauth2", scopes: ["energy:read", "energy:write"] }]
            : [{ type: "noauth" }, { type: "oauth2", scopes: ["energy:read"] }];
          expect(tool.securitySchemes).toEqual(expectedSchemes);
          expect(tool._meta).toEqual({ securitySchemes: tool.securitySchemes });
          expect(tool.inputSchema.additionalProperties).toBe(false);
          expect(tool.outputSchema.type).toBe("object");
        }
        // Hosted MCP Resources & Prompts
        const resources = await client.listResources();
        expect(resources.resources.map((r) => r.uri)).toContain(
          "oilpriceapi://product-facts",
        );
        const prompts = await client.listPrompts();
        expect(prompts.prompts.map((p) => p.name)).toContain(
          "morning-energy-brief",
        );
        const result = await client.callTool({
          name: "energy_get_price",
          arguments: { benchmark: "WTI_USD" },
        });
        expect(result.structuredContent).toMatchObject({
          availability: "available",
          access: "demo",
          website_url: "https://www.oilpriceapi.com/",
        });
        const premium = await client.callTool({
          name: "energy_drilling",
          arguments: { geography: "Permian" },
        });
        expect(premium.isError).toBe(true);
        expect(premium._meta).toBeUndefined();
        expect(premium.structuredContent).toMatchObject({
          outcome: "entitlement",
        });
      } finally {
        await client.close();
      }
    }));
  it("serves health and the supplied challenge verbatim", async () =>
    service(async (base) => {
      expect((await fetch(base + "/health", { headers })).status).toBe(200);
      expect(
        await (
          await fetch(base + "/.well-known/openai-apps-challenge", { headers })
        ).text(),
      ).toBe("verbatim-value\n");
    }));
  it("rejects host/origin attacks and unknown routes", async () =>
    service(async (base) => {
      const badHost = await new Promise<number>((resolve) =>
        request(base + "/mcp", { headers: { Host: "evil.example" } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        }).end(),
      );
      expect(badHost).toBe(421);
      expect(
        (
          await fetch(base + "/mcp", {
            headers: { ...headers, Origin: "https://evil.example" },
          })
        ).status,
      ).toBe(403);
      expect((await fetch(base + "/unknown", { headers })).status).toBe(404);
      expect((await fetch(base + "/mcp", { headers })).status).toBe(405);
      expect(
        (
          await fetch(base + "/mcp", {
            headers: { ...headers, Accept: "text/event-stream" },
          })
        ).status,
      ).toBe(405);
      const htmlRes = await fetch(base + "/mcp", {
        headers: { ...headers, Accept: "text/html,application/xhtml+xml" },
      });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      expect(await htmlRes.text()).toContain("https://www.oilpriceapi.com/mcp");
    }));
  it("rejects malformed, empty-batch, oversized and non-JSON requests", async () =>
    service(async (base) => {
      const post = (body: string, more = {}) =>
        fetch(base + "/mcp", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json", ...more },
          body,
        });
      expect((await post("{")).status).toBe(400);
      expect((await post("[]")).status).toBe(400);
      const oversizedBatch = Array.from({ length: 21 }, (_, idx) => ({
        jsonrpc: "2.0",
        id: idx + 1,
        method: "ping",
      }));
      expect((await post(JSON.stringify(oversizedBatch))).status).toBe(400);
      expect((await post("x".repeat(20_000))).status).toBe(413);
      expect((await post("{}", { "Content-Type": "text/plain" })).status).toBe(
        415,
      );
      expect(
        (await post("{}", { Authorization: "Bearer invalid" })).status,
      ).toBe(401);
    }));

  it("handles JSON-RPC 2.0 batches, UTF-8 BOM, notifications, HEAD/DELETE, and open CORS preflight on /mcp", async () =>
    service(
      async (base) => {
        // 1. CORS preflight with arbitrary Origin returns 204 + wildcard CORS headers (not 403)
        const openPreflight = await fetch(base + "/mcp", {
          method: "OPTIONS",
          headers: {
            Origin: "https://conformance-probe.example",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers":
              "Content-Type, Accept, Authorization, Mcp-Session-Id",
          },
        });
        expect(openPreflight.status).toBe(204);
        expect(openPreflight.headers.get("access-control-allow-origin")).toBe(
          "*",
        );
        expect(
          openPreflight.headers.get("access-control-allow-methods"),
        ).toContain("POST");
        expect(
          openPreflight.headers.get("access-control-allow-methods"),
        ).toContain("DELETE");
        expect(
          openPreflight.headers.get("access-control-allow-headers"),
        ).toContain("MCP-Protocol-Version");
        expect(
          openPreflight.headers.get("access-control-expose-headers"),
        ).toContain("Mcp-Session-Id");

        // 2. CORS preflight without Origin header also returns 204 + wildcard CORS headers
        const barePreflight = await fetch(base + "/mcp", { method: "OPTIONS" });
        expect(barePreflight.status).toBe(204);
        expect(barePreflight.headers.get("access-control-allow-origin")).toBe(
          "*",
        );

        // 3. HEAD /mcp and DELETE /mcp (stateless session teardown)
        const headRes = await fetch(base + "/mcp", { method: "HEAD" });
        expect(headRes.status).toBe(200);
        const delRes = await fetch(base + "/mcp", {
          method: "DELETE",
          headers: { "Mcp-Session-Id": "sess-opa-123" },
        });
        expect(delRes.status).toBe(204);
        expect(delRes.headers.get("mcp-session-id")).toBe("sess-opa-123");

        // 4. Single-element JSON-RPC 2.0 batch returns HTTP 200 with a JSON array
        const singleBatchRes = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": "sess-batch-1",
          },
          body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
        });
        expect(singleBatchRes.status).toBe(200);
        expect(singleBatchRes.headers.get("mcp-session-id")).toBe(
          "sess-batch-1",
        );
        const singleBatchBody = await singleBatchRes.json();
        expect(Array.isArray(singleBatchBody)).toBe(true);
        expect(singleBatchBody).toEqual([
          { jsonrpc: "2.0", id: 1, result: {} },
        ]);

        // 5. Multi-item batch with initialize + notification + tools/list
        const multiBatchRes = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify([
            {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "batch-client", version: "1.0" },
              },
            },
            { jsonrpc: "2.0", method: "notifications/initialized" },
            { jsonrpc: "2.0", id: 2, method: "tools/list" },
          ]),
        });
        expect(multiBatchRes.status).toBe(200);
        const multiBatchBody = (await multiBatchRes.json()) as Array<{
          id: number;
          result: Record<string, unknown>;
        }>;
        expect(Array.isArray(multiBatchBody)).toBe(true);
        expect(multiBatchBody).toHaveLength(2);
        expect(multiBatchBody[0].id).toBe(1);
        expect(multiBatchBody[0].result).toHaveProperty("serverInfo");
        expect(multiBatchBody[1].id).toBe(2);
        expect(Array.isArray(multiBatchBody[1].result.tools)).toBe(true);

        // 6. Notification-only batch returns 202 Accepted with empty body
        const notifRes = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify([
            { jsonrpc: "2.0", method: "notifications/initialized" },
          ]),
        });
        expect(notifRes.status).toBe(202);
        expect(await notifRes.text()).toBe("");

        // 7. UTF-8 BOM prefixed JSON succeeds
        const bomRes = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: "\uFEFF" + JSON.stringify([{ jsonrpc: "2.0", id: 9, method: "ping" }]),
        });
        expect(bomRes.status).toBe(200);
        expect(await bomRes.json()).toEqual([
          { jsonrpc: "2.0", id: 9, result: {} },
        ]);

        // 8. Batch containing anonymous account tool still returns 401 lazy-auth challenge
        const batchAuthRes = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "ping" },
            {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "energy_history",
                arguments: { benchmark: "BRENT_CRUDE_USD", days: 7 },
              },
            },
          ]),
        });
        expect(batchAuthRes.status).toBe(401);
        expect(batchAuthRes.headers.get("www-authenticate")).toContain(
          "oauth-protected-resource/mcp",
        );
      },
      undefined,
      true,
    ));
  it("enforces 429 regardless of spoofed forwarding headers", async () =>
    service(async (base) => {
      const post = () =>
        fetch(base + "/mcp", {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "application/json",
            "X-Forwarded-For": String(Math.random()),
          },
          body: "{}",
        });
      await post();
      const denied = await post();
      expect(denied.status).toBe(429);
      expect(denied.headers.get("Retry-After")).toBe("60");
    }, new VelocityLimit(1)));
  it("runs metadata, registration, linking, PKCE token exchange and revocation over HTTP", async () =>
    service(
      async (base) => {
        const origin = base.replace("http:", "https:");
        const resource = origin + "/mcp";
        const meta = await (
          await fetch(base + "/.well-known/oauth-authorization-server")
        ).json();
        expect(meta.issuer).toBe(origin + "/");
        const protectedMeta = await (
          await fetch(base + "/.well-known/oauth-protected-resource/mcp")
        ).json();
        expect(protectedMeta.resource).toBe(resource);
        const registration = await fetch(base + "/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            redirect_uris: [
              "https://chatgpt.com/connector_platform_oauth_redirect",
            ],
            token_endpoint_auth_method: "none",
          }),
        });
        expect(registration.status).toBe(201);
        const client = await registration.json();
        const verifier = "x".repeat(43);
        const challenge = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        const params = new URLSearchParams({
          client_id: client.client_id,
          response_type: "code",
          redirect_uri: client.redirect_uris[0],
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource,
          scope: "energy:read",
          state: "test-state",
        });
        const consent = await fetch(base + "/authorize?" + params);
        expect(consent.status).toBe(200);
        // Browser form POSTs send Origin: null under no-referrer. Keep the
        // same-origin identity while suppressing referrers to other sites.
        expect(consent.headers.get("referrer-policy")).toBe("same-origin");
        expect(consent.headers.get("content-security-policy")).toContain(
          "form-action 'self' https://chatgpt.com https://platform.openai.com https://chat.openai.com https://auth.openai.com;",
        );
        const cookie = consent.headers.get("set-cookie")!.split(";")[0];
        const flow = /name="flow" value="([^"]+)"/.exec(
          await consent.text(),
        )![1];
        for (const rejectedOrigin of [
          undefined,
          "null",
          "https://attacker.invalid",
        ]) {
          const denied = await fetch(base + "/link", {
            method: "POST",
            redirect: "manual",
            headers: {
              ...(rejectedOrigin ? { Origin: rejectedOrigin } : {}),
              Cookie: cookie,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ flow, key: "user-api-key-value-1234" }),
          });
          expect(denied.status).toBe(403);
          expect(denied.headers.has("location")).toBe(false);
          expect(await denied.text()).not.toContain("user-api-key-value");
        }
        const mismatchedSession = await fetch(base + "/link", {
          method: "POST",
          redirect: "manual",
          headers: {
            Origin: origin,
            Cookie: "opa_oauth_flow=wrong-session",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ flow, key: "user-api-key-value-1234" }),
        });
        expect(mismatchedSession.status).toBe(400);
        expect(mismatchedSession.headers.has("location")).toBe(false);
        const linked = await fetch(base + "/link", {
          method: "POST",
          redirect: "manual",
          headers: {
            Origin: origin,
            Cookie: cookie,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ flow, key: "user-api-key-value-1234" }),
        });
        expect(linked.status).toBe(302);
        const code = new URL(linked.headers.get("location")!).searchParams.get(
          "code",
        )!;
        const token = await fetch(base + "/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: client.client_id,
            code,
            code_verifier: verifier,
            redirect_uri: client.redirect_uris[0],
            resource,
          }),
        });
        expect(token.status).toBe(200);
        const tokens = await token.json();
        expect(JSON.stringify(tokens)).not.toContain("user-api-key");
        const revoke = await fetch(base + "/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: client.client_id,
            token: tokens.access_token,
          }),
        });
        expect(revoke.status).toBe(200);
        const invalid = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + tokens.access_token,
          },
          body: "{}",
        });
        expect(invalid.status).toBe(401);
        expect(invalid.headers.get("www-authenticate")).toContain(
          "oauth-protected-resource/mcp",
        );
      },
      undefined,
      true,
    ));
  it("bounds limiter memory and expires windows", () => {
    const limit = new VelocityLimit(1, 10, 1);
    expect(limit.allow("a", 0)).toBe(true);
    expect(limit.allow("a", 1)).toBe(false);
    expect(limit.allow("b", 1)).toBe(false);
    expect(limit.allow("b", 11)).toBe(true);
  });

  it("serves pre-connection server card, mcp.json, and CORS preflight", async () => {
    const probe = createProbeServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const server = createRemoteServer({
      publicUrl: `https://127.0.0.1:${port}`,
      allowedOrigins: ["https://grok.com", "https://www.perplexity.ai"],
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    try {
      const base = `http://127.0.0.1:${port}`;
      const preflight = await fetch(base + "/mcp", {
        method: "OPTIONS",
        headers: { Origin: "https://grok.com" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(
        "https://grok.com",
      );
      expect(preflight.headers.get("access-control-allow-headers")).toContain(
        "X-API-Key",
      );

      const cardRes = await fetch(base + "/.well-known/mcp/server-card.json");
      expect(cardRes.status).toBe(200);
      expect(cardRes.headers.get("content-type")).toContain(
        "application/mcp-server-card+json",
      );
      const card = await cardRes.json();
      expect(card).toMatchObject({
        name: "io.github.OilpriceAPI/hosted-energy",
        version: "0.2.0",
        capabilities: { tools: true, resources: true, prompts: true },
      });

      const manifestRes = await fetch(base + "/.well-known/mcp.json");
      expect(manifestRes.status).toBe(200);
      const manifest = await manifestRes.json();
      expect(manifest.authentication.methods).toEqual([
        "none",
        "oauth2",
        "api_key",
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports dual API-key auth (Token, X-API-Key, Bearer) and 403 step-up scope enforcement when OAuth is enabled", async () => {
    const probe = createProbeServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const origin = `https://127.0.0.1:${port}`;
    const apiFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/v1/dashboard")) {
        const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        if (auth.includes("valid-programmatic-key-1234")) {
          return new Response(
            JSON.stringify({ status: "success", data: { usage: {} } }),
          );
        }
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
        });
      }
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            code: "NATURAL_GAS_WAHA",
            name: "Waha Natural Gas",
            price: 2.15,
            currency: "USD",
            unit: "MMBtu",
          },
        }),
      );
    });
    const oauth = new PluginOAuth(origin, apiFetch as typeof fetch);
    const server = createRemoteServer({
      publicUrl: origin,
      oauth,
      fetchImpl: apiFetch as typeof fetch,
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    try {
      const base = `http://127.0.0.1:${port}`;
      const callBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "energy_get_latest",
          arguments: { code: "NATURAL_GAS_WAHA" },
        },
      });
      // 1. Authorization: Token <api_key>
      const tokenRes = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Token valid-programmatic-key-1234",
        },
        body: callBody,
      });
      expect(tokenRes.status).toBe(200);
      expect(await tokenRes.text()).toContain("2.15");

      // 2. X-API-Key: <api_key>
      const headerKeyRes = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-API-Key": "valid-programmatic-key-1234",
        },
        body: callBody,
      });
      expect(headerKeyRes.status).toBe(200);
      expect(await headerKeyRes.text()).toContain("2.15");

      // 3. Programmatic Authorization: Bearer <api_key> (OpenAI Responses / Grok / Perplexity APIs)
      const bearerKeyRes = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer valid-programmatic-key-1234",
        },
        body: callBody,
      });
      expect(bearerKeyRes.status).toBe(200);
      expect(await bearerKeyRes.text()).toContain("2.15");

      // 4. Invalid Bearer key still returns 401 + WWW-Authenticate
      const badBearerRes = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer totally-bogus-key-value-9999",
        },
        body: callBody,
      });
      expect(badBearerRes.status).toBe(401);
      expect(badBearerRes.headers.get("www-authenticate")).toContain(
        "oauth-protected-resource/mcp",
      );

      // 5. Read-only OAuth token calling a write action gets 403 insufficient_scope
      const reg = await oauth.clientsStore.registerClient({
        redirect_uris: ["https://grok.com/connectors/oauth/callback"],
        token_endpoint_auth_method: "none",
      });
      const verifier = "z".repeat(43);
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      const flowRes = await fetch(
        base +
          "/authorize?" +
          new URLSearchParams({
            client_id: reg.client_id,
            response_type: "code",
            redirect_uri: reg.redirect_uris[0],
            code_challenge: challenge,
            code_challenge_method: "S256",
            resource: origin + "/mcp",
            scope: "energy:read",
          }),
      );
      const cookie = flowRes.headers.get("set-cookie")!.split(";")[0];
      const flow = /name="flow" value="([^"]+)"/.exec(await flowRes.text())![1];
      const linked = await fetch(base + "/link", {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: origin,
          Cookie: cookie,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          flow,
          key: "valid-programmatic-key-1234",
        }),
      });
      const code = new URL(linked.headers.get("location")!).searchParams.get(
        "code",
      )!;
      const tokens = await oauth.exchangeAuthorizationCode(
        reg,
        code,
        verifier,
        reg.redirect_uris[0],
        new URL(origin + "/mcp"),
      );
      const stepUp = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + tokens.access_token,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "energy_manage_alerts",
            arguments: {
              action: "create",
              name: "WTI > 80",
              commodity_code: "WTI_USD",
              condition_operator: "greater_than",
              condition_value: 80,
            },
          },
        }),
      });
      expect(stepUp.status).toBe(403);
      expect(stepUp.headers.get("www-authenticate")).toContain(
        'error="insufficient_scope"',
      );
      expect(stepUp.headers.get("www-authenticate")).toContain("energy:write");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serves RFC 9728 OAuth protected resource metadata at root and /mcp with CORS, Cache-Control, and security headers", async () =>
    service(
      async (base) => {
        const origin = base.replace("http:", "https:");
        const expectedBody = {
          resource: `${origin}/mcp`,
          authorization_servers: [`${origin}/`],
          bearer_methods_supported: ["header"],
          scopes_supported: ["energy:read", "energy:write"],
          resource_name: "OilPriceAPI",
          resource_documentation: "https://docs.oilpriceapi.com",
        };

        for (const path of [
          "/.well-known/oauth-protected-resource",
          "/.well-known/oauth-protected-resource/mcp",
          "/.well-known/oauth-protected-resource?cb=1",
        ]) {
          const res = await fetch(base + path, {
            headers: { Origin: "https://unlisted-mcp-client.example" },
          });
          expect(res.status).toBe(200);
          expect(res.headers.get("content-type")).toContain("application/json");
          expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
          expect(res.headers.get("access-control-allow-origin")).toBe("*");
          expect(res.headers.get("access-control-allow-methods")).toContain(
            "GET",
          );
          expect(res.headers.get("access-control-allow-methods")).toContain(
            "HEAD",
          );
          expect(res.headers.get("access-control-allow-headers")).toContain(
            "Authorization",
          );
          expect(res.headers.get("access-control-allow-headers")).toContain(
            "MCP-Protocol-Version",
          );
          expect(res.headers.get("x-content-type-options")).toBe("nosniff");
          expect(res.headers.get("x-frame-options")).toBe("DENY");
          expect(res.headers.get("referrer-policy")).toBe(
            "strict-origin-when-cross-origin",
          );
          expect(res.headers.get("content-security-policy")).toBe(
            "default-src 'none'; frame-ancestors 'none'",
          );

          const body = await res.json();
          expect(body).toEqual(expectedBody);
          expect(OAuthProtectedResourceMetadataSchema.parse(body)).toMatchObject(
            expectedBody,
          );

          const headRes = await fetch(base + path, { method: "HEAD" });
          expect(headRes.status).toBe(200);
          expect(headRes.headers.get("access-control-allow-origin")).toBe("*");
          expect(headRes.headers.get("x-frame-options")).toBe("DENY");
          expect(await headRes.text()).toBe("");
        }

        // CORS preflight succeeds with 204
        const preflight = await fetch(
          base + "/.well-known/oauth-protected-resource",
          {
            method: "OPTIONS",
            headers: {
              Origin: "https://unlisted-mcp-client.example",
              "Access-Control-Request-Method": "GET",
            },
          },
        );
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

        // Negative / 4xx paths: method not allowed, disallowed origin on mutation, invalid host
        const postRes = await fetch(
          base + "/.well-known/oauth-protected-resource",
          { method: "POST" },
        );
        expect(postRes.status).toBe(405);
        expect(postRes.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
        expect(postRes.headers.get("x-frame-options")).toBe("DENY");
        expect(await postRes.json()).toMatchObject({
          error: "method_not_allowed",
        });

        const badOriginPost = await fetch(
          base + "/.well-known/oauth-protected-resource",
          {
            method: "POST",
            headers: { Origin: "https://attacker.invalid" },
          },
        );
        expect(badOriginPost.status).toBe(403);

        const badHost = await new Promise<number>((resolve) =>
          request(
            base + "/.well-known/oauth-protected-resource",
            { headers: { Host: "evil.example" } },
            (res) => {
              res.resume();
              resolve(res.statusCode!);
            },
          ).end(),
        );
        expect(badHost).toBe(421);

        // RFC 8414 authorization server metadata also allows cross-origin GET and carries security + cache headers
        const authServerRes = await fetch(
          base + "/.well-known/oauth-authorization-server",
          { headers: { Origin: "https://unlisted-mcp-client.example" } },
        );
        expect(authServerRes.status).toBe(200);
        expect(authServerRes.headers.get("access-control-allow-origin")).toBe(
          "*",
        );
        expect(authServerRes.headers.get("cache-control")).toBe(
          "public, max-age=3600",
        );
        expect(authServerRes.headers.get("x-content-type-options")).toBe(
          "nosniff",
        );
        expect(authServerRes.headers.get("x-frame-options")).toBe("DENY");
        expect(authServerRes.headers.get("referrer-policy")).toBe(
          "strict-origin-when-cross-origin",
        );
        expect(authServerRes.headers.get("content-security-policy")).toBe(
          "default-src 'none'; frame-ancestors 'none'",
        );
        expect((await authServerRes.json()).issuer).toBe(`${origin}/`);
      },
      undefined,
      true,
    ));

  it("sets security headers on /health and JSON metadata endpoints without breaking CORS or MCP Streamable HTTP", async () => {
    const probe = createProbeServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const server = createRemoteServer({
      publicUrl: `https://127.0.0.1:${port}`,
      allowedOrigins: ["https://claude.ai"],
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    try {
      const base = `http://127.0.0.1:${port}`;

      // GET /health + HEAD /health
      const healthGet = await fetch(base + "/health");
      expect(healthGet.status).toBe(200);
      expect(healthGet.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(healthGet.headers.get("cache-control")).toBe("no-store");
      expect(healthGet.headers.get("x-content-type-options")).toBe("nosniff");
      expect(healthGet.headers.get("x-frame-options")).toBe("DENY");
      expect(healthGet.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(healthGet.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(await healthGet.json()).toEqual({
        status: "ok",
        version: "0.2.0",
      });

      const healthHead = await fetch(base + "/health", { method: "HEAD" });
      expect(healthHead.status).toBe(200);
      expect(healthHead.headers.get("x-content-type-options")).toBe("nosniff");
      expect(healthHead.headers.get("x-frame-options")).toBe("DENY");
      expect(healthHead.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(healthHead.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(await healthHead.text()).toBe("");

      // JSON metadata endpoints carry security headers + open CORS
      for (const path of [
        "/.well-known/mcp/server-card.json",
        "/.well-known/mcp.json",
      ]) {
        const metaRes = await fetch(base + path, {
          headers: { Origin: "https://any-directory.example" },
        });
        expect(metaRes.status).toBe(200);
        expect(metaRes.headers.get("access-control-allow-origin")).toBe("*");
        expect(metaRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(metaRes.headers.get("x-frame-options")).toBe("DENY");
        expect(metaRes.headers.get("referrer-policy")).toBe(
          "strict-origin-when-cross-origin",
        );
        expect(metaRes.headers.get("content-security-policy")).toBe(
          "default-src 'none'; frame-ancestors 'none'",
        );
      }

      // Streamable HTTP POST /mcp with allowlisted Origin keeps CORS intact and adds security headers
      const mcpRes = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          Origin: "https://claude.ai",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "header-test", version: "1.0" },
          },
        }),
      });
      expect(mcpRes.status).toBe(200);
      expect(mcpRes.headers.get("access-control-allow-origin")).toBe(
        "https://claude.ai",
      );
      expect(mcpRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(mcpRes.headers.get("x-frame-options")).toBe("DENY");
      expect(mcpRes.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(mcpRes.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );

      // HTML discovery page on GET /mcp keeps inline styles allowed in CSP
      const htmlRes = await fetch(base + "/mcp", {
        headers: { Accept: "text/html" },
      });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
      expect(htmlRes.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(htmlRes.headers.get("content-security-policy")).toContain(
        "style-src 'unsafe-inline'",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("includes RFC 6750 error=\"invalid_token\" in WWW-Authenticate for expired or unknown OAuth bearer tokens", async () => {
    const rejectDashboard = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    );
    const probe = createProbeServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const publicUrl = `https://127.0.0.1:${port}`;
    const oauth = new PluginOAuth(publicUrl, rejectDashboard as typeof fetch, {
      backgroundPrune: false,
    });
    const server = createRemoteServer({
      oauth,
      publicUrl,
      fetchImpl: rejectDashboard as typeof fetch,
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${port}`;
      for (const token of [
        "opa_oa_expired_token_test_123456",
        "unknown_bearer_token_test",
      ]) {
        const res = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            ...headers,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          }),
        });
        expect(res.status).toBe(401);
        const header = res.headers.get("www-authenticate") ?? "";
        expect(header).toContain('error="invalid_token"');
        expect(header).toContain(
          'error_description="Invalid or expired connection. Reconnect OilPriceAPI."',
        );
        expect(header).toContain("/.well-known/oauth-protected-resource/mcp");
        const body = await res.json();
        expect(body).toMatchObject({
          error: "invalid_token",
          error_description:
            "Invalid or expired connection. Reconnect OilPriceAPI.",
        });
      }
    } finally {
      oauth.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serves /.well-known/ai-catalog.json referencing the hosted MCP server card", async () => {
    await service(async (base) => {
      const res = await fetch(base + "/.well-known/ai-catalog.json", {
        headers: { ...headers, Origin: "https://www.pulsemcp.com" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(
        "application/ai-catalog+json",
      );
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      const body = await res.json();
      expect(body.specVersion).toBe("1.0");
      expect(body.host).toMatchObject({
        displayName: "OilPriceAPI",
        documentationUrl: "https://www.oilpriceapi.com/mcp",
      });
      expect(body.entries).toHaveLength(1);
      expect(body.entries[0]).toMatchObject({
        type: "application/mcp-server-card+json",
        identifier: "urn:air:oilpriceapi.com:mcp:hosted-energy",
      });
      expect(body.entries[0].url).toMatch(
        /\/\.well-known\/mcp\/server-card\.json$/,
      );
    });
  });
});
