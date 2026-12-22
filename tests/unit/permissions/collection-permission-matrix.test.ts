/**
 * @file tests/unit/permissions/collection-permission-matrix.test.ts
 * @description Unit tests for the per-collection role permission matrix
 * enforcement helper (`collection-permission-matrix.ts`).
 *
 * Covers allow/deny/unset per role and action, admin/system override, the
 * legacy `read/create/write/delete` shape guard, fail-closed explicit denies,
 * and role-id/role-name key matching.
 */

import { describe, it, expect } from "vitest";
import {
  assertCollectionMatrixAllows,
  assertCollectionMatrixAllowsForActor,
  collectionMatrixDecision,
  collectionMatrixDecisionForActor,
  collectionMatrixRoleKeys,
  isCollectionPermissionMatrix,
} from "@src/services/sdk/namespaces/collections/collection-permission-matrix";

const editorMatrix = { Editor: { view: true, edit: true, write: false } };

describe("collection permission matrix — shape detection", () => {
  it("recognises the builder's view/edit/write shape", () => {
    expect(isCollectionPermissionMatrix({ editor: { view: true } })).toBe(true);
    expect(isCollectionPermissionMatrix({ editor: { edit: false } })).toBe(true);
  });

  it("rejects the legacy read/create/write/delete shape", () => {
    expect(isCollectionPermissionMatrix({ editor: { read: true, write: false } })).toBe(false);
    expect(isCollectionPermissionMatrix({ editor: { create: true, delete: false } })).toBe(false);
    expect(isCollectionPermissionMatrix({ editor: { manage: true } })).toBe(false);
  });

  it("rejects null, arrays and non-objects", () => {
    expect(isCollectionPermissionMatrix(null)).toBe(false);
    expect(isCollectionPermissionMatrix(undefined)).toBe(false);
    expect(isCollectionPermissionMatrix([])).toBe(false);
    expect(isCollectionPermissionMatrix("editor")).toBe(false);
    expect(isCollectionPermissionMatrix({})).toBe(false);
  });
});

describe("collection permission matrix — decision semantics", () => {
  it("admin always allows", () => {
    for (const action of ["read", "create", "update", "delete"] as const) {
      expect(collectionMatrixDecision(editorMatrix, ["Editor"], true, action)).toBe("allow");
    }
  });

  it("no matrix defers to RBAC (unset)", () => {
    for (const action of ["read", "create", "update", "delete"] as const) {
      expect(collectionMatrixDecision(undefined, ["Editor"], false, action)).toBe("unset");
      expect(collectionMatrixDecision({}, ["Editor"], false, action)).toBe("unset");
    }
  });

  it("legacy shape defers to RBAC (unset), never denies", () => {
    const legacy = { editor: { read: false, create: false, write: false, delete: false } };
    for (const action of ["read", "create", "update", "delete"] as const) {
      expect(collectionMatrixDecision(legacy, ["editor"], false, action)).toBe("unset");
    }
  });

  it("role not named by the matrix defers to RBAC (unset)", () => {
    expect(collectionMatrixDecision(editorMatrix, ["reviewer"], false, "read")).toBe("unset");
  });

  it("maps view -> read, edit -> create/update, write -> delete", () => {
    const matrix = { Editor: { view: true, edit: false, write: false } };
    expect(collectionMatrixDecision(matrix, ["Editor"], false, "read")).toBe("allow");
    expect(collectionMatrixDecision(matrix, ["Editor"], false, "create")).toBe("deny");
    expect(collectionMatrixDecision(matrix, ["Editor"], false, "update")).toBe("deny");
    expect(collectionMatrixDecision(matrix, ["Editor"], false, "delete")).toBe("deny");

    const editOnly = { Editor: { view: false, edit: true, write: false } };
    expect(collectionMatrixDecision(editOnly, ["Editor"], false, "create")).toBe("allow");
    expect(collectionMatrixDecision(editOnly, ["Editor"], false, "update")).toBe("allow");
    expect(collectionMatrixDecision(editOnly, ["Editor"], false, "read")).toBe("deny");
    expect(collectionMatrixDecision(editOnly, ["Editor"], false, "delete")).toBe("deny");

    const writeOnly = { Editor: { view: false, edit: false, write: true } };
    expect(collectionMatrixDecision(writeOnly, ["Editor"], false, "delete")).toBe("allow");
    expect(collectionMatrixDecision(writeOnly, ["Editor"], false, "read")).toBe("deny");
    expect(collectionMatrixDecision(writeOnly, ["Editor"], false, "create")).toBe("deny");
  });

  it("explicit false and missing flags fail closed", () => {
    expect(collectionMatrixDecision({ Editor: { view: false } }, ["Editor"], false, "read")).toBe(
      "deny",
    );
    // A matrix with no view/edit boolean anywhere is not recognised as a matrix,
    // so an all-empty entry defers to RBAC rather than denying.
    expect(collectionMatrixDecision({ Editor: {} }, ["Editor"], false, "read")).toBe("unset");
    // Within a recognised matrix, a named role's missing flag denies (fail closed).
    expect(collectionMatrixDecision({ Editor: { edit: true } }, ["Editor"], false, "read")).toBe(
      "deny",
    );
    expect(collectionMatrixDecision({ Editor: { view: true } }, ["Editor"], false, "delete")).toBe(
      "deny",
    );
  });

  it("grants when any named role grants (union)", () => {
    const matrix = { Editor: { view: false }, Reviewer: { view: true } };
    expect(collectionMatrixDecision(matrix, ["Editor", "Reviewer"], false, "read")).toBe("allow");
  });
});

