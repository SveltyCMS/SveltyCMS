/**
 * @file tests/unit/api/gdpr.test.ts
 * @description Unit tests for POST /api/gdpr export, anonymize, and erase (self-service).
 *
 * Features:
 * - Verifies GDPR export, anonymize, and erase handler paths and DB adapter calls
 * - Verifies self-erase invalidates the caller's cached session
 * - Verifies unauthenticated 401 and invalid action 400 rejections
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockUser, createDbAdapterStub } from "../utils/mock-factories";
import { invokeHandler, expectHandler } from "../utils/api-handler-invoke";
import { handleGdprRoutes } from "@src/routes/api/[...path]/handlers/auth-users";

const sessionCacheMocks = vi.hoisted(() => ({
  invalidateSessionCache: vi.fn(),
}));

vi.mock("@src/databases/auth/session-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/session-cache")>();
  return {
    ...actual,
    invalidateSessionCache: sessionCacheMocks.invalidateSessionCache,
  };
});

const baseStub = createDbAdapterStub();
const dbAdapter = {
  ...baseStub,
  auth: {
    ...baseStub.auth,
    getUserById: vi.fn().mockResolvedValue({
      success: true,
      data: {
        _id: "u1",
        email: "admin@test.com",
        username: "admin",
      },
    }),
    updateUserAttributes: vi.fn().mockResolvedValue({
      success: true,
      data: {},
    }),
    deleteUserAndSessions: vi.fn().mockResolvedValue({
      success: true,
      data: { deletedUser: true },
    }),
    deleteUser: vi.fn().mockResolvedValue({
      success: true,
    }),
  },
};

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return dbAdapter;
  },
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
  getDb: vi.fn(() => dbAdapter),
  isDbConnected: vi.fn().mockReturnValue(true),
  getAuth: vi.fn(() => dbAdapter.auth),
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: {
    getLogs: vi.fn().mockResolvedValue([]),
    queryLogs: vi.fn().mockResolvedValue({ success: true, data: [] }),
    log: vi.fn().mockResolvedValue(undefined),
  },
  AuditEventType: { DATA_EXPORT: "DATA_EXPORT", DATA_DELETION: "DATA_DELETION" },
}));

const adminUser = createMockUser({
  _id: "u1",
  role: "admin",
  isAdmin: true,
  email: "admin@test.com",
} as any);

describe("GDPR API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exports user data for authenticated self", async () => {
    const response = await invokeHandler(handleGdprRoutes, {
      method: "POST",
      path: "gdpr",
      body: { action: "export", userId: "u1" },
      user: adminUser,
      tenantId: "t1",
      bypass: true,
      dbAdapter,
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data || body).toBeTruthy();
  });

  it("anonymizes user", async () => {
    const response = await invokeHandler(handleGdprRoutes, {
      method: "POST",
      path: "gdpr",
      body: { action: "anonymize", userId: "u1", reason: "test" },
      user: adminUser,
      tenantId: "t1",
      bypass: true,
      dbAdapter,
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(dbAdapter.auth.updateUserAttributes).toHaveBeenCalled();
  });

  it("erases user", async () => {
    const response = await invokeHandler(handleGdprRoutes, {
      method: "POST",
      path: "gdpr",
      body: { action: "erase", userId: "u1", reason: "test erase" },
      user: adminUser,
      tenantId: "t1",
      bypass: true,
      dbAdapter,
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data?.erased).toBe(true);
    expect(dbAdapter.auth.deleteUserAndSessions).toHaveBeenCalledWith("u1", { tenantId: "t1" });
    expect(dbAdapter.crud.deleteMany).toHaveBeenCalledWith(
      "auth_sessions",
      { user_id: "u1" },
      { tenantId: "t1" },
    );
    expect(dbAdapter.crud.deleteMany).toHaveBeenCalledWith(
      "auth_tokens",
      { user_id: "u1" },
      { tenantId: "t1" },
    );
    expect(dbAdapter.crud.delete).toHaveBeenCalledWith("auth_users", "u1", {
      permanent: true,
      tenantId: "t1",
    });
    expect(dbAdapter.auth.deleteUser).toHaveBeenCalledWith("u1", { tenantId: "t1" });
  });

  it("invalidates the caller's session cache on self-erase", async () => {
    const response = await invokeHandler(handleGdprRoutes, {
      method: "POST",
      path: "gdpr",
      body: { action: "erase", userId: "u1", reason: "self erase" },
      user: adminUser,
      tenantId: "t1",
      bypass: true,
      dbAdapter,
      locals: { session_id: "sess-self-1" },
    });

    expect(response.status).toBe(200);
    expect(sessionCacheMocks.invalidateSessionCache).toHaveBeenCalledWith("sess-self-1", "t1");
  });

  it("does not invalidate the caller's session when erasing another user", async () => {
    const response = await invokeHandler(handleGdprRoutes, {
      method: "POST",
      path: "gdpr",
      body: { action: "erase", userId: "u2", reason: "admin erase" },
      user: adminUser,
      tenantId: "t1",
      bypass: true,
      dbAdapter,
      locals: { session_id: "sess-admin-1" },
    });

    expect(response.status).toBe(200);
    expect(sessionCacheMocks.invalidateSessionCache).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated", async () => {
    await expectHandler(
      handleGdprRoutes,
      {
        method: "POST",
        path: "gdpr",
        body: { action: "export", userId: "u1" },
        user: null,
        tenantId: "t1",
        bypass: false,
        dbAdapter,
      },
      [401],
    );
  });

  it("rejects unknown action", async () => {
    await expectHandler(
      handleGdprRoutes,
      {
        method: "POST",
        path: "gdpr",
        body: { action: "explode", userId: "u1" },
        user: adminUser,
        tenantId: "t1",
        bypass: true,
        dbAdapter,
      },
      [400],
    );
  });
});
