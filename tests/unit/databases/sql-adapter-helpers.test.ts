/**
 * @file tests/unit/databases/sql-adapter-helpers.test.ts
 * @description Unit tests for the pure SQL adapter helpers shared by the
 * MariaDB and PostgreSQL cores (`src/databases/shared/sql-adapter-helpers.ts`).
 *
 * ### Features:
 * - identifier quoting edge cases (ANSI `"` / MariaDB backtick, embedded quotes)
 * - JSON path round-trips (`$.a.b` vs `{a,b}`)
 * - bind-budget chunk sizing boundaries
 * - multi-row VALUES builder (DEFAULT fallbacks, placeholder order)
 * - dynamic-table column classification
 * - JSON data read SQL across both placeholder styles
 */

import { describe, expect, it } from "vitest";
import {
  buildDynamicColumnAdditions,
  buildJsonDataReadSql,
  buildMariaDbJsonPath,
  buildMultiRowValuesSql,
  buildPostgresJsonPath,
  computeRowChunkSize,
  jsonPathSegments,
  quoteSqlIdentifier,
  quoteSqlIdentifierList,
} from "@src/databases/shared/sql-adapter-helpers";

describe("quoteSqlIdentifier", () => {
  it("quotes with ANSI double quotes by default", () => {
    expect(quoteSqlIdentifier("data")).toBe('"data"');
  });

  it("quotes with MariaDB backticks", () => {
    expect(quoteSqlIdentifier("data", "`")).toBe("`data`");
  });

  it("doubles an embedded ANSI quote", () => {
    expect(quoteSqlIdentifier('a"b')).toBe('"a""b"');
  });

  it("doubles an embedded backtick", () => {
    expect(quoteSqlIdentifier("a`b", "`")).toBe("`a``b`");
  });

  it("quotes an empty identifier", () => {
    expect(quoteSqlIdentifier("")).toBe('""');
    expect(quoteSqlIdentifier("", "`")).toBe("``");
  });
});

describe("quoteSqlIdentifierList", () => {
  it("joins ANSI identifiers with a comma", () => {
    expect(quoteSqlIdentifierList(["a", "b", "c"])).toBe('"a", "b", "c"');
  });

  it("joins backtick identifiers with a comma", () => {
    expect(quoteSqlIdentifierList(["_id", "updatedAt"], "`")).toBe("`_id`, `updatedAt`");
  });

  it("returns an empty string for no identifiers", () => {
    expect(quoteSqlIdentifierList([])).toBe("");
  });
});

describe("json path builders", () => {
  it("splits a plain field into one segment", () => {
    expect(jsonPathSegments("title")).toEqual(["title"]);
  });

  it("splits a nested field", () => {
    expect(jsonPathSegments("meta.count")).toEqual(["meta", "count"]);
  });

  it("builds the MariaDB dot path for plain and nested fields", () => {
    expect(buildMariaDbJsonPath("title")).toBe("$.title");
    expect(buildMariaDbJsonPath("meta.count")).toBe("$.meta.count");
  });

  it("builds the PostgreSQL brace path only for nested fields", () => {
    expect(buildPostgresJsonPath("title")).toBeNull();
    expect(buildPostgresJsonPath("meta.count")).toBe("{meta,count}");
    expect(buildPostgresJsonPath("a.b.c")).toBe("{a,b,c}");
  });

  it("round-trips through the segment splitter", () => {
    const field = "meta.stats.views";
    expect(jsonPathSegments(field).join(".")).toBe(field);
    expect(buildMariaDbJsonPath(field)).toBe(`$.${field}`);
    expect(buildPostgresJsonPath(field)).toBe("{meta,stats,views}");
  });
});

describe("computeRowChunkSize", () => {
  it("divides the budget by parameters per row", () => {
    expect(computeRowChunkSize(10, 100)).toBe(10);
  });

  it("floors a partial row", () => {
    expect(computeRowChunkSize(7, 100)).toBe(14);
  });

  it("never returns zero when one row exceeds the budget", () => {
    expect(computeRowChunkSize(1000, 100)).toBe(1);
  });

  it("treats a non-positive parameters-per-row as one", () => {
    expect(computeRowChunkSize(0, 100)).toBe(100);
    expect(computeRowChunkSize(-5, 50)).toBe(50);
  });

  it("never returns zero for a non-positive budget", () => {
    expect(computeRowChunkSize(10, 0)).toBe(1);
  });

  it("truncates fractional inputs", () => {
    expect(computeRowChunkSize(3.9, 10)).toBe(3);
  });
});

