/**
 * @file tests/unit/databases/pg-jsonb-binding.test.ts
 * @description PostgreSQL parameter binding and shared column-type plan contracts.
 *
 * Portable contract test for the PostgreSQL parameter binder: a jsonb column
 * receives exactly ONE JSON layer, so an array stays a jsonb array and an
 * object a jsonb object — never a jsonb string whose text is itself JSON.
 *
 * Context (audit F-020 / API-12 class): the regression stores
 * `JSON.stringify(JSON.stringify(array))` in a jsonb column, i.e. a jsonb
 * *string* whose text is `["editor"]`. `jsonb_typeof` then reports `'string'`
 * and the containment operator (`roleIds ? 'reviewer'`), which only indexes a
 * top-level jsonb array/object, matches nothing. `prepareSqlValues` leaves PG
 * values native (`shouldJsonSerializeInPrepare === false`), so `bindPgParam`
 * is the single encode point for inserts, single updates, bulk and batch
 * updates — pinning it here covers every raw write path.
 *
 * Also pins the shared PostgreSQL column-type plan: insert and update agree on
 * `::jsonb` for a renamed data column (B2), `clearStatementCaches()` invalidates
 * the per-table plan cache, `atomicIncrement` quotes identifiers safely, and
 * the pre-refactor insert / single-update / bulk SQL shapes are unchanged.
 *
 * ### jsonb_typeof outcomes pinned in this file
 * - array → `'array'`, object → `'object'` (single layer, parse-once).
 * - plain string → `'string'` (`'"reviewer"'`, not `'"\\"reviewer\\""'`).
 * - number → `'number'`, boolean → `'boolean'`.
 * - `null`/`undefined` → SQL NULL, for which `jsonb_typeof` is SQL NULL; a
 *   JSON null survives only *inside* an object/array payload.
 * - legacy pre-stringified JSON text → repaired to the original array/object.
 *
 * Features:
 * - Binder output shape + emulated `jsonb_typeof` per JS value kind.
 * - Non-json column pass-through (string/number/boolean/null/Date/object).
 * - The F-020 double-encoding invariant over array/object payloads.
 * - SQL-template composition: jsonb params are cast `::jsonb` exactly once.
 * - B2 renamed data column agreement between insert and update.
 * - Plan-cache invalidation, `atomicIncrement` identifier quoting, and
 *   pre-refactor insert / update / bulk SQL shapes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { pgTable, varchar } from "drizzle-orm/pg-core";
import type { DatabaseId } from "@src/databases/db-interface";
import {
  bindPgParam,
  getUpdateTemplate,
  getUpdateValuesTemplates,
  resolvePgColumnTypePlan,
  type PostgresUpdateContext,
} from "@src/databases/postgresql/update-templates";
import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";

type JsonbTypeof = "array" | "object" | "string" | "number" | "boolean" | "null" | null;

interface ColumnShape {
  name?: string;
  dataType?: string;
  columnType?: string;
}

function makeCtx(catalog: Record<string, ColumnShape | undefined>): PostgresUpdateContext {
  return {
    sql: undefined,
    getColumn: (_t: unknown, name: string) => catalog[name],
    getColumnTypePlan: (_t: unknown, col: string) => resolvePgColumnTypePlan(catalog[col], col),
    getTxnSql: () => null,
    convertDatesOptions: {},
    updateValuesTemplateCache: new Map(),
    updateTemplateCache: new Map(),
  };
}

function makeAdapter(catalog: Record<string, ColumnShape | undefined>): PostgreSQLAdapter {
  const adapter = new PostgreSQLAdapter();
  (adapter as unknown as { getColumn: unknown }).getColumn = (_t: unknown, name: string) =>
    catalog[name];
  return adapter;
}

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Emulate `SELECT jsonb_typeof($1::jsonb)` for the value the binder hands to
 * the driver. PostgreSQL parses the bound text exactly once when `::jsonb`
 * runs, so at most one JSON layer is visible to the operator. A `null` return
 * means the parameter bound SQL NULL, whose `jsonb_typeof` is SQL NULL.
 */
