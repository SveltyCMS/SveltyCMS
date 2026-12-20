/**
 * @file src/databases/core/sql-atomic-increment.ts
 * @description Shared cross-dialect orchestration for `atomicIncrement()` across
 * PostgreSQL, SQLite, and MariaDB adapter cores.
 *
 * Features:
 * - Enforces `assertSafeSqlIdentifier` on table, id column, and target field across all dialects
 * - Enforces `assertFiniteAmount` on every increment delta
 * - Unified `skipReturning` minimal-ack contract and `convertDatesToISO` normalization
 * - Consistent `Entry not found after increment: <id>` error wording across dialects
 * - Pluggable dialect hooks for SQL syntax, JSON path expressions, locking, and retries
 */

import { getTableName, type Table } from "drizzle-orm";
import type { DatabaseId } from "@src/content/types";
import type { BaseQueryOptions, DatabaseResult } from "../db-interface";
import {
  assertFiniteAmount,
  assertSafeSqlIdentifier,
  buildRawTenantClause,
  convertDatesToISO,
} from "./relational-utils";

export interface SqlAtomicIncrementPlan {
  tableName: string;
  idColName: string;
  safeField: string;
  idStr: string;
  amountNum: number;
  hasDataCol: boolean;
  fieldIsColumn: boolean;
  tenantSql: string;
  tenantParams: readonly unknown[];
}

export interface SqlAtomicIncrementContext {
  dialect: "postgres" | "sqlite" | "mysql";
  tenantParamIndex?: (fieldIsColumn: boolean, hasDataCol: boolean) => number;
  mariaDoubleParseJson?: boolean;
  getTable(collection: string): unknown;
  getIdColumn(table: unknown): { name: string } | null | undefined;
  getColumn(table: unknown, name: string): unknown;
  wrap<T>(
    fn: () => Promise<T>,
    errorCode: string,
    context?: string,
    options?: BaseQueryOptions & { isWrite?: boolean },
  ): Promise<DatabaseResult<T>>;
  /** Run minimal-ack UPDATE without RETURNING; return affected row count. */
  execSkipReturning(plan: SqlAtomicIncrementPlan): Promise<number>;
  /**
   * Primary write+return path (e.g. `UPDATE ... RETURNING *`, or MariaDB
   * single-round-trip upsert when unscoped). Return `null` to fall back to
   * `execUpdateAndSelect`.
   */
  execReturning(plan: SqlAtomicIncrementPlan): Promise<Record<string, unknown> | null>;
  /** Fallback `UPDATE` + `SELECT * LIMIT 1` path. */
  execUpdateAndSelect?(plan: SqlAtomicIncrementPlan): Promise<Record<string, unknown> | null>;
}

/**
 * Executes a validated, tenant-scoped `atomicIncrement` across any SQL dialect.
 */
export async function executeSqlAtomicIncrement(
  ctx: SqlAtomicIncrementContext,
  collection: string,
  id: DatabaseId,
  field: string,
  amount: number,
  options: BaseQueryOptions = {},
): Promise<DatabaseResult<Record<string, unknown>>> {
  return ctx.wrap(
    async () => {
      const table = ctx.getTable(collection);
      if (!table) throw new Error(`Collection table not found: ${collection}`);
      const tableName = assertSafeSqlIdentifier(getTableName(table as Table), "table");
      const idCol = ctx.getIdColumn(table);
      if (!idCol) throw new Error("ID column not found");

      // Identifiers may be embedded; values (_id, amount, tenantId) are always bound.
      const idColName = assertSafeSqlIdentifier(idCol.name || "_id", "column");
      const safeField = assertSafeSqlIdentifier(field);
      const amountNum = assertFiniteAmount(amount);
      const idStr = String(id);
      const hasDataCol = Boolean(ctx.getColumn(table, "data"));
      // Materialized numeric fields live in a column — increment the column directly
      // (JSON patch on `data` would no-op for new rows whose field never entered the blob).
      const fieldIsColumn = Boolean(ctx.getColumn(table, field));

      const paramIndex = ctx.tenantParamIndex?.(fieldIsColumn, hasDataCol);
      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(
        options,
        ctx.dialect,
        paramIndex !== undefined ? { paramIndex } : undefined,
      );

      const plan: SqlAtomicIncrementPlan = {
        tableName,
        idColName,
        safeField,
        idStr,
        amountNum,
        hasDataCol,
        fieldIsColumn,
        tenantSql,
        tenantParams,
      };

      if (options.skipReturning === true) {
        const affected = await ctx.execSkipReturning(plan);
        if (affected === 0) {
          throw new Error(`Entry not found after increment: ${idStr}`);
        }
        return { _id: idStr };
      }

      const normalize = (row: Record<string, unknown>) =>
        convertDatesToISO(row, {
          table: collection,
          ...(ctx.mariaDoubleParseJson ? { mariaDoubleParseJson: true } : {}),
        }) as Record<string, unknown>;

      const returned = await ctx.execReturning(plan);
      if (returned) return normalize(returned);

      if (ctx.execUpdateAndSelect) {
        const fallbackRow = await ctx.execUpdateAndSelect(plan);
        if (fallbackRow) return normalize(fallbackRow);
      }

      throw new Error(`Entry not found after increment: ${idStr}`);
    },
    "ATOMIC_INCREMENT_FAILED",
    undefined,
    { ...options, isWrite: true },
  );
}
