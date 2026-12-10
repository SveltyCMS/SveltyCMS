/**
 * @file src/databases/postgresql/update-templates.ts
 * @description Prepared SQL UPDATE and VALUES-join batch UPDATE template generation and execution.
 *
 * Features:
 * - Bucketed VALUES-join UPDATE templates for multi-row operations
 * - Column cast generation (jsonb, timestamptz, numeric, boolean)
 * - Single-row UPDATE...RETURNING prepared statement caching
 * - LRU bounded template cache caps (max 256 entries)
 * - Tenant isolation clause binding
 */

import { getTableName, getTableColumns, type Table } from "drizzle-orm";
import { logger } from "@utils/logger";
import {
  assertSafeSqlIdentifier,
  buildRawTenantClause,
  convertDatesToISO,
  getEffectiveTenantId,
} from "../core/relational-utils";
import { getJsonDataPatch } from "../core/query-primitives";
import { RAW_DECLINED, type RawFindResult } from "../core/drizzle-sql-helpers";
import { PROFILE_WRITE_ENABLED, profileMark } from "@utils/write-profiler";
import type { BaseEntity, BaseQueryOptions, DatabaseId } from "../db-interface";

const UPDATE_BATCH_SIZE_BUCKETS = [2, 4, 8, 16];
const MAX_UPDATE_BATCH_SIZE = UPDATE_BATCH_SIZE_BUCKETS[UPDATE_BATCH_SIZE_BUCKETS.length - 1];
const IMPOSSIBLE_ID = "__svelty_sentinel_never_matches__";

export type PgColumnType = "jsonb" | "timestamptz" | "boolean" | "numeric" | "text";

export interface PgColumnTypePlan {
  physName: string;
  safeCol: string;
  isJson: boolean;
  pgType: PgColumnType;
}

/**
 * Single source of truth for a column's physical name, quoted-safe identifier,
 * JSON flag and SQL cast type. Insert, single update, bulk update and the batch
 * VALUES cast all share this so the logical-vs-physical name disagreement that
 * previously split insert/update JSON detection can never diverge again.
 */
export function resolvePgColumnTypePlan(
  phys: { name?: string; dataType?: string; columnType?: string } | undefined,
  col: string,
): PgColumnTypePlan {
  const physName = phys?.name ?? col;
  const safeCol = assertSafeSqlIdentifier(physName, "column");
  const isJson =
    physName === "data" || phys?.dataType === "json" || String(phys?.columnType).includes("Json");
  let pgType: PgColumnType = "text";
  if (isJson) pgType = "jsonb";
  else if (phys?.dataType === "date" || String(phys?.columnType).includes("Timestamp"))
    pgType = "timestamptz";
  else if (phys?.dataType === "boolean") pgType = "boolean";
  else if (phys?.dataType === "number" || String(phys?.columnType).includes("Int"))
    pgType = "numeric";
  return { physName, safeCol, isJson, pgType };
}

export interface PostgresUpdateContext {
  sql?: unknown;
  getColumn(
    table: unknown,
    name: string,
  ): { name?: string; dataType?: string; columnType?: string } | undefined;
  getColumnTypePlan(table: unknown, col: string): PgColumnTypePlan;
  getTxnSql(options: BaseQueryOptions): unknown;
  convertDatesOptions: Record<string, unknown>;
  updateValuesTemplateCache: Map<string, Array<{ size: number; sqlText: string }>>;
  updateTemplateCache: Map<
    string,
    {
      columns: string[];
      isJsonMap: boolean[];
      sqlWithReturning: string;
      sqlSkipReturning: string;
    }
  >;
}

export function bindPgParam(v: unknown, asJson: boolean): unknown {
  if (v === undefined) return null;
  if (asJson) {
    if (v === null) return null;
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          JSON.parse(trimmed);
          return trimmed;
        } catch {
          // Non-JSON text starting with `{`/`[` — JSON-encode as a scalar string.
        }
      }
      return JSON.stringify(v);
    }
    return JSON.stringify(v);
  }
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return v;
}

function pgUpdateCastExpr(plan: PgColumnTypePlan, i: number): string {
  return plan.pgType === "text" ? `u.c${i}` : `u.c${i}::${plan.pgType}`;
}

