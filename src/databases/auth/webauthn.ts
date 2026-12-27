/**
 * @file src/databases/auth/webauthn.ts
 * @description WebAuthn CBOR decoder, attestation/signature verification, and ceremony helpers.
 *
 * Consolidated from `webauthn/{cbor-decoder.ts,attestation.ts,webauthn-service.ts}`.
 *
 * ### Features:
 * - Minimalist recursive-descent CBOR decoder (zero external dependencies)
 * - authData parser & COSE-to-JWK translator
 * - Cryptographic assertion signature verification via native node:crypto (P-256 / RS256)
 * - CSPRNG challenges, RP ID hash validation, registration & authentication verification
 */

import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import type { Authenticator, User } from "@src/databases/auth/types";
import { cacheService } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import { parseJsonArrayField } from "@src/databases/core/relational-utils";
import { nowISODateString } from "@utils/date";

// ---------------------------------------------------------------------------
// CBOR decoder (merged from webauthn/cbor-decoder.ts)
// ---------------------------------------------------------------------------

const UTF8_DECODER = new TextDecoder();

export function decodeCBORPartial(
  buffer: Uint8Array | Buffer,
  startOffset = 0,
): { value: any; bytesRead: number } {
  let offset = startOffset;
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  function readByte(): number {
    if (offset >= data.length) {
      throw new Error("Unexpected end of CBOR data");
    }
    return data[offset++];
  }

  function readBytes(length: number): Uint8Array {
    if (offset + length > data.length) {
      throw new Error("Unexpected end of CBOR data while reading bytes");
    }
    const result = data.subarray(offset, offset + length);
    offset += length;
    return result;
  }

  function parseUint(val: number): number | bigint {
    if (val < 24) {
      return val;
    } else if (val === 24) {
      return readByte();
    } else if (val === 25) {
      const b1 = readByte();
      const b2 = readByte();
      return (b1 << 8) | b2;
    } else if (val === 26) {
      const b1 = readByte();
      const b2 = readByte();
      const b3 = readByte();
      const b4 = readByte();
      return (b1 << 24) | (b2 << 16) | (b3 << 8) | b4;
    } else if (val === 27) {
      const b1 = readByte();
      const b2 = readByte();
      const b3 = readByte();
      const b4 = readByte();
      const b5 = readByte();
      const b6 = readByte();
      const b7 = readByte();
      const b8 = readByte();
      const value =
        (BigInt(b1) << 56n) |
        (BigInt(b2) << 48n) |
        (BigInt(b3) << 40n) |
        (BigInt(b4) << 32n) |
        (BigInt(b5) << 24n) |
        (BigInt(b6) << 16n) |
        (BigInt(b7) << 8n) |
        BigInt(b8);
      if (value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number(value);
      }
      return value;
    } else {
      throw new Error(`Invalid CBOR integer length identifier: ${val}`);
    }
  }

  function parseValue(): any {
    const initialByte = readByte();
    const majorType = initialByte >> 5;
    const additionalInfo = initialByte & 0x1f;

    switch (majorType) {
      case 0:
        return parseUint(additionalInfo);
      case 1: {
        const uint = parseUint(additionalInfo);
        if (typeof uint === "bigint") {
          return -1n - uint;
        }
        return -1 - uint;
      }
      case 2: {
        const length = Number(parseUint(additionalInfo));
        const bytes = readBytes(length);
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }
      case 3: {
        const length = Number(parseUint(additionalInfo));
        const bytes = readBytes(length);
        return UTF8_DECODER.decode(bytes);
      }
      case 4: {
        const length = Number(parseUint(additionalInfo));
        const arr = [];
        for (let i = 0; i < length; i++) {
          arr.push(parseValue());
        }
        return arr;
      }
      case 5: {
        const length = Number(parseUint(additionalInfo));
        const map = new Map<any, any>();
        let allKeysStringOrNumber = true;
        for (let i = 0; i < length; i++) {
          const key = parseValue();
          const val = parseValue();
          map.set(key, val);
          if (typeof key !== "string" && typeof key !== "number") {
            allKeysStringOrNumber = false;
          }
        }
        if (allKeysStringOrNumber) {
          const obj: Record<string | number, any> = {};
          for (const [k, v] of map.entries()) {
            obj[k] = v;
          }
          return obj;
        }
        return map;
      }
      case 6: {
        parseUint(additionalInfo);
        return parseValue();
      }
      case 7: {
        if (additionalInfo < 20) {
          return additionalInfo;
        }
        switch (additionalInfo) {
          case 20:
            return false;
          case 21:
            return true;
          case 22:
            return null;
          case 23:
            return undefined;
          case 26: {
            const bytes = readBytes(4);
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            return view.getFloat32(0, false);
          }
          case 27: {
            const bytes = readBytes(8);
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            return view.getFloat64(0, false);
          }
          default:
            throw new Error(`Unsupported simple/float value: ${additionalInfo}`);
        }
      }
      default:
        throw new Error(`Unsupported CBOR major type: ${majorType}`);
    }
  }

  const value = parseValue();
  return { value, bytesRead: offset - startOffset };
}

