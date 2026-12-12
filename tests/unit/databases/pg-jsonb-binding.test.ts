/**
 * @file tests/unit/databases/pg-jsonb-binding.test.ts
 * @description Portable contract test for the PostgreSQL parameter binder:
 *   a jsonb column receives exactly ONE JSON layer, so an array stays a jsonb
 *   array and an object a jsonb object — never a jsonb string whose text is
 *   itself JSON.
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
 */

import { describe, expect, it } from "vitest";
import {
  bindPgParam,
  getUpdateTemplate,
  getUpdateValuesTemplates,
  resolvePgColumnTypePlan,
  type PostgresUpdateContext,
} from "@src/databases/postgresql/update-templates";

type JsonbTypeof = "array" | "object" | "string" | "number" | "boolean" | "null" | null;

interface ColumnShape {
  name?: string;
  dataType?: string;
  columnType?: string;
}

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
