import express, { type Response } from "express";
import {
  randomBytes,
  createHash,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from "node:crypto";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTokenError,
  InvalidRequestError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  MemoryOAuthStore,
  Sealer,
  type OAuthPersistence,
  type OAuthStore,
  type RecordKind,
  type StoredRecord,
} from "./oauthStore.js";

export const OAUTH_ACCESS_PREFIX = "opa_oa_";
export const SUPPORTED_SCOPES = ["energy:read", "energy:write"] as const;
export type SupportedScope = (typeof SUPPORTED_SCOPES)[number];

export const API_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
} as const;

export const PUBLIC_METADATA_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, MCP-Protocol-Version",
} as const;

export function buildProtectedResourceMetadata(origin: string) {
  const normalizedOrigin = new URL(origin).origin;
  return {
    resource: `${normalizedOrigin}/mcp`,
    authorization_servers: [`${normalizedOrigin}/`],
    bearer_methods_supported: ["header"],
    scopes_supported: [...SUPPORTED_SCOPES],
    resource_name: "OilPriceAPI",
    resource_documentation: "https://docs.oilpriceapi.com",
  };
}

const opaque = () => randomBytes(32).toString("base64url");
const hash = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const CLIENT_TTL = 90 * 86400000;
const ACCESS_TTL = 3_600_000;
const REFRESH_TTL = 90 * 86400000;
const CIMD_CACHE_TTL = 600_000;
const CIMD_MAX_ENTRIES = 500;
const CIMD_MAX_BYTES = 16_384;

const NATIVE_IDE_SCHEMES = new Set([
  "cursor:",
  "vscode:",
  "vscode-insiders:",
  "windsurf:",
]);

interface StoredParams {
  state?: string;
  scopes?: string[];
  codeChallenge: string;
  redirectUri: string;
  resource?: string;
}
interface Grant {
  params: StoredParams;
  key?: string;
}
interface Token {
  key: string;
  resource: string;
  scopes?: string[];
}
export interface ResolvedAccessToken {
  key: string;
  scopes: string[];
  clientId: string;
  resource: string;
}

export interface BridgeTokenPayload {
  v: 1;
  flow: string;
  key: string;
  exp: number;
}

function bridgeKey(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

/**
 * Encrypts a short-lived one-click account-link payload using AES-256-GCM.
 * Wire format: base64url(iv[12] || authTag[16] || ciphertext).
 * Matches the Ruby OpenSSL::Cipher("aes-256-gcm") bridge in oilpriceapi-api.
 */
export function sealBridgeToken(
  secret: string,
  payload: BridgeTokenPayload,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", bridgeKey(secret), iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

export function openBridgeToken(
  secret: string,
  token: string,
): BridgeTokenPayload | undefined {
  if (!secret || !token || token.length > 4096) return undefined;
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length < 29) return undefined;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", bridgeKey(secret), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(decrypted) as Partial<BridgeTokenPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.flow !== "string" ||
      typeof parsed.key !== "string" ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp)
    ) {
      return undefined;
    }
    return parsed as BridgeTokenPayload;
  } catch {
    return undefined;
  }
}

function normalizeScopes(scopes?: string[]): SupportedScope[] {
  if (!scopes || scopes.length === 0) return ["energy:read"];
  const unique = [...new Set(scopes)];
  for (const scope of unique) {
    if (!SUPPORTED_SCOPES.includes(scope as SupportedScope)) {
      throw new InvalidScopeError(
        `Unsupported scope '${scope}'. Supported scopes: ${SUPPORTED_SCOPES.join(", ")}.`,
      );
    }
  }
  return unique as SupportedScope[];
}

function isLoopbackRedirect(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  );
}

function isNativeIdeRedirect(url: URL): boolean {
  return NATIVE_IDE_SCHEMES.has(url.protocol) && Boolean(url.hostname || url.pathname);
}

