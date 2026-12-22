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

describe("matrix enforcement on own-scoped grants (create)", () => {
  it("consults the matrix after an own-scoped grant passes RBAC (allow → proceeds)", async () => {
    const cms = collectionCms({ editor: { view: true, edit: true, write: false } });
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/posts",
      body: { title: "Hello" },
      user: {
        _id: "u-editor",
        email: "e@example.com",
        role: "editor",
        permissions: ["collections:write!own"],
      },
      roles: [],
    });

    const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
      "collections",
      "posts",
    ]);

    expect(response.status).toBe(201);
    expect(cms.collections.create).toHaveBeenCalled();
  });

  it("turns an own-scoped grant into 403 when the matrix denies create", async () => {
    const cms = collectionCms({ editor: { view: true, edit: false, write: false } });
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/posts",
      body: { title: "Hello" },
      user: {
        _id: "u-editor",
        email: "e@example.com",
        role: "editor",
        permissions: ["collections:write!own"],
      },
      roles: [],
    });

    await expect(
      handleCollectionsRoutes(event as any, cms, "t1" as any, ["collections", "posts"]),
    ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
    expect(cms.collections.create).not.toHaveBeenCalled();
  });
});

describe("matrix enforcement on section-scoped grants (create)", () => {
  it("consults the matrix after a section-scoped grant passes RBAC (allow → proceeds)", async () => {
    const cms = collectionCms({ editor: { view: true, edit: true, write: false } });
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/posts",
      body: { title: "Hello" },
      user: {
        _id: "u-editor",
        email: "e@example.com",
        role: "editor",
        permissions: ["collections:write!section:posts"],
      },
      roles: [],
    });

    const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
      "collections",
      "posts",
    ]);

    expect(response.status).toBe(201);
    expect(cms.collections.create).toHaveBeenCalled();
  });

  it("turns a section-scoped grant into 403 when the matrix denies create", async () => {
    const cms = collectionCms({ editor: { view: false, edit: false, write: false } });
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/posts",
      body: { title: "Hello" },
      user: {
        _id: "u-editor",
        email: "e@example.com",
        role: "editor",
        permissions: ["collections:write!section:posts"],
      },
      roles: [],
    });

    await expect(
      handleCollectionsRoutes(event as any, cms, "t1" as any, ["collections", "posts"]),
    ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
    expect(cms.collections.create).not.toHaveBeenCalled();
  });
});

describe("matrix enforcement on bulk update (PATCH …/bulk)", () => {
  const bulkEvent = (body: unknown, permissions: string[] = []) =>
    createMockRequestEvent({
      method: "PATCH",
      path: "collections/posts/bulk",
      body,
      user: { _id: "u-editor", email: "e@example.com", role: "editor", permissions },
      roles: [],
    });

  it("enforces the update column on a plain bulk update (deny → 403)", async () => {
    const cms = collectionCms({ editor: { view: true, edit: false, write: true } });
    const event = bulkEvent([{ id: "e1", data: { title: "Updated" } }]);

    await expect(
      handleCollectionsRoutes(event as any, cms, "t1" as any, ["collections", "posts", "bulk"]),
    ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
    expect(cms.collections.bulkUpdate).not.toHaveBeenCalled();
  });

  it("allows a plain bulk update when the matrix grants update (positive control)", async () => {
    const cms = collectionCms({ editor: { view: true, edit: true, write: true } });
    const event = bulkEvent([{ id: "e1", data: { title: "Updated" } }]);

    const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
      "collections",
      "posts",
      "bulk",
    ]);

    expect(response.status).toBe(200);
    expect(cms.collections.bulkUpdate).toHaveBeenCalled();
  });

  it("consults the delete column when a bulk update carries delete intent (deny → 403)", async () => {
    const cms = collectionCms({ editor: { view: true, edit: true, write: false } });
    const event = bulkEvent([{ id: "e1", data: { _deleted: true } }], ["content:delete"]);

    await expect(
      handleCollectionsRoutes(event as any, cms, "t1" as any, ["collections", "posts", "bulk"]),
    ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
    expect(cms.collections.bulkUpdate).not.toHaveBeenCalled();
  });

  it("allows delete intent when the matrix grants delete and the caller holds content:delete", async () => {
    const cms = collectionCms({ editor: { view: true, edit: true, write: true } });
    const event = bulkEvent([{ id: "e1", data: { _deleted: true } }], ["content:delete"]);

    const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
      "collections",
      "posts",
      "bulk",
    ]);

    expect(response.status).toBe(200);
    expect(cms.collections.bulkUpdate).toHaveBeenCalled();
  });
});

describe("matrix enforcement on bulk status update (PATCH …/status)", () => {
  const statusEvent = (status: string, permissions: string[]) =>
    createMockRequestEvent({
      method: "PATCH",
      path: "collections/posts/e1/status",
      body: { status, entryIds: ["e1"] },
      user: { _id: "u-editor", email: "e@example.com", role: "editor", permissions },
      roles: [],
    });

  it("consults the delete column for a deleted status write (deny → 403)", async () => {
    const cms = collectionCms({ editor: { view: true, edit: true, write: false } });
    const event = statusEvent("deleted", ["content:publish"]);

    await expect(
      handleCollectionsRoutes(event as any, cms, "t1" as any, [
        "collections",
        "posts",
        "e1",
        "status",
      ]),
    ).rejects.toMatchObject({ status: 403, code: "COLLECTION_PERMISSION_DENIED" });
    expect(cms.collections.bulkUpdate).not.toHaveBeenCalled();
  });

  it("allows a deleted status write when the matrix grants delete (positive control)", async () => {
    const cms = collectionCms({ editor: { view: true, edit: true, write: true } });
    const event = statusEvent("deleted", ["content:publish", "content:delete"]);

    const response = await handleCollectionsRoutes(event as any, cms, "t1" as any, [
      "collections",
      "posts",
      "e1",
      "status",
    ]);

    expect(response.status).toBe(200);
    expect(cms.collections.bulkUpdate).toHaveBeenCalled();
  });
});