export function decodeCBOR(buffer: Uint8Array | Buffer): any {
  return decodeCBORPartial(buffer, 0).value;
}

// ---------------------------------------------------------------------------
// Attestation & signature verification (merged from webauthn/attestation.ts)
// ---------------------------------------------------------------------------

export interface ParsedAuthData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  aaguid?: Buffer;
  credentialID?: Buffer;
  credentialPublicKey?: Buffer;
  credentialPublicKeyJWK?: any;
}

/**
 * Parses the authenticatorData (authData) byte array from a WebAuthn response.
 */
export function parseAuthData(authDataBuffer: Buffer | Uint8Array): ParsedAuthData {
  const buffer = Buffer.from(authDataBuffer);
  if (buffer.length < 37) {
    throw new Error("authData buffer is too short");
  }

  const rpIdHash = buffer.subarray(0, 32);
  const flags = buffer[32];
  const signCount = buffer.readUInt32BE(33);

  const parsed: ParsedAuthData = {
    rpIdHash,
    flags,
    signCount,
  };

  // Flag bit 6: Attested credential data present
  const hasAttestedCredentialData = !!(flags & 0x40);

  if (hasAttestedCredentialData) {
    if (buffer.length < 55) {
      throw new Error("authData with attested credential data is too short");
    }

    const aaguid = buffer.subarray(37, 53);
    const credentialIdLength = buffer.readUInt16BE(53);

    if (buffer.length < 55 + credentialIdLength) {
      throw new Error("authData is too short for the credential ID length specified");
    }

    const credentialID = buffer.subarray(55, 55 + credentialIdLength);
    const cosePublicKeyBuffer = buffer.subarray(55 + credentialIdLength);

    // Decode the COSE public key from the start of the remaining buffer
    const { value: coseKey, bytesRead } = decodeCBORPartial(cosePublicKeyBuffer);

    // Translate COSE public key map to JWK format
    const jwk: any = {};
    const kty = coseKey[1]; // Label 1: Key Type (kty)

    if (kty === 2) {
      // EC2 Key Type
      jwk.kty = "EC";
      if (coseKey[-1] === 1) {
        jwk.crv = "P-256";
      } else {
        throw new Error(`Unsupported EC curve: ${coseKey[-1]}`);
      }
      jwk.x = coseKey[-2].toString("base64url");
      jwk.y = coseKey[-3].toString("base64url");
    } else if (kty === 3) {
      // RSA Key Type
      jwk.kty = "RSA";
      jwk.n = coseKey[-1].toString("base64url");
      jwk.e = coseKey[-2].toString("base64url");
    } else {
      throw new Error(`Unsupported COSE key type: ${kty}`);
    }

    parsed.aaguid = aaguid;
    parsed.credentialID = credentialID;
    parsed.credentialPublicKey = cosePublicKeyBuffer.subarray(0, bytesRead);
    parsed.credentialPublicKeyJWK = jwk;
  }

  return parsed;
}

