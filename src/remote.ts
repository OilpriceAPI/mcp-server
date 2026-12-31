#!/usr/bin/env node
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, createHmac, createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  API_SECURITY_HEADERS,
  OAUTH_ACCESS_PREFIX,
  PUBLIC_METADATA_CORS_HEADERS,
  PluginOAuth,
  SUPPORTED_SCOPES,
  buildProtectedResourceMetadata,
  createOAuthApp,
} from "./pluginOAuth.js";
import { oauthPersistenceFromEnv } from "./oauthStore.js";
import {
  ACCOUNT_TOOLS,
  HOSTED_TOOL_SUMMARIES,
  createEnergyServer,
  DemoCache,
  PLUGIN_VERSION,
  handoffCategoryForTool,
  requiresWriteScope,
} from "./energyPlugin.js";
import { createDemoProxyFetch } from "./demoProxyAuth.js";

const KEY_PATTERN = /^[A-Za-z0-9_.-]{16,256}$/;
const MAX_BATCH_SIZE = 20;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MCP_CORS_METHODS = "GET, HEAD, POST, DELETE, OPTIONS";
const MCP_CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, X-API-Key, X-OPA-Telemetry-Exclude";
const MCP_CORS_EXPOSE_HEADERS =
  "Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Per MCP Streamable HTTP (2025-03-26+), notifications (requests with no `id`)
 * and client JSON-RPC responses (no `method`, carrying `result` or `error`)
 * are acknowledged with HTTP 202 Accepted and no response body.
 */
function isNotificationOrClientResponse(item: unknown): boolean {
  if (!isPlainObject(item)) return false;
  if (!("method" in item) && ("result" in item || "error" in item)) {
    return true;
  }
  const hasId = "id" in item && item.id !== undefined;
  const method = typeof item.method === "string" ? item.method : "";
  return (
    !hasId && (method.startsWith("notifications/") || method === "initialized")
  );
}

function echoMcpSessionId(req: IncomingMessage, res: ServerResponse) {
  const raw = req.headers["mcp-session-id"];
  const sessionId = typeof raw === "string" ? raw.trim() : "";
  if (sessionId && SESSION_ID_PATTERN.test(sessionId)) {
    res.setHeader("Mcp-Session-Id", sessionId);
  }
}

export class VelocityLimit {
  private buckets = new Map<string, { count: number; end: number }>();
  constructor(
    private maximum = 30,
    private windowMs = 60_000,
    private maxBuckets = 10_000,
  ) {}
  allow(key: string, now = Date.now()): boolean {
    for (const [id, bucket] of this.buckets)
      if (bucket.end <= now) this.buckets.delete(id);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) return false;
      bucket = { count: 0, end: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    return ++bucket.count <= this.maximum;
  }
}

/**
 * Caches OilPriceAPI API-key validation results keyed strictly by SHA-256 hash
 * (never storing raw credentials) so programmatic clients using Bearer API keys
 * (OpenAI Responses API, Grok API, Perplexity Agent API, Gemini ADK, LangChain)
 * authenticate fast without hitting /v1/dashboard on every MCP tool call.
 */
class ApiKeyValidationCache {
  private entries = new Map<string, { valid: boolean; expires: number }>();
  constructor(
    private fetchImpl: typeof fetch = fetch,
    private maxEntries = 5_000,
  ) {}
  async verify(apiKey: string): Promise<boolean> {
    const id = createHash("sha256").update(apiKey).digest("hex");
    const now = Date.now();
    const hit = this.entries.get(id);
    if (hit && hit.expires > now) return hit.valid;

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 8_000);
    let valid = false;
    try {
      const fetchFn = this.fetchImpl;
      const response = await fetchFn(
        (process.env.OILPRICEAPI_BASE_URL ?? "https://api.oilpriceapi.com") +
          "/v1/dashboard",
        {
          headers: {
            Authorization: `Token ${apiKey}`,
            Accept: "application/json",
            "X-Api-Client": `oilpriceapi-hosted-mcp/${PLUGIN_VERSION}`,
          },
          signal: abort.signal,
        },
      );
      if (response.ok) {
        const payload = (await response.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        valid =
          payload?.status === "success" &&
          typeof payload.data === "object" &&
          payload.data !== null &&
          !Array.isArray(payload.data);
      }
    } catch {
      valid = false;
    } finally {
      clearTimeout(timer);
    }

    if (this.entries.size >= this.maxEntries) {
      for (const [k, v] of this.entries)
        if (v.expires <= now) this.entries.delete(k);
      const oldest = this.entries.keys().next().value;
      if (this.entries.size >= this.maxEntries && oldest)
        this.entries.delete(oldest);
    }
    // Cache valid keys for 5 min, invalid keys for 60 s to blunt brute force.
    this.entries.set(id, {
      valid,
      expires: now + (valid ? 300_000 : 60_000),
    });
    return valid;
  }
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
  headOnly = false,
) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...API_SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : JSON.stringify(body));
}

