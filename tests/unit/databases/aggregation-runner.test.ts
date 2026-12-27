/**
 * @file tests/unit/databases/aggregation-runner.test.ts
 * @description
 * Unit guard for the SQL aggregation runner `executeSqlAggregate()` in
 * `src/databases/core/aggregation.ts` — the half that drives the translated
 * plan through the adapter's `SqlAggregateContext` contract (drizzle chain,
 * tenant/soft-delete clamp, month-bucket wiring, error wrapping).
 *
 * Features:
 * - Fail-closed refusals are returned as a `NOT_SUPPORTED` envelope OUTSIDE
 *   `wrap()` (never double-wrapped as `{ success: true, data: { success: false } }`)
 * - Happy path: `$match` + `$group` (`$sum`/`$avg`/`$min`/`$max`) + `$sort` +
 *   `$skip` + `$limit` maps onto `select → from → where → groupBy → orderBy →
 *   limit → offset` with the tenant/soft-delete condition AND-ed in
 * - Month-bucket `$dateToString` group keys: native column → engine SQL,
 *   non-`%Y-%m` formats and dynamic (non-materialized) fields refused
 * - Unknown collection table and query errors surface through `wrap()` as a
 *   failed `DatabaseResult` instead of throwing
 */

import { describe, expect, it } from "vitest";
import { sql, type SQL } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { executeSqlAggregate, type SqlAggregateContext } from "@src/databases/core/aggregation";
import type { DatabaseResult } from "@src/databases/db-interface";

/** Narrow a failed result (or fail the test when the call unexpectedly succeeded). */
function failed<T>(result: DatabaseResult<T>) {
  if (result.success) throw new Error("expected a failed DatabaseResult, got success");
  return result;
}

/** Narrow a successful result (or fail the test with the returned message). */
function succeeded<T>(result: DatabaseResult<T>): T {
  if (!result.success) {
    throw new Error(`expected a successful DatabaseResult, got: ${result.message}`);
  }
  return result.data;
}

interface RenderableQuery {
  toQuery(config: {
    escapeName: (name: string) => string;
    escapeParam: (param: unknown, index: number) => string;
    casing: { getColumnCasing: (column: { name: string }) => string };
  }): { sql: string; params: unknown[] };
}

/** Renders an expression the way the adapter's `toQuery` would. */
function render(query: SQL): string {
  return (query as unknown as RenderableQuery).toQuery({
    escapeName: (name) => `"${name}"`,
    escapeParam: (_param, index) => `$${index + 1}`,
    casing: { getColumnCasing: (column) => column.name },
  }).sql;
}

interface QueryHarness {
  calls: string[];
  steps: {
    selection?: Record<string, SQL>;
    where?: SQL;
    groupBy?: SQL[];
    orderBy?: SQL[];
    limit?: number;
    offset?: number;
  };
  db: { select(selection: Record<string, SQL>): unknown };
}

/** Chainable drizzle-shaped mock that resolves to `rows` (or rejects with `error`). */
function createDb(rows: Record<string, unknown>[], error?: Error): QueryHarness {
  const harness: QueryHarness = { calls: [], steps: {}, db: undefined as never };
  const chain = {
    from() {
      harness.calls.push("from");
      return chain;
    },
    where(condition: SQL) {
      harness.calls.push("where");
      harness.steps.where = condition;
      return chain;
    },
    groupBy(...args: SQL[]) {
      harness.calls.push("groupBy");
      harness.steps.groupBy = args;
      return chain;
    },
    orderBy(...args: SQL[]) {
      harness.calls.push("orderBy");
      harness.steps.orderBy = args;
      return chain;
    },
    limit(value: number) {
      harness.calls.push("limit");
      harness.steps.limit = value;
      return chain;
    },
    offset(value: number) {
      harness.calls.push("offset");
      harness.steps.offset = value;
      return chain;
    },
    // oxlint-disable-next-line unicorn/no-thenable -- Drizzle query builder mock must be awaitable
    then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
      return error
        ? Promise.reject(error).then(resolve, reject)
        : Promise.resolve(rows).then(resolve, reject);
    },
  };
  harness.db = {
    select(selection: Record<string, SQL>) {
      harness.calls.push("select");
      harness.steps.selection = selection;
      return chain;
    },
  };
  return harness;
}

const postsTable = sqliteTable("posts", {
  _id: text("_id"),
  title: text("title"),
  views: integer("views"),
  createdAt: integer("created_at"),
});

