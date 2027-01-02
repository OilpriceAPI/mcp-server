import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";

export const HEADER_KEY_ID = "X-OilPriceAPI-Key-Id";
export const HEADER_SIGNATURE_ALGORITHM = "X-OilPriceAPI-Signature-Algorithm";
export const HEADER_SIGNATURE_TIMESTAMP = "X-OilPriceAPI-Signature-Timestamp";
export const HEADER_CONTENT_SHA256 = "X-OilPriceAPI-Content-SHA256";
export const HEADER_SIGNATURE = "X-OilPriceAPI-Signature";
export const HEADER_PQ_KEY_ID = "X-OilPriceAPI-PQ-Key-Id";
export const HEADER_PQ_ALGORITHM = "X-OilPriceAPI-PQ-Algorithm";
export const HEADER_PQ_SIGNATURE = "X-OilPriceAPI-Signature-PQ";
export const HEADER_VERIFY_URL = "X-OilPriceAPI-Verify-URL";

export const DEFAULT_API_BASE = "https://api.oilpriceapi.com";
export const DEFAULT_JWKS_PATH = "/.well-known/jwks.json";
export const DEFAULT_VERIFY_PATH = "/v1/verify";
export const EXPECTED_ALGORITHM = "Ed25519";
export const PQ_ALGORITHM = "ML-DSA-65";
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
const PQ_SIGNATURE_REGEX = /^(?:v2|ml-dsa-65)=([A-Za-z0-9_-]+)$/i;

const JWKS_TTL_MS = 60 * 60 * 1000; // 1 hour
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000; // 30 seconds
const DEFAULT_VERIFY_TIMEOUT_MS = 5_000;

export type HeaderLookup =
  | { get(name: string): string | null }
  | Record<string, string | undefined>;

export interface SignatureHeaders {
  keyId: string | null;
  algorithm: string | null;
  timestamp: string | null;
  contentSha256: string | null;
  signature: string;
  verifyUrl: string | null;
  pqKeyId?: string | null;
  pqAlgorithm?: string | null;
  pqSignature?: string | null;
}

export interface Ed25519Jwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid?: string;
  alg?: string;
  use?: string;
}

export interface JwksDocument {
  keys: Array<Record<string, unknown>>;
}

export interface VerifyPriceSignatureInput {
  signature: string;
  timestamp: string;
  body?: string | Uint8Array;
  content_sha256?: string;
  key_id?: string;
  algorithm?: string;
  pq_signature?: string;
  pq_key_id?: string;
  verify_url?: string;
  mode?: "auto" | "offline" | "online";
}

export interface VerifyPriceSignatureOptions {
  apiBase?: string;
  jwksUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export interface SignatureProvenance {
  valid: boolean;
  signed: true;
  signature_verified: boolean;
  pq_verified?: boolean;
  hybrid_verified?: boolean;
  pq_key_id?: string | null;
  pq_algorithm?: string;
  verification_method: "offline-jwks" | "online-api" | "unverified";
  key_id: string | null;
  algorithm: string;
  timestamp: string;
  content_sha256: string | null;
  verify_url: string;
  verified_at?: string;
  reason?: string;
}

interface JwksKeyEntry {
  kid: string | null;
  alg: "Ed25519" | "ML-DSA-65";
  publicKey: KeyObject;
}

interface JwksCacheEntry {
  keys: JwksKeyEntry[];
  fetchedAt: number;
  lastForcedRefreshAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();

export function clearJwksCache(): void {
  jwksCache.clear();
}

function readHeader(
  headers: HeaderLookup | null | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get(n: string): string | null }).get(name);
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  }
  const bag = headers as Record<string, string | undefined>;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(bag)) {
    if (key.toLowerCase() === target && typeof value === "string") {
      const trimmed = value.trim();
      return trimmed ? trimmed : null;
    }
  }
  return null;
}

