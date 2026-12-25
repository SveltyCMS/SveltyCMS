/**
 * @file tests/unit/auth/revocation-hook-gaps.test.ts
 * @description Revocation coverage for the read paths in `handleAuthentication`
 * that previously skipped it: the distributed `session:<tenant>:<id>` snapshot
 * branch returned a session with no revocation check at all, and the
 * session-store branches never consulted the distributed USER marker (they only
 * inherited tenant/global coverage from `session-manager`).
 *
 * "Node A" publishes the marker; "node B" is the reader with an empty in-process
 * epoch and an empty distributed-read memo, sharing the one cache — modelled by
 * resetting the epoch maps and advancing a fake clock past the 5s memo window
 * instead of re-importing the whole hook graph per test.
 *
 * Features:
 * - Snapshot branch rejects a session issued before a user / tenant / global marker
 * - Snapshot branch accepts a session issued after the marker
 * - Store branches (`getSessionData` and legacy `get`) reject on a user marker
 * - A cache failure on the marker read is fail-open (the session stays valid)
 * - A locally-known revoke short-circuits before any marker cache read
 */

import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import type { DatabaseId, User } from "@src/databases/db-interface";
import { createAuthTestEvent, createAuthTestUser } from "./utils/auth-test-utils";

/** Shared cache stand-in: every module graph resolves `cacheService` to these spies. */
const cache = vi.hoisted(() => {
  const store = new Map<string, { value: unknown; ttl: number }>();
  const toKey = (name: string, tenantId?: string | null) => `${tenantId ?? "default"}:${name}`;
  const read = async (name: string, tenantId?: string | null) =>
    store.get(toKey(name, tenantId))?.value ?? null;
  return {
    store,
    toKey,
    read,
    get: vi.fn(read),
    set: vi.fn(async (name: string, value: unknown, ttl: number, tenantId?: string | null) => {
      store.set(toKey(name, tenantId), { value, ttl });
    }),
    remove: vi.fn(async (name: string, tenantId?: string | null) => {
      store.delete(toKey(name, tenantId));
    }),
  };
});

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: cache.get,
    getSync: vi.fn(() => null),
    set: cache.set,
    setWithCategory: vi.fn(async () => {}),
    delete: cache.remove,
    clearByTags: vi.fn(async () => {}),
    clearByPattern: vi.fn(async () => true),
    invalidateAll: vi.fn(async () => {}),
    invalidateByCategory: vi.fn(async () => {}),
    isNegativeHit: vi.fn(() => false),
    recordMiss: vi.fn(),
  },
  SESSION_CACHE_TTL_MS: 3_600_000,
}));

/** DB double — the hook must never need the validator path in these tests. */
const db = vi.hoisted(() => ({
  auth: {
    getSessionTokenData: vi.fn(async () => undefined),
    getUserById: vi.fn(async () => undefined),
  },
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: { auth: db.auth },
  auth: { validateSession: vi.fn(), createSession: vi.fn(), destroySession: vi.fn() },
  getDbInitPromise: vi.fn(() => Promise.resolve()),
  getDb: vi.fn(() => ({ auth: db.auth })),
  isDbConnected: vi.fn(() => true),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn(() => undefined),
  getPublicSettingSync: vi.fn(() => undefined),
}));

/** Session-store double; `sessionData` drives `getSessionData`, `user` drives `get`. */
const storeState = vi.hoisted(() => ({
  sessionData: null as unknown,
  user: null as unknown,
  shape: "sessionData" as "sessionData" | "get",
}));

vi.mock("@src/databases/auth/session-manager", () => {
  const build = () => {
    const base = {
      set: async () => {},
      delete: async () => {},
      deletePattern: async () => 0,
      close: async () => {},
    };
    if (storeState.shape === "sessionData") {
      return {
        ...base,
        getSessionData: async () => storeState.sessionData,
        get: async () => null,
      };
    }
    return { ...base, get: async () => storeState.user };
  };
  return { getDefaultSessionStore: build, getDefaultSessionManager: build };
});

import * as revocationPublish from "@src/databases/auth/revocation-publish.server";
import {
  isSessionRevoked,
  resetRevocationEpochs,
  revokeUserSessions,
} from "@src/databases/auth/revocation-epoch";
import { handleAuthentication } from "@src/hooks/handle-authentication";
import { clearAllSessionCaches } from "@src/databases/auth/session-cache";
import { clearTurboAuthCache } from "@src/databases/auth/turbo-auth-cache";

type PublishModule = typeof revocationPublish;
type HookModule = typeof import("@src/hooks/handle-authentication");

/**
 * Module-local distributed-read memo has no reset seam; advancing fake time past
 * its 5s window makes the next read hit the shared cache, exactly like a fresh
 * node. Fake `Date` only (no timers) — the hook and stores only read the clock.
 */
const clock = vi.hoisted(() => ({ now: 0 }));
const MEMO_WINDOW_MS = 6_000;