export function resolveUpdateProjection(
  table: unknown,
  fields: string[],
  getColumn: (t: unknown, name: string) => { name?: string } | undefined,
): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const f of fields) {
    const phys = getColumn(table, f);
    if (!phys) continue;
    const name = phys.name ?? f;
    if (seen.has(name)) continue;
    seen.add(name);
    resolved.push(name);
  }
  return resolved;
}

export function getUpdateValuesTemplates(
  ctx: PostgresUpdateContext,
  table: unknown,
  tableName: string,
  idColName: string,
  columns: string[],
  hasTenant: boolean,
  skipReturning: boolean,
): Array<{ size: number; sqlText: string }> {
  const key = `${tableName}:${idColName}:${hasTenant ? "t" : "o"}:${skipReturning ? "s" : "r"}:${columns.join(",")}`;
  const hit = ctx.updateValuesTemplateCache.get(key);
  if (hit) return hit;

  const safeTableName = assertSafeSqlIdentifier(tableName, "table");
  const safeIdCol = assertSafeSqlIdentifier(idColName, "column");
  const setClauses = columns.map((col, i) => {
    const plan = ctx.getColumnTypePlan(table, col);
    return `"${plan.safeCol}" = ${pgUpdateCastExpr(plan, i)}`;
  });
  const aliasCols = [
    ...columns.map((_, i) => `c${i}`),
    "_id",
    ...(hasTenant ? ["_tenantId"] : []),
  ].join(", ");
  const where = hasTenant
    ? `t."${safeIdCol}" = u._id AND t."tenantId" = u._tenantId`
    : `t."${safeIdCol}" = u._id`;

  const templates = UPDATE_BATCH_SIZE_BUCKETS.map((size) => {
    const rowsSql: string[] = [];
    let p = 0;
    for (let r = 0; r < size; r++) {
      const cells: string[] = [];
      for (let c = 0; c < columns.length; c++) cells.push(`$${++p}::text`);
      cells.push(`$${++p}::text`);
      if (hasTenant) cells.push(`$${++p}::text`);
      rowsSql.push(`(${cells.join(", ")})`);
    }
    const sqlText = `UPDATE "${safeTableName}" AS t SET ${setClauses.join(", ")} FROM (VALUES ${rowsSql.join(", ")}) AS u(${aliasCols}) WHERE ${where}${skipReturning ? "" : " RETURNING t.*"}`;
    return { size, sqlText };
  });
  ctx.updateValuesTemplateCache.set(key, templates);
  if (ctx.updateValuesTemplateCache.size >= 256) {
    const oldest = ctx.updateValuesTemplateCache.keys().next().value;
    if (oldest !== undefined) ctx.updateValuesTemplateCache.delete(oldest);
  }
  return templates;
}

