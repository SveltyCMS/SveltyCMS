/**
 * @file tests/unit/auth/webauthn/webauthn-full-coverage.test.ts
 * @description Comprehensive unit tests for WebAuthn CBOR decoder, attestation/COSE parsing,
 * cryptographic assertion verification (P-256 & RS256), and WebAuthn ceremony helpers.
 *
 * Features:
 * - CBOR major types 0..7, 1/2/4/8-byte integer lengths, bigint overflow (>MAX_SAFE_INTEGER),
 *   semantic tags, float32/float64, simple values, non-string-key Maps, and truncated/invalid bounds
 * - Attestation authData parsing for EC2 P-256 and RSA COSE keys, unsupported curves/kty errors,
 *   and real node:crypto signature verification for both ES256 and RS256
 * - WebAuthn challenge storage/one-time consumption, CSPRNG generation, base64url codecs, RP ID resolution
 * - Full registration -> authentication round-trips (P-256 + RSA), backup flags, sign counter replay detection,
 *   and all clientData/RP-ID/origin/presence/credential error paths
 */

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeCBOR, decodeCBORPartial } from "@src/databases/auth/webauthn/cbor-decoder";
import { parseAuthData, verifyAssertionSignature } from "@src/databases/auth/webauthn/attestation";
import { CacheCategory } from "@src/databases/cache/types";
import type { Authenticator, User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/databases/db-interface";
import { nowISODateString } from "@utils/date";

const challengeStore = vi.hoisted(() => {
  const map = new Map<string, unknown>();
  return {
    map,
    set: vi.fn(async (key: string, value: unknown) => {
      map.set(key, value);
    }),
    get: vi.fn(async (key: string) => map.get(key) ?? null),
    delete: vi.fn(async (key: string) => {
      map.delete(key);
    }),
  };
});

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    set: challengeStore.set,
    get: challengeStore.get,
    delete: challengeStore.delete,
  },
}));

import {
  WEBAUTHN_CHALLENGE_PREFIX,
  WEBAUTHN_CHALLENGE_TTL_S,
  base64UrlToBuffer,
  bufferToBase64Url,
  buildAuthenticationOptions,
  buildRegistrationOptions,
  consumeWebAuthnChallenge,
  extractAuthDataFromAttestation,
  findAuthenticatorByCredentialId,
  generateWebAuthnChallenge,
  resolveRpId,
  storeWebAuthnChallenge,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  verifyRpIdHash,
} from "@src/databases/auth/webauthn/webauthn-service";