function buildServerCard(origin: string) {
  return {
    schemaVersion: "2025-11-25",
    name: "io.github.OilpriceAPI/hosted-energy",
    title: "OilPriceAPI Hosted Energy MCP Server",
    version: PLUGIN_VERSION,
    description:
      "Source-timestamped oil, gas, refined-product, futures, marine-fuel, fuel-surcharge, analytics, and energy-intelligence data for MCP clients. Keyless demo available.",
    endpoint: `${origin}/mcp`,
    transport: {
      type: "streamable-http",
      url: `${origin}/mcp`,
    },
    capabilities: {
      tools: true,
      resources: true,
      prompts: true,
    },
    authentication: {
      required: false,
      modes: [
        {
          type: "none",
          description:
            "Keyless demo access for supported energy benchmarks, catalog search, and reviewed product facts.",
        },
        {
          type: "oauth2",
          authorizationServerMetadata: `${origin}/.well-known/oauth-authorization-server`,
          protectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
          cimdSupported: true,
          dcrSupported: true,
          scopes: [...SUPPORTED_SCOPES],
        },
        {
          type: "apiKey",
          headers: ["Authorization: Token <OILPRICEAPI_KEY>", "Authorization: Bearer <OILPRICEAPI_KEY>", "X-API-Key: <OILPRICEAPI_KEY>"],
          description:
            "Direct OilPriceAPI key authentication for server-to-server agent frameworks (OpenAI Responses API, xAI Grok API, Perplexity Agent API, Gemini ADK, LangChain, Claude Code).",
        },
      ],
    },
    tools: HOSTED_TOOL_SUMMARIES.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
    })),
    documentation: "https://www.oilpriceapi.com/mcp",
    productFacts: "https://api.oilpriceapi.com/product-facts.json",
    repository: "https://github.com/OilpriceAPI/mcp-server",
    provider: {
      name: "OilPriceAPI",
      url: "https://www.oilpriceapi.com/",
      support: "https://www.oilpriceapi.com/support",
    },
  };
}

function buildMcpManifest(origin: string) {
  return {
    name: "oilpriceapi",
    title: "OilPriceAPI MCP server",
    version: PLUGIN_VERSION,
    description:
      "Source-timestamped energy prices, futures curves, marine fuels, carrier fuel surcharges, analytics, and supply intelligence for MCP clients. Keyless demo available.",
    registryName: "io.github.OilpriceAPI/hosted-energy",
    remotes: [
      {
        type: "streamable-http",
        url: `${origin}/mcp`,
      },
    ],
    packages: [
      {
        registryType: "npm",
        identifier: "oilpriceapi-mcp",
        transport: {
          type: "stdio",
        },
      },
    ],
    authentication: {
      required: false,
      methods: ["none", "oauth2", "api_key"],
      oauth: {
        protectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
        authorizationServerMetadata: `${origin}/.well-known/oauth-authorization-server`,
        cimdSupported: true,
        scopes: [...SUPPORTED_SCOPES],
      },
      apiKeyHeaders: ["Authorization: Token <key>", "Authorization: Bearer <key>", "X-API-Key: <key>"],
      note: "Latest supported benchmarks, catalog search, and product facts work without a key. History, futures, marine fuels, fuel surcharges, analytics, supply intelligence, alerts, and watches accept OAuth 2.1 or an OilPriceAPI key from https://www.oilpriceapi.com/auth/signup.",
    },
    tools: HOSTED_TOOL_SUMMARIES.map((t) => ({
      name: t.name,
      description: t.description,
    })),
    documentation: "https://www.oilpriceapi.com/mcp",
    serverCard: `${origin}/.well-known/mcp/server-card.json`,
    repository: "https://github.com/OilpriceAPI/mcp-server",
  };
}

