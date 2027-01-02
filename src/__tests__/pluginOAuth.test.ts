import { describe, it, expect, vi, afterEach } from "vitest";
import { createHash } from "node:crypto";
import {
  OAUTH_ACCESS_PREFIX,
  PluginOAuth,
  isCimdClientId,
  linkClient,
  openBridgeToken,
  sealBridgeToken,
} from "../pluginOAuth.js";

const origin = "https://mcp.example";
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
async function setup(status = 200) {
  const fetchImpl = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        status: "success",
        data: { code: "WTI_USD", price: 90 },
      }),
      { status },
    ),
  );
  const provider = new PluginOAuth(origin, fetchImpl);
  const client = await provider.clientsStore.registerClient({
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    token_endpoint_auth_method: "none",
  });
  return { provider, client, fetchImpl };
}
async function authorize(
  provider: PluginOAuth,
  client: Awaited<ReturnType<PluginOAuth["clientsStore"]["registerClient"]>>,
  override = {},
) {
  let cookie = "";
  let html = "";
  const res = {
    cookie: (_n: string, v: string) => {
      cookie = v;
    },
    setHeader: vi.fn(),
    type: () => res,
    send: (s: string) => {
      html = s;
    },
  };
  await provider.authorize(
    client,
    {
      resource: new URL(origin + "/mcp"),
      codeChallenge: challenge,
      redirectUri: client.redirect_uris[0],
      scopes: ["energy:read"],
      state: "test-state",
      ...override,
    },
    res as any,
  );
  expect(html).not.toContain("caller-key-value-1234");
  return cookie;
}
async function linked() {
  const { provider, client, fetchImpl } = await setup();
  const flow = await authorize(provider, client);
  const redirect = new URL(
    await provider.completeLink(flow, flow, "caller-key-value-1234"),
  );
  return {
    provider,
    client,
    fetchImpl,
    code: redirect.searchParams.get("code")!,
    redirect,
  };
}
afterEach(() => vi.useRealTimers());
describe("plugin OAuth boundary", () => {
  it("rejects unregistered redirect destinations before rendering consent", async () => {
    const { provider, client } = await setup();
    try {
      await expect(
        authorize(provider, client, {
          redirectUri: "https://attacker.invalid/callback",
        }),
      ).rejects.toThrow("Redirect must match the registered client");
    } finally {
      provider.close();
    }
  });
  it.each([null, [], "not an account"])(
    "fails closed on malformed account envelope %s",
    async (data) => {
      const provider = new PluginOAuth(
        origin,
        vi
          .fn()
          .mockResolvedValue(
            new Response(JSON.stringify({ status: "success", data })),
          ),
      );
      try {
        const client = await provider.clientsStore.registerClient({
          redirect_uris: [
            "https://chatgpt.com/connector_platform_oauth_redirect",
          ],
          token_endpoint_auth_method: "none",
        });
        const flow = await authorize(provider, client);
        await expect(
          provider.completeLink(flow, flow, "caller-key-value-1234"),
        ).rejects.toThrow();
      } finally {
        provider.close();
      }
    },
  );
  it("validates the account without consuming a price request or depending on benchmark availability", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/v1/dashboard")
        ? new Response(
            JSON.stringify({ status: "success", data: { usage: {} } }),
          )
        : new Response(JSON.stringify({ error: "Price quota exhausted" }), {
            status: 429,
          }),
    );
    const provider = new PluginOAuth(origin, fetchImpl as typeof fetch);
    try {
      const client = await provider.clientsStore.registerClient({
        redirect_uris: [
          "https://chatgpt.com/connector_platform_oauth_redirect",
        ],
        token_endpoint_auth_method: "none",
      });
      const flow = await authorize(provider, client);
      const redirect = await provider.completeLink(
        flow,
        flow,
        "caller-key-value-1234",
      );
      expect(new URL(redirect).searchParams.has("code")).toBe(true);
      expect(fetchImpl.mock.calls[0][0]).toBe(
        "https://api.oilpriceapi.com/v1/dashboard",
      );
      expect(redirect).not.toContain("caller-key-value");
    } finally {
      provider.close();
    }
  });
  it("links a verified key, preserves state and binds resource, client, redirect and PKCE", async () => {
    const { provider, client, fetchImpl, code, redirect } = await linked();
    expect(redirect.searchParams.get("state")).toBe("test-state");
    expect(redirect.searchParams.get("iss")).toBe(origin + "/");
    expect(redirect.href).not.toContain("caller-key");
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe(
      "Bearer caller-key-value-1234",
    );
    expect(await provider.challengeForAuthorizationCode(client, code)).toBe(
      challenge,
    );
    const tokens = await provider.exchangeAuthorizationCode(
      client,
      code,
      verifier,
      client.redirect_uris[0],
      new URL(origin + "/mcp"),
    );
    expect(tokens.scope).toBe("energy:read");
    expect(tokens.access_token).not.toContain("caller-key");
    expect(await provider.credentialForAccessToken(tokens.access_token)).toBe(
      "caller-key-value-1234",
    );
    await expect(
      provider.exchangeAuthorizationCode(
        client,
        code,
        verifier,
        client.redirect_uris[0],
        new URL(origin + "/mcp"),
      ),
    ).rejects.toThrow();
  });
  it.each([
    "http://evil.example/callback",
    "https://user:password@evil.example/callback",
    "https://evil.example/callback#fragment",
  ])("rejects unsafe callback %s", async (redirect) => {
    const { provider } = await setup();
    await expect(
      provider.clientsStore.registerClient({ redirect_uris: [redirect] }),
    ).rejects.toThrow();
  });
  it.each([
    "https://claude.ai/api/mcp/auth_callback/extra",
    "https://claude.ai/api/mcp/auth_callback?next=https://evil.example",
    "https://claude.ai.evil.example/api/mcp/auth_callback",
    "http://claude.ai/api/mcp/auth_callback",
    "https://evil.example/api/mcp/auth_callback",
    "https://everplugged.com/api/connect/callback/extra",
    "https://everplugged.com/api/connect/callback?next=https://evil.example",
    "https://everplugged.com.evil.example/api/connect/callback",
    "http://everplugged.com/api/connect/callback",
  ])("rejects look-alike platform callback %s", async (redirect) => {
    const { provider } = await setup();
    await expect(
      provider.clientsStore.registerClient({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
      }),
    ).rejects.toThrow("Use the OpenAI or Claude callback");
  });
  it("links an Everplugged public PKCE client with exact callback and CSP", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ status: "success", data: { usage: {} } }),
        ),
      );
    const provider = new PluginOAuth(origin, fetchImpl);
    try {
      const client = await provider.clientsStore.registerClient({
        redirect_uris: ["https://everplugged.com/api/connect/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
      });
      expect(client.token_endpoint_auth_method).toBe("none");
      expect(client.grant_types).toContain("refresh_token");
      let html = "";
      let flow = "";
      const res = {
        cookie: (_n: string, v: string) => {
          flow = v;
        },
        setHeader: vi.fn(),
        type: () => res,
        send: (s: string) => {
          html = s;
        },
      };
      await provider.authorize(
        client,
        {
          resource: new URL(origin + "/mcp"),
          codeChallenge: challenge,
          redirectUri: "https://everplugged.com/api/connect/callback",
          scopes: ["energy:read"],
          state: "everplugged-state",
        },
        res as any,
      );
      expect(html).toContain("Returning to <strong>everplugged.com</strong>");
      expect(res.setHeader).toHaveBeenCalledWith(
        "Content-Security-Policy",
        expect.stringContaining("form-action 'self' https://everplugged.com;"),
      );
      const redirect = new URL(
        await provider.completeLink(flow, flow, "caller-key-value-1234"),
      );
      expect(redirect.origin + redirect.pathname).toBe(
        "https://everplugged.com/api/connect/callback",
      );
      expect(redirect.searchParams.get("state")).toBe("everplugged-state");
      expect(fetchImpl.mock.calls[0][1].headers["X-Api-Client"]).toBe(
        "oilpriceapi-everplugged-connector/0.2.0",
      );
    } finally {
      provider.close();
    }
  });
  it("links a Claude connection, names the return host and marks the platform", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ status: "success", data: { usage: {} } }),
        ),
      );
    const provider = new PluginOAuth(origin, fetchImpl);
    try {
      const client = await provider.clientsStore.registerClient({
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
      });
      let html = "";
      let flow = "";
      const res = {
        cookie: (_n: string, v: string) => {
          flow = v;
        },
        setHeader: vi.fn(),
        type: () => res,
        send: (s: string) => {
          html = s;
        },
      };
      await provider.authorize(
        client,
        {
          resource: new URL(origin + "/mcp"),
          codeChallenge: challenge,
          redirectUri: "https://claude.ai/api/mcp/auth_callback",
          scopes: ["energy:read"],
          state: "claude-state",
        },
        res as any,
      );
      expect(html).toContain("Returning to <strong>claude.ai</strong>");
      expect(res.setHeader).toHaveBeenCalledWith(
        "Content-Security-Policy",
        expect.stringContaining(
          "form-action 'self' https://claude.ai https://claude.com;",
        ),
      );
      const redirect = new URL(
        await provider.completeLink(flow, flow, "caller-key-value-1234"),
      );
      expect(redirect.origin + redirect.pathname).toBe(
        "https://claude.ai/api/mcp/auth_callback",
      );
      expect(redirect.searchParams.get("state")).toBe("claude-state");
      expect(redirect.searchParams.has("code")).toBe(true);
      expect(fetchImpl.mock.calls[0][1].headers["X-Api-Client"]).toBe(
        "oilpriceapi-claude-connector/0.1.0",
      );
    } finally {
      provider.close();
    }
  });
  it("keeps marking ChatGPT links as the OpenAI plugin", async () => {
    const { provider, client, fetchImpl } = await setup();
    try {
      const flow = await authorize(provider, client);
      await provider.completeLink(flow, flow, "caller-key-value-1234");
      expect(fetchImpl.mock.calls[0][1].headers["X-Api-Client"]).toBe(
        "oilpriceapi-openai-plugin/0.1.0",
      );
    } finally {
      provider.close();
    }
  });
  it("requires the exact protected resource and supported scopes", async () => {
    const { provider, client } = await setup();
    await expect(
      authorize(provider, client, {
        resource: new URL("https://other.example/mcp"),
      }),
    ).rejects.toThrow();
    await expect(
      authorize(provider, client, { scopes: ["energy:admin"] }),
    ).rejects.toThrow();
  });
  it("rejects cross-browser linking and consumes failed forms", async () => {
    const { provider, client, fetchImpl } = await setup(401);
    const flow = await authorize(provider, client);
    await expect(
      provider.completeLink(flow, "different", "caller-key-value-1234"),
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(
      provider.completeLink(flow, flow, "caller-key-value-1234"),
    ).rejects.toThrow();
    await expect(
      provider.completeLink(flow, flow, "caller-key-value-1234"),
    ).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each([403, 429, 500])(
    "fails closed when account validation returns %s",
    async (status) => {
      const { provider, client } = await setup(status);
      const flow = await authorize(provider, client);
      await expect(
        provider.completeLink(flow, flow, "caller-key-value-1234"),
      ).rejects.toThrow();
    },
  );
  it("rejects wrong verifier, redirect, resource and client before issuing tokens", async () => {
    const { provider, client, code } = await linked();
    await expect(
      provider.exchangeAuthorizationCode(
        client,
        code,
        "wrong",
        client.redirect_uris[0],
        new URL(origin + "/mcp"),
      ),
    ).rejects.toThrow();
    await expect(
      provider.exchangeAuthorizationCode(
        client,
        code,
        verifier,
        "https://other.example",
        new URL(origin + "/mcp"),
      ),
    ).rejects.toThrow();
    await expect(
      provider.exchangeAuthorizationCode(
        client,
        code,
        verifier,
        client.redirect_uris[0],
        new URL("https://other.example/mcp"),
      ),
    ).rejects.toThrow();
    await expect(
      provider.exchangeAuthorizationCode(
        { ...client, client_id: "other" },
        code,
        verifier,
        client.redirect_uris[0],
        new URL(origin + "/mcp"),
      ),
    ).rejects.toThrow();
  });
  it("rotates refresh grants and revokes the connected credential", async () => {
    const { provider, client, code } = await linked();
    const token = await provider.exchangeAuthorizationCode(
      client,
      code,
      verifier,
      client.redirect_uris[0],
      new URL(origin + "/mcp"),
    );
    const rotated = await provider.exchangeRefreshToken(
      client,
      token.refresh_token!,
      ["energy:read"],
      new URL(origin + "/mcp"),
    );
    await expect(
      provider.exchangeRefreshToken(
        client,
        token.refresh_token!,
        ["energy:read"],
        new URL(origin + "/mcp"),
      ),
    ).rejects.toThrow();
    await provider.revokeToken(client, { token: rotated.refresh_token! });
    await expect(
      provider.verifyAccessToken(rotated.access_token),
    ).rejects.toThrow();
    await expect(
      provider.verifyAccessToken(token.access_token),
    ).rejects.toThrow();
  });
  it("expires forms and access tokens", async () => {
    vi.useFakeTimers();
    const { provider, client } = await setup();
    const flow = await authorize(provider, client);
    vi.advanceTimersByTime(300_001);
    await expect(
      provider.completeLink(flow, flow, "caller-key-value-1234"),
    ).rejects.toThrow();
    const { provider: p, client: c, code } = await linked();
    const token = await p.exchangeAuthorizationCode(
      c,
      code,
      verifier,
      c.redirect_uris[0],
      new URL(origin + "/mcp"),
    );
    vi.advanceTimersByTime(3_600_001);
    await expect(p.verifyAccessToken(token.access_token)).rejects.toThrow();
  });
});

describe("client registration", () => {
  afterEach(() => vi.restoreAllMocks());
  it("accepts client_secret_post and keeps the SDK-issued secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const provider = new PluginOAuth(origin, vi.fn());
    try {
      const client = await provider.clientsStore.registerClient({
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "client_secret_post",
        client_secret: "sdk-issued-secret",
      });
      expect(client.token_endpoint_auth_method).toBe("client_secret_post");
      expect(client.client_secret).toBe("sdk-issued-secret");
      const event = JSON.parse(log.mock.calls.at(-1)![0]);
      expect(event).toMatchObject({
        event: "oauth_client_registered",
        redirect_hosts: ["claude.ai"],
        token_endpoint_auth_method: "client_secret_post",
      });
      expect(JSON.stringify(event)).not.toContain("sdk-issued-secret");
    } finally {
      provider.close();
    }
  });
  it("strips any secret from public clients", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const provider = new PluginOAuth(origin, vi.fn());
    try {
      const client = await provider.clientsStore.registerClient({
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
        client_secret: "should-not-survive",
      });
      expect(client.token_endpoint_auth_method).toBe("none");
      expect(client.client_secret).toBeUndefined();
    } finally {
      provider.close();
    }
  });
  it("logs why a registration was rejected, without the redirect path", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const provider = new PluginOAuth(origin, vi.fn());
    try {
      await expect(
        provider.clientsStore.registerClient({
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          token_endpoint_auth_method: "client_secret_basic",
        }),
      ).rejects.toThrow("client_secret_post");
      await expect(
        provider.clientsStore.registerClient({
          redirect_uris: ["https://evil.example/secret-path?token=x"],
          token_endpoint_auth_method: "none",
        }),
      ).rejects.toThrow("Claude callback");
      const events = log.mock.calls.map((c) => JSON.parse(c[0]));
      expect(events[0]).toMatchObject({
        event: "oauth_registration_rejected",
        token_endpoint_auth_method: "client_secret_basic",
      });
      expect(events[1]).toMatchObject({
        event: "oauth_registration_rejected",
        redirect_hosts: ["evil.example"],
      });
      expect(JSON.stringify(events)).not.toContain("secret-path");
    } finally {
      provider.close();
    }
  });
});

