/**
 * @file tests/unit/databases/mongo-query-builder.test.ts
 * @description Unit tests for MongoQueryBuilder query hardening, dangerous-operator
 * sanitization, field-search/regex handling, groupBy aggregation, sort direction
 * normalization, pagination tie-breakers, and the opaque keyset cursor contract.
 *
 * Features:
 * - Builder query sanitization and dangerous-operator rejection
 * - Catastrophic regex rejection / safe escaped pattern acceptance
 * - Repeated condition merging, where* helpers, and field-search $or/$and merging
 * - GroupBy execution through the aggregation pipeline
 * - Paginated sort tie-breaker direction matching and explicit _id preservation
 * - Numeric/string sort direction normalization and cursor contract
 */

import { describe, expect, it, vi } from "vitest";
import type { Model } from "mongoose";
import type { BaseEntity } from "@src/databases/db-interface";
import { MongoQueryBuilder } from "@src/databases/mongodb/mongo-query-builder";
import { encodePageCursor } from "@src/databases/core/page-utils";

describe("mongo-query-builder-hardening", () => {
  function captureModel() {
    const filters: Record<string, unknown>[] = [];
    const chain: Record<string, unknown> = {};
    chain.sort = () => chain;
    chain.select = () => chain;
    chain.skip = () => chain;
    chain.limit = () => chain;
    chain.lean = () => chain;
    chain.exec = async () => [];
    const find = vi.fn((query: Record<string, unknown>) => {
      filters.push(query);
      return chain;
    });
    const model = { find } as unknown as Model<BaseEntity>;
    return { model, find, filters };
  }

  describe("MongoQueryBuilder buildQuery hardening", () => {
    it("sanitizes builder queries and blocks dangerous operators", async () => {
      const { model, find } = captureModel();
      const qb = new MongoQueryBuilder<BaseEntity>(model);

      qb.where({ $where: "this.secret === true" } as never);
      const res = await qb.execute();

      expect(res.success).toBe(false);
      expect(find).not.toHaveBeenCalled();
    });

    it("rejects catastrophic regexes but accepts safe escaped patterns", async () => {
      const { model, find } = captureModel();
      const unsafe = new MongoQueryBuilder<BaseEntity>(model).where({
        title: { $regex: "(a+)+" },
      } as never);
      const unsafeRes = await unsafe.execute();
      expect(unsafeRes.success).toBe(false);
      expect(find).not.toHaveBeenCalled();

      const safe = new MongoQueryBuilder<BaseEntity>(model).where({
        title: { $regex: "^a.*b$" },
      } as never);
      const safeRes = await safe.execute();
      expect(safeRes.success).toBe(true);
      expect(find).toHaveBeenCalledTimes(1);
    });

    it("merges repeated field conditions with $and instead of overwriting", async () => {
      const { model, filters } = captureModel();
      const qb = new MongoQueryBuilder<BaseEntity>(model);
      qb.where({ status: "draft" } as never)
        .whereIn("status" as never, ["draft", "review"] as never)
        .whereBetween("status" as never, "a" as never, "z" as never);

      const res = await qb.execute();

      expect(res.success).toBe(true);
      expect(filters[0]).toEqual({
        status: "draft",
        $and: [{ status: { $in: ["draft", "review"] } }, { status: { $gte: "a", $lte: "z" } }],
      });
    });

    it("throws loudly for function-based where predicates", () => {
      const { model } = captureModel();
      const qb = new MongoQueryBuilder<BaseEntity>(model);

      expect(() => qb.where(() => true)).toThrow(/function predicates/i);
    });

    it("applies an injected adapter mapQuery (translation + sanitization)", async () => {
      const { model, filters } = captureModel();
      const mapQuery = vi.fn((query: Record<string, unknown>) => ({ ...query, mapped: true }));
      const qb = new MongoQueryBuilder<BaseEntity>(model, mapQuery);

      qb.where({ status: "draft" } as never);
      const res = await qb.execute();

      expect(res.success).toBe(true);
      expect(mapQuery).toHaveBeenCalledTimes(1);
      expect(filters[0]).toEqual({ status: "draft", mapped: true });
    });

    it("applies whereIn/whereNotIn/whereNull/whereNotNull on fields without a prior condition", async () => {
      const { model, filters } = captureModel();
      const qb = new MongoQueryBuilder<BaseEntity>(model);
      qb.whereIn("status" as never, ["draft"] as never)
        .whereNotIn("category" as never, ["archived"] as never)
        .whereNull("deletedAt" as never)
        .whereNotNull("publishedAt" as never);

      const res = await qb.execute();

      expect(res.success).toBe(true);
      expect(filters[0]).toEqual({
        status: { $in: ["draft"] },
        category: { $nin: ["archived"] },
        deletedAt: { $eq: null },
        publishedAt: { $ne: null },
      });
    });

    it("adds field-search conditions directly as $or when none exists", async () => {
      const { model, filters } = captureModel();
      const qb = new MongoQueryBuilder<BaseEntity>(model).search("hello", ["title" as never]);

      const res = await qb.execute();

      expect(res.success).toBe(true);
      expect(filters[0]).toEqual({
        $or: [{ title: { $regex: "hello", $options: "i" } }],
      });
    });

    it("merges field-search conditions into $and when the query already has $or", async () => {
      const { model, filters } = captureModel();
      const qb = new MongoQueryBuilder<BaseEntity>(model)
        .where({ $or: [{ title: "a" }, { title: "b" }] } as never)
        .search("hello", ["title" as never]);

      const res = await qb.execute();

      expect(res.success).toBe(true);
      expect(filters[0]).toMatchObject({
        $or: [{ title: "a" }, { title: "b" }],
        $and: [{ $or: [{ title: { $regex: "hello", $options: "i" } }] }],
      });
    });

    it("executes groupBy queries through the aggregation pipeline", async () => {
      const aggregate = vi.fn().mockResolvedValue([
        { _id: "draft", items: [{ _id: "1" }] },
        { _id: "publish", items: [{ _id: "2" }, { _id: "3" }] },
      ]);
      const { model } = captureModel();
      (model as unknown as { aggregate: typeof aggregate }).aggregate = aggregate;
      const qb = new MongoQueryBuilder<BaseEntity>(model).groupBy("status" as never);

      const res = await qb.execute();

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toEqual([{ _id: "1" }, { _id: "2" }, { _id: "3" }]);
      }
      expect(aggregate).toHaveBeenCalledWith([
        { $match: {} },
        { $group: { _id: "$status", items: { $push: "$$ROOT" } } },
      ]);
    });
  });
});