function boundJsonbTypeof(bound: unknown): JsonbTypeof {
  if (bound === null || bound === undefined) return null;
  const once: unknown = JSON.parse(String(bound));
  if (once === null) return "null";
  if (Array.isArray(once)) return "array";
  if (typeof once === "string") return "string";
  if (typeof once === "number") return "number";
  if (typeof once === "boolean") return "boolean";
  if (typeof once === "object") return "object";
  throw new Error(`unexpected jsonb payload type: ${typeof once}`);
}

describe("bindPgParam — jsonb parameters carry one JSON layer", () => {
  it("binds a top-level array as a jsonb array, not a jsonb string", () => {
    const roleIds = ["editor", "reviewer"];
    const bound = bindPgParam(roleIds, true);

    // `roleIds ? 'reviewer'` only works when jsonb_typeof($1::jsonb) = 'array'.
    expect(bound).toBe('["editor","reviewer"]');
    expect(boundJsonbTypeof(bound)).toBe("array");
    // Single layer: parsing yields the array itself, never a nested string.
    expect(JSON.parse(String(bound))).toEqual(roleIds);
  });

  it("binds a workflow history array as a jsonb array", () => {
    const history = [
      { fromState: "draft", toState: "review", userId: "u1", timestamp: 1700000000000 },
    ];
    const bound = bindPgParam(history, true);

    expect(bound).toBe(JSON.stringify(history));
    expect(boundJsonbTypeof(bound)).toBe("array");
    expect(JSON.parse(String(bound))).toEqual(history);
  });

  it("binds a plain object as a jsonb object", () => {
    const doc = { entryId: "e1", currentState: "draft", assigneeId: null };
    const bound = bindPgParam(doc, true);

    expect(bound).toBe('{"entryId":"e1","currentState":"draft","assigneeId":null}');
    // jsonb_typeof = 'object'; the inner JSON null stays a jsonb null value.
    expect(boundJsonbTypeof(bound)).toBe("object");
    expect(JSON.parse(String(bound))).toEqual(doc);
  });

  it("binds a plain string as a jsonb string (scalar), never a JSON-encoded string", () => {
    const bound = bindPgParam("reviewer", true);

    // jsonb_typeof = 'string'. The value is quoted once — `"reviewer"`, not
    // `"\"reviewer\""` (which would be a jsonb string holding a JSON string).
    expect(bound).toBe('"reviewer"');
    expect(boundJsonbTypeof(bound)).toBe("string");
    expect(JSON.parse(String(bound))).toBe("reviewer");
  });

  it("binds numbers and booleans as jsonb scalars", () => {
    const numberBound = bindPgParam(42, true);
    expect(numberBound).toBe("42");
    expect(boundJsonbTypeof(numberBound)).toBe("number");

    const trueBound = bindPgParam(true, true);
    expect(trueBound).toBe("true");
    expect(boundJsonbTypeof(trueBound)).toBe("boolean");

    const falseBound = bindPgParam(false, true);
    expect(falseBound).toBe("false");
    expect(boundJsonbTypeof(falseBound)).toBe("boolean");
  });

  it("binds null/undefined as SQL NULL (jsonb_typeof is SQL NULL, not 'null')", () => {
    expect(bindPgParam(null, true)).toBeNull();
    expect(bindPgParam(undefined, true)).toBeNull();
    expect(boundJsonbTypeof(bindPgParam(null, true))).toBeNull();
    expect(boundJsonbTypeof(bindPgParam(undefined, true))).toBeNull();

    // A JSON null is preserved only as a *value* inside an object/array payload.
    const withNullValue = bindPgParam({ assigneeId: null }, true);
    expect(withNullValue).toBe('{"assigneeId":null}');
    expect(boundJsonbTypeof(withNullValue)).toBe("object");
  });

  it("repairs a legacy pre-stringified array instead of double-encoding it", () => {
    // A row written by the buggy path reads back as the JS string
    // '["editor","reviewer"]' (the column is a jsonb *string*). Re-writing
    // that value must store a jsonb array, not `"[\"editor\"]"`.
    const legacy = JSON.stringify(["editor", "reviewer"]);
    const bound = bindPgParam(legacy, true);

    expect(bound).toBe('["editor","reviewer"]');
    expect(boundJsonbTypeof(bound)).toBe("array");
    expect(JSON.parse(String(bound))).toEqual(["editor", "reviewer"]);
  });

  it("never nests a JSON string inside an array/object payload (F-020 invariant)", () => {
    const payloads: unknown[] = [[], ["editor"], [{ fromState: "draft" }], {}, { a: [1, 2] }];

    for (const payload of payloads) {
      const bound = bindPgParam(payload, true);
      expect(typeof bound).toBe("string");
      const once: unknown = JSON.parse(String(bound));
      // The double-encoding signature is `once` itself being a JSON string.
      expect(typeof once).not.toBe("string");
      expect(once).toEqual(payload);
    }
  });
});

