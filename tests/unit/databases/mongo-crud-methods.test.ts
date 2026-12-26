/**
 * @file tests/unit/databases/mongo-crud-methods.test.ts
 * @description Unit tests for MongoCrudMethods: aggregation hardening, date coercion,
 * facet list pipelines, streaming reads, upsert-one round-trips, and bulk write concerns.
 *
 * Features:
 * - Aggregation pipeline hardening (allowDiskUse, tenant filters, captured stages)
 * - Date coercion in filters and pipelines
 * - Facet list aggregation and fallback behavior
 * - Streaming many-result reads
 * - Upsert-one round-trip and permanent deleteMany fallback
 * - Write-concern normalization for bulk operations
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";
import type { BaseQueryOptions, DatabaseResult } from "@src/databases/db-interface";
import { encodePageCursor } from "@src/databases/core/page-utils";
import type { DatabaseId } from "@src/content/types";
import { logger } from "@utils/logger";

describe("mongo-aggregation-hardening", () => {
  function makeHarness() {
    const pipelineSpy = vi.fn();
    const allowDiskUse = vi.fn();
    const exec = vi.fn().mockResolvedValue([]);
    const chain: Record<string, unknown> = { exec };
    chain.allowDiskUse = (value: boolean) => {
      allowDiskUse(value);
      return chain;
    };
    const aggregate = vi.fn((pipeline: Record<string, unknown>[]) => {
      pipelineSpy(pipeline);
      return chain;
    });
    const model = {
      aggregate,
      collection: { name: "posts" },
      schema: { strict: false, paths: {}, path: () => undefined },
    } as never;
    const crud = new MongoCrudMethods<never>(model, { mapQuery: (q: unknown) => q });
    return { crud, aggregate, pipelineSpy, allowDiskUse, exec };
  }

  const TENANT_FILTER = { tenantId: "tenant-1", isDeleted: { $ne: true } };

  interface CapturedStage {
    $match?: Record<string, unknown>;
    $lookup?: { pipeline?: CapturedStage[] };
    $facet?: Record<string, CapturedStage[]>;
    $unionWith?: string | { coll?: string; pipeline?: CapturedStage[] };
    $sort?: Record<string, unknown>;
    $count?: string;
  }

  const OPTIONS = { tenantId: "tenant-1" } as BaseQueryOptions;

  describe("MongoCrudMethods.aggregate memory + tenant hardening", () => {
    const originalAllowDiskUse = process.env.MONGODB_ALLOW_DISK_USE;

    afterEach(() => {
      if (originalAllowDiskUse === undefined) delete process.env.MONGODB_ALLOW_DISK_USE;
      else process.env.MONGODB_ALLOW_DISK_USE = originalAllowDiskUse;
    });

    it("defaults allowDiskUse to true so large aggregations can spill", async () => {
      delete process.env.MONGODB_ALLOW_DISK_USE;
      const h = makeHarness();

      const res = await h.crud.aggregate([], OPTIONS);

      expect(res.success).toBe(true);
      expect(h.allowDiskUse).toHaveBeenCalledWith(true);
      expect(h.pipelineSpy.mock.calls[0][0]).toEqual([{ $match: TENANT_FILTER }]);
    });

    it("honors MONGODB_ALLOW_DISK_USE=false", async () => {
      process.env.MONGODB_ALLOW_DISK_USE = "false";
      const h = makeHarness();

      await h.crud.aggregate([], OPTIONS);

      expect(h.allowDiskUse).toHaveBeenCalledWith(false);
    });

    it("deep-clones the input pipeline and injects tenant match into nested pipelines", async () => {
      const h = makeHarness();
      const input = [
        {
          $lookup: {
            from: "other",
            as: "items",
            pipeline: [{ $match: { status: "published" } }],
          },
        },
        {
          $facet: {
            recent: [{ $sort: { createdAt: -1 } }],
            totals: [{ $count: "n" }],
          },
        },
        {
          $unionWith: {
            coll: "archive",
            pipeline: [{ $match: { archived: true } }],
          },
        },
        { $unionWith: "legacy_items" },
      ];
      const snapshot = JSON.parse(JSON.stringify(input));

      const res = await h.crud.aggregate(input, OPTIONS);

      expect(res.success).toBe(true);
      // Caller-owned pipeline must be untouched.
      expect(input).toEqual(snapshot);

      const pipeline = h.pipelineSpy.mock.calls[0][0] as CapturedStage[];
      expect(pipeline[0]).toEqual({ $match: TENANT_FILTER });
      expect(pipeline[1].$lookup?.pipeline?.[0]).toEqual({ $match: TENANT_FILTER });
      expect(pipeline[2].$facet?.recent?.[0]).toEqual({ $match: TENANT_FILTER });
      expect(pipeline[2].$facet?.totals?.[0]).toEqual({ $match: TENANT_FILTER });
      expect((pipeline[3].$unionWith as { pipeline?: CapturedStage[] }).pipeline?.[0]).toEqual({
        $match: TENANT_FILTER,
      });
      expect(pipeline[4].$unionWith).toEqual({
        coll: "legacy_items",
        pipeline: [{ $match: TENANT_FILTER }],
      });
    });

    it("coerces Date values in nested pipeline $match filters", async () => {
      const h = makeHarness();
      const cutoff = new Date("2026-01-01T00:00:00.000Z");
      const input = [
        {
          $lookup: {
            from: "other",
            as: "recent",
            pipeline: [{ $match: { createdAt: { $gte: cutoff } } }],
          },
        },
      ];

      const res = await h.crud.aggregate(input, OPTIONS);

      expect(res.success).toBe(true);
      const pipeline = h.pipelineSpy.mock.calls[0][0] as CapturedStage[];
      expect(pipeline[1].$lookup?.pipeline?.[0]).toEqual({ $match: TENANT_FILTER });
      expect(pipeline[1].$lookup?.pipeline?.[1]).toEqual({
        $match: {
          createdAt: { $gte: "2026-01-01T00:00:00.000Z" },
        },
      });
    });

    it.each(["$where", "$function", "$accumulator"])(
      "rejects forbidden operator %s in aggregation stages",
      async (operator) => {
        const h = makeHarness();

        const res: DatabaseResult<unknown[]> = await h.crud.aggregate(
          [{ $match: { [operator]: "1" } }],
          OPTIONS,
        );

        expect(res.success).toBe(false);
        expect(res.success ? "" : res.message).toBe("Aggregation failed");
        expect(h.aggregate).not.toHaveBeenCalled();
      },
    );

    it("allows $expr in aggregation matches", async () => {
      const h = makeHarness();

      const res = await h.crud.aggregate([{ $match: { $expr: { $gt: ["$score", 10] } } }], OPTIONS);

      expect(res.success).toBe(true);
      expect(h.aggregate).toHaveBeenCalledTimes(1);
    });
  });
});

describe("mongo-date-coercion", () => {
  interface Row {
    _id: string;
    createdAt: string;
    isDeleted: boolean;
    tenantId: string;
  }

  const ROWS: Row[] = [
    { _id: "a", createdAt: "2026-01-02T00:00:00.000Z", isDeleted: false, tenantId: "t1" },
    { _id: "b", createdAt: "2025-12-31T00:00:00.000Z", isDeleted: false, tenantId: "t1" },
    { _id: "c", createdAt: "2026-01-03T00:00:00.000Z", isDeleted: false, tenantId: "t1" },
  ];

  function matchesFilter(doc: Row, filter: Record<string, unknown>): boolean {
    for (const [key, condition] of Object.entries(filter)) {
      if (key === "$and") {
        if (!(condition as Record<string, unknown>[]).every((sub) => matchesFilter(doc, sub))) {
          return false;
        }
        continue;
      }
      const value = (doc as unknown as Record<string, unknown>)[key];
      if (condition && typeof condition === "object" && !Array.isArray(condition)) {
        const ops = condition as Record<string, unknown>;
        if (ops.$gte !== undefined && !(String(value) >= String(ops.$gte))) return false;
        if (ops.$lte !== undefined && !(String(value) <= String(ops.$lte))) return false;
        if (ops.$ne !== undefined && value === ops.$ne) return false;
        if (ops.$gt !== undefined && !(String(value) > String(ops.$gt))) return false;
        if (ops.$lt !== undefined && !(String(value) < String(ops.$lt))) return false;
      } else if (value !== condition) {
        return false;
      }
    }
    return true;
  }

  function containsDate(value: unknown): boolean {
    if (value instanceof Date) return true;
    if (Array.isArray(value)) return value.some(containsDate);
    if (value && typeof value === "object") {
      return Object.values(value as Record<string, unknown>).some(containsDate);
    }
    return false;
  }

  function evaluatePipeline(
    pipeline: Array<Record<string, unknown>>,
  ): Array<Record<string, unknown>> {
    let docs: Row[] = [...ROWS];
    let facetResult: Record<string, unknown> | null = null;

    for (const stage of pipeline) {
      if (stage.$match) {
        const filter = stage.$match as Record<string, unknown>;
        docs = docs.filter((doc) => matchesFilter(doc, filter));
        continue;
      }
      if (stage.$facet) {
        const branches = stage.$facet as Record<string, unknown[]>;
        const dataBranch = branches.data ?? [];
        let data: Row[] = [...docs];
        for (const subStage of dataBranch as Array<Record<string, unknown>>) {
          if (subStage.$sort) {
            const sort = subStage.$sort as Record<string, 1 | -1>;
            data.sort((left, right) => {
              for (const [field, dir] of Object.entries(sort)) {
                const lv = String((left as unknown as Record<string, unknown>)[field]);
                const rv = String((right as unknown as Record<string, unknown>)[field]);
                if (lv === rv) continue;
                return (lv > rv ? 1 : -1) * dir;
              }
              return 0;
            });
          }
          if (typeof subStage.$skip === "number") data = data.slice(subStage.$skip);
          if (typeof subStage.$limit === "number") data = data.slice(0, subStage.$limit);
        }
        facetResult = { data, total: [{ count: docs.length }] };
        docs = [];
      }
    }

    if (facetResult) return [facetResult];
    return docs as unknown as Array<Record<string, unknown>>;
  }

  function makeHarness() {
    const capturedFilters: Record<string, unknown>[] = [];
    const capturedPipelines: Array<Array<Record<string, unknown>>> = [];

    const applyFluent = (initialFilter: Record<string, unknown>, opts: Record<string, unknown>) => {
      let skip = typeof opts.skip === "number" ? opts.skip : 0;
      let limit = typeof opts.limit === "number" ? opts.limit : undefined;
      let sort = opts.sort as Record<string, 1 | -1> | undefined;
      let docs = ROWS.filter((doc) => matchesFilter(doc, initialFilter));

      const compute = () => {
        let result = [...docs];
        if (sort) {
          result.sort((left, right) => {
            for (const [field, dir] of Object.entries(sort!)) {
              const lv = String((left as unknown as Record<string, unknown>)[field]);
              const rv = String((right as unknown as Record<string, unknown>)[field]);
              if (lv === rv) continue;
              return (lv > rv ? 1 : -1) * dir;
            }
            return 0;
          });
        }
        if (skip > 0) result = result.slice(skip);
        if (limit !== undefined) result = result.slice(0, limit);
        return result;
      };

      const cursor = {
        sort: (spec: Record<string, 1 | -1>) => {
          sort = spec;
          return cursor;
        },
        skip: (value: number) => {
          skip = value;
          return cursor;
        },
        limit: (value: number) => {
          limit = value;
          return cursor;
        },
        project: () => cursor,
        toArray: async () => compute(),
        async *[Symbol.asyncIterator]() {
          for (const doc of compute()) yield doc;
        },
      };
      return cursor;
    };

    const collection = {
      name: "posts",
      find: (filter: Record<string, unknown>, opts?: Record<string, unknown>) => {
        capturedFilters.push(filter);
        return applyFluent(filter, opts ?? {});
      },
      countDocuments: async (filter: Record<string, unknown>) => {
        capturedFilters.push(filter);
        return ROWS.filter((doc) => matchesFilter(doc, filter)).length;
      },
    };

    const aggregate = (pipeline: Array<Record<string, unknown>>) => {
      capturedPipelines.push(pipeline);
      const chain = {
        allowDiskUse: () => chain,
        exec: async () => evaluatePipeline(pipeline),
      };
      return chain;
    };

    const findOne = (filter: Record<string, unknown>) => {
      capturedFilters.push(filter);
      return {
        lean: () => ({
          exec: async () => ROWS.find((doc) => matchesFilter(doc, filter)) ?? null,
        }),
      };
    };

    const model = {
      modelName: "posts",
      collection,
      aggregate,
      findOne,
      schema: {
        strict: true,
        paths: { createdAt: { instance: "String" } },
        path: (name: string) => (name === "createdAt" ? { instance: "String" } : undefined),
        indexes: () => [],
      },
    } as never;

    const crud = new MongoCrudMethods<never>(model, { mapQuery: (q: unknown) => q });
    return { crud, capturedFilters, capturedPipelines };
  }

  const CUTOFF = new Date("2026-01-01T00:00:00.000Z");
  const EXPECTED_IDS = ["a", "c"];

  function idsOf(rows: unknown[]): string[] {
    return rows.map((row) => String((row as { _id?: unknown })._id));
  }

  describe("MongoCrudMethods date coercion consistency", () => {
    it("returns identical results across every read/aggregate path", async () => {
      const h = makeHarness();
      const query = { createdAt: { $gte: CUTOFF } };
      const opts = { bypassSafeQuery: true } as const;

      const findRes = await h.crud.findMany(query as never, { ...opts, limit: 10 } as never);
      expect(findRes.success).toBe(true);
      if (!findRes.success) throw new Error(findRes.message);

      const countRes = await h.crud.count(query as never, { ...opts, mode: "exact" } as never);
      expect(countRes.success).toBe(true);
      if (!countRes.success) throw new Error(countRes.message);

      const existsRes = await h.crud.exists(query as never, opts as never);
      expect(existsRes.success).toBe(true);
      if (!existsRes.success) throw new Error(existsRes.message);

      const streamRes = await h.crud.streamMany(query as never, opts as never);
      expect(streamRes.success).toBe(true);
      if (!streamRes.success) throw new Error(streamRes.message);
      const streamed: unknown[] = [];
      for await (const row of streamRes.data) streamed.push(row);

      const pageRes = await h.crud.findPage(
        query as never,
        {
          ...opts,
          limit: 10,
          total: "exact",
          sort: { createdAt: 1 },
        } as never,
      );
      expect(pageRes.success).toBe(true);
      if (!pageRes.success) throw new Error(pageRes.message);

      const aggRes = await h.crud.aggregate([{ $match: query }], opts as never);
      expect(aggRes.success).toBe(true);
      if (!aggRes.success) throw new Error(aggRes.message);

      expect(idsOf(findRes.data)).toEqual(EXPECTED_IDS);
      expect(countRes.data).toBe(2);
      expect(existsRes.data).toBe(true);
      expect(idsOf(streamed)).toEqual(EXPECTED_IDS);
      expect(idsOf(pageRes.data.items)).toEqual(EXPECTED_IDS);
      expect(pageRes.data.total).toBe(2);
      expect(idsOf(aggRes.data)).toEqual(EXPECTED_IDS);

      // No raw Date value may reach the driver filter or aggregation pipeline.
      expect(h.capturedFilters.every((filter) => !containsDate(filter))).toBe(true);
      expect(
        h.capturedFilters.every((filter) =>
          JSON.stringify(filter).includes("2026-01-01T00:00:00.000Z"),
        ),
      ).toBe(true);
      expect(h.capturedPipelines.every((pipeline) => !containsDate(pipeline))).toBe(true);
    });
  });
});

describe("mongo-facet-list", () => {
  interface FacetHarness {
    crud: MongoCrudMethods<never>;
    aggregate: ReturnType<typeof vi.fn>;
    allowDiskUse: ReturnType<typeof vi.fn>;
    facetExec: ReturnType<typeof vi.fn>;
    find: ReturnType<typeof vi.fn>;
    findExec: ReturnType<typeof vi.fn>;
    countDocuments: ReturnType<typeof vi.fn>;
    estimatedDocumentCount: ReturnType<typeof vi.fn>;
  }

  /** Mock model + passthrough adapter — the same seam the upsert-one-rt suite uses. */
  function makeHarness(options: { withoutAggregate?: boolean } = {}): FacetHarness {
    const facetExec = vi.fn();
    const allowDiskUse = vi.fn();
    const aggregateChain: Record<string, unknown> = { exec: facetExec };
    aggregateChain.allowDiskUse = (value: boolean) => {
      allowDiskUse(value);
      return aggregateChain;
    };
    const aggregate = vi.fn().mockReturnValue(aggregateChain);

    const findExec = vi.fn();
    const chain: Record<string, unknown> = { exec: findExec };
    chain.sort = vi.fn(() => chain);
    chain.skip = vi.fn(() => chain);
    chain.limit = vi.fn(() => chain);
    chain.lean = vi.fn(() => chain);
    const find = vi.fn(() => chain);

    const countDocuments = vi.fn().mockResolvedValue(42);
    const estimatedDocumentCount = vi.fn().mockResolvedValue(1337);

    const model = {
      ...(options.withoutAggregate ? {} : { aggregate }),
      find,
      countDocuments,
      estimatedDocumentCount,
      collection: { name: "posts" },
      schema: { strict: false, paths: {} },
    } as never;

    const crud = new MongoCrudMethods<never>(model, { mapQuery: (q: unknown) => q });

    return {
      crud,
      aggregate,
      allowDiskUse,
      facetExec,
      find,
      findExec,
      countDocuments,
      estimatedDocumentCount,
    };
  }

  function expectSuccess<T>(res: DatabaseResult<T>): T {
    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message || "expected success");
    return res.data;
  }

  const QUERY = { tenantId: "t1", status: "published", isDeleted: false };

  const DOCS = [
    {
      _id: "a",
      tenantId: "t1",
      status: "published",
      isDeleted: false,
      updatedAt: "2026-01-03T00:00:00.000Z",
    },
    {
      _id: "b",
      tenantId: "t1",
      status: "published",
      isDeleted: false,
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
    {
      _id: "c",
      tenantId: "t1",
      status: "published",
      isDeleted: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];

  describe("MongoCrudMethods.findPage $facet single round trip", () => {
    it("serves data + total from ONE aggregate call with the exact $facet pipeline", async () => {
      const h = makeHarness();
      h.facetExec.mockResolvedValue([{ data: DOCS, total: [{ count: 7 }] }]);

      const page = expectSuccess(
        await h.crud.findPage(
          QUERY as never,
          {
            tenantId: "t1",
            limit: 2,
            sort: { updatedAt: -1 },
            total: "exact",
            skipMeta: true,
            bypassSafeQuery: true,
          } as never,
        ),
      );

      // One round trip: aggregate only — never find / countDocuments / estimate.
      expect(h.aggregate).toHaveBeenCalledTimes(1);
      expect(h.facetExec).toHaveBeenCalledTimes(1);
      expect(h.find).not.toHaveBeenCalled();
      expect(h.countDocuments).not.toHaveBeenCalled();
      expect(h.estimatedDocumentCount).not.toHaveBeenCalled();

      expect(h.aggregate.mock.calls[0][0]).toEqual([
        { $match: { tenantId: "t1", status: "published", isDeleted: false } },
        {
          $facet: {
            data: [{ $sort: { updatedAt: -1, _id: -1 } }, { $skip: 0 }, { $limit: 3 }],
            total: [{ $count: "count" }],
          },
        },
      ]);
      expect(h.allowDiskUse).toHaveBeenCalledWith(true);

      // limit+1 → hasMore slicing, filtered-set total, keyset cursor on last item.
      expect(page.items.map((r: never) => String((r as { _id?: string })._id))).toEqual(["a", "b"]);
      expect(page.hasMore).toBe(true);
      expect(page.pageSize).toBe(2);
      expect(page.total).toBe(7);
      expect(page.totalEstimated).toBeUndefined();
      expect(page.nextCursor).toBe(
        encodePageCursor({ id: "b", d: "desc", f: "updatedAt", v: "2026-01-02T00:00:00.000Z" }),
      );
    });

    it("keeps the _id tiebreaker direction in $sort for ascending orders", async () => {
      const h = makeHarness();
      h.facetExec.mockResolvedValue([{ data: [], total: [{ count: 0 }] }]);

      await h.crud.findPage(
        QUERY as never,
        {
          tenantId: "t1",
          limit: 5,
          sort: { updatedAt: 1 },
          total: "exact",
          bypassSafeQuery: true,
        } as never,
      );

      const facet = h.aggregate.mock.calls[0][0][1].$facet as { data: unknown[] };
      expect(facet.data[0]).toEqual({ $sort: { updatedAt: 1, _id: 1 } });
    });

    it("normalizes tuple-array sort specs to the same multi-key $sort", async () => {
      const h = makeHarness();
      h.facetExec.mockResolvedValue([{ data: [], total: [{ count: 0 }] }]);

      await h.crud.findPage(
        QUERY as never,
        {
          tenantId: "t1",
          limit: 5,
          sort: [["updatedAt", "desc"]] as never,
          total: "exact",
          bypassSafeQuery: true,
        } as never,
      );

      const facet = h.aggregate.mock.calls[0][0][1].$facet as { data: unknown[] };
      expect(facet.data[0]).toEqual({ $sort: { updatedAt: -1, _id: -1 } });
    });

    it("applies the caller offset inside the facet data branch", async () => {
      const h = makeHarness();
      h.facetExec.mockResolvedValue([{ data: [], total: [{ count: 0 }] }]);

      await h.crud.findPage(
        QUERY as never,
        { tenantId: "t1", limit: 50, offset: 10, total: "exact", bypassSafeQuery: true } as never,
      );

      const facet = h.aggregate.mock.calls[0][0][1].$facet as { data: unknown[]; total: unknown[] };
      expect(facet.data).toEqual([
        { $sort: { updatedAt: -1, _id: -1 } },
        { $skip: 10 },
        { $limit: 51 },
      ]);
      expect(facet.total).toEqual([{ $count: "count" }]);
    });

    it("reports hasMore false and no cursor when the page fits the result", async () => {
      const h = makeHarness();
      h.facetExec.mockResolvedValue([{ data: DOCS.slice(0, 2), total: [{ count: 2 }] }]);

      const page = expectSuccess(
        await h.crud.findPage(
          QUERY as never,
          { tenantId: "t1", limit: 2, total: "exact", bypassSafeQuery: true } as never,
        ),
      );

      expect(page.items).toHaveLength(2);
      expect(page.hasMore).toBe(false);
      expect(page.nextCursor).toBeUndefined();
      expect(page.total).toBe(2);
    });

    it("maps an empty $facet total to zero", async () => {
      const h = makeHarness();
      h.facetExec.mockResolvedValue([{ data: [], total: [] }]);

      const page = expectSuccess(
        await h.crud.findPage(
          QUERY as never,
          { tenantId: "t1", limit: 10, total: "exact", bypassSafeQuery: true } as never,
        ),
      );

      expect(page.items).toEqual([]);
      expect(page.hasMore).toBe(false);
      expect(page.total).toBe(0);
    });

    it("$match filter equals the two-query countDocuments filter (filtered-set parity)", async () => {
      const facetHarness = makeHarness();
      facetHarness.facetExec.mockResolvedValue([{ data: [], total: [{ count: 0 }] }]);
      await facetHarness.crud.findPage(
        QUERY as never,
        { tenantId: "t1", limit: 5, total: "exact", bypassSafeQuery: true } as never,
      );

      // Force the two-query path via a projection (fields) — same query otherwise.
      const fallbackHarness = makeHarness();
      fallbackHarness.findExec.mockResolvedValue([]);
      await fallbackHarness.crud.findPage(
        QUERY as never,
        {
          tenantId: "t1",
          limit: 5,
          total: "exact",
          fields: ["title"] as never,
          bypassSafeQuery: true,
        } as never,
      );

      expect((facetHarness.aggregate.mock.calls[0][0][0] as { $match: unknown }).$match).toEqual(
        fallbackHarness.countDocuments.mock.calls[0][0],
      );
    });
  });

  describe("MongoCrudMethods.findPage two-query fallbacks", () => {
    it("keyset cursor: find gets the keyset filter, count the UNaugmented filter", async () => {
      const h = makeHarness();
      h.findExec.mockResolvedValue([]);

      const cursor = encodePageCursor({ id: "10000000-0000-7000-8000-000000000001", d: "desc" });
      const page = expectSuccess(
        await h.crud.findPage(
          QUERY as never,
          { tenantId: "t1", limit: 5, cursor, total: "exact", bypassSafeQuery: true } as never,
        ),
      );

      expect(h.aggregate).not.toHaveBeenCalled();
      expect(h.find).toHaveBeenCalledTimes(1);
      expect(h.countDocuments).toHaveBeenCalledTimes(1);
      expect(page.total).toBe(42);
      expect(page.totalEstimated).toBeUndefined();

      expect(h.find.mock.calls[0][0]).toEqual({
        $and: [
          { tenantId: "t1", status: "published", isDeleted: false },
          { _id: { $lt: "10000000-0000-7000-8000-000000000001" } },
        ],
      });
      expect(h.countDocuments.mock.calls[0][0]).toEqual(QUERY);
    });

    it("estimate-eligible query: keeps estimatedDocumentCount, no aggregate", async () => {
      const h = makeHarness();
      h.findExec.mockResolvedValue([]);

      const page = expectSuccess(
        await h.crud.findPage(
          {} as never,
          { limit: 5, total: "auto", bypassSafeQuery: true } as never,
        ),
      );

      expect(h.aggregate).not.toHaveBeenCalled();
      expect(h.find).toHaveBeenCalledTimes(1);
      expect(h.estimatedDocumentCount).toHaveBeenCalledTimes(1);
      expect(h.countDocuments).not.toHaveBeenCalled();
      expect(page.total).toBe(1337);
      expect(page.totalEstimated).toBe(true);
    });

    it("total none: single find, no count of any kind", async () => {
      const h = makeHarness();
      h.findExec.mockResolvedValue([]);

      await h.crud.findPage(
        QUERY as never,
        { tenantId: "t1", limit: 5, total: "none", bypassSafeQuery: true } as never,
      );

      expect(h.aggregate).not.toHaveBeenCalled();
      expect(h.find).toHaveBeenCalledTimes(1);
      expect(h.countDocuments).not.toHaveBeenCalled();
      expect(h.estimatedDocumentCount).not.toHaveBeenCalled();
    });

    it("projection (fields) request: two-query path so findMany projection is honored", async () => {
      const h = makeHarness();
      h.findExec.mockResolvedValue([]);

      await h.crud.findPage(
        QUERY as never,
        {
          tenantId: "t1",
          limit: 5,
          total: "exact",
          fields: ["title"] as never,
          bypassSafeQuery: true,
        } as never,
      );

      expect(h.aggregate).not.toHaveBeenCalled();
      expect(h.find).toHaveBeenCalledTimes(1);
      expect(h.countDocuments).toHaveBeenCalledTimes(1);
    });

    it("adapter hints (readConcern/readPreference): two-query path", async () => {
      const h = makeHarness();
      h.findExec.mockResolvedValue([]);

      await h.crud.findPage(
        QUERY as never,
        {
          tenantId: "t1",
          limit: 5,
          total: "exact",
          hints: { mongo: { readConcern: "majority" } } as never,
          bypassSafeQuery: true,
        } as never,
      );

      expect(h.aggregate).not.toHaveBeenCalled();
      expect(h.find).toHaveBeenCalledTimes(1);
      expect(h.countDocuments).toHaveBeenCalledTimes(1);
    });

    it("model without aggregate: two-query path still succeeds", async () => {
      const h = makeHarness({ withoutAggregate: true });
      h.findExec.mockResolvedValue([]);

      const page = expectSuccess(
        await h.crud.findPage(
          QUERY as never,
          { tenantId: "t1", limit: 5, total: "exact", bypassSafeQuery: true } as never,
        ),
      );

      expect(h.aggregate).not.toHaveBeenCalled();
      expect(h.find).toHaveBeenCalledTimes(1);
      expect(h.countDocuments).toHaveBeenCalledTimes(1);
      expect(page.total).toBe(42);
    });

    it("aggregate pipeline error: falls back to the two-query path and still succeeds", async () => {
      const h = makeHarness();
      h.facetExec.mockRejectedValue(new Error("sort exceeded memory limit"));
      h.findExec.mockResolvedValue([]);

      const page = expectSuccess(
        await h.crud.findPage(
          QUERY as never,
          { tenantId: "t1", limit: 5, total: "exact", bypassSafeQuery: true } as never,
        ),
      );

      expect(h.aggregate).toHaveBeenCalledTimes(1);
      expect(h.find).toHaveBeenCalledTimes(1);
      expect(h.countDocuments).toHaveBeenCalledTimes(1);
      expect(page.total).toBe(42);
    });
  });
});

