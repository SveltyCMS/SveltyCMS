/**
 * @file tests/unit/databases/sql-crud-read-tenant-lookup-coverage.test.ts
 * @description Coverage for `executeSqlFindOne` tenant lookup resolution:
 * inheriting a query-embedded tenantId when options are silent, rejecting
 * conflicting scopes (with and without registered hooks), and delegating
 * non-conflicting id lookups to `findById`.
 *
 * Features:
 * - Fast path inherits `query.tenantId` into `findById` options
 * - Conflicting scopes return `null`, or run the after-hook when hooks exist
 * - Wrapped path delegates to `findById` when scopes agree
 */

import { describe, expect, it, vi } from "vitest";
import type { BaseEntity, DatabaseId, FindOptions } from "@src/databases/db-interface";
import { executeSqlFindOne, type SqlCrudReadContext } from "@src/databases/core/sql-crud-read";

type WrapEnvelope<T> =
  | { success: true; data: T }
  | { success: false; message: string; error: { code: string; message: string } };

async function wrapResult<T>(fn: () => Promise<T>): Promise<WrapEnvelope<T>> {
  try {
    return { success: true, data: await fn() };
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error ? error.message : String(error),
      error: { code: "ERR", message: String(error) },
    };
  }
}

function makeFindById() {
  return vi.fn(async (_collection: string, id: DatabaseId) => ({
    success: true as const,
    data: { _id: id } as BaseEntity | null,
  }));
}

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    hooks: [],
    findById: makeFindById(),
    wrap: wrapResult,
    ...overrides,
  } as unknown as SqlCrudReadContext;
}

describe("executeSqlFindOne tenant lookup resolution", () => {
  it("inherits query tenantId into findById options on the fast path", async () => {
    const ctx = makeContext();
    const findById = (ctx as unknown as { findById: ReturnType<typeof makeFindById> }).findById;

    const res = await executeSqlFindOne<BaseEntity>(
      ctx,
      "posts",
      { _id: "p1" as DatabaseId, tenantId: "tenant-a" as DatabaseId },
      {} as FindOptions<BaseEntity>,
    );

    expect(res.success).toBe(true);
    expect(findById).toHaveBeenCalledWith(
      "posts",
      "p1",
      expect.objectContaining({ tenantId: "tenant-a" }),
    );
  });

  it("returns null on a tenant conflict in the wrapped path without hooks", async () => {
    const ctx = makeContext();
    const findById = (ctx as unknown as { findById: ReturnType<typeof makeFindById> }).findById;

    const res = await executeSqlFindOne<BaseEntity>(
      ctx,
      "posts",
      { _id: "p1" as DatabaseId, tenantId: "tenant-a" as DatabaseId },
      { tenantId: "tenant-b" as DatabaseId, bypassSafeQuery: true } as FindOptions<BaseEntity>,
    );

    expect(res).toEqual({ success: true, data: null });
    expect(findById).not.toHaveBeenCalled();
  });

  it("delegates to findById in the wrapped path when tenant scopes match", async () => {
    const ctx = makeContext();
    const findById = (ctx as unknown as { findById: ReturnType<typeof makeFindById> }).findById;

    const res = await executeSqlFindOne<BaseEntity>(
      ctx,
      "posts",
      { _id: "p1" as DatabaseId, tenantId: "tenant-a" as DatabaseId },
      { tenantId: "tenant-a" as DatabaseId, bypassSafeQuery: true } as FindOptions<BaseEntity>,
    );

    expect(res.success).toBe(true);
    expect(findById).toHaveBeenCalledTimes(1);
    expect(findById).toHaveBeenCalledWith(
      "posts",
      "p1",
      expect.objectContaining({ tenantId: "tenant-a" }),
    );
  });

  it("runs the after hook with null when a scoped id lookup conflicts", async () => {
    const runHooks = vi.fn(
      async (_stage: string, _action: string, _collection: string, data: unknown) => data,
    );
    const ctx = makeContext({ hooks: [vi.fn()], runHooks });
    const findById = (ctx as unknown as { findById: ReturnType<typeof makeFindById> }).findById;

    const res = await executeSqlFindOne<BaseEntity>(
      ctx,
      "posts",
      { _id: "p1" as DatabaseId, tenantId: "tenant-a" as DatabaseId },
      { tenantId: "tenant-b" as DatabaseId } as FindOptions<BaseEntity>,
    );

    expect(res.success).toBe(true);
    if (res.success) expect(res.data).toBeNull();
    expect(runHooks).toHaveBeenCalledWith("after", "find", "posts", null, expect.anything());
    expect(findById).not.toHaveBeenCalled();
  });
});
