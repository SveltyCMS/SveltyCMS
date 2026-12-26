/**
 * @file tests/unit/databases/relational-content-hardening-coverage.test.ts
 * @description Coverage for the RelationalContentModule draft CRUD delegation
 * methods that forward `BaseQueryOptions` (tenant context) to the CRUD layer.
 *
 * Features:
 * - drafts.create / update / restore / deleteMany forward options verbatim
 * - Fake CRUD adapter records arguments without a live database
 */

import { describe, expect, it, vi } from "vitest";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { RelationalContentModule } from "@src/databases/core/relational-content";
import type {
  BaseQueryOptions,
  ContentDraft,
  DatabaseId,
  EntityCreate,
} from "@src/databases/db-interface";

const contentDrafts = sqliteTable("content_drafts", {
  _id: text("_id").primaryKey(),
  contentId: text("contentId"),
  status: text("status"),
  tenantId: text("tenantId"),
});

function makeContentHarness() {
  const crud = {
    insert: vi.fn(async () => ({ success: true as const, data: { _id: "d1" } })),
    update: vi.fn(async () => ({ success: true as const, data: { _id: "d1" } })),
    restore: vi.fn(async () => ({ success: true as const, data: undefined })),
    deleteMany: vi.fn(async () => ({
      success: true as const,
      data: { deletedCount: 2 },
    })),
  };
  const adapter = {
    type: "sqlite",
    db: {},
    crud,
    wrap: async <T>(fn: () => Promise<T>) => ({ success: true as const, data: await fn() }),
    getPhysicalSelection: (table: unknown) => table,
  };
  const module = new RelationalContentModule(adapter as never, { contentDrafts });
  return { module, crud };
}

describe("RelationalContentModule draft options forwarding", () => {
  const tenantScope = { tenantId: "tenant-a" as DatabaseId } as BaseQueryOptions;

  it("forwards options through drafts.create", async () => {
    const { module, crud } = makeContentHarness();
    const draft = {
      contentId: "c1",
      data: { title: "draft" },
      status: "draft",
    } as unknown as EntityCreate<ContentDraft>;

    const res = await module.drafts.create(draft, tenantScope);

    expect(res.success).toBe(true);
    expect(crud.insert).toHaveBeenCalledWith("content_drafts", draft, tenantScope);
  });

  it("forwards options through drafts.update", async () => {
    const { module, crud } = makeContentHarness();
    const patch = { data: { title: "patched" } };

    const res = await module.drafts.update("d1" as DatabaseId, patch, tenantScope);

    expect(res.success).toBe(true);
    expect(crud.update).toHaveBeenCalledWith("content_drafts", "d1", patch, tenantScope);
  });

  it("forwards options through drafts.restore", async () => {
    const { module, crud } = makeContentHarness();

    const res = await module.drafts.restore("d1" as DatabaseId, tenantScope);

    expect(res.success).toBe(true);
    expect(crud.restore).toHaveBeenCalledWith("content_drafts", "d1", tenantScope);
  });

  it("forwards options through drafts.deleteMany", async () => {
    const { module, crud } = makeContentHarness();

    const res = await module.drafts.deleteMany(["d1", "d2"] as DatabaseId[], tenantScope);

    expect(res.success).toBe(true);
    expect(crud.deleteMany).toHaveBeenCalledWith(
      "content_drafts",
      { _id: { $in: ["d1", "d2"] } },
      tenantScope,
    );
  });
});
