/**
 * @file tests/unit/databases/role-permissions-reconcile.test.ts
 * @description Regression guard for the built-in role permission upgrade.
 *
 * `seedRoles()` is idempotent, so permission fixes in `default-roles.ts` never
 * reach existing installs. The reconciler upgrades only roles whose stored
 * permission set is still the exact pre-fix default — a customised role must
 * never be overwritten. Tenant-scoped roles (UUID ids) match by display name.
 */

import { describe, it, expect, vi } from "vitest";
import {
  ensureBuiltinRoleSet,
  reconcileBuiltinRolePermissions,
} from "@src/databases/auth/role-permissions-reconcile";
import { defaultRoles } from "@src/databases/auth/default-roles";
import { getAllPermissions } from "@src/databases/auth/permissions";
import { logger } from "@utils/logger";
import type { Role } from "@src/databases/auth/types";

const LEGACY_EDITOR = [
  "collections:read",
  "collections:read_drafts",
  "collections:update",
  "collections:create",
  "content:editor",
  "content:read_drafts",
  "content:images",
  "system:dashboard",
  "api:systemInfo",
  "api:collections",
  "api:user",
  "api:userActivity",
  "api:media",
  "user:manage",
];

const LEGACY_DEVELOPER = [
  "system:dashboard",
  "api:graphql",
  "api:collections",
  "api:export",
  "api:systemInfo",
  "api:user",
  "api:userActivity",
  "api:media",
  "api:widgets",
  "api:send-mail",
  "collections:read",
  "collections:update",
  "collections:create",
  "content:builder",
  "config:collectionbuilder",
  "config:widgetManagement",
  "config:adminArea",
  "config:settings",
  "user:manage",
  "user.create",
];

function role(id: string, name: string, permissions: string[]): Role {
  return { _id: id, name, permissions, isAdmin: false } as unknown as Role;
}

function createAuth(roles: Role[]) {
  return {
    getAllRoles: vi.fn(async () => roles),
    updateRole: vi.fn(async () => ({ success: true, data: {} })),
  } as unknown as {
    getAllRoles: ReturnType<typeof vi.fn>;
    updateRole: ReturnType<typeof vi.fn>;
  };
}

function mediaPermissionsOf(id: string): string[] {
  const defaults = defaultRoles.find((r) => String(r._id) === id)?.permissions ?? [];
  return defaults.filter((p) => p.startsWith("media:"));
}

