/**
 * @file tests/unit/databases/case-insensitive.test.ts
 * @description Unit tests for case-insensitive filtering parity across SQL engines,
 * MongoDB, and in-memory matching, plus case-insensitive index/DDL builders.
 *
 * Features:
 * - SQL rendering of case-insensitive operators per engine (SQLite, MariaDB, PostgreSQL)
 * - Cross-implementation parity (SQL / Mongo / in-memory) and documented divergences
 * - Case-insensitive index column selection and DDL generation
 * - Trigram index DDL generation
 */

import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { SQLiteSyncDialect, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  PgDialect,
  integer as pgInteger,
  pgTable,
  varchar as pgVarchar,
} from "drizzle-orm/pg-core";
import {
  MySqlDialect,
  int as myInt,
  mysqlTable,
  varchar as myVarchar,
} from "drizzle-orm/mysql-core";
import {
  mapQuery,
  buildCaseInsensitiveIndexColumns,
  buildCaseInsensitiveIndexDdl,
  buildTrigramIndexDdl,
} from "@src/databases/core/drizzle-sql-helpers";
import { MongoAdapterCore } from "@src/databases/mongodb/adapter-core";
import { documentMatches } from "@src/content/schema-model";
import { parseCollectionQueryParams } from "@src/utils/api-params";
import type { IBatchAdapter, ICrudAdapter } from "@src/databases/db-interface";
import { classifyProvenance } from "@src/databases/postgresql/index-usage";
import { pgSafeIndexName } from "@src/databases/postgresql/postgres-utils";

