/**
 * @file tests/unit/services/bulk-rbac-permissions.test.ts
 * @description Bulk create/update/delete must enforce RBAC — batch precheck and
 * per-row scope — before a single row is written.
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
 */
import { describe, expect, it, vi } from "vitest";
import {
  BULK_BASE_PERMISSION,
  executeBulkCreate,
  executeBulkDelete,
  executeBulkUpdate,
} from "@src/services/sdk/namespaces/collections/bulk-operations";
import type { Schema } from "@src/content/types";

const TENANT = "tenant-bulk-rbac";

const schema = {
  _id: "Posts",
  name: "Posts",
  slug: "posts",
  fields: [{ db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" }],
} as unknown as Schema;

/** `scope: "own"` — the row's `authorId` must be the caller. */
const ownedSchema = {
  ...schema,
  ownership: { field: "authorId" },
} as unknown as Schema;

// Built-in grant sets: the editor holds the ALIAS verbs, never the canonical id.
const editorRole = {
  _id: "editor",
  name: "Editor",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "collections:create"],
};
const guestRole = {
  _id: "guest",
  name: "Guest",
  isAdmin: false,
  permissions: ["collections:read"],
};

const editor = { _id: "u-editor", role: "editor" };
const guest = { _id: "u-guest", role: "guest" };

interface Deferred {
  bulkInsert: ReturnType<typeof vi.fn>;
  bulkUpdate: ReturnType<typeof vi.fn>;
  updateMany: ReturnType<typeof vi.fn>;
  deleteMany: ReturnType<typeof vi.fn>;
  findByIds: ReturnType<typeof vi.fn>;
}

function makeCtx(
  rows: Array<Record<string, unknown>> = [],
  schemaFor: Schema = schema,
): { ctx: never; calls: Deferred } {
  const calls: Deferred = {
    bulkInsert: vi.fn(async () => ({ success: true, data: [] })),
    bulkUpdate: vi.fn(async () => ({ success: true, data: { modifiedCount: 2 } })),
    updateMany: vi.fn(async () => ({ success: true, data: { modifiedCount: 2 } })),
    deleteMany: vi.fn(async () => ({ success: true, data: { deletedCount: 2 } })),
    findByIds: vi.fn(async () => ({ success: true, data: rows })),
  };
  const ctx = {
    schemaOf: async () => schemaFor,
    getCollectionName: (id: string) => id,
    _dbAdapter: {
      crud: {
        findByIds: calls.findByIds,
        updateMany: calls.updateMany,
        deleteMany: calls.deleteMany,
      },
      batch: { bulkInsert: calls.bulkInsert, bulkUpdate: calls.bulkUpdate },
    },
  } as never;
  return { ctx, calls };
}

function opts(user: unknown, roles: unknown[], extra: Record<string, unknown> = {}) {
  return { user, tenantId: TENANT, roles, skipSideEffects: true, ...extra } as never;
}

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
    const { ctx, calls } = makeCtx([{ _id: "a", title: "old", authorId: "u-editor" }], ownedSchema);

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
