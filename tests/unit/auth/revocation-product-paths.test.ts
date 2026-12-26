/**
 * @file tests/unit/auth/revocation-product-paths.test.ts
 * @description Multi-node revocation driven through the REAL product paths: a
 * tenant lockout (toggleTenantStatus → suspended) or a user block executed on
 * node A must make node B refuse a session it accepted before the change.
 *
 * Node A and node B share one mocked cache (the way workers share one Redis) but
 * have independent in-process epochs. The distributed-read memo is expired by
 * advancing a fake `Date` past the 5 s window, which is exactly the documented
 * cross-node bound.
 *
 * Features:
 * - Tenant lockout via toggleTenantStatus publishes the tenant marker (was: none)
 * - User block via the SDK batchAction publishes the user marker (was: none)
 * - Negative cases: an unrelated tenant / unrelated user stays valid
 * - Memo bound: inside the 5 s window a stale memo may still answer ok, after
 *   the window the new marker is honoured
 * - Same-node revocation is immediate (the publishing node drops its own memo)
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId, IDBAdapter, User } from "@src/databases/db-interface";
import { dateToISODateString } from "@utils/date";
import { createAuthTestUser } from "./utils/auth-test-utils";

/** Shared cache stand-in — both "nodes" read and write the same store. */
const cache = vi.hoisted(() => {
  const store = new Map<string, { value: unknown; ttl: number }>();
  const key = (name: string, tenantId?: string | null) => `${tenantId ?? "default"}:${name}`;
  const readMarker = async (name: string, tenantId?: string | null) =>
    store.get(key(name, tenantId))?.value ?? null;
  return {
    store,
    key,
    readMarker,
    get: vi.fn(readMarker),
    set: vi.fn(async (name: string, value: unknown, ttl: number, tenantId?: string | null) => {
      // Yield one macrotask before the write lands: an UN-AWAITED publish (the
      // mutation "await removed") has not written yet when its caller resolves,
      // so the marker assertions catch the missing await.
      await new Promise((resolve) => setTimeout(resolve, 0));
      store.set(key(name, tenantId), { value, ttl });
    }),
    delete: vi.fn(async (name: string, tenantId?: string | null) => {
      store.delete(key(name, tenantId));
    }),
  };
});

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: cache.get,
    getSync: vi.fn(() => null),
    set: cache.set,
    setWithCategory: vi.fn(async () => {}),
    delete: cache.delete,
    clearByTags: vi.fn(async () => {}),
    clearByPattern: vi.fn(async () => true),
    invalidateAll: vi.fn(async () => {}),
    invalidateByCategory: vi.fn(async () => {}),
    isNegativeHit: vi.fn(() => false),
    recordMiss: vi.fn(),
  },
  SESSION_CACHE_TTL_MS: 3_600_000,
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn(() => undefined),
  getPublicSettingSync: vi.fn(() => undefined),
}));

/** Store double: the session-store layer is a miss, so the marker path is exercised. */
const emptyStore = vi.hoisted(() => ({
  getSessionData: async () => null,
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  deletePattern: async () => 0,
  close: async () => {},
  updateSessionPermissions: async () => {},
}));

vi.mock("@src/databases/auth/session-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/session-manager")>();
  return {
    ...actual,
    getDefaultSessionStore: () => emptyStore,
    getDefaultSessionManager: () => emptyStore,
  };
});

vi.mock("@src/databases/db", () => ({
  dbAdapter: {},
  auth: {
    validateSession: vi.fn(),
    getUserById: vi.fn(),
    createSession: vi.fn(),
    destroySession: vi.fn(),
  },
  getDbInitPromise: vi.fn(() => Promise.resolve()),
  getDb: vi.fn(() => ({})),
  isDbConnected: vi.fn(() => true),
}));

import * as revocationPublish from "@src/databases/auth/revocation-publish.server";
import { isSessionRevoked, resetRevocationEpochs } from "@src/databases/auth/revocation-epoch";
import * as sessionManager from "@src/databases/auth/session-manager";
import { clearAllSessionCaches } from "@src/databases/auth/session-cache";
import { toggleTenantStatus } from "../../../src/routes/(app)/config/tenants/tenants-actions.server";