describe("reconcileBuiltinRolePermissions", () => {
  it("upgrades pristine developer and editor roles with the media capabilities", async () => {
    const auth = createAuth([
      role("developer", "Developer", [...LEGACY_DEVELOPER]),
      role("editor", "Editor", [...LEGACY_EDITOR]),
      role("admin", "Administrator", []),
      role("guest", "Guest", ["media:read"]),
    ]);

    const result = await reconcileBuiltinRolePermissions(auth as never);

    expect(result.updated.sort()).toEqual(["developer", "editor"]);
    expect(auth.updateRole).toHaveBeenCalledTimes(2);

    for (const id of ["developer", "editor"]) {
      const call = auth.updateRole.mock.calls.find(([roleId]) => String(roleId) === id);
      expect(call, `${id} should be upgraded`).toBeTruthy();
      const permissions = ((call?.[1] ?? {}) as { permissions?: string[] }).permissions ?? [];
      expect(permissions).toEqual(
        expect.arrayContaining(["media:read", "media:write", "media:delete"]),
      );
      expect(permissions).toEqual(expect.arrayContaining(mediaPermissionsOf(id)));
    }
  });

  it("never overwrites a customised role", async () => {
    const customisedEditor = [...LEGACY_EDITOR, "config:settings"]; // admin added a grant
    const trimmedDeveloper = LEGACY_DEVELOPER.filter((p) => p !== "user.create"); // admin revoked one
    const auth = createAuth([
      role("editor", "Editor", customisedEditor),
      role("developer", "Developer", trimmedDeveloper),
    ]);

    const result = await reconcileBuiltinRolePermissions(auth as never);

    expect(result.updated).toEqual([]);
    expect(auth.updateRole).not.toHaveBeenCalled();
  });

  it("is idempotent — the newly upgraded set no longer matches the legacy set", async () => {
    const upgradedEditor = [...LEGACY_EDITOR, "media:read", "media:write", "media:delete"];
    const auth = createAuth([role("editor", "Editor", upgradedEditor)]);

    const result = await reconcileBuiltinRolePermissions(auth as never);

    expect(result.updated).toEqual([]);
    expect(auth.updateRole).not.toHaveBeenCalled();
  });

  it("upgrades an editor seeded with the shipped media/ai:use default (retest m6)", async () => {
    // The SHIPPED previous default (LEGACY_BUILTIN_ROLE_PERMISSION_SETS.editor[1]):
    // media capabilities + ai:use, still carrying `user:manage`, no workflow or
    // Design System grants. Only an explicit historical set may be upgraded.
    const shippedPreviousEditor = [
      "collections:read",
      "collections:read_drafts",
      "collections:update",
      "collections:create",
      "content:editor",
      "content:read_drafts",
      "content:images",
      "system:dashboard",
      "api:systemInfo",
      "api:collections",
      "api:user",
      "api:userActivity",
      "api:media",
      "media:read",
      "media:write",
      "media:delete",
      "user:manage",
      "ai:use",
    ];
    const auth = createAuth([role("editor", "Editor", [...shippedPreviousEditor])]);

    const result = await reconcileBuiltinRolePermissions(auth as never);

    expect(result.updated).toEqual(["editor"]);
    const call = auth.updateRole.mock.calls.find(([roleId]) => String(roleId) === "editor");
    const permissions = ((call?.[1] ?? {}) as { permissions?: string[] }).permissions ?? [];
    expect(permissions).toContain("config:themeManagement");
  });

  it("re-grants nothing an admin removed from the CURRENT default", async () => {
    // Each set below is the current default minus one late grant — i.e. exactly
    // what the built-in role looks like after an admin revoked that grant in
    // Access Management. Deriving "pristine" sets from the current default made
    // boot put the grant back; only an explicit historical set may be upgraded.
    const current = (id: string) =>
      defaultRoles.find((entry) => String(entry._id) === id)?.permissions ?? [];

    const revokedEditorDelete = current("editor").filter((p) => p !== "content:delete");
    const revokedEditorTransition = current("editor").filter((p) => p !== "workflow:transition");
    const revokedDeveloperPublish = current("developer").filter((p) => p !== "content:publish");

    // Guard the fixture itself: these must really be current-minus-one.
    expect(revokedEditorDelete).not.toContain("content:delete");
    expect(revokedEditorTransition).not.toContain("workflow:transition");
    expect(revokedDeveloperPublish).not.toContain("content:publish");

    const auth = createAuth([
      role("editor", "Editor", revokedEditorDelete),
      role("developer", "Developer", revokedDeveloperPublish),
    ]);
    expect((await reconcileBuiltinRolePermissions(auth as never)).updated).toEqual([]);

    const auth2 = createAuth([role("editor", "Editor", revokedEditorTransition)]);
    expect((await reconcileBuiltinRolePermissions(auth2 as never)).updated).toEqual([]);

    expect(auth.updateRole).not.toHaveBeenCalled();
    expect(auth2.updateRole).not.toHaveBeenCalled();
  });

  it("is a no-op when the adapter has no role API", async () => {
    await expect(reconcileBuiltinRolePermissions(null)).resolves.toEqual({ updated: [] });
    await expect(reconcileBuiltinRolePermissions({} as never)).resolves.toEqual({ updated: [] });
  });

  it("swallows an update failure and continues with the next role", async () => {
    const auth = createAuth([
      role("editor", "Editor", [...LEGACY_EDITOR]),
      role("developer", "Developer", [...LEGACY_DEVELOPER]),
    ]);
    auth.updateRole
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce({ success: true, data: {} });

    const result = await reconcileBuiltinRolePermissions(auth as never);

    // Editor threw (skipped), developer still upgraded.
    expect(result.updated).toEqual(["developer"]);
  });

  it("upgrades a tenant-scoped role matched by its display name", async () => {
    // Tenant seeds use a UUID instead of the stable built-in id.
    const auth = createAuth([
      role("01a14973-c22b-7348-a065-5cd446bf229f", "Editor", [...LEGACY_EDITOR]),
    ]);

    const result = await reconcileBuiltinRolePermissions(auth as never);

    expect(result.updated).toEqual(["editor"]);
  });
});

