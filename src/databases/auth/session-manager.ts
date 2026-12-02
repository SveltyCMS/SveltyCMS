/**
 * @file src/databases/auth/session-manager.ts
 * @description Session persistence management
 *
 * This module provides a unified session management system that works with both Redis and in-memory storage.
 *
 * Multi-Tenancy Note:
 * This session store is a generic key-value store where the key is a globally unique session ID.
 * It is inherently multi-tenant safe because the data it stores (the User object) contains the
 * tenantId. The responsibility for checking the tenantId of the retrieved user lies with the
 * calling code (e.g., the server hooks).
 *
 * Key features:
 * - Automatic fallback from Redis to in-memory storage
 * - Simple interface for session management
 * - Compatible with the new simplified auth system
 * - Cross-node revocation: every read also honours the distributed tenant/global
 *   markers (`revocation-publish.server.ts`), so a revoke on another worker is
 *   visible without a DB round-trip
 */

// Auth
import type { ISODateString, User, DatabaseId } from "@databases/db-interface";
import { isoDateStringToDate, nowISODateString, dateToISODateString } from "@utils/date";
// System Logger
import { logger } from "@utils/logger";
import type { SessionStore, SessionMetadata, SessionData } from "./types";
import { toSafeSessionUser } from "./session-user";
import { isSessionRevoked } from "./revocation-epoch";
import { getDistributedRevocationEpoch } from "./revocation-publish.server";

// Redis client interface to avoid direct dependency on a specific Redis library
interface RedisLike {
  del(...keys: string[]): Promise<number>;
  get(key: string): Promise<string | null>;
  keys(pattern: string): Promise<string[]>;
  quit?(): Promise<void>;
  setex(key: string, seconds: number, value: string): Promise<void>;
}

/**
 * Cross-node revocation: the in-process epoch only knows about revokes THIS
 * process observed. A tenant lockout or a logout-everywhere published by another
 * worker lives in the shared cache (`auth:revoke:tenant:<id>` /
 * `auth:revoke:global`) and must be compared against the session's issued-at time
 * before the session is handed back.
 *
 * Cost: one memoized cache read per scope per 5s window (`getDistributedRevocationEpoch`),
 * and no round-trip at all for the tenant scope when the session carries no
 * tenant id. A cache failure is fail-open (the read resolves to 0) — callers run
 * the in-process check first, which stays authoritative for local revokes.
 */
async function isRevokedDistributed(
  issuedAtMs: number,
  tenantId?: string | null,
): Promise<boolean> {
  const [tenantEpoch, globalEpoch] = await Promise.all([
    tenantId ? getDistributedRevocationEpoch("tenant", tenantId) : Promise.resolve(0),
    getDistributedRevocationEpoch("global"),
  ]);
  return (
    (tenantEpoch > 0 && issuedAtMs < tenantEpoch) || (globalEpoch > 0 && issuedAtMs < globalEpoch)
  );
}

// In-memory session storage as fallback
class InMemorySessionManager implements SessionStore {
  private readonly sessions: Map<
    string,
    {
      user: User;
      expiresAtMs: number;
      amr?: string[];
      mfaVerifiedAt?: ISODateString;
      permMask?: bigint;
      permRev?: number;
      issuedAtMs: number;
    }
  > = new Map();
  private static readonly MAX_SESSIONS = 10000;

  async get(sessionId: string): Promise<User | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    if (Date.now() > session.expiresAtMs) {
      this.sessions.delete(sessionId);
      return null;
    }

    const tenantId = session.user.tenantId ?? null;
    if (
      isSessionRevoked(session.issuedAtMs, session.user._id, tenantId) ||
      (await isRevokedDistributed(session.issuedAtMs, tenantId))
    ) {
      this.sessions.delete(sessionId);
      return null;
    }

