/**
 * @file tests/unit/security/rbac-page-publish-delete-gates.test.ts
 * @description RBAC page/publish/delete gates and collection permission-matrix handler enforcement.
 *
 * Features:
 * - rbac-page-publish-delete-gates: original suite (kept verbatim)
 * - collection-permission-matrix-handler: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, vi } from "vitest";
import { hasPagePermission, requirePagePermission } from "@utils/page-guards.server";
import {
  DEFAULT_ROLE_GRANTS,
  PERMISSION_CATALOG_BY_ID,
} from "@src/databases/auth/permission-catalog";
import { PERMISSION_BITS } from "@src/databases/auth/permission-bitmask";
import { handleCollectionsRoutes } from "@src/routes/api/[...path]/handlers/collections";
import { handleMediaRoutes } from "@src/routes/api/[...path]/handlers/media";
import { createMockRequestEvent } from "../utils/mock-event";
import { createEditorUser } from "../helpers/security-fixtures";

describe("P2 — page guard evaluates the caller's own grants", () => {
  // What `handleAuthorization` puts on locals.roles: EVERY role of the tenant.
  const tenantRoles = [
    {
      _id: "editor",
      name: "Editor",
      isAdmin: false,
      permissions: ["collections:read", "media:read"],
    },
    {
      _id: "reviewer",
      name: "Reviewer",
      isAdmin: false,
      permissions: ["media:read", "media:delete"],
    },
    {
      _id: "developer",
      name: "Developer",
      isAdmin: false,
      permissions: ["media:read", "media:write", "media:delete"],
    },
  ];

  const localsFor = (user: Record<string, unknown>) =>
    ({ user, isAdmin: false, roles: tenantRoles }) as any;

  it("denies a role that does not grant the permission even when another tenant role does", () => {
    const locals = localsFor({
      _id: "u-editor",
      email: "e@example.com",
      role: "editor",
      roleIds: ["editor"],
    });

    expect(hasPagePermission(locals, "media:delete")).toBe(false);
    expect(() => requirePagePermission(locals, "media:delete", "no media delete")).toThrow(
      /no media delete/i,
    );
  });

  it("allows a user holding two roles when only one of them grants the permission", () => {
    const locals = localsFor({
      _id: "u-two-roles",
      email: "two@example.com",
      role: "editor",
      roleIds: ["editor", "reviewer"],
    });

    expect(hasPagePermission(locals, "media:delete")).toBe(true);
    expect(() => requirePagePermission(locals, "media:delete")).not.toThrow();
  });

  it("allows the single role that grants the permission (positive control)", () => {
    const locals = localsFor({
      _id: "u-developer",
      email: "dev@example.com",
      role: "developer",
      roleIds: ["developer"],
    });

    expect(hasPagePermission(locals, "media:delete")).toBe(true);
  });

  it("fails closed without an authenticated user", () => {
    expect(hasPagePermission({ isAdmin: false, roles: tenantRoles } as any, "media:delete")).toBe(
      false,
    );
  });
});

describe("P5 — media delete requires media:delete", () => {
  const mediaCms = () => {
    const rows = new Map<string, Record<string, unknown>>([["m1", { _id: "m1", url: "/m1.jpg" }]]);
    const cms = {
      media: {
        findById: vi.fn(async () => ({ success: true, data: rows.get("m1") })),
        getPublishedReferences: vi.fn(async () => []),
        delete: vi.fn(async (id: string) => {
          rows.delete(id);
          return { success: true };
        }),
      },
    };
    return { cms, rows };
  };

  it("denies DELETE without media:delete and leaves the row in place", async () => {
    const { cms, rows } = mediaCms();
    const event = createMockRequestEvent({
      method: "DELETE",
      path: "media/m1",
      user: { _id: "u-editor", email: "e@example.com", role: "editor" },
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["media:read", "media:write"],
        },
      ],
    });

    await expect(
      handleMediaRoutes(event as any, cms as any, "t1" as any, ["media", "m1"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.media.delete).not.toHaveBeenCalled();
    expect(rows.has("m1")).toBe(true);
  });

  it("denies a share-link revocation without media:delete (gate sits on the route, not one branch)", async () => {
    const cms = { media: {}, crud: { findOne: vi.fn(), update: vi.fn() } };
    const event = createMockRequestEvent({
      method: "DELETE",
      path: "media/share/m1/token-1",
      user: { _id: "u-editor", email: "e@example.com", role: "editor" },
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["media:read", "media:write"],
        },
      ],
    });

    await expect(
      handleMediaRoutes(event as any, cms as any, "t1" as any, ["media", "share", "m1", "token-1"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.crud.update).not.toHaveBeenCalled();
  });

  it("deletes the row for a caller that holds media:delete (positive control)", async () => {
    const { cms, rows } = mediaCms();
    const event = createMockRequestEvent({
      method: "DELETE",
      path: "media/m1",
      user: { _id: "u-dev", email: "d@example.com", role: "developer" },
      roles: [
        {
          _id: "developer",
          name: "Developer",
          isAdmin: false,
          permissions: ["media:read", "media:write", "media:delete"],
        },
      ],
    });

    const response = await handleMediaRoutes(event as any, cms as any, "t1" as any, [
      "media",
      "m1",
    ]);

    expect(response.status).toBe(200);
    expect(cms.media.delete).toHaveBeenCalledWith("m1", { tenantId: "t1" });
    expect(rows.has("m1")).toBe(false);
  });
});

describe("P7 — catalog entries and built-in grants", () => {
  it("assigns content:publish the next free static bit (45) and keeps content:delete at 17", () => {
    expect(PERMISSION_CATALOG_BY_ID.get("content:publish")?.bitIndex).toBe(45);
    expect(PERMISSION_CATALOG_BY_ID.get("content:delete")?.bitIndex).toBe(17);
    expect(PERMISSION_BITS["content:publish"]).toBe(1n << 45n);
    expect(PERMISSION_BITS["content:delete"]).toBe(1n << 17n);
  });

  it("grants content:publish to developer and editor (admin is implicit; reviewer publishes via workflow:transition)", () => {
    expect(DEFAULT_ROLE_GRANTS.developer).toContain("content:publish");
    expect(DEFAULT_ROLE_GRANTS.editor).toContain("content:publish");
    expect(DEFAULT_ROLE_GRANTS.reviewer).not.toContain("content:publish");
    expect(DEFAULT_ROLE_GRANTS.reviewer).toContain("workflow:transition");
  });

  it("grants content:delete to developer and editor", () => {
    expect(DEFAULT_ROLE_GRANTS.developer).toContain("content:delete");
    expect(DEFAULT_ROLE_GRANTS.editor).toContain("content:delete");
    expect(DEFAULT_ROLE_GRANTS.reviewer).not.toContain("content:delete");
  });
});

describe("P7 — content:publish enforced on the publish path", () => {
  const cmsFixture = () => ({
    collections: {
      getSchema: vi.fn(async () => null),
      update: vi.fn(async () => ({ success: true, data: { _id: "e1" } })),
      create: vi.fn(async () => ({ success: true, data: { _id: "e1" } })),
      delete: vi.fn(async () => ({ success: true })),
      bulkDelete: vi.fn(async () => ({ success: true })),
    },
    drafts: {
      getDraft: vi.fn(async () => ({ success: true, data: null })),
      promoteDraft: vi.fn(async () => ({ success: true, data: { _id: "e1" } })),
    },
  });

  const statusEvent = (permissions: string[], role = "editor") =>
    createMockRequestEvent({
      method: "PATCH",
      path: "collections/c1/e1/status",
      body: { status: "published" },
      user: { _id: `u-${role}`, email: `${role}@example.com`, role },
      roles: [{ _id: role, name: role, isAdmin: false, permissions }],
    });

  it("denies a status publish without content:publish and writes nothing", async () => {
    const cms = cmsFixture();
    const event = statusEvent(["collections:read", "collections:write", "workflow:transition"]);

    await expect(
      handleCollectionsRoutes(event as any, cms as any, "t1" as any, [
        "collections",
        "c1",
        "e1",
        "status",
      ]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.update).not.toHaveBeenCalled();
  });

  it("allows a status publish with content:publish (positive control)", async () => {
    const cms = cmsFixture();
    const event = statusEvent(["collections:write", "content:publish"], "developer");

    const response = await handleCollectionsRoutes(event as any, cms as any, "t1" as any, [
      "collections",
      "c1",
      "e1",
      "status",
    ]);

    expect(response.status).toBe(200);
    expect(cms.collections.update).toHaveBeenCalledWith(
      "c1",
      "e1",
      { status: "published" },
      expect.objectContaining({ tenantId: "t1" }),
    );
  });

  it("denies a create/publish write without content:publish", async () => {
    const cms = cmsFixture();
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/c1",
      body: { title: "Hello", status: "published" },
      user: { _id: "u-editor", email: "e@example.com", role: "editor" },
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["collections:read", "collections:write"],
        },
      ],
    });

    await expect(
      handleCollectionsRoutes(event as any, cms as any, "t1" as any, ["collections", "c1"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.create).not.toHaveBeenCalled();
  });
  it("denies a bulk create containing publish rows without content:publish", async () => {
    const cms = {
      collections: {
        getSchema: vi.fn(async () => null),
        bulkCreate: vi.fn(async () => ({ success: true })),
      },
    };
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/c1/bulk",
      body: [{ title: "One", status: "publish" }],
      user: { _id: "u-editor", email: "e@example.com", role: "editor" },
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["collections:read", "collections:write"],
        },
      ],
    });

    await expect(
      handleCollectionsRoutes(event as any, cms as any, "t1" as any, ["collections", "c1", "bulk"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.bulkCreate).not.toHaveBeenCalled();
  });

  it("denies a staged-draft promotion without content:publish", async () => {
    const cms = {
      drafts: { promoteDraft: vi.fn(async () => ({ success: true })) },
      collections: { getSchema: vi.fn(async () => null) },
    };
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/c1/drafts/d1?action=promote",
      body: {},
      user: { _id: "u-editor", email: "e@example.com", role: "editor" },
      roles: [
        {
          _id: "editor",
          name: "Editor",
          isAdmin: false,
          permissions: ["collections:read", "collections:write"],
        },
      ],
    });

    await expect(
      handleCollectionsRoutes(event as any, cms as any, "t1" as any, [
        "collections",
        "c1",
        "drafts",
        "d1",
      ]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.drafts.promoteDraft).not.toHaveBeenCalled();
  });
});

describe("P7 — content:delete enforced on the delete path", () => {
  const cmsFixture = () => ({
    collections: {
      getSchema: vi.fn(async () => null),
      delete: vi.fn(async () => ({ success: true })),
      bulkDelete: vi.fn(async () => ({ success: true })),
    },
  });

  const deleteEvent = (permissions: string[], role = "editor") =>
    createMockRequestEvent({
      method: "DELETE",
      path: "collections/c1/e1",
      user: { _id: `u-${role}`, email: `${role}@example.com`, role },
      roles: [{ _id: role, name: role, isAdmin: false, permissions }],
    });

  it("denies a single delete without content:delete and leaves the row untouched", async () => {
    const cms = cmsFixture();
    const event = deleteEvent(["collections:read", "collections:write"], "reviewer");

    await expect(
      handleCollectionsRoutes(event as any, cms as any, "t1" as any, ["collections", "c1", "e1"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.delete).not.toHaveBeenCalled();
  });

  it("allows a single delete with content:delete (positive control)", async () => {
    const cms = cmsFixture();
    const event = deleteEvent(["collections:write", "content:delete"], "editor");

    const response = await handleCollectionsRoutes(event as any, cms as any, "t1" as any, [
      "collections",
      "c1",
      "e1",
    ]);

    expect(response.status).toBe(200);
    expect(cms.collections.delete).toHaveBeenCalledWith(
      "c1",
      "e1",
      expect.objectContaining({ tenantId: "t1", permanent: false }),
    );
  });

  it("denies a bulk delete without content:delete", async () => {
    const cms = cmsFixture();
    const event = createMockRequestEvent({
      method: "DELETE",
      path: "collections/c1/bulk",
      body: { entryIds: ["e1"] },
      user: { _id: "u-reviewer", email: "r@example.com", role: "reviewer" },
      roles: [
        {
          _id: "reviewer",
          name: "Reviewer",
          isAdmin: false,
          permissions: ["collections:read", "workflow:transition"],
        },
      ],
    });

    await expect(
      handleCollectionsRoutes(event as any, cms as any, "t1" as any, ["collections", "c1", "bulk"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.bulkDelete).not.toHaveBeenCalled();
  });
});

describe("collection-permission-matrix-handler", () => {
  const matrixSchema = (permissions: Record<string, unknown>): unknown => ({
    _id: "posts",
    name: "Posts",
    slug: "posts",
    fields: [{ db_fieldName: "title", name: "Title" }],
    permissions,
  });

  const collectionCms = (
    permissions: Record<string, unknown>,
    overrides: Record<string, unknown> = {},
  ) =>
    ({
      collections: {
        getSchema: vi.fn(async () => matrixSchema(permissions)),
        create: vi.fn(async () => ({ success: true, data: { _id: "e1" } })),
        bulkUpdate: vi.fn(async () => ({ success: true })),
        ...overrides,
      },
    }) as any;

  const editorUser = (permissions: string[]) =>
    createEditorUser({ _id: "u-editor", email: "e@example.com", permissions });

  describe("matrix enforcement on scoped grants (create)", () => {
    const createCases = [
      {
        name: "own-scoped grant passes RBAC (allow → proceeds)",
        permission: "collections:write!own",
        matrix: { view: true, edit: true, write: false },
        allowed: true,
      },
      {
        name: "own-scoped grant into 403 when the matrix denies create",
        permission: "collections:write!own",
        matrix: { view: true, edit: false, write: false },
        allowed: false,
      },
      {
        name: "section-scoped grant passes RBAC (allow → proceeds)",
        permission: "collections:write!section:posts",
        matrix: { view: true, edit: true, write: false },
        allowed: true,
      },
      {
        name: "section-scoped grant into 403 when the matrix denies create",
        permission: "collections:write!section:posts",
        matrix: { view: false, edit: false, write: false },
        allowed: false,
      },
    ] as const;

    it.each(createCases)("$name", async ({ permission, matrix, allowed }) => {
      const cms = collectionCms({ editor: matrix });
      const event = createMockRequestEvent({
        method: "POST",
        path: "collections/posts",
        body: { title: "Hello" },
        user: editorUser([permission]),
        roles: [],
      });

      if (allowed) {
        const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
          "collections",
          "posts",
        ]);
        expect(response.status).toBe(201);
        expect(cms.collections.create).toHaveBeenCalled();
      } else {
        await expect(
          handleCollectionsRoutes(event as any, cms, "t1" as any, ["collections", "posts"]),
        ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
        expect(cms.collections.create).not.toHaveBeenCalled();
      }
    });
  });

  describe("matrix enforcement on bulk update (PATCH …/bulk)", () => {
    const bulkEvent = (body: unknown, permissions: string[] = []) =>
      createMockRequestEvent({
        method: "PATCH",
        path: "collections/posts/bulk",
        body,
        user: editorUser(permissions),
        roles: [],
      });

    const bulkCases = [
      {
        name: "enforces the update column on a plain bulk update (deny → 403)",
        matrix: { view: true, edit: false, write: true },
        body: [{ id: "e1", data: { title: "Updated" } }],
        permissions: [] as string[],
        allowed: false,
      },
      {
        name: "allows a plain bulk update when the matrix grants update (positive control)",
        matrix: { view: true, edit: true, write: true },
        body: [{ id: "e1", data: { title: "Updated" } }],
        permissions: [] as string[],
        allowed: true,
      },
      {
        name: "consults the delete column when a bulk update carries delete intent (deny → 403)",
        matrix: { view: true, edit: true, write: false },
        body: [{ id: "e1", data: { _deleted: true } }],
        permissions: ["content:delete"],
        allowed: false,
      },
      {
        name: "allows delete intent when the matrix grants delete and the caller holds content:delete",
        matrix: { view: true, edit: true, write: true },
        body: [{ id: "e1", data: { _deleted: true } }],
        permissions: ["content:delete"],
        allowed: true,
      },
    ] as const;

    it.each(bulkCases)("$name", async ({ matrix, body, permissions, allowed }) => {
      const cms = collectionCms({ editor: matrix });
      const event = bulkEvent(body, [...permissions]);

      if (allowed) {
        const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
          "collections",
          "posts",
          "bulk",
        ]);
        expect(response.status).toBe(200);
        expect(cms.collections.bulkUpdate).toHaveBeenCalled();
      } else {
        await expect(
          handleCollectionsRoutes(event as any, cms, "t1" as any, ["collections", "posts", "bulk"]),
        ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
        expect(cms.collections.bulkUpdate).not.toHaveBeenCalled();
      }
    });
  });

  describe("matrix enforcement on bulk status update (PATCH …/status)", () => {
    const statusEvent = (status: string, permissions: string[]) =>
      createMockRequestEvent({
        method: "PATCH",
        path: "collections/posts/e1/status",
        body: { status, entryIds: ["e1"] },
        user: editorUser(permissions),
        roles: [],
      });

    const statusCases = [
      {
        name: "consults the delete column for a deleted status write (deny → 403)",
        matrix: { view: true, edit: true, write: false },
        permissions: ["content:publish"],
        allowed: false,
      },
      {
        name: "allows a deleted status write when the matrix grants delete (positive control)",
        matrix: { view: true, edit: true, write: true },
        permissions: ["content:publish", "content:delete"],
        allowed: true,
      },
    ] as const;

    it.each(statusCases)("$name", async ({ matrix, permissions, allowed }) => {
      const cms = collectionCms({ editor: matrix });
      const event = statusEvent("deleted", [...permissions]);

      if (allowed) {
        const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
          "collections",
          "posts",
          "e1",
          "status",
        ]);
        expect(response.status).toBe(200);
        expect(cms.collections.bulkUpdate).toHaveBeenCalled();
      } else {
        await expect(
          handleCollectionsRoutes(event as any, cms, "t1" as any, [
            "collections",
            "posts",
            "e1",
            "status",
          ]),
        ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
        expect(cms.collections.bulkUpdate).not.toHaveBeenCalled();
      }
    });
  });
});
