/**
 * @file tests/unit/security/collection-permission-matrix-handler.test.ts
 * @description REST collection handler regressions for the per-collection role
 * permission matrix (`collection.permissions`).
 *
 * The commit "fix: close manual QA findings across admin surfaces" made the
 * handler consult the matrix after RBAC has already passed (`assertCollectionMatrix`),
 * plus the own-scoped / section-scoped grant branches inside
 * `assertCollectionPermission` (`allowWithMatrix`). This file pins that a matrix
 * grant lets a caller through and a matrix deny turns an otherwise-permitted
 * RBAC grant into a 403 — across create, bulk update, and bulk status update.
 */

import { describe, it, expect, vi } from "vitest";
import { handleCollectionsRoutes } from "@src/routes/api/[...path]/handlers/collections";
import { createMockRequestEvent } from "../utils/mock-event";
import { createEditorUser } from "../helpers/security-fixtures";

/** A schema whose `permissions` is the builder's `{ view, edit, write }` matrix. */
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
