/**
 * @file src/databases/shared/sql-adapter-helpers.ts
 * @description
 * Pure, dialect-parameterized SQL helpers shared by the MariaDB and PostgreSQL
 * adapter cores. Everything here is side-effect free and typed narrowly so a
 * helper can be unit-tested without a live database.
 *
 * Only genuinely identical logic lives here. Operations whose semantics differ
 * (RETURNING support, upsert conflict clauses, engine error codes, JSON patch
 * operators, bulk-update strategy) deliberately stay in their adapters.
 *
 * ### Features:
 * - ANSI / backtick identifier quoting (with embedded-quote escaping)
 * - comma-separated quoted identifier lists
 * - JSON path segment splitting plus MariaDB `$.a.b` / PostgreSQL `{a,b}` forms
 * - bind-parameter-budget row chunk sizing
 * - multi-row `VALUES (...), (...)` builder with per-column DEFAULT fallbacks
 * - dynamic-table extra column classification (integer/boolean/varchar)
 * - point read SQL shape for the JSON `data` column
 * - publication-clamped lazy partial list index DDL (PostgreSQL & SQLite)
 */

import { assertSafeSqlIdentifier } from "../core/relational-utils";

/** Identifier quote character: ANSI (`"`) or MariaDB backtick (`` ` ``). */
export type SqlIdentifierQuote = "`" | '"';

/**
 * Compiled doubling regex per quote char. `replaceAll` with a string search is
 * measurably slower in Bun/JSC than a global regex, and this runs for every
 * identifier of every statement.
 */
const QUOTE_DOUBLING: Readonly<Record<SqlIdentifierQuote, RegExp>> = {
  '"': /"/g,
  "`": /`/g,
};

/** Quote one SQL identifier, doubling an embedded quote character. */
export function quoteSqlIdentifier(name: string, quote: SqlIdentifierQuote = '"'): string {
  // Fast path: an identifier almost never contains its own quote char.
  if (!name.includes(quote)) return `${quote}${name}${quote}`;
  return `${quote}${name.replace(QUOTE_DOUBLING[quote], quote + quote)}${quote}`;
}

/** Quote a comma-separated identifier list (`"a", "b"`). */
export function quoteSqlIdentifierList(
  names: readonly string[],
  quote: SqlIdentifierQuote = '"',
): string {
  return names.map((name) => quoteSqlIdentifier(name, quote)).join(", ");
}

/** Split a dotted JSON field path into segments. A plain field is one segment. */
export function jsonPathSegments(field: string): string[] {
  return field.split(".");
}

/** MariaDB JSON path literal (`a.b` → `$.a.b`). */
export function buildMariaDbJsonPath(field: string): string {
  // `split(".").join(".")` is the identity, so the literal is just `$.` + field.
  return `$.${field}`;
}

/**
 * PostgreSQL JSON path literal (`a.b` → `{a,b}`), or `null` for a plain field
 * so the caller keeps the cheaper `data->>field` operator instead of `#>>`.
 */
export function buildPostgresJsonPath(field: string): string | null {
  if (!field.includes(".")) return null;
  return `{${field.split(".").join(",")}}`;
}

/**
 * Rows per multi-row statement under a bind-parameter budget:
 * `floor(budget / parametersPerRow)`, never below 1.
 */
export function computeRowChunkSize(parametersPerRow: number, maxBindParameters: number): number {
  const perRow = Math.max(1, Math.trunc(parametersPerRow));
  const budget = Math.max(1, Math.trunc(maxBindParameters));
  return Math.max(1, Math.floor(budget / perRow));
}

/** One bound value plus the placeholder text that consumes it. */
export interface InsertValueBinding {
  /** Placeholder text (`?`, `$1`, `$1::jsonb`, …). */
  readonly placeholder: string;
  /** Value to bind; `undefined` means the placeholder consumes no parameter. */
  readonly param?: unknown;
}

/**
 * Produce a binding for one value, or `null` to emit `defaultSql` instead
 * (undefined values let the database column DEFAULT apply).
 */
export type InsertValueBinder = (
  value: unknown,
  column: string,
  paramIndex: number,
) => InsertValueBinding | null;

export interface MultiRowValuesOptions {
  /** Column order shared by every row. */
  readonly columns: readonly string[];
  /** SQL keyword/expression used when a binder declines (`DEFAULT` / `default`). */
  readonly defaultSql: string;
  /** Per-value binder; `paramIndex` is the 0-based index of the next bound parameter. */
  readonly bind: InsertValueBinder;
}

export interface MultiRowValuesSql {
  /** `(?, ?), (?, ?)` — one parenthesised tuple per input row. */
  readonly valuesSql: string;
  /** Bound parameters in placeholder order. */
  readonly params: unknown[];
}

/**
 * Build the `VALUES (...), (...)` body for a multi-row INSERT. Pure: the same
 * rows, columns and binder always produce the same SQL and parameter order.
 */
export function buildMultiRowValuesSql(
  rows: readonly Readonly<Record<string, unknown>>[],
  options: MultiRowValuesOptions,
): MultiRowValuesSql {
  const { columns, defaultSql, bind } = options;
  const params: unknown[] = [];
  const tuples: string[] = [];

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const placeholders: string[] = [];
    for (let c = 0; c < columns.length; c++) {
      const column = columns[c];
      const binding = bind(row[column], column, params.length);
      if (!binding) {
        placeholders.push(defaultSql);
        continue;
      }
      placeholders.push(binding.placeholder);
      if (binding.param !== undefined) params.push(binding.param);
    }
    tuples.push(`(${placeholders.join(", ")})`);
  }

  return { valuesSql: tuples.join(", "), params };
}

