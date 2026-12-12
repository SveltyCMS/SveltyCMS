/**
 * @file tests/unit/security/tenant-admin-system-role-escalation.test.ts
 * @description
 * Regression + model tests for multi-tenant administrator authority.
 *
 * ## Model under test
 * - A MASTER (system) administrator is a server-owned claim: `isAdmin` true,
 *   NO tenant binding, and a `role`/`roleIds` reference to an installed GLOBAL
 *   role row with `isAdmin: true`. The literal role string in a user document
 *   never grants it.
 * - TENANT admins are admin users bound to a tenant. They manage users inside
 *   their tenant but cannot grant master authority, mint reserved roles, or use
 *   the `?tenantId=` / GraphQL tenant override.
 * - Unknown claim (missing role row/roles not hydrated) fails closed.
 *
 * These tests fail before the fix: the tenant admin's `role: "super-admin"`
 * create/promote succeeded and granted the cross-tenant override.
 */

import { describe, it, expect, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { Role, User } from "@src/databases/auth/types";
import {
  evaluateSystemAdmin,
  isMasterOnlyRoleIdentifier,
  isReservedRoleIdentifier,
  isSystemAdmin,
  recordSystemAdminAudit,
  roleRowsGrantAdmin,
} from "@src/databases/auth/system-admin";
import { logger } from "@utils/logger";
import { handleCreateUser } from "@src/routes/api/[...path]/handlers/auth-users";
import { applyUserAttributeUpdate } from "@utils/server/user-attribute-update.server";
import { AuthNamespace } from "@src/services/sdk/namespaces/auth-namespace";
import { auditLogService } from "@src/services/security/audit-service";
import {
  EDITOR_ROLE as editorRole,
  GLOBAL_ADMIN_ROLE as globalAdminRole,
  SYSTEM_ADMIN_ROLES as roleSet,
  TENANT_ADMIN_ROLE as tenantAdminRole,
  createMockMasterAdmin,
} from "../utils/mock-factories/system-admin";

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { log: vi.fn(async () => {}) },
  AuditEventType: {
    PRIVILEGE_ESCALATION: "privilege_escalation",
    SYSTEM_ADMIN_OVERRIDE: "system_admin_override",
    SYSTEM_ADMIN_GRANT: "system_admin_grant",
  },
}));

const tenantAdminA1 = {
  _id: "user-tenant-admin-a1",
  email: "ta1@example.com",
  role: "admin",
  isAdmin: true,
  tenantId: "tenant-a",
};
const tenantAdminA2 = {
  _id: "user-tenant-admin-a2",
  email: "ta2@example.com",
  role: "admin",
  isAdmin: true,
  tenantId: "tenant-a",
};
const masterAdmin = createMockMasterAdmin({
  _id: "user-master",
  email: "master@example.com",
});

function makeEvent(
  body: unknown,
  user: Record<string, unknown> | User,
  extraLocals: Record<string, unknown> = {},
  path = "/api/user/create-user",
): RequestEvent {
  return {
    request: new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    locals: { user, roles: roleSet, ...extraLocals },
    url: new URL(`http://localhost${path}`),
    params: {},
    cookies: { get: () => undefined },
    getClientAddress: () => "127.0.0.1",
    fetch: vi.fn(),
    platform: undefined,
    route: { id: "/api/[...path]" },
    setHeaders: vi.fn(),
    isDataRequest: false,
    isSubRequest: false,
  } as unknown as RequestEvent;
}

function makeCms() {
  return {
    auth: {
      createUser: vi.fn(async (payload: Record<string, unknown>) => ({
        success: true,
        data: { _id: "user-new", ...payload },
      })),
      updateUserAttributes: vi.fn(async (id: string, updates: Record<string, unknown>) => ({
        success: true,
        data: { _id: id, ...updates },
      })),
      getUserById: vi.fn(),
      getActiveSessions: vi.fn(async () => ({ success: true, data: [] })),
    },
  } as never;
}