describe("buildMultiRowValuesSql", () => {
  it("emits DEFAULT for values the binder declines", () => {
    const result = buildMultiRowValuesSql([{ a: 1 }, { a: 2, b: 3 }], {
      columns: ["a", "b"],
      defaultSql: "DEFAULT",
      bind: (value) => (value === undefined ? null : { placeholder: "?", param: value }),
    });

    expect(result.valuesSql).toBe("(?, DEFAULT), (?, ?)");
    expect(result.params).toEqual([1, 2, 3]);
  });

  it("numbers placeholders from the accumulated parameter count", () => {
    const result = buildMultiRowValuesSql([{ a: "x", b: "y" }], {
      columns: ["a", "b"],
      defaultSql: "default",
      bind: (value, _column, paramIndex) => ({
        placeholder: `$${paramIndex + 1}`,
        param: value,
      }),
    });

    expect(result.valuesSql).toBe("($1, $2)");
    expect(result.params).toEqual(["x", "y"]);
  });

  it("supports a per-column placeholder suffix", () => {
    const result = buildMultiRowValuesSql([{ data: { a: 1 }, title: "t" }], {
      columns: ["data", "title"],
      defaultSql: "default",
      bind: (value, column, paramIndex) => ({
        placeholder: column === "data" ? `$${paramIndex + 1}::jsonb` : `$${paramIndex + 1}`,
        param: value,
      }),
    });

    expect(result.valuesSql).toBe("($1::jsonb, $2)");
  });

  it("binds an explicit null (null is a value, not DEFAULT)", () => {
    const result = buildMultiRowValuesSql([{ a: null }], {
      columns: ["a"],
      defaultSql: "DEFAULT",
      bind: () => ({ placeholder: "?", param: null }),
    });

    expect(result.valuesSql).toBe("(?)");
    expect(result.params).toEqual([null]);
  });

  it("returns an empty body for no rows", () => {
    const result = buildMultiRowValuesSql([], {
      columns: ["a"],
      defaultSql: "DEFAULT",
      bind: () => ({ placeholder: "?", param: 1 }),
    });

    expect(result.valuesSql).toBe("");
    expect(result.params).toEqual([]);
  });
});

describe("buildDynamicColumnAdditions", () => {
  const reserved = new Set(["status", "tenantId"]);

  it("classifies integer, boolean, and fallback varchar columns", () => {
    const result = buildDynamicColumnAdditions(
      new Map([
        ["views", "integer"],
        ["featured", "boolean"],
        ["title", "string"],
      ]),
      reserved,
    );

    expect(result.columns).toEqual([
      { name: "views", kind: "integer" },
      { name: "featured", kind: "boolean" },
      { name: "title", kind: "varchar" },
    ]);
    expect(result.booleanColumns).toEqual(["featured"]);
  });

  it("skips reserved core columns", () => {
    const result = buildDynamicColumnAdditions(
      new Map([
        ["status", "string"],
        ["tenantId", "string"],
      ]),
      reserved,
    );

    expect(result.columns).toEqual([]);
    expect(result.booleanColumns).toEqual([]);
  });

  it("returns empty additions when there is no column map", () => {
    expect(buildDynamicColumnAdditions(undefined, reserved)).toEqual({
      columns: [],
      booleanColumns: [],
    });
  });
});

describe("buildJsonDataReadSql", () => {
  it("uses MariaDB backticks and the question-mark placeholder", () => {
    expect(
      buildJsonDataReadSql({
        tableName: "content_articles",
        idColumn: "_id",
        quote: "`",
        idPlaceholder: "?",
        tenantSql: " AND `tenantId` = ?",
      }),
    ).toBe("SELECT `data` FROM `content_articles` WHERE `_id` = ? AND `tenantId` = ? LIMIT 1");
  });

  it("uses PostgreSQL double quotes and numbered placeholders", () => {
    expect(
      buildJsonDataReadSql({
        tableName: "content_articles",
        idColumn: "_id",
        quote: '"',
        idPlaceholder: "$1",
        tenantSql: ' AND "tenantId" = $2',
      }),
    ).toBe('SELECT "data" FROM "content_articles" WHERE "_id" = $1 AND "tenantId" = $2 LIMIT 1');
  });

  it("omits the tenant predicate when the clause is empty", () => {
    expect(
      buildJsonDataReadSql({
        tableName: "content_articles",
        idColumn: "_id",
        quote: '"',
        idPlaceholder: "$1",
        tenantSql: "",
      }),
    ).toBe('SELECT "data" FROM "content_articles" WHERE "_id" = $1 LIMIT 1');
  });
});
