/**
 * @file tests/unit/auth/session-manager-deep.test.ts
 * @description Deep behavioral unit tests for InMemorySessionManager, RedisSessionManager,
 * session lifecycle, TTL expiry, capacity eviction, AMR & issuedAt mutation, distributed
 * and in-process revocation enforcement, and Redis-to-memory fallback resilience.
 *
 * Features:
 * - InMemorySessionManager: get/getSessionData/set/cleanup/close/refreshSessionIssuedAt/updateSessionAmr/validateWithDB
 * - MAX_SESSIONS (10,000) capacity guard: expired pruning vs oldest-entry LRU eviction
 * - RedisSessionManager: Redis primary path, TTL<=0 fallback, Redis error fallback, malformed JSON resilience
 * - Credential stripping (toSafeSessionUser) in both memory and Redis payloads
 * - Revocation enforcement (in-process user/tenant/global + distributed tenant/global)
 * - Factory (`createSessionManager`) and singleton (`getDefaultSessionManager` / `getDefaultSessionStore`)
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { DatabaseId, ISODateString, User } from "@databases/db-interface";
import { dateToISODateString, nowISODateString } from "@utils/date";
import {
  resetRevocationEpochs,
  revokeAllSessions,
  revokeTenantSessions,
  revokeUserSessions,
} from "@src/databases/auth/revocation-epoch";

const sharedCache = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (key: string, tenantId?: string | null) => {
      return store.get(`${tenantId ?? "default"}:${key}`) ?? null;
    }),
    set: vi.fn(async (key: string, value: unknown, _ttl?: number, tenantId?: string | null) => {
      store.set(`${tenantId ?? "default"}:${key}`, value);
    }),
  };
});

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: sharedCache.get,
    set: sharedCache.set,
    delete: vi.fn(async () => {}),
  },
}));

import {
  createSessionManager,
  getDefaultSessionManager,
  getDefaultSessionStore,
  InMemorySessionManager,
  RedisSessionManager,
} from "@src/databases/auth/session-manager";

interface MockRedisClient {
  store: Map<string, { value: string; ttl: number }>;
  del: Mock<(...keys: string[]) => Promise<number>>;
  get: Mock<(key: string) => Promise<string | null>>;
  keys: Mock<(pattern: string) => Promise<string[]>>;
  setex: Mock<(key: string, seconds: number, value: string) => Promise<void>>;
  quit?: Mock<() => Promise<void>>;
}

function createMockRedis(includeQuit = true): MockRedisClient {
  const store = new Map<string, { value: string; ttl: number }>();
  const client: MockRedisClient = {
    store,
    get: vi.fn(async (key: string) => store.get(key)?.value ?? null),
    setex: vi.fn(async (key: string, seconds: number, value: string) => {
      store.set(key, { value, ttl: seconds });
    }),
    del: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k)) deleted++;
      }
      return deleted;
    }),
    keys: vi.fn(async (pattern: string) => {
      const regex = new RegExp(`^${pattern.replace(/\*/g, ".*")}$`);
      return Array.from(store.keys()).filter((k) => regex.test(k));
    }),
  };
  if (includeQuit) {
    client.quit = vi.fn(async () => {});
  }
  return client;
}

function makeUser(overrides: Partial<User> = {}): User {
  const now = nowISODateString();
  return {
    _id: "u-1" as DatabaseId,
    email: "alice@example.com",
    role: "editor",
    permissions: [],
    tenantId: "tenant-1" as DatabaseId,
    is2FAEnabled: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function futureIso(offsetMs = 3_600_000): ISODateString {
  return dateToISODateString(new Date(Date.now() + offsetMs));
}

function pastIso(offsetMs = 10_000): ISODateString {
  return dateToISODateString(new Date(Date.now() - offsetMs));
}

describe("InMemorySessionManager deep lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sharedCache.store.clear();
    resetRevocationEpochs();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetRevocationEpochs();
  });

  it("strips credential material on set and returns full SessionData including BigInt permMask and AMR defaults", async () => {
    const manager = new InMemorySessionManager();
    const sensitiveUser = makeUser({
      is2FAEnabled: true,
      password: "$argon2id$secret-hash",
      totpSecret: "JBSWY3DPEHPK3PXP",
      backupCodes: ["code-1"],
      resetToken: "reset-secret",
    });

    const mfaTime = nowISODateString();
    await manager.set("s-mfa", sensitiveUser, futureIso(), {
      amr: ["pwd", "mfa"],
      permMask: "0x1f",
      permRev: 4,
      mfaVerifiedAt: mfaTime,
      issuedAtMs: 1_700_000_000_000,
    });

    const data = await manager.getSessionData("s-mfa");
    expect(data).not.toBeNull();
    expect(data?.amr).toEqual(["pwd", "mfa"]);
    expect(data?.permMask).toBe(0x1fn);
    expect(data?.permRev).toBe(4);
    expect(data?.mfaVerifiedAt).toBe(mfaTime);
    expect(data?.issuedAtMs).toBe(1_700_000_000_000);
    // Sensitive fields must never survive in session store
    expect(data?.user.password).toBeUndefined();
    expect(data?.user.totpSecret).toBeUndefined();
    expect(data?.user.backupCodes).toBeUndefined();
    expect(data?.user.resetToken).toBeUndefined();

    // BigInt permMask & non-2FA default AMR
    await manager.set("s-bigint", makeUser({ is2FAEnabled: false }), futureIso(), {
      permMask: 0x07n,
    });
    const bigintData = await manager.getSessionData("s-bigint");
    expect(bigintData?.amr).toEqual(["pwd"]);
    expect(bigintData?.permMask).toBe(0x07n);

    // Enrollment alone must not stamp MFA into session metadata.
    await manager.set("s-enrolled-no-proof", makeUser({ is2FAEnabled: true }), futureIso());
    expect((await manager.getSessionData("s-enrolled-no-proof"))?.amr).toEqual(["pwd"]);
  });

  it("returns null for missing or expired sessions in both get and getSessionData and purges via cleanup & close", async () => {
    const manager = new InMemorySessionManager();

    expect(await manager.get("missing")).toBeNull();
    expect(await manager.getSessionData("missing")).toBeNull();

    await manager.set("s-expired-data", makeUser(), pastIso());
    expect(await manager.getSessionData("s-expired-data")).toBeNull();

    await manager.set("s-exp-1", makeUser(), pastIso());
    await manager.set("s-active-1", makeUser(), futureIso());
    manager.cleanup();
    expect(await manager.get("s-exp-1")).toBeNull();
    expect((await manager.get("s-active-1"))?._id).toBe("u-1");

    await manager.close();
    expect(await manager.get("s-active-1")).toBeNull();
  });

  it("enforces in-process revocations and allows preserved sessions to survive via refreshSessionIssuedAt", async () => {
    const manager = new InMemorySessionManager();
    const baseTime = Date.now() - 10_000;

    await manager.set("s-user-rev", makeUser({ _id: "u-rev" as DatabaseId }), futureIso(), {
      issuedAtMs: baseTime,
    });
    await manager.set("s-user-keep", makeUser({ _id: "u-rev" as DatabaseId }), futureIso(), {
      issuedAtMs: baseTime,
    });

    const epoch = revokeUserSessions("u-rev");
    await manager.refreshSessionIssuedAt("s-user-keep", epoch + 500);
    // No-op for missing session
    await manager.refreshSessionIssuedAt("s-nonexistent");

    expect(await manager.get("s-user-rev")).toBeNull();
    expect((await manager.get("s-user-keep"))?._id).toBe("u-rev");

    // Default timestamp argument on refreshSessionIssuedAt
    vi.useFakeTimers();
    const fixedNow = epoch + 5_000;
    vi.setSystemTime(fixedNow);
    await manager.refreshSessionIssuedAt("s-user-keep");
    const refreshedData = await manager.getSessionData("s-user-keep");
    expect(refreshedData?.issuedAtMs).toBe(fixedNow);
    vi.useRealTimers();

    // Tenant revocation evicts in getSessionData too
    await manager.set(
      "s-tenant-rev",
      makeUser({ _id: "u-t" as DatabaseId, tenantId: "t-lock" as DatabaseId }),
      futureIso(),
      { issuedAtMs: Date.now() - 5_000 },
    );
    revokeTenantSessions("t-lock");
    expect(await manager.getSessionData("s-tenant-rev")).toBeNull();

    // Global revocation evicts all
    await manager.set("s-global-rev", makeUser({ tenantId: null }), futureIso(), {
      issuedAtMs: Date.now() - 5_000,
    });
    revokeAllSessions();
    expect(await manager.get("s-global-rev")).toBeNull();
  });

  it("updates AMR with explicit, auto-generated, preserved, and non-MFA mfaVerifiedAt semantics", async () => {
    const manager = new InMemorySessionManager();
    await manager.set("s-amr", makeUser(), futureIso(), { amr: ["pwd"] });

    // 1. Non-MFA update leaves mfaVerifiedAt undefined
    await manager.updateSessionAmr("s-amr", ["pwd", "trusted_device"]);
    expect((await manager.getSessionData("s-amr"))?.amr).toEqual(["pwd", "trusted_device"]);
    expect((await manager.getSessionData("s-amr"))?.mfaVerifiedAt).toBeUndefined();

    // 2. Adding "mfa" without explicit mfaVerifiedAt auto-populates timestamp
    await manager.updateSessionAmr("s-amr", ["pwd", "mfa"]);
    const autoTimestamp = (await manager.getSessionData("s-amr"))?.mfaVerifiedAt;
    expect(autoTimestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // 3. Re-updating with "mfa" and no explicit mfaVerifiedAt preserves existing timestamp
    await manager.updateSessionAmr("s-amr", ["pwd", "mfa", "webauthn"]);
    expect((await manager.getSessionData("s-amr"))?.mfaVerifiedAt).toBe(autoTimestamp);

    // 4. Explicit mfaVerifiedAt overwrites
    const explicitTs = "2026-11-28T12:00:00.000Z" as ISODateString;
    await manager.updateSessionAmr("s-amr", ["pwd", "mfa"], explicitTs);
    expect((await manager.getSessionData("s-amr"))?.mfaVerifiedAt).toBe(explicitTs);

    // 5. Missing session is a safe no-op
    await expect(manager.updateSessionAmr("missing", ["pwd", "mfa"])).resolves.toBeUndefined();
  });

  it("returns null from validateWithDB without caching when DB validation returns null", async () => {
    const manager = new InMemorySessionManager();
    const dbValidate = vi.fn(async () => null);
    expect(await manager.validateWithDB("s-none" as DatabaseId, dbValidate)).toBeNull();
    expect(dbValidate).toHaveBeenCalledTimes(1);
    expect(await manager.get("s-none")).toBeNull();
  });

  it("caches the DB-validated user in memory so a second validateWithDB call skips the DB", async () => {
    const manager = new InMemorySessionManager();
    const dbUser = makeUser({ _id: "db-user" as DatabaseId });
    const dbValidate = vi.fn(async () => dbUser);

    const validated = await manager.validateWithDB("sess-db" as DatabaseId, dbValidate);
    expect(validated?._id).toBe("db-user");
    expect(dbValidate).toHaveBeenCalledTimes(1);

    const cached = await manager.validateWithDB("sess-db" as DatabaseId, dbValidate);
    expect(cached?._id).toBe("db-user");
    expect(dbValidate).toHaveBeenCalledTimes(1);
  });

  it("evicts expired entries first and oldest entry when reaching MAX_SESSIONS (10,000)", async () => {
    const manager = new InMemorySessionManager();
    const user = makeUser({ tenantId: null });
    const future = futureIso();
    const past = pastIso();

    // Seed 1 expired + 9,999 active sessions -> adding 10,001st runs cleanup() and reclaims the expired slot
    await manager.set("expired-slot", user, past);
    for (let i = 0; i < 9_999; i++) {
      await manager.set(`active-${i}`, user, future);
    }
    await manager.set("after-cleanup", user, future);
    expect(await manager.get("expired-slot")).toBeNull();
    expect((await manager.get("active-0"))?._id).toBe("u-1");
    expect((await manager.get("after-cleanup"))?._id).toBe("u-1");

    // Now all 10,000 slots are active -> adding one more must evict oldest ("active-0")
    await manager.set("overflow-entry", user, future);
    expect(await manager.get("active-0")).toBeNull();
    expect((await manager.get("active-1"))?._id).toBe("u-1");
    expect((await manager.get("overflow-entry"))?._id).toBe("u-1");
  });
});

describe("RedisSessionManager primary, fallback, revocation, and error-resilience flows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sharedCache.store.clear();
    resetRevocationEpochs();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetRevocationEpochs();
  });

  it("stores sanitized user + serialized permMask in Redis and hydrates SessionData on read", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);
    const user = makeUser({ password: "$argon2id$leaked", totpSecret: "SECRET" });

    await manager.set("r-1", user, futureIso(120_000), {
      permMask: 0x3fn,
      permRev: 2,
      amr: ["pwd", "mfa"],
      mfaVerifiedAt: "2026-11-28T10:00:00.000Z" as ISODateString,
      issuedAtMs: Date.now(),
    });

    expect(redis.setex).toHaveBeenCalledTimes(1);
    const [key, ttl, rawJson] = redis.setex.mock.calls[0];
    expect(key).toBe("r-1");
    expect(ttl).toBeGreaterThan(100);
    const parsed = JSON.parse(rawJson as string);
    expect(parsed.user.password).toBeUndefined();
    expect(parsed.user.totpSecret).toBeUndefined();
    expect(parsed.permMask).toBe("0x3f");

    const gotUser = await manager.get("r-1");
    expect(gotUser?._id).toBe("u-1");

    const data = await manager.getSessionData("r-1");
    expect(data).toMatchObject({
      amr: ["pwd", "mfa"],
      mfaVerifiedAt: "2026-11-28T10:00:00.000Z",
      permMask: 0x3fn,
      permRev: 2,
    });
    expect(data?.user._id).toBe("u-1");

    // String permMask and undefined permMask branches
    await manager.set("r-str-mask", makeUser(), futureIso(120_000), { permMask: "0x05" });
    expect((await manager.getSessionData("r-str-mask"))?.permMask).toBe(0x05n);

    await manager.set("r-no-mask", makeUser({ is2FAEnabled: true }), futureIso(120_000));
    const noMaskData = await manager.getSessionData("r-no-mask");
    expect(noMaskData?.permMask).toBeUndefined();
    expect(noMaskData?.amr).toEqual(["pwd"]);
  });

  it("evicts expired and revoked Redis sessions on get and getSessionData, including legacy numeric expiresAt without issuedAtMs", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);
    const user = makeUser({ _id: "u-redis" as DatabaseId, tenantId: "t-redis" as DatabaseId });

    // 1. Expired in Redis (numeric expiresAt) -> del called, returns null
    redis.store.set("r-exp-get", {
      value: JSON.stringify({
        user,
        expiresAt: Date.now() - 5_000,
        issuedAtMs: Date.now() - 10_000,
      }),
      ttl: 60,
    });
    expect(await manager.get("r-exp-get")).toBeNull();
    expect(redis.del).toHaveBeenCalledWith("r-exp-get");

    redis.store.set("r-exp-data", {
      value: JSON.stringify({ user, expiresAt: pastIso(), issuedAtMs: Date.now() - 10_000 }),
      ttl: 60,
    });
    expect(await manager.getSessionData("r-exp-data")).toBeNull();
    expect(redis.del).toHaveBeenCalledWith("r-exp-data");

    // 2. Legacy Redis payload with numeric expiresAt and NO issuedAtMs -> computes expiresAt - 30d
    const futureMs = Date.now() + 3_600_000;
    redis.store.set("r-legacy-num", {
      value: JSON.stringify({ user, expiresAt: futureMs }),
      ttl: 3600,
    });
    const legacyData = await manager.getSessionData("r-legacy-num");
    expect(legacyData?.issuedAtMs).toBe(futureMs - 30 * 24 * 60 * 60 * 1000);

    // 3. Legacy Redis payload with ISO string expiresAt and NO issuedAtMs -> uses Date.now()
    redis.store.set("r-legacy-iso", {
      value: JSON.stringify({ user, expiresAt: futureIso() }),
      ttl: 3600,
    });
    expect((await manager.get("r-legacy-iso"))?._id).toBe("u-redis");

    // 4. In-process revocation deletes from Redis for both get and getSessionData
    redis.store.set("r-rev-1", {
      value: JSON.stringify({ user, expiresAt: futureIso(), issuedAtMs: Date.now() - 5_000 }),
      ttl: 3600,
    });
    redis.store.set("r-rev-2", {
      value: JSON.stringify({ user, expiresAt: futureIso(), issuedAtMs: Date.now() - 5_000 }),
      ttl: 3600,
    });
    revokeUserSessions("u-redis");
    expect(await manager.get("r-rev-1")).toBeNull();
    expect(await manager.getSessionData("r-rev-2")).toBeNull();
    expect(redis.del).toHaveBeenCalledWith("r-rev-1");
    expect(redis.del).toHaveBeenCalledWith("r-rev-2");
  });

  it("falls back to in-memory storage when Redis fails, has TTL<=0, returns invalid JSON, or redisClient is omitted", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);
    const user = makeUser({ tenantId: null });

    // 1. Redis setex failure falls back to in-memory
    redis.setex.mockRejectedValueOnce(new Error("READONLY"));
    await manager.set("r-fb-1", user, futureIso());
    expect((await manager.get("r-fb-1"))?._id).toBe("u-1");
    expect((await manager.getSessionData("r-fb-1"))?.user._id).toBe("u-1");

    // 2. Non-positive TTL skips Redis setex and writes to fallback (where it is expired)
    redis.setex.mockClear();
    await manager.set("r-past", user, pastIso());
    expect(redis.setex).not.toHaveBeenCalled();
    expect(await manager.get("r-past")).toBeNull();

    // 3. Redis get throws / malformed JSON -> falls back to in-memory
    redis.get.mockRejectedValueOnce(new Error("ECONNRESET"));
    expect((await manager.get("r-fb-1"))?._id).toBe("u-1");

    redis.store.set("r-fb-1", { value: "{not-valid-json", ttl: 60 });
    expect((await manager.getSessionData("r-fb-1"))?.user._id).toBe("u-1");

    // 4. RedisSessionManager constructed without redisClient uses in-memory fallback seamlessly
    const noClientManager = new RedisSessionManager();
    await noClientManager.set("nc-1", user, futureIso());
    expect((await noClientManager.get("nc-1"))?._id).toBe("u-1");
    expect((await noClientManager.getSessionData("nc-1"))?.user._id).toBe("u-1");
  });

  it("updates AMR and issuedAt in both Redis and fallback, handles expired TTL and Redis errors", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);
    const user = makeUser({ tenantId: null });

    await manager.set("r-mut", user, futureIso(120_000), { amr: ["pwd"], issuedAtMs: 1_000 });

    // updateSessionAmr auto-sets mfaVerifiedAt on "mfa"
    await manager.updateSessionAmr("r-mut", ["pwd", "mfa"]);
    const afterAuto = await manager.getSessionData("r-mut");
    expect(afterAuto?.amr).toEqual(["pwd", "mfa"]);
    expect(afterAuto?.mfaVerifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // updateSessionAmr with explicit mfaVerifiedAt
    const explicit = "2026-11-28T15:30:00.000Z" as ISODateString;
    await manager.updateSessionAmr("r-mut", ["pwd", "mfa"], explicit);
    expect((await manager.getSessionData("r-mut"))?.mfaVerifiedAt).toBe(explicit);

    // refreshSessionIssuedAt explicit & default
    await manager.refreshSessionIssuedAt("r-mut", 9_999_999_999_999);
    expect((await manager.getSessionData("r-mut"))?.issuedAtMs).toBe(9_999_999_999_999);

    vi.useFakeTimers();
    const fixedNow = Date.now() + 1_000;
    vi.setSystemTime(fixedNow);
    await manager.refreshSessionIssuedAt("r-mut");
    expect((await manager.getSessionData("r-mut"))?.issuedAtMs).toBe(fixedNow);
    vi.useRealTimers();

    // Expired TTL in Redis skips setex on updateSessionAmr / refreshSessionIssuedAt
    redis.store.set("r-expired-mut", {
      value: JSON.stringify({ user, expiresAt: pastIso(), amr: ["pwd"], issuedAtMs: 100 }),
      ttl: 1,
    });
    redis.setex.mockClear();
    await manager.updateSessionAmr("r-expired-mut", ["pwd", "mfa"]);
    await manager.refreshSessionIssuedAt("r-expired-mut", Date.now());
    expect(redis.setex).not.toHaveBeenCalled();

    // Redis errors on updateSessionAmr and refreshSessionIssuedAt still update fallback
    redis.setex.mockRejectedValueOnce(new Error("write fail"));
    await manager.set("r-fb-mut", user, futureIso(120_000), { amr: ["pwd"], issuedAtMs: 500 });
    redis.get.mockRejectedValueOnce(new Error("read fail"));
    await manager.updateSessionAmr("r-fb-mut", ["pwd", "mfa"], explicit);
    redis.get.mockRejectedValueOnce(new Error("read fail"));
    await manager.refreshSessionIssuedAt("r-fb-mut", 888_888);

    // Confirm fallback received both updates (Redis has no entry for r-fb-mut)
    const fbData = await manager.getSessionData("r-fb-mut");
    expect(fbData?.amr).toEqual(["pwd", "mfa"]);
    expect(fbData?.mfaVerifiedAt).toBe(explicit);
    expect(fbData?.issuedAtMs).toBe(888_888);
  });

  it("handles delete, deletePattern, close (with/without quit and on errors), and validateWithDB", async () => {
    const redis = createMockRedis(true);
    const manager = new RedisSessionManager(redis);
    const user = makeUser({ tenantId: null });

    await manager.set("p:1", user, futureIso());
    await manager.set("p:2", user, futureIso());
    // Also put one matching session in fallback via forced Redis setex error
    redis.setex.mockRejectedValueOnce(new Error("write fail"));
    await manager.set("p:3", user, futureIso());

    // deletePattern sums Redis + fallback deletions
    const deleted = await manager.deletePattern("p:*");
    expect(deleted).toBe(3);
    expect(await manager.get("p:1")).toBeNull();
    expect(await manager.get("p:3")).toBeNull();

    // deletePattern with 0 Redis matches does not call redis.del
    redis.del.mockClear();
    expect(await manager.deletePattern("nomatch:*")).toBe(0);
    expect(redis.del).not.toHaveBeenCalled();

    // deletePattern when Redis keys throws still cleans fallback
    redis.setex.mockRejectedValueOnce(new Error("write fail"));
    await manager.set("err:1", user, futureIso());
    redis.keys.mockRejectedValueOnce(new Error("KEYS disabled"));
    expect(await manager.deletePattern("err:*")).toBe(1);

    // delete survives Redis error and still deletes from fallback
    redis.setex.mockRejectedValueOnce(new Error("write fail"));
    await manager.set("del-fb", user, futureIso());
    redis.del.mockRejectedValueOnce(new Error("DEL failed"));
    await manager.delete("del-fb");
    expect(await manager.get("del-fb")).toBeNull();

    // validateWithDB: miss -> DB user -> caches in Redis -> subsequent call hits cache; null DB user not cached
    const dbValidate = vi.fn(async (sid: DatabaseId) => (sid === "v-1" ? user : null));
    expect((await manager.validateWithDB("v-1" as DatabaseId, dbValidate))?._id).toBe("u-1");
    expect((await manager.validateWithDB("v-1" as DatabaseId, dbValidate))?._id).toBe("u-1");
    expect(dbValidate).toHaveBeenCalledTimes(1);

    redis.setex.mockClear();
    expect(await manager.validateWithDB("v-missing" as DatabaseId, dbValidate)).toBeNull();
    expect(redis.setex).not.toHaveBeenCalled();

    // close calls quit() and survives quit() error
    await manager.close();
    expect(redis.quit).toHaveBeenCalledTimes(1);

    redis.quit!.mockRejectedValueOnce(new Error("already closed"));
    await expect(manager.close()).resolves.toBeUndefined();

    // Redis client without quit() closes cleanly
    const redisNoQuit = createMockRedis(false);
    const managerNoQuit = new RedisSessionManager(redisNoQuit);
    await expect(managerNoQuit.close()).resolves.toBeUndefined();
  });

  it("wires createSessionManager factory and getDefaultSessionStore alias correctly", () => {
    const redis = createMockRedis();
    expect(createSessionManager(redis)).toBeInstanceOf(RedisSessionManager);
    expect(createSessionManager()).toBeInstanceOf(InMemorySessionManager);
    expect(getDefaultSessionStore).toBe(getDefaultSessionManager);

    const g = globalThis as Record<string, unknown>;
    const previous = g.__SVELTY_SESSION_STORE__;
    try {
      delete g.__SVELTY_SESSION_STORE__;
      const first = getDefaultSessionManager();
      const second = getDefaultSessionStore();
      expect(first).toBeInstanceOf(InMemorySessionManager);
      expect(second).toBe(first);
    } finally {
      if (previous === undefined) delete g.__SVELTY_SESSION_STORE__;
      else g.__SVELTY_SESSION_STORE__ = previous;
    }
  });
});

/**
 * Permission-epoch revocation: a live session must be able to take a freshly
 * resolved mask (and the epoch that justifies it) without a re-login, on both
 * cache layers. This is the write half of "revocation reaches the session".
 */
describe("updateSessionPermissions", () => {
  it("stamps a freshly resolved mask and epoch onto the Redis record, keeping the TTL", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);
    await manager.set("r-perm", makeUser({ tenantId: null }), futureIso(120_000), {
      permMask: 0x1n,
      permRev: 1,
    });

    await manager.updateSessionPermissions("r-perm", 0x3fn, 7);

    const stored = JSON.parse(redis.store.get("r-perm")?.value ?? "{}");
    expect(stored.permMask).toBe("0x3f");
    expect(stored.permRev).toBe(7);

    const data = await manager.getSessionData("r-perm");
    expect(data?.permMask).toBe(0x3fn);
    expect(data?.permRev).toBe(7);
  });

  it("clears the mask when re-resolution matched no installed role and keeps the epoch", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);
    await manager.set("r-perm-none", makeUser({ tenantId: null }), futureIso(120_000), {
      permMask: 0xffn,
      permRev: 2,
    });

    await manager.updateSessionPermissions("r-perm-none", undefined, 3);

    const stored = JSON.parse(redis.store.get("r-perm-none")?.value ?? "{}");
    expect(stored.permMask).toBeUndefined();
    expect(stored.permRev).toBe(3);
    // Fail-closed on read: no mask means no permission, not the stale 0xff.
    expect((await manager.getSessionData("r-perm-none"))?.permMask).toBeUndefined();
  });

  it("is a no-op for an unknown session and for an already-expired Redis record", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);

    await expect(manager.updateSessionPermissions("r-absent", 0x1n, 4)).resolves.toBeUndefined();

    redis.store.set("r-expired", {
      value: JSON.stringify({ user: makeUser(), expiresAt: pastIso(), permMask: "0x1" }),
      ttl: 1,
    });
    redis.setex.mockClear();
    await manager.updateSessionPermissions("r-expired", 0x2n, 5);
    expect(redis.setex).not.toHaveBeenCalled();
  });

  it("survives a Redis outage without throwing and still updates the in-memory fallback", async () => {
    const redis = createMockRedis();
    const manager = new RedisSessionManager(redis);
    await manager.set("r-perm-down", makeUser({ tenantId: null }), futureIso(120_000), {
      permMask: 0x1n,
      permRev: 1,
    });

    redis.get.mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(manager.updateSessionPermissions("r-perm-down", 0x4n, 6)).resolves.toBeUndefined();

    // Without a Redis client the same call lands straight on the in-memory store.
    const memoryOnly = new RedisSessionManager();
    await memoryOnly.set("m-perm", makeUser({ tenantId: null }), futureIso(120_000), {
      permMask: 0x1n,
      permRev: 1,
    });
    await memoryOnly.updateSessionPermissions("m-perm", 0x8n, 11);
    const memoryData = await memoryOnly.getSessionData("m-perm");
    expect(memoryData?.permMask).toBe(0x8n);
    expect(memoryData?.permRev).toBe(11);
  });
});
