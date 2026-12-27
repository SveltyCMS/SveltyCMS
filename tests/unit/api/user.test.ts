/**
 * @file tests/unit/api/user.test.ts
 * @description Unit tests for user management endpoints — invoked directly through
 * `handleAuthUserRoutes` (no catch-all dispatcher import).
 *
 * Uses the shared `invokeHandler`/`expectHandler` (tests/unit/utils/api-handler-invoke.ts)
 * which wraps a namespace handler with the same AppError → Response conversion the
 * dispatcher uses (`apiHandler`). Covers list, PUT attributes, batch delete, auth
 * rejection, privilege-escalation stripping, account creation, and session management.
 *
 * Dispatcher-enforced gates (unauthenticated list 401, non-admin account-creation 403)
 * live in `dispatcher-security-matrix.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockUser, createDbAdapterStub } from "../utils/mock-factories";
import { invokeHandler, expectHandler } from "../utils/api-handler-invoke";
import { hashPassword } from "@utils/security/crypto";
import { cacheService } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";

const dbAdapter = createDbAdapterStub();

const { mockPrivateSettings } = vi.hoisted(() => ({
  mockPrivateSettings: new Map<string, unknown>(),
}));

// Ensure batch paths have the methods LocalCMS.auth.batchAction calls
(dbAdapter as any).auth.deleteUsers = vi.fn().mockResolvedValue({
  success: true,
  data: { deletedCount: 1 },
});
(dbAdapter as any).auth.blockUsers = vi.fn().mockResolvedValue({
  success: true,
  data: { modifiedCount: 1 },
});
(dbAdapter as any).auth.unblockUsers = vi.fn().mockResolvedValue({
  success: true,
  data: { modifiedCount: 1 },
});
(dbAdapter as any).auth.batchAction = vi.fn().mockResolvedValue({
  success: true,
  data: { modifiedCount: 1 },
});

vi.mock("@src/databases/db", () => {
  return {
    dbAdapter,
    getDbInitPromise: vi.fn().mockResolvedValue(undefined),
    getDb: vi.fn().mockReturnValue(dbAdapter),
    isDbConnected: vi.fn().mockReturnValue(true),
    getAuth: vi.fn().mockReturnValue(dbAdapter.auth),
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => mockPrivateSettings.get(key)),
  getPublicSettingSync: vi.fn(() => true),
}));

// Do NOT mock apiHandler — need AppError → HTTP Response conversion.
// The auth handler graph statically imports `@src/databases/db`, so it must be
// loaded lazily here: `dbAdapter` is initialized above, and the `vi.mock` factory
// for `@src/databases/db` captures it by reference.
const { handleAuthUserRoutes } = await import("@src/routes/api/[...path]/handlers/auth");

const adminUser = createMockUser({ _id: "u1", role: "admin", isAdmin: true } as any);
const editorUser = createMockUser({
  _id: "u2",
  role: "editor",
  isAdmin: false,
  email: "editor@test.com",
} as any);

const adminRoles = [
  {
    _id: "admin",
    name: "Administrator",
    isAdmin: true,
    permissions: ["user:read", "user:update", "api:user"],
  },
];

describe("User API Unit Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (dbAdapter as any).auth.deleteUsers = vi.fn().mockResolvedValue({
      success: true,
      data: { deletedCount: 1 },
    });
    (dbAdapter as any).auth.blockUsers = vi.fn().mockResolvedValue({
      success: true,
      data: { modifiedCount: 1 },
    });
    (dbAdapter as any).auth.unblockUsers = vi.fn().mockResolvedValue({
      success: true,
      data: { modifiedCount: 1 },
    });
  });

  it("should list users (GET)", async () => {
    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "GET",
      path: "user",
      user: adminUser,
      tenantId: "t1",
      roles: adminRoles,
      dbAdapter,
      bypass: true,
    });
    const result = await response.json();
    expect(response.status).toBe(200);
    expect(result.success).toBe(true);
    expect(result.data).toBeDefined();
    expect(Array.isArray(result.data)).toBe(true);
  });

  it("should update user attributes via PUT (matches page + integration)", async () => {
    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "PUT",
      path: "user/update-user-attributes",
      body: {
        user_id: "u1",
        newUserData: { username: "NewName" },
      },
      user: adminUser,
      tenantId: "t1",
      roles: adminRoles,
      dbAdapter,
      bypass: true,
    });
    const result = await response.json();
    expect(response.status).toBe(200);
    expect(result.success).toBe(true);
  });

  it("should also accept PATCH for update-user-attributes (compat)", async () => {
    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "PATCH",
      path: "user/update-user-attributes",
      body: {
        user_id: "u1",
        newUserData: { username: "Patched" },
      },
      user: adminUser,
      tenantId: "t1",
      roles: adminRoles,
      dbAdapter,
      bypass: true,
    });
    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
  });

  it("should reject unauthenticated attribute update", async () => {
    await expectHandler(
      handleAuthUserRoutes,
      {
        method: "PUT",
        path: "user/update-user-attributes",
        body: { user_id: "self", newUserData: { username: "x" } },
        user: null,
        tenantId: "t1",
        roles: [],
        dbAdapter,
        bypass: false,
      },
      401,
    );
  });

  it("should batch delete users via POST /user/batch", async () => {
    (dbAdapter as any).auth.getUserById = vi.fn().mockResolvedValue({
      success: true,
      data: editorUser,
    });
    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "POST",
      path: "user/batch",
      body: { userIds: ["u2"], action: "delete" },
      user: adminUser,
      tenantId: "t1",
      roles: adminRoles,
      dbAdapter,
      bypass: true,
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.success).toBe(true);
  });

  it("should reject batch with empty userIds", async () => {
    await expectHandler(
      handleAuthUserRoutes,
      {
        method: "POST",
        path: "user/batch",
        body: { userIds: [], action: "delete" },
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        bypass: true,
      },
      400,
    );
  });

  it("non-admin editor may still hit self attribute update path", async () => {
    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "PUT",
      path: "user/update-user-attributes",
      body: {
        user_id: "self",
        newUserData: { username: "EditorSelf" },
      },
      user: editorUser,
      tenantId: "t1",
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["user:read"],
        },
      ],
      dbAdapter,
      bypass: true,
    });
    expect(response.status).toBe(200);
  });

  it("rejects editor POST /user/update-roles even with user:write", async () => {
    await expectHandler(
      handleAuthUserRoutes,
      {
        method: "POST",
        path: "user/update-roles",
        body: [{ _id: "admin", name: "Administrator", isAdmin: true, permissions: [] }],
        user: editorUser,
        tenantId: "t1",
        roles: [
          {
            _id: "editor",
            name: "Editor",
            isAdmin: false,
            permissions: ["user:read", "user:write"],
          },
        ],
        dbAdapter,
        bypass: false,
      },
      403,
    );
  });

  it("strips role/isAdmin from non-admin self updates (privilege escalation defense)", async () => {
    const updateSpy = vi.fn().mockResolvedValue({
      success: true,
      data: { ...editorUser, username: "guest" },
    });
    (dbAdapter as any).auth.updateUserAttributes = updateSpy;

    const guestUser = createMockUser({
      _id: "guest-1",
      role: "user",
      isAdmin: false,
      email: "guest@test.com",
    } as any);

    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "POST",
      path: "user/update-user-attributes",
      body: {
        user_id: "guest-1",
        role: "admin",
        isAdmin: true,
        username: "still-guest",
      },
      user: guestUser,
      tenantId: "t1",
      roles: [
        {
          _id: "user",
          name: "User",
          isAdmin: false,
          permissions: [],
        },
      ],
      dbAdapter,
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(updateSpy).toHaveBeenCalled();
    const [, attrs] = updateSpy.mock.calls[0];
    expect(attrs).not.toHaveProperty("role");
    expect(attrs).not.toHaveProperty("isAdmin");
    expect(attrs.username).toBe("still-guest");
  });

  it("rejects non-admin updating another user", async () => {
    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "POST",
      path: "user/update-user-attributes",
      body: {
        user_id: "u1",
        newUserData: { username: "hijack" },
      },
      user: editorUser,
      tenantId: "t1",
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["user:read"],
        },
      ],
      dbAdapter,
      bypass: true,
    });
    expect(response.status).toBe(403);
  });

  it("rejects an email fallback that resolves into another tenant (409 EMAIL_IN_USE)", async () => {
    const updateSpy = vi.fn().mockResolvedValue({
      success: false,
      message: "User not found",
    });
    (dbAdapter as any).auth.updateUserAttributes = updateSpy;
    (dbAdapter as any).auth.getUserByEmail = vi.fn().mockResolvedValue({
      success: true,
      data: {
        _id: "user-b",
        email: "shared@test.com",
        tenantId: "t2",
        role: "admin",
        isAdmin: true,
      },
    });

    const caller = createMockUser({
      _id: "user-a",
      email: "shared@test.com",
      role: "admin",
      isAdmin: true,
    } as any);

    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "PUT",
      path: "user/update-user-attributes",
      body: { user_id: "user-a", newUserData: { username: "x" } },
      user: caller,
      tenantId: "t1",
      roles: adminRoles,
      dbAdapter,
      bypass: true,
    });

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("EMAIL_IN_USE");
    // The foreign user is never written to.
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it("resolves a stale self id by email within the same tenant", async () => {
    const caller = createMockUser({
      _id: "user-a",
      email: "shared@test.com",
      role: "admin",
      isAdmin: true,
    } as any);
    const updateSpy = vi
      .fn()
      .mockResolvedValueOnce({ success: false, message: "User not found" })
      .mockResolvedValue({ success: true, data: { ...caller, _id: "user-a2", username: "x" } });
    (dbAdapter as any).auth.updateUserAttributes = updateSpy;
    (dbAdapter as any).auth.getUserByEmail = vi.fn().mockResolvedValue({
      success: true,
      data: {
        _id: "user-a2",
        email: "shared@test.com",
        tenantId: "t1",
        role: "admin",
        isAdmin: true,
      },
    });

    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "PUT",
      path: "user/update-user-attributes",
      body: { user_id: "user-a", newUserData: { username: "x" } },
      user: caller,
      tenantId: "t1",
      roles: adminRoles,
      dbAdapter,
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(updateSpy).toHaveBeenLastCalledWith(
      "user-a2",
      expect.objectContaining({ username: "x" }),
      expect.objectContaining({ tenantId: "t1" }),
    );
  });

  it("keeps the existing conflict response for a same-tenant duplicate email", async () => {
    const updateSpy = vi.fn().mockResolvedValue({
      success: false,
      message: "User with email dup@test.com already exists",
    });
    const emailSpy = vi.fn();
    (dbAdapter as any).auth.updateUserAttributes = updateSpy;
    (dbAdapter as any).auth.getUserByEmail = emailSpy;

    const caller = createMockUser({
      _id: "user-a",
      email: "caller@test.com",
      role: "admin",
      isAdmin: true,
    } as any);

    // H1: a self-service email change now needs a fresh password proof, otherwise
    // the request is rejected with 403 before the duplicate-email check runs.
    mockPrivateSettings.set("JWT_SECRET_KEY", "test-jwt-secret");
    const authCrypto = await import("node:crypto");
    const authExp = Date.now() + 5 * 60 * 1000;
    const authSig = authCrypto
      .createHmac("sha256", "test-jwt-secret")
      .update(`user-a:sess-a:${authExp}`)
      .digest("base64url");

    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "PUT",
      path: "user/update-user-attributes",
      body: {
        user_id: "user-a",
        newUserData: { email: "dup@test.com" },
      },
      user: caller,
      tenantId: "t1",
      roles: adminRoles,
      dbAdapter,
      bypass: true,
      headers: { "x-reauth-token": `${authExp}:${authSig}` },
      locals: { session_id: "sess-a" } as any,
    });

    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain("already exists");
    // A conflict is not a "not found" fallback case.
    expect(emailSpy).not.toHaveBeenCalled();
  });

  it("strips role/isAdmin on PUT /user/:id self (alternate escalate path)", async () => {
    const updateSpy = vi.fn().mockResolvedValue({
      success: true,
      data: { ...editorUser, username: "editor" },
    });
    (dbAdapter as any).auth.updateUserAttributes = updateSpy;

    const response = await invokeHandler(handleAuthUserRoutes, {
      method: "PUT",
      path: "user/u2",
      body: { role: "admin", isAdmin: true, username: "still-editor" },
      user: editorUser,
      tenantId: "t1",
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["user:read"],
        },
      ],
      dbAdapter,
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(updateSpy).toHaveBeenCalled();
    const [, attrs, opts] = updateSpy.mock.calls[0];
    expect(attrs).not.toHaveProperty("role");
    expect(attrs).not.toHaveProperty("isAdmin");
    expect(attrs.username).toBe("still-editor");
    expect(opts?.allowPrivilegeEscalation).toBeFalsy();
  });

  describe("POST /user account-creation gate (privilege-escalation regression)", () => {
    it("allows admin POST /user and forwards the requested role", async () => {
      const createSpy = vi.fn().mockResolvedValue({
        success: true,
        data: { _id: "created-2", email: "fresh@test.com", role: "editor" },
      });
      (dbAdapter as any).auth.createUser = createSpy;

      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "POST",
        path: "user",
        body: {
          email: "fresh@test.com",
          password: "ValidPass1!",
          username: "fresh",
          role: "editor",
        },
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        bypass: false,
      });

      expect(response.status).toBe(201);
      const result = await response.json();
      expect(result.success).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0][0]).toMatchObject({
        email: "fresh@test.com",
        role: "editor",
      });
    });

    it("strips role/isAdmin/roles/permissions for a non-admin user manager", async () => {
      const createSpy = vi.fn().mockResolvedValue({
        success: true,
        data: { _id: "created-3", email: "managed@test.com", role: "user" },
      });
      (dbAdapter as any).auth.createUser = createSpy;

      const managerUser = createMockUser({
        _id: "manager-1",
        role: "user_manager",
        isAdmin: false,
        email: "manager@test.com",
      } as any);

      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "POST",
        path: "user",
        body: {
          email: "managed@test.com",
          password: "ValidPass1!",
          username: "managed",
          role: "admin",
          isAdmin: true,
          roles: ["admin"],
          permissions: ["user:write", "system:admin"],
        },
        user: managerUser,
        tenantId: "t1",
        roles: [
          {
            _id: "user_manager",
            name: "User Manager",
            isAdmin: false,
            permissions: ["user:read", "user:write"],
          },
        ],
        dbAdapter,
        bypass: false,
      });

      expect(response.status).toBe(201);
      expect(createSpy).toHaveBeenCalledTimes(1);
      const [attrs] = createSpy.mock.calls[0];
      expect(attrs).not.toHaveProperty("role");
      expect(attrs).not.toHaveProperty("isAdmin");
      expect(attrs).not.toHaveProperty("roles");
      expect(attrs).not.toHaveProperty("permissions");
      expect(attrs.email).toBe("managed@test.com");
      expect(attrs.username).toBe("managed");
    });
  });

  describe("Session management (sessions API)", () => {
    beforeEach(() => {
      mockPrivateSettings.clear();
      (dbAdapter as any).auth.deleteSession = vi.fn().mockResolvedValue({ success: true });
      (dbAdapter as any).auth.getSessionTokenData = vi.fn().mockResolvedValue({
        success: true,
        data: { _id: "sess-other", user_id: adminUser._id, tenantId: "t1" },
      });
      (dbAdapter as any).auth.getActiveSessions = vi.fn().mockResolvedValue({
        success: true,
        data: [
          {
            _id: "sess-other",
            user_id: "u2",
            userAgent: "UA-Chrome/Windows",
            rotated: false,
          },
        ],
      });
    });

    it("POST user/sessions/reauth verifies against a fresh DB read (credential-free cache safe)", async () => {
      // Session-cache snapshots carry no password hash — reauth must fetch the
      // fresh user from the DB before verifying.
      (dbAdapter as any).auth.getUserById = vi.fn().mockResolvedValue({
        success: true,
        data: { ...adminUser, password: await hashPassword("ValidPass1!") },
      });
      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "POST",
        path: "user/sessions/reauth",
        body: { password: "ValidPass1!" },
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        locals: { session_id: "sess-current" } as any,
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.data.token).toBeDefined();
      expect(result.data.expiresIn).toBe(300);
      expect(cacheService.set).toHaveBeenCalledWith(
        "session-surface:sess-current",
        { ip: "127.0.0.1", userAgent: null },
        24 * 3600,
        "t1",
        CacheCategory.SESSION,
      );
    });

    it("POST user/sessions/reauth rejects a wrong password (403)", async () => {
      (dbAdapter as any).auth.getUserById = vi.fn().mockResolvedValue({
        success: true,
        data: { ...adminUser, password: await hashPassword("ValidPass1!") },
      });
      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "POST",
        path: "user/sessions/reauth",
        body: { password: "WrongPass1!" },
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        locals: { session_id: "sess-current" } as any,
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("INVALID_PASSWORD");
    });

    it("POST user/sessions/reauth requires a password (400)", async () => {
      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "POST",
        path: "user/sessions/reauth",
        body: {},
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        locals: { session_id: "sess-current" } as any,
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("PASSWORD_REQUIRED");
    });

    it("cross-session revoke requires a re-auth token (403 REAUTH_REQUIRED)", async () => {
      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "DELETE",
        path: "user/sessions/sess-other",
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        locals: { session_id: "sess-current" } as any,
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("REAUTH_REQUIRED");
      expect((dbAdapter as any).auth.deleteSession).not.toHaveBeenCalled();
    });

    it("cross-session revoke succeeds with a valid re-auth token", async () => {
      mockPrivateSettings.set("JWT_SECRET_KEY", "test-jwt-secret");
      const crypto = await import("node:crypto");
      const exp = Date.now() + 5 * 60 * 1000;
      const sig = crypto
        .createHmac("sha256", "test-jwt-secret")
        .update(`u1:sess-current:${exp}`)
        .digest("base64url");

      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "DELETE",
        path: "user/sessions/sess-other",
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        headers: { "x-reauth-token": `${exp}:${sig}` },
        locals: { session_id: "sess-current" } as any,
      });
      expect(response.status).toBe(200);
      expect((dbAdapter as any).auth.deleteSession).toHaveBeenCalledWith("sess-other");
    });

    it("admin session console lists another user's sessions", async () => {
      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "GET",
        path: "user/sessions?admin=1&userId=u2",
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        locals: { session_id: "sess-current" } as any,
      });
      expect(response.status).toBe(200);
      expect((dbAdapter as any).auth.getActiveSessions).toHaveBeenCalledWith(
        "u2",
        expect.anything(),
      );
    });

    it("GET user/sessions returns the dual envelope and marks exactly one current session", async () => {
      (dbAdapter as any).auth.getActiveSessions = vi.fn().mockResolvedValue({
        success: true,
        data: [
          { _id: "sess-current", user_id: "u1", rotated: false, userAgent: "UA-current" },
          { _id: "sess-other", user_id: "u1", rotated: false, userAgent: "UA-other" },
          { _id: "sess-rotated", user_id: "u1", rotated: true },
        ],
      });

      const response = await invokeHandler(handleAuthUserRoutes, {
        method: "GET",
        path: "user/sessions",
        user: adminUser,
        tenantId: "t1",
        roles: adminRoles,
        dbAdapter,
        // The E2E bug: turbo/auth fast paths must carry this through.
        locals: { session_id: "sess-current" } as any,
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);
      // Both clients must work: the E2E reads `sessions`, the admin modal reads `data`.
      expect(body.sessions).toHaveLength(2);
      expect(body.data).toEqual(body.sessions);
      // Soft-rotated sessions stay hidden, and only one row is current.
      expect(body.sessions.some((s: { _id: string }) => s._id === "sess-rotated")).toBe(false);
      const current = body.sessions.filter((s: { isCurrent: boolean }) => s.isCurrent);
      expect(current).toHaveLength(1);
      expect(current[0]._id).toBe("sess-current");
    });
  });
});