export function extractSignatureHeaders(
  headers: HeaderLookup | null | undefined,
): SignatureHeaders | null {
  const signature = readHeader(headers, HEADER_SIGNATURE);
  const pqSignature = readHeader(headers, HEADER_PQ_SIGNATURE);
  if (!signature && !pqSignature) return null;
  return {
    keyId: readHeader(headers, HEADER_KEY_ID),
    algorithm: readHeader(headers, HEADER_SIGNATURE_ALGORITHM),
    timestamp: readHeader(headers, HEADER_SIGNATURE_TIMESTAMP),
    contentSha256: readHeader(headers, HEADER_CONTENT_SHA256),
    signature: signature || pqSignature || "",
    verifyUrl: readHeader(headers, HEADER_VERIFY_URL),
    pqKeyId: readHeader(headers, HEADER_PQ_KEY_ID),
    pqAlgorithm: readHeader(headers, HEADER_PQ_ALGORITHM),
    pqSignature,
  };
}

export function computeContentSha256(body: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof body === "string" ? Buffer.from(body, "utf8") : body)
    .digest("hex");
}

export function canonicalSigningMessage(
  timestamp: string,
  contentSha256Hex: string,
): string {
  return `${timestamp}.${contentSha256Hex.toLowerCase()}`;
}

export function decodeSignatureV1(signature: string): Buffer | null {
  const trimmed = signature.trim();
  const match = trimmed.match(/^v1=([A-Za-z0-9_-]+)$/);
  if (!match) return null;
  const decoded = Buffer.from(match[1], "base64url");
  // Ed25519 signatures are always 64 bytes.
  if (decoded.length !== 64) return null;
  return decoded;
}

export function decodeSignaturePq(signature: string): Buffer | null {
  const match = signature.trim().match(PQ_SIGNATURE_REGEX);
  if (!match) return null;
  const decoded = Buffer.from(match[1], "base64url");
  // NIST FIPS 204 ML-DSA-65 signatures are always 3,309 bytes.
  if (decoded.length !== ML_DSA_65_SIGNATURE_BYTES) return null;
  return decoded;
}

export function isPqSignatureString(signature: string): boolean {
  return PQ_SIGNATURE_REGEX.test(signature.trim());
}

function isValidSha256Hex(value: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(value.trim());
}

