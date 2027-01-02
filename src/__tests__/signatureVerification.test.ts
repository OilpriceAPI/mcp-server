import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiGateError,
  HEADER_BILLING_ACTION,
  HEADER_BILLING_STATUS,
  HEADER_CONTENT_SHA256,
  HEADER_KEY_ID,
  HEADER_SIGNATURE,
  HEADER_SIGNATURE_ALGORITHM,
  HEADER_SIGNATURE_TIMESTAMP,
  HEADER_VERIFY_URL,
  alertHttpError,
  canonicalSigningMessage,
  clearJwksCache,
  computeContentSha256,
  createSandboxServer,
  extractBillingNotice,
  formatBillingNotice,
  requestApi,
  verifyPriceSignature,
} from "../index.js";

function makeEd25519KeyPair(kid = "opa-ed25519-test-v1") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as {
    kty: "OKP";
    crv: "Ed25519";
    x: string;
  };
  return {
    kid,
    privateKey,
    jwk: { ...jwk, kid, alg: "EdDSA", use: "sig" },
  };
}

function signBody(
  body: string,
  timestamp: string,
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
) {
  const contentSha256 = computeContentSha256(body);
  const message = canonicalSigningMessage(timestamp, contentSha256);
  const sig = sign(null, Buffer.from(message, "utf8"), privateKey);
  return {
    contentSha256,
    signature: `v1=${sig.toString("base64url")}`,
  };
}

function signedResponse(
  payload: unknown,
  keyPair: ReturnType<typeof makeEd25519KeyPair>,
  extraHeaders: Record<string, string> = {},
) {
  const rawBody = JSON.stringify(payload);
  const timestamp = "2026-12-24T02:00:00Z";
  const { contentSha256, signature } = signBody(
    rawBody,
    timestamp,
    keyPair.privateKey,
  );
  return new Response(rawBody, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      [HEADER_KEY_ID]: keyPair.kid,
      [HEADER_SIGNATURE_ALGORITHM]: "Ed25519",
      [HEADER_SIGNATURE_TIMESTAMP]: timestamp,
      [HEADER_CONTENT_SHA256]: contentSha256,
      [HEADER_SIGNATURE]: signature,
      [HEADER_VERIFY_URL]: "https://api.oilpriceapi.com/v1/verify",
      ...extraHeaders,
    },
  });
}