function isAllowedPlatformRedirect(url: URL): boolean {
  if (url.username || url.password || url.hash) return false;
  if (isLoopbackRedirect(url) || isNativeIdeRedirect(url)) return true;
  if (url.protocol !== "https:") return false;

  const openai =
    url.hostname === "chatgpt.com" &&
    (url.pathname === "/connector_platform_oauth_redirect" ||
      /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(url.pathname));
  // Hosted Claude apps (web, Desktop, mobile, Cowork) use fixed callbacks on
  // claude.ai and claude.com.
  const claude =
    (url.hostname === "claude.ai" || url.hostname === "claude.com") &&
    url.pathname === "/api/mcp/auth_callback" &&
    !url.search;
  const grok =
    (url.hostname === "grok.com" || url.hostname === "x.ai") &&
    url.pathname.length > 1 &&
    !url.search;
  const perplexity =
    (url.hostname === "perplexity.ai" ||
      url.hostname === "www.perplexity.ai") &&
    url.pathname.length > 1 &&
    !url.search;
  const smithery =
    (url.hostname === "smithery.ai" ||
      url.hostname === "server.smithery.ai") &&
    url.pathname.length > 1 &&
    !url.search;
  const everplugged =
    url.hostname === "everplugged.com" &&
    url.pathname === "/api/connect/callback" &&
    !url.search;

  return openai || claude || grok || perplexity || smithery || everplugged;
}

/**
 * Checks whether a client_id is a valid Client ID Metadata Document (CIMD)
 * HTTPS URL per MCP 2025-11-25, with strict SSRF host exclusions.
 */
export function isCimdClientId(id: string): boolean {
  if (!id.startsWith("https://") || id.length > 512) return false;
  let url: URL;
  try {
    url = new URL(id);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname === "/" ||
    !url.hostname.includes(".")
  ) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("[") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host)
  ) {
    return false;
  }
  return true;
}

function redirectOriginForCsp(redirectUri: string): string {
  const url = new URL(redirectUri);
  if (url.protocol === "https:") {
    // Chromium enforces CSP form-action across every 302 hop in a form POST
    // redirect chain; OAuth callbacks relay across sibling platform hostnames
    // (e.g. chatgpt.com -> platform.openai.com, claude.ai <-> claude.com).
    const host = url.hostname.toLowerCase();
    if (host === "chatgpt.com") {
      return "https://chatgpt.com https://platform.openai.com https://chat.openai.com https://auth.openai.com";
    }
    if (host === "claude.ai" || host === "claude.com") {
      return "https://claude.ai https://claude.com";
    }
    if (host === "grok.com" || host === "x.ai") {
      return "https://grok.com https://x.ai";
    }
    return url.origin;
  }
  if (url.protocol === "http:") return url.origin;
  return url.protocol;
}

function redirectDisplayHost(redirectUri: string): string {
  const url = new URL(redirectUri);
  if (url.protocol === "https:" || url.protocol === "http:") return url.host;
  return `${url.protocol}//${url.host || url.pathname.replace(/^\/+/, "")}`;
}

