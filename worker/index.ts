import "./preload.js";
import { handleAsNodeRequest } from "cloudflare:node";
import { createRemoteServer } from "../src/remote.js";
import { DemoCache } from "../src/energyPlugin.js";
import { PluginOAuth } from "../src/pluginOAuth.js";
import { Sealer } from "../src/oauthStore.js";
import { D1OAuthStore, type D1Like } from "./d1OAuthStore.js";
import { D1DemoCacheStore } from "./d1DemoCacheStore.js";

interface Env {
  OAUTH_DB: D1Like;
  OILPRICEAPI_MCP_PUBLIC_URL: string;
  OILPRICEAPI_MCP_OAUTH_ENCRYPTION_KEY: string;
  OILPRICEAPI_MCP_LINK_SECRET?: string;
  MCP_DEMO_PROXY_SECRET?: string;
  MCP_OAUTH_LINK_SECRET?: string;
  MCP_ALLOWED_ORIGINS?: string;
  OPENAI_APPS_CHALLENGE?: string;
  OILPRICEAPI_KEY?: string;
  OIL_PRICE_API_KEY?: string;
}

// Routing key for the in-isolate node:http server, not a network port.
const PORT = 8080;
let booted: Promise<void> | undefined;

function boot(env: Env): Promise<void> {
  if (env.OILPRICEAPI_KEY || env.OIL_PRICE_API_KEY)
    throw new Error("Remote service must not have a shared OilPriceAPI credential");
  const publicUrl = env.OILPRICEAPI_MCP_PUBLIC_URL;
  if (!publicUrl || new URL(publicUrl).protocol !== "https:")
    throw new Error("OILPRICEAPI_MCP_PUBLIC_URL must be stable HTTPS");
  const sealer = Sealer.fromEnv(env.OILPRICEAPI_MCP_OAUTH_ENCRYPTION_KEY);
  if (!sealer)
    throw new Error("OILPRICEAPI_MCP_OAUTH_ENCRYPTION_KEY is required");

  const store = new D1OAuthStore(env.OAUTH_DB);
  const demoCacheStore = new D1DemoCacheStore(env.OAUTH_DB);
  // Wrap global fetch so invoking it as a stored callback/property never binds
  // a non-global `this` receiver (workerd throws TypeError: Illegal invocation).
  const workerFetch: typeof fetch = (input, init) => fetch(input, init);
  const oauth = new PluginOAuth(publicUrl, workerFetch, {
    persistence: { store, sealer },
    capacity: 50_000,
    linkSecret: env.OILPRICEAPI_MCP_LINK_SECRET || undefined,
    // Expired rows are pruned by the cron trigger instead of a timer.
    backgroundPrune: false,
  });
  const server = createRemoteServer({
    publicUrl,
    oauth,
    fetchImpl: workerFetch,
    demoCache: new DemoCache({ store: demoCacheStore, key: "demo_prices" }),
    demoCatalogCache: new DemoCache({
      store: demoCacheStore,
      key: "demo_commodities",
    }),
    demoProxySecret:
      env.MCP_DEMO_PROXY_SECRET ||
      env.OILPRICEAPI_MCP_LINK_SECRET ||
      env.MCP_OAUTH_LINK_SECRET ||
      undefined,
    challenge: env.OPENAI_APPS_CHALLENGE,
    allowedOrigins: (env.MCP_ALLOWED_ORIGINS ?? "").split(",").filter(Boolean),
    writeEvent: (event) => console.log(JSON.stringify(event)),
  });
  return new Promise((resolve) => server.listen(PORT, resolve));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    booted ??= boot(env).catch((error) => {
      booted = undefined;
      throw error;
    });
    await booted;
    return handleAsNodeRequest(PORT, request);
  },

  async scheduled(_controller: unknown, env: Env): Promise<void> {
    const now = Date.now();
    const store = new D1OAuthStore(env.OAUTH_DB);
    const demoCacheStore = new D1DemoCacheStore(env.OAUTH_DB);
    await store.prune(now);
    await demoCacheStore.prune(now);
    console.log(JSON.stringify({ event: "oauth_store_pruned" }));
  },
};