function buildAiCatalog(origin: string) {
  return {
    specVersion: "1.0",
    host: {
      identifier: origin,
      displayName: "OilPriceAPI",
      documentationUrl: "https://www.oilpriceapi.com/mcp",
    },
    entries: [
      {
        url: `${origin}/.well-known/mcp/server-card.json`,
        type: "application/mcp-server-card+json",
        identifier: "urn:air:oilpriceapi.com:mcp:hosted-energy",
        displayName: "OilPriceAPI Hosted Energy MCP",
        description:
          "Source-timestamped oil, regional natural gas (Waha, Henry Hub, Dutch TTF, JKM), refined products, marine bunker fuels, futures curves, carbon allowances, and drilling intelligence. Keyless demo + OAuth 2.1.",
      },
    ],
  };
}

export interface RemoteOptions {
  publicUrl: string;
  allowedOrigins?: string[];
  challenge?: string;
  fetchImpl?: typeof fetch;
  writeEvent?: (event: unknown) => void;
  rateLimit?: VelocityLimit;
  globalRateLimit?: VelocityLimit;
  oauthRateLimit?: VelocityLimit;
  maxConcurrency?: number;
  oauth?: PluginOAuth;
  demoCache?: DemoCache;
  demoCatalogCache?: DemoCache;
  demoProxySecret?: string;
}
export function createRemoteServer(options: RemoteOptions) {
  const publicUrl = new URL(options.publicUrl);
  const cache = options.demoCache ?? new DemoCache();
  const demoCatalogCache = options.demoCatalogCache ?? new DemoCache();
  const toolFetch = createDemoProxyFetch(options.fetchImpl ?? fetch, {
    secret: options.demoProxySecret,
  });
  const apiKeyValidator = new ApiKeyValidationCache(options.fetchImpl ?? fetch);
  const oauthApp = options.oauth ? createOAuthApp(options.oauth) : undefined;
  const authLimit = new VelocityLimit(60);
  const authGlobalLimit =
    options.oauthRateLimit ?? new VelocityLimit(60, 60_000, 1);
  const limiter = options.rateLimit ?? new VelocityLimit(60);
  const globalLimiter =
    options.globalRateLimit ?? new VelocityLimit(1_200, 60_000, 1);
  const maxConcurrency = options.maxConcurrency ?? 100;
  const hashKey = randomBytes(32);
  let active = 0;

  const isAllowedOrigin = (origin: string | undefined): origin is string =>
    Boolean(
      origin &&
        (origin === publicUrl.origin ||
          (options.allowedOrigins ?? []).includes(origin)),
    );

  const setCorsHeaders = (
    req: IncomingMessage,
    res: ServerResponse,
    allowWildcard = false,
  ) => {
    const origin = req.headers.origin;
    if (isAllowedOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    } else if (allowWildcard) {
      res.setHeader("Access-Control-Allow-Origin", "*");
    } else {
      return;
    }
    res.setHeader("Access-Control-Allow-Methods", MCP_CORS_METHODS);
    res.setHeader("Access-Control-Allow-Headers", MCP_CORS_ALLOW_HEADERS);
    res.setHeader("Access-Control-Expose-Headers", MCP_CORS_EXPOSE_HEADERS);
    res.setHeader("Access-Control-Max-Age", "86400");
  };

  const httpServer = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      const pathname = (req.url ?? "/").split("?")[0];
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        pathname === "/health"
      ) {
        return json(
          res,
          200,
          { status: "ok", version: PLUGIN_VERSION },
          {},
          req.method === "HEAD",
        );
      }
      // Platform connectors call us server-to-server, so an edge rejection
      // is invisible to us unless it is logged.
      const edgeReject = (status: number, reason: string) => {
        options.writeEvent?.({
          event: "remote_edge_rejected",
          status,
          reason,
          method: req.method,
          path: (req.url ?? "").split("?")[0].slice(0, 120),
          host: String(req.headers.host ?? "").slice(0, 120),
          origin: String(req.headers.origin ?? "").slice(0, 120),
        });
      };
      if (req.headers.host !== publicUrl.host) {
        edgeReject(421, "host");
        return json(res, 421, { error: "Invalid host" });
      }
      // CORS preflight on /mcp and /.well-known/* has no side effects and must
      // answer 204 with CORS headers instead of 403 for arbitrary browser/client
      // probes while keeping strict Origin enforcement on state-bearing requests.
      if (
        req.method === "OPTIONS" &&
        (pathname === "/mcp" || pathname.startsWith("/.well-known/"))
      ) {
        setCorsHeaders(req, res, true);
        echoMcpSessionId(req, res);
        res.writeHead(204);
        return res.end();
      }
      // Public, unauthenticated read-only discovery metadata (RFC 9728 + MCP
      // discovery) must remain accessible cross-origin from any MCP client.
      if (
        pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp"
      ) {
        if (req.method === "GET" || req.method === "HEAD") {
          return json(
            res,
            200,
            buildProtectedResourceMetadata(publicUrl.origin),
            {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "public, max-age=3600",
              ...PUBLIC_METADATA_CORS_HEADERS,
            },
            req.method === "HEAD",
          );
        }
        if (req.headers.origin && !isAllowedOrigin(req.headers.origin)) {
          edgeReject(403, "origin");
          return json(res, 403, { error: "Origin not allowed" });
        }
        res.setHeader("Allow", "GET, HEAD, OPTIONS");
        return json(res, 405, {
          error: "method_not_allowed",
          error_description:
            "Use GET or HEAD to read OAuth protected resource metadata",
        });
      }
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        pathname === "/.well-known/mcp/server-card.json"
      ) {
        return json(
          res,
          200,
          buildServerCard(publicUrl.origin),
          {
            "Content-Type": "application/mcp-server-card+json; charset=utf-8",
            "Cache-Control": "public, max-age=300",
            ...PUBLIC_METADATA_CORS_HEADERS,
          },
          req.method === "HEAD",
        );
      }
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        pathname === "/.well-known/ai-catalog.json"
      ) {
        return json(
          res,
          200,
          buildAiCatalog(publicUrl.origin),
          {
            "Content-Type": "application/ai-catalog+json; charset=utf-8",
            "Cache-Control": "public, max-age=300",
            ...PUBLIC_METADATA_CORS_HEADERS,
          },
          req.method === "HEAD",
        );
      }
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        pathname === "/.well-known/mcp.json"
      ) {
        return json(
          res,
          200,
          buildMcpManifest(publicUrl.origin),
          {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=300",
            ...PUBLIC_METADATA_CORS_HEADERS,
          },
          req.method === "HEAD",
        );
      }

      const isPublicOAuthMetadataGet =
        (req.method === "GET" || req.method === "HEAD") &&
        pathname === "/.well-known/oauth-authorization-server";
      if (
        req.headers.origin &&
        !isAllowedOrigin(req.headers.origin) &&
        !isPublicOAuthMetadataGet
      ) {
        edgeReject(403, "origin");
        return json(res, 403, { error: "Origin not allowed" });
      }
      if (!isPublicOAuthMetadataGet) {
        setCorsHeaders(req, res);
      }

      if (
        req.method === "OPTIONS" &&
        /^(?:\/register$|\/token$|\/revoke$)/.test(req.url ?? "")
      ) {
        res.writeHead(204);
        return res.end();
      }

      if (
        req.method === "GET" &&
        req.url === "/.well-known/openai-apps-challenge"
      ) {
        if (!options.challenge)
          return json(res, 404, {
            error: "Verification challenge not configured",
          });
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
          ...API_SECURITY_HEADERS,
        });
        return res.end(options.challenge);
      }
      const handoff =
        /^\/handoff\/(crude_refined|natural_gas|futures|marine|drilling|catalog|surcharges|analytics|supply|alerts|brief)$/.exec(
          req.url ?? "",
        );
      if (req.method === "GET" && handoff) {
        if (!authLimit.allow(req.socket.remoteAddress ?? "unknown")) {
          res.setHeader("Retry-After", "60");
          return json(res, 429, { error: "Handoff velocity limit reached" });
        }
        // A navigation signal is not proof of a distinct person. Prefetches,
        // scanners and internal probes must not become handoff conversions.
        if (
          req.headers["sec-fetch-mode"] === "navigate" &&
          req.headers["sec-fetch-dest"] === "document" &&
          req.headers["sec-fetch-user"] === "?1" &&
          req.headers["x-opa-telemetry-exclude"] !== "1"
        ) {
          try {
            options.writeEvent?.({
              event: "plugin_handoff_visit",
              dataset_category: handoff[1],
              plugin_version: PLUGIN_VERSION,
              population: "browser_navigation_proxy",
            });
          } catch {
            /* Navigation survives analytics failure. */
          }
        }
        res.writeHead(303, {
          Location: `https://www.oilpriceapi.com/auth/signup?utm_source=openai-plugin&utm_medium=plugin&utm_campaign=energy-markets&utm_content=${handoff[1]}`,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        return res.end();
      }
      if (req.url !== "/mcp") {
        if (
          oauthApp &&
          /^(?:\/authorize|\/token|\/register|\/revoke|\/link(?:\/callback)?|\/.well-known\/oauth-)/.test(
            req.url ?? "",
          )
        ) {
          if (
            !authGlobalLimit.allow("oauth") ||
            !authLimit.allow(req.socket.remoteAddress ?? "unknown")
          ) {
            res.setHeader("Retry-After", "60");
            edgeReject(429, "oauth_velocity");
            return json(res, 429, {
              error: "Authorization velocity limit reached",
            });
          }
          res.on("finish", () => {
            if (res.statusCode >= 400) edgeReject(res.statusCode, "oauth");
          });
          oauthApp(req, res);
          return;
        }
        edgeReject(404, "not_found");
        return json(res, 404, { error: "Not found" });
      }
      if (req.method === "GET") {
        const accept = String(req.headers.accept ?? "").toLowerCase();
        if (accept.includes("text/html") && !accept.includes("text/event-stream")) {
          const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>OilPriceAPI Hosted MCP Server</title>
<meta name="description" content="Hosted Streamable HTTP Model Context Protocol (MCP) server for OilPriceAPI energy, crude oil, gas, bunker, and spread data.">
<link rel="canonical" href="https://www.oilpriceapi.com/mcp">
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;line-height:1.6;color:#0f172a;background:#f8fafc}code,pre{background:#0f172a;color:#e2e8f0;padding:2px 6px;border-radius:6px;font-size:14px}pre{padding:14px;overflow-x:auto}a{color:#ea580c;font-weight:600}</style>
</head>
<body>
<h1>OilPriceAPI Hosted MCP Server</h1>
<p>This endpoint speaks <strong>Model Context Protocol (MCP) over Streamable HTTP (<code>POST</code>)</strong>. Point Claude, Cursor, ChatGPT, or your MCP client directly at:</p>
<pre>https://mcp.oilpriceapi.com/mcp</pre>
<p>Latest demo benchmarks and catalog search work without credentials; full history, futures curves, spreads, marine fuels, and drilling intelligence authenticate via OAuth 2.1 or <code>X-API-Key</code>.</p>
<ul>
<li><a href="https://www.oilpriceapi.com/mcp">MCP Setup Guide &amp; Client Configs</a></li>
<li><a href="https://docs.oilpriceapi.com/guides/ai-agents">AI Agent Integration Guide</a></li>
<li><a href="https://www.oilpriceapi.com/.well-known/mcp.json">Machine-Readable MCP Discovery Manifest</a></li>
<li><a href="https://docs.oilpriceapi.com/">OilPriceAPI Documentation</a></li>
</ul>
</body>
</html>`;
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "public, max-age=300");
          res.setHeader("Vary", "Accept");
          res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
          res.setHeader(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
          );
          return res.end(html);
        }
      }
      if (req.method === "HEAD") {
        echoMcpSessionId(req, res);
        res.writeHead(200, {
          "Cache-Control": "public, max-age=300",
          Allow: MCP_CORS_METHODS,
        });
        return res.end();
      }
      if (req.method === "DELETE") {
        // Stateless Streamable HTTP server: cleanly acknowledge session teardown.
        echoMcpSessionId(req, res);
        res.writeHead(204);
        return res.end();
      }
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST, DELETE, OPTIONS");
        return json(res, 405, { error: "Use Streamable HTTP POST" });
      }
      // Forwarding headers are untrusted. The edge can add stricter per-client
      // limits, but this process always bounds the connected peer and total load.
      const peer = createHmac("sha256", hashKey)
        .update(req.socket.remoteAddress ?? "unknown")
        .digest("hex");
      if (
        !globalLimiter.allow("global") ||
        !limiter.allow(peer) ||
        active >= maxConcurrency
      ) {
        res.setHeader("Retry-After", "60");
        return json(res, 429, { error: "Request velocity limit reached" });
      }

      // Dual authentication:
      // 1. Direct OilPriceAPI key via X-API-Key or Authorization: Token <key>
      // 2. OAuth 2.1 access token (opa_oa_*) or programmatic Bearer API key
      const rawApiKeyHeader =
        typeof req.headers["x-api-key"] === "string"
          ? req.headers["x-api-key"].trim()
          : undefined;
      const authorization = req.headers.authorization;
      let key: string | undefined;
      let scopes: string[] | undefined;

      if (rawApiKeyHeader) {
        if (!KEY_PATTERN.test(rawApiKeyHeader)) {
          return json(res, 401, { error: "Invalid API key credential" });
        }
        key = rawApiKeyHeader;
        scopes = [...SUPPORTED_SCOPES];
      } else if (authorization) {
        const tokenMatch = /^Token ([A-Za-z0-9_.-]{16,256})$/.exec(
          authorization,
        );
        const bearerMatch = /^Bearer ([A-Za-z0-9_.-]{16,256})$/.exec(
          authorization,
        );
        if (tokenMatch) {
          key = tokenMatch[1];
          scopes = [...SUPPORTED_SCOPES];
        } else if (bearerMatch) {
          const bearer = bearerMatch[1];
          if (!options.oauth) {
            key = bearer;
            scopes = [...SUPPORTED_SCOPES];
          } else if (bearer.startsWith(OAUTH_ACCESS_PREFIX)) {
            try {
              const resolved = await options.oauth.resolveAccessToken(bearer);
              key = resolved.key;
              scopes = resolved.scopes;
            } catch {
              res.setHeader(
                "WWW-Authenticate",
                `Bearer error="invalid_token", error_description="Invalid or expired connection. Reconnect OilPriceAPI.", resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource/mcp"`,
              );
              return json(res, 401, {
                error: "invalid_token",
                error_description:
                  "Invalid or expired connection. Reconnect OilPriceAPI.",
              });
            }
          } else {
            // Unprefixed Bearer: check legacy OAuth token store first, then
            // validate as a direct OilPriceAPI API key for server-to-server
            // agent frameworks (OpenAI Responses API, Grok API, Perplexity).
            try {
              const resolved = await options.oauth.resolveAccessToken(bearer);
              key = resolved.key;
              scopes = resolved.scopes;
            } catch {
              const validApiKey = await apiKeyValidator.verify(bearer);
              if (validApiKey) {
                key = bearer;
                scopes = [...SUPPORTED_SCOPES];
              } else {
                res.setHeader(
                  "WWW-Authenticate",
                  `Bearer error="invalid_token", error_description="Invalid or expired connection. Reconnect OilPriceAPI.", resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource/mcp"`,
                );
                return json(res, 401, {
                  error: "invalid_token",
                  error_description:
                    "Invalid or expired connection. Reconnect OilPriceAPI.",
                });
              }
            }
          }
        } else {
          return json(res, 401, { error: "Invalid bearer credential" });
        }
      }

      if (
        !req.headers["content-type"]
          ?.toLowerCase()
          .startsWith("application/json")
      )
        return json(res, 415, { error: "JSON required" });
      if (Number(req.headers["content-length"] ?? 0) > 16_384)
        return json(res, 413, { error: "Request too large" });
      active++;
      const abort = new AbortController();
      const timer = setTimeout(() => {
        abort.abort();
        if (!res.writableEnded)
          json(res, 408, { error: "Request deadline exceeded" });
      }, 20_000);
      let server: ReturnType<typeof createEnergyServer> | undefined;
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          if (abort.signal.aborted) return;
          size += chunk.length;
          if (size > 16_384)
            return json(res, 413, { error: "Request too large" });
          chunks.push(Buffer.from(chunk));
        }
        const rawText = Buffer.concat(chunks)
          .toString("utf8")
          .replace(/^\uFEFF/, "")
          .trim();
        let body: unknown;
        try {
          if (!rawText) throw new Error("Empty body");
          body = JSON.parse(rawText);
        } catch {
          return json(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Malformed JSON" },
          });
        }
        const isBatch = Array.isArray(body);
        if (!isBatch && !isPlainObject(body)) {
          return json(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message:
                "Invalid Request: expected JSON-RPC object or batch array",
            },
          });
        }
        const items: unknown[] = Array.isArray(body) ? body : [body];
        if (items.length === 0 || items.length > MAX_BATCH_SIZE) {
          return json(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message:
                items.length === 0
                  ? "Invalid Request: JSON-RPC batch array cannot be empty"
                  : `Invalid Request: JSON-RPC batch exceeds maximum of ${MAX_BATCH_SIZE} messages`,
            },
          });
        }

        // Lazy auth: a tool handler can only answer with an HTTP-success tool result,
        // which never starts sign-in. Claude (and other MCP clients) start
        // OAuth only on a transport-level 401 with WWW-Authenticate.
        // https://claude.com/docs/connectors/building/lazy-authentication
        for (const item of items) {
          if (!isPlainObject(item)) continue;
          const call = item as {
            method?: unknown;
            params?: { name?: unknown; arguments?: Record<string, unknown> };
          };
          if (
            !key &&
            options.oauth &&
            call.method === "tools/call" &&
            typeof call.params?.name === "string" &&
            ACCOUNT_TOOLS.has(call.params.name)
          ) {
            options.writeEvent?.({
              event: "plugin_auth_challenge",
              tool: call.params.name,
              population:
                req.headers["x-opa-telemetry-exclude"] === "1"
                  ? "internal_test"
                  : "unclassified",
            });
            const handoffCategory = handoffCategoryForTool(
              call.params.name,
              call.params.arguments,
            );
            const neededScope = requiresWriteScope(
              call.params.name,
              call.params.arguments,
            )
              ? "energy:read energy:write"
              : "energy:read";
            res.setHeader(
              "WWW-Authenticate",
              `Bearer error="invalid_token", error_description="Connect an OilPriceAPI account for this dataset", resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource/mcp", scope="${neededScope}"`,
            );
            return json(res, 401, {
              error: "invalid_token",
              error_description:
                "Connect an OilPriceAPI account for this dataset",
              pricing_url:
                "https://www.oilpriceapi.com/pricing?utm_source=mcp&utm_medium=hosted_401",
              signup_url:
                "https://www.oilpriceapi.com/auth/signup?utm_source=mcp&utm_medium=hosted_401",
              handoff_url: `${publicUrl.origin}/handoff/${handoffCategory}`,
            });
          }

          // Step-up authorization (RFC 6750 + MCP OAuth 2.1): authenticated
          // read-only connections calling a write action receive 403 insufficient_scope
          // so MCP clients prompt the user to approve energy:write.
          if (
            key &&
            options.oauth &&
            scopes &&
            call.method === "tools/call" &&
            typeof call.params?.name === "string" &&
            requiresWriteScope(call.params.name, call.params.arguments) &&
            !scopes.includes("energy:write")
          ) {
            res.setHeader(
              "WWW-Authenticate",
              `Bearer error="insufficient_scope", error_description="Write access is required to create or delete alerts and watches", resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource/mcp", scope="energy:read energy:write"`,
            );
            return json(res, 403, {
              error: "insufficient_scope",
              error_description:
                "Write access (energy:write) is required to create or delete alerts and watches.",
              required_scope: "energy:read energy:write",
            });
          }
        }

        echoMcpSessionId(req, res);

        const buildServer = () =>
          createEnergyServer({
            key,
            scopes,
            fetchImpl: toolFetch,
            demoCache: cache,
            demoCatalogCache,
            signal: abort.signal,
            resourceUrl: publicUrl.origin + "/mcp",
            writeEvent: (event) =>
              options.writeEvent?.({
                ...event,
                population:
                  req.headers["x-opa-telemetry-exclude"] === "1"
                    ? "internal_test"
                    : "unclassified",
              }),
          });

        if (isBatch) {
          if (items.every(isNotificationOrClientResponse)) {
            res.writeHead(202);
            return res.end();
          }
          const protocolVersionHeader =
            typeof req.headers["mcp-protocol-version"] === "string"
              ? req.headers["mcp-protocol-version"]
              : undefined;
          const responses: unknown[] = [];
          for (const item of items) {
            if (abort.signal.aborted) return;
            if (isNotificationOrClientResponse(item)) continue;
            if (!isPlainObject(item)) {
              responses.push({
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32600,
                  message: "Invalid Request: expected JSON-RPC object",
                },
              });
              continue;
            }
            const itemTransport = new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: undefined,
              enableJsonResponse: true,
            });
            const itemServer = buildServer();
            try {
              await itemServer.connect(itemTransport);
              const subHeaders: Record<string, string> = {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
              };
              if (protocolVersionHeader) {
                subHeaders["MCP-Protocol-Version"] = protocolVersionHeader;
              }
              const subRes = await itemTransport.handleRequest(
                new Request(publicUrl.origin + "/mcp", {
                  method: "POST",
                  headers: subHeaders,
                }),
                { parsedBody: item },
              );
              if (subRes.status !== 202) {
                const parsedItem = await subRes.json().catch(() => null);
                if (parsedItem !== null) responses.push(parsedItem);
              }
            } finally {
              await itemServer.close();
            }
          }
          if (abort.signal.aborted || res.writableEnded) return;
          if (responses.length === 0) {
            res.writeHead(202);
            return res.end();
          }
          return json(res, 200, responses);
        }

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.setHeader("Referrer-Policy", API_SECURITY_HEADERS["Referrer-Policy"]);
        res.setHeader(
          "Content-Security-Policy",
          API_SECURITY_HEADERS["Content-Security-Policy"],
        );
        server = buildServer();
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch {
        if (!res.headersSent) json(res, 500, { error: "Request failed" });
      } finally {
        clearTimeout(timer);
        await server?.close();
        active--;
      }
    },
  );
  httpServer.on("close", () => options.oauth?.close());
  httpServer.requestTimeout = 20_000;
  httpServer.headersTimeout = 10_000;
  httpServer.maxHeadersCount = 40;
  return httpServer;
}
export async function startRemote() {
  if (process.env.OILPRICEAPI_KEY || process.env.OIL_PRICE_API_KEY)
    throw new Error(
      "Remote service must not have a shared OilPriceAPI credential",
    );
  const publicUrl = process.env.OILPRICEAPI_MCP_PUBLIC_URL;
  if (!publicUrl || new URL(publicUrl).protocol !== "https:")
    throw new Error("OILPRICEAPI_MCP_PUBLIC_URL must be stable HTTPS");
  // Fails closed: production refuses to start without a durable store and an
  // encryption key, so connections survive deploys (#155).
  const persistence = await oauthPersistenceFromEnv();
  console.log(
    JSON.stringify({
      event: "oauth_store_ready",
      durable: persistence.store.durable,
    }),
  );
  const oauth = new PluginOAuth(publicUrl, fetch, {
    persistence,
    capacity: persistence.store.durable ? 50_000 : 1000,
    linkSecret: process.env.OILPRICEAPI_MCP_LINK_SECRET || undefined,
  });
  const server = createRemoteServer({
    publicUrl,
    oauth,
    demoProxySecret:
      process.env.MCP_DEMO_PROXY_SECRET ||
      process.env.OILPRICEAPI_MCP_LINK_SECRET ||
      process.env.MCP_OAUTH_LINK_SECRET ||
      undefined,
    challenge: process.env.OPENAI_APPS_CHALLENGE,
    allowedOrigins: (process.env.MCP_ALLOWED_ORIGINS ?? "")
      .split(",")
      .filter(Boolean),
    writeEvent: (event) => console.log(JSON.stringify(event)),
  });
  server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
  const shutdown = () =>
    server.close(() =>
      persistence.store.close().finally(() => process.exit(0)),
    );
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  startRemote().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
