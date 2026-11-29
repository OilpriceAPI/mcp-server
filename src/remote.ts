#!/usr/bin/env node
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { PluginOAuth, createOAuthApp } from "./pluginOAuth.js";
import { oauthPersistenceFromEnv } from "./oauthStore.js";
import {
  ACCOUNT_TOOLS,
  createEnergyServer,
  DemoCache,
  PLUGIN_VERSION,
} from "./energyPlugin.js";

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
function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}
export interface RemoteOptions {
  publicUrl: string;
  allowedOrigins?: string[];
  challenge?: string;
  fetchImpl?: typeof fetch;
  writeEvent?: (event: unknown) => void;
  rateLimit?: VelocityLimit;
  oauthRateLimit?: VelocityLimit;
  oauth?: PluginOAuth;
}
export function createRemoteServer(options: RemoteOptions) {
  const publicUrl = new URL(options.publicUrl);
  const cache = new DemoCache();
  const demoCatalogCache = new DemoCache();
  const oauthApp = options.oauth ? createOAuthApp(options.oauth) : undefined;
  const authLimit = new VelocityLimit(60);
  const authGlobalLimit =
    options.oauthRateLimit ?? new VelocityLimit(60, 60_000, 1);
  const limiter = options.rateLimit ?? new VelocityLimit();
  const globalLimiter = new VelocityLimit(300, 60_000, 1);
  const hashKey = randomBytes(32);
  let active = 0;
  const httpServer = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.method === "GET" && req.url === "/health")
        return json(res, 200, { status: "ok", version: PLUGIN_VERSION });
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
      if (
        req.headers.origin &&
        req.headers.origin !== publicUrl.origin &&
        !(options.allowedOrigins ?? []).includes(req.headers.origin)
      ) {
        edgeReject(403, "origin");
        return json(res, 403, { error: "Origin not allowed" });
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
        });
        return res.end(options.challenge);
      }
      const handoff =
        /^\/handoff\/(crude_refined|natural_gas|futures|marine|drilling|catalog)$/.exec(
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
          /^(?:\/authorize|\/token|\/register|\/revoke|\/link|\/.well-known\/oauth-)/.test(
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
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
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
        active >= 20
      ) {
        res.setHeader("Retry-After", "60");
        return json(res, 429, { error: "Request velocity limit reached" });
      }
      const authorization = req.headers.authorization;
      if (
        authorization &&
        !/^Bearer [A-Za-z0-9_.-]{16,256}$/.test(authorization)
      )
        return json(res, 401, { error: "Invalid bearer credential" });
      let key = authorization?.slice(7);
      if (key && options.oauth) {
        try {
          key = await options.oauth.credentialForAccessToken(key);
        } catch {
          res.setHeader(
            "WWW-Authenticate",
            `Bearer resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource/mcp"`,
          );
          return json(res, 401, {
            error: "Invalid or expired connection. Reconnect OilPriceAPI.",
          });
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
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return json(res, 400, { error: "Malformed JSON" });
        }
        if (Array.isArray(body))
          return json(res, 400, { error: "Batch requests are unsupported" });
        // Lazy auth: a tool handler can only answer with an HTTP-success tool result,
        // which never starts sign-in. Claude (and other MCP clients) start
        // OAuth only on a transport-level 401 with WWW-Authenticate.
        // https://claude.com/docs/connectors/building/lazy-authentication
        const call = body as { method?: unknown; params?: { name?: unknown } };
        if (
          !key &&
          options.oauth &&
          call?.method === "tools/call" &&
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
          const handoffCategory =
            call.params.name === "energy_futures_curve"
              ? "futures"
              : call.params.name === "energy_marine_fuels"
                ? "marine"
                : call.params.name === "energy_drilling"
                  ? "drilling"
                  : call.params.name === "energy_get_latest" ||
                      call.params.name === "energy_search_catalog"
                    ? "catalog"
                    : "crude_refined";
          res.setHeader(
            "WWW-Authenticate",
            `Bearer error="invalid_token", error_description="Connect an OilPriceAPI account for this dataset", resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource/mcp", scope="energy:read"`,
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
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        server = createEnergyServer({
          key,
          fetchImpl: options.fetchImpl,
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
  });
  const server = createRemoteServer({
    publicUrl,
    oauth,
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
