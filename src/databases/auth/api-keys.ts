/**
 * @file src/databases/auth/api-keys.ts
 * @description Headless CMS API Key generation and utilities.
 */

import crypto from "node:crypto";
import { getPrivateSettingSync } from "@src/services/core/settings-service";

/** Memoized derived HMAC secret (JWT_SECRET_KEY is a static infrastructure key). */
let cachedHmacSecret: string | null = null;

/** Derive the HMAC secret from the JWT secret for API key hashing. */
function getHmacSecret(): string {
  if (cachedHmacSecret) return cachedHmacSecret;
  const jwtSecret = getPrivateSettingSync("JWT_SECRET_KEY") as string;
  if (!jwtSecret) throw new Error("HMAC secret unavailable — JWT_SECRET_KEY not configured");
  cachedHmacSecret = `apikey-hmac:${jwtSecret}`;
  return cachedHmacSecret;
}

/**
 * Generates a new cryptographically secure API key.
 *
 * Includes:
 * - full: The raw API key string to present to the user exactly ONCE.
 * - prefix: The first 12 characters (e.g. "sck_a1b2c3d4") safe for UI display.
 * - hash: HMAC-SHA-256 of the full key (stored in the database, v2 format).
 */
export function generateApiKey(): {
  full: string;
  prefix: string;
  hash: string;
} {
  const base64UrlToken = crypto.randomBytes(48).toString("base64url");
  const key = `sck_${base64UrlToken}`;

  return {
    full: key,
    prefix: key.slice(0, 12),
    hash: hashApiKey(key),
  };
}

/**
 * Validates if an API Key format is structurally sound before hashing.
 */
export function isValidApiKeyFormat(key: string): boolean {
  return key.startsWith("sck_") && key.length > 30;
}

/**
 * Hashes an incoming API key from an HTTP request to look it up in the database.
 * HMAC-SHA-256 with a domain-separated server secret (resistant to offline
 * brute-force of a leaked database). The pre-HMAC plain-SHA-256 scheme was
 * removed in 2026-08 — keys from before that migration must be rotated.
 */
export function hashApiKey(key: string): string {
  const secret = getHmacSecret();
  // codeql[js/insufficient-password-hash]: keyed HMAC over a high-entropy
  // CSPRNG API key for lookup, not a password KDF (login uses Argon2id).
  return crypto.createHmac("sha256", secret).update(key).digest("base64url");
}

/**
 * Domain-separated HMAC-SHA-256 for media share tokens (`sharing.ts`).
 * Lives alongside `hashApiKey` so `JWT_SECRET_KEY` is never read outside
 * `.server.ts` / `databases/auth/`.
 */
export function hashShareTokenHmac(raw: string): string {
  const jwtSecret = getPrivateSettingSync("JWT_SECRET_KEY") as string | undefined;
  if (!jwtSecret) {
    throw new Error("Share-token HMAC secret unavailable: JWT_SECRET_KEY not configured");
  }
  return crypto.createHmac("sha256", `share-token-hmac:${jwtSecret}`).update(raw).digest("hex");
}