describe("Ed25519 cryptographic signature verification", () => {
  beforeEach(() => {
    clearJwksCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearJwksCache();
  });

  it("verifies a valid Ed25519 signature offline using cached JWKS", async () => {
    const kp = makeEd25519KeyPair("opa-ed25519-2026-v1");
    const body = JSON.stringify({ status: "success", data: { code: "WTI_USD", price: 72.45 } });
    const timestamp = "2026-12-24T02:00:00Z";
    const { contentSha256, signature } = signBody(body, timestamp, kp.privateKey);

    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ keys: [kp.jwk] }), { status: 200 }),
    );

    const first = await verifyPriceSignature(
      {
        signature,
        timestamp,
        body,
        content_sha256: contentSha256,
        key_id: kp.kid,
        algorithm: "Ed25519",
      },
      { fetchFn: fetchSpy as unknown as typeof fetch },
    );

    expect(first).toMatchObject({
      valid: true,
      signed: true,
      signature_verified: true,
      verification_method: "offline-jwks",
      key_id: kp.kid,
      algorithm: "Ed25519",
      content_sha256: contentSha256,
      verify_url: "https://api.oilpriceapi.com/v1/verify",
    });

    // Second call uses cached JWKS without re-fetching.
    const second = await verifyPriceSignature(
      { signature, timestamp, body, key_id: kp.kid },
      { fetchFn: fetchSpy as unknown as typeof fetch },
    );
    expect(second.valid).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects tampered body immediately without falling back online", async () => {
    const kp = makeEd25519KeyPair();
    const body = JSON.stringify({ price: 72.45 });
    const tampered = JSON.stringify({ price: 99.99 });
    const timestamp = "2026-12-24T02:00:00Z";
    const { contentSha256, signature } = signBody(body, timestamp, kp.privateKey);
    const fetchSpy = vi.fn();

    const result = await verifyPriceSignature(
      {
        signature,
        timestamp,
        body: tampered,
        content_sha256: contentSha256,
        key_id: kp.kid,
      },
      { fetchFn: fetchSpy as unknown as typeof fetch },
    );

    expect(result.valid).toBe(false);
    expect(result.signature_verified).toBe(false);
    expect(result.reason).toMatch(/SHA-256 mismatch/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects forged Ed25519 signature bytes against known JWKS key", async () => {
    const kp = makeEd25519KeyPair();
    const other = makeEd25519KeyPair("other-key");
    const body = JSON.stringify({ price: 80.1 });
    const timestamp = "2026-12-24T02:00:00Z";
    const { contentSha256, signature } = signBody(body, timestamp, other.privateKey);

    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ keys: [kp.jwk] }), { status: 200 }),
    );

    const result = await verifyPriceSignature(
      {
        signature,
        timestamp,
        body,
        content_sha256: contentSha256,
        key_id: kp.kid,
      },
      { fetchFn: fetchSpy as unknown as typeof fetch },
    );

    expect(result.valid).toBe(false);
    expect(result.verification_method).toBe("offline-jwks");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("refreshes JWKS once on key rotation (unknown kid)", async () => {
    const oldKey = makeEd25519KeyPair("opa-ed25519-old");
    const newKey = makeEd25519KeyPair("opa-ed25519-new");
    const body = JSON.stringify({ price: 75.0 });
    const timestamp = "2026-12-24T02:00:00Z";
    const oldSig = signBody(body, timestamp, oldKey.privateKey);
    const newSig = signBody(body, timestamp, newKey.privateKey);

    let nowMs = 1_700_000_000_000;
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [oldKey.jwk] }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [oldKey.jwk, newKey.jwk] }), {
          status: 200,
        }),
      );

    // Prime cache with old key
    const r1 = await verifyPriceSignature(
      { signature: oldSig.signature, timestamp, body, key_id: oldKey.kid },
      { fetchFn: fetchSpy as unknown as typeof fetch, now: () => nowMs },
    );
    expect(r1.valid).toBe(true);

    // Advance past cooldown and verify with rotated key
    nowMs += 60_000;
    const r2 = await verifyPriceSignature(
      { signature: newSig.signature, timestamp, body, key_id: newKey.kid },
      { fetchFn: fetchSpy as unknown as typeof fetch, now: () => nowMs },
    );
    expect(r2.valid).toBe(true);
    expect(r2.key_id).toBe(newKey.kid);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("falls back to POST /v1/verify when JWKS is unreachable in auto mode", async () => {
    const kp = makeEd25519KeyPair("opa-ed25519-2026-v1");
    const body = JSON.stringify({ price: 82.0 });
    const timestamp = "2026-12-24T02:00:00Z";
    const { contentSha256, signature } = signBody(body, timestamp, kp.privateKey);

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/.well-known/jwks.json")) {
        throw new Error("JWKS unreachable");
      }
      if (url.endsWith("/v1/verify")) {
        return new Response(
          JSON.stringify({
            status: "success",
            data: {
              valid: true,
              key_id: kp.kid,
              algorithm: "Ed25519",
              content_sha256: contentSha256,
              timestamp,
              verified_at: "2026-12-24T02:00:05Z",
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await verifyPriceSignature(
      { signature, timestamp, body, key_id: kp.kid, mode: "auto" },
      { fetchFn: fetchSpy as unknown as typeof fetch },
    );

    expect(result).toMatchObject({
      valid: true,
      signed: true,
      signature_verified: true,
      verification_method: "online-api",
      key_id: kp.kid,
    });
  });

  it("rejects unsupported algorithms", async () => {
    const result = await verifyPriceSignature({
      signature: "v1=AAAA",
      timestamp: "2026-12-24T02:00:00Z",
      content_sha256: "a".repeat(64),
      algorithm: "HS256",
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Unsupported signature algorithm/i);
  });
});

describe("opa_verify_price_signature MCP tool & live audit receipts", () => {
  const server = createSandboxServer();
  const tools = (
    server as unknown as {
      _registeredTools: Record<
        string,
        {
          handler: (
            args: Record<string, unknown>,
            extra: Record<string, unknown>,
          ) => Promise<{
            content: Array<{ type: string; text: string }>;
            isError?: boolean;
          }>;
        }
      >;
    }
  )._registeredTools;

  beforeEach(() => {
    clearJwksCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearJwksCache();
  });

  it("verifies a signed payload via opa_verify_price_signature without an API key", async () => {
    vi.stubEnv("OILPRICEAPI_KEY", "");
    const kp = makeEd25519KeyPair("opa-ed25519-2026-v1");
    const body = JSON.stringify({ status: "success", data: { code: "BRENT_CRUDE_USD", price: 81.2 } });
    const timestamp = "2026-12-24T02:00:00Z";
    const { contentSha256, signature } = signBody(body, timestamp, kp.privateKey);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ keys: [kp.jwk] }), { status: 200 }),
      ),
    );

    const res = await tools.opa_verify_price_signature.handler(
      {
        signature,
        timestamp,
        body,
        content_sha256: contentSha256,
        key_id: kp.kid,
        mode: "auto",
      },
      {},
    );

    expect(res.isError).toBeUndefined();
    const text = res.content[0].text;
    expect(text).toContain('"valid": true');
    expect(text).toContain('"signature_verified": true');
    expect(text).toContain(kp.kid);
  });

  it("errors cleanly when neither body nor content_sha256 is supplied", async () => {
    const res = await tools.opa_verify_price_signature.handler(
      { signature: "v1=abc", timestamp: "2026-12-24T02:00:00Z" },
      {},
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/body.*content_sha256/i);
  });

  it("attaches verified cryptographic receipt to signed opa_get_price, opa_get_diesel_by_state, opa_get_marine_fuels, and opa_calculate_fuel_surcharge responses", async () => {
    vi.stubEnv("OILPRICEAPI_KEY", "test-paid-key");
    const kp = makeEd25519KeyPair("opa-ed25519-2026-v1");

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/.well-known/jwks.json")) {
        return new Response(JSON.stringify({ keys: [kp.jwk] }), { status: 200 });
      }
      if (url.includes("DIESEL_RETAIL_STATE_TX_USD")) {
        return signedResponse(
          {
            status: "success",
            data: {
              code: "DIESEL_RETAIL_STATE_TX_USD",
              price: 3.452,
              currency: "USD",
              updated_at: "2026-12-24T01:00:00Z",
            },
          },
          kp,
        );
      }
      if (url.includes("/v1/prices/latest?by_code=BRENT_CRUDE_USD")) {
        return signedResponse(
          {
            status: "success",
            data: {
              code: "BRENT_CRUDE_USD",
              price: 78.9,
              currency: "USD",
              updated_at: "2026-12-24T01:00:00Z",
            },
          },
          kp,
          {
            [HEADER_BILLING_STATUS]: "grace_period",
            [HEADER_BILLING_ACTION]: "Update payment method before 2026-12-31",
          },
        );
      }
      if (url.includes("/v1/prices/marine-fuels/latest")) {
        return signedResponse(
          {
            status: "success",
            data: {
              prices: [
                {
                  port_code: "SGSIN",
                  port_name: "Singapore",
                  fuels: [
                    {
                      fuel_type: "VLSFO",
                      price: 615.5,
                      currency: "USD",
                      unit: "metric ton",
                      as_of: "2026-12-24T00:00:00Z",
                      age_days: 0,
                      stale: false,
                    },
                  ],
                },
              ],
            },
          },
          kp,
        );
      }
      if (url.includes("/v1/fuel-surcharge/calculate")) {
        return signedResponse(
          {
            status: "success",
            data: {
              region: "national",
              commodity_code: "EIA_DIESEL_NATIONAL_USD",
              index: "EIA Weekly Retail On-Highway Diesel",
              as_of: "2026-12-22",
              stale: false,
              inputs: { base_price: 1.25, method: "percent", increment: 0.05, percent_per_increment: 1 },
              current: {
                week_of: "2026-12-22",
                diesel_price: 3.65,
                surcharge_percent: 48,
              },
              weeks: [],
            },
          },
          kp,
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchSpy);

    const priceRes = await tools.opa_get_price.handler({ commodity: "brent" }, {});
    expect(priceRes.isError).toBeUndefined();
    expect(priceRes.content[0].text).toContain("signed**: `true`");
    expect(priceRes.content[0].text).toContain("signature_verified**: `true`");
    expect(priceRes.content[0].text).toContain(kp.kid);
    expect(priceRes.content[0].text).toContain("https://api.oilpriceapi.com/v1/verify");
    expect(priceRes.content[0].text).toContain("Billing status (grace_period)");

    const dieselRes = await tools.opa_get_diesel_by_state.handler({ state: "TX" }, {});
    expect(dieselRes.isError).toBeUndefined();
    expect(dieselRes.content[0].text).toContain("Cryptographic Receipt");
    expect(dieselRes.content[0].text).toContain("signature_verified**: `true`");

    const marineRes = await tools.opa_get_marine_fuels.handler({ port: "SGSIN" }, {});
    expect(marineRes.isError).toBeUndefined();
    expect(marineRes.content[0].text).toContain("Cryptographic Receipt");
    expect(marineRes.content[0].text).toContain("signature_verified**: `true`");

    const surchargeRes = await tools.opa_calculate_fuel_surcharge.handler(
      { base_price: 1.25, method: "percent", increment: 0.05, percent_per_increment: 1 },
      {},
    );
    expect(surchargeRes.isError).toBeUndefined();
    expect(surchargeRes.content[0].text).toContain("Cryptographic Receipt");
    expect(surchargeRes.content[0].text).toContain("content_sha256");
  });
});