describe("collection permission matrix — role key resolution", () => {
  it("collects role ids and names from user + role rows", () => {
    const keys = collectionMatrixRoleKeys({ role: "editor", roleIds: ["role-editor-1"] }, [
      { _id: "role-editor-1", name: "Editor" },
      { _id: "role-reviewer", name: "Reviewer" },
    ] as never);
    expect(keys).toContain("editor");
    expect(keys).toContain("role-editor-1");
    expect(keys).toContain("Editor");
  });

  it("matches a matrix keyed by role name via the role row", () => {
    // Builder keys by `role.name` ("Editor"), user.role carries the id ("editor").
    const decision = collectionMatrixDecisionForActor(
      { Editor: { view: false, edit: true, write: false } },
      {
        user: { role: "editor" },
        roles: [{ _id: "editor", name: "Editor" }] as never,
      },
      "create",
    );
    expect(decision).toBe("allow");
  });

  it("matches a matrix keyed by role id via user.role directly", () => {
    const decision = collectionMatrixDecisionForActor(
      { editor: { view: true, edit: false, write: false } },
      { user: { role: "editor" }, roles: [] },
      "read",
    );
    expect(decision).toBe("allow");
  });
});

describe("collection permission matrix — actor wrapper", () => {
  it("system callers are treated as admin (override)", () => {
    for (const action of ["read", "create", "update", "delete"] as const) {
      expect(
        collectionMatrixDecisionForActor(
          editorMatrix,
          { user: { role: "editor" }, system: true },
          action,
        ),
      ).toBe("allow");
    }
  });

  it("an admin user (isAdmin flag) is exempt", () => {
    expect(
      collectionMatrixDecisionForActor(
        { Editor: { view: false } },
        { user: { role: "Editor", isAdmin: true } },
        "read",
      ),
    ).toBe("allow");
  });

  it("an empty/unknown actor yields unset (defers to RBAC)", () => {
    expect(collectionMatrixDecisionForActor(editorMatrix, null, "read")).toBe("unset");
    expect(collectionMatrixDecisionForActor(editorMatrix, undefined, "read")).toBe("unset");
  });

  it("a non-admin actor with no matching role key yields unset", () => {
    expect(
      collectionMatrixDecisionForActor(
        editorMatrix,
        { user: { role: "guest" }, roles: [] },
        "read",
      ),
    ).toBe("unset");
  });
});

describe("collection permission matrix — assert helpers", () => {
  it("raises 403 on an explicit deny", () => {
    expect(() =>
      assertCollectionMatrixAllows(
        { Editor: { view: false, edit: false, write: false } },
        ["Editor"],
        false,
        "delete",
        "posts",
      ),
    ).toThrowError(/posts/);
  });

  it("does not raise on allow or unset", () => {
    expect(() =>
      assertCollectionMatrixAllows(
        { Editor: { write: true } },
        ["Editor"],
        false,
        "delete",
        "posts",
      ),
    ).not.toThrow();
    expect(() =>
      assertCollectionMatrixAllows(undefined, ["Editor"], false, "delete", "posts"),
    ).not.toThrow();
  });

  it("actor wrapper raises 403 on deny", () => {
    expect(() =>
      assertCollectionMatrixAllowsForActor(
        { Editor: { edit: false } },
        { user: { role: "Editor" }, roles: [] },
        "create",
        "posts",
      ),
    ).toThrowError(/denies create/);
  });
});
