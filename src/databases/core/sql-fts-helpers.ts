/**
 * @file src/databases/core/sql-fts-helpers.ts
 * @description Shared helpers for SQLite and MariaDB full-text search adapters.
 *
 * Features:
 * - Bounded LIMIT/OFFSET clamping (`clampFtsLimit`, `clampFtsOffset`)
 * - Dialect-aware string literal escaping (`escapeSqliteLiteral`, `escapeMariaSqlLiteral`)
 * - Dialect-aware WHERE filter builder with tenant scoping and soft-delete parity (`buildFtsFilterSql`)
 * - Dual-query `[dataResult, countResult]` result unwrapper (`unwrapFtsQueryResults`)
 */

import type { DatabaseId, DatabaseResult } from "../db-interface";
import type { SystemTenantScope } from "../system-tenant-scope";
import { assertTenantContext } from "@src/utils/security/safe-query";
import { assertSafeSqlIdentifier, buildRawTenantClause } from "./relational-utils";

export type SqlFtsDialect = "sqlite" | "mysql";

export interface FtsFilterOptions {
  tenantId?: string | null;
  systemScope?: SystemTenantScope;
  bypassSafeQuery?: boolean;
  filters?: Record<string, unknown>;
  includeDeleted?: boolean;
  hasIsDeleted?: boolean;
  tableAlias?: string;
}

export interface FtsCountRow {
  total?: number | string | null;
}

export function clampFtsLimit(limit?: number): number {
  const n = typeof limit === "number" ? Math.trunc(limit) : 50;
  return Number.isFinite(n) ? Math.max(1, Math.min(1000, n)) : 50;
}

export function clampFtsOffset(offset?: number): number {
  const n = typeof offset === "number" ? Math.trunc(offset) : 0;
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

export function escapeSqliteLiteral(value: string): string {
  return value.replace(/\0/g, "").replace(/'/g, "''");
}

export function escapeMariaSqlLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\0/g, "").replace(/'/g, "''");
}

function escapeSqlLiteral(dialect: SqlFtsDialect, value: string): string {
  return dialect === "mysql" ? escapeMariaSqlLiteral(value) : escapeSqliteLiteral(value);
}

function quoteIdentifier(dialect: SqlFtsDialect, name: string): string {
  return dialect === "mysql" ? `\`${name}\`` : `"${name}"`;
}

/**
 * Checks whether the backing adapter exposes a physical `isDeleted` column for
 * `collection`. Defaults to `true` (fail-closed against returning soft-deleted rows)
 * when the adapter does not expose schema introspection helpers.
 */
export function resolveHasIsDeletedColumn(adapter: object, collection: string): boolean {
  const introspect = adapter as {
    getTable?: (name: string) => unknown;
    getColumn?: (table: unknown, column: string) => unknown;
  };
  if (typeof introspect.getTable !== "function" || typeof introspect.getColumn !== "function") {
    return true;
  }
  const table = introspect.getTable(collection);
  return table ? Boolean(introspect.getColumn(table, "isDeleted")) : true;
}

/**
 * Builds the trailing `AND ...` predicate block for SQLite and MariaDB FTS
 * queries, enforcing tenant scoping, soft-delete filtering (`isDeleted = 0`),
 * and exact-match column filters.
 */
export function buildFtsFilterSql(dialect: SqlFtsDialect, options?: FtsFilterOptions): string {
  assertTenantContext(
    {
      tenantId: options?.tenantId,
      systemScope: options?.systemScope,
      bypassSafeQuery: options?.bypassSafeQuery,
    },
    `fts.${dialect}`,
  );
  const conditions: string[] = [];
  const safeAlias = options?.tableAlias
    ? assertSafeSqlIdentifier(options.tableAlias, "fts.alias")
    : undefined;
  const qualifier = safeAlias ? `${safeAlias}.` : "";

  const rawTenantId =
    dialect === "mysql" && typeof options?.tenantId === "string"
      ? options.tenantId.replace(/\\/g, "\\\\").replace(/\0/g, "")
      : options?.tenantId;

  const { sql: tenantSql } = buildRawTenantClause(
    {
      tenantId: rawTenantId as DatabaseId | null | undefined,
      systemScope: options?.systemScope,
      bypassSafeQuery: options?.bypassSafeQuery,
    },
    dialect,
    { parameterized: false },
  );
  if (tenantSql) {
    const predicate = tenantSql.trim().replace(/^AND\s+/, "");
    conditions.push(safeAlias ? `${qualifier}${predicate}` : predicate);
  }

  const shouldFilterDeleted = options?.includeDeleted !== true && options?.hasIsDeleted !== false;
  if (shouldFilterDeleted) {
    conditions.push(`${qualifier}${quoteIdentifier(dialect, "isDeleted")} = 0`);
  }

  if (options?.filters) {
    for (const [key, value] of Object.entries(options.filters)) {
      if (value !== undefined && value !== null) {
        const safeKey = assertSafeSqlIdentifier(key, "fts.filter");
        const strVal = escapeSqlLiteral(dialect, String(value));
        conditions.push(`${qualifier}${quoteIdentifier(dialect, safeKey)} = '${strVal}'`);
      }
    }
  }

  return conditions.length > 0 ? `AND ${conditions.join(" AND ")}` : "";
}

/**
 * Normalizes the parallel `[dataResult, countResult]` pair returned by raw-SQL
 * `crud.find` calls into `{ items, total }`.
 */
export function unwrapFtsQueryResults<T>(
  dataResult: DatabaseResult<T[]> | undefined,
  countResult: DatabaseResult<FtsCountRow[]> | undefined,
): { items: T[]; total: number } {
  const items: T[] = [];
  if (dataResult?.success && dataResult.data) {
    for (const row of dataResult.data) {
      items.push(row);
    }
  }

  let total = items.length;
  if (countResult?.success && countResult.data && countResult.data.length > 0) {
    total = Number(countResult.data[0]?.total ?? total);
  }

  return { items, total };
}