    return session.user;
  }

  async getSessionData(sessionId: string): Promise<SessionData | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    if (Date.now() > session.expiresAtMs) {
      this.sessions.delete(sessionId);
      return null;
    }

    const tenantId = session.user.tenantId ?? null;
    if (
      isSessionRevoked(session.issuedAtMs, session.user._id, tenantId) ||
      (await isRevokedDistributed(session.issuedAtMs, tenantId))
    ) {
      this.sessions.delete(sessionId);
      return null;
    }

    return {
      user: session.user,
      amr: session.amr,
      mfaVerifiedAt: session.mfaVerifiedAt,
      permMask: session.permMask,
      permRev: session.permRev,
      issuedAtMs: session.issuedAtMs,
    };
  }

  async set(
    sessionId: string,
    user: User,
    expiration: ISODateString,
    metadata?: SessionMetadata,
  ): Promise<void> {
    const expiresAtMs = isoDateStringToDate(expiration).getTime();
    // Bounded capacity protection: prune expired or oldest if exceeding MAX_SESSIONS
    if (this.sessions.size >= InMemorySessionManager.MAX_SESSIONS) {
      this.cleanup();
      if (this.sessions.size >= InMemorySessionManager.MAX_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey) this.sessions.delete(oldestKey);
      }
    }
    // Defense-in-depth: never retain credential material (password hash, TOTP
    // secret, backup codes, reset/refresh tokens) in the session store.
    const amr = metadata?.amr ?? (user.is2FAEnabled ? ["pwd", "mfa"] : ["pwd"]);
    const permMask =
      metadata?.permMask !== undefined
        ? typeof metadata.permMask === "bigint"
          ? metadata.permMask
          : BigInt(metadata.permMask)
        : undefined;
    const issuedAtMs = metadata?.issuedAtMs ?? Date.now();

    this.sessions.set(sessionId, {
      user: toSafeSessionUser(user),
      expiresAtMs,
      amr,
      mfaVerifiedAt: metadata?.mfaVerifiedAt,
      permMask,
      permRev: metadata?.permRev,
      issuedAtMs,
    });
  }

  async refreshSessionIssuedAt(
    sessionId: string,
    newIssuedAtMs: number = Date.now(),
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.issuedAtMs = newIssuedAtMs;
    }
  }

  async updateSessionAmr(
    sessionId: string,
    amr: string[],
    mfaVerifiedAt?: ISODateString,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.amr = amr;
      if (mfaVerifiedAt !== undefined) {
        session.mfaVerifiedAt = mfaVerifiedAt;
      } else if (amr.includes("mfa") && !session.mfaVerifiedAt) {
        session.mfaVerifiedAt = nowISODateString() as ISODateString;
      }
    }
  }

  async updateSessionPermissions(
    sessionId: string,
    permMask: bigint | undefined,
    permRev: number,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.permMask = permMask;
    session.permRev = permRev;
  }

  async delete(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  async deletePattern(pattern: string): Promise<number> {
    let deletedCount = 0;
    const regex = new RegExp(pattern.replace(/\*/g, ".*"));

    for (const [sessionId] of this.sessions) {
      if (regex.test(sessionId)) {
        this.sessions.delete(sessionId);
        deletedCount++;
      }
    }

    return deletedCount;
  }

  async validateWithDB(
    sessionId: DatabaseId,
    dbValidationFn: (sessionId: DatabaseId) => Promise<User | null>,
  ): Promise<User | null> {
    // For in-memory store, check memory first, then validate with DB if not found
    const memoryUser = await this.get(sessionId);
    if (memoryUser) {
      return memoryUser;
    }

    // If not in memory, try DB validation
    const dbUser = await dbValidationFn(sessionId);
    if (dbUser) {
      // Cache the user in memory for future access (assuming 1 hour expiration)
      const expiration = dateToISODateString(
        new Date(Date.now() + 60 * 60 * 1000),
      ) as ISODateString;
      await this.set(sessionId, dbUser, expiration);
    }
    return dbUser;
  }

  async close(): Promise<void> {
    this.sessions.clear();
  } // Cleanup expired sessions

  cleanup(): void {
    const nowMs = Date.now();
    for (const [sessionId, session] of this.sessions) {
      if (nowMs > session.expiresAtMs) {
        this.sessions.delete(sessionId);
      }
    }
  }
}

// Redis session manager (optional)
class RedisSessionManager implements SessionStore {
  private readonly redisClient: RedisLike | null;
  private readonly fallbackManager: InMemorySessionManager;

  constructor(redisClient?: RedisLike) {
    this.redisClient = redisClient || null;
    this.fallbackManager = new InMemorySessionManager();
  }

  async get(sessionId: string): Promise<User | null> {
    try {
      if (this.redisClient) {
        const sessionData = await this.redisClient.get(sessionId);
        if (sessionData) {
          const parsed = JSON.parse(sessionData); // Check expiration
          const expiresAtMs =
            typeof parsed.expiresAt === "number"
              ? parsed.expiresAt
              : new Date(parsed.expiresAt).getTime();
          if (Date.now() > expiresAtMs) {
            await this.redisClient.del(sessionId);
            return null;
          }
          const issuedAtMs =
            typeof parsed.issuedAtMs === "number"
              ? parsed.issuedAtMs
              : typeof parsed.expiresAt === "number"
                ? parsed.expiresAt - 30 * 24 * 60 * 60 * 1000
                : Date.now();
          const tenantId = parsed.user?.tenantId ?? null;
          if (
            isSessionRevoked(issuedAtMs, parsed.user?._id, tenantId) ||
            (await isRevokedDistributed(issuedAtMs, tenantId))
          ) {
            await this.redisClient.del(sessionId);
            return null;
          }
          return parsed.user;
        }
      }
    } catch (err: any) {
      logger.warn(`Redis session get failed, falling back to memory: ${err.message}`);
    } // Fallback to in-memory manager

    return await this.fallbackManager.get(sessionId);
  }