/**
 * Boot reconciliation: an installation upgraded from a build released before
 * `reviewer`/`guest` existed never received them, so `requiredRole: reviewer`
 * was unsatisfiable forever. Boot must create/repair the full catalog instead.
 */
describe("ensureBuiltinRoleSet", () => {
  type MutationResult = { success: boolean; data?: unknown; error?: { message?: string } };

  const catalogIds = defaultRoles.map((entry) => String(entry._id)).sort();

  function grantsOf(id: string): string[] {
    return defaultRoles.find((entry) => String(entry._id) === id)?.permissions ?? [];
  }

  function ensureAuth(roles: Role[]) {
    return {
      getAllRoles: vi.fn<(tenant: unknown) => Promise<Role[]>>(async () => roles),
      createRole: vi.fn<(created: Role) => Promise<MutationResult>>(async () => ({
        success: true,
        data: {},
      })),
      updateRole: vi.fn<(id: unknown, patch: Partial<Role>) => Promise<MutationResult>>(
        async () => ({ success: true, data: {} }),
      ),
    };
  }

  it("creates every catalog role that is missing and reports a complete set", async () => {
    const auth = ensureAuth([role("admin", "Administrator", ["system:dashboard"])]);

    const result = await ensureBuiltinRoleSet(auth as never);

    expect(result.catalog).toBe(defaultRoles.length);
    expect(result.presentBefore).toBe(1);
    expect(result.created.sort()).toEqual(catalogIds.filter((id) => id !== "admin"));
    expect(result.repaired).toEqual([]);
    expect(result.complete).toBe(true);
    expect(auth.createRole).toHaveBeenCalledTimes(defaultRoles.length - 1);

    // A created role ships WITH its catalog grants — never an empty (zero-mask) role.
    const reviewerCall = auth.createRole.mock.calls.find(
      ([created]) => String(created._id) === "reviewer",
    );
    expect(reviewerCall).toBeTruthy();
    expect(reviewerCall?.[0].permissions).toEqual(grantsOf("reviewer"));
  });

  it("repairs an existing role whose grants were emptied and never touches a customised role", async () => {
    const auth = ensureAuth([
      role("admin", "Administrator", ["system:dashboard"]),
      role("developer", "Developer", [...grantsOf("developer")]),
      role("editor", "Editor", []), // emptied → zero mask for every editor session
      role("reviewer", "Reviewer", [...grantsOf("reviewer")]),
      role("guest", "Guest", ["media:read"]), // admin customised it
    ]);

    const result = await ensureBuiltinRoleSet(auth as never);

    expect(result.presentBefore).toBe(defaultRoles.length);
    expect(result.created).toEqual([]);
    expect(result.repaired).toEqual(["editor"]);
    expect(result.complete).toBe(true);

    expect(auth.updateRole).toHaveBeenCalledTimes(1);
    const [roleId, patch] = auth.updateRole.mock.calls[0];
    expect(String(roleId)).toBe("editor");
    expect(patch.permissions).toEqual(grantsOf("editor"));
  });

  it("matches an existing role by display name so a tenant-scoped id is not duplicated", async () => {
    const auth = ensureAuth([
      role("f1d2c3b4-0000-4000-8000-000000000001", "  Administrator ", ["system:dashboard"]),
      role("f1d2c3b4-0000-4000-8000-000000000002", "DEVELOPER", [...grantsOf("developer")]),
      role("f1d2c3b4-0000-4000-8000-000000000003", "Editor", [...grantsOf("editor")]),
      role("f1d2c3b4-0000-4000-8000-000000000004", "Reviewer", [...grantsOf("reviewer")]),
      role("f1d2c3b4-0000-4000-8000-000000000005", "Guest", [...grantsOf("guest")]),
    ]);

    const result = await ensureBuiltinRoleSet(auth as never);

    expect(result.presentBefore).toBe(defaultRoles.length);
    expect(result.created).toEqual([]);
    expect(result.complete).toBe(true);
    expect(auth.createRole).not.toHaveBeenCalled();
  });

  it("gives an admin catalog role every permission id", async () => {
    const auth = ensureAuth([]);

    await ensureBuiltinRoleSet(auth as never);

    const adminCall = auth.createRole.mock.calls.find(
      ([created]) => String(created._id) === "admin",
    );
    expect(adminCall).toBeTruthy();
    expect(adminCall?.[0].permissions).toEqual(
      getAllPermissions().map((permission) => permission._id),
    );
  });

  it("is a no-op result when the adapter cannot enumerate and create roles", async () => {
    const emptyResult = {
      catalog: defaultRoles.length,
      presentBefore: 0,
      created: [],
      repaired: [],
      complete: false,
    };

    await expect(ensureBuiltinRoleSet(null)).resolves.toEqual(emptyResult);
    await expect(ensureBuiltinRoleSet(undefined)).resolves.toEqual(emptyResult);
    await expect(ensureBuiltinRoleSet({} as never)).resolves.toEqual(emptyResult);
    await expect(
      ensureBuiltinRoleSet({ getAllRoles: vi.fn(async () => []) } as never),
    ).resolves.toEqual(emptyResult);
    await expect(
      ensureBuiltinRoleSet({ createRole: vi.fn(async () => ({ success: true })) } as never),
    ).resolves.toEqual(emptyResult);
    await expect(
      ensureBuiltinRoleSet({ getAllRoles: vi.fn(async () => null), createRole: vi.fn() } as never),
    ).resolves.toEqual(emptyResult);
  });

  it("keeps going when a create is rejected, reports the duplicate distinctly, and stays incomplete", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const auth = ensureAuth([]);
    auth.createRole
      .mockResolvedValueOnce({ success: false, error: { message: "insert rejected" } })
      .mockRejectedValueOnce(new Error("E11000 duplicate key error"))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce({ success: true, data: {} })
      .mockResolvedValueOnce({ success: true, data: {} });

    const result = await ensureBuiltinRoleSet(auth as never);

    expect(result.created).toEqual(["reviewer", "guest"]);
    expect(result.complete).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not create built-in role "admin": insert rejected'),
    );
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("already exists, skipping"));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Creation failed for built-in role "editor"'),
      expect.any(Error),
    );

    warn.mockRestore();
    debug.mockRestore();
  });

  it("keeps going when a repair fails and never claims the role was repaired", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const auth = ensureAuth([
      role("admin", "Administrator", ["system:dashboard"]),
      role("developer", "Developer", [...grantsOf("developer")]),
      role("editor", "Editor", []),
      role("reviewer", "Reviewer", [...grantsOf("reviewer")]),
      role("guest", "Guest", [...grantsOf("guest")]),
    ]);
    auth.updateRole.mockResolvedValueOnce({ success: false, error: { message: "write refused" } });

    const result = await ensureBuiltinRoleSet(auth as never);

    expect(result.repaired).toEqual([]);
    expect(result.complete).toBe(true); // the role exists, only its repair failed
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not repair empty role "editor": write refused'),
    );

    // A throwing repair is swallowed too.
    auth.updateRole.mockRejectedValueOnce(new Error("db down"));
    const second = await ensureBuiltinRoleSet(auth as never);
    expect(second.repaired).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Repair failed"), expect.anything());

    warn.mockRestore();
  });
});