describe("/link outcome logging", () => {
  afterEach(() => vi.restoreAllMocks());
  it("logs why a link failed without logging the key", async () => {
    const express = (await import("express")).default;
    const { createOAuthApp } = await import("../pluginOAuth.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const provider = new PluginOAuth(origin, vi.fn());
    const app = createOAuthApp(provider);
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const response = await fetch(`http://127.0.0.1:${port}/link`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: "opa_oauth_flow=other-flow",
        },
        body: "flow=this-flow&key=caller-key-value-1234",
      });
      expect(response.status).toBe(400);
      const event = log.mock.calls
        .map((c) => JSON.parse(c[0]))
        .find((e) => e.event === "oauth_link_failed");
      expect(event).toMatchObject({
        message: "Authorization session mismatch",
        has_cookie: true,
        key_length: "caller-key-value-1234".length,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(
        "caller-key-value-1234",
      );
    } finally {
      server.close();
      provider.close();
    }
  });
});

describe("double-submitted link form", () => {
  it("returns the same redirect for a resubmit with the same key, after the cookie is cleared", async () => {
    const { provider, client } = await setup();
    try {
      const flow = await authorize(provider, client);
      const first = await provider.completeLink(
        flow,
        flow,
        "caller-key-value-1234",
      );
      // The success response cleared the cookie; the second POST has none.
      const second = await provider.completeLink(
        flow,
        undefined,
        "caller-key-value-1234",
      );
      expect(second).toBe(first);
      await expect(
        provider.completeLink(flow, undefined, "another-key-value-5678"),
      ).rejects.toThrow("Authorization session mismatch");
      await expect(
        provider.completeLink(
          "unknown-flow",
          undefined,
          "caller-key-value-1234",
        ),
      ).rejects.toThrow("Authorization session mismatch");
    } finally {
      provider.close();
    }
  });
  it("stops replaying the redirect after 60 seconds", async () => {
    vi.useFakeTimers();
    const { provider, client } = await setup();
    try {
      const flow = await authorize(provider, client);
      await provider.completeLink(flow, flow, "caller-key-value-1234");
      vi.advanceTimersByTime(61_000);
      await expect(
        provider.completeLink(flow, undefined, "caller-key-value-1234"),
      ).rejects.toThrow("Authorization session mismatch");
    } finally {
      provider.close();
      vi.useRealTimers();
    }
  });
  it("opens help links in a new tab", async () => {
    const { provider, client } = await setup();
    let html = "";
    const res = {
      cookie: vi.fn(),
      setHeader: vi.fn(),
      type: () => res,
      send: (s: string) => {
        html = s;
      },
    };
    try {
      await provider.authorize(
        client,
        {
          resource: new URL(origin + "/mcp"),
          codeChallenge: challenge,
          redirectUri: client.redirect_uris[0],
          scopes: ["energy:read"],
          state: "s",
        },
        res as any,
      );
      expect(html).toContain(
        '<a href="https://www.oilpriceapi.com/dashboard" target="_blank" rel="noopener noreferrer">Find your API key</a>',
      );
    } finally {
      provider.close();
    }
  });
});