/**
 * Verifies a WebAuthn assertion (login) signature using a stored JWK.
 */
export function verifyAssertionSignature(options: {
  authenticatorData: Buffer | Uint8Array;
  clientDataJSON: string | Buffer | Uint8Array;
  signature: Buffer | Uint8Array;
  publicKeyJWK: any;
}): boolean {
  // 1. Hash the clientDataJSON
  const clientDataHash = createHash("sha256").update(Buffer.from(options.clientDataJSON)).digest();

  // 2. Concatenate authData and clientDataHash to form verification data
  const verifyData = Buffer.concat([Buffer.from(options.authenticatorData), clientDataHash]);

  // 3. Import public key from JWK format
  const publicKey = createPublicKey({
    key: options.publicKeyJWK,
    format: "jwk",
  });

  // 4. Verify signature with SHA-256
  return verify("sha256", verifyData, publicKey, Buffer.from(options.signature));
}

// ---------------------------------------------------------------------------
// Ceremony helpers (merged from webauthn/webauthn-service.ts)
// ---------------------------------------------------------------------------

export const WEBAUTHN_CHALLENGE_TTL_S = 300;
export const WEBAUTHN_CHALLENGE_PREFIX = "webauthn:challenge:";

export type WebAuthnChallengeType = "registration" | "authentication";

export interface WebAuthnChallengePayload {
  userId: string;
  type: WebAuthnChallengeType;
  /**
   * True when the ceremony must assert the UV flag (MFA-enrolled user or
   * role-mandated MFA). Ordinary passkey logins leave it false/omitted so
   * hardware keys that only prove user presence are not locked out.
   */
  requireUserVerification?: boolean;
}

export async function storeWebAuthnChallenge(
  challenge: string,
  payload: WebAuthnChallengePayload,
): Promise<void> {
  await cacheService.set(
    `${WEBAUTHN_CHALLENGE_PREFIX}${challenge}`,
    payload,
    WEBAUTHN_CHALLENGE_TTL_S,
    null,
    CacheCategory.SESSION,
  );
}

/**
 * Consumes a one-time WebAuthn challenge. The entry is always deleted so a
 * failed ceremony cannot replay it. When `expectedType` is provided, a
 * challenge minted for the other ceremony type is rejected (returns null).
 */
export async function consumeWebAuthnChallenge(
  challenge: string,
  expectedType?: WebAuthnChallengeType,
): Promise<WebAuthnChallengePayload | null> {
  const key = `${WEBAUTHN_CHALLENGE_PREFIX}${challenge}`;
  const stored = await cacheService.get<WebAuthnChallengePayload>(key, null);
  await cacheService.delete(key, null);
  if (!stored) return null;
  if (expectedType && stored.type !== expectedType) return null;
  return stored;
}

export interface PublicKeyCredentialDescriptorJSON {
  id: string;
  type: "public-key";
  transports?: string[];
}

export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    attestationObject: string;
    clientDataJSON: string;
  };
}

export interface AuthenticationResponseJSON {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string;
  };
}

export function generateWebAuthnChallenge(): string {
  return Buffer.from(randomBytes(32)).toString("base64url");
}

export function bufferToBase64Url(buffer: Buffer | Uint8Array): string {
  return Buffer.from(buffer).toString("base64url");
}

