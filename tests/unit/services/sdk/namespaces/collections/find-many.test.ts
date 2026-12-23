/**
 * @file tests/unit/services/sdk/namespaces/collections/find-many.test.ts
 * @description Multi-row read pipeline coverage: the cross-collection search
 * aggregation (in-memory query filter, meta hoisting, widget deferral, sort and
 * page slicing) and the plugin SSR hook merge on the list path.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Schema } from "@src/content/types";
import type { IDBAdapter } from "@src/databases/db-interface";
import type { ContentSystem } from "@src/services/sdk/namespaces/collections/schema-store";
import { widgetRegistryService } from "@src/services/core/widget-registry-service";

const cacheServiceMock = vi.hoisted(() => ({
  get: vi.fn(async () => undefined),
  getSync: vi.fn(() => undefined),
  set: vi.fn(async () => {}),
  getOrSetSWR: vi.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
  coalesceQuery: vi.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
  isNegativeHit: vi.fn(() => false),
  recordMiss: vi.fn(() => {}),
}));

const pluginRegistryMock = vi.hoisted(() => ({
  hasAnySSRHook: vi.fn(() => false),
  getSSRHooks: vi.fn(
    async () => [] as Array<(ctx: unknown, data: unknown[]) => Promise<unknown[]>>,
  ),
}));

const applyWidgetPipelineMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@src/databases/cache/cache-service", () => ({ cacheService: cacheServiceMock }));
vi.mock("@src/plugins", () => ({ pluginRegistry: pluginRegistryMock }));
vi.mock("@src/services/sdk/namespaces/collections/write-pipeline", () => ({
  applyWidgetPipeline: applyWidgetPipelineMock,
}));

import { executeFind, executeSearch } from "@src/services/sdk/namespaces/collections/find-many";

function makeSchema(overrides: Partial<Schema> = {}): Schema {
  return {
    _id: "posts",
    name: "Posts",
    label: "Posts",
    fields: [{ db_fieldName: "title", name: "title", type: "string", widget: { Name: "Input" } }],
    ...overrides,
  } as Schema;
}

interface MockAdapter {
  crud: {
    findMany: ReturnType<typeof vi.fn>;
    findOne: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
  };
  queryBuilder: ReturnType<typeof vi.fn>;
  collection: { createModel: ReturnType<typeof vi.fn> };
}

function makeAdapter(): MockAdapter {
  return {
    crud: {
      findMany: vi.fn(async () => ({ success: true, data: [] })),
      findOne: vi.fn(async () => ({ success: true, data: null })),
      count: vi.fn(async () => ({ success: true, data: 0 })),
    },
    queryBuilder: vi.fn(),
    collection: { createModel: vi.fn(async () => {}) },
  };
}

function makeReadCtx(adapter: MockAdapter) {
  return {
    _dbAdapter: adapter as unknown as IDBAdapter,
    schemaOf: vi.fn(async (id: string) => makeSchema({ _id: id })),
    getCollectionName: (id: string) => `collection_${id}`,
  };
}

function makeSearchCtx(adapter: MockAdapter, collections: Schema[]) {
  const contentSystem = {
    getCollections: vi.fn(async () => collections),
    getCollection: vi.fn(async (id: string) => collections.find((c) => c._id === id) ?? null),
  };
  return {
    ...makeReadCtx(adapter),
    getContentSystem: vi.fn(async () => contentSystem as unknown as ContentSystem),
  };
}

describe("executeSearch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyWidgetPipelineMock.mockResolvedValue(undefined);
    cacheServiceMock.getOrSetSWR.mockImplementation(async (_k, fn) => fn());
    cacheServiceMock.coalesceQuery.mockImplementation(async (_k, fn) => fn());
  });

  it("filters matches in-memory, hoists collection meta, sorts and paginates", async () => {
    const adapter = makeAdapter();
    adapter.crud.findMany.mockResolvedValue({
      success: true,
      data: [
        { _id: "e2", title: "Beta", updatedAt: "2026-01-02T00:00:00.000Z" },
        { _id: "e1", title: "Alpha", updatedAt: "2026-01-01T00:00:00.000Z" },
      ],
    });
    const ctx = makeSearchCtx(adapter, [makeSchema()]);

    const result = await executeSearch(ctx, "alp", {
      collections: ["posts"],
      sortField: "updatedAt",
      sortDirection: "asc",
    });

    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]._id).toBe("e1");
    expect(result.items[0]._collection).toEqual({ id: "posts", name: "Posts", label: "Posts" });
    expect(result.page).toBe(1);
    expect(result.totalPages).toBe(1);
  });

  it("returns no results for an empty findMany and skips the row map", async () => {
    const adapter = makeAdapter();
    adapter.crud.findMany.mockResolvedValue({ success: true, data: [] });
    const ctx = makeSearchCtx(adapter, [makeSchema()]);

    const result = await executeSearch(ctx, "anything", { collections: ["posts"] });

    expect(result.total).toBe(0);
    expect(result.items).toEqual([]);
  });

  it("orders multiple matches by an ISO date sort field", async () => {
    const adapter = makeAdapter();
    adapter.crud.findMany.mockResolvedValue({
      success: true,
      data: [
        { _id: "e1", title: "Alpha", updatedAt: "2026-01-01T00:00:00.000Z" },
        { _id: "e2", title: "Beta", updatedAt: "2026-01-02T00:00:00.000Z" },
      ],
    });
    const ctx = makeSearchCtx(adapter, [makeSchema()]);

    const result = await executeSearch(ctx, "", {
      collections: ["posts"],
      sortField: "updatedAt",
      sortDirection: "desc",
    });

    expect(result.items.map((item) => item._id)).toEqual(["e2", "e1"]);
  });

  it("orders multiple matches by a numeric sort field", async () => {
    const adapter = makeAdapter();
    adapter.crud.findMany.mockResolvedValue({
      success: true,
      data: [
        { _id: "e1", title: "Alpha", views: 10 },
        { _id: "e2", title: "Beta", views: 5 },
      ],
    });
    const ctx = makeSearchCtx(adapter, [makeSchema()]);

    const result = await executeSearch(ctx, "", {
      collections: ["posts"],
      sortField: "views",
      sortDirection: "asc",
    });

    expect(result.items.map((item) => item._id)).toEqual(["e2", "e1"]);
  });

  it("defers widget transforms when sorting on a system field with active widgets", async () => {
    vi.spyOn(widgetRegistryService, "getWidgetSync").mockReturnValue({
      modifyRequest: () => {},
    } as never);

    const adapter = makeAdapter();
    adapter.crud.findMany.mockResolvedValue({
      success: true,
      data: [{ _id: "e1", title: "Alpha", updatedAt: "2026-01-01T00:00:00.000Z" }],
    });
    const schema = makeSchema({
      fields: [
        { db_fieldName: "title", name: "title", type: "string", widget: { Name: "RichText" } },
      ],
    });
    const ctx = makeSearchCtx(adapter, [schema]);

    const result = await executeSearch(ctx, "", {
      collections: ["posts"],
      sortField: "updatedAt",
      sortDirection: "desc",
    });

    expect(result.items).toHaveLength(1);
    expect(applyWidgetPipelineMock).toHaveBeenCalledTimes(1);
  });

  it("transforms before sorting on a non-system sort field with active widgets", async () => {
    vi.spyOn(widgetRegistryService, "getWidgetSync").mockReturnValue({
      modifyRequest: () => {},
    } as never);

    const adapter = makeAdapter();
    adapter.crud.findMany.mockResolvedValue({
      success: true,
      data: [{ _id: "e1", title: "Alpha" }],
    });
    const schema = makeSchema({
      fields: [
        { db_fieldName: "views", name: "views", type: "number", widget: { Name: "RichText" } },
      ],
    });
    const ctx = makeSearchCtx(adapter, [schema]);

    const result = await executeSearch(ctx, "", {
      collections: ["posts"],
      sortField: "views",
      sortDirection: "asc",
    });

    expect(result.items).toHaveLength(1);
    expect(applyWidgetPipelineMock).toHaveBeenCalledTimes(1);
  });
});

describe("executeFind: plugin SSR hooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyWidgetPipelineMock.mockResolvedValue(undefined);
    cacheServiceMock.coalesceQuery.mockImplementation(async (_k, fn) => fn());
    pluginRegistryMock.hasAnySSRHook.mockReturnValue(true);
    pluginRegistryMock.getSSRHooks.mockResolvedValue([]);
  });

  it("merges hook data onto matching rows by entryId", async () => {
    pluginRegistryMock.getSSRHooks.mockResolvedValue([
      async (_ctx: unknown, _data: unknown[]) => [
        { entryId: "e1", data: { seoTitle: "SEO Title" } },
      ],
    ]);

    const adapter = makeAdapter();
    adapter.crud.findMany.mockResolvedValue({
      success: true,
      data: [{ _id: "e1", title: "Hello" }],
    });
    adapter.crud.count.mockResolvedValue({ success: true, data: 1 });
    const ctx = makeReadCtx(adapter);

    const result = await executeFind(ctx, "posts", { includeCount: true, bypassCache: true });

    expect(result.success).toBe(true);
    expect(result.data[0].pluginData).toEqual({ seoTitle: "SEO Title" });
  });
});