describe("master authority is a server-owned claim", () => {
  it("accepts a tenantless admin whose role row is a global admin role", () => {
    // This is the shape setup creates in a single-tenant install.
    expect(evaluateSystemAdmin(masterAdmin, roleSet)).toEqual({
      isSystemAdmin: true,
      reason: "master",
    });
  });

  it("rejects every other shape, including a tenant-bound 'super-admin' string", () => {
    const forged = { _id: "u-forged", role: "super-admin", isAdmin: true, tenantId: "tenant-a" };
    expect(isSystemAdmin(forged, roleSet)).toBe(false);
    expect(evaluateSystemAdmin(forged, roleSet).reason).toBe("tenant-bound");

    // A display name is not a reference: only role row ids count, so a user
    // whose `role` is a name that happens to be "super-admin" resolves nothing.
    expect(
      isSystemAdmin({ ...masterAdmin, role: "super-admin" }, [
        { _id: "role-legacy", name: "super-admin", isAdmin: true, tenantId: null } as never,
      ]),
    ).toBe(false);
    expect(
      evaluateSystemAdmin({ ...masterAdmin, role: "super-admin" }, [
        { _id: "role-legacy", name: "super-admin", isAdmin: true, tenantId: null } as never,
      ]).reason,
    ).toBe("role-unresolved");

    // A global non-admin role row is not a claim.
    expect(isSystemAdmin({ ...masterAdmin, role: "editor" }, roleSet)).toBe(false);
    // A tenant-owned admin row is not a claim even for a tenantless user.
    expect(isSystemAdmin({ ...masterAdmin, role: "role-tenant-admin" }, roleSet)).toBe(false);
    // Missing role set / missing role row fails closed.
    expect(evaluateSystemAdmin(masterAdmin, undefined).reason).toBe("roles-unavailable");
    expect(evaluateSystemAdmin(masterAdmin, [editorRole]).reason).toBe("role-unresolved");
    // Admin flag is part of the claim.
    expect(isSystemAdmin({ ...masterAdmin, isAdmin: false }, roleSet)).toBe(false);
  });

  it("documents setup's two shapes: tenantless bootstrap = master, tenant-scoped = tenant admin", () => {
    // setup.server.ts does not create the first user inside a tenant unless a
    // multi-tenant preset resolved one (`effectiveTenantId`). Both shapes are
    // asserted here so the behaviour is pinned rather than assumed.
    expect(evaluateSystemAdmin(masterAdmin, roleSet).isSystemAdmin).toBe(true);
    expect(
      evaluateSystemAdmin({ ...masterAdmin, tenantId: "tenant-primary" }, roleSet).isSystemAdmin,
    ).toBe(false);
  });

  it("reserves the full identifier set, trimmed and case-insensitive", () => {
    for (const name of ["admin", "super-admin", "owner", "system", "master"]) {
      expect(isReservedRoleIdentifier(`  ${name.toUpperCase()} `)).toBe(true);
      expect(isReservedRoleIdentifier({ _id: name })).toBe(true);
    }
    expect(isReservedRoleIdentifier("editor")).toBe(false);
    // `admin` is the bootstrap/delegation role; it is not a master-only marker.
    expect(isMasterOnlyRoleIdentifier("admin")).toBe(false);
    expect(isMasterOnlyRoleIdentifier(" Super-Admin ")).toBe(true);
  });
});