describe("case-insensitive-filter-parity", () => {
  // ─── Fixtures ─────────────────────────────────────────────────────────────────

  const sqliteArticles = sqliteTable("articles", {
    _id: text("_id").primaryKey(),
    title: text("title"),
    views: integer("views"),
  });

  const mariaArticles = mysqlTable("articles", {
    _id: myVarchar("_id", { length: 36 }).primaryKey(),
    title: myVarchar("title", { length: 255 }),
    views: myInt("views"),
  });

  const pgArticles = pgTable("articles", {
    _id: pgVarchar("_id"),
    title: pgVarchar("title"),
    views: pgInteger("views"),
  });

  type Dialect = "sqlite" | "mariadb" | "postgresql";

  const TABLES: Record<Dialect, unknown> = {
    sqlite: sqliteArticles,
    mariadb: mariaArticles,
    postgresql: pgArticles,
  };

  interface SqlRenderer {
    sqlToQuery(query: never): { sql: string; params: unknown[] };
  }

  const DIALECTS: Record<Dialect, SqlRenderer> = {
    sqlite: new SQLiteSyncDialect(),
    mariadb: new MySqlDialect(),
    postgresql: new PgDialect(),
  };

  const DIALECT_ORDER: readonly Dialect[] = ["sqlite", "mariadb", "postgresql"];

  /** Compile one filter through `mapQuery` and render it with the engine dialect. */
  function compile(dialect: Dialect, filter: Record<string, unknown>) {
    const table = TABLES[dialect] as Record<string, unknown>;
    const where = mapQuery(
      table,
      filter,
      {},
      (t: Record<string, unknown>, name: string) => t[name] as never,
      (field: string) => sql`json_extract(data, ${`$.${field}`})`,
      undefined,
      undefined,
      undefined,
      dialect,
    );
    expect(where, `mapQuery produced no WHERE clause for ${JSON.stringify(filter)}`).toBeDefined();
    const compiled = DIALECTS[dialect].sqlToQuery(where as never);
    return { sql: compiled.sql, params: [...compiled.params] };
  }

  /** Compile without a dialect hint — the shared default (`lower()` on both sides). */
  function compileWithoutHint(filter: Record<string, unknown>) {
    const where = mapQuery(
      sqliteArticles,
      filter,
      {},
      (t: Record<string, unknown>, name: string) => t[name] as never,
      (field: string) => sql`json_extract(data, ${`$.${field}`})`,
    );
    expect(where).toBeDefined();
    const compiled = new SQLiteSyncDialect().sqlToQuery(where as never);
    return { sql: compiled.sql, params: [...compiled.params] };
  }

  class TestMongoCore extends MongoAdapterCore {
    public get crud(): ICrudAdapter {
      throw new Error("crud not used in parity tests");
    }
    public get batch(): IBatchAdapter {
      throw new Error("batch not used in parity tests");
    }
  }

  const mongoCore = new TestMongoCore();

  // ─── Semantics fixtures ───────────────────────────────────────────────────────

  interface Row {
    _id: string;
    title: string;
  }

  const rows: Row[] = [
    { _id: "1", title: "Hello World" },
    { _id: "2", title: "hello world" },
    { _id: "3", title: "HELLO" },
    { _id: "4", title: "goodbye" },
    { _id: "5", title: "say hello!" },
    { _id: "6", title: "100% hello" },
    { _id: "7", title: "ÄÖÜ" },
    { _id: "8", title: "äöü" },
    { _id: "9", title: "%_x" },
  ];

  /**
   * SQLite folds ASCII only (no ICU in the runtime build): `lower()` and
   * `COLLATE NOCASE` agree on `[A-Z]` and leave every other code point untouched.
   * MariaDB's CI collations and PostgreSQL's `lower()`/`ILIKE` fold Unicode.
   */
  function fold(value: string, dialect: Dialect): string {
    return dialect === "sqlite"
      ? value.replace(/[A-Z]/g, (char) => char.toLowerCase())
      : value.toLowerCase();
  }

  function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /** SQL LIKE evaluated against the engine's folding rules. */
  function likeMatches(value: string, pattern: string, escape: string, dialect: Dialect): boolean {
    const folded = fold(pattern, dialect);
    let regex = "";
    for (let i = 0; i < folded.length; i++) {
      const char = folded[i];
      if (char === escape && i + 1 < folded.length) {
        regex += escapeRegExp(folded[++i]);
        continue;
      }
      if (char === "%") {
        regex += ".*";
        continue;
      }
      if (char === "_") {
        regex += ".";
        continue;
      }
      regex += escapeRegExp(char);
    }
    return new RegExp(`^${regex}$`, "s").test(fold(value, dialect));
  }

  /** Evaluate the compiled predicate shape for one row. */
  function sqlMatches(statement: string, params: unknown[], row: Row, dialect: Dialect): boolean {
    const param = String(params[0] ?? "");
    if (statement.includes("LIKE")) {
      const hit = likeMatches(row.title, param, String(params[1] ?? "\\"), dialect);
      return statement.includes("NOT LIKE") || statement.includes("NOT ILIKE") ? !hit : hit;
    }
    const hit = fold(row.title, dialect) === fold(param, dialect);
    return statement.includes("<>") ? !hit : hit;
  }

  function selectWithSql(dialect: Dialect, filter: Record<string, unknown>): string[] {
    const compiled = compile(dialect, filter);
    return rows
      .filter((row) => sqlMatches(compiled.sql, compiled.params, row, dialect))
      .map((row) => row._id);
  }

  function mongoMatches(row: Row, filter: Record<string, unknown>): boolean {
    const condition = filter.title;
    const test = (matcher: unknown): boolean => {
      if (matcher instanceof RegExp) return matcher.test(row.title);
      return String(matcher) === row.title;
    };
    if (condition instanceof RegExp) return test(condition);
    if (condition && typeof condition === "object" && !Array.isArray(condition)) {
      return Object.entries(condition as Record<string, unknown>).every(([operator, value]) => {
        if (operator === "$regex") return test(value);
        if (operator === "$not") return !test(value);
        if (operator === "$eq") return String(value) === row.title;
        throw new Error(`unexpected Mongo operator: ${operator}`);
      });
    }
    return String(condition) === row.title;
  }

  function selectWithMongo(filter: Record<string, unknown>): string[] {
    const query = mongoCore.mapQuery(filter);
    return rows.filter((row) => mongoMatches(row, query)).map((row) => row._id);
  }

  function selectInMemory(filter: Record<string, unknown>): string[] {
    return rows.filter((row) => documentMatches(row, filter)).map((row) => row._id);
  }

  function parseFilter(query: Record<string, string>): Record<string, unknown> {
    return parseCollectionQueryParams(new URLSearchParams(query)).filter as Record<string, unknown>;
  }

  // ─── Compiled SQL per engine ──────────────────────────────────────────────────

  describe("case-insensitive operator SQL per engine", () => {
    it("SQLite: NOCASE equality, default-insensitive LIKE", () => {
      expect(compile("sqlite", { title: { $ieq: "hello" } })).toEqual({
        sql: '"articles"."title" = ? COLLATE NOCASE',
        params: ["hello"],
      });
      expect(compile("sqlite", { title: { $nieq: "hello" } })).toEqual({
        sql: '"articles"."title" <> ? COLLATE NOCASE',
        params: ["hello"],
      });
      expect(compile("sqlite", { title: { $contains: "hello" } })).toEqual({
        sql: '"articles"."title" LIKE ? ESCAPE ?',
        params: ["%hello%", "\\"],
      });
      expect(compile("sqlite", { title: { $nicontains: "hello" } })).toEqual({
        sql: '"articles"."title" NOT LIKE ? ESCAPE ?',
        params: ["%hello%", "\\"],
      });
    });

    it("MariaDB: plain comparison under the column's CI collation", () => {
      expect(compile("mariadb", { title: { $ieq: "hello" } })).toEqual({
        sql: "`articles`.`title` = ?",
        params: ["hello"],
      });
      expect(compile("mariadb", { title: { $nieq: "hello" } })).toEqual({
        sql: "`articles`.`title` <> ?",
        params: ["hello"],
      });
      expect(compile("mariadb", { title: { $contains: "hello" } })).toEqual({
        sql: "`articles`.`title` LIKE ? ESCAPE ?",
        params: ["%hello%", "\\"],
      });
      expect(compile("mariadb", { title: { $nicontains: "hello" } })).toEqual({
        sql: "`articles`.`title` NOT LIKE ? ESCAPE ?",
        params: ["%hello%", "\\"],
      });
    });

    it("PostgreSQL: lower() equality, ILIKE substrings", () => {
      expect(compile("postgresql", { title: { $ieq: "hello" } })).toEqual({
        sql: 'lower("articles"."title") = lower($1)',
        params: ["hello"],
      });
      expect(compile("postgresql", { title: { $nieq: "hello" } })).toEqual({
        sql: 'lower("articles"."title") <> lower($1)',
        params: ["hello"],
      });
      expect(compile("postgresql", { title: { $contains: "hello" } })).toEqual({
        sql: '"articles"."title" ILIKE $1 ESCAPE $2',
        params: ["%hello%", "\\"],
      });
      expect(compile("postgresql", { title: { $nicontains: "hello" } })).toEqual({
        sql: '"articles"."title" NOT ILIKE $1 ESCAPE $2',
        params: ["%hello%", "\\"],
      });
    });

    it("keeps lower() when no dialect is known, for non-text columns, and for MariaDB numeric comparisons", () => {
      expect(compileWithoutHint({ title: { $ieq: "hello" } }).sql).toBe(
        'lower("articles"."title") = lower(?)',
      );
      expect(compileWithoutHint({ title: { $nieq: "hello" } }).sql).toBe(
        'lower("articles"."title") <> lower(?)',
      );
      expect(compileWithoutHint({ title: { $contains: "hello" } }).sql).toBe(
        'lower("articles"."title") LIKE lower(?) ESCAPE ?',
      );
      expect(compileWithoutHint({ title: { $nicontains: "hello" } }).sql).toBe(
        'lower("articles"."title") NOT LIKE lower(?) ESCAPE ?',
      );

      // Numeric affinity would change semantics — keep lower() for non-text columns.
      expect(compile("sqlite", { views: { $ieq: 5 } }).sql).toBe(
        'lower("articles"."views") = lower(?)',
      );
      expect(compile("mariadb", { views: { $ieq: 5 } }).sql).toBe(
        "lower(`articles`.`views`) = lower(?)",
      );
      expect(compile("postgresql", { views: { $ieq: 5 } }).sql).toBe(
        'lower("articles"."views") = lower($1)',
      );

      // MariaDB compares a string column against a number numerically, so the
      // plain form would make `'05'` match `5`; SQLite's TEXT affinity keeps the
      // comparison textual either way.
      expect(compile("mariadb", { title: { $ieq: 5 } }).sql).toBe(
        "lower(`articles`.`title`) = lower(?)",
      );
      expect(compile("sqlite", { title: { $ieq: 5 } }).sql).toBe(
        '"articles"."title" = ? COLLATE NOCASE',
      );
    });

    it("compiles $regex with $options:'i' to the engine's insensitive LIKE", () => {
      const filter = { title: { $regex: "^hello$", $options: "i" } };
      expect(compile("sqlite", filter)).toEqual({
        sql: '"articles"."title" LIKE ? ESCAPE ?',
        params: ["hello", "\\"],
      });
      expect(compile("mariadb", filter)).toEqual({
        sql: "`articles`.`title` LIKE ? ESCAPE ?",
        params: ["hello", "\\"],
      });
      expect(compile("postgresql", filter)).toEqual({
        sql: '"articles"."title" ILIKE $1 ESCAPE $2',
        params: ["hello", "\\"],
      });
      // Without the i option the predicate stays case-sensitive LIKE everywhere.
      expect(compile("postgresql", { title: { $regex: "^hello$" } }).sql).toBe(
        '"articles"."title" LIKE $1 ESCAPE $2',
      );
    });

    it("binds the LIKE escape character instead of inlining it", () => {
      const compiled = compile("mariadb", { title: { $contains: "100%" } });
      expect(compiled.params).toEqual(["%100\\%%", "\\"]);
      expect(compiled.sql).not.toContain("ESCAPE '");
    });
  });

  // ─── Parity matrix: URL parser → SQL / Mongo / in-memory ─────────────────────

  interface ParityCase {
    label: string;
    query: Record<string, string>;
    expected: string[];
  }

  const parityCases: ParityCase[] = [
    {
      label: "$ieq matches one value regardless of case",
      query: { "filter[title][_ieq]": "hello" },
      expected: ["3"],
    },
    {
      label: "$nieq excludes that value regardless of case",
      query: { "filter[title][_nieq]": "hello" },
      expected: ["1", "2", "4", "5", "6", "7", "8", "9"],
    },
    {
      label: "$contains is case-insensitive (SQL/Mongo parity)",
      query: { "filter[title][contains]": "HELLO" },
      expected: ["1", "2", "3", "5", "6"],
    },
    {
      label: "$nicontains negates the case-insensitive substring",
      query: { "filter[title][_nicontains]": "hello" },
      expected: ["4", "7", "8", "9"],
    },
    {
      label: "LIKE wildcards in the term stay literal",
      query: { "filter[title][contains]": "%_x" },
      expected: ["9"],
    },
    {
      label: "$contains keeps a trailing percent literal",
      query: { "filter[title][contains]": "100%" },
      expected: ["6"],
    },
    {
      label: "$nicontains keeps LIKE wildcards literal",
      query: { "filter[title][_nicontains]": "100%" },
      expected: ["1", "2", "3", "4", "5", "7", "8", "9"],
    },
  ];

  describe("case-insensitive filter operator parity (SQL / Mongo / in-memory)", () => {
    for (const testCase of parityCases) {
      it(testCase.label, () => {
        const filter = parseFilter(testCase.query);

        for (const dialect of DIALECT_ORDER) {
          expect(selectWithSql(dialect, filter), `${dialect} SQL`).toEqual(testCase.expected);
        }
        expect(selectWithMongo(filter), "Mongo").toEqual(testCase.expected);
        expect(selectInMemory(filter), "in-memory").toEqual(testCase.expected);
      });
    }
  });

  // ─── Documented divergences (pre-existing, unchanged by the compile change) ───

  describe("documented cross-implementation divergences (unchanged)", () => {
    it("SQLite folds ASCII only; in-memory, MariaDB, PostgreSQL and Mongo fold Unicode", () => {
      const ieq = parseFilter({ "filter[title][_ieq]": "ÄÖÜ" });

      // ASCII-only NOCASE/lower() — the same result the old lower() predicate gave.
      expect(selectWithSql("sqlite", ieq)).toEqual(["7"]);
      expect(selectWithSql("mariadb", ieq)).toEqual(["7", "8"]);
      expect(selectWithSql("postgresql", ieq)).toEqual(["7", "8"]);
      expect(selectWithMongo(ieq)).toEqual(["7", "8"]);
      expect(selectInMemory(ieq)).toEqual(["7", "8"]);

      const contains = parseFilter({ "filter[title][contains]": "ü" });
      // ASCII-only SQLite never folds "Ü" to "ü"; the Unicode engines agree.
      expect(selectWithSql("sqlite", contains)).toEqual(["8"]);
      expect(selectWithSql("mariadb", contains)).toEqual(["7", "8"]);
      expect(selectWithSql("postgresql", contains)).toEqual(["7", "8"]);
      expect(selectInMemory(contains)).toEqual(["7", "8"]);
    });

    it("an empty $contains term matches every SQL/Mongo row but no in-memory row", () => {
      const filter = parseFilter({ "filter[title][contains]": "" });
      const allIds = rows.map((row) => row._id);

      for (const dialect of DIALECT_ORDER) {
        expect(selectWithSql(dialect, filter), `${dialect} SQL`).toEqual(allIds);
      }
      expect(selectWithMongo(filter)).toEqual(allIds);
      // `documentMatches` treats an empty term as "no match" by design.
      expect(selectInMemory(filter)).toEqual([]);
    });
  });
});