describe("bindPgParam — non-json columns pass native values through", () => {
  it("leaves strings, numbers, booleans, null and undefined untouched", () => {
    expect(bindPgParam("draft", false)).toBe("draft");
    expect(bindPgParam(42, false)).toBe(42);
    expect(bindPgParam(true, false)).toBe(true);
    expect(bindPgParam(null, false)).toBeNull();
    expect(bindPgParam(undefined, false)).toBeNull();
  });

  it("converts a Date to ISO text for a timestamptz parameter", () => {
    expect(bindPgParam(new Date("2026-01-02T03:04:05.000Z"), false)).toBe(
      "2026-01-02T03:04:05.000Z",
    );
  });

  it("JSON-encodes an object aimed at a text column exactly once", () => {
    const bound = bindPgParam({ a: 1 }, false);
    expect(bound).toBe('{"a":1}');
    expect(JSON.parse(String(bound))).toEqual({ a: 1 });
  });
});

describe("PostgreSQL update templates cast jsonb params once", () => {
  const catalog: Record<string, ColumnShape> = {
    _id: { name: "_id", dataType: "string", columnType: "PgVarchar" },
    roleIds: { name: "roleIds", dataType: "json", columnType: "PgJsonb" },
    role: { name: "role", dataType: "string", columnType: "PgVarchar" },
    history: { name: "history", dataType: "json", columnType: "PgJsonb" },
    currentState: { name: "currentState", dataType: "string", columnType: "PgVarchar" },
  };

  it("emits `$n::jsonb` for jsonb columns and a bare `$n` for text (single decode)", () => {
    const tpl = getUpdateTemplate(
      makeCtx(catalog),
      {},
      "auth_users",
      ["roleIds", "role"],
      "_id",
      "",
      false,
      null,
      false,
    );

    expect(tpl.isJsonMap).toEqual([true, false]);
    expect(tpl.sqlWithReturning).toBe(
      'UPDATE "auth_users" SET "roleIds" = $1::jsonb, "role" = $2 WHERE "_id" = $3 RETURNING *',
    );
  });

  it("emits `u.cN::jsonb` in the VALUES batch template (bound text cast once)", () => {
    const templates = getUpdateValuesTemplates(
      makeCtx(catalog),
      {},
      "workflow_instances",
      "_id",
      ["history", "currentState"],
      false,
      false,
    );
    const size2 = templates.find((t) => t.size === 2);

    expect(size2?.sqlText).toContain('"history" = u.c0::jsonb');
    expect(size2?.sqlText).toContain('"currentState" = u.c1');
    // The batch path binds `String(bindPgParam(...))` as `::text`, then casts
    // to jsonb — one parse of one JSON layer, same contract as the binder.
    // Two value cells plus the `_id` carrier make each VALUES row three cells.
    expect(size2?.sqlText).toContain(
      "($1::text, $2::text, $3::text), ($4::text, $5::text, $6::text)",
    );
  });
});

