/**
 * @file tests/unit/databases/mongo-query-builder-hardening.test.ts
 * @description Regression tests for MongoQueryBuilder hardening:
 * sanitizer coverage on the builder path, $and merging for repeated field
 * conditions, loud failure for function predicates, and adapter mapQuery wiring.
 *
 * ### Features:
 * - buildQuery runs the sanitizer (blocks $where / unsafe $regex)
 * - repeated conditions on one field merge under $and instead of overwriting
 * - function where() throws instead of silently doing nothing
 * - injected mapQuery is applied before execution
 */

import { describe, expect, it, vi } from "vitest";
import type { Model } from "mongoose";
import type { BaseEntity } from "@src/databases/db-interface";
import { MongoQueryBuilder } from "@src/databases/mongodb/mongo-query-builder";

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
