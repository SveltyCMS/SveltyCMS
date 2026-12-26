/**
 * @file tests/unit/auth/permission-epoch-locals.test.ts
 * @description The request context must carry the permission EPOCH next to the
 * mask, otherwise `can()`'s staleness guard can never fire.
 *
 * `can()` decides the tenant-wide question from `permMask` only while
 * `isPermissionBitsetStale(actor.permRev)` is false. `handleAuthentication` used
 * to publish `locals.permMask` alone, and `isPermissionBitsetStale(undefined)`
 * answers "not stale" — so a mask compiled before a role change kept granting the
 * revoked permission, from the fast lanes as well as from the API handlers.
 *
 * Features:
 * - the turbo branch's mask + epoch reach locals as a pair
 * - a mask whose epoch is behind the live one is NOT trusted (string grants decide)
 * - the session-store branch exposes the refreshed epoch
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { dateToISODateString } from "@utils/date";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import { createAuthTestEvent } from "./utils/auth-test-utils";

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

const sessionData = vi.hoisted(() => ({ value: null as unknown }));

vi.mock("@src/databases/db", () => {
  // The role rows a permission refresh reads (uncached) — see loadRolesForSessionRefresh.
  const auth = {
    getSessionTokenData: vi.fn(async () => undefined),
    getAllRoles: vi.fn(async () => [ROLE]),
    validateSession: vi.fn(),
    createSession: vi.fn(),
    destroySession: vi.fn(),
  };
  return {
    dbAdapter: { auth },
    auth,
    getDbInitPromise: vi.fn(() => Promise.resolve()),
    getDb: vi.fn(() => ({ auth })),
    isDbConnected: vi.fn(() => true),
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn(() => undefined),
  getPublicSettingSync: vi.fn(() => undefined),
}));

vi.mock("@src/databases/auth/session-manager", () => {
  const store = {
    set: async () => {},
    delete: async () => {},
    deletePattern: async () => 0,
    close: async () => {},
    getSessionData: async () => sessionData.value,
    updateSessionPermissions: async () => {},
    get: async () => null,
  };
  return { getDefaultSessionStore: () => store, getDefaultSessionManager: () => store };
});

import {
  getPermissionBit,
  getRoleBitsetVersion,
  hasPermissionBitmask,
  invalidateRoleBitsetsGlobally,
  isPermissionBitsetStale,
} from "@src/databases/auth/permission-bitmask";
import { clearTurboAuthCache, setTurboAuthContext } from "@src/databases/auth/turbo-auth-cache";
import { can, actorFromLocals } from "@src/databases/auth/endpoint-authorization";
import { handleAuthentication } from "@src/hooks/handle-authentication";
import { clearAllSessionCaches } from "@src/databases/auth/session-cache";
import { resetRevocationEpochs } from "@src/databases/auth/revocation-epoch";
import { resetPermissionEpochMemoForTests } from "@src/databases/auth/revocation-publish.server";

const SESSION_ID = "sess-epoch-1";
const ROLE: Role = {
  _id: "editor" as DatabaseId,
  name: "Editor",
  isAdmin: false,
  // No content:publish: the mask below is the ONLY source that would grant it.
  permissions: ["collections:read", "collections:update"],
} as Role;

const USER: User = {
  _id: "user-1" as DatabaseId,
  email: "editor@example.com",
  role: "editor",
  roleIds: ["editor" as DatabaseId],
  permissions: [],
  tenantId: null,
  createdAt: dateToISODateString(new Date()),
  updatedAt: dateToISODateString(new Date()),
} as User;

function createEvent(pathname = "/dashboard") {
  return createAuthTestEvent({
    pathname,
    sessionId: SESSION_ID,
    cookieName: SESSION_COOKIE_NAME,
  });
}

describe("locals carry the permission epoch", () => {
  beforeEach(() => {
    cache.store.clear();
    sessionData.value = null;
    vi.clearAllMocks();
    cache.get.mockReset();
    cache.get.mockImplementation(cache.read);
    // The bitmask module is shared across tests now; reset its module-local
    // epoch/caches deterministically instead of re-importing a fresh graph.
    clearAllSessionCaches();
    clearTurboAuthCache();
    resetRevocationEpochs();
    resetPermissionEpochMemoForTests();
  });

  afterAll(() => {
    resetRevocationEpochs();
    resetPermissionEpochMemoForTests();
    clearAllSessionCaches();
  });

  it("publishes the turbo context's mask AND its epoch, and distrusts a stale mask", async () => {
    // A mask compiled at an earlier epoch: it still carries content:publish,
    // which the role no longer grants.
    const staleRev = getRoleBitsetVersion();
    const staleMask = getPermissionBit("content:publish");
    expect(staleMask).not.toBe(0n);
    // `mfaPolicyKnown: false` = a context primed before the role policy was read,
    // so the warm fast path declines it and the hook resolves the session through
    // the turbo context branch below (the one that publishes mask + epoch).
    setTurboAuthContext(SESSION_ID, USER, [ROLE], null, staleMask, staleRev, {
      mfaPolicyKnown: false,
    });

    // The role change happened after that context was compiled.
    invalidateRoleBitsetsGlobally();

    const event = createEvent();
    await handleAuthentication({
      event,
      resolve: vi.fn(async () => new Response("OK")),
    } as unknown as Parameters<typeof handleAuthentication>[0]);

    expect(event.locals.user).not.toBeNull();
    expect(event.locals.permMask).toBe(staleMask);
    // Without this the mask below is indistinguishable from a fresh one.
    expect(event.locals.permRev).toBe(staleRev);
    expect(isPermissionBitsetStale(event.locals.permRev)).toBe(true);

    // The stale mask must not answer; the string grants do, and they deny.
    expect(can(actorFromLocals(event.locals as never), "content:publish")).toBe(false);
    // A permission the role does hold is still granted through the string grants.
    expect(can(actorFromLocals(event.locals as never), "collections:update")).toBe(true);
  });

  it("exposes the refreshed epoch from the session-store branch", async () => {
    invalidateRoleBitsetsGlobally();
    const epoch = getRoleBitsetVersion();
    sessionData.value = {
      user: USER,
      issuedAtMs: Date.now(),
      // A session stamped before the current epoch: resolveSessionPermissions
      // re-resolves it, and locals must carry the value it resolved at.
      permMask: getPermissionBit("content:publish"),
      permRev: epoch - 5,
    };

    const event = createEvent();
    await handleAuthentication({
      event,
      resolve: vi.fn(async () => new Response("OK")),
    } as unknown as Parameters<typeof handleAuthentication>[0]);

    expect(event.locals.user).not.toBeNull();
    expect(typeof event.locals.permRev).toBe("number");
    expect(event.locals.permRev).toBeGreaterThanOrEqual(epoch);
    // The refreshed mask is the role's grants, not the stale one it carried.
    expect(event.locals.permMask).toBeDefined();
    expect(hasPermissionBitmask(event.locals.permMask as bigint, "content:publish")).toBe(false);
    expect(event.locals.permMask).not.toBe(getPermissionBit("content:publish"));
  });
});