function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a.toLowerCase(), "utf8");
  const right = Buffer.from(b.toLowerCase(), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function resolveSafeVerifyUrl(
  candidate: string | null | undefined,
  apiBase: string,
): string {
  const fallback = `${apiBase.replace(/\/+$/, "")}${DEFAULT_VERIFY_PATH}`;
  if (!candidate) return fallback;
  try {
    const parsed = new URL(candidate);
    const base = new URL(apiBase);
    const allowedOrigin =
      parsed.origin === base.origin ||
      (parsed.protocol === "https:" &&
        (parsed.hostname === "api.oilpriceapi.com" ||
          parsed.hostname === "www.oilpriceapi.com" ||
          parsed.hostname === "oilpriceapi.com"));
    if (allowedOrigin && parsed.pathname.startsWith("/")) {
      return parsed.href;
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function parseEd25519Keys(doc: unknown): JwksKeyEntry[] {
  if (!doc || typeof doc !== "object") return [];
  const rawKeys = (doc as { keys?: unknown }).keys;
  if (!Array.isArray(rawKeys)) return [];

  const parsed: JwksKeyEntry[] = [];
  for (const item of rawKeys) {
    if (!item || typeof item !== "object") continue;
    const jwk = item as Record<string, unknown>;
    const kid =
      typeof jwk.kid === "string" && jwk.kid.trim() ? jwk.kid.trim() : null;
    if (
      jwk.kty === "AKP" &&
      jwk.alg === PQ_ALGORITHM &&
      typeof jwk.pub === "string" &&
      jwk.pub.trim()
    ) {
      try {
        const rawPub = Buffer.from(jwk.pub, "base64url");
        if (rawPub.length === ML_DSA_65_PUBLIC_KEY_BYTES) {
          const publicKey = createPublicKey({
            key: { kty: "AKP", alg: PQ_ALGORITHM, pub: jwk.pub } as unknown as JsonWebKey,
            format: "jwk",
          });
          parsed.push({ kid, alg: PQ_ALGORITHM, publicKey });
        }
      } catch {
        // Runtime lacks native ML-DSA-65 (requires Node 24.7+) or JWK invalid.
      }
      continue;
    }
    if (
      jwk.kty !== "OKP" ||
      jwk.crv !== "Ed25519" ||
      typeof jwk.x !== "string" ||
      !jwk.x.trim()
    ) {
      continue;
    }
    try {
      const publicKey = createPublicKey({
        key: {
          kty: "OKP",
          crv: "Ed25519",
          x: jwk.x,
        },
        format: "jwk",
      });
      parsed.push({ kid, alg: EXPECTED_ALGORITHM, publicKey });
    } catch {
      // Ignore malformed JWK entries rather than failing the whole keyset.
    }
  }
  return parsed;
}

async function loadJwksKeys(
  jwksUrl: string,
  options: {
    fetchFn: typeof fetch;
    timeoutMs: number;
    now: () => number;
    forceRefresh?: boolean;
  },
): Promise<{
  keys: JwksKeyEntry[];
  refreshed: boolean;
}> {
  const nowMs = options.now();
  const cached = jwksCache.get(jwksUrl);
  if (cached) {
    const fresh = nowMs - cached.fetchedAt < JWKS_TTL_MS;
    if (!options.forceRefresh && fresh) {
      return { keys: cached.keys, refreshed: false };
    }
    if (
      options.forceRefresh &&
      nowMs - cached.lastForcedRefreshAt < JWKS_REFRESH_COOLDOWN_MS
    ) {
      return { keys: cached.keys, refreshed: false };
    }
  }

  const response = await options.fetchFn(jwksUrl, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`JWKS fetch returned HTTP ${response.status}`);
  }
  const doc = (await response.json()) as JwksDocument;
  const keys = parseEd25519Keys(doc);
  if (keys.length === 0) {
    throw new Error("JWKS document contained no usable Ed25519 keys");
  }
  jwksCache.set(jwksUrl, {
    keys,
    fetchedAt: nowMs,
    lastForcedRefreshAt: options.forceRefresh
      ? nowMs
      : (cached?.lastForcedRefreshAt ?? 0),
  });
  return { keys, refreshed: true };
}

async function verifyOnline(
  input: {
    verifyUrl: string;
    timestamp: string;
    signature: string;
    pqSignature?: string;
    body?: string;
    contentSha256?: string;
    keyId?: string | null;
    pqKeyId?: string | null;
  },
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<SignatureProvenance> {
  const payload: Record<string, string> = {
    timestamp: input.timestamp,
    signature: input.signature,
  };
  if (input.pqSignature) {
    payload.pq_signature = input.pqSignature;
  }
  if (input.body !== undefined) {
    payload.body = input.body;
  }
  if (input.contentSha256) {
    payload.content_sha256 = input.contentSha256;
  }

  const response = await fetchFn(input.verifyUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Online verification returned HTTP ${response.status}`);
  }
  const parsed = (await response.json()) as {
    status?: string;
    data?: {
      valid?: boolean;
      key_id?: string | null;
      algorithm?: string;
      content_sha256?: string | null;
      timestamp?: string;
      verified_at?: string;
    };
  };
  if (parsed?.status !== "success" || !parsed.data || typeof parsed.data.valid !== "boolean") {
    throw new Error("Online verification returned a malformed envelope");
  }
  return {
    valid: parsed.data.valid,
    signed: true,
    signature_verified: parsed.data.valid,
    verification_method: "online-api",
    key_id: parsed.data.key_id ?? input.keyId ?? null,
    algorithm: parsed.data.algorithm || EXPECTED_ALGORITHM,
    timestamp: parsed.data.timestamp || input.timestamp,
    content_sha256: parsed.data.content_sha256 ?? input.contentSha256 ?? null,
    verify_url: input.verifyUrl,
    verified_at: parsed.data.verified_at,
    ...(parsed.data.valid
      ? {}
      : { reason: "Online verification rejected the signature" }),
  };
}

export async function verifyPriceSignature(
  input: VerifyPriceSignatureInput,
  options: VerifyPriceSignatureOptions = {},
): Promise<SignatureProvenance> {
  const apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  const jwksUrl = options.jwksUrl || `${apiBase}${DEFAULT_JWKS_PATH}`;
  const verifyUrl = resolveSafeVerifyUrl(input.verify_url, apiBase);
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const mode = input.mode ?? "auto";
  const requestedKeyId = input.key_id?.trim() || null;
  const requestedPqKeyId = input.pq_key_id?.trim() || null;
  const rawSig = (input.signature || "").trim();
  const explicitPqSig = (input.pq_signature || "").trim();
  const primaryIsPq = !explicitPqSig && isPqSignatureString(rawSig);
  const pqSignatureStr = explicitPqSig || (primaryIsPq ? rawSig : "");
  const edSignatureStr = primaryIsPq ? "" : rawSig;
  const algorithm =
    edSignatureStr && pqSignatureStr
      ? "Ed25519+ML-DSA-65"
      : pqSignatureStr
        ? PQ_ALGORITHM
        : input.algorithm?.trim() || EXPECTED_ALGORITHM;
  const timestamp = input.timestamp?.trim() || "";

  const fail = (
    reason: string,
    method: SignatureProvenance["verification_method"] = "offline-jwks",
    contentSha256: string | null = input.content_sha256?.trim().toLowerCase() || null,
  ): SignatureProvenance => ({
    valid: false,
    signed: true,
    signature_verified: false,
    pq_verified: pqSignatureStr ? false : undefined,
    hybrid_verified: edSignatureStr && pqSignatureStr ? false : undefined,
    pq_key_id: requestedPqKeyId ?? undefined,
    pq_algorithm: pqSignatureStr ? PQ_ALGORITHM : undefined,
    verification_method: method,
    key_id: requestedKeyId,
    algorithm,
    timestamp,
    content_sha256: contentSha256,
    verify_url: verifyUrl,
    reason,
  });

  if (!timestamp) {
    return fail("Missing X-OilPriceAPI-Signature-Timestamp");
  }

  if (
    !pqSignatureStr &&
    algorithm.toLowerCase() !== EXPECTED_ALGORITHM.toLowerCase()
  ) {
    return fail(
      `Unsupported signature algorithm '${algorithm}'; expected ${EXPECTED_ALGORITHM} or ${PQ_ALGORITHM}`,
    );
  }

  const edSigBytes = edSignatureStr ? decodeSignatureV1(edSignatureStr) : null;
  if (edSignatureStr && !edSigBytes) {
    return fail(
      "Malformed X-OilPriceAPI-Signature header; expected 'v1=<64-byte base64url>'",
    );
  }

  const pqSigBytes = pqSignatureStr ? decodeSignaturePq(pqSignatureStr) : null;
  if (pqSignatureStr && !pqSigBytes) {
    return fail(
      "Malformed ML-DSA-65 signature; expected 'v2=<3309-byte base64url>'",
    );
  }

  if (!edSigBytes && !pqSigBytes) {
    return fail("No verifiable Ed25519 or ML-DSA-65 signature provided");
  }

  const hasBody = input.body !== undefined;
  const suppliedHash = input.content_sha256?.trim().toLowerCase();
  if (!hasBody && !suppliedHash) {
    return fail("Provide either the raw response body or content_sha256");
  }
  if (suppliedHash && !isValidSha256Hex(suppliedHash)) {
    return fail(
      "Malformed content_sha256; expected 64 lowercase hexadecimal characters",
    );
  }

  const computedHash = hasBody ? computeContentSha256(input.body!) : null;
  if (computedHash && suppliedHash && !hashesEqual(computedHash, suppliedHash)) {
    return fail(
      "Content SHA-256 mismatch: raw body digest does not match X-OilPriceAPI-Content-SHA256",
      "offline-jwks",
      computedHash,
    );
  }

  const contentSha256 = computedHash ?? suppliedHash!;
  const bodyString =
    input.body === undefined
      ? undefined
      : typeof input.body === "string"
        ? input.body
        : Buffer.from(input.body).toString("utf8");

  if (mode === "online") {
    try {
      return await verifyOnline(
        {
          verifyUrl,
          timestamp,
          signature: edSignatureStr || pqSignatureStr,
          pqSignature: explicitPqSig || undefined,
          body: bodyString,
          contentSha256,
          keyId: requestedKeyId,
          pqKeyId: requestedPqKeyId,
        },
        fetchFn,
        timeoutMs,
      );
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : "Online verification failed",
        "unverified",
        contentSha256,
      );
    }
  }

  const canonicalMessage = Buffer.from(
    canonicalSigningMessage(timestamp, contentSha256),
    "utf8",
  );

  let offlineError: string | undefined;
  try {
    let { keys, refreshed } = await loadJwksKeys(jwksUrl, {
      fetchFn,
      timeoutMs,
      now,
      forceRefresh: false,
    });

    const matchKey = (
      alg: "Ed25519" | "ML-DSA-65",
      sig: Buffer,
      kid: string | null,
    ): { found: boolean; verified: boolean; kid: string | null } => {
      const pool = keys.filter((entry) => entry.alg === alg);
      if (kid) {
        const entry = pool.find((k) => k.kid === kid);
        if (!entry) return { found: false, verified: false, kid };
        return {
          found: true,
          verified: verify(null, canonicalMessage, entry.publicKey, sig),
          kid: entry.kid,
        };
      }
      for (const entry of pool) {
        if (verify(null, canonicalMessage, entry.publicKey, sig)) {
          return { found: true, verified: true, kid: entry.kid };
        }
      }
      return { found: pool.length > 0, verified: false, kid: null };
    };

    const targetPqKid = requestedPqKeyId || (primaryIsPq ? requestedKeyId : null);
    let edOutcome = edSigBytes
      ? matchKey(EXPECTED_ALGORITHM, edSigBytes, requestedKeyId)
      : null;
    let pqOutcome = pqSigBytes
      ? matchKey(PQ_ALGORITHM, pqSigBytes, targetPqKid)
      : null;

    if (
      !refreshed &&
      ((edOutcome && !edOutcome.found) || (pqOutcome && !pqOutcome.found))
    ) {
      ({ keys } = await loadJwksKeys(jwksUrl, {
        fetchFn,
        timeoutMs,
        now,
        forceRefresh: true,
      }));
      if (edSigBytes) {
        edOutcome = matchKey(EXPECTED_ALGORITHM, edSigBytes, requestedKeyId);
      }
      if (pqSigBytes) {
        pqOutcome = matchKey(PQ_ALGORITHM, pqSigBytes, targetPqKid);
      }
    }

    const canResolveOffline =
      (!edOutcome || edOutcome.found) && (!pqOutcome || pqOutcome.found);

    if (canResolveOffline) {
      const edOk = !edOutcome || edOutcome.verified;
      const pqOk = !pqOutcome || pqOutcome.verified;
      const allOk = edOk && pqOk;
      const reason = !edOk
        ? "Ed25519 signature did not verify against published JWKS key"
        : !pqOk
          ? "ML-DSA-65 signature did not verify against published JWKS key"
          : undefined;
      return {
        valid: allOk,
        signed: true,
        signature_verified: allOk,
        ...(pqOutcome ? { pq_verified: pqOutcome.verified, pq_key_id: pqOutcome.kid, pq_algorithm: PQ_ALGORITHM } : {}),
        ...(edOutcome && pqOutcome ? { hybrid_verified: allOk } : {}),
        verification_method: "offline-jwks",
        key_id: edOutcome?.kid ?? pqOutcome?.kid ?? null,
        algorithm,
        timestamp,
        content_sha256: contentSha256,
        verify_url: verifyUrl,
        verified_at: new Date(now()).toISOString(),
        ...(reason ? { reason } : {}),
      };
    }

    const missingParts: string[] = [];
    if (edOutcome && !edOutcome.found) {
      missingParts.push(`Ed25519 key '${requestedKeyId ?? "any"}' not found in JWKS`);
    }
    if (pqOutcome && !pqOutcome.found) {
      missingParts.push(`ML-DSA-65 key '${targetPqKid ?? "any"}' not found in JWKS`);
    }
    offlineError = missingParts.join("; ");
  } catch (error) {
    offlineError =
      error instanceof Error ? error.message : "Offline JWKS lookup failed";
  }

  if (mode === "offline") {
    return fail(
      offlineError || "Offline verification unavailable",
      "unverified",
      contentSha256,
    );
  }

  // Fallback to online POST /v1/verify when JWKS was unreachable or kid unknown.
  try {
    return await verifyOnline(
      {
        verifyUrl,
        timestamp,
        signature: edSignatureStr || pqSignatureStr,
        pqSignature: explicitPqSig || undefined,
        body: bodyString,
        contentSha256,
        keyId: requestedKeyId,
        pqKeyId: requestedPqKeyId,
      },
      fetchFn,
      timeoutMs,
    );
  } catch (error) {
    const onlineErr =
      error instanceof Error ? error.message : "Online verification failed";
    return fail(
      `${offlineError ? `${offlineError}; ` : ""}${onlineErr}`,
      "unverified",
      contentSha256,
    );
  }
}

export async function verifyApiResponseSignature(
  headers: HeaderLookup | null | undefined,
  rawBytes?: Uint8Array | string,
  options: VerifyPriceSignatureOptions = {},
): Promise<SignatureProvenance | null> {
  const sig = extractSignatureHeaders(headers);
  if (!sig) return null;

  const apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  const verifyUrl = resolveSafeVerifyUrl(sig.verifyUrl, apiBase);

  if (!sig.timestamp) {
    return {
      valid: false,
      signed: true,
      signature_verified: false,
      verification_method: "unverified",
      key_id: sig.keyId,
      algorithm: sig.algorithm || EXPECTED_ALGORITHM,
      timestamp: "",
      content_sha256: sig.contentSha256?.toLowerCase() ?? null,
      verify_url: verifyUrl,
      reason: "Response included X-OilPriceAPI-Signature without X-OilPriceAPI-Signature-Timestamp",
    };
  }

  if (rawBytes === undefined && !sig.contentSha256) {
    return {
      valid: false,
      signed: true,
      signature_verified: false,
      verification_method: "unverified",
      key_id: sig.keyId,
      algorithm: sig.algorithm || EXPECTED_ALGORITHM,
      timestamp: sig.timestamp,
      content_sha256: null,
      verify_url: verifyUrl,
      reason: "Raw response bytes and X-OilPriceAPI-Content-SHA256 were unavailable for verification",
    };
  }

  return verifyPriceSignature(
    {
      signature: sig.signature,
      timestamp: sig.timestamp,
      body: rawBytes,
      content_sha256: sig.contentSha256 ?? undefined,
      key_id: sig.keyId ?? undefined,
      algorithm: sig.algorithm ?? undefined,
      pq_signature: sig.pqSignature ?? undefined,
      pq_key_id: sig.pqKeyId ?? undefined,
      verify_url: sig.verifyUrl ?? undefined,
      mode: "auto",
    },
    options,
  );
}

export function formatSignatureProvenance(
  provenance: SignatureProvenance,
  options: { auditReceipt?: boolean; label?: string } = {},
): string {
  const statusLabel = provenance.signature_verified
    ? `verified (${provenance.algorithm})`
    : provenance.verification_method === "unverified"
      ? "unverified"
      : "verification failed";
  const keyId = provenance.key_id ?? "unknown";
  const heading = options.auditReceipt
    ? `### Cryptographic Receipt${options.label ? ` (${options.label})` : ""}`
    : "### Signature Provenance";

  const lines = [
    heading,
    `- **signed**: \`true\` · **signature_verified**: \`${provenance.signature_verified}\` (${statusLabel}, via \`${provenance.verification_method}\`)`,
    `- **key_id**: \`${keyId}\` · **algorithm**: \`${provenance.algorithm}\``,
  ];

  if (options.auditReceipt) {
    if (provenance.timestamp) {
      lines.push(`- **signed_at**: \`${provenance.timestamp}\``);
    }
    if (provenance.content_sha256) {
      lines.push(`- **content_sha256**: \`${provenance.content_sha256}\``);
    }
  }

  lines.push(`- **verify_url**: ${provenance.verify_url}`);

  if (!provenance.signature_verified && provenance.reason) {
    lines.push(`- **verification_note**: ${provenance.reason}`);
  }

  return lines.join("\n");
}