describe("mongo-stream-many", () => {
  describe("MongoCrudMethods.streamMany raw cursor options", () => {
    it("passes allowDiskUse, batchSize and maxTimeMS to collection.find", async () => {
      const rows = [{ _id: "a" }, { _id: "b" }];
      const find = vi.fn(
        (_filter: Record<string, unknown>, _options?: Record<string, unknown>) => ({
          async *[Symbol.asyncIterator]() {
            for (const row of rows) yield row;
          },
        }),
      );
      const model = {
        modelName: "posts",
        collection: { name: "posts", find },
        find: vi.fn(),
        schema: { strict: false, paths: {}, path: () => undefined, indexes: () => [] },
      } as never;

      const crud = new MongoCrudMethods<never>(model, { mapQuery: (q: unknown) => q });
      const res = await crud.streamMany(
        { status: "published" } as never,
        {
          bypassSafeQuery: true,
          limit: 5,
          sort: { createdAt: -1 },
          hints: { batchSize: 250, maxExecutionTime: 1500 },
        } as never,
      );

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      const streamed: unknown[] = [];
      for await (const row of res.data) streamed.push(row);

      expect(streamed).toEqual(rows);
      expect(find).toHaveBeenCalledTimes(1);
      const [filter, options] = find.mock.calls[0] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      expect(filter).toEqual({ status: "published" });
      expect(options).toEqual({
        allowDiskUse: true,
        sort: { createdAt: -1 },
        limit: 5,
        batchSize: 250,
        maxTimeMS: 1500,
      });
      expect((model as unknown as { find: ReturnType<typeof vi.fn> }).find).not.toHaveBeenCalled();
    });
  });
});

