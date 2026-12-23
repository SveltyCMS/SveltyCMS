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
import { describe, expect, it } from "vitest";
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
