/**
 * @file tests/unit/sdk/collections-status-facets.test.ts
 * @description Unit tests for collection status facet calculation and scoping (F-016).
 *
 * Features:
 * - Preserves sibling status counts when filtering by a specific status (even with 0 matches)
 * - Scopes facet counts by active search, non-status filters, and publication clamping
 * - Attaches full `buildCollectionCacheTags` tags so physical or logical invalidations clear facets
 */

import { describe, expect, it, vi } from "vitest";

const { getOrSetSWRMock } = vi.hoisted(() => ({
  getOrSetSWRMock: vi.fn(async (_key: string, fn: () => Promise<unknown>, ..._rest: unknown[]) =>
    fn(),
  ),
}));

vi.mock("@src/databases/cache/cache-service", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const base = (actual.cacheService ?? {}) as Record<string, unknown>;
  const patched = {
    ...base,
    get: vi.fn(async () => null),
    getSync: vi.fn(() => null),
    set: vi.fn(async () => {}),
    setSync: vi.fn(() => {}),
    isNegativeHit: vi.fn(() => false),
    recordMiss: vi.fn(() => {}),
    getCollectionEpoch: vi.fn(() => 0),
    bumpCollectionEpoch: vi.fn(() => 1),
    coalesceQuery: vi.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
    getOrSetSWR: getOrSetSWRMock,
  };
  return { ...actual, cacheService: patched, default: patched };
});

import {
  executeFind,
  getStatusFacets,
  type CollectionsReadContext,
} from "@src/services/sdk/namespaces/collections/find-many";
import { evictRequestCache } from "@src/services/sdk/namespaces/collections/request-cache";
import type { DatabaseId, Schema } from "@src/content/types";
import type { IDBAdapter } from "@src/databases/db-interface";

interface MockDoc {
  _id: string;
  tenantId: string;
  status: string;
  title: string;
  category: string;
}

function matchesDoc(row: MockDoc, filter: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or" && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesDoc(row, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (key === "$and" && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesDoc(row, sub as Record<string, unknown>))) return false;
      continue;
    }
    const raw = (row as unknown as Record<string, unknown>)[key];
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      const op = cond as Record<string, unknown>;
      if ("$contains" in op) {
        if (
          !String(raw ?? "")
            .toLowerCase()
            .includes(String(op.$contains).toLowerCase())
        ) {
          return false;
        }
        continue;
      }
      if ("$in" in op && Array.isArray(op.$in)) {
        if (!op.$in.includes(raw)) return false;
        continue;
      }
    }
    if (raw !== cond) return false;
  }
  return true;
}

function createHarness(docs: MockDoc[]) {
  const schema = {
    _id: "blog-posts",
    name: "Blog Posts",
    fields: [
      { label: "title", db_fieldName: "title", widget: { Name: "Input" } },
      { label: "category", db_fieldName: "category", widget: { Name: "Input" } },
    ],
  } as unknown as Schema;

  const adapter = {
    type: "sqlite",
    crud: {
      findMany: vi.fn(async (_table: string, query: Record<string, unknown>) => ({
        success: true,
        data: docs.filter((d) => matchesDoc(d, query)),
      })),
      count: vi.fn(async (_table: string, query: Record<string, unknown>) => ({
        success: true,
        data: docs.filter((d) => matchesDoc(d, query)).length,
      })),
    },
    queryBuilder: vi.fn(),
  } as unknown as IDBAdapter;

  const ctx: CollectionsReadContext = {
    _dbAdapter: adapter,
    schemaOf: async () => schema,
    getCollectionName: (id: string) => `collection_${id.replace(/-/g, "")}`,
  };

  return { ctx, schema };
}

const ADMIN_USER = { _id: "u-admin", role: "admin", isAdmin: true };
const GUEST_USER = { _id: "u-guest", role: "guest", isAdmin: false, permissions: [] };

const SAMPLE_DOCS: MockDoc[] = [
  { _id: "1", tenantId: "t1", status: "publish", title: "Alpha Launch", category: "news" },
  { _id: "2", tenantId: "t1", status: "publish", title: "Beta Release", category: "guides" },
  { _id: "3", tenantId: "t1", status: "unpublish", title: "Alpha Draft", category: "news" },
];