export function getUpdateTemplate(
  ctx: PostgresUpdateContext,
  table: unknown,
  tableName: string,
  columns: string[],
  idColName: string,
  tenantSql: string,
  mergeJsonData: boolean,
  fields?: string[] | null,
  skipJson?: boolean,
) {
  const fieldsKey = fields && fields.length > 0 ? fields.join(",") : skipJson ? "nojson" : "all";
  const key = `${tableName}:${idColName}:${tenantSql}:${mergeJsonData ? "m" : "r"}:${columns.join(",")}:${fieldsKey}`;
  let tpl = ctx.updateTemplateCache.get(key);
  if (!tpl) {
    const isJsonMap: boolean[] = [];
    const setPairs: string[] = [];
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const plan = ctx.getColumnTypePlan(table, col);
      const safeCol = plan.safeCol;
      const isJson = plan.isJson;
      isJsonMap[i] = isJson;
      setPairs.push(
        isJson && mergeJsonData
          ? `"${safeCol}" = COALESCE("${safeCol}", '{}'::jsonb) || $${i + 1}::jsonb`
          : isJson
            ? `"${safeCol}" = $${i + 1}::jsonb`
            : `"${safeCol}" = $${i + 1}`,
      );
    }
    const idIdx = columns.length + 1;
    const safeIdCol = assertSafeSqlIdentifier(idColName, "column");
    const safeTable = assertSafeSqlIdentifier(tableName, "table");
    const setSql = setPairs.join(", ");
    const whereSql = `"${safeIdCol}" = $${idIdx}${tenantSql}`;
    let returningClause = "*";
    if (fields && fields.length > 0) {
      const resolved = resolveUpdateProjection(table, fields, (t, f) => ctx.getColumn(t, f));
      if (resolved.length > 0) {
        const hasUnresolvedDynamic = fields.some((f) => !ctx.getColumn(table, f));
        if (hasUnresolvedDynamic && !resolved.includes("data") && ctx.getColumn(table, "data")) {
          resolved.push("data");
        }
        returningClause = resolved
          .map((c) => `"${assertSafeSqlIdentifier(c, "column")}"`)
          .join(", ");
      }
    } else if (skipJson) {
      const physCols = getTableColumns(table as Table) as Record<
        string,
        { name?: string; dataType?: string }
      >;
      const nonJsonCols = Object.keys(physCols).filter((c) => {
        const colObj = physCols[c];
        return (colObj?.name ?? c) !== "data" && colObj?.dataType !== "json";
      });
      if (nonJsonCols.length > 0) {
        returningClause = nonJsonCols
          .map((c) => `"${assertSafeSqlIdentifier(physCols[c]?.name ?? c, "column")}"`)
          .join(", ");
      }
    }
    const sqlWithReturning = `UPDATE "${safeTable}" SET ${setSql} WHERE ${whereSql} RETURNING ${returningClause}`;
    const sqlSkipReturning = `UPDATE "${safeTable}" SET ${setSql} WHERE ${whereSql}`;
    tpl = {
      columns,
      isJsonMap,
      sqlWithReturning,
      sqlSkipReturning,
    };
    ctx.updateTemplateCache.set(key, tpl);
    if (ctx.updateTemplateCache.size >= 256) {
      const oldest = ctx.updateTemplateCache.keys().next().value;
      if (oldest !== undefined) ctx.updateTemplateCache.delete(oldest);
    }
  }
  return tpl;
}

export async function executePostgresBatchUpdateValues<T extends BaseEntity>(
  ctx: PostgresUpdateContext,
  table: unknown,
  collection: string,
  batch: Array<{ id: DatabaseId; values: Record<string, unknown>; options: BaseQueryOptions }>,
): Promise<T[] | null> {
  const len = batch.length;
  if (len === 0) return [];
  const options = batch[0].options;
  const txnSql = ctx.getTxnSql(options) as
    | { unsafe: (query: string, params?: unknown[], opts?: unknown) => Promise<unknown[]> }
    | undefined;
  if (options?.transaction && !txnSql) return null;
  const exec =
    txnSql ??
    (ctx.sql as {
      unsafe: (query: string, params?: unknown[], opts?: unknown) => Promise<unknown[]>;
    });
  try {
    const tableName = getTableName(table as Table);
    const idColName = ctx.getColumn(table, "_id")?.name ?? "_id";

    const columns = Object.keys(batch[0].values).filter(
      (c) => c !== idColName && c !== "id" && c !== "tenantId",
    );
    if (columns.length === 0) return null;

    const tenant = getEffectiveTenantId(options);
    const hasTenant = tenant !== undefined && tenant !== null;
    const skipReturning = (options as Record<string, unknown>)?.skipReturning === true;
    const templates = getUpdateValuesTemplates(
      ctx,
      table,
      tableName,
      idColName,
      columns,
      hasTenant,
      skipReturning,
    );

    const isJsonMap = columns.map((col) => ctx.getColumnTypePlan(table, col).isJson);

    const toText = (val: unknown, asJson: boolean): string | null => {
      const bound = bindPgParam(val, asJson);
      if (bound === null || bound === undefined) return null;
      return String(bound);
    };

    const results: T[] = [];
    for (let offset = 0; offset < len; offset += MAX_UPDATE_BATCH_SIZE) {
      const chunk = batch.slice(offset, offset + MAX_UPDATE_BATCH_SIZE);
      const tpl = templates.find((t) => t.size >= chunk.length);
      if (!tpl) return null;

      const params: (string | null)[] = [];
      for (let r = 0; r < tpl.size; r++) {
        const row = r < chunk.length ? chunk[r] : null;
        for (let c = 0; c < columns.length; c++) {
          params.push(row ? toText(row.values[columns[c]], isJsonMap[c]) : null);
        }
        params.push(row ? String(row.id) : IMPOSSIBLE_ID);
        if (hasTenant) {
          params.push(row ? toText(getEffectiveTenantId(row.options), false) : IMPOSSIBLE_ID);
        }
      }

      if (skipReturning) {
        await exec.unsafe(tpl.sqlText, params, { prepare: true });
        for (const row of chunk) {
          results.push(
            convertDatesToISO(
              { ...row.values, [idColName]: row.id },
              { ...ctx.convertDatesOptions, table: collection },
            ) as unknown as T,
          );
        }
        continue;
      }

      const rows = await exec.unsafe(tpl.sqlText, params, { prepare: true });
      for (const row of rows as Record<string, unknown>[]) {
        results.push(
          convertDatesToISO(row, {
            ...ctx.convertDatesOptions,
            table: collection,
          }) as unknown as T,
        );
      }
    }
    return results;
  } catch (err: unknown) {
    logger.debug(`[PostgreSQL] rawUpdateManyReturning fallback:`, err);
    return null;
  }
}

