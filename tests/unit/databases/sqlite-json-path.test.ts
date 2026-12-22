/**
 * @file tests/unit/databases/sqlite-json-path.test.ts
 * @description Unit guard for the SQLite JSON path builder used by key-level patches.
 *
 * A raw `$.${key}` interpolation lets a field name containing `.`, `[` or `"`
 * change the JSON path, so the adapter could patch a nested member instead of
 * the intended top-level key. These tests pin the two shapes the builder emits.
 *
 * ### Features:
 * - plain identifiers stay on the `$.key` fast path
 * - dots, brackets, whitespace and unicode become quoted labels
 * - `\` and `"` are escaped per SQLite's JSON path grammar
 */

import { describe, expect, it } from "vitest";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { buildSqliteJsonPath } from "@src/databases/sqlite/json-path";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";

describe("buildSqliteJsonPath", () => {
  it("returns the plain member path for identifier keys", () => {
    expect(buildSqliteJsonPath("title")).toBe("$.title");
    expect(buildSqliteJsonPath("_id")).toBe("$._id");
    expect(buildSqliteJsonPath("field1")).toBe("$.field1");
    expect(buildSqliteJsonPath("UPPER_2")).toBe("$.UPPER_2");
  });

  it("quotes keys containing a dot so they stay top-level", () => {
    expect(buildSqliteJsonPath("seo.title")).toBe('$."seo.title"');
    expect(buildSqliteJsonPath(".leading")).toBe('$.".leading"');
    expect(buildSqliteJsonPath("trailing.")).toBe('$."trailing."');
  });

  it("quotes keys containing array brackets", () => {
    expect(buildSqliteJsonPath("tags[0]")).toBe('$."tags[0]"');
    expect(buildSqliteJsonPath("[#]")).toBe('$."[#]"');
  });

  it("quotes keys containing whitespace", () => {
    expect(buildSqliteJsonPath("first name")).toBe('$."first name"');
  });

  it("escapes double quotes inside a quoted label", () => {
    expect(buildSqliteJsonPath('say"hi')).toBe('$."say\\"hi"');
    expect(buildSqliteJsonPath('"')).toBe('$."\\""');
  });

  it("escapes backslashes inside a quoted label", () => {
    expect(buildSqliteJsonPath("win\\path")).toBe('$."win\\\\path"');
    expect(buildSqliteJsonPath("\\")).toBe('$."\\\\"');
  });

  it("escapes a backslash that precedes a quote", () => {
    expect(buildSqliteJsonPath(String.raw`a\"b`)).toBe(String.raw`$."a\\\"b"`);
  });

  it("quotes unicode keys without altering the label", () => {
    expect(buildSqliteJsonPath("Grüße")).toBe('$."Grüße"');
    expect(buildSqliteJsonPath("ключ")).toBe('$."ключ"');
    expect(buildSqliteJsonPath("emoji😀")).toBe('$."emoji😀"');
  });

  it("never throws for arbitrary stored field names", () => {
    const keys = ["a.b", "tags[0]", 'say"hi', "win\\path", "Grüße", "$.injected", "a b"];

    for (const key of keys) {
      expect(() => buildSqliteJsonPath(key)).not.toThrow();
      expect(buildSqliteJsonPath(key).startsWith("$.")).toBe(true);
    }
  });
});

function compileJsonField(field: string): { sql: string; params: unknown[] } {
  const adapter = new SQLiteAdapter();
  const compiled = new SQLiteSyncDialect().sqlToQuery(adapter.getJsonField(field));
  return { sql: compiled.sql, params: [...compiled.params] };
}

describe("getJsonField escaping", () => {
  it("quotes each dotted segment and binds the path as a parameter", () => {
    const { sql, params } = compileJsonField("meta.lang");
    expect(sql).toBe("json_extract(data, ?)");
    expect(params).toEqual(['$."meta"."lang"']);
  });

  it("escapes double quotes in a field label", () => {
    expect(compileJsonField('say"hi').params).toEqual(['$."say\\"hi"']);
    expect(compileJsonField('meta.say"hi').params).toEqual(['$."meta"."say\\"hi"']);
  });

  it("escapes backslashes in a field label", () => {
    expect(compileJsonField("win\\path").params).toEqual(['$."win\\\\path"']);
    expect(compileJsonField("meta.win\\path").params).toEqual(['$."meta"."win\\\\path"']);
  });

  it("escapes a backslash that precedes a quote", () => {
    expect(compileJsonField(String.raw`a\"b`).params).toEqual([String.raw`$."a\\\"b"`]);
  });
});