const storeParams = (
  params: AuthorizationParams,
  defaultResource: string,
): StoredParams => ({
  state: params.state,
  scopes: params.scopes,
  codeChallenge: params.codeChallenge,
  redirectUri: params.redirectUri,
  resource: params.resource?.href ?? defaultResource,
});
export interface PluginOAuthOptions {
  /** Durable store plus the sealer that encrypts every row's payload. */
  persistence?: OAuthPersistence;
  /** Maximum live rows per kind before new authorizations are refused. */
  capacity?: number;
  /** Shared secret with oilpriceapi-api for 1-click signed account-link callbacks. */
  linkSecret?: string;
  /**
   * Prune expired rows on a 30 s timer (default true). Hosts without
   * long-lived processes, such as Cloudflare Workers, prune on a cron instead.
   */
  backgroundPrune?: boolean;
}
export class PluginOAuth implements OAuthServerProvider {
  private store: OAuthStore;
  private sealer: Sealer;
  private capacityLimit: number;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private cimdCache = new Map<
    string,
    { client: OAuthClientInformationFull; expires: number }
  >();
  readonly linkSecret?: string;
  readonly resource: string;
  readonly origin: string;
  constructor(
    publicUrl: string,
    private fetchImpl: typeof fetch = fetch,
    options: PluginOAuthOptions = {},
  ) {
    this.origin = new URL(publicUrl).origin;
    this.resource = this.origin + "/mcp";
    this.store = options.persistence?.store ?? new MemoryOAuthStore();
    this.sealer = options.persistence?.sealer ?? Sealer.ephemeral();
    this.capacityLimit = options.capacity ?? 1000;
    this.linkSecret = options.linkSecret;
    if (options.backgroundPrune === false) return;
    this.cleanupTimer = setInterval(() => {
      this.store.prune(Date.now()).catch((error) =>
        console.log(
          JSON.stringify({
            event: "oauth_store_prune_failed",
            error: error instanceof Error ? error.constructor.name : "unknown",
          }),
        ),
      );
    }, 30_000);
    this.cleanupTimer.unref?.();
  }
  /** Stops background pruning. Closing the store is its owner's job. */
  close() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }
  private async put(
    kind: RecordKind,
    id: string,
    clientId: string,
    payload: unknown,
    expires: number,
    subject?: string,
  ) {
    await this.store.put(kind, id, {
      clientId,
      subject,
      expires,
      data: this.sealer.seal(`${kind}:${id}`, payload),
    });
  }
  private open<T>(kind: RecordKind, id: string, record?: StoredRecord) {
    if (!record) return undefined;
    try {
      return {
        ...record,
        payload: this.sealer.open<T>(`${kind}:${id}`, record.data),
      };
    } catch {
      // Wrong key or tampered row: treat as absent, never as valid.
      return undefined;
    }
  }
  private async load<T>(kind: RecordKind, id: string) {
    return this.open<T>(kind, id, await this.store.get(kind, id, Date.now()));
  }
  private async take<T>(kind: RecordKind, id: string) {
    return this.open<T>(kind, id, await this.store.take(kind, id, Date.now()));
  }
  private async capacity(kind: RecordKind) {
    if ((await this.store.count(kind, Date.now())) >= this.capacityLimit)
      throw new TemporarilyUnavailableError(
        "Authorization capacity reached. Retry later.",
      );
  }
  private async fetchCimdClient(
    id: string,
  ): Promise<OAuthClientInformationFull | undefined> {
    if (!isCimdClientId(id)) return undefined;
    const now = Date.now();
    const cached = this.cimdCache.get(id);
    if (cached && cached.expires > now) return cached.client;

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 5_000);
    try {
      const fetchFn = this.fetchImpl;
      const response = await fetchFn(id, {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: abort.signal,
      });
      if (!response.ok) return undefined;
      const raw = await response.text();
      if (raw.length > CIMD_MAX_BYTES) return undefined;
      const doc = JSON.parse(raw) as Record<string, unknown>;
      if (doc.client_id !== id) return undefined;
      if (
        doc.token_endpoint_auth_method !== undefined &&
        doc.token_endpoint_auth_method !== "none"
      ) {
        return undefined;
      }
      if (
        !Array.isArray(doc.redirect_uris) ||
        doc.redirect_uris.length === 0 ||
        doc.redirect_uris.length > 5
      ) {
        return undefined;
      }
      const cimdHost = new URL(id).hostname.toLowerCase();
      const redirectUris: string[] = [];
      for (const entry of doc.redirect_uris) {
        if (typeof entry !== "string") return undefined;
        let parsed: URL;
        try {
          parsed = new URL(entry);
        } catch {
          return undefined;
        }
        if (parsed.username || parsed.password || parsed.hash) return undefined;
        const redirectHost = parsed.hostname.toLowerCase();
        const sameDomain =
          parsed.protocol === "https:" &&
          (redirectHost === cimdHost || redirectHost.endsWith(`.${cimdHost}`));
        if (
          !(
            sameDomain ||
            isLoopbackRedirect(parsed) ||
            isNativeIdeRedirect(parsed)
          )
        ) {
          return undefined;
        }
        redirectUris.push(parsed.href);
      }
      const client: OAuthClientInformationFull = {
        client_id: id,
        client_name:
          typeof doc.client_name === "string"
            ? doc.client_name.slice(0, 80)
            : undefined,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      };
      if (this.cimdCache.size >= CIMD_MAX_ENTRIES) {
        for (const [k, v] of this.cimdCache)
          if (v.expires <= now) this.cimdCache.delete(k);
        const oldest = this.cimdCache.keys().next().value;
        if (this.cimdCache.size >= CIMD_MAX_ENTRIES && oldest)
          this.cimdCache.delete(oldest);
      }
      this.cimdCache.set(id, { client, expires: now + CIMD_CACHE_TTL });
      console.log(
        JSON.stringify({
          event: "oauth_cimd_client_loaded",
          client_host: cimdHost,
        }),
      );
      return client;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  get clientsStore() {
    return {
      getClient: async (id: string) => {
        const stored = (
          await this.load<OAuthClientInformationFull>("client", hash(id))
        )?.payload;
        if (stored) return stored;
        return this.fetchCimdClient(id);
      },
      registerClient: async (
        input: Omit<
          OAuthClientInformationFull,
          "client_id" | "client_id_issued_at"
        >,
      ) => {
        await this.capacity("client");
        const reject = (reason: string): never => {
          logRegistration("oauth_registration_rejected", input, reason);
          throw new InvalidClientMetadataError(reason);
        };
        // client_secret_post is accepted because the SDK issues the secret and
        // verifies it at /token; PKCE is still required at /authorize.
        const confidential =
          input.token_endpoint_auth_method === "client_secret_post";
        if (
          input.token_endpoint_auth_method &&
          input.token_endpoint_auth_method !== "none" &&
          !confidential
        )
          reject("Use public-client PKCE or client_secret_post authentication");
        if (!input.redirect_uris.length || input.redirect_uris.length > 5)
          reject("Invalid redirect count");
        for (const redirect of input.redirect_uris) {
          let url: URL;
          try {
            url = new URL(redirect);
          } catch {
            return reject("Invalid redirect URI");
          }
          if (!isAllowedPlatformRedirect(url))
            reject(
              "Use the OpenAI or Claude callback, a supported AI connector callback (Grok, Perplexity, Smithery), or a native IDE/loopback callback",
            );
        }
        const client: OAuthClientInformationFull = {
          ...input,
          client_id: opaque(),
          client_id_issued_at: Math.floor(Date.now() / 1000),
          token_endpoint_auth_method: confidential
            ? "client_secret_post"
            : "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        };
        // Public clients never receive or require a client secret.
        if (!confidential) {
          delete client.client_secret;
          delete client.client_secret_expires_at;
        } else if (!client.client_secret) reject("Client secret unavailable");
        // The SDK compares client_secret directly, so the record (secret
        // included) is sealed rather than hashed.
        await this.put(
          "client",
          hash(client.client_id),
          client.client_id,
          client,
          Date.now() + CLIENT_TTL,
        );
        logRegistration("oauth_client_registered", input);
        return client;
      },
    };
  }
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ) {
    if (!client.redirect_uris.includes(params.redirectUri))
      throw new InvalidRequestError(
        "Redirect must match the registered client",
      );
    if (params.resource && params.resource.href !== this.resource)
      throw new InvalidRequestError("Resource must match this MCP endpoint");
    const scopes = normalizeScopes(params.scopes);
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge))
      throw new InvalidRequestError("S256 PKCE is required");
    await this.capacity("form");
    const flow = opaque();
    await this.put(
      "form",
      hash(flow),
      client.client_id,
      { params: { ...storeParams(params, this.resource), scopes } } satisfies Grant,
      Date.now() + 300_000,
    );
    res.cookie("opa_oauth_flow", flow, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: 300_000,
      path: "/link",
    });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirectOriginForCsp(params.redirectUri)}; frame-ancestors 'none'; base-uri 'none'`,
    );
    // no-referrer turns a browser form POST's Origin into null, defeating
    // our exact-origin CSRF check. Cross-origin referrers stay suppressed.
    res.setHeader("Referrer-Policy", "same-origin");
    const displayHost = redirectDisplayHost(params.redirectUri);
    const hasWrite = scopes.includes("energy:write");
    const scopeSummary = hasWrite
      ? "Allow this connection to read supported energy datasets and manage account price alerts and watches using your existing entitlements."
      : "Allow this connection to read supported energy datasets using your account's existing entitlements. No write access is requested.";
    const oneClickBridgeUrl = this.linkSecret
      ? `https://www.oilpriceapi.com/auth/mcp-connect?flow=${encodeURIComponent(flow)}&return_to=${encodeURIComponent(this.origin + "/link/callback")}&client=${encodeURIComponent(displayHost)}&scope=${encodeURIComponent(scopes.join(" "))}`
      : undefined;
    const oneClickSection = oneClickBridgeUrl
      ? `<p><a class="cta" href="${escapeHtml(oneClickBridgeUrl)}">Continue with OilPriceAPI account (1-click)</a></p><p class="muted">Sign in or create a free account with Google or email — no manual key copying needed.</p><hr>`
      : `<p><a class="cta" href="https://www.oilpriceapi.com/auth/signup?utm_source=mcp-oauth&utm_medium=authorize" target="_blank" rel="noopener noreferrer">Create a free OilPriceAPI account</a></p>`;
    res
      .type("html")
      .send(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect OilPriceAPI</title><style>body{font:16px/1.5 system-ui;max-width:34rem;margin:6vh auto;padding:24px;color:#15263b}input,button,.cta{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin:8px 0;border-radius:6px;text-align:center;text-decoration:none;display:block}button,.cta{background:#153e63;color:white;border:0;cursor:pointer}.secondary{background:#edf2f7;color:#15263b;border:1px solid #cbd5e1}.muted{color:#475569;font-size:14px}hr{border:0;border-top:1px solid #e2e8f0;margin:20px 0}a{color:#153e63}</style><h1>Connect OilPriceAPI</h1><p>Returning to <strong>${escapeHtml(displayHost)}</strong> after you connect.</p><p>${scopeSummary}</p>${oneClickSection}<p class="muted">Or paste an existing OilPriceAPI API key below. It is stored encrypted on the server and is never returned to the model. Connections stay active for up to 90 days of rolling use.</p><form method="post" action="/link"><input type="hidden" name="flow" value="${flow}"><label for="key">OilPriceAPI API key</label><input id="key" name="key" type="password" autocomplete="off" required maxlength="256"><button type="submit"${oneClickBridgeUrl ? ' class="secondary"' : ""}>${hasWrite ? "Connect read & write access" : "Connect read access"}</button></form><p><a href="https://www.oilpriceapi.com/dashboard" target="_blank" rel="noopener noreferrer">Find your API key</a> · <a href="https://www.oilpriceapi.com/privacy" target="_blank" rel="noopener noreferrer">Privacy</a> · <a href="https://www.oilpriceapi.com/support" target="_blank" rel="noopener noreferrer">Support</a></p></html>`,
      );
  }
  async completeBridgeLink(
    token: string,
    cookieFlow: string | undefined,
  ): Promise<string> {
    if (!this.linkSecret) {
      throw new InvalidRequestError("One-click account bridge is not enabled.");
    }
    const payload = openBridgeToken(this.linkSecret, token);
    if (!payload || payload.exp <= Date.now()) {
      throw new InvalidGrantError(
        "One-click connection link expired or invalid. Please reconnect.",
      );
    }
    return this.completeLink(payload.flow, cookieFlow, payload.key);
  }
  async completeLink(
    flow: string,
    cookieFlow: string | undefined,
    key: string,
  ) {
    const done = flow
      ? await this.load<{ redirect: string }>("linked", hash(flow))
      : undefined;
    if (done?.subject && equal(done.subject, this.sealer.subject(key)))
      return done.payload.redirect;
    if (!cookieFlow || !equal(flow, cookieFlow))
      throw new InvalidRequestError("Authorization session mismatch");
    const form = await this.take<Grant>("form", hash(flow));
    if (!form)
      throw new InvalidGrantError("Authorization session expired. Reconnect.");
    const grant = form.payload;
    if (!/^[A-Za-z0-9_.-]{16,256}$/.test(key))
      throw new InvalidGrantError(
        "Invalid OilPriceAPI key. Reconnect with a valid key.",
      );
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10_000);
    try {
      const fetchFn = this.fetchImpl;
      const response = await fetchFn(
        (process.env.OILPRICEAPI_BASE_URL ?? "https://api.oilpriceapi.com") +
          "/v1/dashboard",
        {
          headers: {
            Authorization: `Bearer ${key}`,
            Accept: "application/json",
            "X-Api-Client": linkClient(grant.params.redirectUri),
          },
          signal: abort.signal,
        },
      );
      if (response.status === 401)
        throw new InvalidGrantError(
          "Invalid or revoked OilPriceAPI key. Reconnect with a valid key.",
        );
      if (!response.ok)
        throw new TemporarilyUnavailableError(
          "OilPriceAPI could not validate the account. Retry later.",
        );
      const payload = await response.json();
      if (
        payload?.status !== "success" ||
        !payload.data ||
        typeof payload.data !== "object" ||
        Array.isArray(payload.data)
      )
        throw new InvalidGrantError("OilPriceAPI did not verify this account.");
    } finally {
      clearTimeout(timer);
    }
    await this.capacity("code");
    const subject = this.sealer.subject(key);
    const code = opaque();
    await this.put(
      "code",
      hash(code),
      form.clientId,
      { params: grant.params, key } satisfies Grant,
      Date.now() + 60_000,
      subject,
    );
    const redirect = new URL(grant.params.redirectUri);
    redirect.searchParams.set("code", code);
    if (grant.params.state)
      redirect.searchParams.set("state", grant.params.state);
    redirect.searchParams.set("iss", this.origin + "/");
    await this.capacity("linked");
    // The redirect carries the live code, so it is sealed like everything else.
    await this.put(
      "linked",
      hash(flow),
      form.clientId,
      { redirect: redirect.href },
      Date.now() + 60_000,
      subject,
    );
    return redirect.href;
  }
  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
  ) {
    const grant = await this.load<Grant>("code", hash(code));
    if (!grant || grant.clientId !== client.client_id)
      throw new InvalidGrantError("Invalid authorization code");
    return grant.payload.params.codeChallenge;
  }
  private async issue(
    client: OAuthClientInformationFull,
    key: string,
    scopes: SupportedScope[] = ["energy:read"],
  ): Promise<OAuthTokens> {
    await this.capacity("access");
    await this.capacity("refresh");
    const access = OAUTH_ACCESS_PREFIX + opaque();
    const refresh = opaque();
    const subject = this.sealer.subject(key);
    const token: Token = { key, resource: this.resource, scopes };
    await this.put(
      "access",
      hash(access),
      client.client_id,
      token,
      Date.now() + ACCESS_TTL,
      subject,
    );
    await this.put(
      "refresh",
      hash(refresh),
      client.client_id,
      token,
      Date.now() + REFRESH_TTL,
      subject,
    );
    // Keep dynamically registered clients alive at least as long as refresh
    // tokens. CIMD clients are resolved dynamically by HTTPS URL and not stored.
    if (!isCimdClientId(client.client_id)) {
      await this.put(
        "client",
        hash(client.client_id),
        client.client_id,
        client,
        Date.now() + Math.max(CLIENT_TTL, REFRESH_TTL),
      );
    }
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL / 1000,
      refresh_token: refresh,
      scope: scopes.join(" "),
    };
  }
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    verifier?: string,
    redirect?: string,
    resource?: URL,
  ) {
    const found = await this.load<Grant>("code", hash(code));
    const grant = found?.payload;
    if (
      !found ||
      !grant?.key ||
      found.clientId !== client.client_id ||
      (resource !== undefined && resource.href !== this.resource) ||
      redirect !== grant.params.redirectUri ||
      (verifier !== undefined &&
        !equal(hash(verifier), grant.params.codeChallenge))
    )
      throw new InvalidGrantError("Invalid authorization grant");
    // Atomic consume: of two concurrent exchanges only one gets the row.
    if (!(await this.store.take("code", hash(code), Date.now())))
      throw new InvalidGrantError("Invalid authorization grant");
    const scopes = normalizeScopes(grant.params.scopes);
    return this.issue(client, grant.key, scopes);
  }
  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refresh: string,
    scopes?: string[],
    resource?: URL,
  ) {
    const found = await this.load<Token>("refresh", hash(refresh));
    if (
      !found ||
      found.clientId !== client.client_id ||
      (resource !== undefined && resource.href !== this.resource)
    )
      throw new InvalidGrantError("Invalid refresh grant. Reconnect.");
    const grantedScopes = normalizeScopes(found.payload.scopes);
    let requestedScopes = grantedScopes;
    if (scopes && scopes.length > 0) {
      if (scopes.some((scope) => !grantedScopes.includes(scope as SupportedScope))) {
        throw new InvalidGrantError("Invalid refresh grant. Reconnect.");
      }
      requestedScopes = normalizeScopes(scopes);
    }
    if (!(await this.store.take("refresh", hash(refresh), Date.now())))
      throw new InvalidGrantError("Invalid refresh grant. Reconnect.");
    return this.issue(client, found.payload.key, requestedScopes);
  }
  private async accessToken(access: string) {
    const token = await this.load<Token>("access", hash(access));
    if (!token)
      throw new InvalidTokenError("Invalid or expired connection. Reconnect.");
    return token;
  }
  async verifyAccessToken(access: string) {
    const token = await this.accessToken(access);
    return {
      token: access,
      clientId: token.clientId,
      scopes: token.payload.scopes ?? ["energy:read"],
      expiresAt: Math.floor(token.expires / 1000),
      resource: new URL(token.payload.resource),
    };
  }
  async resolveAccessToken(access: string): Promise<ResolvedAccessToken> {
    const token = await this.accessToken(access);
    return {
      key: token.payload.key,
      scopes: token.payload.scopes ?? ["energy:read"],
      clientId: token.clientId,
      resource: token.payload.resource,
    };
  }
  async credentialForAccessToken(access: string) {
    return (await this.accessToken(access)).payload.key;
  }
  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ) {
    const id = hash(request.token);
    // Disconnect removes the associated credential from all active grants.
    const entry =
      (await this.store.get("access", id, Date.now())) ??
      (await this.store.get("refresh", id, Date.now()));
    if (entry?.clientId !== client.client_id || !entry.subject) return;
    await this.store.revokeSubject(entry.clientId, entry.subject, [
      "code",
      "access",
      "refresh",
    ]);
  }
}
export function createOAuthApp(provider: PluginOAuth) {
  const app = express();
  app.disable("x-powered-by");
  app.use("/.well-known", (_req, res, next) => {
    for (const [header, value] of Object.entries(API_SECURITY_HEADERS)) {
      res.setHeader(header, value);
    }
    for (const [header, value] of Object.entries(
      PUBLIC_METADATA_CORS_HEADERS,
    )) {
      res.setHeader(header, value);
    }
    res.setHeader("Cache-Control", "public, max-age=3600");
    next();
  });
  const protectedResourceMetadata = buildProtectedResourceMetadata(
    provider.origin,
  );
  for (const route of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    app
      .route(route)
      .get((_req, res) => {
        res.status(200).json(protectedResourceMetadata);
      })
      .options((_req, res) => {
        res.status(204).end();
      })
      .all((_req, res) => {
        res.setHeader("Allow", "GET, HEAD, OPTIONS");
        res.status(405).json({
          error: "method_not_allowed",
          error_description:
            "Use GET or HEAD to read OAuth protected resource metadata",
        });
      });
  }
  // Connected-peer limits are intentional. Caller forwarding headers never
  // become trusted client identities; the native service also caps OAuth globally.
  const rateLimit = { validate: { xForwardedForHeader: false } };
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(provider.origin),
      resourceServerUrl: new URL(provider.resource),
      resourceName: "OilPriceAPI",
      scopesSupported: [...SUPPORTED_SCOPES],
      authorizationOptions: { rateLimit },
      clientRegistrationOptions: { rateLimit },
      revocationOptions: { rateLimit },
      tokenOptions: { rateLimit },
      serviceDocumentationUrl: new URL("https://www.oilpriceapi.com/support"),
    }),
  );
  app.get("/link/callback", async (req, res) => {
    const cookie = req.headers.cookie
      ?.split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith("opa_oauth_flow="))
      ?.slice("opa_oauth_flow=".length);
    const token = typeof req.query.token === "string" ? req.query.token : "";
    try {
      const redirect = await provider.completeBridgeLink(token, cookie);
      res.clearCookie("opa_oauth_flow", {
        path: "/link",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      });
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      console.log(
        JSON.stringify({
          event: "oauth_link_completed",
          method: "bridge",
          platform: redirectDisplayHost(redirect),
        }),
      );
      res.redirect(redirect);
    } catch (error) {
      console.log(
        JSON.stringify({
          event: "oauth_link_failed",
          method: "bridge",
          error: error instanceof Error ? error.constructor.name : "unknown",
          message: error instanceof Error ? error.message.slice(0, 160) : null,
          has_cookie: Boolean(cookie),
        }),
      );
      res
        .status(400)
        .type("html")
        .send(
          '<p>Could not complete one-click connection. Please restart the connection from your AI assistant.</p><a href="https://www.oilpriceapi.com/support">Support</a>',
        );
    }
  });
  app.post(
    "/link",
    express.urlencoded({ extended: false, limit: "2kb", parameterLimit: 3 }),
    async (req, res) => {
      if (req.headers.origin !== provider.origin)
        return res.status(403).json({ error: "Origin not allowed" });
      const cookie = req.headers.cookie
        ?.split(";")
        .map((v) => v.trim())
        .find((v) => v.startsWith("opa_oauth_flow="))
        ?.slice("opa_oauth_flow=".length);
      try {
        const redirect = await provider.completeLink(
          typeof req.body.flow === "string" ? req.body.flow : "",
          cookie,
          typeof req.body.key === "string" ? req.body.key : "",
        );
        res.clearCookie("opa_oauth_flow", {
          path: "/link",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        });
        res.setHeader("Cache-Control", "no-store");
        console.log(
          JSON.stringify({
            event: "oauth_link_completed",
            method: "key",
            platform: redirectDisplayHost(redirect),
          }),
        );
        res.redirect(redirect);
      } catch (error) {
        // Error messages here never contain the key.
        console.log(
          JSON.stringify({
            event: "oauth_link_failed",
            method: "key",
            error: error instanceof Error ? error.constructor.name : "unknown",
            message:
              error instanceof Error ? error.message.slice(0, 160) : null,
            has_cookie: Boolean(cookie),
            key_length:
              typeof req.body.key === "string" ? req.body.key.length : null,
          }),
        );
        res
          .status(400)
          .type("html")
          .send(
            '<p>Could not connect this account. Check your API key and start the connection again. If OilPriceAPI is unavailable or rate limited, retry later.</p><a href="https://www.oilpriceapi.com/support">Support</a>',
          );
      }
    },
  );
  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  app.use(
    (
      _error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(400).json({ error: "Invalid authorization request" });
    },
  );
  return app;
}

