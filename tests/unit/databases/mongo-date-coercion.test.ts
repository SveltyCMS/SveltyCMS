/**
 * @file tests/unit/databases/mongo-date-coercion.test.ts
 * @description Regression test: a JS `Date` filter against an ISO-string date field
 * must produce identical results across findMany, count, exists, streamMany,
 * findPage ($facet) and aggregate (including nested pipeline $match filters).
 *
 * ### Features:
 * - All read/aggregate paths coerce Date → ISO string once
 * - Identical matching document ids across every path
 * - No raw Date objects reach the driver filter/pipeline
 */

import { describe, expect, it } from "vitest";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";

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