// Minimal deterministic CBOR encoder used solely to build valid WebAuthn COSE/attestation fixtures.
function encodeCborHeader(majorType: number, length: number): Buffer {
  const prefix = majorType << 5;
  if (length < 24) {
    return Buffer.from([prefix | length]);
  }
  if (length < 0x100) {
    return Buffer.from([prefix | 24, length]);
  }
  if (length < 0x10000) {
    const buf = Buffer.alloc(3);
    buf[0] = prefix | 25;
    buf.writeUInt16BE(length, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = prefix | 26;
  buf.writeUInt32BE(length, 1);
  return buf;
}

function encodeCborInt(n: number): Buffer {
  if (n >= 0) return encodeCborHeader(0, n);
  return encodeCborHeader(1, -1 - n);
}

function encodeCborBytes(bytes: Buffer): Buffer {
  return Buffer.concat([encodeCborHeader(2, bytes.length), bytes]);
}

function encodeCborText(text: string): Buffer {
  const utf8 = Buffer.from(text, "utf8");
  return Buffer.concat([encodeCborHeader(3, utf8.length), utf8]);
}

function encodeCborMap(entries: Array<[Buffer, Buffer]>): Buffer {
  const parts: Buffer[] = [encodeCborHeader(5, entries.length)];
  for (const [k, v] of entries) {
    parts.push(k, v);
  }
  return Buffer.concat(parts);
}

function buildAttestedAuthData(params: {
  rpId: string;
  flags: number;
  signCount: number;
  credentialId: Buffer;
  coseKeyBytes: Buffer;
  trailingExtensions?: Buffer;
}): Buffer {
  const rpIdHash = createHash("sha256").update(params.rpId).digest();
  const header = Buffer.alloc(37);
  rpIdHash.copy(header, 0);
  header[32] = params.flags;
  header.writeUInt32BE(params.signCount, 33);

  const aaguid = Buffer.alloc(16, 0xaa);
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(params.credentialId.length, 0);

  return Buffer.concat([
    header,
    aaguid,
    idLen,
    params.credentialId,
    params.coseKeyBytes,
    params.trailingExtensions ?? Buffer.alloc(0),
  ]);
}

function buildEc2CoseKey(jwk: JsonWebKey, curveId = 1): Buffer {
  return encodeCborMap([
    [encodeCborInt(1), encodeCborInt(2)], // kty: EC2
    [encodeCborInt(3), encodeCborInt(-7)], // alg: ES256
    [encodeCborInt(-1), encodeCborInt(curveId)], // crv
    [encodeCborInt(-2), encodeCborBytes(Buffer.from(jwk.x!, "base64url"))],
    [encodeCborInt(-3), encodeCborBytes(Buffer.from(jwk.y!, "base64url"))],
  ]);
}

function buildRsaCoseKey(jwk: JsonWebKey): Buffer {
  return encodeCborMap([
    [encodeCborInt(1), encodeCborInt(3)], // kty: RSA
    [encodeCborInt(3), encodeCborInt(-257)], // alg: RS256
    [encodeCborInt(-1), encodeCborBytes(Buffer.from(jwk.n!, "base64url"))],
    [encodeCborInt(-2), encodeCborBytes(Buffer.from(jwk.e!, "base64url"))],
  ]);
}

describe("CBOR decoder full coverage", () => {
  it("decodes 1/2/4/8-byte unsigned integers and returns bigint above MAX_SAFE_INTEGER", () => {
    // 1-byte (255)
    expect(decodeCBOR(Uint8Array.from([0x18, 0xff]))).toBe(255);
    // 2-byte (65535)
    expect(decodeCBOR(Uint8Array.from([0x19, 0xff, 0xff]))).toBe(65_535);
    // 4-byte safe uint32 (0x0010_0000 = 1_048_576, 0x7fff_ffff = 2_147_483_647)
    expect(decodeCBOR(Uint8Array.from([0x1a, 0x00, 0x10, 0x00, 0x00]))).toBe(1_048_576);
    expect(decodeCBOR(Uint8Array.from([0x1a, 0x7f, 0xff, 0xff, 0xff]))).toBe(2_147_483_647);
    // 8-byte <= MAX_SAFE_INTEGER -> JS number
    expect(
      decodeCBOR(Uint8Array.from([0x1b, 0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
    ).toBe(Number.MAX_SAFE_INTEGER);
    // 8-byte > MAX_SAFE_INTEGER -> bigint
    expect(
      decodeCBOR(Uint8Array.from([0x1b, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])),
    ).toBe(9_007_199_254_740_992n);
    expect(
      decodeCBOR(Uint8Array.from([0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
    ).toBe(18_446_744_073_709_551_615n);
  });

  it("decodes negative integers across 1/2/4/8-byte widths including bigint negative integers", () => {
    expect(decodeCBOR(Uint8Array.from([0x38, 0x18]))).toBe(-25);
    expect(decodeCBOR(Uint8Array.from([0x3a, 0x00, 0x01, 0x00, 0x00]))).toBe(-65_537);
    // 8-byte safe negative
    expect(
      decodeCBOR(Uint8Array.from([0x3b, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00])),
    ).toBe(-4_294_967_297);
    // 8-byte bigint negative: -1n - 9007199254740992n = -9007199254740993n
    expect(
      decodeCBOR(Uint8Array.from([0x3b, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])),
    ).toBe(-9_007_199_254_740_993n);
  });

  it("decodes nested arrays, string/int-keyed objects, non-primitive-key Maps, and semantic tags (major type 6)", () => {
    // Map with integer + negative keys (COSE style) -> plain object
    const coseMap = encodeCborMap([
      [encodeCborInt(1), encodeCborInt(2)],
      [encodeCborInt(-1), encodeCborInt(1)],
    ]);
    expect(decodeCBOR(coseMap)).toEqual({ 1: 2, "-1": 1 });

    // Map with boolean key -> returns JS Map instance (not plain object)
    const boolKeyMap = Uint8Array.from([0xa2, 0xf5, 0x01, 0xf4, 0x02]);
    const decodedMap = decodeCBOR(boolKeyMap);
    expect(decodedMap).toBeInstanceOf(Map);
    expect((decodedMap as Map<unknown, unknown>).get(true)).toBe(1);
    expect((decodedMap as Map<unknown, unknown>).get(false)).toBe(2);

    // Major type 6 (semantic tag): tag 0 wrapping text string "2026-11-28"
    const tagged = Buffer.concat([Buffer.from([0xc0]), encodeCborText("2026-11-28")]);
    expect(decodeCBOR(tagged)).toBe("2026-11-28");

    // Multi-byte UTF-8 text string & nested array containing map
    const utf8 = encodeCborText("€🚀");
    expect(decodeCBOR(utf8)).toBe("€🚀");
    const nestedArr = Buffer.concat([Buffer.from([0x82]), coseMap, utf8]);
    expect(decodeCBOR(nestedArr)).toEqual([{ 1: 2, "-1": 1 }, "€🚀"]);
  });

  it("decodes major type 7 simple values (<20, false, true, null, undefined) and float32 / float64", () => {
    expect(decodeCBOR(Uint8Array.from([0xe0]))).toBe(0);
    expect(decodeCBOR(Uint8Array.from([0xf3]))).toBe(19);
    expect(decodeCBOR(Uint8Array.from([0xf4]))).toBe(false);
    expect(decodeCBOR(Uint8Array.from([0xf5]))).toBe(true);
    expect(decodeCBOR(Uint8Array.from([0xf6]))).toBeNull();
    expect(decodeCBOR(Uint8Array.from([0xf7]))).toBeUndefined();

    // IEEE 754 float32 (1.5 -> 0x3fc00000)
    const f32 = Buffer.alloc(5);
    f32[0] = 0xfa;
    f32.writeFloatBE(1.5, 1);
    expect(decodeCBOR(f32)).toBe(1.5);

    // IEEE 754 float64 (Math.PI)
    const f64 = Buffer.alloc(9);
    f64[0] = 0xfb;
    f64.writeDoubleBE(Math.PI, 1);
    expect(decodeCBOR(f64)).toBeCloseTo(Math.PI, 12);
  });

  it("rejects empty, truncated, indefinite-length, and unsupported simple/float CBOR streams", () => {
    // Empty input
    expect(() => decodeCBOR(Uint8Array.from([]))).toThrow("Unexpected end of CBOR data");
    // Truncated 2-byte uint
    expect(() => decodeCBOR(Uint8Array.from([0x19, 0x01]))).toThrow("Unexpected end of CBOR data");
    // Truncated byte string
    expect(() => decodeCBOR(Uint8Array.from([0x45, 0x01, 0x02]))).toThrow(
      "Unexpected end of CBOR data while reading bytes",
    );
    // Truncated float32
    expect(() => decodeCBOR(Uint8Array.from([0xfa, 0x3f, 0xc0]))).toThrow(
      "Unexpected end of CBOR data while reading bytes",
    );
    // Truncated float64
    expect(() => decodeCBOR(Uint8Array.from([0xfb, 0x40, 0x09]))).toThrow(
      "Unexpected end of CBOR data while reading bytes",
    );
    // Invalid integer length identifier (28, 31 indefinite)
    expect(() => decodeCBOR(Uint8Array.from([0x1c]))).toThrow(
      "Invalid CBOR integer length identifier: 28",
    );
    expect(() => decodeCBOR(Uint8Array.from([0x5f]))).toThrow(
      "Invalid CBOR integer length identifier: 31",
    );
    // Unsupported simple/float (float16 = 25, break = 31)
    expect(() => decodeCBOR(Uint8Array.from([0xf9, 0x00, 0x00]))).toThrow(
      "Unsupported simple/float value: 25",
    );
    expect(() => decodeCBOR(Uint8Array.from([0xff]))).toThrow("Unsupported simple/float value: 31");
  });

  it("tracks exact bytesRead via decodeCBORPartial on Buffer slices", () => {
    const prefix = Buffer.from([0xde, 0xad]);
    const item = encodeCborText("ok");
    const trailer = Buffer.from([0xbe, 0xef]);
    const combined = Buffer.concat([prefix, item, trailer]);

    const res = decodeCBORPartial(combined, 2);
    expect(res.value).toBe("ok");
    expect(res.bytesRead).toBe(item.length);
  });

  it("decodes immediate/1-byte/2-byte integers, empty containers/strings, and an offset partial slice", () => {
    expect(decodeCBOR(Uint8Array.from([0x0a]))).toBe(10);
    expect(decodeCBOR(Uint8Array.from([0x18, 24]))).toBe(24);
    expect(decodeCBOR(Uint8Array.from([0x19, 0x01, 0xf4]))).toBe(500);
    expect(decodeCBOR(Uint8Array.from([0x20]))).toBe(-1);
    expect(decodeCBOR(Uint8Array.from([0x29]))).toBe(-10);
    expect(decodeCBOR(Uint8Array.from([0x39, 0x01, 0xf3]))).toBe(-500);
    expect(decodeCBOR(Uint8Array.from([0x40]))).toEqual(Buffer.from([]));
    expect(decodeCBOR(Uint8Array.from([0x45, 104, 101, 108, 108, 111]))).toEqual(
      Buffer.from("hello"),
    );
    expect(decodeCBOR(Uint8Array.from([0x60]))).toBe("");
    expect(decodeCBOR(Uint8Array.from([0x65, 104, 101, 108, 108, 111]))).toBe("hello");
    expect(decodeCBOR(Uint8Array.from([0x80]))).toEqual([]);
    expect(decodeCBOR(Uint8Array.from([0x83, 0x01, 0x02, 0x03]))).toEqual([1, 2, 3]);
    expect(decodeCBOR(Uint8Array.from([0xa0]))).toEqual({});
    expect(decodeCBOR(Uint8Array.from([0xa1, 0x61, 0x61, 0x01]))).toEqual({ a: 1 });

    const partial = Uint8Array.from([0x01, 0x02, 0x19, 0x01, 0xf4, 0x99]);
    const result = decodeCBORPartial(partial, 2);
    expect(result.value).toBe(500);
    expect(result.bytesRead).toBe(3);
  });
});

describe("WebAuthn attestation parsing & signature verification", () => {
  it("parses attested EC2 P-256 credential data, trims trailing extension bytes, and verifies real signature", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const expectedJwk = publicKey.export({ format: "jwk" });
    const credentialId = Buffer.from("cred-ec2-12345678");
    const coseKey = buildEc2CoseKey(expectedJwk, 1);
    const trailing = encodeCborMap([[encodeCborText("credProps"), encodeCborInt(1)]]);

    const authData = buildAttestedAuthData({
      rpId: "cms.example",
      flags: 0x41, // UP + AT
      signCount: 42,
      credentialId,
      coseKeyBytes: coseKey,
      trailingExtensions: trailing,
    });

    const parsed = parseAuthData(authData);
    expect(parsed.flags).toBe(0x41);
    expect(parsed.signCount).toBe(42);
    expect(parsed.aaguid).toEqual(Buffer.alloc(16, 0xaa));
    expect(parsed.credentialID).toEqual(credentialId);
    expect(parsed.credentialPublicKey).toEqual(coseKey);
    expect(parsed.credentialPublicKeyJWK).toEqual({
      kty: "EC",
      crv: "P-256",
      x: expectedJwk.x,
      y: expectedJwk.y,
    });

    // Verify a real ECDSA signature using the JWK extracted by parseAuthData
    const clientDataStr = JSON.stringify({
      type: "webauthn.get",
      challenge: "c",
      origin: "https://cms.example",
    });
    const clientDataHash = createHash("sha256").update(clientDataStr).digest();
    const assertionAuthData = authData.subarray(0, 37);
    const sig = sign("sha256", Buffer.concat([assertionAuthData, clientDataHash]), privateKey);

    expect(
      verifyAssertionSignature({
        authenticatorData: assertionAuthData,
        clientDataJSON: clientDataStr,
        signature: sig,
        publicKeyJWK: parsed.credentialPublicKeyJWK,
      }),
    ).toBe(true);

    // Tampered signature must fail
    const badSig = Buffer.from(sig);
    badSig[badSig.length - 1] ^= 0xff;
    expect(
      verifyAssertionSignature({
        authenticatorData: assertionAuthData,
        clientDataJSON: clientDataStr,
        signature: badSig,
        publicKeyJWK: parsed.credentialPublicKeyJWK,
      }),
    ).toBe(false);
  });

  it("parses attested RSA credential data and verifies real RS256 assertion signature", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const expectedJwk = publicKey.export({ format: "jwk" });
    const credentialId = Buffer.from("cred-rsa-87654321");
    const coseKey = buildRsaCoseKey(expectedJwk);

    const authData = buildAttestedAuthData({
      rpId: "rsa.example",
      flags: 0x45, // UP + UV + AT
      signCount: 7,
      credentialId,
      coseKeyBytes: coseKey,
    });

    const parsed = parseAuthData(authData);
    expect(parsed.credentialPublicKeyJWK).toEqual({
      kty: "RSA",
      n: expectedJwk.n,
      e: expectedJwk.e,
    });

    const clientDataBuf = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: "rsa-chal",
        origin: "https://rsa.example",
      }),
    );
    const clientDataHash = createHash("sha256").update(clientDataBuf).digest();
    const assertionAuthData = authData.subarray(0, 37);
    const sig = sign("sha256", Buffer.concat([assertionAuthData, clientDataHash]), privateKey);

    expect(
      verifyAssertionSignature({
        authenticatorData: assertionAuthData,
        clientDataJSON: new Uint8Array(clientDataBuf),
        signature: sig,
        publicKeyJWK: parsed.credentialPublicKeyJWK,
      }),
    ).toBe(true);
  });

  it("rejects short authData, short attested data, truncated credential ID, unsupported curves, and unsupported key types", () => {
    // < 37 bytes
    expect(() => parseAuthData(Buffer.alloc(36))).toThrow("authData buffer is too short");

    // AT flag set (0x40) but < 55 bytes
    const shortAttested = Buffer.alloc(54);
    shortAttested[32] = 0x41;
    expect(() => parseAuthData(shortAttested)).toThrow(
      "authData with attested credential data is too short",
    );

    // credentialIdLength larger than remaining buffer
    const shortCredId = Buffer.alloc(60);
    shortCredId[32] = 0x41;
    shortCredId.writeUInt16BE(20, 53); // needs 55 + 20 = 75 bytes
    expect(() => parseAuthData(shortCredId)).toThrow(
      "authData is too short for the credential ID length specified",
    );

    // Unsupported EC curve (crv = 2 / P-384)
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = publicKey.export({ format: "jwk" });
    const badCurveAuthData = buildAttestedAuthData({
      rpId: "cms.example",
      flags: 0x41,
      signCount: 0,
      credentialId: Buffer.from("cid"),
      coseKeyBytes: buildEc2CoseKey(jwk, 2),
    });
    expect(() => parseAuthData(badCurveAuthData)).toThrow("Unsupported EC curve: 2");

    // Unsupported COSE key type (kty = 1 / OKP)
    const okpKey = encodeCborMap([
      [encodeCborInt(1), encodeCborInt(1)],
      [encodeCborInt(-1), encodeCborInt(6)],
    ]);
    const badKtyAuthData = buildAttestedAuthData({
      rpId: "cms.example",
      flags: 0x41,
      signCount: 0,
      credentialId: Buffer.from("cid"),
      coseKeyBytes: okpKey,
    });
    expect(() => parseAuthData(badKtyAuthData)).toThrow("Unsupported COSE key type: 1");
  });

  it("parses minimal authData without attested credential data", () => {
    const rpIdHash = createHash("sha256").update("localhost").digest();
    const buf = Buffer.alloc(37);
    rpIdHash.copy(buf, 0);
    buf[32] = 0x01;
    buf.writeUInt32BE(1, 33);

    const parsed = parseAuthData(buf);
    expect(parsed.flags).toBe(0x01);
    expect(parsed.signCount).toBe(1);
    expect(parsed.rpIdHash.equals(rpIdHash)).toBe(true);
  });
});

describe("WebAuthn service ceremonies & helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    challengeStore.map.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stores and consumes one-time WebAuthn challenges with TTL and replay prevention", async () => {
    const challenge = generateWebAuthnChallenge();
    expect(base64UrlToBuffer(challenge)).toHaveLength(32);
    expect(generateWebAuthnChallenge()).not.toBe(challenge);

    await storeWebAuthnChallenge(challenge, { userId: "u-42", type: "registration" });
    expect(challengeStore.set).toHaveBeenCalledWith(
      `${WEBAUTHN_CHALLENGE_PREFIX}${challenge}`,
      { userId: "u-42", type: "registration" },
      WEBAUTHN_CHALLENGE_TTL_S,
      null,
      CacheCategory.SESSION,
    );

    // First consume returns payload and deletes key
    expect(await consumeWebAuthnChallenge(challenge)).toEqual({
      userId: "u-42",
      type: "registration",
    });
    expect(challengeStore.delete).toHaveBeenCalledWith(
      `${WEBAUTHN_CHALLENGE_PREFIX}${challenge}`,
      null,
    );

    // Second consume returns null (replay blocked)
    expect(await consumeWebAuthnChallenge(challenge)).toBeNull();
    // Unknown challenge returns null
    expect(await consumeWebAuthnChallenge("never-stored")).toBeNull();
  });

  it("rejects a wrong-type challenge deterministically and consumes it once", async () => {
    const regChallenge = generateWebAuthnChallenge();
    await storeWebAuthnChallenge(regChallenge, { userId: "u-42", type: "registration" });
    // Registration challenge cannot be used on the authentication path.
    expect(await consumeWebAuthnChallenge(regChallenge, "authentication")).toBeNull();
    // Mismatch consumed the entry, so the correct path cannot replay it either.
    expect(await consumeWebAuthnChallenge(regChallenge, "registration")).toBeNull();

    const authChallenge = generateWebAuthnChallenge();
    await storeWebAuthnChallenge(authChallenge, { userId: "u-42", type: "authentication" });
    // Authentication challenge cannot be used on the registration path.
    expect(await consumeWebAuthnChallenge(authChallenge, "registration")).toBeNull();
    expect(await consumeWebAuthnChallenge(authChallenge, "authentication")).toBeNull();

    // Matching expectedType succeeds.
    const matching = generateWebAuthnChallenge();
    await storeWebAuthnChallenge(matching, { userId: "u-42", type: "authentication" });
    expect(await consumeWebAuthnChallenge(matching, "authentication")).toEqual({
      userId: "u-42",
      type: "authentication",
    });
  });

  it("round-trips the UV requirement in the challenge payload", async () => {
    const challenge = generateWebAuthnChallenge();
    await storeWebAuthnChallenge(challenge, {
      userId: "u-mfa",
      type: "authentication",
      requireUserVerification: true,
    });
    expect(await consumeWebAuthnChallenge(challenge, "authentication")).toEqual({
      userId: "u-mfa",
      type: "authentication",
      requireUserVerification: true,
    });
  });

  it("round-trips base64url buffers, resolves RP IDs, verifies RP ID hash, and finds authenticators", () => {
    const raw = Buffer.from([0xfb, 0xff, 0xee, 0x00, 0x12, 0x34]);
    const encoded = bufferToBase64Url(raw);
    expect(encoded).not.toContain("+");
    expect(encoded).not.toContain("/");
    expect(encoded).not.toContain("=");
    expect(base64UrlToBuffer(encoded)).toEqual(raw);

    expect(resolveRpId("CMS.Example.COM:8443")).toBe("cms.example.com");
    expect(resolveRpId("LOCALHOST:5173")).toBe("localhost");
    expect(resolveRpId("app.sveltycms.com")).toBe("app.sveltycms.com");

    const rpBuf = Buffer.concat([
      createHash("sha256").update("app.sveltycms.com").digest(),
      Buffer.alloc(5),
    ]);
    expect(verifyRpIdHash(rpBuf, "app.sveltycms.com")).toBe(true);
    expect(verifyRpIdHash(rpBuf, "evil.com")).toBe(false);

    const authA: Authenticator = {
      credentialID: "cred-a",
      credentialPublicKey: "pk-a",
      counter: 1,
      credentialDeviceType: "multi-device",
      credentialBackedUp: false,
      createdAt: nowISODateString(),
    };
    const authB: Authenticator = { ...authA, credentialID: "cred-b" };

    expect(findAuthenticatorByCredentialId([authA, authB], "cred-b")).toBe(authB);
    expect(findAuthenticatorByCredentialId([authA], "missing")).toBeUndefined();
    expect(findAuthenticatorByCredentialId(undefined, "cred-a")).toBeUndefined();
  });

  it("builds registration options (with/without username & existing authenticators) and authentication options", () => {
    const challenge = generateWebAuthnChallenge();
    const userWithAuths: User = {
      _id: "u-reg-1" as DatabaseId,
      email: "user@cms.example",
      username: "Alice",
      role: "editor",
      permissions: [],
      createdAt: nowISODateString(),
      updatedAt: nowISODateString(),
      authenticators: [
        {
          credentialID: bufferToBase64Url(Buffer.from("existing-cred-1")),
          credentialPublicKey: "pk",
          counter: 3,
          credentialDeviceType: "multi-device",
          credentialBackedUp: true,
          transports: ["internal", "hybrid"],
          createdAt: nowISODateString(),
        },
      ],
    };

    const regOpts = buildRegistrationOptions(userWithAuths, "cms.example", challenge);
    expect(regOpts.rp).toEqual({ name: "SveltyCMS", id: "cms.example" });
    expect(regOpts.user).toEqual({
      id: Buffer.from("u-reg-1"),
      name: "user@cms.example",
      displayName: "Alice",
    });
    expect(regOpts.challenge).toEqual(base64UrlToBuffer(challenge));
    // Ordinary registration allows presence-only authenticators.
    expect(regOpts.authenticatorSelection.userVerification).toBe("preferred");
    // MFA-required roles / enrolled users demand UV.
    const mfaRegOpts = buildRegistrationOptions(userWithAuths, "cms.example", challenge, true);
    expect(mfaRegOpts.authenticatorSelection.userVerification).toBe("required");
    expect(regOpts.pubKeyCredParams).toEqual([
      { alg: -7, type: "public-key" },
      { alg: -257, type: "public-key" },
    ]);
    expect(regOpts.excludeCredentials).toEqual([
      {
        type: "public-key",
        id: Buffer.from("existing-cred-1"),
        transports: ["internal", "hybrid"],
      },
    ]);

    // User without username or authenticators falls back to email & []
    const bareUser: User = { ...userWithAuths, username: undefined, authenticators: undefined };
    const bareOpts = buildRegistrationOptions(bareUser, "cms.example", challenge);
    expect(bareOpts.user.displayName).toBe("user@cms.example");
    expect(bareOpts.excludeCredentials).toEqual([]);

    // Authentication options
    const credIdB64 = bufferToBase64Url(Buffer.from("allow-1"));
    const authOpts = buildAuthenticationOptions("cms.example", challenge, [
      { id: credIdB64, type: "public-key", transports: ["usb"] },
    ]);
    expect(authOpts.rpId).toBe("cms.example");
    expect(authOpts.timeout).toBe(60_000);
    expect(authOpts.userVerification).toBe("preferred");
    expect(authOpts.allowCredentials).toEqual([
      { type: "public-key", id: Buffer.from("allow-1"), transports: ["usb"] },
    ]);
    const mfaAuthOpts = buildAuthenticationOptions(
      "cms.example",
      challenge,
      [{ id: credIdB64, type: "public-key", transports: ["usb"] }],
      true,
    );
    expect(mfaAuthOpts.userVerification).toBe("required");
  });

  it("extracts authData from attestationObject via string key 'authData' or integer key -2 and rejects missing/invalid authData", () => {
    const sampleAuthData = Buffer.alloc(37, 0x11);

    const withStringKey = encodeCborMap([
      [encodeCborText("fmt"), encodeCborText("none")],
      [encodeCborText("authData"), encodeCborBytes(sampleAuthData)],
    ]);
    expect(extractAuthDataFromAttestation(bufferToBase64Url(withStringKey))).toEqual(
      sampleAuthData,
    );

    const withIntKey = encodeCborMap([[encodeCborInt(-2), encodeCborBytes(sampleAuthData)]]);
    expect(extractAuthDataFromAttestation(bufferToBase64Url(withIntKey))).toEqual(sampleAuthData);

    const missingKey = encodeCborMap([[encodeCborText("fmt"), encodeCborText("none")]]);
    expect(() => extractAuthDataFromAttestation(bufferToBase64Url(missingKey))).toThrow(
      "authData missing from attestationObject",
    );

    const wrongType = encodeCborMap([[encodeCborText("authData"), encodeCborText("not-a-buffer")]]);
    expect(() => extractAuthDataFromAttestation(bufferToBase64Url(wrongType))).toThrow(
      "authData missing from attestationObject",
    );
  });

  it("completes full P-256 registration -> authentication ceremony including counter increment, zero-counter, and replay/error gates", () => {
    const rpId = "cms.example";
    const origin = "https://cms.example";
    const regChallenge = generateWebAuthnChallenge();
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = publicKey.export({ format: "jwk" });
    const credId = Buffer.from("passkey-p256-001");

    const regAuthData = buildAttestedAuthData({
      rpId,
      flags: 0x55, // UP (0x01) + UV (0x04) + BS (0x10) + AT (0x40)
      signCount: 5,
      credentialId: credId,
      coseKeyBytes: buildEc2CoseKey(jwk, 1),
    });
    const attestationObject = encodeCborMap([
      [encodeCborText("fmt"), encodeCborText("none")],
      [encodeCborText("authData"), encodeCborBytes(regAuthData)],
    ]);
    const regClientData = bufferToBase64Url(
      Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: regChallenge, origin })),
    );

    const registered = verifyRegistrationResponse(
      {
        id: bufferToBase64Url(credId),
        rawId: bufferToBase64Url(credId),
        type: "public-key",
        response: {
          attestationObject: bufferToBase64Url(attestationObject),
          clientDataJSON: regClientData,
        },
      },
      regChallenge,
      rpId,
      origin,
    );

    expect(registered.credentialID).toBe(bufferToBase64Url(credId));
    expect(registered.counter).toBe(5);
    expect(registered.credentialBackedUp).toBe(true);
    expect(registered.credentialDeviceType).toBe("multi-device");
    expect(registered.transports).toEqual(["internal", "hybrid"]);
    expect(registered.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Helper to sign assertion with the registered private key
    const makeAssertion = (opts: {
      challenge?: string;
      type?: string;
      origin?: string;
      rpIdForHash?: string;
      flags?: number;
      signCount?: number;
      tamperSig?: boolean;
    }) => {
      const authChallenge = opts.challenge ?? generateWebAuthnChallenge();
      const cdRaw = Buffer.from(
        JSON.stringify({
          type: opts.type ?? "webauthn.get",
          challenge: authChallenge,
          origin: opts.origin ?? origin,
        }),
      );
      const ad = Buffer.alloc(37);
      createHash("sha256")
        .update(opts.rpIdForHash ?? rpId)
        .digest()
        .copy(ad, 0);
      ad[32] = opts.flags ?? 0x05;
      ad.writeUInt32BE(opts.signCount ?? 6, 33);

      const sig = sign(
        "sha256",
        Buffer.concat([ad, createHash("sha256").update(cdRaw).digest()]),
        privateKey,
      );
      if (opts.tamperSig) sig[0] ^= 0xff;
      return {
        authChallenge,
        response: {
          id: registered.credentialID,
          rawId: registered.credentialID,
          type: "public-key" as const,
          response: {
            authenticatorData: bufferToBase64Url(ad),
            clientDataJSON: bufferToBase64Url(cdRaw),
            signature: bufferToBase64Url(sig),
          },
        },
      };
    };

    // 1. Valid authentication with signCount > stored.counter (6 > 5)
    const ok = makeAssertion({ signCount: 6 });
    expect(
      verifyAuthenticationResponse(ok.response, ok.authChallenge, rpId, registered, origin),
    ).toEqual({
      verified: true,
      newCounter: 6,
      userVerified: true,
    });

    // 2. Valid authentication with signCount === 0 (passkeys without hardware counter) -> stored.counter + 1
    const zeroCounter = makeAssertion({ signCount: 0 });
    expect(
      verifyAuthenticationResponse(
        zeroCounter.response,
        zeroCounter.authChallenge,
        rpId,
        registered,
        origin,
      ),
    ).toEqual({
      verified: true,
      newCounter: 6,
      userVerified: true,
    });

    // 3. Replayed/cloned signCount <= stored.counter (5 <= 5) -> throws
    const replay = makeAssertion({ signCount: 5 });
    expect(() =>
      verifyAuthenticationResponse(replay.response, replay.authChallenge, rpId, registered, origin),
    ).toThrow("Authenticator sign counter did not increase");

    // 4. Invalid signature -> returns verified:false with unchanged counter
    const badSig = makeAssertion({ signCount: 7, tamperSig: true });
    expect(
      verifyAuthenticationResponse(badSig.response, badSig.authChallenge, rpId, registered, origin),
    ).toEqual({
      verified: false,
      newCounter: 5,
      userVerified: false,
    });

    // 5. Wrong authentication clientData type, challenge mismatch, empty expectedOrigin, RP ID hash mismatch
    const wrongType = makeAssertion({ type: "webauthn.create" });
    expect(() =>
      verifyAuthenticationResponse(
        wrongType.response,
        wrongType.authChallenge,
        rpId,
        registered,
        origin,
      ),
    ).toThrow("Invalid authentication clientData type");

    const wrongChallenge = makeAssertion({ challenge: "other-chal" });
    expect(() =>
      verifyAuthenticationResponse(
        wrongChallenge.response,
        "expected-chal",
        rpId,
        registered,
        origin,
      ),
    ).toThrow("Authentication challenge mismatch");

    expect(() =>
      verifyAuthenticationResponse(ok.response, ok.authChallenge, rpId, registered, ""),
    ).toThrow("WebAuthn origin mismatch");

    const foreignOrigin = makeAssertion({ origin: "https://evil.example" });
    expect(() =>
      verifyAuthenticationResponse(
        foreignOrigin.response,
        foreignOrigin.authChallenge,
        rpId,
        registered,
        origin,
      ),
    ).toThrow("WebAuthn origin mismatch");

    const missingUserPresence = makeAssertion({ flags: 0x00 });
    expect(() =>
      verifyAuthenticationResponse(
        missingUserPresence.response,
        missingUserPresence.authChallenge,
        rpId,
        registered,
        origin,
      ),
    ).toThrow("WebAuthn user presence flag missing");

    // UP present but UV (user verified, 0x04) missing: ordinary login accepts
    // it with userVerified:false; MFA-required policy rejects it.
    const missingUserVerification = makeAssertion({ flags: 0x01 });
    expect(
      verifyAuthenticationResponse(
        missingUserVerification.response,
        missingUserVerification.authChallenge,
        rpId,
        registered,
        origin,
      ),
    ).toEqual({
      verified: true,
      newCounter: 6,
      userVerified: false,
    });
    expect(() =>
      verifyAuthenticationResponse(
        missingUserVerification.response,
        missingUserVerification.authChallenge,
        rpId,
        registered,
        origin,
        true,
      ),
    ).toThrow("WebAuthn user verification flag missing");

    const wrongRp = makeAssertion({ rpIdForHash: "other.example" });
    expect(() =>
      verifyAuthenticationResponse(
        wrongRp.response,
        wrongRp.authChallenge,
        rpId,
        registered,
        origin,
      ),
    ).toThrow("Authentication RP ID hash mismatch");
  });

  it("rejects malformed registration responses across all validation stages", () => {
    const rpId = "cms.example";
    const origin = "https://cms.example";
    const challenge = "reg-chal-1";

    const minimalAuthData = (flags: number, hashRpId = rpId) => {
      const buf = Buffer.alloc(37);
      createHash("sha256").update(hashRpId).digest().copy(buf, 0);
      buf[32] = flags;
      return buf;
    };
    const makeAttObj = (ad: Buffer) =>
      bufferToBase64Url(encodeCborMap([[encodeCborText("authData"), encodeCborBytes(ad)]]));
    const makeClientData = (payload: Record<string, unknown>) =>
      bufferToBase64Url(Buffer.from(JSON.stringify(payload)));
    const makeReq = (clientDataJSON: string, attestationObject: string) => ({
      id: "c",
      rawId: "c",
      type: "public-key" as const,
      response: { clientDataJSON, attestationObject },
    });

    // Missing type/challenge -> Invalid clientDataJSON
    expect(() =>
      verifyRegistrationResponse(
        makeReq(makeClientData({ origin }), makeAttObj(minimalAuthData(0x01))),
        challenge,
        rpId,
        origin,
      ),
    ).toThrow("Invalid clientDataJSON");

    // Wrong type -> Invalid registration clientData type
    expect(() =>
      verifyRegistrationResponse(
        makeReq(
          makeClientData({ type: "webauthn.get", challenge, origin }),
          makeAttObj(minimalAuthData(0x01)),
        ),
        challenge,
        rpId,
        origin,
      ),
    ).toThrow("Invalid registration clientData type");

    // Challenge mismatch
    expect(() =>
      verifyRegistrationResponse(
        makeReq(
          makeClientData({ type: "webauthn.create", challenge: "wrong", origin }),
          makeAttObj(minimalAuthData(0x01)),
        ),
        challenge,
        rpId,
        origin,
      ),
    ).toThrow("Registration challenge mismatch");

    // RP ID hash mismatch
    expect(() =>
      verifyRegistrationResponse(
        makeReq(
          makeClientData({ type: "webauthn.create", challenge, origin }),
          makeAttObj(minimalAuthData(0x41, "evil.example")),
        ),
        challenge,
        rpId,
        origin,
      ),
    ).toThrow("Registration RP ID hash mismatch");

    // Missing UP flag (flags = 0x00)
    expect(() =>
      verifyRegistrationResponse(
        makeReq(
          makeClientData({ type: "webauthn.create", challenge, origin }),
          makeAttObj(minimalAuthData(0x00)),
        ),
        challenge,
        rpId,
        origin,
      ),
    ).toThrow("WebAuthn user presence flag missing");

    // Missing UV flag (flags = 0x01: UP present, user not verified) is accepted
    // for ordinary registration (reaches credential-data validation) but rejected
    // when the registration policy requires UV.
    expect(() =>
      verifyRegistrationResponse(
        makeReq(
          makeClientData({ type: "webauthn.create", challenge, origin }),
          makeAttObj(minimalAuthData(0x01)),
        ),
        challenge,
        rpId,
        origin,
      ),
    ).toThrow("Registration missing credential data");
    expect(() =>
      verifyRegistrationResponse(
        makeReq(
          makeClientData({ type: "webauthn.create", challenge, origin }),
          makeAttObj(minimalAuthData(0x01)),
        ),
        challenge,
        rpId,
        origin,
        true,
      ),
    ).toThrow("WebAuthn user verification flag missing");

    // UP + UV set (0x05) but AT flag absent (no credential data)
    expect(() =>
      verifyRegistrationResponse(
        makeReq(
          makeClientData({ type: "webauthn.create", challenge, origin }),
          makeAttObj(minimalAuthData(0x05)),
        ),
        challenge,
        rpId,
        origin,
      ),
    ).toThrow("Registration missing credential data");
  });
});