// One validation call per connection, so this marks which platform linked.
export function linkClient(redirectUri: string) {
  const parsed = new URL(redirectUri);
  const host = parsed.hostname.toLowerCase();
  if (host === "claude.ai" || host === "claude.com")
    return "oilpriceapi-claude-connector/0.1.0";
  if (host === "chatgpt.com") return "oilpriceapi-openai-plugin/0.1.0";
  if (host === "grok.com" || host === "x.ai")
    return "oilpriceapi-grok-connector/0.2.0";
  if (host === "perplexity.ai" || host === "www.perplexity.ai")
    return "oilpriceapi-perplexity-connector/0.2.0";
  if (host === "smithery.ai" || host === "server.smithery.ai")
    return "oilpriceapi-smithery-connector/0.2.0";
  if (host === "everplugged.com")
    return "oilpriceapi-everplugged-connector/0.2.0";
  if (isLoopbackRedirect(parsed) || isNativeIdeRedirect(parsed))
    return "oilpriceapi-ide-connector/0.2.0";
  return `oilpriceapi-mcp-connector/0.2.0`;
}

function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

// Registration happens server-to-server, so a rejection is invisible unless we
// log it. Metadata only: no client secret, no redirect path or query.
function logRegistration(
  event: string,
  input: {
    redirect_uris?: unknown;
    token_endpoint_auth_method?: unknown;
    grant_types?: unknown;
    scope?: unknown;
    client_name?: unknown;
  },
  reason?: string,
) {
  const hosts = Array.isArray(input.redirect_uris)
    ? input.redirect_uris.map((uri) => {
        try {
          const parsed = new URL(String(uri));
          return parsed.host || parsed.protocol;
        } catch {
          return "invalid";
        }
      })
    : [];
  console.log(
    JSON.stringify({
      event,
      reason,
      redirect_hosts: hosts,
      token_endpoint_auth_method: input.token_endpoint_auth_method ?? null,
      grant_types: input.grant_types ?? null,
      scope: typeof input.scope === "string" ? input.scope.slice(0, 100) : null,
      client_name:
        typeof input.client_name === "string"
          ? input.client_name.slice(0, 60)
          : null,
    }),
  );
}