describe("402 credit_pack_checkout_url & proactive billing header notices", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("surfaces both checkout_url and $9 credit_pack_checkout_url plus billing headers on HTTP 402", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "Monthly quota exhausted",
          checkout_url: "https://checkout.stripe.com/c/pay/cs_plan_123",
          credit_pack_checkout_url: "https://checkout.stripe.com/c/pay/cs_pack_9",
        }),
        {
          status: 402,
          headers: {
            "Content-Type": "application/json",
            [HEADER_BILLING_STATUS]: "quota_exhausted",
            [HEADER_BILLING_ACTION]: "Purchase a $9 credit pack or upgrade your plan",
          },
        },
      ),
    );

    const err = await requestApi(
      "/v1/prices/latest?by_code=BRENT_CRUDE_USD",
      fetchSpy as unknown as typeof fetch,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiGateError);
    const gate = err as ApiGateError;
    expect(gate.status).toBe(402);
    expect(gate.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_plan_123");
    expect(gate.creditPackCheckoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_pack_9",
    );
    expect(gate.message).toContain("https://checkout.stripe.com/c/pay/cs_plan_123");
    expect(gate.message).toContain("One-time $9 credit pack: https://checkout.stripe.com/c/pay/cs_pack_9");
    expect(gate.message).toContain("Billing status (quota_exhausted)");
  });

  it("surfaces credit_pack_checkout_url and billing notices in alertHttpError", () => {
    const rawBody = JSON.stringify({
      message: "Trial ended",
      checkout_url: "https://www.oilpriceapi.com/pricing?plan=starter",
      credit_pack_checkout_url: "https://checkout.stripe.com/c/pay/cs_credit_9",
    });
    const msg = alertHttpError(
      {
        ok: false,
        status: 402,
        body: JSON.parse(rawBody),
        rawBody,
        headers: {
          [HEADER_BILLING_STATUS]: "trial_ended",
          [HEADER_BILLING_ACTION]: "Buy a one-time credit pack to resume calls",
        },
      },
      "create the price alert",
    );

    expect(msg).toContain("https://www.oilpriceapi.com/pricing?plan=starter");
    expect(msg).toContain("One-time $9 credit pack: https://checkout.stripe.com/c/pay/cs_credit_9");
    expect(msg).toContain("Billing status (trial_ended)");
  });

  it("ignores benign active billing status when no action header is present", () => {
    expect(
      extractBillingNotice({ [HEADER_BILLING_STATUS]: "active" }),
    ).toBeNull();
    expect(formatBillingNotice(null)).toBe("");

    const warning = extractBillingNotice({
      [HEADER_BILLING_STATUS]: "past_due",
      [HEADER_BILLING_ACTION]: "Update card in billing portal",
    });
    expect(warning).toEqual({
      status: "past_due",
      action: "Update card in billing portal",
    });
    expect(formatBillingNotice(warning)).toBe(
      "⚠ Billing status (past_due): Update card in billing portal",
    );
  });
});

