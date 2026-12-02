/**
 * @file tests/unit/services/bulk-rbac-sqlite.test.ts
 * @description Real-adapter proof that the bulk RBAC gate never half-writes.
 *
 * WHY: a unit test with a mocked adapter can only prove which calls were made.
 * The requirement is stronger — the rows a caller may not touch must be
 * UNCHANGED in the database after the batch, and the rows it may touch must be
 * written. This suite runs the real SQLite adapter (in-memory) and reads the
 * rows back.
 *
 * Features:
 * - mixed batch: owned rows updated, the foreign row is byte-for-byte unchanged
 *   and named in `meta.denied`
 * - mixed delete: only the owned ids are gone; the foreign row still exists
 * - batch precheck: a guest gets 403 and the row count is unchanged
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { generateUUID } from "@src/utils/native-utils";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";

const COLLECTION = "bulk_rbac_contract";
const TENANT = "tenant-bulk-rbac-sql" as DatabaseId;

const schema = {
  _id: COLLECTION,
  name: COLLECTION,
  slug: COLLECTION,
  ownership: { field: "authorId" },
  fields: [
    { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
    { db_fieldName: "authorId", label: "Author", widget: { Name: "Input" }, type: "string" },
  ],
} as unknown as Schema;

const authorRole = {
  _id: "author",
  name: "Author",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "collections:create"],
};
const guestRole = {
  _id: "guest",
  name: "Guest",
  isAdmin: false,
  permissions: ["collections:read"],
};

const owner = { _id: "bulk-author", role: "author" };
const stranger = { _id: "bulk-stranger", role: "guest" };

describe("bulk RBAC on a real SQLite adapter", () => {
  let adapter: SQLiteAdapter;
  let collections: CollectionsNamespace;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    adapter = new SQLiteAdapter();
    const conn = await adapter.connect(":memory:");
    expect(conn.success).toBe(true);
    await (adapter as unknown as { provision: () => Promise<void> }).provision();
    await adapter.createModel(schema);

    collections = new CollectionsNamespace(adapter);
    await collections.registerSchema(COLLECTION, schema, TENANT);

    ids.ownOne = generateUUID();
    ids.ownTwo = generateUUID();
    ids.foreign = generateUUID();

    const inserted = await adapter.crud.insertMany(
      COLLECTION,
      [
        { _id: ids.ownOne, title: "before-1", authorId: owner._id },
        { _id: ids.ownTwo, title: "before-2", authorId: owner._id },
        { _id: ids.foreign, title: "before-3", authorId: "someone-else" },
      ] as never[],
      { tenantId: TENANT },
    );
    expect(inserted.success).toBe(true);
  }, 30000);

  afterAll(async () => {
    await adapter?.disconnect();
  });

  async function readTitles(): Promise<Record<string, string>> {
    const rows = await adapter.crud.findByIds(COLLECTION, Object.values(ids) as DatabaseId[], {
      tenantId: TENANT,
      limit: 10,
    });
    if (!rows.success) throw new Error(rows.message);
    const out: Record<string, string> = {};
    for (const row of rows.data as Array<{ _id: string; title?: string }>) {
      out[String(row._id)] = String(row.title ?? "");
    }
    return out;
  }

  it("writes the owned rows and leaves the foreign row untouched", async () => {
    const result = await collections.bulkUpdate(
      COLLECTION,
      [ids.ownOne, ids.ownTwo, ids.foreign].map((id) => ({ id, data: { title: "after" } })),
      { user: owner, tenantId: TENANT, roles: [authorRole], skipSideEffects: true } as never,
    );

    if (!result.success) throw new Error(result.message);
    const denied = (result.meta as { denied?: Array<{ id: string; reason: string }> }).denied;
    expect(denied?.map((entry) => entry.id)).toEqual([ids.foreign]);
    expect(denied?.[0]?.reason).toContain("not owned by the caller");

    const titles = await readTitles();
    expect(titles[ids.ownOne!]).toBe("after");
    expect(titles[ids.ownTwo!]).toBe("after");
    // The denied row was NOT half-written: still the original value.
    expect(titles[ids.foreign!]).toBe("before-3");
  });

  it("deletes only the owned ids and keeps the foreign row", async () => {
    const result = await collections.bulkDelete(COLLECTION, [ids.ownTwo!, ids.foreign], {
      user: owner,
      tenantId: TENANT,
      roles: [authorRole],
      skipSideEffects: true,
      permanent: true,
    } as never);

    if (!result.success) throw new Error(result.message);
    const denied = (result.meta as { denied?: Array<{ id: string }> }).denied;
    expect(denied?.map((entry) => entry.id)).toEqual([ids.foreign]);

    const titles = await readTitles();
    expect(titles[ids.ownTwo!]).toBeUndefined();
    expect(titles[ids.foreign!]).toBe("before-3");
    expect(titles[ids.ownOne!]).toBe("after");
  });

  it("refuses the whole batch for a caller without the write grant, writing nothing", async () => {
    const before = await readTitles();

    await expect(
      collections.bulkUpdate(COLLECTION, [{ id: ids.ownOne!, data: { title: "hijacked" } }], {
        user: stranger,
        tenantId: TENANT,
        roles: [guestRole],
        skipSideEffects: true,
      } as never),
    ).rejects.toMatchObject({ status: 403 });

    const after = await readTitles();
    expect(after).toEqual(before);
  });
});