describe("mongo-upsert-one-rt", () => {
  describe("MongoCrudMethods.upsert", () => {
    it("issues a single findOneAndUpdate with upsert:true and no _id in $setOnInsert", async () => {
      const exec = vi.fn().mockResolvedValue({
        _id: "10000000-0000-7000-8000-000000000001",
        title: "Hello",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      const findOneAndUpdate = vi.fn().mockReturnValue({ lean: () => ({ exec }) });
      const create = vi.fn();
      const crud = new MongoCrudMethods(
        {
          findOneAndUpdate,
          create,
          collection: { name: "posts" },
          schema: { strict: false, paths: {} },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const res = await crud.upsert(
        { _id: "10000000-0000-7000-8000-000000000001" } as never,
        { title: "Hello" } as never,
        {
          tenantId: "tenant-1" as DatabaseId,
          bypassSafeQuery: true,
        },
      );

      expect(res.success).toBe(true);
      expect(create).not.toHaveBeenCalled();
      expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
      const [filter, update, options] = findOneAndUpdate.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown>; $setOnInsert: Record<string, unknown> },
        Record<string, unknown>,
      ];
      expect(filter._id).toBe("10000000-0000-7000-8000-000000000001");
      expect(options.upsert).toBe(true);
      expect(update.$setOnInsert._id).toBeUndefined();
      expect(update.$setOnInsert.createdAt).toEqual(expect.any(String));
      expect(update.$set.title).toBe("Hello");
    });
  });

  describe("MongoCrudMethods.deleteMany & updateMany raw collection parity", () => {
    it("routes permanent deleteMany through raw collection.deleteMany with date coercion and scalar/object writeConcern", async () => {
      const rawDeleteMany = vi.fn().mockResolvedValue({ deletedCount: 2 });
      const modelDeleteMany = vi.fn();
      const crud = new MongoCrudMethods(
        {
          deleteMany: modelDeleteMany,
          collection: { name: "workflow_instances", deleteMany: rawDeleteMany },
          schema: { strict: true, paths: {} },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const cutoff = new Date("2026-06-01T00:00:00.000Z");
      const res = await crud.deleteMany({ updatedAt: { $lt: cutoff } } as never, {
        permanent: true,
        tenantId: "tenant-1" as DatabaseId,
        hints: { mongo: { writeConcern: { w: "majority", j: true } } },
      });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toEqual({ deletedCount: 2, matchedCount: 2 });
      }
      expect(modelDeleteMany).not.toHaveBeenCalled();
      expect(rawDeleteMany).toHaveBeenCalledTimes(1);
      const [filter, opts] = rawDeleteMany.mock.calls[0] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      expect(filter.updatedAt).toEqual({ $lt: "2026-06-01T00:00:00.000Z" });
      expect(opts).toEqual({ writeConcern: { w: "majority", j: true } });
    });

    it("routes soft deleteMany through raw collection.updateMany preserving deletedAt/deletedBy and falls back cleanly on error", async () => {
      const rawUpdateMany = vi
        .fn()
        .mockResolvedValueOnce({ modifiedCount: 3, matchedCount: 3 })
        .mockRejectedValueOnce(new Error("raw driver unavailable"));
      const modelUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 1, matchedCount: 1 });
      const crud = new MongoCrudMethods(
        {
          updateMany: modelUpdateMany,
          collection: { name: "posts", updateMany: rawUpdateMany },
          schema: { strict: true, paths: {} },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const first = await crud.deleteMany({ status: "draft" } as never, {
        tenantId: "tenant-1" as DatabaseId,
        userId: "user-42" as DatabaseId,
        hints: { mongo: { writeConcern: "majority" } },
      });
      expect(first.success).toBe(true);
      if (first.success) {
        expect(first.data).toEqual({ deletedCount: 3, matchedCount: 3 });
      }
      expect(modelUpdateMany).not.toHaveBeenCalled();
      const [, updateDoc, opts] = rawUpdateMany.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
        Record<string, unknown>,
      ];
      expect(updateDoc.$set.isDeleted).toBe(true);
      expect(updateDoc.$set.deletedBy).toBe("user-42");
      expect(updateDoc.$set.deletedAt).toEqual(expect.any(String));
      expect(opts).toEqual({ writeConcern: { w: "majority" } });

      const fallback = await crud.deleteMany({ status: "draft" } as never, {
        tenantId: "tenant-1" as DatabaseId,
        userId: "user-42" as DatabaseId,
      });
      expect(fallback.success).toBe(true);
      if (fallback.success) {
        expect(fallback.data).toEqual({ deletedCount: 1, matchedCount: 1 });
      }
      expect(modelUpdateMany).toHaveBeenCalledTimes(1);
      const [, , fallbackOpts] = modelUpdateMany.mock.calls[0] as [
        unknown,
        unknown,
        Record<string, unknown>,
      ];
      expect(fallbackOpts.strict).toBe(false);
    });
  });

  describe("MongoCrudMethods.withNativeCollection raw success & logged fallback", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("logs and falls back to model.deleteMany on permanent deleteMany driver error", async () => {
      const driverErr = new Error("raw deleteMany failed");
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
      const rawDeleteMany = vi.fn().mockRejectedValue(driverErr);
      const modelDeleteMany = vi.fn().mockResolvedValue({ deletedCount: 4 });
      const crud = new MongoCrudMethods(
        {
          deleteMany: modelDeleteMany,
          collection: { name: "posts", deleteMany: rawDeleteMany },
          schema: { strict: true, paths: {} },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const res = await crud.deleteMany({ status: "archived" } as never, {
        permanent: true,
        tenantId: "tenant-1" as DatabaseId,
        hints: { mongo: { writeConcern: 1 } },
      });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toEqual({ deletedCount: 4, matchedCount: 4 });
      }
      expect(rawDeleteMany).toHaveBeenCalledTimes(1);
      expect(modelDeleteMany).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(
        "[MongoCrud] raw deleteMany fell back to Mongoose model:",
        driverErr,
      );
    });

    it("logs and falls back to model.updateMany with strict:false on soft deleteMany driver error", async () => {
      const driverErr = new Error("raw soft deleteMany failed");
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
      const rawUpdateMany = vi.fn().mockRejectedValue(driverErr);
      const modelUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 2, matchedCount: 3 });
      const crud = new MongoCrudMethods(
        {
          updateMany: modelUpdateMany,
          collection: { name: "posts", updateMany: rawUpdateMany },
          schema: { strict: true, paths: {} },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const res = await crud.deleteMany({ status: "draft" } as never, {
        tenantId: "tenant-1" as DatabaseId,
        userId: "user-9" as DatabaseId,
      });

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toEqual({ deletedCount: 2, matchedCount: 3 });
      }
      expect(modelUpdateMany).toHaveBeenCalledTimes(1);
      const [, , opts] = modelUpdateMany.mock.calls[0] as [
        unknown,
        unknown,
        Record<string, unknown>,
      ];
      expect(opts.strict).toBe(false);
      expect(debugSpy).toHaveBeenCalledWith(
        "[MongoCrud] raw soft deleteMany fell back to Mongoose model:",
        driverErr,
      );
    });

    it("handles raw success and logged fallback for single permanent delete", async () => {
      const driverErr = new Error("raw deleteOne failed");
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
      const rawDeleteOne = vi
        .fn()
        .mockResolvedValueOnce({ deletedCount: 1 })
        .mockRejectedValueOnce(driverErr);
      const modelDeleteOne = vi.fn().mockResolvedValue({ deletedCount: 1 });
      const crud = new MongoCrudMethods(
        {
          modelName: "posts",
          deleteOne: modelDeleteOne,
          collection: { name: "posts", deleteOne: rawDeleteOne },
          schema: { strict: true, paths: {} },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const ok = await crud.delete("entry-1" as DatabaseId, {
        permanent: true,
        tenantId: "tenant-1" as DatabaseId,
        hints: { mongo: { writeConcern: "majority" } },
      });
      expect(ok.success).toBe(true);
      expect(modelDeleteOne).not.toHaveBeenCalled();
      expect(rawDeleteOne.mock.calls[0]?.[1]).toEqual({ writeConcern: { w: "majority" } });

      const fallback = await crud.delete("entry-2" as DatabaseId, {
        permanent: true,
        tenantId: "tenant-1" as DatabaseId,
        hints: { mongo: { writeConcern: "majority" } },
      });
      expect(fallback.success).toBe(true);
      expect(modelDeleteOne).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(
        "[MongoCrud] raw deleteOne fell back to Mongoose model:",
        driverErr,
      );
    });

    it("handles raw success and logged fallback for single soft delete", async () => {
      const driverErr = new Error("raw updateOne failed");
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
      const rawFindOne = vi.fn().mockResolvedValue({ _id: "entry-1", slug: "hello" });
      const rawUpdateOne = vi
        .fn()
        .mockResolvedValueOnce({ modifiedCount: 1 })
        .mockRejectedValueOnce(driverErr);
      const modelFindOne = vi.fn();
      const modelUpdateOne = vi.fn().mockResolvedValue({ modifiedCount: 1 });
      const crud = new MongoCrudMethods(
        {
          modelName: "posts",
          findOne: modelFindOne,
          updateOne: modelUpdateOne,
          collection: { name: "posts", findOne: rawFindOne, updateOne: rawUpdateOne },
          schema: {
            strict: true,
            paths: { slug: { _userProvidedOptions: { unique: true } } },
            indexes: () => [],
          },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const ok = await crud.delete("entry-1" as DatabaseId, {
        tenantId: "tenant-1" as DatabaseId,
        userId: "user-7" as DatabaseId,
        hints: { mongo: { writeConcern: { w: "majority", j: true } } },
      });
      expect(ok.success).toBe(true);
      expect(modelUpdateOne).not.toHaveBeenCalled();
      const [, rawSet, rawOpts] = rawUpdateOne.mock.calls[0] as [
        unknown,
        { $set: Record<string, unknown> },
        Record<string, unknown>,
      ];
      expect(rawSet.$set.isDeleted).toBe(true);
      expect(rawSet.$set.deletedBy).toBe("user-7");
      expect(String(rawSet.$set.slug)).toMatch(/^hello_DELETED_\d+$/);
      expect(rawOpts).toEqual({ writeConcern: { w: "majority", j: true } });

      const fallback = await crud.delete("entry-1" as DatabaseId, {
        tenantId: "tenant-1" as DatabaseId,
        userId: "user-7" as DatabaseId,
      });
      expect(fallback.success).toBe(true);
      expect(modelUpdateOne).toHaveBeenCalledTimes(1);
      const [, , modelOpts] = modelUpdateOne.mock.calls[0] as [
        unknown,
        unknown,
        Record<string, unknown>,
      ];
      expect(modelOpts.strict).toBe(false);
      expect(debugSpy).toHaveBeenCalledWith(
        "[MongoCrud] raw soft delete fell back to Mongoose model:",
        driverErr,
      );
    });

    it("handles raw success and logged fallback for updateMany", async () => {
      const driverErr = new Error("raw updateMany failed");
      const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
      const rawUpdateMany = vi
        .fn()
        .mockResolvedValueOnce({ modifiedCount: 5 })
        .mockRejectedValueOnce(driverErr);
      const modelUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 2 });
      const crud = new MongoCrudMethods(
        {
          updateMany: modelUpdateMany,
          collection: { name: "posts", updateMany: rawUpdateMany },
          schema: { strict: true, paths: {} },
        } as never,
        { mapQuery: (q: unknown) => q },
      );

      const cutoff = new Date("2026-07-01T00:00:00.000Z");
      const ok = await crud.updateMany(
        { updatedAt: { $lt: cutoff } } as never,
        { status: "published" } as never,
        {
          tenantId: "tenant-1" as DatabaseId,
          hints: { mongo: { writeConcern: 1 } },
        },
      );
      expect(ok.success).toBe(true);
      if (ok.success) {
        expect(ok.data).toEqual({ modifiedCount: 5 });
      }
      expect(modelUpdateMany).not.toHaveBeenCalled();
      const [rawFilter, , rawOpts] = rawUpdateMany.mock.calls[0] as [
        Record<string, unknown>,
        unknown,
        Record<string, unknown>,
      ];
      expect(rawFilter.updatedAt).toEqual({
        $lt: "2026-07-01T00:00:00.000Z",
      });
      expect(rawOpts).toEqual({ writeConcern: { w: 1 } });

      const fallback = await crud.updateMany(
        { status: "draft" } as never,
        { status: "published" } as never,
        { tenantId: "tenant-1" as DatabaseId },
      );
      expect(fallback.success).toBe(true);
      if (fallback.success) {
        expect(fallback.data).toEqual({ modifiedCount: 2 });
      }
      expect(modelUpdateMany).toHaveBeenCalledTimes(1);
      const [, , fallbackOpts] = modelUpdateMany.mock.calls[0] as [
        unknown,
        unknown,
        Record<string, unknown>,
      ];
      expect(fallbackOpts.strict).toBe(false);
      expect(fallbackOpts.cloneUpdate).toBe(false);
      expect(debugSpy).toHaveBeenCalledWith(
        "[MongoCrud] raw updateMany fell back to Mongoose model:",
        driverErr,
      );
    });
  });
});

describe("mongo-write-concern-bulk", () => {
  const ID = "10000000-0000-7000-8000-000000000001";

  function makeCrud(collectionOverrides: Record<string, unknown> = {}) {
    const bulkWrite = vi.fn().mockResolvedValue({ upsertedCount: 1, modifiedCount: 1 });
    const model = {
      modelName: "posts",
      bulkWrite,
      collection: { name: "posts", ...collectionOverrides },
      schema: { strict: true, paths: {}, indexes: () => [] },
    } as never;
    const crud = new MongoCrudMethods<never>(model, { mapQuery: (q: unknown) => q });
    return { crud, bulkWrite };
  }

  describe("MongoCrudMethods bulk writeConcern normalization", () => {
    const originalEnv = process.env.MONGO_WRITE_CONCERN;

    afterEach(() => {
      if (originalEnv === undefined) delete process.env.MONGO_WRITE_CONCERN;
      else process.env.MONGO_WRITE_CONCERN = originalEnv;
    });

    it("normalizes a scalar hint on insertMany into writeConcern.w", async () => {
      const { crud, bulkWrite } = makeCrud();
      const options: BaseQueryOptions = {
        bypassSafeQuery: true,
        ordered: true,
        hints: { mongo: { writeConcern: "majority" as const } },
      };

      const res = await crud.insertMany([{ title: "a" } as never], options);

      expect(res.success).toBe(true);
      expect(bulkWrite).toHaveBeenCalledTimes(1);
      const opts = bulkWrite.mock.calls[0][1] as Record<string, unknown>;
      expect(opts).toEqual({ ordered: true, writeConcern: { w: "majority" } });
      expect(opts).not.toHaveProperty("w");
    });

    it("preserves object hints (w, j, wtimeout) on upsertMany", async () => {
      const { crud, bulkWrite } = makeCrud();
      const options: BaseQueryOptions = {
        bypassSafeQuery: true,
        hints: { mongo: { writeConcern: { w: "majority", j: true, wtimeout: 50 } } },
      };

      const res = await crud.upsertMany(
        [{ query: { _id: ID } as never, data: { title: "a" } as never }],
        options,
      );

      expect(res.success).toBe(true);
      const opts = bulkWrite.mock.calls[0][1] as Record<string, unknown>;
      expect(opts).toEqual({
        ordered: false,
        writeConcern: { w: "majority", j: true, wtimeout: 50 },
      });
    });

    it("normalizes a numeric scalar hint on bulkUpdate", async () => {
      const { crud, bulkWrite } = makeCrud();
      const options: BaseQueryOptions = {
        bypassSafeQuery: true,
        hints: { mongo: { writeConcern: 1 } },
      };

      const res = await crud.bulkUpdate(
        [{ query: { _id: ID } as never, data: { title: "b" } as never }],
        options,
      );

      expect(res.success).toBe(true);
      const opts = bulkWrite.mock.calls[0][1] as Record<string, unknown>;
      expect(opts).toEqual({ ordered: false, writeConcern: { w: 1 } });
    });

    it("uses the same normalized shape for the env fallback on raw updateMany", async () => {
      process.env.MONGO_WRITE_CONCERN = "2";
      const rawUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 1 });
      const { crud } = makeCrud({ updateMany: rawUpdateMany });

      const res = await crud.updateMany(
        { status: "draft" } as never,
        { status: "published" } as never,
        { bypassSafeQuery: true, tenantId: "t1" as never },
      );

      expect(res.success).toBe(true);
      const rawOpts = rawUpdateMany.mock.calls[0][2] as Record<string, unknown>;
      expect(rawOpts).toEqual({ writeConcern: { w: 2 } });
    });
  });
});