  async getSessionData(sessionId: string): Promise<SessionData | null> {
    try {
      if (this.redisClient) {
        const sessionData = await this.redisClient.get(sessionId);
        if (sessionData) {
          const parsed = JSON.parse(sessionData);
          const expiresAtMs =
            typeof parsed.expiresAt === "number"
              ? parsed.expiresAt
              : new Date(parsed.expiresAt).getTime();
          if (Date.now() > expiresAtMs) {
            await this.redisClient.del(sessionId);
            return null;
          }
          const issuedAtMs =
            typeof parsed.issuedAtMs === "number"
              ? parsed.issuedAtMs
              : typeof parsed.expiresAt === "number"
                ? parsed.expiresAt - 30 * 24 * 60 * 60 * 1000
                : Date.now();
          const tenantId = parsed.user?.tenantId ?? null;
          if (
            isSessionRevoked(issuedAtMs, parsed.user?._id, tenantId) ||
            (await isRevokedDistributed(issuedAtMs, tenantId))
          ) {
            await this.redisClient.del(sessionId);
            return null;
          }
          return {
            user: parsed.user,
            amr: parsed.amr,
            mfaVerifiedAt: parsed.mfaVerifiedAt,
            permMask: parsed.permMask ? BigInt(parsed.permMask) : undefined,
            permRev: parsed.permRev,
            issuedAtMs,
          };
        }
      }
    } catch (err: any) {
      logger.warn(`Redis session getSessionData failed, falling back to memory: ${err.message}`);
    }

    return await this.fallbackManager.getSessionData(sessionId);
  }

  async set(
    sessionId: string,
    user: User,
    expiration: ISODateString,
    metadata?: SessionMetadata,
  ): Promise<void> {
    const expirationDate = isoDateStringToDate(expiration);
    const amr = metadata?.amr ?? (user.is2FAEnabled ? ["pwd", "mfa"] : ["pwd"]);
    const permMaskStr =
      metadata?.permMask !== undefined
        ? typeof metadata.permMask === "bigint"
          ? "0x" + metadata.permMask.toString(16)
          : String(metadata.permMask)
        : undefined;
    const issuedAtMs = metadata?.issuedAtMs ?? Date.now();

    // Defense-in-depth: never retain credential material in Redis either.
    const sessionData = {
      user: toSafeSessionUser(user),
      expiresAt: expirationDate,
      amr,
      mfaVerifiedAt: metadata?.mfaVerifiedAt,
      permMask: permMaskStr,
      permRev: metadata?.permRev,
      issuedAtMs,
    };

    try {
      if (this.redisClient) {
        const ttlSeconds = Math.floor((expirationDate.getTime() - Date.now()) / 1000);
        if (ttlSeconds > 0) {
          await this.redisClient.setex(sessionId, ttlSeconds, JSON.stringify(sessionData));
          return;
        }
      }
    } catch (err: any) {
      logger.warn(`Redis session set failed, falling back to memory: ${err.message}`);
    } // Fallback to in-memory manager

    await this.fallbackManager.set(sessionId, user, expiration, metadata);
  }

  async updateSessionAmr(
    sessionId: string,
    amr: string[],
    mfaVerifiedAt?: ISODateString,
  ): Promise<void> {
    try {
      if (this.redisClient) {
        const raw = await this.redisClient.get(sessionId);
        if (raw) {
          const parsed = JSON.parse(raw);
          parsed.amr = amr;
          if (mfaVerifiedAt !== undefined) {
            parsed.mfaVerifiedAt = mfaVerifiedAt;
          } else if (amr.includes("mfa") && !parsed.mfaVerifiedAt) {
            parsed.mfaVerifiedAt = nowISODateString() as ISODateString;
          }
          const ttlSeconds = Math.floor((new Date(parsed.expiresAt).getTime() - Date.now()) / 1000);
          if (ttlSeconds > 0) {
            await this.redisClient.setex(sessionId, ttlSeconds, JSON.stringify(parsed));
          }
        }
      }
    } catch (err: any) {
      logger.warn(`Redis updateSessionAmr failed: ${err.message}`);
    }

    await this.fallbackManager.updateSessionAmr(sessionId, amr, mfaVerifiedAt);
  }