function advanceMemoWindow(): void {
  clock.now += MEMO_WINDOW_MS;
  vi.setSystemTime(clock.now);
}

/** Publisher wrapper: "node A" publishes, then "node B" starts with empty epochs. */
const publisherModule: PublishModule = {
  ...revocationPublish,
  async publishUserRevocation(userId: string, tenantId?: string | null) {
    const epoch = await revocationPublish.publishUserRevocation(userId, tenantId);
    resetRevocationEpochs();
    advanceMemoWindow();
    return epoch;
  },
  async publishGlobalRevocation() {
    const epoch = await revocationPublish.publishGlobalRevocation();
    resetRevocationEpochs();
    advanceMemoWindow();
    return epoch;
  },
  async publishTenantRevocation(tenantId: string) {
    const epoch = await revocationPublish.publishTenantRevocation(tenantId);
    resetRevocationEpochs();
    advanceMemoWindow();
    return epoch;
  },
};

function loadPublisher(): PublishModule {
  return publisherModule;
}

interface HookRuntime {
  hook: { handleAuthentication: typeof handleAuthentication };
  epoch: {
    isSessionRevoked: typeof isSessionRevoked;
    revokeUserSessions: typeof revokeUserSessions;
  };
}

type StoreShape = "sessionData" | "get";

/** Selects the store shape the mocked session-manager exposes. */
function loadHookNode(shape: StoreShape = "sessionData"): HookRuntime {
  storeState.shape = shape;
  resetRevocationEpochs();
  advanceMemoWindow();
  return {
    hook: { handleAuthentication },
    epoch: { isSessionRevoked, revokeUserSessions },
  };
}

function makeUser(overrides: Partial<User> = {}): User {
  return createAuthTestUser(overrides);
}

function createEvent(pathname: string, sessionId: string, tenantId: string | null = null) {
  return createAuthTestEvent({ pathname, sessionId, tenantId });
}

interface SnapshotEntry {
  user: User;
  timestamp: number;
  issuedAtMs?: number;
}

/**
 * Writes a distributed `session:<tenant>:<id>` snapshot into the shared cache.
 * The hook builds that key itself AND passes the tenant as the cache namespace.
 */
function seedSnapshot(
  sessionId: string,
  user: User,
  issuedAtMs: number,
  tenantId: string | null = null,
): void {
  const value: SnapshotEntry = { user, timestamp: Date.now(), issuedAtMs };
  const name = tenantId ? `session:${tenantId}:${sessionId}` : `session:${sessionId}`;
  cache.store.set(cache.toKey(name, tenantId), { value, ttl: 3_600_000 });
}

async function request(runtime: HookRuntime, event: ReturnType<typeof createEvent>): Promise<void> {
  await runtime.hook.handleAuthentication({
    event,
    resolve: vi.fn(async () => new Response("OK")),
  } as unknown as Parameters<HookModule["handleAuthentication"]>[0]);
}

/** Marker cache reads only — the snapshot read itself also goes through `cache.get`. */
function markerReads(): string[] {
  return cache.get.mock.calls
    .map(([name]) => String(name))
    .filter((name) => name.startsWith("auth:revoke:"));
}

beforeAll(() => {
  clock.now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock.now);
});

afterAll(() => {
  vi.useRealTimers();
  resetRevocationEpochs();
  clearAllSessionCaches();
});

describe("distributed snapshot branch honours revocation", () => {
  beforeEach(() => {
    advanceMemoWindow();
    cache.store.clear();
    vi.clearAllMocks();
    cache.get.mockReset();
    cache.get.mockImplementation(cache.read);
    storeState.sessionData = null;
    storeState.user = null;
    storeState.shape = "sessionData";
    resetRevocationEpochs();
    clearAllSessionCaches();
    clearTurboAuthCache();
  });

  it("rejects a snapshot issued before the user marker", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishUserRevocation("user-1");
    expect(epoch).toBeGreaterThan(0);

    const runtime = await loadHookNode();
    const issuedAt = epoch - 60_000;
    seedSnapshot("snap-user", makeUser(), issuedAt);
    // This worker never observed the revoke: only the distributed marker can reject it.
    expect(runtime.epoch.isSessionRevoked(issuedAt, "user-1", null)).toBe(false);

    const event = createEvent("/dashboard", "snap-user");
    await request(runtime, event);

    expect(event.locals.user).toBeNull();
    expect(event.cookies.delete).toHaveBeenCalled();
  });

  it("rejects a snapshot issued before the tenant marker", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishTenantRevocation("tenant-alpha");

    const runtime = await loadHookNode();
    const issuedAt = epoch - 60_000;
    seedSnapshot(
      "snap-tenant",
      makeUser({ tenantId: "tenant-alpha" as DatabaseId }),
      issuedAt,
      "tenant-alpha",
    );
    expect(runtime.epoch.isSessionRevoked(issuedAt, "user-1", "tenant-alpha")).toBe(false);

    const event = createEvent("/dashboard", "snap-tenant", "tenant-alpha");
    await request(runtime, event);

    expect(event.locals.user).toBeNull();
    expect(event.cookies.delete).toHaveBeenCalled();
  });

  it("rejects a snapshot issued before the global marker", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishGlobalRevocation();

    const runtime = await loadHookNode();
    const issuedAt = epoch - 60_000;
    seedSnapshot("snap-global", makeUser(), issuedAt);
    expect(runtime.epoch.isSessionRevoked(issuedAt, "user-1", null)).toBe(false);

    const event = createEvent("/dashboard", "snap-global");
    await request(runtime, event);

    expect(event.locals.user).toBeNull();
    expect(event.cookies.delete).toHaveBeenCalled();
  });

  it("accepts a snapshot issued after the marker", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishUserRevocation("user-1");

    const runtime = await loadHookNode();
    seedSnapshot("snap-after", makeUser(), epoch + 5_000);

    const event = createEvent("/dashboard", "snap-after");
    await request(runtime, event);

    expect(event.locals.user).not.toBeNull();
    expect((event.locals.user as User)._id).toBe("user-1");
    expect(event.cookies.delete).not.toHaveBeenCalled();
  });
});

