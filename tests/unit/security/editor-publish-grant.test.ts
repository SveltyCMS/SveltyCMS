/**
 * @file tests/unit/security/editor-publish-grant.test.ts
 * @description Editor role parity: publishing is an ordinary editing right, so
 * the built-in Editor grant now includes `content:publish` (alongside
 * `content:delete`), and the boot-time reconcile upgrades a pristine existing
 * editor role without clobbering a customized one.
 */

import { describe, it, expect, vi } from "vitest";
import { DEFAULT_ROLE_GRANTS } from "@src/databases/auth/permission-catalog";
import { reconcileBuiltinRolePermissions } from "@src/databases/auth/role-permissions-reconcile";
import type { Role } from "@src/databases/auth/types";

describe("editor default role grants", () => {
  it("includes content:publish (publish is an editing right)", () => {
    expect(DEFAULT_ROLE_GRANTS.editor).toContain("content:publish");
  });

  it("includes content:delete", () => {
    expect(DEFAULT_ROLE_GRANTS.editor).toContain("content:delete");
  });

  it("does not include user:manage (least privilege)", () => {
    expect(DEFAULT_ROLE_GRANTS.editor).not.toContain("user:manage");
  });
});

describe("built-in editor role reconcile (publish grant upgrade)", () => {
  // The editor default exactly as shipped before `content:publish` was added.
  const prePublishEditor = DEFAULT_ROLE_GRANTS.editor.filter((p) => p !== "content:publish");

  function makeAuth(roles: Role[]) {
    return {
      getAllRoles: vi.fn(async () => roles),
      updateRole: vi.fn<
        (
          id: unknown,
          patch: { permissions?: string[] },
          options?: unknown,
        ) => Promise<{ success: boolean }>
      >(async () => ({ success: true })),
    };
  }

  it("upgrades a pristine pre-publish editor role to include content:publish", async () => {
    const auth = makeAuth([
      { _id: "editor" as never, name: "Editor", permissions: [...prePublishEditor] },
    ]);

    await reconcileBuiltinRolePermissions(auth as never);

    expect(auth.updateRole).toHaveBeenCalledTimes(1);
    const call = vi.mocked(auth.updateRole).mock.calls[0];
    expect(call).toBeDefined();
    const patch = call?.[1];
    expect(patch?.permissions).toEqual(expect.arrayContaining(["content:publish"]));
  });

  it("leaves a customized editor role untouched (does not re-grant)", async () => {
    // A role where an admin deliberately removed `content:delete` is not pristine.
    const customized = prePublishEditor.filter((p) => p !== "content:delete");
    const auth = makeAuth([{ _id: "editor" as never, name: "Editor", permissions: customized }]);

    await reconcileBuiltinRolePermissions(auth as never);

    expect(auth.updateRole).not.toHaveBeenCalled();
  });

  it("is idempotent: an already-upgraded role is not re-written", async () => {
    const alreadyUpgraded = [...DEFAULT_ROLE_GRANTS.editor];
    const auth = makeAuth([
      { _id: "editor" as never, name: "Editor", permissions: alreadyUpgraded },
    ]);

    await reconcileBuiltinRolePermissions(auth as never);

    expect(auth.updateRole).not.toHaveBeenCalled();
  });
});
