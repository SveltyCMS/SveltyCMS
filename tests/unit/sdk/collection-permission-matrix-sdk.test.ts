/**
 * @file tests/unit/sdk/collection-permission-matrix-sdk.test.ts
 * @description SDK read-lane regressions for the per-collection role permission
 * matrix (`collection.permissions`). A named non-admin role with a falsy `view`
 * must yield an empty result for every read lane (`find`, `count`, `findById`,
 * `findStreaming`), while a grant (or absent matrix) leaves the lane untouched.
 *
 * These pin the deny fast-paths introduced alongside the handler gate and kill
 * the `=== "deny"` condition mutant in `findStreaming` from both directions.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { clearSchemaCache } from "@src/services/sdk/namespaces/collections/schema-store";
import { BaseAdapter } from "@src/databases/core/base-adapter";
import type { ICrudAdapter } from "@src/databases/db-interface";

// Same fake boundary as collections-namespace-perf.test.ts so the lazy DB
// module never resolves the real adapter.
vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { logEvent: vi.fn().mockResolvedValue(undefined) },
  AuditEventType: { WORKFLOW_TRANSITION: "workflow.transition" },
}));
vi.mock("@src/databases/db", () => ({ dbAdapter: {} }));

/** Minimal in-memory adapter — only the CRUD lanes the tests exercise. */
class TestAdapter extends BaseAdapter {
  type = "sqlite" as any;
  constructor(public crud: ICrudAdapter) {
    super();
    this.connected = true;
  }
  async connect(): Promise<{ success: boolean; data: undefined }> {
    return { success: true, data: undefined };
  }
  async disconnect(): Promise<{ success: boolean; data: undefined }> {
    return { success: true, data: undefined };
  }
  get batch(): any {
    return {};
  }
}

function crudWith(overrides: Record<string, unknown>): ICrudAdapter {
  return {
    findMany: vi.fn(async () => ({ success: true, data: [], total: 0 })),
    findOne: vi.fn(async () => ({ success: true, data: null })),
    insert: vi.fn(async () => ({ success: true, data: {} })),
    update: vi.fn(async () => ({ success: true, data: {} })),
    delete: vi.fn(async () => ({ success: true, data: undefined })),
    count: vi.fn(async () => ({ success: true, data: 0 })),
    streamMany: vi.fn(async () => ({ success: true, data: [] })),
    ...overrides,
  } as unknown as ICrudAdapter;
}

const baseSchema = {
  _id: "Articles",
  name: "Articles",
  slug: "articles",
  fields: [{ db_fieldName: "title", name: "Title" }],
  status: "published",
};

const editorUser = { _id: "u1", role: "editor" };

afterEach(() => {
  CollectionsNamespace.evictRequestCache();
  clearSchemaCache();
});

describe("findStreaming matrix deny", () => {
  it("yields no entries when the matrix denies view for a named role", async () => {
    const streamMany = vi.fn(async () => ({ success: true, data: [] }));
    const crud = crudWith({ streamMany });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("StreamDenied", {
      ...baseSchema,
      _id: "StreamDenied",
      permissions: { editor: { view: false } },
    } as any);

    const stream = await ns.findStreaming("StreamDenied", {
      user: editorUser,
      roles: [],
    } as any);

    const rows: unknown[] = [];
    for await (const row of stream) rows.push(row);
    expect(rows).toHaveLength(0);
    expect(streamMany).not.toHaveBeenCalled();
  });

  it("streams rows when the matrix grants view (positive control)", async () => {
    const streamMany = vi.fn(async () => ({
      success: true,
      data: (async function* () {
        yield { _id: "doc-1", title: "Article 1" };
      })(),
    }));
    const crud = crudWith({ streamMany });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("StreamAllowed", {
      ...baseSchema,
      _id: "StreamAllowed",
      permissions: { editor: { view: true } },
    } as any);

    const stream = await ns.findStreaming("StreamAllowed", {
      user: editorUser,
      roles: [],
    } as any);

    const rows: unknown[] = [];
    for await (const row of stream) rows.push(row);
    expect(rows).toHaveLength(1);
    expect(streamMany).toHaveBeenCalled();
  });
});

describe("count matrix deny", () => {
  it("returns 0 when the matrix denies view for a named role", async () => {
    const crud = crudWith({});
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("CountDenied", {
      ...baseSchema,
      _id: "CountDenied",
      permissions: { editor: { view: false } },
    } as any);

    const result = (await ns.count("CountDenied", { user: editorUser } as any)) as {
      success: boolean;
      data: number;
    };
    expect(result.success).toBe(true);
    expect(result.data).toBe(0);
    expect(crud.count).not.toHaveBeenCalled();
  });

  it("returns the adapter count when the matrix grants view (positive control)", async () => {
    const count = vi.fn(async () => ({ success: true, data: 5 }));
    const crud = crudWith({ count });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("CountAllowed", {
      ...baseSchema,
      _id: "CountAllowed",
      permissions: { editor: { view: true } },
    } as any);

    const result = (await ns.count("CountAllowed", { user: editorUser } as any)) as {
      success: boolean;
      data: number;
    };
    expect(result.data).toBe(5);
    expect(count).toHaveBeenCalled();
  });
});

describe("find matrix deny", () => {
  it("returns an empty list when the matrix denies view for a named role", async () => {
    const findMany = vi.fn(async () => ({ success: true, data: [], total: 0 }));
    const crud = crudWith({ findMany });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("FindDenied", {
      ...baseSchema,
      _id: "FindDenied",
      permissions: { editor: { view: false } },
    } as any);

    const result = await ns.find("FindDenied", { user: editorUser } as any);
    expect(result.success).toBe(true);
    expect(result.data).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns rows when the matrix grants view (positive control)", async () => {
    const findMany = vi.fn(async () => ({
      success: true,
      data: [{ _id: "doc-1", title: "Article 1" }],
      total: 1,
    }));
    const crud = crudWith({ findMany });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("FindAllowed", {
      ...baseSchema,
      _id: "FindAllowed",
      permissions: { editor: { view: true } },
    } as any);

    const result = await ns.find("FindAllowed", {
      user: editorUser,
      bypassCache: true,
      bypassRequestCache: true,
      limit: 5,
    } as any);
    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(1);
  });
});

describe("findById matrix deny", () => {
  it("returns null when the matrix denies view for a named role", async () => {
    const findOne = vi.fn(async () => ({ success: true, data: null }));
    const crud = crudWith({ findOne });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("DetailDenied", {
      ...baseSchema,
      _id: "DetailDenied",
      permissions: { editor: { view: false } },
    } as any);

    const result = await ns.findById("DetailDenied", "doc-1", {
      user: editorUser,
      bypassRequestCache: true,
    } as any);
    expect(result.success).toBe(true);
    expect(result.data).toBeNull();
    expect(findOne).not.toHaveBeenCalled();
  });

  it("returns the row when the matrix grants view (positive control)", async () => {
    const findOne = vi.fn(async () => ({
      success: true,
      data: { _id: "doc-1", title: "Doc" },
    }));
    const crud = crudWith({ findOne });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as any);
    await ns.registerSchema("DetailAllowed", {
      ...baseSchema,
      _id: "DetailAllowed",
      permissions: { editor: { view: true } },
    } as any);

    const result = await ns.findById("DetailAllowed", "doc-1", {
      user: editorUser,
    } as any);
    expect(result.success).toBe(true);
    expect((result.data as { _id?: string })._id).toBe("doc-1");
  });
});