/** Extra dynamic-table column kind derived from the collection field type. */
export type DynamicColumnKind = "integer" | "boolean" | "varchar";

export interface DynamicColumnAddition {
  readonly name: string;
  readonly kind: DynamicColumnKind;
}

export interface DynamicColumnAdditions {
  readonly columns: readonly DynamicColumnAddition[];
  readonly booleanColumns: readonly string[];
}

/**
 * Classify extra collection fields into physical columns, skipping columns the
 * dynamic table already owns. The caller maps each kind to its dialect builder.
 */
export function buildDynamicColumnAdditions(
  columnsToAdd: ReadonlyMap<string, string> | undefined | null,
  reserved: ReadonlySet<string>,
): DynamicColumnAdditions {
  const columns: DynamicColumnAddition[] = [];
  const booleanColumns: string[] = [];
  if (!columnsToAdd) return { columns, booleanColumns };

  for (const [name, type] of columnsToAdd) {
    if (reserved.has(name)) continue;
    if (type === "integer") {
      columns.push({ name, kind: "integer" });
    } else if (type === "boolean") {
      columns.push({ name, kind: "boolean" });
      booleanColumns.push(name);
    } else {
      columns.push({ name, kind: "varchar" });
    }
  }

  return { columns, booleanColumns };
}

export interface JsonDataReadSqlOptions {
  readonly tableName: string;
  readonly idColumn: string;
  readonly quote: SqlIdentifierQuote;
  /** Placeholder for the row id (`?` or `$1`). */
  readonly idPlaceholder: string;
  /** Pre-rendered tenant predicate (`""` or ` AND "tenantId" = $2`). */
  readonly tenantSql: string;
}

/** One-row `data` column SELECT shared by the JSON-patch hydration fallbacks. */
export function buildJsonDataReadSql(options: JsonDataReadSqlOptions): string {
  const { tableName, idColumn, quote, idPlaceholder, tenantSql } = options;
  return (
    `SELECT ${quoteSqlIdentifier("data", quote)} FROM ${quoteSqlIdentifier(tableName, quote)}` +
    ` WHERE ${quoteSqlIdentifier(idColumn, quote)} = ${idPlaceholder}${tenantSql} LIMIT 1`
  );
}

/** Input for the lazy publication-clamped partial list index (PostgreSQL / SQLite). */
export interface PublishedListIndexSpec {
  readonly dialect: "postgres" | "sqlite";
  readonly tableName: string;
  readonly column: string;
  readonly direction: "asc" | "desc";
  /** A tenant equality exists in the compiled query, so the index leads with `tenantId`. */
  readonly withTenant: boolean;
  /** The table carries `isDeleted`; the wire query adds `= false` / `= 0`. */
  readonly hasDeleted: boolean;
  /** Dialect identifier-length bounding function (e.g. `pgSafeIndexName` / `boundedSqlIndexName`). */
  readonly safeName: (name: string) => string;
}

/**
 * DDL for the publication-clamped partial list index matching wire queries
 * (`status IN ('publish','published')`). `IF NOT EXISTS` keeps the lazy
 * scheduler idempotent across processes and restarts.
 */
export function buildPublishedListIndexDdl(spec: PublishedListIndexSpec): {
  indexName: string;
  safeTable: string;
  ddl: string;
} {
  const safeTable = assertSafeSqlIdentifier(spec.tableName, "table");
  const safeCol = assertSafeSqlIdentifier(spec.column, "column");
  const dir = spec.direction === "desc" ? "DESC" : "ASC";
  const indexName = assertSafeSqlIdentifier(
    spec.safeName(`${spec.tableName}_${spec.column}_${spec.withTenant ? "t" : "o"}_pub_list_id`),
    "index",
  );
  const cols = spec.withTenant
    ? `("tenantId", "${safeCol}" ${dir}, "_id" ${dir})`
    : `("${safeCol}" ${dir}, "_id" ${dir})`;
  const deletedLiteral = spec.dialect === "postgres" ? "false" : "0";
  const predicate = `"status" IN ('publish', 'published')${spec.hasDeleted ? ` AND "isDeleted" = ${deletedLiteral}` : ""}`;
  const concurrently = spec.dialect === "postgres" ? "CONCURRENTLY " : "";
  return {
    indexName,
    safeTable,
    ddl: `CREATE INDEX ${concurrently}IF NOT EXISTS "${indexName}" ON "${safeTable}" ${cols} WHERE ${predicate}`,
  };
}
