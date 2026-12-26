/**
 * @file tests/unit/services/auth-namespace-coverage.test.ts
 * @description Behavioural tests for AuthNamespace session invalidation
 * (revocation publish, active-session cache/store purge, turbo-auth eviction)
 * and the USER_NOT_FOUND envelope mapping.
 *
 * Features:
 * - publishes revocation before deletion with tenant or null
 * - enumerates active sessions, purges session cache + store, skips empty ids
 * - tenantless calls use the branded auth-bootstrap system scope
 * - tolerates publish, enumeration, turbo-cache, and store failures
 * - maps a missing user to USER_NOT_FOUND with statusCode 404
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import { hasTenantBypass, isSystemTenantScope } from "@src/databases/system-tenant-scope";

const h = vi.hoisted(() => {
  const sessionStore = { delete: vi.fn(async (_id: string) => {}) };
  return {
    sessionStore,
    invalidateSessionCache: vi.fn(),
    invalidateUserSessionCaches: vi.fn(),
    invalidateTurboAuthForUser: vi.fn(),
    clearTurboAuthCache: vi.fn(),
    publishUserRevocation: vi.fn(async () => 1),
    publishGlobalRevocation: vi.fn(async () => 1),
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn(() => null),
  getPublicSettingSync: vi.fn(() => undefined),
  getPrivateSetting: vi.fn(async () => null),
  getPublicSetting: vi.fn(async () => null),
}));

vi.mock("@src/databases/auth/authorization-cache", () => ({
  invalidateRolesCache: vi.fn(),
}));

vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateSessionCache: h.invalidateSessionCache,
  invalidateUserSessionCaches: h.invalidateUserSessionCaches,
}));

vi.mock("@src/databases/auth/turbo-auth-cache", () => ({
  invalidateTurboAuthForUser: h.invalidateTurboAuthForUser,
  clearTurboAuthCache: h.clearTurboAuthCache,
}));

vi.mock("@src/databases/auth/sso-session", () => ({
  deleteSsoSessionMetadata: vi.fn(),
}));

vi.mock("@utils/server/layout-caches.server", () => ({
  invalidateLayoutUserCache: vi.fn(async () => undefined),
}));

vi.mock("@src/databases/auth/session-manager", () => ({
  getDefaultSessionStore: () => h.sessionStore,
  getDefaultSessionManager: () => h.sessionStore,
}));

vi.mock("@src/databases/auth/revocation-publish.server", () => ({
  publishUserRevocation: h.publishUserRevocation,
  publishGlobalRevocation: h.publishGlobalRevocation,
}));

import { AuthNamespace } from "@src/services/sdk/namespaces/auth-namespace";

function createNamespace(overrides: Record<string, unknown> = {}) {
  const auth = {
    getActiveSessions: vi.fn(async () => ({ success: true, data: [] })),
    invalidateAllUserSessions: vi.fn(async () => ({ success: true, data: { deletedCount: 2 } })),
    getUserById: vi.fn(async () => ({
      success: true,
      data: { _id: "user-1", email: "user@test.dev" },
    })),
    ...overrides,
  };
  const ns = new AuthNamespace({ auth } as unknown as IDBAdapter);
  return { auth, ns };
}

describe("AuthNamespace.invalidateAllUserSessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.sessionStore.delete.mockReset();
    h.sessionStore.delete.mockResolvedValue(undefined);
    h.invalidateSessionCache.mockReset();
    h.invalidateTurboAuthForUser.mockReset();
    h.publishUserRevocation.mockReset();
    h.publishUserRevocation.mockResolvedValue(1);
  });

  it("publishes revocation, purges caches and the session store, then deletes DB sessions", async () => {
    const { auth, ns } = createNamespace({
      getActiveSessions: vi.fn(async () => ({
        success: true,
        data: [{ _id: "sess-1" }, { _id: "sess-2" }, { _id: "" }, {}],
      })),
    });

    const result = await ns.invalidateAllUserSessions("user-1", {
      tenantId: "tenant-1" as DatabaseId,
    });

    expect(result).toEqual({ success: true, data: { deletedCount: 2 } });
    expect(h.publishUserRevocation).toHaveBeenCalledWith("user-1", "tenant-1");
    expect(auth.getActiveSessions).toHaveBeenCalledWith("user-1", { tenantId: "tenant-1" });
    expect(h.invalidateSessionCache).toHaveBeenCalledTimes(2);
    expect(h.invalidateSessionCache).toHaveBeenCalledWith("sess-1", "tenant-1");
    expect(h.invalidateSessionCache).toHaveBeenCalledWith("sess-2", "tenant-1");
    expect(h.sessionStore.delete).toHaveBeenCalledTimes(2);
    expect(h.sessionStore.delete).toHaveBeenCalledWith("sess-1");
    expect(h.sessionStore.delete).toHaveBeenCalledWith("sess-2");
    expect(h.invalidateTurboAuthForUser).toHaveBeenCalledWith("user-1");
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledWith("user-1", {
      tenantId: "tenant-1",
    });
  });

  it("awaits the revocation publish before deleting DB sessions", async () => {
    let release!: (value: number) => void;
    const publishGate = new Promise<number>((resolve) => {
      release = resolve;
    });
    h.publishUserRevocation.mockReturnValueOnce(publishGate);

    const { auth, ns } = createNamespace();
    const pending = ns.invalidateAllUserSessions("user-1", {
      tenantId: "tenant-1" as DatabaseId,
    });

    await vi.waitFor(() => expect(h.publishUserRevocation).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();
    // A fire-and-forget publish would already have reached the DB delete here.
    expect(auth.invalidateAllUserSessions).not.toHaveBeenCalled();

    release(1);
    await pending;
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledTimes(1);
  });

  it("uses the auth-bootstrap system scope and a null tenant for tenantless calls", async () => {
    const { auth, ns } = createNamespace();

    await ns.invalidateAllUserSessions("user-1");

    expect(h.publishUserRevocation).toHaveBeenCalledWith("user-1", null);
    expect(auth.getActiveSessions).toHaveBeenCalledTimes(1);
    const [, options] = auth.getActiveSessions.mock.calls[0] as unknown as [
      string,
      { tenantId?: unknown; systemScope?: unknown },
    ];
    expect(options.tenantId).toBeUndefined();
    expect(isSystemTenantScope(options.systemScope)).toBe(true);
    expect(hasTenantBypass(options)).toBe(true);
    expect(options.systemScope).toEqual(
      expect.objectContaining({ kind: "system", reason: "auth-bootstrap" }),
    );
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledWith("user-1", {
      tenantId: undefined,
    });
  });

  it("skips session cache/store deletion when there are no active sessions", async () => {
    const { auth, ns } = createNamespace();

    await ns.invalidateAllUserSessions("user-1", { tenantId: "tenant-1" as DatabaseId });

    expect(h.invalidateSessionCache).not.toHaveBeenCalled();
    expect(h.sessionStore.delete).not.toHaveBeenCalled();
    expect(h.invalidateTurboAuthForUser).toHaveBeenCalledWith("user-1");
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledTimes(1);
  });

  it("tolerates a revocation publish failure and still purges sessions", async () => {
    const { auth, ns } = createNamespace({
      getActiveSessions: vi.fn(async () => ({
        success: true,
        data: [{ _id: "sess-1" }],
      })),
    });
    h.publishUserRevocation.mockRejectedValueOnce(new Error("cache unavailable"));

    await ns.invalidateAllUserSessions("user-1", { tenantId: "tenant-1" as DatabaseId });

    expect(h.invalidateSessionCache).toHaveBeenCalledWith("sess-1", "tenant-1");
    expect(h.sessionStore.delete).toHaveBeenCalledWith("sess-1");
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledTimes(1);
  });

  it("tolerates an active-session enumeration failure", async () => {
    const { auth, ns } = createNamespace({
      getActiveSessions: vi.fn(async () => {
        throw new Error("session lookup failed");
      }),
    });

    await ns.invalidateAllUserSessions("user-1", { tenantId: "tenant-1" as DatabaseId });

    expect(h.invalidateSessionCache).not.toHaveBeenCalled();
    expect(h.sessionStore.delete).not.toHaveBeenCalled();
    expect(h.invalidateTurboAuthForUser).toHaveBeenCalledWith("user-1");
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledTimes(1);
  });

  it("tolerates turbo invalidation throws and session store delete rejects", async () => {
    const { auth, ns } = createNamespace({
      getActiveSessions: vi.fn(async () => ({
        success: true,
        data: [{ _id: "sess-1" }, { _id: "sess-2" }],
      })),
    });
    h.invalidateTurboAuthForUser.mockImplementationOnce(() => {
      throw new Error("turbo cache failed");
    });
    h.sessionStore.delete.mockRejectedValueOnce(new Error("store delete failed"));

    await expect(
      ns.invalidateAllUserSessions("user-1", { tenantId: "tenant-1" as DatabaseId }),
    ).resolves.toEqual({ success: true, data: { deletedCount: 2 } });

    expect(h.invalidateSessionCache).toHaveBeenCalledTimes(2);
    expect(h.sessionStore.delete).toHaveBeenCalledTimes(2);
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledTimes(1);
  });
});

describe("AuthNamespace.getUserById — not found envelope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("maps a missing user to USER_NOT_FOUND with statusCode 404", async () => {
    const { auth, ns } = createNamespace({
      getUserById: vi.fn(async () => ({ success: true, data: null })),
    });

    const result = await ns.getUserById("missing-user", {
      tenantId: "tenant-1" as DatabaseId,
    });

    expect(result).toEqual({
      success: false,
      message: "User not found",
      error: {
        code: "USER_NOT_FOUND",
        message: "User not found",
        statusCode: 404,
      },
    });
    expect(auth.getUserById).toHaveBeenCalledWith("missing-user", { tenantId: "tenant-1" });
  });

  it("maps an adapter failure to USER_NOT_FOUND as well", async () => {
    const { ns } = createNamespace({
      getUserById: vi.fn(async () => ({ success: false, message: "db error" })),
    });
    const result = await ns.getUserById("user-1");

    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected a failure envelope");
    expect(result.error).toEqual(
      expect.objectContaining({ code: "USER_NOT_FOUND", statusCode: 404 }),
    );
  });
});
