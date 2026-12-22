/**
 * @file tests/unit/api/bulk-delete-guard.test.ts
 * @description Real production-guard tests for the `disableBulkDelete` collection flag.
 *
 * Exercises the production SDK namespace (`CollectionsNamespace.bulkDelete`) and the
 * real collection handler (`handleCollectionBulkDelete`) against a mocked adapter, so
 * neither the guard nor the handler delegation is re-implemented in the test.
 *
 * ### Features:
 * - SDK refuses bulk delete with 403 BULK_DELETE_DISABLED and never calls deleteMany
 * - SDK allows bulk delete when the flag is absent/false
 * - Collection handler propagates the SDK 403 and returns the success envelope when allowed
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { handleCollectionBulkDelete } from "@src/routes/api/[...path]/handlers/collections";
import { createMockRequestEvent } from "../utils/mock-event";
import type { Schema } from "@src/content/types";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { LocalCMS } from "@src/services/sdk";

const TENANT = "t1" as DatabaseId;
const ADMIN_USER = { _id: "admin-1", role: "admin", isAdmin: true };

const GUARDED_SCHEMA = {
  _id: "protected",
  name: "Protected Collection",
  fields: [{ name: "title", db_fieldName: "title", type: "text" }],
  disableBulkDelete: true,
  _hasActiveWidgets: false,
} as unknown as Schema;

const OPEN_SCHEMA = {
  _id: "posts",
  name: "Posts",
  fields: [{ name: "title", db_fieldName: "title", type: "text" }],
  disableBulkDelete: false,
  _hasActiveWidgets: false,
} as unknown as Schema;

async function setupNamespace(schema: Schema) {
  const deleteMany = vi.fn().mockResolvedValue({
    success: true,
    data: { deletedCount: 2 },
  });
  const adapter = {
    crud: {
      deleteMany,
      findMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
      findByIds: vi.fn().mockResolvedValue({ success: true, data: [] }),
    },
    collection: {},
  } as unknown as IDBAdapter;
  const ns = new CollectionsNamespace(adapter);
  await ns.registerSchema(String(schema._id), schema, TENANT);
  return { ns, deleteMany };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("default collection bulk delete guard (disableBulkDelete)", () => {
  it("SDK bulkDelete throws 403 BULK_DELETE_DISABLED and skips deleteMany when disabled, deletes when open", async () => {
    const guarded = await setupNamespace(GUARDED_SCHEMA);
    await expect(
      guarded.ns.bulkDelete("protected", ["e1", "e2"], {
        user: ADMIN_USER,
        tenantId: TENANT,
        skipSideEffects: true,
      }),
    ).rejects.toMatchObject({ status: 403, code: "BULK_DELETE_DISABLED" });
    expect(guarded.deleteMany).not.toHaveBeenCalled();

    const open = await setupNamespace(OPEN_SCHEMA);
    const result = await open.ns.bulkDelete("posts", ["e1", "e2"], {
      user: ADMIN_USER,
      tenantId: TENANT,
      permanent: true,
      skipSideEffects: true,
    });
    expect(result).toMatchObject({ success: true, data: { deletedCount: 2 } });
    expect(open.deleteMany).toHaveBeenCalledTimes(1);
    expect(open.deleteMany).toHaveBeenCalledWith(
      open.ns.getCollectionName("posts"),
      { _id: { $in: ["e1", "e2"] } },
      expect.objectContaining({ tenantId: TENANT, permanent: true }),
    );
  });

  it("collection handler propagates the 403 when disabled and returns the success envelope when open", async () => {
    const guarded = await setupNamespace(GUARDED_SCHEMA);
    const guardedCms = { collections: guarded.ns } as unknown as LocalCMS;
    const guardedEvent = createMockRequestEvent({
      method: "DELETE",
      path: "collections/protected/bulk",
      body: { entryIds: ["e1", "e2"] },
      user: ADMIN_USER,
      tenantId: TENANT,
      bypass: false,
    });

    await expect(
      handleCollectionBulkDelete(guardedEvent, guardedCms, TENANT, ADMIN_USER, "protected"),
    ).rejects.toMatchObject({ status: 403, code: "BULK_DELETE_DISABLED" });
    expect(guarded.deleteMany).not.toHaveBeenCalled();

    const open = await setupNamespace(OPEN_SCHEMA);
    const openCms = { collections: open.ns } as unknown as LocalCMS;
    const openEvent = createMockRequestEvent({
      method: "DELETE",
      path: "collections/posts/bulk",
      body: { entryIds: ["e1", "e2"] },
      user: ADMIN_USER,
      tenantId: TENANT,
      bypass: false,
    });

    const response = await handleCollectionBulkDelete(
      openEvent,
      openCms,
      TENANT,
      ADMIN_USER,
      "posts",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      data: { deletedCount: 2 },
    });
    expect(open.deleteMany).toHaveBeenCalledTimes(1);
  });
});