describe("collection status facets consistency (F-016)", () => {
  it("strips caller status filter from facets so All and sibling chips remain accurate even when filtered total is 0", async () => {
    const { ctx, schema } = createHarness(SAMPLE_DOCS);

    const publishView = await executeFind(ctx, "blog-posts", {
      collection: schema,
      tenantId: "t1" as DatabaseId,
      user: ADMIN_USER,
      filter: { status: "publish" },
      includeCount: true,
      includeFacets: true,
    });
    expect(publishView.pagination?.totalItems).toBe(2);
    expect(publishView.facets).toEqual({
      publish: 2,
      draft: 0,
      unpublish: 1,
      schedule: 0,
      archive: 0,
    });

    const allView = await executeFind(ctx, "blog-posts", {
      collection: schema,
      tenantId: "t1" as DatabaseId,
      user: ADMIN_USER,
      filter: {},
      includeCount: true,
      includeFacets: true,
    });
    expect(allView.pagination?.totalItems).toBe(3);
    expect(allView.facets).toEqual({
      publish: 2,
      draft: 0,
      unpublish: 1,
      schedule: 0,
      archive: 0,
    });

    const zeroDraftView = await executeFind(ctx, "blog-posts", {
      collection: schema,
      tenantId: "t1" as DatabaseId,
      user: ADMIN_USER,
      filter: { status: "draft" },
      includeCount: true,
      includeFacets: true,
    });
    expect(zeroDraftView.pagination?.totalItems).toBe(0);
    expect(zeroDraftView.facets).toEqual({
      publish: 2,
      draft: 0,
      unpublish: 1,
      schedule: 0,
      archive: 0,
    });
  });

  it("scopes facets by search and non-status filters so bucket sum equals listed totalItems", async () => {
    const { ctx, schema } = createHarness(SAMPLE_DOCS);

    const searched = await executeFind(ctx, "blog-posts", {
      collection: schema,
      tenantId: "t1" as DatabaseId,
      user: ADMIN_USER,
      search: "Alpha",
      includeCount: true,
      includeFacets: true,
    });

    expect(searched.pagination?.totalItems).toBe(2);
    expect(searched.facets).toEqual({
      publish: 1,
      draft: 0,
      unpublish: 1,
      schedule: 0,
      archive: 0,
    });
  });

  it("clamps facets for unprivileged users to readable publication statuses", async () => {
    const { ctx, schema } = createHarness(SAMPLE_DOCS);

    const guestView = await executeFind(ctx, "blog-posts", {
      collection: schema,
      tenantId: "t1" as DatabaseId,
      user: GUEST_USER,
      includeCount: true,
      includeFacets: true,
    });

    expect(guestView.pagination?.totalItems).toBe(2);
    expect(guestView.facets).toEqual({
      publish: 2,
      draft: 0,
      unpublish: 0,
      schedule: 0,
      archive: 0,
    });
  });

  it("registers physical and logical collection cache tags on standalone getStatusFacets", async () => {
    const { ctx, schema } = createHarness(SAMPLE_DOCS);
    getOrSetSWRMock.mockClear();

    await getStatusFacets(ctx, schema, {
      tenantId: "t1" as DatabaseId,
      user: ADMIN_USER,
    });

    expect(getOrSetSWRMock).toHaveBeenCalled();
    const lastCall = getOrSetSWRMock.mock.calls.at(-1);
    const tags = lastCall?.[6] as string[] | undefined;
    expect(tags).toEqual(
      expect.arrayContaining([
        "collection",
        "collection:blog-posts",
        "count:blog-posts",
        "collection:collection_blogposts",
        "count:collection_blogposts",
      ]),
    );
  });

  it("serves executeFind facets from a fresh cache instead of bypassing it", async () => {
    const { ctx, schema } = createHarness(SAMPLE_DOCS);
    // Earlier tests warm the module-level L1 request cache for this same query.
    evictRequestCache();
    getOrSetSWRMock.mockClear();

    const view = await executeFind(ctx, "blog-posts", {
      collection: schema,
      tenantId: "t1" as DatabaseId,
      user: ADMIN_USER,
      includeCount: true,
      includeFacets: true,
    });

    expect(view.facets?.publish).toBe(2);
    const facetCall = getOrSetSWRMock.mock.calls.find((call) =>
      String(call[0]).includes(":facets:"),
    );
    expect(facetCall).toBeDefined();
    // Fresh mode: the stale-while-revalidate window collapses to the TTL, so a
    // cached facet set is reused only while fresh and never served stale after
    // a write invalidates its collection tags.
    expect(facetCall?.[3]).toBe(facetCall?.[2]);
  });

  it("bypasses the facet cache only when the list request asks for a refresh", async () => {
    const { ctx, schema } = createHarness(SAMPLE_DOCS);
    evictRequestCache();
    getOrSetSWRMock.mockClear();

    const view = await executeFind(ctx, "blog-posts", {
      collection: schema,
      tenantId: "t1" as DatabaseId,
      user: ADMIN_USER,
      bypassCache: true,
      includeCount: true,
      includeFacets: true,
    });

    expect(view.facets?.publish).toBe(2);
    expect(getOrSetSWRMock.mock.calls.some((call) => String(call[0]).includes(":facets:"))).toBe(
      false,
    );
  });
});