describe("session-store branches honour the distributed user marker", () => {
  beforeEach(() => {
    advanceMemoWindow();
    cache.store.clear();
    vi.clearAllMocks();
    cache.get.mockReset();
    cache.get.mockImplementation(cache.read);
    storeState.sessionData = null;
    storeState.user = null;
    storeState.shape = "sessionData";
    resetRevocationEpochs();
    clearAllSessionCaches();
    clearTurboAuthCache();
  });

  it("rejects a `getSessionData` entry issued before the user marker", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishUserRevocation("user-1");

    storeState.sessionData = { user: makeUser(), issuedAtMs: epoch - 60_000 };
    const runtime = await loadHookNode("sessionData");

    const event = createEvent("/dashboard", "store-user-marker");
    await request(runtime, event);

    expect(event.locals.user).toBeNull();
    expect(event.cookies.delete).toHaveBeenCalled();
  });

  it("rejects a legacy `get` entry that carries an issue time before the user marker", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishUserRevocation("user-1");

    storeState.user = { ...makeUser(), issuedAtMs: epoch - 60_000 };
    const runtime = await loadHookNode("get");

    const event = createEvent("/dashboard", "legacy-user-marker");
    await request(runtime, event);

    expect(event.locals.user).toBeNull();
    expect(event.cookies.delete).toHaveBeenCalled();
  });

  it("keeps a store entry issued after the marker", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishUserRevocation("user-1");

    storeState.sessionData = { user: makeUser(), issuedAtMs: epoch + 5_000 };
    const runtime = await loadHookNode("sessionData");

    const event = createEvent("/dashboard", "store-after-marker");
    await request(runtime, event);

    expect(event.locals.user).not.toBeNull();
    expect(event.cookies.delete).not.toHaveBeenCalled();
  });
});

describe("revocation gate failure semantics", () => {
  beforeEach(() => {
    advanceMemoWindow();
    cache.store.clear();
    vi.clearAllMocks();
    cache.get.mockReset();
    cache.get.mockImplementation(cache.read);
    storeState.sessionData = null;
    storeState.user = null;
    storeState.shape = "sessionData";
    resetRevocationEpochs();
    clearAllSessionCaches();
    clearTurboAuthCache();
  });

  it("keeps the session valid when the marker read fails", async () => {
    const publisher = await loadPublisher();
    const epoch = await publisher.publishUserRevocation("user-1");

    storeState.sessionData = { user: makeUser(), issuedAtMs: epoch - 60_000 };
    const runtime = await loadHookNode("sessionData");
    // The user-marker read (first cache read on this path) fails; the marker
    // exists, so a healthy read would have rejected the session.
    cache.get.mockRejectedValueOnce(new Error("cache down"));

    const event = createEvent("/dashboard", "store-cache-down");
    await request(runtime, event);

    expect(event.locals.user).not.toBeNull();
    expect(event.cookies.delete).not.toHaveBeenCalled();
  });

  it("short-circuits on a local revoke without reading a marker", async () => {
    const runtime = await loadHookNode("sessionData");
    const issuedAt = Date.now() - 60_000;
    storeState.sessionData = { user: makeUser(), issuedAtMs: issuedAt };
    // The revoke happened on THIS worker, so the in-process epoch knows it.
    runtime.epoch.revokeUserSessions("user-1");
    cache.get.mockClear();

    const event = createEvent("/dashboard", "store-local-revoke");
    await request(runtime, event);

    expect(event.locals.user).toBeNull();
    expect(event.cookies.delete).toHaveBeenCalled();
    expect(markerReads()).toEqual([]);
  });
});
