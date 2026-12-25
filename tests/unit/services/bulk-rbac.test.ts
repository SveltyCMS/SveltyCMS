/**
 * @file tests/unit/services/bulk-rbac.test.ts
 * @description Bulk RBAC gates on the mocked adapter and the real SQLite adapter.
 *
 * WHY: `bulk-operations.ts` checked no permission at all. A role that may only
 * touch its own rows could rewrite or delete any row by id through the bulk
 * lanes, and a caller without the write grant got the same result as one with
 * it. The single-entry lanes were gated; the bulk lanes were not.
 *
 * Features:
 * - batch precheck: a role without `collections:write` is refused with 403 and
 *   the adapter sees ZERO write calls (create, update and delete)
 * - the catalog aliases (`collections:update` → `collections:write`) still open
 *   the batch for the built-in editor grants — no new lockout
 * - per-item `scope: "own"`: the stored owner (not the payload) decides, and a
 *   foreign row is reported in `meta.denied` and skipped
 * - a fully refused batch writes nothing (no updateMany / deleteMany call)
 * - a row that no longer exists is a reported denial, not a batch failure
 * - real SQLite adapter proof: owned rows updated, foreign row byte-for-byte
 *   unchanged and named in `meta.denied`; mixed delete removes only owned ids
 * - a guest gets 403 and the row count is unchanged
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { generateUUID } from "@src/utils/native-utils";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";
import {
  BULK_BASE_PERMISSION,
  executeBulkCreate,
  executeBulkDelete,
  executeBulkUpdate,
} from "@src/services/sdk/namespaces/collections/bulk-operations";
import {
  bulkEditor as editor,
  bulkEditorRole as editorRole,
  bulkGuest as guest,
  bulkGuestRole as guestRole,
  bulkOptions as opts,
  makeBulkContext as makeCtx,
  ownedBulkSchema as ownedSchema,
} from "./helpers/bulk-operations-fixtures";

describe("bulk-rbac-permissions", () => {
  describe("bulk RBAC — batch precheck", () => {
    it(`refuses bulk create without '${BULK_BASE_PERMISSION}' and writes nothing`, async () => {
      const { ctx, calls } = makeCtx();

      await expect(
        executeBulkCreate(
          ctx,
          "Posts",
          [{ title: "one" }, { title: "two" }],
          opts(guest, [guestRole]),
        ),
      ).rejects.toMatchObject({ status: 403 });

      expect(calls.bulkInsert).not.toHaveBeenCalled();
      expect(calls.findByIds).not.toHaveBeenCalled();
    });

    it("refuses bulk update and bulk delete without the base permission", async () => {
      const updates = makeCtx();
      await expect(
        executeBulkUpdate(
          updates.ctx,
          "Posts",
          [{ id: "a", data: { title: "x" } }],
          opts(guest, [guestRole]),
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(updates.calls.updateMany).not.toHaveBeenCalled();
      expect(updates.calls.bulkUpdate).not.toHaveBeenCalled();

      const deletes = makeCtx();
      await expect(
        executeBulkDelete(deletes.ctx, "Posts", ["a", "b"], opts(guest, [guestRole])),
      ).rejects.toMatchObject({ status: 403 });
      expect(deletes.calls.deleteMany).not.toHaveBeenCalled();
    });

    it("accepts the built-in editor grants (collections:update aliases collections:write)", async () => {
      const { ctx, calls } = makeCtx();

      const result = await executeBulkCreate(
        ctx,
        "Posts",
        [{ title: "one" }, { title: "two" }],
        opts(editor, [editorRole]),
      );

      expect(result.success).toBe(true);
      expect(calls.bulkInsert).toHaveBeenCalledTimes(1);
      expect((calls.bulkInsert.mock.calls[0] as unknown[])[1]).toHaveLength(2);
    });
  });

  describe("bulk RBAC — per-item own scope", () => {
    it("writes the owned rows and reports the foreign one", async () => {
      const { ctx, calls } = makeCtx(
        [
          { _id: "a", title: "old", authorId: "u-editor" },
          { _id: "b", title: "old", authorId: "u-editor" },
          { _id: "c", title: "old", authorId: "u-other" },
        ],
        ownedSchema,
      );

      const result = await executeBulkUpdate(
        ctx,
        "Posts",
        ["a", "b", "c"].map((id) => ({ id, data: { title: "new" } })),
        opts(editor, [editorRole]),
      );

      if (!result.success) throw new Error(result.message);
      // One findByIds resolves all owners; only the owned ids reach the adapter.
      expect(calls.findByIds).toHaveBeenCalledTimes(1);
      expect(calls.updateMany).toHaveBeenCalledTimes(1);
      const filter = (calls.updateMany.mock.calls[0] as unknown[])[1] as {
        _id: { $in: string[] };
      };
      expect(filter._id.$in).toEqual(["a", "b"]);

      const denied = (result.meta as { denied?: Array<{ id: string; reason: string }> }).denied;
      expect(denied).toHaveLength(1);
      expect(denied?.[0]?.id).toBe("c");
      expect(denied?.[0]?.reason).toContain("not owned by the caller");
    });

    it("writes nothing when every row is foreign", async () => {
      const { ctx, calls } = makeCtx(
        [
          { _id: "a", title: "old", authorId: "u-other" },
          { _id: "b", title: "old", authorId: "u-other" },
        ],
        ownedSchema,
      );

      const result = await executeBulkUpdate(
        ctx,
        "Posts",
        ["a", "b"].map((id) => ({ id, data: { title: "new" } })),
        opts(editor, [editorRole]),
      );

      if (!result.success) throw new Error(result.message);
      expect(calls.updateMany).not.toHaveBeenCalled();
      expect(calls.bulkUpdate).not.toHaveBeenCalled();
      expect(result.data.modifiedCount).toBe(0);
      const denied = (result.meta as { denied?: unknown[] }).denied;
      expect(denied).toHaveLength(2);
    });

    it("reports a row that no longer exists instead of failing the batch", async () => {
      const { ctx, calls } = makeCtx(
        [{ _id: "a", title: "old", authorId: "u-editor" }],
        ownedSchema,
      );

      const result = await executeBulkUpdate(
        ctx,
        "Posts",
        [
          { id: "a", data: { title: "new" } },
          { id: "gone", data: { title: "new" } },
        ],
        opts(editor, [editorRole]),
      );

      if (!result.success) throw new Error(result.message);
      const denied = (result.meta as { denied?: Array<{ id: string; reason: string }> }).denied;
      expect(denied).toHaveLength(1);
      expect(denied?.[0]?.id).toBe("gone");
      expect(denied?.[0]?.reason).toContain("not found");
      expect(calls.updateMany).toHaveBeenCalledTimes(1);
    });

    it("deletes only the ids the caller owns", async () => {
      const { ctx, calls } = makeCtx(
        [
          { _id: "a", title: "x", authorId: "u-editor" },
          { _id: "c", title: "x", authorId: "u-other" },
        ],
        ownedSchema,
      );

      const result = await executeBulkDelete(ctx, "Posts", ["a", "c"], opts(editor, [editorRole]));

      if (!result.success) throw new Error(result.message);
      expect(calls.deleteMany).toHaveBeenCalledTimes(1);
      const filter = (calls.deleteMany.mock.calls[0] as unknown[])[1] as {
        _id: { $in: string[] };
      };
      expect(filter._id.$in).toEqual(["a"]);
      const denied = (result.meta as { denied?: Array<{ id: string }> }).denied;
      expect(denied?.map((entry) => entry.id)).toEqual(["c"]);
    });
  });
});

describe("bulk-rbac-sqlite", () => {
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
  const guestRoleRule = {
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
          roles: [guestRoleRule],
          skipSideEffects: true,
        } as never),
      ).rejects.toMatchObject({ status: 403 });

      const after = await readTitles();
      expect(after).toEqual(before);
    });
  });
});