interface ContextOptions {
  tableExists?: boolean;
  nativeColumns?: string[];
  rows?: Record<string, unknown>[];
  error?: Error;
  type?: string;
}

/** Mock `SqlAggregateContext` whose `mapQuery` marks the tenant clamp and filters. */
function createContext(options: ContextOptions = {}) {
  const harness = createDb(options.rows ?? [], options.error);
  const nativeColumns = new Set(options.nativeColumns ?? []);
  const ctx: SqlAggregateContext = {
    type: options.type ?? "sqlite",
    convertDatesOptions: {},
    getTable: (collection) =>
      options.tableExists !== false && collection === "posts" ? postsTable : null,
    getColumn: (table, name) =>
      nativeColumns.has(name) ? (table as unknown as Record<string, unknown>)[name] : undefined,
    getJsonField: (name) => sql.raw(`J[${name}]`),
    getJsonNumericField: (name) => sql.raw(`N[${name}]`),
    getJsonOrderedField: (name) => sql.raw(`O[${name}]`),
    // Empty filter = the adapter's base condition (tenant scope + soft-delete clamp).
    mapQuery: (_table, filter) => {
      const keys = Object.keys((filter ?? {}) as Record<string, unknown>);
      return sql.raw(keys.length === 0 ? "TENANT" : `WHERE[${keys.join(",")}]`);
    },
    clampSoftDeleted: (_table, query) => query,
    getPhysicalSelection: () => ({ _id: sql.raw("id"), title: sql.raw("title") }),
    getDrizzleInstance: () => harness.db,
    wrap: async (operation, errorCode) => {
      try {
        return { success: true, data: await operation() };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, message, error: { code: errorCode, message } };
      }
    },
  };
  return { ctx, harness };
}