  async refreshSessionIssuedAt(
    sessionId: string,
    newIssuedAtMs: number = Date.now(),
  ): Promise<void> {
    try {
      if (this.redisClient) {
        const raw = await this.redisClient.get(sessionId);
        if (raw) {
          const parsed = JSON.parse(raw);
          parsed.issuedAtMs = newIssuedAtMs;
          const ttlSeconds = Math.floor((new Date(parsed.expiresAt).getTime() - Date.now()) / 1000);
          if (ttlSeconds > 0) {
            await this.redisClient.setex(sessionId, ttlSeconds, JSON.stringify(parsed));
          }
        }
      }
    } catch (err: any) {
      logger.warn(`Redis refreshSessionIssuedAt failed: ${err.message}`);
    }

    await this.fallbackManager.refreshSessionIssuedAt(sessionId, newIssuedAtMs);
  }

  async updateSessionPermissions(
    sessionId: string,
    permMask: bigint | undefined,
    permRev: number,
  ): Promise<void> {
    try {
      if (this.redisClient) {
        const raw = await this.redisClient.get(sessionId);
        if (raw) {
          const parsed = JSON.parse(raw);
          // Same wire format the in-memory and read paths use: hex string for the
          // 64-bit mask (JSON has no bigint), plain number for the epoch.
          parsed.permMask = permMask === undefined ? undefined : `0x${permMask.toString(16)}`;
          parsed.permRev = permRev;
          const ttlSeconds = Math.floor((new Date(parsed.expiresAt).getTime() - Date.now()) / 1000);
          if (ttlSeconds > 0) {
            await this.redisClient.setex(sessionId, ttlSeconds, JSON.stringify(parsed));
          }
        }
      }
    } catch (err: unknown) {
      logger.warn(
        `Redis updateSessionPermissions failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await this.fallbackManager.updateSessionPermissions(sessionId, permMask, permRev);
  }

  async delete(sessionId: string): Promise<void> {
    try {
      if (this.redisClient) {
        await this.redisClient.del(sessionId);
      }
    } catch (err: any) {
      logger.warn(`Redis session delete failed: ${err.message}`);
    } // Also delete from fallback manager

    await this.fallbackManager.delete(sessionId);
  }

  async deletePattern(pattern: string): Promise<number> {
    let deletedCount = 0;

    try {
      if (this.redisClient) {
        const keys = await this.redisClient.keys(pattern);
        if (keys.length > 0) {
          deletedCount = await this.redisClient.del(...keys);
        }
      }
    } catch (err: any) {
      logger.warn(`Redis pattern delete failed: ${err.message}`);
    } // Also delete from fallback manager

    const fallbackDeleted = await this.fallbackManager.deletePattern(pattern);
    return deletedCount + fallbackDeleted;
  }

  async close(): Promise<void> {
    try {
      if (this.redisClient && typeof this.redisClient.quit === "function") {
        await this.redisClient.quit();
      }
    } catch (err: any) {
      logger.warn(`Redis close failed: ${err.message}`);
    }

    await this.fallbackManager.close();
  }

  async validateWithDB(
    sessionId: DatabaseId,
    dbValidationFn: (sessionId: DatabaseId) => Promise<User | null>,
  ): Promise<User | null> {
    // Try to get from Redis/memory first
    const cachedUser = await this.get(sessionId);
    if (cachedUser) {
      return cachedUser;
    }

    // If not cached, validate with database
    const dbUser = await dbValidationFn(sessionId);
    if (dbUser) {
      // Cache the validated user (assuming 1 hour expiration)
      const expiration = dateToISODateString(
        new Date(Date.now() + 60 * 60 * 1000),
      ) as ISODateString;
      await this.set(sessionId, dbUser, expiration);
    }
    return dbUser;
  }
}

// Factory function to create the appropriate session manager
export function createSessionManager(redisClient?: RedisLike): SessionStore {
  if (redisClient) {
    logger.info("Creating Redis session manager with in-memory fallback");
    return new RedisSessionManager(redisClient);
  }
  logger.info("Creating in-memory session manager");
  return new InMemorySessionManager();
}

// Export the manager classes for direct use if needed
export { InMemorySessionManager, RedisSessionManager };

// Default session manager instance
const SESSION_STORE_GLOBAL_KEY = "__SVELTY_SESSION_STORE__";

export function getDefaultSessionManager(): SessionStore {
  let manager = (globalThis as any)[SESSION_STORE_GLOBAL_KEY];
  if (!manager) {
    manager = createSessionManager();
    (globalThis as any)[SESSION_STORE_GLOBAL_KEY] = manager;
  }
  return manager;
}

// Legacy alias for backward compatibility
export const getDefaultSessionStore = getDefaultSessionManager;
