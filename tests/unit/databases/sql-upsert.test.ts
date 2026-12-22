/**
 * @file tests/unit/databases/sql-upsert.test.ts
 * @description Unit tests for the SQL upsert pipeline's branching, JSON merge
 * eligibility, and tenant conflict guards (sql-upsert.ts).
 *
 * Full end-to-end upsert semantics run against real engines in the integration
 * suite; these tests stay at the pipeline boundary and assert rendered SQL /
 * bound params / returned rows rather than mock call choreography.
 *
 * Features:
 * - Dialect JSON merge SET expression (`json_patch` / `jsonb ||` / `JSON_MERGE_PATCH`)
 * - Empty batch short-circuit without touching the database
 * - Batch partition into PK conflict updates and non-PK find-then-insert/update fallback
 * - Single PK upsert tenant isolation (never rewrites `tenantId`, scoped conflict predicate)
 * - MariaDB `IF(tenantId <=> VALUES(tenantId), …)` conflict guard
 * - JSON patch eligibility fallback when a dialect cannot merge in one statement
 */

import { describe, expect, it } from "vitest";
import { sql, type Column, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { PgDialect } from "drizzle-orm/pg-core";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import {
  buildJsonUpsertMergeSet,
  executeSqlUpsert,
  executeSqlUpsertMany,
  type DrizzleUpsertStatement,
  type DrizzleWriteHandle,
  type SqlUpsertContext,
} from "@src/databases/core/sql-upsert";
import { setJsonDataPatch } from "@src/databases/core/query-primitives";
import type {
  BaseEntity,
  DatabaseId,
  EntityCreate,
  EntityUpdate,
  QueryFilter,
} from "@src/databases/db-interface";

type Dialect = "sqlite" | "postgresql" | "mariadb";

const dummyTable = sqliteTable("test_items", {
  _id: text("_id"),
  data: text("data"),
  tenantId: text("tenantId"),
});

interface ConflictUpdateCall {
  target: unknown;
  set: Record<string, unknown>;
  setWhere?: unknown;
}

interface CapturedUpsert {
  values: Record<string, unknown>[];
  conflicts: ConflictUpdateCall[];
  duplicateSets: Record<string, unknown>[];
  findOneQueries: Array<{ collection: string; query: Record<string, unknown> }>;
  insertData: Record<string, unknown>[];
  updateData: Array<{ id: DatabaseId; data: Record<string, unknown> }>;
  mergeChecks: Record<string, unknown>[];
}

interface MockContextOptions {
  dialect?: Dialect;
  existing?: Record<string, unknown> | null;
  dataPatch?: Record<string, unknown>;
  canMergeJson?: (patch: Record<string, unknown>) => boolean;
}

function renderSql(dialect: Dialect, expression: unknown): { sql: string; params: unknown[] } {
  const query = expression as SQL;
  if (dialect === "postgresql") return new PgDialect().sqlToQuery(query);
  if (dialect === "mariadb") return new MySqlDialect().sqlToQuery(query);
  return new SQLiteSyncDialect().sqlToQuery(query);
}

function makeStatement(
  values: Record<string, unknown>[],
  captured: CapturedUpsert,
): DrizzleUpsertStatement {
  const statement: DrizzleUpsertStatement = {
    run: async () => undefined,
    returning: async () => values.map((row) => ({ ...row })),
    onConflictDoUpdate: (config) => {
      captured.conflicts.push({
        target: config.target,
        set: config.set,
        setWhere: config.setWhere,
      });
      return statement;
    },
    onDuplicateKeyUpdate: (config) => {
      captured.duplicateSets.push(config.set);
      return statement;
    },
  };
  return statement;
}

function createMockContext(options: MockContextOptions = {}): {
  ctx: SqlUpsertContext;
  captured: CapturedUpsert;
} {
  const dialect = options.dialect ?? "sqlite";
  const captured: CapturedUpsert = {
    values: [],
    conflicts: [],
    duplicateSets: [],
    findOneQueries: [],
    insertData: [],
    updateData: [],
    mergeChecks: [],
  };
  const quoteIdentifier = (name: string) => (dialect === "mariadb" ? `\`${name}\`` : `"${name}"`);

  const findOne: SqlUpsertContext["findOne"] = async <T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
  ) => {
    captured.findOneQueries.push({
      collection,
      query: query as unknown as Record<string, unknown>,
    });
    return { success: true as const, data: (options.existing ?? null) as T | null };
  };

  const insert: SqlUpsertContext["insert"] = async <T extends BaseEntity>(
    _collection: string,
    data: EntityCreate<T>,
  ) => {
    const record = data as unknown as Record<string, unknown>;
    captured.insertData.push({ ...record });
    return { success: true as const, data: record as T };
  };

  const update: SqlUpsertContext["update"] = async <T extends BaseEntity>(
    _collection: string,
    id: DatabaseId,
    data: EntityUpdate<T>,
  ) => {
    const record = data as unknown as Record<string, unknown>;
    captured.updateData.push({ id, data: { ...record } });
    return { success: true as const, data: { _id: id, ...record } as T };
  };

  const ctx = {
    type: dialect,
    insertReturnsRows: true,
    persistTimestampsAsDate: true,
    convertDatesOptions: {},
    getTable: () => dummyTable,
    getColumn: (table: unknown, name: string) => {
      const columns = table as unknown as Record<string, Column | undefined>;
      return columns[name];
    },
    ensureTableSchemaRegistered: () => undefined,
    isMissingTableError: () => false,
    getDrizzleInstance: (): DrizzleWriteHandle => ({
      insert: (_table: unknown) => ({
        values: (rows: unknown) => {
          const list = (Array.isArray(rows) ? rows : [rows]) as Record<string, unknown>[];
          captured.values.push(...list.map((row) => ({ ...row })));
          return makeStatement(list, captured);
        },
      }),
    }),
    prepareValues: (_table, data, id) => {
      const values: Record<string, unknown> = { ...(data as Record<string, unknown>) };
      if (id !== undefined && id !== null) values._id = id;
      if (options.dataPatch) setJsonDataPatch(values, options.dataPatch);
      return values;
    },
    writeNow: () => new Date(),
    withWriteLock: async <T>(fn: () => T | Promise<T>): Promise<T> => await fn(),
    validateEntryId: () => null,
    wrap: async <T>(operation: () => Promise<T>) => {
      try {
        return { success: true as const, data: await operation() };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          success: false as const,
          message,
          error: { code: "TEST_ERR", message },
        };
      }
    },
    findOne,
    update,
    insert,
    canMergeJsonInOneStatement: (patch: Record<string, unknown>) => {
      captured.mergeChecks.push(patch);
      return options.canMergeJson ? options.canMergeJson(patch) : true;
    },
    quoteIdentifier,
    jsonMergeWrapper: (colSql: string) => {
      if (dialect === "mariadb") {
        return { prefix: `JSON_MERGE_PATCH(COALESCE(${colSql}, '{}'), `, suffix: ")" };
      }
      if (dialect === "postgresql") {
        return { prefix: `COALESCE(${colSql}, '{}'::jsonb) || `, suffix: "::jsonb" };
      }
      return { prefix: `json_patch(COALESCE(${colSql}, '{}'), `, suffix: ")" };
    },
    jsonUpsertMergeSet: () => sql`1`,
  } as SqlUpsertContext;
  ctx.jsonUpsertMergeSet = (table: unknown) => buildJsonUpsertMergeSet(ctx, table);

  return { ctx, captured };
}