export async function executePostgresSingleUpdate<T extends BaseEntity>(
  ctx: PostgresUpdateContext,
  table: unknown,
  collection: string,
  values: Record<string, unknown>,
  idCol: { name?: string } | undefined,
  id: DatabaseId,
  options: BaseQueryOptions,
): Promise<RawFindResult<T>> {
  const txnSql = ctx.getTxnSql(options) as
    | { unsafe: (query: string, params?: unknown[], opts?: unknown) => Promise<unknown[]> }
    | undefined;
  if (options?.transaction && !txnSql) return RAW_DECLINED;
  const exec =
    txnSql ??
    (ctx.sql as {
      unsafe: (query: string, params?: unknown[], opts?: unknown) => Promise<unknown[]>;
    });
  if (!exec) return RAW_DECLINED;
  try {
    const columns = Object.keys(values);
    if (columns.length === 0) return RAW_DECLINED;

    const tableName = getTableName(table as Table);
    const idColName = idCol?.name || "_id";
    const tenantClause = buildRawTenantClause(options, "postgres", {
      paramIndex: columns.length + 2,
    });

    const fieldsOpt = (options as BaseQueryOptions & { fields?: string[] }).fields;
    const fields = Array.isArray(fieldsOpt) && fieldsOpt.length > 0 ? fieldsOpt : null;
    const skipJson = options?.skipJson === true;

    const tpl = getUpdateTemplate(
      ctx,
      table,
      tableName,
      columns,
      idColName,
      tenantClause.sql,
      getJsonDataPatch(values) !== undefined,
      fields,
      skipJson,
    );
    const boundValues: unknown[] = [];

    for (let i = 0; i < columns.length; i++) {
      boundValues.push(bindPgParam(values[columns[i]], tpl.isJsonMap[i]));
    }
    boundValues.push(String(id));
    if (tenantClause.params.length > 0) {
      for (let i = 0; i < tenantClause.params.length; i++) {
        boundValues.push(tenantClause.params[i]);
      }
    }

    const skipReturning = (options as Record<string, unknown>)?.skipReturning === true;

    if (skipReturning) {
      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:upd:stmt") : null;
      await exec.unsafe(tpl.sqlSkipReturning, boundValues, { prepare: true });
      mStmt?.();
      return { [idColName]: id } as unknown as T;
    }

    const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:upd:stmt") : null;
    const rows = await exec.unsafe(tpl.sqlWithReturning, boundValues, { prepare: true });
    mStmt?.();
    if (Array.isArray(rows) && rows.length > 0) {
      return convertDatesToISO(rows[0] as Record<string, unknown>, {
        table: collection,
        inPlace: true,
      }) as T;
    }
    return null;
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === "23505") throw err;
    logger.debug(`[PostgreSQL] rawUpdateReturning fallback for ${collection}:`, err);
    return RAW_DECLINED;
  }
}
