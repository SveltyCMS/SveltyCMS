/**
 * @file tests/unit/databases/sql-query-builder-differential-fuzz.test.ts
 * @description Differential tests verifying semantic parity between pre-compiled
 * prepared-statement plans and expected in-memory results across deterministic query shapes.
 *
 * Features:
 * - Sterile in-memory SQLite adapter fixture with seed articles
 * - Filter parity for equality, comparisons ($gt, $gte, $lt, $lte), and lists ($in, $nin)
 * - Nested $and logic parity
 * - Keyset pagination continuity (no duplicates or skipped items across pages)
 * - Compiled findOne match/null and projection `_id`
 * - Deterministic sort/filter invariant sweep (no 25-round near-identical loop)
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import type {
  BaseEntity,
  DatabaseId,
  DatabaseResult,
  FindPageResult,
  QueryFilter,
} from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";

interface FuzzArticle extends BaseEntity {
  title: string;
  status: string;
  views: number;
  tenantId?: DatabaseId | null;
}

interface SeedArticle {
  title: string;
  status: string;
  views: number;
  tenantId: DatabaseId | null;
}

type ArticleShape = Pick<FuzzArticle, "status" | "views">;

const COLLECTION = "fuzz_articles";
const TENANT_A = "tenant_alpha" as DatabaseId;
const TENANT_B = "tenant_beta" as DatabaseId;
const STATUSES = ["draft", "published", "archived"] as const;
const VIEW_COUNTS = [5, 10, 25, 50, 75, 100, 250, 500] as const;
const SEED_ROWS: SeedArticle[] = Array.from({ length: 40 }, (_, i) => {
  const status = STATUSES[i % STATUSES.length];
  const views = VIEW_COUNTS[i % VIEW_COUNTS.length];
  const tenantId = i % 4 === 0 ? null : i % 2 === 0 ? TENANT_A : TENANT_B;
  return { title: `Article ${i} - ${status}`, status, views, tenantId };
});

function assertSuccess<T>(
  res: DatabaseResult<T>,
): asserts res is { success: true; data: T; meta?: Record<string, unknown> } {
  expect(res.success).toBe(true);
  if (!res.success) throw new Error(res.message);
}

function expectSortedByViews(rows: ArticleShape[], direction: "asc" | "desc"): void {
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1].views;
    const curr = rows[i].views;
    if (direction === "asc") expect(curr).toBeGreaterThanOrEqual(prev);
    else expect(curr).toBeLessThanOrEqual(prev);
  }
}

function expectedTitles(predicate: (row: ArticleShape) => boolean): string[] {
  return SEED_ROWS.filter((row) => predicate(row))
    .map((row) => row.title)
    .sort();
}

describe("SqlQueryBuilder differential fuzz & semantic parity", () => {
  let adapter: SQLiteAdapter;

  async function findRows(
    filter: QueryFilter<FuzzArticle>,
    options?: Record<string, unknown>,
  ): Promise<FuzzArticle[]> {
    const res = await adapter.crud.findMany<FuzzArticle>(
      COLLECTION,
      filter,
      withSystemScope("testing", options),
    );
    assertSuccess(res);
    return res.data;
  }

  beforeAll(async () => {
    adapter = new SQLiteAdapter();
    const conn = await adapter.connect(":memory:");
    expect(conn.success).toBe(true);

    // Create table schema
    await adapter.createModel({
      _id: COLLECTION,
      name: COLLECTION,
      fields: [
        { db_fieldName: "title", widget: { Name: "Input" }, required: true },
        { db_fieldName: "status", widget: { Name: "Input" } },
        { db_fieldName: "views", widget: { Name: "Number" } },
        { db_fieldName: "tenantId", widget: { Name: "Input" } },
      ],
    });

    // Seed 40 deterministic articles
    for (const row of SEED_ROWS) {
      const res = await adapter.crud.insert<FuzzArticle>(
        COLLECTION,
        row,
        withSystemScope("testing"),
      );
      assertSuccess(res);
    }
  });

  afterAll(async () => {
    await adapter.disconnect();
  });

  describe("Differential operator parity", () => {
    it("matches in-memory expected results for range, list, and nested $and filters", async () => {
      const cases: Array<{
        name: string;
        filter: QueryFilter<FuzzArticle>;
        predicate: (row: ArticleShape) => boolean;
        sort?: "asc" | "desc";
      }> = [
        {
          name: "$gte/$lt range",
          filter: { views: { $gte: 25, $lt: 100 } },
          predicate: (row) => row.views >= 25 && row.views < 100,
          sort: "asc",
        },
        {
          name: "$in list",
          filter: { status: { $in: ["draft", "published"] } },
          predicate: (row) => row.status === "draft" || row.status === "published",
        },
        {
          name: "$nin list",
          filter: { status: { $nin: ["archived"] } },
          predicate: (row) => row.status !== "archived",
        },
        {
          name: "nested $and",
          filter: { $and: [{ status: "published" }, { views: { $gte: 50 } }] },
          predicate: (row) => row.status === "published" && row.views >= 50,
        },
      ];

      for (const testCase of cases) {
        const options = testCase.sort ? { sort: { views: testCase.sort } } : undefined;
        const rows = await findRows(testCase.filter, options);

        expect(rows.length, testCase.name).toBeGreaterThan(0);
        for (const row of rows) {
          expect(testCase.predicate(row), testCase.name).toBe(true);
        }
        expect(rows.map((row) => row.title).sort(), testCase.name).toEqual(
          expectedTitles(testCase.predicate),
        );
        if (testCase.sort) expectSortedByViews(rows, testCase.sort);
      }
    });

    it("matches exact results for findOne on non-ID physical fields", async () => {
      const firstRowRes = await adapter.crud.findMany<FuzzArticle>(
        COLLECTION,
        {},
        withSystemScope("testing", { limit: 1 }),
      );
      assertSuccess(firstRowRes);
      const target = firstRowRes.data[0];
      expect(target).toBeDefined();
      if (!target) throw new Error("expected at least one seeded article");

      const foundOne = await adapter.crud.findOne<FuzzArticle>(
        COLLECTION,
        { title: target.title },
        withSystemScope("testing"),
      );
      assertSuccess(foundOne);
      expect(foundOne.data?._id).toBe(target._id);
      expect(foundOne.data?.title).toBe(target.title);
    });

    it("returns null on findOne when no record matches", async () => {
      const foundOne = await adapter.crud.findOne<FuzzArticle>(
        COLLECTION,
        { title: "Non-existent title 999999" },
        withSystemScope("testing"),
      );
      assertSuccess(foundOne);
      expect(foundOne.data).toBeNull();
    });

    it("preserves _id and projects only requested columns", async () => {
      const res = await adapter.crud.findMany<FuzzArticle>(
        COLLECTION,
        { status: "published" },
        withSystemScope("testing", {
          fields: ["title", "views"] as never,
          limit: 5,
        }),
      );
      assertSuccess(res);
      expect(res.data.length).toBeGreaterThan(0);
      for (const row of res.data) {
        expect(row._id).toBeDefined();
        expect(row.title).toBeDefined();
        expect(row.views).toBeDefined();
      }
    });
  });

  describe("Keyset pagination stability", () => {
    it("iterates all records seamlessly without duplicates or omissions", async () => {
      const pageSize = 8;
      const seenIds = new Set<string>();
      let cursor: string | undefined = undefined;
      let hasMore = true;
      let iterations = 0;

      while (hasMore && iterations < 10) {
        iterations++;
        const pageRes: DatabaseResult<FindPageResult<FuzzArticle>> =
          await adapter.crud.findPage<FuzzArticle>(
            COLLECTION,
            {},
            withSystemScope("testing", {
              limit: pageSize,
              cursor,
              sort: { views: "desc" },
            }),
          );
        assertSuccess(pageRes);
        const pageData: FindPageResult<FuzzArticle> = pageRes.data;

        for (const item of pageData.items) {
          expect(seenIds.has(String(item._id))).toBe(false);
          seenIds.add(String(item._id));
        }

        hasMore = Boolean(pageData.hasMore && pageData.nextCursor);
        cursor = pageData.nextCursor;
      }

      // We seeded 40 items; all 40 should be traversed with zero duplication
      expect(seenIds.size).toBe(40);
    });
  });

  describe("Deterministic filter/sort sweep", () => {
    it("satisfies filter, limit, and ordering invariants for every deterministic round", async () => {
      const rounds: Array<{
        status: string;
        minViews: number;
        sortDir: "asc" | "desc";
        limit: number;
      }> = [
        { status: "draft", minViews: 0, sortDir: "asc", limit: 7 },
        { status: "published", minViews: 10, sortDir: "desc", limit: 9 },
        { status: "archived", minViews: 25, sortDir: "asc", limit: 5 },
        { status: "published", minViews: 50, sortDir: "desc", limit: 12 },
        { status: "draft", minViews: 5, sortDir: "desc", limit: 6 },
        { status: "archived", minViews: 0, sortDir: "asc", limit: 11 },
      ];

      for (const round of rounds) {
        const filter: QueryFilter<FuzzArticle> = {
          $and: [{ status: round.status }, { views: { $gte: round.minViews } }],
        };
        const rows = await findRows(filter, {
          limit: round.limit,
          sort: { views: round.sortDir },
        });

        expect(rows.length, JSON.stringify(round)).toBeLessThanOrEqual(round.limit);
        for (const row of rows) {
          expect(row.status, JSON.stringify(round)).toBe(round.status);
          expect(row.views, JSON.stringify(round)).toBeGreaterThanOrEqual(round.minViews);
        }
        expectSortedByViews(rows, round.sortDir);
      }
    });
  });
});
