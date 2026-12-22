/**
 * @file tests/unit/databases/mongo-aggregation-hardening.test.ts
 * @description Regression tests for MongoCrudMethods.aggregate hardening:
 * allowDiskUse default, deep tenant injection (no caller mutation), nested
 * $lookup/$unionWith/$facet isolation, and forbidden-stage rejection.
 *
 * ### Features:
 * - allowDiskUse defaults to true and is configurable via env
 * - tenant/soft-delete $match injected into top-level, $lookup, $unionWith and $facet pipelines
 * - caller pipeline is never mutated (deep clone)
 * - $where/$function/$accumulator rejected; legitimate $expr allowed
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";
import type { BaseQueryOptions, DatabaseResult } from "@src/databases/db-interface";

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