describe("shared PostgreSQL column-type plan", () => {
  it("insert and update agree on ::jsonb for a renamed data column (B2)", () => {
    // The `data` blob is stored under a non-default physical name; the JSON
    // signal comes from `columnType` (the old insert path read only dataType).
    const renamedData: ColumnShape = { name: "payload", columnType: "PgJsonb" };
    const plan = resolvePgColumnTypePlan(renamedData, "data");
    expect(plan).toEqual({
      physName: "payload",
      safeCol: "payload",
      isJson: true,
      pgType: "jsonb",
    });

    const catalog = { data: renamedData };
    const insertTpl = (
      makeAdapter(catalog) as unknown as {
        _getInsertTemplate(
          t: unknown,
          n: string,
          s: Record<string, unknown>,
        ): {
          sqlText: string;
        };
      }
    )._getInsertTemplate({}, "collection_posts", { data: {} });

    const updateTpl = getUpdateTemplate(
      makeCtx(catalog),
      {},
      "collection_posts",
      ["data"],
      "_id",
      "",
      false,
      null,
      false,
    );

    expect(insertTpl.sqlText).toBe('INSERT INTO "collection_posts" ("payload") VALUES ($1::jsonb)');
    expect(updateTpl.sqlWithReturning).toBe(
      'UPDATE "collection_posts" SET "payload" = $1::jsonb WHERE "_id" = $2 RETURNING *',
    );
  });

  it("invalidates the per-table plan cache on clearStatementCaches", () => {
    const adapter = new PostgreSQLAdapter();
    const table = {};
    let viewsCol: ColumnShape | undefined = {
      name: "views",
      dataType: "number",
      columnType: "PgInteger",
    };
    (adapter as unknown as { getColumn: unknown }).getColumn = (_t: unknown, name: string) =>
      name === "views" ? viewsCol : undefined;

    const access = adapter as unknown as {
      getColumnTypePlan(t: unknown, c: string): { pgType: string };
    };

    expect(access.getColumnTypePlan(table, "views").pgType).toBe("numeric");

    // Column type changes to boolean; the cached plan stays stale until cleared.
    viewsCol = { name: "views", dataType: "boolean", columnType: "PgBoolean" };
    expect(access.getColumnTypePlan(table, "views").pgType).toBe("numeric");

    adapter.clearStatementCaches();
    expect(access.getColumnTypePlan(table, "views").pgType).toBe("boolean");
  });

  it("quotes table and column identifiers in atomicIncrement SQL", async () => {
    const adapter = new PostgreSQLAdapter();
    (adapter as unknown as { connected: boolean }).connected = true;

    const table = pgTable("Orders", { id: varchar("id", { length: 36 }) });
    (adapter as unknown as { getTable: unknown }).getTable = () => table;
    (adapter as unknown as { getColumn: unknown }).getColumn = (_t: unknown, name: string) => {
      if (name === "_id") return { name: "Id" };
      if (name === "Views") return { name: "Views", dataType: "number", columnType: "PgInteger" };
      return undefined;
    };

    const captured: string[] = [];
    Object.defineProperty(adapter, "raw", {
      value: {
        execute: async (sqlText: string) => {
          captured.push(sqlText);
          return [{ count: 1, _id: "1", Views: 5 }];
        },
        client: null,
      },
    });

    const wrapMock = vi.spyOn(
      adapter as unknown as {
        wrap: (fn: () => Promise<unknown>) => Promise<{ success: true; data: unknown }>;
      },
      "wrap",
    );
    wrapMock.mockImplementation(async (fn: () => Promise<unknown>) => ({
      success: true,
      data: await fn(),
    }));

    await adapter.atomicIncrement("orders", "1" as unknown as DatabaseId, "Views", 5);

    expect(captured[0]).toBe(
      'UPDATE "Orders" SET "Views" = coalesce("Views", 0) + $2::numeric, "updatedAt" = now() WHERE "Id" = $1 RETURNING *',
    );
  });

  it("preserves the pre-refactor insert / update / bulk SQL shapes", () => {
    const catalog: Record<string, ColumnShape> = {
      _id: { name: "_id", dataType: "string", columnType: "PgVarchar" },
      status: { name: "status", dataType: "string", columnType: "PgVarchar" },
      data: { name: "data", dataType: "json", columnType: "PgJsonb" },
      views: { name: "views", dataType: "number", columnType: "PgInteger" },
      isDeleted: { name: "isDeleted", dataType: "boolean", columnType: "PgBoolean" },
      publishedAt: { name: "publishedAt", dataType: "date", columnType: "PgTimestamp" },
    };
    const adapter = makeAdapter(catalog);
    const ctx = makeCtx(catalog);

    const insertTpl = (
      adapter as unknown as {
        _getInsertTemplate(
          t: unknown,
          n: string,
          s: Record<string, unknown>,
        ): {
          sqlText: string;
          unnestSqlText: string;
        };
      }
    )._getInsertTemplate({}, "collection_posts", {
      _id: "x",
      status: "draft",
      data: {},
      views: 0,
      isDeleted: false,
      publishedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(insertTpl.sqlText).toBe(
      'INSERT INTO "collection_posts" ("_id", "status", "data", "views", "isDeleted", "publishedAt") VALUES ($1, $2, $3::jsonb, $4, $5, $6)',
    );
    expect(insertTpl.unnestSqlText).toBe(
      'INSERT INTO "collection_posts" ("_id", "status", "data", "views", "isDeleted", "publishedAt") SELECT u.c0, u.c1, u.c2::jsonb, u.c3::numeric, u.c4::boolean, u.c5::timestamptz FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(c0, c1, c2, c3, c4, c5)',
    );

    const singleUpdate = getUpdateTemplate(
      ctx,
      {},
      "collection_posts",
      ["status", "views", "data"],
      "_id",
      "",
      false,
      null,
      false,
    );
    expect(singleUpdate.sqlWithReturning).toBe(
      'UPDATE "collection_posts" SET "status" = $1, "views" = $2, "data" = $3::jsonb WHERE "_id" = $4 RETURNING *',
    );

    const batchTemplates = getUpdateValuesTemplates(
      ctx,
      {},
      "collection_posts",
      "_id",
      ["status", "views", "data"],
      false,
      false,
    );
    const size2 = batchTemplates.find((t) => t.size === 2);
    expect(size2?.sqlText).toBe(
      'UPDATE "collection_posts" AS t SET "status" = u.c0, "views" = u.c1::numeric, "data" = u.c2::jsonb FROM (VALUES ($1::text, $2::text, $3::text, $4::text), ($5::text, $6::text, $7::text, $8::text)) AS u(c0, c1, c2, _id) WHERE t."_id" = u._id RETURNING t.*',
    );

    const bulkTpl = (
      adapter as unknown as {
        _getRawBulkUpdateTemplate(
          t: unknown,
          tableName: string,
          idColName: string,
          setCols: string[],
          hasTenant: boolean,
        ): { rawSql: string };
      }
    )._getRawBulkUpdateTemplate({}, "collection_posts", "_id", ["status", "views", "data"], false);
    expect(bulkTpl.rawSql).toBe(
      'UPDATE "collection_posts" AS t SET "status" = CASE WHEN v."c0_pres" = \'1\' THEN v."c0_val" ELSE t."status" END, "views" = CASE WHEN v."c1_pres" = \'1\' THEN v."c1_val"::numeric ELSE t."views" END, "data" = CASE\n            WHEN v."data_mode" = \'patch\' THEN COALESCE(t."data", \'{}\'::jsonb) || v."data_val"::jsonb\n            WHEN v."data_mode" = \'set\' THEN v."data_val"::jsonb\n            ELSE t."data"\n          END FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS v("_unnest_id", "c0_val", "c0_pres", "c1_val", "c1_pres", "data_val", "data_mode") WHERE t."_id" = v."_unnest_id"',
    );
  });
});