/** Advancing fake time past the 5 s memo window = "a fresh peer node". */
const clock = vi.hoisted(() => ({ now: 0 }));
const MEMO_WINDOW_MS = 5_000;

function advanceMs(ms: number): void {
  clock.now += ms;
  vi.setSystemTime(clock.now);
}

function advanceMemoWindow(): void {
  advanceMs(MEMO_WINDOW_MS + 1_000);
}

/** "Node B": empty in-process epochs + expired distributed-read memo, shared cache. */
function loadNodeB(): {
  sessions: typeof sessionManager;
  epoch: { isSessionRevoked: typeof isSessionRevoked };
} {
  advanceMemoWindow();
  resetRevocationEpochs();
  return { sessions: sessionManager, epoch: { isSessionRevoked } };
}

function makeTenantAdapter(): { dbAdapter: IDBAdapter; update: ReturnType<typeof vi.fn> } {
  const update = vi.fn().mockResolvedValue({ success: true, data: null });
  const dbAdapter = {
    crud: { deleteMany: vi.fn().mockResolvedValue({ success: true, data: { deletedCount: 0 } }) },
    system: { tenants: { update, getById: vi.fn(), create: vi.fn(), delete: vi.fn() } },
  } as unknown as IDBAdapter;
  return { dbAdapter, update };
}

const inOneHour = () => dateToISODateString(new Date(Date.now() + 3_600_000));

