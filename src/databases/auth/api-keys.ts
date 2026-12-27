/**
 * @file src/databases/auth/api-keys.ts
 * @description Headless CMS API Key generation and utilities.
 */

import crypto from "node:crypto";
import { dbAdapter } from "@src/databases/db";
import type { DatabaseId } from "@src/databases/db-interface";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { logger } from "@src/utils/logger";

/** UTF-8 bytes for MAC input (identical to Node's default string encoding). */
const UTF8_ENCODER = new TextEncoder();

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
  return crypto.createHmac("sha256", secret).update(UTF8_ENCODER.encode(key)).digest("base64url");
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

// ---------------------------------------------------------------------------
// Batched API-key usage statistics accumulator (merged from api-key-usage-accumulator.ts)
// ---------------------------------------------------------------------------

/** How often accumulated usage records are flushed to the database. */
const API_KEY_USAGE_FLUSH_INTERVAL_MS = 10_000;

interface ApiKeyUsageEntry {
  /** The raw API key ID */
  keyId: string;
  /** Number of authenticated requests aggregated for this key. */
  count: number;
  /** Most recent client IP (platform address only — never raw X-Forwarded-For). */
  ip: string;
  /** Timestamp (ms) of the most recent request. */
  ts: number;
  /** Undefined and null are distinct: adapters filter differently (no filter vs isNull). */
  tenantId: string | null | undefined;
}

/**
 * Composite key so the same key id in different tenants never collides
 * (relational adapters can reuse ids across tenants).
 */
function usageKey(keyId: string, tenantId: string | null | undefined): string {
  return `${tenantId === undefined ? "?" : tenantId === null ? "null" : tenantId}|${keyId}`;
}

interface ApiKeyUsageState {
  pending: Map<string, ApiKeyUsageEntry>;
  flushInFlight: Promise<void> | null;
  timer: ReturnType<typeof setInterval> | null;
}

/**
 * Process-wide state: HMR re-evaluates this module, and a fresh map + timer per
 * reload would strand the previous batch behind an unreferenced interval.
 */
const STATE_KEY = "__sveltycmsApiKeyUsageState";
const globalScope = globalThis as typeof globalThis & {
  [STATE_KEY]?: ApiKeyUsageState;
};
const state = (globalScope[STATE_KEY] ??= {
  pending: new Map<string, ApiKeyUsageEntry>(),
  flushInFlight: null,
  timer: null,
});

/**
 * Records a single authenticated API-key request in memory (O(1), no I/O).
 * Never throws — the database write happens asynchronously on flush.
 */
export function recordApiKeyUsage(
  keyId: string,
  ip: string,
  tenantId: string | null | undefined,
): void {
  const compositeKey = usageKey(keyId, tenantId);
  const existing = state.pending.get(compositeKey);
  if (existing) {
    existing.count += 1;
    existing.ip = ip; // latest wins
    existing.ts = Date.now();
  } else {
    state.pending.set(compositeKey, { keyId, count: 1, ip, ts: Date.now(), tenantId });
  }
}

/**
 * Flushes all pending usage records with a single aggregated write per key.
 * Concurrent calls share the same in-flight flush. Failures are logged and the
 * affected records are dropped — usage statistics are best-effort by design and
 * a failure must never fail or slow down a request.
 */
export function flushNow(): Promise<void> {
  if (!state.flushInFlight) {
    state.flushInFlight = drainPendingUsage().finally(() => {
      state.flushInFlight = null;
    });
  }
  return state.flushInFlight;
}

async function drainPendingUsage(): Promise<void> {
  if (state.pending.size === 0) return;
  // Swap first: usage recorded while the flush runs lands in the next batch.
  const batch = state.pending;
  state.pending = new Map<string, ApiKeyUsageEntry>();

  const flushes: Promise<void>[] = [];
  for (const entry of batch.values()) {
    flushes.push(flushSingleEntry(entry));
  }
  await Promise.all(flushes);
}

async function flushSingleEntry(entry: ApiKeyUsageEntry): Promise<void> {
  const { keyId } = entry;
  try {
    const result = await dbAdapter.auth.updateApiKeyUsage(
      keyId as DatabaseId,
      entry.ip,
      {
        tenantId: entry.tenantId as DatabaseId | null | undefined,
      },
      {
        usageCount: entry.count,
        lastUsedAt: new Date(entry.ts),
      },
    );
    if (!result.success) {
      logger.debug(`[ApiKeyUsage] Flush failed for key ${keyId}: ${result.message ?? "unknown"}`);
    }
  } catch (err) {
    // Adapter failures (DB blip, connection loss) must never surface to requests.
    logger.debug(
      `[ApiKeyUsage] Flush error for key ${keyId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Clears pending usage records without flushing (tests). */
export function resetApiKeyUsageAccumulator(): void {
  state.pending.clear();
}

if (!state.timer) {
  state.timer = setInterval(() => {
    void flushNow();
  }, API_KEY_USAGE_FLUSH_INTERVAL_MS);
  // Do not keep the process alive purely for usage flushing (Node/worker runtimes).
  (state.timer as { unref?: () => void }).unref?.();
}