describe("mongo-query-builder-sort", () => {
  /** Mongoose model stub that records every find() filter and sort() spec. */
  function captureModel() {
    const sorts: Record<string, 1 | -1>[] = [];
    const finds: Record<string, unknown>[] = [];
    const chain: Record<string, unknown> = {};
    chain.sort = (spec: Record<string, 1 | -1>) => {
      sorts.push(spec);
      return chain;
    };
    chain.select = () => chain;
    chain.skip = () => chain;
    chain.limit = () => chain;
    chain.lean = () => chain;
    chain.exec = async () => [];
    const model = {
      find: (query: Record<string, unknown>) => {
        finds.push(query);
        return chain;
      },
    } as unknown as Model<BaseEntity>;
    return { model, finds, sorts };
  }

  async function sortedSpec(build: (qb: MongoQueryBuilder<BaseEntity>) => void) {
    const { model, sorts } = captureModel();
    const qb = new MongoQueryBuilder<BaseEntity>(model);
    build(qb);
    const res = await qb.execute();
    expect(res.success).toBe(true);
    return sorts.at(-1);
  }

  describe("MongoQueryBuilder paginated sort tie-breaker", () => {
    it("follows a DESC primary sort (no mixed direction)", async () => {
      const spec = await sortedSpec((qb) =>
        qb.sort("createdAt", "desc").paginate({ page: 1, pageSize: 10 }),
      );
      expect(spec).toEqual({ createdAt: -1, _id: -1 });
    });

    it("follows an ASC primary sort", async () => {
      const spec = await sortedSpec((qb) =>
        qb.sort("createdAt", "asc").paginate({ page: 1, pageSize: 10 }),
      );
      expect(spec).toEqual({ createdAt: 1, _id: 1 });
    });

    it("matches the LAST clause of a multi-field sort", async () => {
      const spec = await sortedSpec((qb) =>
        qb
          .orderBy([
            // `status` is a dynamic collection column — not part of the static BaseEntity shape.
            { field: "status" as unknown as keyof BaseEntity, direction: "asc" },
            { field: "createdAt", direction: "desc" },
          ])
          .paginate({ page: 1, pageSize: 10 }),
      );
      expect(spec).toEqual({ status: 1, createdAt: -1, _id: -1 });
    });

    it("never overwrites an explicit _id sort key", async () => {
      const spec = await sortedSpec((qb) =>
        qb.sort("_id", "asc").paginate({ page: 1, pageSize: 10 }),
      );
      expect(spec).toEqual({ _id: 1 });
    });

    it("keeps the historical _id ASC tiebreak when no sort is given", async () => {
      const spec = await sortedSpec((qb) => qb.paginate({ page: 2, pageSize: 10 }));
      expect(spec).toEqual({ _id: 1 });
    });

    it("adds no tiebreak when the query is not paginated", async () => {
      const spec = await sortedSpec((qb) => qb.sort("createdAt", "desc"));
      expect(spec).toEqual({ createdAt: -1 });
    });
  });

  describe("MongoQueryBuilder sort direction normalization", () => {
    // `status` is a dynamic collection column — not part of the static BaseEntity shape.
    const field = "status" as unknown as keyof BaseEntity;
    // Mongo-style numeric directions, as `defaultPageSortOption()` / untyped
    // passthrough callers emit them. Narrow documented cast — the public builder
    // signature is `"asc" | "desc"`; `any` would hide the regression.
    const numericAsc = 1 as unknown as "asc";
    const numericDesc = -1 as unknown as "desc";

    it('maps a numeric 1 to the same ascending sort as "asc"', async () => {
      const numeric = await sortedSpec((qb) => qb.sort(field, numericAsc));
      const wire = await sortedSpec((qb) => qb.sort(field, "asc"));
      expect(numeric).toEqual({ status: 1 });
      expect(numeric).toEqual(wire);
    });

    it('maps a numeric -1 to the same descending sort as "desc"', async () => {
      const numeric = await sortedSpec((qb) => qb.sort(field, numericDesc));
      const wire = await sortedSpec((qb) => qb.sort(field, "desc"));
      expect(numeric).toEqual({ status: -1 });
      expect(numeric).toEqual(wire);
    });

    it("drives the _id tiebreak from the normalized direction when paginated", async () => {
      // Regression: the literal `=== "asc"` comparison inverted `1` to DESC and
      // emitted { status: -1, _id: -1 } — the mixed-direction class that broke
      // SQL keyset pagination (page N+1 repeated page N).
      const spec = await sortedSpec((qb) =>
        qb.sort(field, numericAsc).paginate({ page: 1, pageSize: 10 }),
      );
      expect(spec).toEqual({ status: 1, _id: 1 });
    });
  });

  describe("MongoQueryBuilder cursor contract (keyset is owned by page-utils/findPage)", () => {
    // Dynamic schema key — not part of the static BaseEntity shape.
    const field = "createdAt" as unknown as keyof BaseEntity;
    // Wire + Mongo-style numeric directions; the deleted branch compared
    // `=== "desc"` and mapped `-1` to `$gt` — the inverse seek direction.
    const directions: Array<"asc" | "desc" | undefined> = [
      "asc",
      "desc",
      1 as unknown as "asc",
      -1 as unknown as "desc",
      undefined,
    ];

    it("ignores a legacy 'field:value' string cursor for every direction form", async () => {
      for (const sortDirection of directions) {
        const { model, finds } = captureModel();
        const qb = new MongoQueryBuilder<BaseEntity>(model);
        qb.paginate({
          page: 1,
          pageSize: 10,
          cursor: "createdAt:2024-01-01T00:00:00.000Z",
          sortField: field as string,
          sortDirection,
        });
        const res = await qb.execute();
        expect(res.success, `direction: ${String(sortDirection)}`).toBe(true);
        // No $lt/$gt comparison may leak in from a string cursor — a reintroduced
        // branch would inject { createdAt: { $lt | $gt: "…" } } here.
        expect(finds.at(-1), `direction: ${String(sortDirection)}`).toEqual({});
      }
    });

    it("never consumes the opaque keyset cursor emitted by page-utils", async () => {
      const { model, finds } = captureModel();
      const qb = new MongoQueryBuilder<BaseEntity>(model);
      qb.paginate({
        pageSize: 10,
        cursor: encodePageCursor({ id: "row-1", f: "createdAt", v: 123, d: "asc" }),
      });
      const res = await qb.execute();
      expect(res.success).toBe(true);
      expect(finds.at(-1)).toEqual({});
    });
  });
});
