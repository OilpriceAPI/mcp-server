import { createHmac } from "node:crypto";

export const MCP_DEMO_PROXY_TIMESTAMP_HEADER = "X-OPA-MCP-Timestamp";
export const MCP_DEMO_PROXY_SIGNATURE_HEADER = "X-OPA-MCP-Signature";
export const MIN_DEMO_PROXY_SECRET_BYTES = 16;

/**
 * Compute the lowercase hex HMAC-SHA256 signature expected by OilPriceAPI
 * `V1::DemoController#verified_hosted_mcp_request?`
 * (OilpriceAPI/oilpriceapi-api#12475).
 *
 * Canonical payload: `["v1", "mcp-demo", method, path, timestamp].join("\n")`
 * where `path` excludes any query string.
 */
export function signDemoProxyRequest(
  secret: string,
  method: string,
  path: string,
  timestamp: string,
): string {
  const message = [
    "v1",
    "mcp-demo",
    method.toUpperCase(),
    path,
    timestamp,
  ].join("\n");
  return createHmac("sha256", secret).update(message).digest("hex");
}

export interface DemoProxyFetchOptions {
  secret?: string;
  apiBaseUrl?: string;
  nowSeconds?: () => number;
}

function resolveApiOrigin(explicitBaseUrl?: string): string | undefined {
  try {
    return new URL(
      explicitBaseUrl ??
        process.env.OILPRICEAPI_BASE_URL ??
        "https://api.oilpriceapi.com",
    ).origin;
  } catch {
    return undefined;
  }
}

/**
 * Wraps `baseFetch` to attach short-lived HMAC-SHA256 assertion headers to
 * keyless `/v1/demo/*` requests targeting the configured OilPriceAPI origin.
 *
 * Fails closed: when `secret` is missing or shorter than 16 bytes, returns
 * `baseFetch` unchanged (never attaches partial headers). Never signs requests
 * targeting other origins or carrying an `Authorization` header.
 */
export function createDemoProxyFetch(
  baseFetch: typeof fetch,
  options: DemoProxyFetchOptions = {},
): typeof fetch {
  const secret = options.secret;
  if (
    !secret ||
    Buffer.byteLength(secret, "utf8") < MIN_DEMO_PROXY_SECRET_BYTES
  ) {
    return baseFetch;
  }

  const nowSeconds =
    options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const apiOrigin = resolveApiOrigin(options.apiBaseUrl);
    if (!apiOrigin) return baseFetch(input, init);

    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return baseFetch(input, init);
    }

    if (
      parsed.origin !== apiOrigin ||
      !parsed.pathname.startsWith("/v1/demo/")
    ) {
      return baseFetch(input, init);
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (headers.has("authorization")) {
      return baseFetch(input, init);
    }

    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const timestamp = String(Math.floor(nowSeconds()));
    const signature = signDemoProxyRequest(
      secret,
      method,
      parsed.pathname,
      timestamp,
    );
    headers.set(MCP_DEMO_PROXY_TIMESTAMP_HEADER, timestamp);
    headers.set(MCP_DEMO_PROXY_SIGNATURE_HEADER, signature);

    return baseFetch(input, { ...init, headers });
  };
}