describe("SQL Upsert Pipeline", () => {
  it("builds the dialect JSON merge SET expression", () => {
    const cases: Array<{ dialect: Dialect; expected: string }> = [
      {
        dialect: "sqlite",
        expected: `json_patch(COALESCE("test_items"."data", '{}'), excluded."data")`,
      },
      {
        dialect: "postgresql",
        expected: `COALESCE("test_items"."data", '{}'::jsonb) || excluded."data"::jsonb`,
      },
      {
        dialect: "mariadb",
        expected: "JSON_MERGE_PATCH(COALESCE(`test_items`.`data`, '{}'), VALUES(`data`))",
      },
    ];

    for (const testCase of cases) {
      const { ctx } = createMockContext({ dialect: testCase.dialect });
      const table = ctx.getTable("test_items");
      const mergeSet = buildJsonUpsertMergeSet(ctx, table);
      const rendered = renderSql(testCase.dialect, mergeSet);
      expect(rendered.sql, testCase.dialect).toBe(testCase.expected);
      expect(rendered.params, testCase.dialect).toEqual([]);
    }
  });

  it("handles batch upsert with an empty items array without touching the database", async () => {
    const { ctx, captured } = createMockContext();
    const res = await executeSqlUpsertMany(ctx, "test_items", []);

    expect(res).toEqual({ success: true, data: [] });
    expect(captured.values).toEqual([]);
    expect(captured.findOneQueries).toEqual([]);
    expect(captured.mergeChecks).toEqual([]);
  });

  it("partitions batch upsert into PK conflict and non-PK find-then-update paths", async () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";
    const { ctx, captured } = createMockContext({
      existing: { _id: "existing-2", title: "Old" },
    });
    const res = await executeSqlUpsertMany(ctx, "test_items", [
      { query: { _id: validUuid } as never, data: { title: "Item 1" } as never },
      {
        query: { slug: "slug-2" } as never,
        data: { title: "Item 2", slug: "slug-2" } as never,
      },
    ]);

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toEqual([
      { _id: validUuid, title: "Item 1" },
      { _id: "existing-2", title: "Item 2", slug: "slug-2" },
    ]);

    // PK item went through the conflict statement with the prepared values.
    expect(captured.conflicts).toHaveLength(1);
    expect(captured.values).toEqual([{ _id: validUuid, title: "Item 1" }]);
    // Non-PK item went through findOne + update (no second conflict statement).
    expect(captured.findOneQueries).toEqual([
      { collection: "test_items", query: { slug: "slug-2" } },
    ]);
    expect(captured.updateData).toEqual([
      {
        id: "existing-2",
        data: { title: "Item 2", slug: "slug-2" },
      },
    ]);
    expect(captured.insertData).toEqual([]);
  });

  it("routes non-PK upsert to find-then-insert when no row exists", async () => {
    const { ctx, captured } = createMockContext({ existing: null });
    const data = { title: "UniqueTitle", slug: "unique-title" };
    const res = await executeSqlUpsert(
      ctx,
      "test_items",
      { slug: "unique-title" } as never,
      data as never,
    );

    expect(res).toEqual({ success: true, data });
    expect(captured.findOneQueries).toEqual([
      { collection: "test_items", query: { slug: "unique-title" } },
    ]);
    expect(captured.insertData).toEqual([data]);
    expect(captured.conflicts).toEqual([]);
    expect(captured.updateData).toEqual([]);
  });

  it("routes PK upsert through a tenant-scoped conflict update without rewriting tenantId", async () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";
    const patch = { title: "Item 1" };
    const { ctx, captured } = createMockContext({ dataPatch: patch });
    const res = await executeSqlUpsert(
      ctx,
      "test_items",
      { _id: validUuid } as never,
      { title: "Item 1", tenantId: "tenant-a", data: { title: "Item 1" } } as never,
      { tenantId: "tenant-a" } as never,
    );

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toMatchObject({
      _id: validUuid,
      title: "Item 1",
      tenantId: "tenant-a",
    });
    expect(captured.conflicts).toHaveLength(1);
    const conflict = captured.conflicts[0];
    expect(Object.keys(conflict.set).sort()).toEqual(["data", "title"]);
    expect(conflict.set).not.toHaveProperty("tenantId");
    expect(conflict.set).not.toHaveProperty("_id");

    // Ownership predicate scopes the conflict UPDATE to the caller's tenant.
    const setWhere = renderSql("sqlite", conflict.setWhere);
    expect(setWhere.sql).toContain('"test_items"."tenantId"');
    expect(setWhere.params).toContain("tenant-a");

    const mergedData = renderSql("sqlite", conflict.set.data);
    expect(mergedData.sql).toBe(`json_patch(COALESCE("test_items"."data", '{}'), excluded."data")`);
  });

  it("guards MariaDB conflict updates against cross-tenant overwrites with IF(... <=> ...)", async () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";
    const patch = { title: "Item 1" };
    const { ctx, captured } = createMockContext({ dialect: "mariadb", dataPatch: patch });
    const res = await executeSqlUpsert(
      ctx,
      "test_items",
      { _id: validUuid } as never,
      { title: "Item 1", tenantId: "tenant-a", data: { title: "Item 1" } } as never,
      { tenantId: "tenant-a" } as never,
    );

    expect(res.success).toBe(true);
    expect(captured.conflicts).toEqual([]);
    expect(captured.duplicateSets).toHaveLength(1);
    const set = captured.duplicateSets[0];
    expect(Object.keys(set).sort()).toEqual(["data", "title"]);
    expect(set).not.toHaveProperty("tenantId");
    expect(set).not.toHaveProperty("_id");

    const titleSet = renderSql("mariadb", set.title);
    expect(titleSet.sql).toContain("IF(`tenantId` <=> VALUES(`tenantId`)");
    const dataSet = renderSql("mariadb", set.data);
    expect(dataSet.sql).toContain("IF(`tenantId` <=> VALUES(`tenantId`)");
    expect(dataSet.sql).toContain("JSON_MERGE_PATCH");
  });

  it("falls back to hydrated update when a JSON patch is not single-statement mergeable", async () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";
    const patch = { nested: { a: 1 } };
    const { ctx, captured } = createMockContext({
      existing: { _id: validUuid, title: "Old", data: '{"nested":{"a":0}}' },
      dataPatch: patch,
      canMergeJson: (candidate) => candidate !== patch,
    });
    const res = await executeSqlUpsert(
      ctx,
      "test_items",
      { _id: validUuid } as never,
      { title: "New", data: { nested: { a: 1 } } } as never,
      { tenantId: "tenant-a" } as never,
    );

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toMatchObject({ _id: validUuid, title: "New" });
    expect(captured.mergeChecks).toEqual([patch]);
    expect(captured.conflicts).toEqual([]);
    expect(captured.updateData).toEqual([
      {
        id: validUuid,
        data: { title: "New", data: { nested: { a: 1 } } },
      },
    ]);
  });
});