function supportsMlDsa65(): boolean {
  try {
    generateKeyPairSync("ml-dsa-65");
    return true;
  } catch {
    return false;
  }
}

describe("post-quantum ML-DSA-65 (FIPS 204) hybrid verification", () => {
  beforeEach(() => {
    clearJwksCache();
  });

  afterEach(() => {
    clearJwksCache();
  });

  it("falls back to online POST /v1/verify for v2= ML-DSA-65 signatures when offline AKP is unavailable", async () => {
    const pqSig = `v2=${Buffer.alloc(3309, 7).toString("base64url")}`;
    const body = JSON.stringify({ status: "success", data: { code: "WTI_USD", price: 75.1 } });
    const timestamp = "2027-01-02T16:30:00Z";
    const contentSha256 = computeContentSha256(body);
    const fetchFn = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes("jwks.json")) {
        return new Response(JSON.stringify({ keys: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            valid: true,
            key_id: "opa-mldsa65-2027-v1",
            algorithm: "ML-DSA-65",
            content_sha256: contentSha256,
            timestamp,
          },
        }),
        { status: 200 },
      );
    });

    const result = await verifyPriceSignature(
      {
        body,
        timestamp,
        content_sha256: contentSha256,
        signature: pqSig,
        key_id: "opa-mldsa65-2027-v1",
        mode: "auto",
      },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    expect(result).toMatchObject({
      valid: true,
      signature_verified: true,
      algorithm: "ML-DSA-65",
      verification_method: "online-api",
    });
  });

  it.skipIf(!supportsMlDsa65())("verifies hybrid Ed25519 + ML-DSA-65 receipts offline via AKP+OKP JWKS", async () => {
    const ed = generateKeyPairSync("ed25519");
    const pq = generateKeyPairSync("ml-dsa-65");
    const edJwk = {
      ...(ed.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid: "opa-ed25519-test-v1",
      use: "sig",
      alg: "EdDSA",
    };
    const pqJwk = {
      ...(pq.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid: "opa-mldsa65-test-v1",
      use: "sig",
      alg: "ML-DSA-65",
    };
    const body = JSON.stringify({ status: "success", data: { code: "WTI_USD", price: 75.1 } });
    const timestamp = "2027-01-02T16:30:00Z";
    const { contentSha256, signature } = signBody(body, timestamp, ed.privateKey);
    const pqSigBytes = sign(null, Buffer.from(`${timestamp}.${contentSha256}`, "utf8"), pq.privateKey);
    const pqSignature = `v2=${pqSigBytes.toString("base64url")}`;

    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ keys: [pqJwk, edJwk] }), { status: 200 }),
    );

    const hybrid = await verifyPriceSignature(
      {
        body,
        timestamp,
        content_sha256: contentSha256,
        signature,
        key_id: "opa-ed25519-test-v1",
        pq_signature: pqSignature,
        pq_key_id: "opa-mldsa65-test-v1",
        mode: "offline",
      },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    expect(hybrid).toMatchObject({
      valid: true,
      signature_verified: true,
      pq_verified: true,
      hybrid_verified: true,
      algorithm: "Ed25519+ML-DSA-65",
      pq_key_id: "opa-mldsa65-test-v1",
      verification_method: "offline-jwks",
    });

    const badPq = await verifyPriceSignature(
      {
        body,
        timestamp,
        content_sha256: contentSha256,
        signature,
        key_id: "opa-ed25519-test-v1",
        pq_signature: `v2=${Buffer.alloc(3309, 0).toString("base64url")}`,
        pq_key_id: "opa-mldsa65-test-v1",
        mode: "offline",
      },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    expect(badPq.valid).toBe(false);
    expect(badPq.pq_verified).toBe(false);
    expect(badPq.hybrid_verified).toBe(false);

    const pqOnly = await verifyPriceSignature(
      {
        body,
        timestamp,
        content_sha256: contentSha256,
        signature: pqSignature,
        key_id: "opa-mldsa65-test-v1",
        mode: "offline",
      },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    expect(pqOnly).toMatchObject({
      valid: true,
      signature_verified: true,
      pq_verified: true,
      algorithm: "ML-DSA-65",
    });
  });
});