describe("multi-platform OAuth, CIMD, step-up scopes, and 1-click bridge", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    "https://claude.com/api/mcp/auth_callback",
    "https://grok.com/connectors/oauth/callback",
    "https://x.ai/oauth/callback",
    "https://www.perplexity.ai/connectors/callback",
    "https://perplexity.ai/oauth/mcp",
    "https://smithery.ai/oauth/callback",
    "cursor://anysphere.cursor-retrieval/oauth",
    "vscode://vscode.mcp/callback",
    "windsurf://codeium.windsurf/oauth",
  ])("registers multi-platform callback %s", async (redirect) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const provider = new PluginOAuth(origin, vi.fn());
    try {
      const client = await provider.clientsStore.registerClient({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
      });
      expect(client.redirect_uris).toEqual([redirect]);
    } finally {
      provider.close();
    }
  });

  it("attributes platform connectors accurately in linkClient", () => {
    expect(linkClient("https://claude.ai/api/mcp/auth_callback")).toBe(
      "oilpriceapi-claude-connector/0.1.0",
    );
    expect(linkClient("https://claude.com/api/mcp/auth_callback")).toBe(
      "oilpriceapi-claude-connector/0.1.0",
    );
    expect(
      linkClient("https://chatgpt.com/connector_platform_oauth_redirect"),
    ).toBe("oilpriceapi-openai-plugin/0.1.0");
    expect(linkClient("https://grok.com/connectors/callback")).toBe(
      "oilpriceapi-grok-connector/0.2.0",
    );
    expect(linkClient("https://www.perplexity.ai/oauth/callback")).toBe(
      "oilpriceapi-perplexity-connector/0.2.0",
    );
    expect(linkClient("https://smithery.ai/oauth/callback")).toBe(
      "oilpriceapi-smithery-connector/0.2.0",
    );
    expect(linkClient("cursor://anysphere.cursor-retrieval/oauth")).toBe(
      "oilpriceapi-ide-connector/0.2.0",
    );
  });

  it("validates CIMD URLs strictly and resolves public CIMD metadata documents", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(isCimdClientId("https://agent.example.com/oauth/client.json")).toBe(
      true,
    );
    expect(isCimdClientId("http://agent.example.com/client.json")).toBe(false);
    expect(isCimdClientId("https://127.0.0.1/client.json")).toBe(false);
    expect(isCimdClientId("https://localhost/client.json")).toBe(false);
    expect(isCimdClientId("https://agent.example.com/")).toBe(false);

    const cimdUrl = "https://agent.example.com/oauth/client.json";
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          client_id: cimdUrl,
          client_name: "Example Agent",
          redirect_uris: ["https://app.agent.example.com/oauth/callback"],
          token_endpoint_auth_method: "none",
        }),
        { status: 200 },
      ),
    );
    const provider = new PluginOAuth(origin, fetchImpl as typeof fetch);
    try {
      const client = await provider.clientsStore.getClient(cimdUrl);
      expect(client).toMatchObject({
        client_id: cimdUrl,
        client_name: "Example Agent",
        redirect_uris: ["https://app.agent.example.com/oauth/callback"],
        token_endpoint_auth_method: "none",
      });
      // Cached on second lookup
      await provider.clientsStore.getClient(cimdUrl);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      provider.close();
    }
  });

  it("issues prefixed access tokens with step-up energy:write scope", async () => {
    const { provider, client } = await setup();
    try {
      const flow = await authorize(provider, client, {
        scopes: ["energy:read", "energy:write"],
      });
      const redirect = new URL(
        await provider.completeLink(flow, flow, "caller-key-value-1234"),
      );
      const code = redirect.searchParams.get("code")!;
      const tokens = await provider.exchangeAuthorizationCode(
        client,
        code,
        verifier,
        client.redirect_uris[0],
        new URL(origin + "/mcp"),
      );
      expect(tokens.access_token.startsWith(OAUTH_ACCESS_PREFIX)).toBe(true);
      expect(tokens.scope).toBe("energy:read energy:write");
      const resolved = await provider.resolveAccessToken(tokens.access_token);
      expect(resolved.scopes).toEqual(["energy:read", "energy:write"]);
      expect(resolved.key).toBe("caller-key-value-1234");
    } finally {
      provider.close();
    }
  });

  it("seals, opens, and completes 1-click encrypted bridge tokens", async () => {
    const secret = "test-shared-mcp-bridge-secret-32-bytes";
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "success", data: { usage: {} } })),
    );
    const provider = new PluginOAuth(origin, fetchImpl as typeof fetch, {
      linkSecret: secret,
    });
    try {
      const client = await provider.clientsStore.registerClient({
        redirect_uris: ["https://claude.com/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
      });
      let html = "";
      let flow = "";
      const res = {
        cookie: (_n: string, v: string) => {
          flow = v;
        },
        setHeader: vi.fn(),
        type: () => res,
        send: (s: string) => {
          html = s;
        },
      };
      await provider.authorize(
        client,
        {
          resource: new URL(origin + "/mcp"),
          codeChallenge: challenge,
          redirectUri: client.redirect_uris[0],
          scopes: ["energy:read"],
          state: "bridge-state",
        },
        res as any,
      );
      expect(html).toContain("https://www.oilpriceapi.com/auth/mcp-connect?");

      const token = sealBridgeToken(secret, {
        v: 1,
        flow,
        key: "caller-key-value-1234",
        exp: Date.now() + 60_000,
      });
      expect(token).not.toContain("caller-key-value-1234");
      expect(openBridgeToken("wrong-secret", token)).toBeUndefined();
      expect(openBridgeToken(secret, token)).toMatchObject({
        v: 1,
        flow,
        key: "caller-key-value-1234",
      });

      const redirect = new URL(await provider.completeBridgeLink(token, flow));
      expect(redirect.origin + redirect.pathname).toBe(
        "https://claude.com/api/mcp/auth_callback",
      );
      expect(redirect.searchParams.get("state")).toBe("bridge-state");
      expect(redirect.searchParams.has("code")).toBe(true);
    } finally {
      provider.close();
    }
  });

  it("serves RFC 9728 metadata with security headers and CORS on standalone createOAuthApp", async () => {
    const { createOAuthApp } = await import("../pluginOAuth.js");
    const provider = new PluginOAuth(origin, vi.fn());
    const app = createOAuthApp(provider);
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      for (const path of [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("access-control-allow-origin")).toBe("*");
        expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("referrer-policy")).toBe(
          "strict-origin-when-cross-origin",
        );
        expect(res.headers.get("content-security-policy")).toBe(
          "default-src 'none'; frame-ancestors 'none'",
        );
        expect(await res.json()).toEqual({
          resource: `${origin}/mcp`,
          authorization_servers: [`${origin}/`],
          bearer_methods_supported: ["header"],
          scopes_supported: ["energy:read", "energy:write"],
          resource_name: "OilPriceAPI",
          resource_documentation: "https://docs.oilpriceapi.com",
        });
      }

      const postRes = await fetch(
        `http://127.0.0.1:${port}/.well-known/oauth-protected-resource`,
        { method: "POST" },
      );
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    } finally {
      server.close();
      provider.close();
    }
  });

  it("defaults omitted RFC 8707 resource to this MCP endpoint across authorize, token, and refresh while still rejecting mismatched resources", async () => {
    const { createOAuthApp } = await import("../pluginOAuth.js");
    const { provider, client } = await setup();
    const app = createOAuthApp(provider);
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      // HTTP /authorize without resource= (OpenAI plugin connector behavior)
      const authParams = new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: client.redirect_uris[0],
        scope: "energy:read",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "openai-no-resource",
      });
      const authRes = await fetch(
        `http://127.0.0.1:${port}/authorize?${authParams.toString()}`,
        { redirect: "manual" },
      );
      expect(authRes.status).toBe(200);
      expect(await authRes.text()).toContain("Connect OilPriceAPI");

      // Provider-level flow omitting resource on authorize, code exchange, and refresh
      const flow = await authorize(provider, client, { resource: undefined });
      const redirect = new URL(
        await provider.completeLink(flow, flow, "caller-key-value-1234"),
      );
      const code = redirect.searchParams.get("code")!;

      const tokens = await provider.exchangeAuthorizationCode(
        client,
        code,
        verifier,
        client.redirect_uris[0],
        undefined,
      );
      expect(tokens.access_token.startsWith(OAUTH_ACCESS_PREFIX)).toBe(true);
      const verified = await provider.verifyAccessToken(tokens.access_token);
      expect(verified.resource.href).toBe(`${origin}/mcp`);

      // Explicit mismatched resource on refresh must still fail closed
      await expect(
        provider.exchangeRefreshToken(
          client,
          tokens.refresh_token!,
          ["energy:read"],
          new URL("https://other.example/mcp"),
        ),
      ).rejects.toThrow("Invalid refresh grant");

      // Omitted resource on refresh succeeds and remains bound to this MCP endpoint
      const refreshed = await provider.exchangeRefreshToken(
        client,
        tokens.refresh_token!,
        ["energy:read"],
        undefined,
      );
      const verifiedRefreshed = await provider.verifyAccessToken(
        refreshed.access_token,
      );
      expect(verifiedRefreshed.resource.href).toBe(`${origin}/mcp`);
    } finally {
      server.close();
      provider.close();
    }
  });
});