describe("executeSqlAggregate — SQL aggregation runner", () => {
  it("returns NOT_SUPPORTED refusals outside wrap() (never double-wrapped)", async () => {
    const { ctx } = createContext();

    const result = await executeSqlAggregate(ctx, "posts", [
      { $lookup: { from: "authors", as: "author" } },
    ]);

    expect(result.success).toBe(false);
    const failure = failed(result);
    expect(failure.message).toContain("$lookup");
    expect(failure.error.code).toBe("NOT_SUPPORTED");
  });

  it("reports a missing collection table through wrap()", async () => {
    const { ctx } = createContext({ tableExists: false });

    const result = await executeSqlAggregate(ctx, "ghost", [{ $match: { status: "published" } }]);

    expect(result.success).toBe(false);
    expect(failed(result).message).toContain("Collection table not found: ghost");
  });

  it("surfaces query errors through wrap() instead of throwing", async () => {
    const { ctx } = createContext({ error: new Error("connection reset") });

    const result = await executeSqlAggregate(ctx, "posts", [{ $match: { status: "draft" } }]);

    expect(result.success).toBe(false);
    expect(failed(result).message).toBe("connection reset");
  });

  it("maps $match/$group/$sort/$skip/$limit onto the drizzle chain and AND-s the basis condition", async () => {
    const rows = [{ _id: "tech", total: 9, count: 3, avgViews: 3, lowest: 1, highest: 5 }];
    const { ctx, harness } = createContext({ rows, nativeColumns: ["views"] });

    const result = await executeSqlAggregate(ctx, "posts", [
      { $match: { status: "published" } },
      {
        $group: {
          _id: "$category",
          total: { $sum: "$views" },
          count: { $sum: 1 },
          avgViews: { $avg: "$views" },
          lowest: { $min: "$views" },
          highest: { $max: "$views" },
        },
      },
      { $sort: { total: -1 } },
      { $skip: 1 },
      { $limit: 5 },
    ]);

    expect(result.success).toBe(true);
    expect(succeeded(result)).toEqual(rows);
    expect(harness.calls).toEqual([
      "select",
      "from",
      "where",
      "groupBy",
      "orderBy",
      "limit",
      "offset",
    ]);
    expect(harness.steps.limit).toBe(5);
    expect(harness.steps.offset).toBe(1);

    // Tenant/soft-delete clamp first, then the $match condition.
    const where = render(harness.steps.where as SQL);
    expect(where).toContain("TENANT");
    expect(where).toContain("WHERE[status]");
    expect(where.indexOf("TENANT")).toBeLessThan(where.indexOf("WHERE[status]"));

    // $group key + the five accumulators; $sort maps on the group alias.
    const groupBy = harness.steps.groupBy ?? [];
    expect(groupBy).toHaveLength(1);
    expect(render(groupBy[0])).toBe("J[category]");
    expect(harness.steps.selection).toBeDefined();
    expect(Object.keys(harness.steps.selection ?? {}).sort()).toEqual(
      ["_id", "avgViews", "count", "highest", "lowest", "total"].sort(),
    );
    expect(harness.steps.orderBy).toHaveLength(1);
    expect(render((harness.steps.orderBy ?? [])[0])).toContain("DESC");
  });

  it("falls back to the physical selection when the pipeline has no $group/$count/$project", async () => {
    const { ctx, harness } = createContext({ rows: [{ _id: "p1", title: "Hello" }] });

    const result = await executeSqlAggregate(ctx, "posts", [
      { $match: { status: "published" } },
      { $limit: 3 },
    ]);

    expect(result.success).toBe(true);
    expect(succeeded(result)).toEqual([{ _id: "p1", title: "Hello" }]);
    expect(harness.steps.selection).toEqual({ _id: sql.raw("id"), title: sql.raw("title") });
    expect(harness.steps.limit).toBe(3);
    expect(harness.steps.groupBy).toBeUndefined();
  });

  it("wires a native month bucket through dateMonthExpression (sqlite strftime)", async () => {
    const rows = [{ _id: "2026-12", count: 2 }];
    const { ctx, harness } = createContext({ rows, nativeColumns: ["createdAt"] });

    const result = await executeSqlAggregate(ctx, "posts", [
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
          count: { $sum: 1 },
        },
      },
    ]);

    expect(result.success).toBe(true);
    expect(succeeded(result)).toEqual(rows);
    const [groupKey] = harness.steps.groupBy ?? [];
    expect(render(groupKey)).toContain("strftime('%Y-%m'");
    expect(render(groupKey)).toContain('"created_at"');
  });

  it.each(["sqlite", "postgresql", "mariadb"])(
    "formats the month bucket with the engine-specific expression (%s)",
    async (engine) => {
      const { ctx, harness } = createContext({
        rows: [{ _id: "2026-12", count: 1 }],
        nativeColumns: ["createdAt"],
        type: engine,
      });

      const result = await executeSqlAggregate(ctx, "posts", [
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m", date: { $toDate: "$createdAt" } } },
            count: { $sum: 1 },
          },
        },
      ]);

      expect(result.success).toBe(true);
      expect(succeeded(result)).toEqual([{ _id: "2026-12", count: 1 }]);
      const [groupKey] = harness.steps.groupBy ?? [];
      const rendered = render(groupKey);
      if (engine === "sqlite") expect(rendered).toContain("strftime");
      if (engine === "postgresql") expect(rendered).toContain("to_char");
      if (engine === "mariadb") expect(rendered).toContain("date_format");
    },
  );

  it("refuses a $dateToString group key whose format is not %Y-%m", async () => {
    const { ctx } = createContext({ nativeColumns: ["createdAt"] });

    const result = await executeSqlAggregate(ctx, "posts", [
      {
        $group: {
          _id: { $dateToString: { format: "%Y", date: "$createdAt" } },
          count: { $sum: 1 },
        },
      },
    ]);

    expect(result.success).toBe(false);
    const failure = failed(result);
    expect(failure.error.code).toBe("NOT_SUPPORTED");
    expect(failure.message).toContain('format "%Y" is not supported');
  });

  it("refuses a month bucket on a dynamic (non-materialized) field", async () => {
    const { ctx } = createContext({ nativeColumns: [] });

    const result = await executeSqlAggregate(ctx, "posts", [
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$metadata.createdAt" } },
          count: { $sum: 1 },
        },
      },
    ]);

    expect(result.success).toBe(false);
    const failure = failed(result);
    expect(failure.error.code).toBe("NOT_SUPPORTED");
    expect(failure.message).toContain("no month formatter");
  });

  it("supports a terminal $count stage", async () => {
    const rows = [{ total: 42 }];
    const { ctx, harness } = createContext({ rows });

    const result = await executeSqlAggregate(ctx, "posts", [
      { $match: { status: "published" } },
      { $count: "total" },
    ]);

    expect(result.success).toBe(true);
    expect(succeeded(result)).toEqual(rows);
    expect(render(harness.steps.selection?.total as SQL)).toContain("COUNT(*)");
  });
});