export function base64UrlToBuffer(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

export function resolveRpId(hostname: string): string {
  return hostname.split(":")[0].toLowerCase();
}

export function verifyRpIdHash(authData: Buffer, rpId: string): boolean {
  const expected = createHash("sha256").update(rpId).digest();
  return authData.subarray(0, 32).equals(expected);
}

export function buildRegistrationOptions(
  user: User,
  rpId: string,
  challenge: string,
  requireUserVerification = false,
) {
  // `authenticators` is a JSON column: on SQLite/MariaDB the raw fast path can
  // hand back TEXT, and `.map()` on a string throws (passkey enrolment 500).
  const authenticators = parseJsonArrayField<Authenticator>(user.authenticators);
  return {
    challenge: base64UrlToBuffer(challenge),
    rp: { name: "SveltyCMS", id: rpId },
    user: {
      id: Buffer.from(String(user._id)),
      name: user.email,
      displayName: user.username || user.email,
    },
    pubKeyCredParams: [
      { alg: -7, type: "public-key" as const },
      { alg: -257, type: "public-key" as const },
    ],
    timeout: 60_000,
    attestation: "none" as const,
    authenticatorSelection: {
      // Require UV (biometric/PIN) only when the user's login policy mandates
      // MFA or their role mandates MFA registration; ordinary users may enrol a
      // presence-only security key (`preferred`), whose sessions never count
      // as interactive MFA proof.
      userVerification: (requireUserVerification ? "required" : "preferred") as
        | "required"
        | "preferred",
      residentKey: "preferred" as const,
    },
    // Exclude credentials the user already registered, so the same authenticator
    // cannot be enrolled twice (mirrors `allowCredentials` in
    // buildAuthenticationOptions: stored ids are base64url and are converted to
    // buffers here, then re-encoded for transport by the remote function).
    excludeCredentials: authenticators.map((cred) => ({
      type: "public-key" as const,
      id: base64UrlToBuffer(cred.credentialID),
      transports: cred.transports,
    })),
  };
}

export function buildAuthenticationOptions(
  rpId: string,
  challenge: string,
  allowCredentials: PublicKeyCredentialDescriptorJSON[],
  requireUserVerification = false,
) {
  return {
    challenge: base64UrlToBuffer(challenge),
    timeout: 60_000,
    rpId,
    allowCredentials: allowCredentials.map((cred) => ({
      type: "public-key" as const,
      id: base64UrlToBuffer(cred.id),
      transports: cred.transports,
    })),
    userVerification: (requireUserVerification ? "required" : "preferred") as
      | "required"
      | "preferred",
  };
}

function parseClientData(clientDataJSON: string): {
  type: string;
  challenge: string;
  origin: string;
} {
  const parsed = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8"));
  if (!parsed?.type || !parsed?.challenge) {
    throw new Error("Invalid clientDataJSON");
  }
  return parsed;
}

/** Bit 0 of authenticator flags: the user was present for this ceremony. */
const USER_PRESENT_FLAG = 0x01;

/** Bit 2 of authenticator flags: the authenticator verified the user (biometric/PIN). */
const USER_VERIFIED_FLAG = 0x04;

function assertWebAuthnClient(
  clientDataJSON: string,
  expectedType: string,
  expectedChallenge: string,
  expectedOrigin: string,
): void {
  const clientData = parseClientData(clientDataJSON);
  if (clientData.type !== expectedType) {
    throw new Error(
      expectedType === "webauthn.create"
        ? "Invalid registration clientData type"
        : "Invalid authentication clientData type",
    );
  }
  if (clientData.challenge !== expectedChallenge) {
    throw new Error(
      expectedType === "webauthn.create"
        ? "Registration challenge mismatch"
        : "Authentication challenge mismatch",
    );
  }
  if (!expectedOrigin || clientData.origin !== expectedOrigin) {
    throw new Error("WebAuthn origin mismatch");
  }
}

function assertUserPresent(flags: number): void {
  if ((flags & USER_PRESENT_FLAG) === 0) {
    throw new Error("WebAuthn user presence flag missing");
  }
}

function assertUserVerified(flags: number): void {
  if ((flags & USER_VERIFIED_FLAG) === 0) {
    throw new Error("WebAuthn user verification flag missing");
  }
}

/**
 * Parses attestationObject (CBOR) enough to extract authData for registration.
 * Uses a minimal scan: attestationObject is CBOR map; authData is byte string under key -2.
 */
export function extractAuthDataFromAttestation(attestationObjectB64: string): Buffer {
  const attestation = base64UrlToBuffer(attestationObjectB64);
  const decoded = decodeCBOR(attestation) as Record<string | number, unknown>;
  const authData = decoded["authData"] ?? decoded[-2];
  if (!authData || !Buffer.isBuffer(authData)) {
    throw new Error("authData missing from attestationObject");
  }
  return authData;
}

export function verifyRegistrationResponse(
  response: RegistrationResponseJSON,
  expectedChallenge: string,
  rpId: string,
  expectedOrigin: string,
  requireUserVerification = false,
): Authenticator {
  assertWebAuthnClient(
    response.response.clientDataJSON,
    "webauthn.create",
    expectedChallenge,
    expectedOrigin,
  );

  const authDataBuf = extractAuthDataFromAttestation(response.response.attestationObject);
  if (!verifyRpIdHash(authDataBuf, rpId)) {
    throw new Error("Registration RP ID hash mismatch");
  }

  const parsed = parseAuthData(authDataBuf);
  // User presence is mandatory for every WebAuthn ceremony. UV is only
  // mandatory when the challenge demanded it (MFA-grade registration).
  assertUserPresent(parsed.flags);
  if (requireUserVerification) {
    assertUserVerified(parsed.flags);
  }
  if (!parsed.credentialID || !parsed.credentialPublicKeyJWK) {
    throw new Error("Registration missing credential data");
  }

  return {
    credentialID: bufferToBase64Url(parsed.credentialID),
    credentialPublicKey: bufferToBase64Url(
      Buffer.from(JSON.stringify(parsed.credentialPublicKeyJWK), "utf8"),
    ),
    counter: parsed.signCount,
    credentialDeviceType: "multi-device",
    credentialBackedUp: !!(parsed.flags & 0x10),
    transports: ["internal", "hybrid"],
    createdAt: nowISODateString(),
  };
}

export function verifyAuthenticationResponse(
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
  rpId: string,
  stored: Authenticator,
  expectedOrigin: string,
  requireUserVerification = false,
): { verified: boolean; newCounter: number; userVerified: boolean } {
  assertWebAuthnClient(
    response.response.clientDataJSON,
    "webauthn.get",
    expectedChallenge,
    expectedOrigin,
  );

  const authDataBuf = base64UrlToBuffer(response.response.authenticatorData);
  if (!verifyRpIdHash(authDataBuf, rpId)) {
    throw new Error("Authentication RP ID hash mismatch");
  }

  const parsed = parseAuthData(authDataBuf);
  const publicKeyJWK = JSON.parse(
    Buffer.from(stored.credentialPublicKey, "base64url").toString("utf8"),
  );

  // The assertion signs authenticatorData || SHA-256(raw clientData bytes).
  // `clientDataJSON` on the wire is base64url of those bytes.
  const clientDataRaw = base64UrlToBuffer(response.response.clientDataJSON);
  const verified = verifyAssertionSignature({
    authenticatorData: authDataBuf,
    clientDataJSON: clientDataRaw,
    signature: base64UrlToBuffer(response.response.signature),
    publicKeyJWK,
  });

  if (!verified) {
    return { verified: false, newCounter: stored.counter, userVerified: false };
  }

  assertUserPresent(parsed.flags);
  if (requireUserVerification) {
    assertUserVerified(parsed.flags);
  }
  const userVerified = (parsed.flags & USER_VERIFIED_FLAG) !== 0;

  if (parsed.signCount > 0 && parsed.signCount <= stored.counter) {
    throw new Error("Authenticator sign counter did not increase");
  }

  return {
    verified: true,
    newCounter: parsed.signCount || stored.counter + 1,
    userVerified,
  };
}

export function findAuthenticatorByCredentialId(
  authenticators: Authenticator[] | undefined,
  credentialId: string,
): Authenticator | undefined {
  // Tolerates the storage shape (JSON text from the raw fast path) so passkey
  // login degrades to "unknown credential" instead of throwing on a string.
  return parseJsonArrayField<Authenticator>(authenticators).find(
    (a) => a.credentialID === credentialId,
  );
}