function makeUser(overrides: Partial<User> = {}): User {
  return createAuthTestUser({ tenantId: "tenant-alpha" as DatabaseId, ...overrides });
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

describe("Product-path multi-node revocation", () => {
  beforeEach(() => {
    advanceMemoWindow();
    cache.store.clear();
    resetRevocationEpochs();
    cache.get.mockReset();
    cache.get.mockImplementation(cache.readMarker);
    vi.clearAllMocks();
  });

  it("a tenant lockout on node A makes node B refuse a session accepted before it", async () => {
    const { dbAdapter } = makeTenantAdapter();

    // Node B accepts the session before the lockout is even recorded.
    const nodeB = loadNodeB();
    const accepted = nodeB.sessions.InMemorySessionManager;
    const manager = new accepted();
    const issuedAtMs = Date.now() - 60_000;
    await manager.set("session-tenant-lockout", makeUser(), inOneHour(), { issuedAtMs });
    expect(await manager.get("session-tenant-lockout")).not.toBeNull();

    // Node A locks the tenant through the real admin action.
    await toggleTenantStatus({ tenantId: "tenant-alpha", status: "suspended" }, dbAdapter);

    // The marker is in the shared cache, in the tenant's namespace.
    expect(cache.store.has("tenant-alpha:auth:revoke:tenant:tenant-alpha")).toBe(true);
    expect(cache.store.get("tenant-alpha:auth:revoke:tenant:tenant-alpha")?.value).toBeGreaterThan(
      0,
    );

    // Node B never saw the revoke: its local epoch still accepts the session.
    const nodeBAfter = loadNodeB();
    expect(nodeBAfter.epoch.isSessionRevoked(issuedAtMs, "user-1", "tenant-alpha")).toBe(false);

    // ...but the distributed marker refuses it.
    const managerAfter = new nodeBAfter.sessions.InMemorySessionManager();
    await managerAfter.set("session-tenant-after", makeUser(), inOneHour(), { issuedAtMs });
    expect(await managerAfter.get("session-tenant-after")).toBeNull();
  });

  it("negative: locking tenant-alpha leaves tenant-beta sessions valid on node B", async () => {
    const { dbAdapter } = makeTenantAdapter();
    await toggleTenantStatus({ tenantId: "tenant-alpha", status: "suspended" }, dbAdapter);

    const nodeB = loadNodeB();
    const manager = new nodeB.sessions.InMemorySessionManager();
    const issuedAtMs = Date.now() - 60_000;
    await manager.set(
      "session-beta-ok",
      makeUser({ _id: "user-9" as DatabaseId, tenantId: "tenant-beta" as DatabaseId }),
      inOneHour(),
      { issuedAtMs },
    );
    expect(await manager.get("session-beta-ok")).not.toBeNull();
  });

  it("drops the publishing node's own memo so same-node revocation is immediate", async () => {
    const { dbAdapter } = makeTenantAdapter();
    // Prime the memo on this node with a "no marker" read.
    expect(await revocationPublish.getDistributedRevocationEpoch("tenant", "tenant-alpha")).toBe(0);
    expect(cache.get).toHaveBeenCalled();

    // The node locks the tenant: the publish must clear its own memo entry.
    await toggleTenantStatus({ tenantId: "tenant-alpha", status: "suspended" }, dbAdapter);
    const epoch = await revocationPublish.getDistributedRevocationEpoch("tenant", "tenant-alpha");
    expect(epoch).toBeGreaterThan(0);
    // An immediate read honours the new epoch — no 5 s wait.
    expect(
      await revocationPublish.isDistributedSessionRevoked("user-1", epoch - 1_000, "tenant-alpha"),
    ).toBe(true);
  });

  it("bounds peer staleness: a memo read inside the window may pass, after it the marker wins", async () => {
    const issuedAtMs = Date.now() - 60_000;

    // A separate module instance is a separate node: its memo map is its own,
    // the cache still shares the store (the way a peer worker sees one Redis).
    // Import first, then reset, then import again — that yields the second graph.
    const nodeA = await import("@src/databases/auth/revocation-publish.server");
    vi.resetModules();
    const peer = await import("@src/databases/auth/revocation-publish.server");
    expect(peer).not.toBe(nodeA);

    // Node B reads once with no marker present → memo holds "0" for 5 s.
    expect(await peer.getDistributedRevocationEpoch("tenant", "tenant-alpha")).toBe(0);

    // Node A locks the tenant a moment later. It goes through the captured
    // node-A instance, so node B's memo is untouched by the publish.
    await nodeA.publishTenantRevocation("tenant-alpha");

    // Inside the memo window node B may still serve the memoised 0 (stale ok).
    advanceMs(1_000);
    expect(await peer.isDistributedSessionRevoked("user-1", issuedAtMs, "tenant-alpha")).toBe(
      false,
    );

    // After the window the marker is read and the session is refused.
    advanceMs(MEMO_WINDOW_MS);
    expect(await peer.isDistributedSessionRevoked("user-1", issuedAtMs, "tenant-alpha")).toBe(true);
  });

  it("blocking a user through the SDK batchAction makes node B refuse that user", async () => {
    // Drive the real SDK path: AuthNamespace.batchAction('block') → blockUsers.
    const { AuthNamespace } = await import("@src/services/sdk/namespaces/auth-namespace");
    const blockUsers = vi.fn().mockResolvedValue({ success: true, data: { modifiedCount: 1 } });
    const auth = {
      blockUsers,
      deleteUsers: vi.fn(),
      unblockUsers: vi.fn(),
      getUserById: vi.fn().mockResolvedValue({ success: true, data: null }),
      getAllUsers: vi.fn().mockResolvedValue({ success: true, data: [] }),
      getActiveSessions: vi.fn().mockResolvedValue({ success: true, data: [] }),
    };
    const namespace = new AuthNamespace({ auth } as never);

    const result = await namespace.batchAction(["user-1"], "block", {
      tenantId: "tenant-alpha" as DatabaseId,
    });
    expect(result).toMatchObject({ success: true, data: { modifiedCount: 1 } });

    // The user marker landed in the tenant namespace.
    const markerKey = "tenant-alpha:auth:revoke:user:user-1";
    expect(cache.store.has(markerKey)).toBe(true);
    expect(cache.store.get(markerKey)?.value).toBeGreaterThan(0);

    // Node B's local epoch is empty, but the distributed marker refuses the
    // session it accepted before the block.
    const nodeB = loadNodeB();
    const issuedAtMs = Date.now() - 60_000;
    expect(nodeB.epoch.isSessionRevoked(issuedAtMs, "user-1", "tenant-alpha")).toBe(false);
    expect(
      await revocationPublish.isDistributedSessionRevoked("user-1", issuedAtMs, "tenant-alpha"),
    ).toBe(true);

    const manager = new nodeB.sessions.InMemorySessionManager();
    await manager.set("session-blocked-user", makeUser(), inOneHour(), { issuedAtMs });
    expect(await manager.get("session-blocked-user")).toBeNull();
  });

  it("negative: blocking user-1 leaves user-2 sessions valid on node B", async () => {
    // Only one user's marker is published — the peer must keep user-2 valid.
    await revocationPublish.publishUserRevocation("user-1", "tenant-alpha");

    const nodeB = loadNodeB();
    const issuedAtMs = Date.now() - 60_000;
    const manager = new nodeB.sessions.InMemorySessionManager();
    await manager.set(
      "session-other-user",
      makeUser({ _id: "user-2" as DatabaseId }),
      inOneHour(),
      { issuedAtMs },
    );
    expect(await manager.get("session-other-user")).not.toBeNull();
  });

  it("re-activating a tenant publishes no marker (only a lockout does)", async () => {
    const { dbAdapter } = makeTenantAdapter();

    // Priming a node B session accepted before the toggle is not the point here:
    // the assertion is that a status flip back to "active" must NOT revoke.
    await toggleTenantStatus({ tenantId: "tenant-alpha", status: "suspended" }, dbAdapter);
    const lockedEpoch = await revocationPublish.getDistributedRevocationEpoch(
      "tenant",
      "tenant-alpha",
    );
    expect(lockedEpoch).toBeGreaterThan(0);

    // Re-activate: the tenant marker must not be overwritten with a new epoch.
    cache.store.clear();
    await toggleTenantStatus({ tenantId: "tenant-alpha", status: "active" }, dbAdapter);
    expect(cache.store.has("tenant-alpha:auth:revoke:tenant:tenant-alpha")).toBe(false);

    // The session path stays valid for a session issued before the reactivation.
    const nodeB = loadNodeB();
    const issuedAtMs = Date.now() - 60_000;
    const manager = new nodeB.sessions.InMemorySessionManager();
    await manager.set("session-reactivated", makeUser(), inOneHour(), { issuedAtMs });
    expect(await manager.get("session-reactivated")).not.toBeNull();
  });

  it("deleting a tenant publishes the tenant marker and node B refuses its sessions", async () => {
    const { TenantService } = await import("@src/services/core/tenant-service");
    const service = new TenantService();

    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: { deletedCount: 0 } });
    const tenantsDelete = vi.fn().mockResolvedValue({ success: true });
    const adapter = {
      crud: { deleteMany },
      system: { tenants: { delete: tenantsDelete, getById: vi.fn(), update: vi.fn() } },
    } as unknown as IDBAdapter;

    const issuedAtMs = Date.now() - 60_000;
    const nodeB = loadNodeB();
    const manager = new nodeB.sessions.InMemorySessionManager();
    await manager.set("session-deleted-tenant", makeUser(), inOneHour(), { issuedAtMs });
    expect(await manager.get("session-deleted-tenant")).not.toBeNull();

    await service.deleteTenant("tenant-alpha", adapter);

    expect(deleteMany).toHaveBeenCalled();
    expect(tenantsDelete).toHaveBeenCalledWith("tenant-alpha");
    expect(cache.store.has("tenant-alpha:auth:revoke:tenant:tenant-alpha")).toBe(true);

    const nodeBAfter = loadNodeB();
    const managerAfter = new nodeBAfter.sessions.InMemorySessionManager();
    await managerAfter.set("session-deleted-tenant-after", makeUser(), inOneHour(), { issuedAtMs });
    expect(await managerAfter.get("session-deleted-tenant-after")).toBeNull();
  });

  it("a role/permission change via SDK updateRoles makes node B refuse warm sessions (global scope)", async () => {
    // Drive the real product path: AuthNamespace.updateRoles() clears the local
    // turbo-auth cache for ALL sessions (a role change can affect any user) and
    // must publish the GLOBAL marker so a peer node drops its warm contexts too.
    const { AuthNamespace } = await import("@src/services/sdk/namespaces/auth-namespace");

    const issuedAtMs = Date.now() - 60_000;
    // Node B accepted a session before the role change (and its warm permission
    // context / LRU snapshot must not survive the change).
    const nodeB = loadNodeB();
    const managerB = new nodeB.sessions.InMemorySessionManager();
    await managerB.set("session-role-change", makeUser(), inOneHour(), { issuedAtMs });
    expect(await managerB.get("session-role-change")).not.toBeNull();

    const auth = {
      getAllRoles: vi
        .fn()
        .mockResolvedValue([
          { _id: "role_to_update", name: "Existing Role", permissions: ["read"] },
        ]),
      updateRole: vi.fn().mockResolvedValue({ success: true }),
      createRole: vi.fn().mockResolvedValue({ _id: "role_new" }),
      deleteRole: vi.fn().mockResolvedValue({ success: true }),
    };
    const namespace = new AuthNamespace({} as never);
    (namespace as unknown as { getAuth: () => Promise<unknown> }).getAuth = vi.fn(async () => auth);
    (namespace as unknown as { validateRoles: () => Promise<unknown> }).validateRoles = vi
      .fn()
      .mockResolvedValue({ isValid: true });

    const result = await namespace.updateRoles(
      [{ _id: "role_to_update" as never, name: "Updated Role", permissions: ["read", "write"] }],
      { user: { _id: "admin_123", email: "admin@svelty.org", role: "admin" }, tenantId: null },
    );
    expect(result.success).toBe(true);

    // The global marker landed in the DEFAULT namespace (readable from any tenant).
    expect(cache.store.has("default:auth:revoke:global")).toBe(true);
    expect(cache.store.get("default:auth:revoke:global")?.value).toBeGreaterThan(0);
    // A role change is global — it must not be recorded as a tenant-only marker.
    expect(cache.store.has("tenant-alpha:auth:revoke:tenant:tenant-alpha")).toBe(false);

    // Node B's in-process epoch is empty (it never saw the role change)...
    const nodeBAfter = loadNodeB();
    expect(nodeBAfter.epoch.isSessionRevoked(issuedAtMs, "user-1", "tenant-alpha")).toBe(false);
    // ...but the global marker refuses the warm session it held.
    expect(
      await revocationPublish.isDistributedSessionRevoked("user-1", issuedAtMs, "tenant-alpha"),
    ).toBe(true);
    const managerAfter = new nodeBAfter.sessions.InMemorySessionManager();
    await managerAfter.set("session-role-change-after", makeUser(), inOneHour(), { issuedAtMs });
    expect(await managerAfter.get("session-role-change-after")).toBeNull();
  });

  it("global revocation also refuses a session in an unrelated tenant (no tenant scoping)", async () => {
    // A global marker is system-wide: a session in tenant-beta must be refused
    // just like one in tenant-alpha after a global revocation.
    const nodeB = loadNodeB();
    const issuedAtMs = Date.now() - 60_000;
    const managerB = new nodeB.sessions.InMemorySessionManager();
    await managerB.set(
      "session-beta",
      makeUser({ _id: "user-9" as DatabaseId, tenantId: "tenant-beta" as DatabaseId }),
      inOneHour(),
      { issuedAtMs },
    );
    expect(await managerB.get("session-beta")).not.toBeNull();

    await revocationPublish.publishGlobalRevocation();

    const nodeBAfter = loadNodeB();
    const manager = new nodeBAfter.sessions.InMemorySessionManager();
    await manager.set(
      "session-beta-after",
      makeUser({ _id: "user-9" as DatabaseId, tenantId: "tenant-beta" as DatabaseId }),
      inOneHour(),
      { issuedAtMs },
    );
    expect(await manager.get("session-beta-after")).toBeNull();
  });

  it("bounds global-scope peer staleness: memo may pass inside the window, marker wins after it", async () => {
    const issuedAtMs = Date.now() - 60_000;

    // Separate module graph = separate node (its own memo map; shared cache).
    const nodeA = await import("@src/databases/auth/revocation-publish.server");
    vi.resetModules();
    const peer = await import("@src/databases/auth/revocation-publish.server");
    expect(peer).not.toBe(nodeA);

    // Node B reads once with no global marker → memo holds "0" for 5 s.
    expect(await peer.getDistributedRevocationEpoch("global")).toBe(0);

    // Node A publishes a global revocation (the updateRoles path above calls this).
    await nodeA.publishGlobalRevocation();

    // Inside the memo window node B may still serve the memoised 0 (stale ok).
    advanceMs(1_000);
    expect(await peer.isDistributedSessionRevoked("user-1", issuedAtMs, "tenant-alpha")).toBe(
      false,
    );

    // After the window the global marker is read and the session is refused.
    advanceMs(MEMO_WINDOW_MS);
    expect(await peer.isDistributedSessionRevoked("user-1", issuedAtMs, "tenant-alpha")).toBe(true);
  });

  it("re-priming the memo on the publishing node makes global revocation immediate", async () => {
    // The updating node drops its own memo entries, so it never serves a stale ok.
    // Prime the global memo with a "no marker" read.
    expect(await revocationPublish.getDistributedRevocationEpoch("global")).toBe(0);
    expect(cache.get).toHaveBeenCalled();

    await revocationPublish.publishGlobalRevocation();
    expect(await revocationPublish.getDistributedRevocationEpoch("global")).toBeGreaterThan(0);
    const epoch = await revocationPublish.getDistributedRevocationEpoch("global");
    expect(
      await revocationPublish.isDistributedSessionRevoked("user-1", epoch - 1_000, "tenant-alpha"),
    ).toBe(true);
  });

  it("a failing global publish does not fail the role change (fail-open)", async () => {
    // A cache write outage must not block an authorized role change — the
    // publish is wrapped in try/catch and only logged. The catch is only
    // reachable when the publish module itself rejects (publish swallows cache
    // errors), so drive it with a throwing module mock.
    vi.resetModules();
    const publishMock = vi.fn(async () => {
      throw new Error("cache down");
    });
    vi.doMock("@src/databases/auth/revocation-publish.server", () => ({
      publishGlobalRevocation: publishMock,
      publishTenantRevocation: vi.fn(async () => 1),
      publishUserRevocation: vi.fn(async () => 1),
      getDistributedRevocationEpoch: vi.fn(async () => 0),
      isDistributedSessionRevoked: vi.fn(async () => false),
      isDistributedSessionRevokedSync: vi.fn(() => false),
      registerTurboCacheEvictHooks: vi.fn(),
    }));
    const { AuthNamespace } = await import("@src/services/sdk/namespaces/auth-namespace");

    const auth = {
      getAllRoles: vi
        .fn()
        .mockResolvedValue([{ _id: "role_x", name: "Existing Role", permissions: ["read"] }]),
      updateRole: vi.fn().mockResolvedValue({ success: true }),
      createRole: vi.fn().mockResolvedValue({ _id: "role_new" }),
      deleteRole: vi.fn().mockResolvedValue({ success: true }),
    };
    const namespace = new AuthNamespace({} as never);
    (namespace as unknown as { getAuth: () => Promise<unknown> }).getAuth = vi.fn(async () => auth);
    (namespace as unknown as { validateRoles: () => Promise<unknown> }).validateRoles = vi
      .fn()
      .mockResolvedValue({ isValid: true });

    const result = await namespace.updateRoles(
      [{ _id: "role_x" as never, name: "Updated Role", permissions: ["read", "write"] }],
      { user: { _id: "admin_123", email: "admin@svelty.org", role: "admin" }, tenantId: null },
    );

    expect(publishMock).toHaveBeenCalled();
    expect(result.success).toBe(true);
    vi.doUnmock("@src/databases/auth/revocation-publish.server");
    vi.resetModules();
  });

  it("a failing marker write does not fail the tenant delete (fail-open)", async () => {
    const { TenantService } = await import("@src/services/core/tenant-service");
    const service = new TenantService();

    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: { deletedCount: 0 } });
    const tenantsDelete = vi.fn().mockResolvedValue({ success: true });
    const adapter = {
      crud: { deleteMany },
      system: { tenants: { delete: tenantsDelete, getById: vi.fn(), update: vi.fn() } },
    } as unknown as IDBAdapter;

    // The cache write throws: the DB cascade is already committed and the
    // delete must still resolve. The marker is best-effort (logged, not fatal).
    const originalSet = cache.set.getMockImplementation();
    cache.set.mockImplementationOnce(async () => {
      throw new Error("cache down");
    });
    try {
      await expect(service.deleteTenant("tenant-alpha", adapter)).resolves.toBeUndefined();
      expect(cache.store.has("tenant-alpha:auth:revoke:tenant:tenant-alpha")).toBe(false);
    } finally {
      if (originalSet) cache.set.mockImplementation(originalSet);
    }
  });
});