describe("POST /api/user/create-user", () => {
  it("rejects a tenant admin creating a super-admin user", async () => {
    const cms = makeCms();

    await expect(
      handleCreateUser(
        makeEvent(
          { email: "new@example.com", password: "Str0ng!Passw0rd", role: "super-admin" },
          tenantAdminA1,
        ),
        cms,
        "tenant-a" as never,
      ),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN_SYSTEM_ROLE" });

    expect((cms as any).auth.createUser).not.toHaveBeenCalled();
  });

  it("audits a blocked master-authority grant (actor, actor tenant, target tenant, path, result)", async () => {
    const cms = makeCms();
    vi.mocked(auditLogService.log).mockClear();

    await expect(
      handleCreateUser(
        makeEvent(
          { email: "new@example.com", password: "Str0ng!Passw0rd", role: "super-admin" },
          tenantAdminA1,
        ),
        cms,
        "tenant-a" as never,
      ),
    ).rejects.toMatchObject({ status: 403 });

    expect(auditLogService.log).toHaveBeenCalledWith(
      "System administrator authority granted",
      expect.objectContaining({ id: "user-tenant-admin-a1", role: "admin" }),
      expect.objectContaining({ type: "tenant", id: "tenant-a" }),
      "system_admin_grant",
      "high",
      expect.objectContaining({
        actorTenantId: "tenant-a",
        targetTenantId: "tenant-a",
        path: "/api/user/create-user",
        result: "failure",
      }),
      "tenant-a",
      "failure",
    );
  });

  it("rejects the marker smuggled through roleIds, case and whitespace included", async () => {
    const cms = makeCms();

    await expect(
      handleCreateUser(
        makeEvent(
          {
            email: "new@example.com",
            password: "Str0ng!Passw0rd",
            role: "editor",
            roleIds: ["editor", "  MASTER "],
          },
          tenantAdminA1,
        ),
        cms,
        "tenant-a" as never,
      ),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN_SYSTEM_ROLE" });

    expect((cms as any).auth.createUser).not.toHaveBeenCalled();
  });

  it("lets two admins in the same tenant both manage that tenant's users", async () => {
    const cms = makeCms();

    for (const actor of [tenantAdminA1, tenantAdminA2]) {
      const response = (await handleCreateUser(
        makeEvent(
          { email: `${actor._id}@example.com`, password: "Str0ng!Passw0rd", role: "editor" },
          actor,
        ),
        cms,
        "tenant-a" as never,
      )) as unknown as Response;
      expect(response.status).toBe(201);
    }

    expect((cms as any).auth.createUser).toHaveBeenCalledTimes(2);
    for (const call of (cms as any).auth.createUser.mock.calls) {
      expect(call[1]).toEqual({ tenantId: "tenant-a" });
    }
  });

  it("still lets a master admin create a master user", async () => {
    const cms = makeCms();

    const response = (await handleCreateUser(
      makeEvent(
        { email: "root@example.com", password: "Str0ng!Passw0rd", role: "admin", isAdmin: true },
        masterAdmin,
      ),
      cms,
      null as never,
    )) as unknown as Response;

    expect(response.status).toBe(201);
    expect((cms as any).auth.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ role: "admin", isAdmin: true }),
      { tenantId: null },
    );
  });

  it("resolves a missing role catalog from the DB for a tenantless admin", async () => {
    const cms = makeCms();

    const response = (await handleCreateUser(
      makeEvent(
        { email: "db-roles@example.com", password: "Str0ng!Passw0rd", role: "admin" },
        masterAdmin,
        { roles: [] },
      ),
      cms,
      null as never,
    )) as unknown as Response;

    expect(response.status).toBe(201);
    expect((cms as any).auth.createUser).toHaveBeenCalled();
  });

  it("fails closed for a tenantless admin whose claim cannot be resolved", async () => {
    const cms = makeCms();
    // The handler now resolves a missing catalog from the DB; make that read
    // fail so the claim really is unresolvable.
    const { getDb } = await import("@src/databases/db");
    const db = getDb() as {
      auth?: { getAllRoles?: (...args: never[]) => Promise<unknown> };
    } | null;
    if (db?.auth?.getAllRoles) {
      vi.spyOn(db.auth, "getAllRoles").mockRejectedValueOnce(new Error("role catalog unavailable"));
    }

    await expect(
      handleCreateUser(
        makeEvent(
          { email: "ghost@example.com", password: "Str0ng!Passw0rd", role: "editor" },
          masterAdmin,
          { roles: [] },
        ),
        cms,
        null as never,
      ),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN_SYSTEM_SCOPE" });

    expect((cms as any).auth.createUser).not.toHaveBeenCalled();
  });
});

describe("user attribute update (promotion)", () => {
  const promotionRoles = [
    globalAdminRole,
    editorRole,
    { _id: "super-admin", name: "super-admin", isAdmin: true, tenantId: null } as unknown as Role,
    tenantAdminRole,
  ];

  it("rejects a tenant admin promoting a user to super-admin", async () => {
    const cms = makeCms();

    await expect(
      applyUserAttributeUpdate(
        makeEvent(
          { user_id: "user-target", role: "super-admin" },
          tenantAdminA1,
          { roles: promotionRoles },
          "/api/user/update-user-attributes",
        ),
        cms,
        "tenant-a" as never,
        { user_id: "user-target", role: "super-admin" },
      ),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN_SYSTEM_ROLE" });

    expect((cms as any).auth.updateUserAttributes).not.toHaveBeenCalled();
  });

  it("still lets a master admin assign the marker", async () => {
    const cms = makeCms();

    const result = await applyUserAttributeUpdate(
      makeEvent(
        { user_id: "user-target", role: "super-admin" },
        masterAdmin,
        { roles: promotionRoles },
        "/api/user/update-user-attributes",
      ),
      cms,
      null as never,
      { user_id: "user-target", role: "super-admin" },
    );

    expect(result).toMatchObject({ _id: "user-target" });
    expect((cms as any).auth.updateUserAttributes).toHaveBeenCalledTimes(1);
  });

  it("allows a tenant admin to promote within the tenant's own admin role", async () => {
    const cms = makeCms();

    const result = await applyUserAttributeUpdate(
      makeEvent(
        { user_id: "user-target", role: "role-tenant-admin" },
        tenantAdminA1,
        { roles: promotionRoles },
        "/api/user/update-user-attributes",
      ),
      cms,
      "tenant-a" as never,
      { user_id: "user-target", role: "role-tenant-admin" },
    );

    expect(result).toMatchObject({ _id: "user-target" });
    expect((cms as any).auth.updateUserAttributes).toHaveBeenCalledTimes(1);
  });
});

describe("role catalog writes", () => {
  it("rejects a tenant admin creating a role with a reserved id/name", async () => {
    const auth = {
      // The global built-ins are visible to every tenant and echoed on save.
      getAllRoles: vi.fn(async () => [globalAdminRole, editorRole]),
    };
    const namespace = new AuthNamespace({ auth } as never);

    const result = await namespace.updateRoles(
      [
        { _id: "admin", name: "Administrator", isAdmin: true, permissions: [] },
        { _id: "super-admin", name: "super-admin", isAdmin: true, permissions: [] },
      ] as never,
      { user: tenantAdminA1 as unknown as User, tenantId: "tenant-a" as never },
    );

    expect(result.success).toBe(false);
    expect(result).toMatchObject({ error: { code: "FORBIDDEN_SYSTEM_ROLE" } });
  });

  it("rejects a tenant admin renaming an existing role onto a reserved name", async () => {
    const existing = {
      _id: "custom-role",
      name: "Content Auditor",
      isAdmin: false,
      permissions: [],
      tenantId: "tenant-a",
    } as unknown as Role;
    const auth = { getAllRoles: vi.fn(async () => [globalAdminRole, existing]) };
    const namespace = new AuthNamespace({ auth } as never);

    const result = await namespace.updateRoles(
      [globalAdminRole, { ...existing, name: " System " }] as never,
      { user: tenantAdminA1 as unknown as User, tenantId: "tenant-a" as never },
    );

    expect(result.success).toBe(false);
    expect(result).toMatchObject({ error: { code: "FORBIDDEN_SYSTEM_ROLE" } });
  });
});

describe("system-admin decision edges", () => {
  it("fails closed when there is no user", () => {
    expect(evaluateSystemAdmin(null, roleSet)).toEqual({ isSystemAdmin: false, reason: "no-user" });
    expect(evaluateSystemAdmin(undefined, roleSet)).toEqual({
      isSystemAdmin: false,
      reason: "no-user",
    });
  });

  it("treats non-string, non-object role values as unmatched", () => {
    expect(isReservedRoleIdentifier(42)).toBe(false);
    expect(isReservedRoleIdentifier(null)).toBe(false);
  });

  it("grants no role-row admin when the catalog or the reference set is empty", () => {
    expect(roleRowsGrantAdmin(["admin"], undefined)).toBe(false);
    expect(roleRowsGrantAdmin([], roleSet)).toBe(false);
    expect(roleRowsGrantAdmin(["   "], roleSet)).toBe(false);
  });

  it("never throws when the audit sink is unavailable", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.mocked(auditLogService.log).mockRejectedValueOnce(new Error("audit sink down"));
    try {
      await expect(
        recordSystemAdminAudit({
          action: "cross_tenant_access",
          result: "failure",
          actor: masterAdmin,
          targetTenantId: "tenant-b",
          path: "/api/collections",
        }),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("system-admin role-row scope portability", () => {
  it("treats the MongoDB global tenant sentinel as global scope", () => {
    // MongoDB persists system role rows with tenantId "global" while SQL
    // adapters use null; both are the global layer.
    const mongoGlobalAdmin = { ...globalAdminRole, tenantId: "global" } as Role;

    expect(evaluateSystemAdmin(masterAdmin, [mongoGlobalAdmin])).toEqual({
      isSystemAdmin: true,
      reason: "master",
    });
    expect(roleRowsGrantAdmin(["admin"], [mongoGlobalAdmin], "tenant-a")).toBe(true);
  });

  it("still refuses a tenant-owned admin row", () => {
    const tenantOwned = { ...globalAdminRole, tenantId: "tenant-b" } as Role;
    expect(evaluateSystemAdmin(masterAdmin, [tenantOwned]).isSystemAdmin).toBe(false);
    expect(roleRowsGrantAdmin(["admin"], [tenantOwned], "tenant-a")).toBe(false);
  });
});