describe("case-insensitive-index", () => {
  describe("buildCaseInsensitiveIndexColumns", () => {
    it("selects indexed text fields", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        { type: "string", db_fieldName: "title", indexed: true },
        { type: "string", db_fieldName: "sku", unique: true },
      ]);

      expect([...cols]).toEqual(["title"]);
    });

    it("ignores indexed numbers and booleans", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        { type: "number", db_fieldName: "count", indexed: true },
        { type: "integer", db_fieldName: "views", indexed: true },
        { type: "boolean", db_fieldName: "featured", indexed: true },
      ]);

      expect(cols.size).toBe(0);
    });

    it("ignores text without the explicit indexed opt-in", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        { type: "string", db_fieldName: "title" },
        { type: "string", db_fieldName: "sku", unique: true },
        { type: "string", db_fieldName: "note", materialize: true },
      ]);

      expect(cols.size).toBe(0);
    });

    it("ignores non-materializable text aliases", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        { type: "text", db_fieldName: "body", indexed: true },
        { type: "textarea", db_fieldName: "notes", indexed: true },
        { type: "richtext", db_fieldName: "content", indexed: true },
        { type: "slug", db_fieldName: "path", indexed: true },
        { type: "email", db_fieldName: "contact", indexed: true },
        { type: "url", db_fieldName: "link", indexed: true },
      ]);

      expect(cols.size).toBe(0);
    });

    it("ignores temporal widgets even when they carry a string type", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        {
          type: "string",
          db_fieldName: "publishedOn",
          indexed: true,
          widget: { Name: "DateTime" },
        },
        { type: "string", db_fieldName: "birthday", indexed: true, widget: { Name: "Date" } },
        { type: "date", db_fieldName: "scheduledFor", indexed: true },
      ]);

      expect(cols.size).toBe(0);
    });

    it("ignores nested and non-scalar widgets", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        { type: "string", db_fieldName: "meta", indexed: true, widget: { Name: "Group" } },
        { type: "string", db_fieldName: "rows", indexed: true, widget: { Name: "Repeater" } },
        { type: "string", db_fieldName: "tags", indexed: true, widget: { Name: "Tags" } },
      ]);

      expect(cols.size).toBe(0);
    });

    it("ignores encrypted fields", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        { type: "string", db_fieldName: "secret", indexed: true, encrypt: true },
      ]);

      expect(cols.size).toBe(0);
    });

    it("falls back to the label and skips reserved column names", () => {
      const cols = buildCaseInsensitiveIndexColumns([
        { type: "string", label: "publishDate", indexed: true },
        { type: "string", db_fieldName: "slug", indexed: true },
      ]);

      expect([...cols]).toEqual(["publishDate"]);
    });

    it("tolerates a non-array fields value", () => {
      expect(buildCaseInsensitiveIndexColumns(undefined).size).toBe(0);
      expect(buildCaseInsensitiveIndexColumns({}).size).toBe(0);
    });
  });

  describe("buildCaseInsensitiveIndexDdl", () => {
    it("builds the SQLite NOCASE index that serves `col = ? COLLATE NOCASE`", () => {
      expect(
        buildCaseInsensitiveIndexDdl({
          dialect: "sqlite",
          tableName: "collection_posts",
          columnName: "title",
        }),
      ).toBe(
        'CREATE INDEX IF NOT EXISTS "collection_posts_title_nocase" ON "collection_posts" ("title" COLLATE NOCASE)',
      );
    });

    it("builds the PostgreSQL expression index concurrently", () => {
      expect(
        buildCaseInsensitiveIndexDdl({
          dialect: "postgresql",
          tableName: "collection_posts",
          columnName: "title",
          indexName: "collection_posts_title_lower",
        }),
      ).toBe(
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "collection_posts_title_lower" ON "collection_posts" (lower("title"))',
      );
    });

    it("keeps the PostgreSQL index name inside NAMEDATALEN", () => {
      const tableName = "collection_plugin_redirectmanager_404_logs";
      const indexName = pgSafeIndexName(`${tableName}_source_lower`);

      expect(indexName.length).toBeLessThanOrEqual(63);
      expect(
        buildCaseInsensitiveIndexDdl({
          dialect: "postgresql",
          tableName,
          columnName: "source",
          indexName,
        }),
      ).toContain(`"${indexName}"`);
    });

    it("rejects unsafe identifiers before interpolation", () => {
      expect(() =>
        buildCaseInsensitiveIndexDdl({
          dialect: "sqlite",
          tableName: 'collection_posts"; DROP TABLE x; --',
          columnName: "title",
        }),
      ).toThrow(/Invalid SQL identifier for table/);

      expect(() =>
        buildCaseInsensitiveIndexDdl({
          dialect: "postgresql",
          tableName: "collection_posts",
          columnName: 'title") ; DROP TABLE x; --',
          indexName: "collection_posts_title_lower",
        }),
      ).toThrow(/Invalid SQL identifier for column/);

      expect(() =>
        buildCaseInsensitiveIndexDdl({
          dialect: "sqlite",
          tableName: "collection_posts",
          columnName: "title",
          indexName: "bad index name",
        }),
      ).toThrow(/Invalid SQL identifier for index/);
    });
  });

  describe("buildTrigramIndexDdl", () => {
    it("builds the pg_trgm GIN index that serves ILIKE '%term%'", () => {
      expect(buildTrigramIndexDdl({ tableName: "collection_posts", columnName: "title" })).toBe(
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "collection_posts_title_trgm" ON "collection_posts" USING gin ("title" gin_trgm_ops)',
      );
    });

    it("honors a pgSafeIndexName-truncated name", () => {
      const tableName = "collection_plugin_redirectmanager_404_logs";
      const indexName = pgSafeIndexName(`${tableName}_source_trgm`);

      expect(indexName.length).toBeLessThanOrEqual(63);
      expect(buildTrigramIndexDdl({ tableName, columnName: "source", indexName })).toContain(
        `"${indexName}"`,
      );
    });

    it("rejects unsafe identifiers before interpolation", () => {
      expect(() =>
        buildTrigramIndexDdl({ tableName: "collection_posts", columnName: 'title") ; --' }),
      ).toThrow(/Invalid SQL identifier for column/);
      expect(() =>
        buildTrigramIndexDdl({
          tableName: "collection_posts",
          columnName: "title",
          indexName: "bad index name",
        }),
      ).toThrow(/Invalid SQL identifier for index/);
    });

    it("classifies the trigram tree as gin so the pruner never drops it", () => {
      expect(classifyProvenance("collection_posts_title_trgm", "collection_posts")).toBe("gin");
    });
  });
});
