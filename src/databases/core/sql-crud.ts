/**
 * @file src/databases/core/sql-crud.ts
 * @description SQL CRUD pipelines shared by the SQLite, MariaDB and PostgreSQL
 * adapters: point/list reads, streaming, counts, soft/permanent deletes,
 * restores, and keyset-paginated page execution.
 *
 * ### Features:
 * - Ultra-fast point lookup paths for {_id} and {_id, tenantId}
 * - Pre-compiled query template execution and column-list caching
 * - Soft-delete filtering clamping and streaming with configurable batch sizes
 * - Single/bulk soft or permanent delete with audit stamping and guarded confirmWipe
 * - Safe record restoration clearing audit stamps and enforcing tenant boundaries
 * - Keyset-stable pagination (`findPage`) with deterministic `_id` tiebreakers
 * - Parallel data fetch and engine-native row estimation (pg_class.reltuples,
 *   information_schema, sqlite_stat1)
 */

import {
  type BaseEntity,
  type BaseQueryOptions,
  type CountOptions,
  type DatabaseId,
  type DatabaseResult,
  type FindOptions,
  type FindPageOptions,
  type FindPageResult,
  type QueryFilter,
} from "../db-interface";
import { isSystemTable, RAW_DECLINED, rowsAffected } from "./drizzle-sql-helpers";
import {
  applyTenantFilter,
  assertFilteredDelete,
  assertSafeSqlIdentifier,
  convertArrayDatesToISO,
  convertDatesToISO,
} from "./relational-utils";
import { applyLookupStatus, isSoftDeletedRow, parseIdLookup } from "./query-primitives";
import {
  buildFindPageResult,
  DEFAULT_PAGE_SIZE,
  decodePageCursor,
  defaultPageSortOption,
  mergeKeysetFilter,
  resolvePageSort,
  shouldUseEstimateCount,
  withIdTiebreaker,
} from "./page-utils";
import { assertTenantContext } from "@src/utils/security/safe-query";
import { nowISODateString, isoDateStringToDate } from "@src/utils/date";
import {
  SqlQueryBuilder,
  type SqlDialect,
  type SqlQueryBuilderCore,
  readCount,
} from "./sql-query-builder";
import {
  count as drizzleCount,
  eq,
  gt,
  and,
  sql,
  getTableName,
  type SQL,
  type Table,
  type Column,
} from "drizzle-orm";

// ─── SQL read pipeline ───
/**
 * Structural view of the Drizzle select chain the read pipeline drives.
 * `getDrizzleInstance` is opaque on the adapter contract, so the chain is
 * described once here and asserted at that single boundary.
 */
export type DrizzleQueryChain = PromiseLike<unknown[]> & {
  limit(count: number): DrizzleQueryChain;
  offset(count: number): DrizzleQueryChain;
};

/** Read-side handle returned by `getDrizzleInstance`. */
export type DrizzleReadHandle = {
  select(selection: unknown): {
    from(table: unknown): {
      where(condition: unknown): DrizzleQueryChain;
    };
  };
};

export interface SqlCrudReadContext {
  hooks: unknown[];
  sqlDialect: SqlDialect;
  useRawFindById?: boolean;
  useDynamicSqlInFindMany?: boolean;
  convertDatesOptions: Record<string, unknown>;
  registeredSchemas: Set<string>;
  dynamicColListCache: WeakMap<
    object,
    {
      withData?: { colList: string; columns: string[] };
      withoutData?: { colList: string; columns: string[] };
    }
  >;
  escapedTableNameCache: WeakMap<object, string>;
  executeCompiled?: (sql: string, params: unknown[], options?: unknown) => Promise<unknown[]>;
  rawFindByIdSync?<T>(
    table: Table | unknown,
    collection: string,
    id: DatabaseId,
    options: unknown,
  ): T | null | typeof RAW_DECLINED;
  rawFindById<T>(
    table: Table | unknown,
    collection: string,
    id: DatabaseId,
    options: unknown,
  ): Promise<T | null | typeof RAW_DECLINED>;
  getTable(collection: string): Table;
  getColumn(table: unknown, name: string, forcePhysical?: boolean): Column | undefined;
  getPhysicalSelection(table: unknown): Record<string, Column>;
  getProjectedSelection(table: unknown, options: unknown): Record<string, Column> | undefined;
  mapQuery(table: unknown, query: unknown, options?: unknown): SQL | undefined;
  buildDynamicOrderBy(
    collection: string,
    table: unknown,
    tableName: string,
    options: unknown,
  ): SQL[];
  /**
   * List-read hook: receives the effective options once per `findMany`.
   * Adapters use it to provision a covering index for a PHYSICAL sort —
   * `buildDynamicOrderBy` only calls `onDynamicSort` for JSON fields, so the
   * SDK's default `updatedAt desc, _id desc` order never requested one.
   * Default: no-op.
   */
  onFindMany?(collection: string, options: unknown): void;
  applyOrderBy(builder: unknown, table: unknown, options: unknown): unknown;
  getDrizzleInstance(options?: unknown): DrizzleReadHandle;
  executeDynamicSql(db: unknown, query: SQL, options?: unknown): Promise<unknown[]>;
  ensureTableSchemaRegistered(table: unknown, name: string): void;
  clampSoftDeleted<T extends BaseEntity>(
    table: unknown,
    query: QueryFilter<T>,
    options?: unknown,
  ): QueryFilter<T>;
  shouldExcludeData(table: unknown, options: unknown): boolean;
  isMissingTableError(err: unknown): boolean;
  estimateTableRows(table: unknown, collection: string): Promise<number | null>;
  quoteIdentifier(name: string): string;
  runHooks(
    timing: "before" | "after",
    operation: string,
    collection: string,
    data: unknown,
    options?: unknown,
  ): Promise<unknown>;
  wrap<T>(
    op: () => T | Promise<T>,
    errorCode: string,
    metricName?: string,
    opts?: { skipMeta?: boolean; bypassSafeQuery?: boolean },
  ): Promise<DatabaseResult<T>>;
  findById<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    options?: FindOptions<T>,
  ): Promise<DatabaseResult<T | null>>;
}

async function executeSqlFindByIdAsyncFallback<T extends BaseEntity>(
  ctx: SqlCrudReadContext,
  table: Table,
  collection: string,
  id: DatabaseId,
  options: FindOptions<T>,
  clampDeleted: boolean,
): Promise<T | null> {
  if (ctx.useRawFindById) {
    const rawResult = await ctx.rawFindById<T>(table, collection, id, options);
    if (rawResult !== RAW_DECLINED) {
      if (rawResult !== null && clampDeleted && isSoftDeletedRow(rawResult)) return null;
      return rawResult as T | null;
    }
  }

  const idCol = ctx.getColumn(table, "_id") || ctx.getColumn(table, "id");
  if (!idCol) throw new Error("ID column not found");

  const conditions: SQL[] = [eq(idCol as Column, id as string)];
  const tenantCol = ctx.getColumn(table, "tenantId");
  applyTenantFilter(conditions, tenantCol, options);
  const isDeletedCol = clampDeleted ? ctx.getColumn(table, "isDeleted") : null;
  if (isDeletedCol) conditions.push(eq(isDeletedCol as Column, false));

  const results = await ctx
    .getDrizzleInstance(options)
    .select(ctx.getProjectedSelection(table, options))
    .from(table)
    .where(and(...conditions))
    .limit(1);

  if (results.length === 0) return null;
  const excludeData = ctx.shouldExcludeData(table, options);
  return excludeData
    ? (convertDatesToISO(results[0], {
        ...ctx.convertDatesOptions,
        table: collection,
        inPlace: true,
        skipJson: true,
      }) as T)
    : (convertDatesToISO(results[0], {
        ...ctx.convertDatesOptions,
        table: collection,
        inPlace: true,
      }) as T);
}

/**
 * Executes a findById point-read operation on the SQL database adapter.
 * Sync drivers (SQLite) resolve in zero microtask hops via `rawFindByIdSync`.
 */
export function executeSqlFindById<T extends BaseEntity>(
  ctx: SqlCrudReadContext,
  collection: string,
  id: DatabaseId,
  options: FindOptions<T> = {},
): Promise<DatabaseResult<T | null>> {
  if (typeof collection !== "string") {
    return Promise.resolve({
      success: false,
      message: `Invalid collection: expected string, got ${typeof collection}`,
      error: {
        code: "INVALID_COLLECTION",
        message: "Collection name must be a string",
      },
    });
  }
  if (id === undefined || id === null) {
    return Promise.resolve({
      success: false,
      message: `Invalid ID: ${id}`,
      error: { code: "INVALID_ID", message: "ID must be a non-null value" },
    });
  }
  return ctx.wrap(
    () => {
      const table = ctx.getTable(collection);
      if (!table) throw new Error(`Collection table not found: ${collection}`);

      const clampDeleted = !options.includeDeleted && !options.bypassSafeQuery;

      if (ctx.useRawFindById && ctx.rawFindByIdSync) {
        const syncResult = ctx.rawFindByIdSync<T>(table, collection, id, options);
        if (syncResult !== RAW_DECLINED) {
          if (syncResult !== null && clampDeleted && isSoftDeletedRow(syncResult)) return null;
          return syncResult as T | null;
        }
      }

      return executeSqlFindByIdAsyncFallback<T>(ctx, table, collection, id, options, clampDeleted);
    },
    "FIND_BY_ID_FAILED",
    undefined,
    { skipMeta: options.skipMeta === true },
  );
}

function resolveFindOneLookupTenantOptions<T extends BaseEntity>(
  lookup: NonNullable<ReturnType<typeof parseIdLookup>>,
  options: FindOptions<T>,
): { conflict: true } | { conflict: false; options: FindOptions<T> } {
  if (lookup.tenantId === undefined) {
    return { conflict: false, options };
  }
  if (options.tenantId === undefined) {
    return {
      conflict: false,
      options: {
        ...options,
        tenantId: lookup.tenantId === null ? null : (String(lookup.tenantId) as DatabaseId),
      },
    };
  }
  const normalizedLookup = lookup.tenantId === null ? null : String(lookup.tenantId);
  const normalizedOption = options.tenantId === null ? null : String(options.tenantId);
  if (normalizedLookup !== normalizedOption) {
    return { conflict: true };
  }
  return { conflict: false, options };
}

/**
 * Executes a findOne query operation on the SQL database adapter.
 * Point `{ _id }` lookups delegate directly to `findById` without extra async hops.
 */
export function executeSqlFindOne<T extends BaseEntity>(
  ctx: SqlCrudReadContext,
  collection: string,
  query: QueryFilter<T>,
  options: FindOptions<T> = {},
): Promise<DatabaseResult<T | null>> {
  if (typeof collection !== "string") {
    return Promise.resolve({
      success: false,
      message: `Invalid collection: expected string, got ${typeof collection}`,
      error: {
        code: "INVALID_COLLECTION",
        message: "Collection name must be a string",
      },
    });
  }

  // 🚀 ALL-SQL ULTRA PATH: {_id} / {_id,tenantId} / + scalar status → findById
  if (!options.includeDeleted && !options.bypassSafeQuery && ctx.hooks.length === 0) {
    const lookup = parseIdLookup(query);
    if (lookup) {
      const resolved = resolveFindOneLookupTenantOptions(lookup, options);
      if (resolved.conflict) {
        return Promise.resolve({ success: true, data: null });
      }
      const byIdPromise = ctx.findById<T>(collection, lookup.id as DatabaseId, resolved.options);
      if (!lookup.status) return byIdPromise;
      return byIdPromise.then((byId) => {
        if (!byId.success) return byId;
        const matched = applyLookupStatus(byId.data, lookup);
        return matched === byId.data ? byId : { ...byId, data: matched };
      });
    }
  }

  return ctx.wrap<T | null>(async () => {
    const q =
      ctx.hooks.length > 0
        ? await ctx.runHooks("before", "find", collection, query, options)
        : query;

    // After hooks, re-check for id lookup
    if (!options.includeDeleted) {
      const lookup = parseIdLookup(q);
      if (lookup) {
        const resolved = resolveFindOneLookupTenantOptions(lookup, options);
        if (resolved.conflict) {
          return ctx.hooks.length > 0
            ? ((await ctx.runHooks("after", "find", collection, null, options)) as T | null)
            : null;
        }
        const byId = await ctx.findById<T>(collection, lookup.id as DatabaseId, resolved.options);
        if (!byId.success) throw new Error(byId.message || "findById failed");
        const data = applyLookupStatus(byId.data, lookup);
        return ctx.hooks.length > 0
          ? ((await ctx.runHooks("after", "find", collection, data, options)) as T | null)
          : data;
      }
    }

    const table = ctx.getTable(collection);
    if (!table) throw new Error(`Collection table not found: ${collection}`);
    ctx.onFindMany?.(collection, options);
    if (!ctx.registeredSchemas.has(collection)) {
      ctx.ensureTableSchemaRegistered(table, collection);
      ctx.registeredSchemas.add(collection);
    }

    const effectiveQuery = ctx.clampSoftDeleted<T>(table, q as QueryFilter<T>, options);

    // 🚀 PRE-COMPILED TEMPLATE PATH
    if (ctx.executeCompiled && !options.transaction) {
      try {
        const builder = new SqlQueryBuilder<T>(
          ctx as unknown as SqlQueryBuilderCore,
          collection,
          ctx.sqlDialect,
        );
        builder.applyFilterAndOptions(effectiveQuery, { ...options, limit: 1 }, false);
        const compiled = builder.compile("list");
        if (compiled) {
          const rawRows = await ctx.executeCompiled(compiled.sql, compiled.params, options);
          const firstRow =
            rawRows && rawRows.length > 0 ? (rawRows[0] as Record<string, unknown>) : null;
          const excludeData = ctx.shouldExcludeData(table, options);
          const data = firstRow
            ? (convertDatesToISO(firstRow, {
                inPlace: true,
                table: collection,
                ...(excludeData ? { skipJson: true } : {}),
              }) as T)
            : null;
          return ctx.hooks.length > 0
            ? ((await ctx.runHooks("after", "find", collection, data, options)) as T | null)
            : data;
        }
      } catch (err: unknown) {
        if (ctx.isMissingTableError(err)) return null;
      }
    }

    const where = ctx.mapQuery(table, effectiveQuery, options);

    const isDynamic =
      ctx.useDynamicSqlInFindMany &&
      (collection.toLowerCase().includes("benchmark") ||
        collection.startsWith("collection_") ||
        !isSystemTable(collection));

    let results;
    let selectedColumns: string[] | null = null;
    if (isDynamic) {
      const hasCustomFields = Array.isArray(options.fields) && options.fields.length > 0;
      let columns: string[];
      let colList: string;
      if (!hasCustomFields) {
        let cachedEntry = ctx.dynamicColListCache.get(table);
        if (!cachedEntry) {
          cachedEntry = {};
          ctx.dynamicColListCache.set(table, cachedEntry);
        }
        let cached = cachedEntry["withData"];
        if (!cached) {
          const selection = ctx.getProjectedSelection(table, options);
          columns = Object.keys(selection as Record<string, Column>);
          colList = columns
            .map((c) => ctx.quoteIdentifier(assertSafeSqlIdentifier(c, "column")))
            .join(", ");
          cached = { colList, columns };
          cachedEntry["withData"] = cached;
        }
        columns = cached.columns;
        colList = cached.colList;
      } else {
        const selection = ctx.getProjectedSelection(table, options);
        columns = Object.keys(selection as Record<string, Column>);
        colList = columns
          .map((c) => ctx.quoteIdentifier(assertSafeSqlIdentifier(c, "column")))
          .join(", ");
      }
      selectedColumns = columns;

      let escapedTable = ctx.escapedTableNameCache.get(table);
      if (!escapedTable) {
        escapedTable = ctx.quoteIdentifier(assertSafeSqlIdentifier(getTableName(table), "table"));
        ctx.escapedTableNameCache.set(table, escapedTable);
      }

      let sqlQuery = sql`SELECT ${sql.raw(colList)} FROM ${sql.raw(
        escapedTable,
      )} WHERE ${where || sql`1=1`}`;

      const sortConditions = ctx.buildDynamicOrderBy(
        collection,
        table,
        getTableName(table),
        options,
      );
      if (sortConditions.length > 0) {
        sqlQuery = sql`${sqlQuery} ORDER BY ${sql.join(sortConditions, sql`, `)}`;
      }
      sqlQuery = sql`${sqlQuery} LIMIT 1`;

      const db = ctx.getDrizzleInstance(options);
      results = await ctx.executeDynamicSql(db, sqlQuery, options);
    } else {
      const db = ctx.getDrizzleInstance(options);
      let queryBuilder = db
        .select(ctx.getProjectedSelection(table, options))
        .from(table)
        .where(where);
      queryBuilder = ctx.applyOrderBy(queryBuilder, table, options) as typeof queryBuilder;
      results = await queryBuilder.limit(1);
    }

    let firstRow = results.length ? results[0] : null;
    if (firstRow && Array.isArray(firstRow)) {
      const cols = selectedColumns ?? Object.keys(ctx.getProjectedSelection(table, options) ?? {});
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < cols.length; c++) {
        const val = firstRow[c];
        if (val !== undefined) obj[cols[c]] = val;
      }
      firstRow = obj;
    }

    const data = firstRow
      ? (convertDatesToISO(firstRow, {
          inPlace: true,
          table: collection,
        }) as T)
      : null;
    return ctx.hooks.length > 0
      ? ((await ctx.runHooks("after", "find", collection, data, options)) as T | null)
      : data;
  }, "FIND_ONE_FAILED");
}

/**
 * Executes a findMany query operation on the SQL database adapter.
 */
export async function executeSqlFindMany<T extends BaseEntity>(
  ctx: SqlCrudReadContext,
  collection: string,
  query: QueryFilter<T>,
  options: FindOptions<T> = {},
): Promise<DatabaseResult<T[]>> {
  if (typeof collection !== "string") {
    return {
      success: false,
      message: `Invalid collection: expected string, got ${typeof collection}`,
      error: {
        code: "INVALID_COLLECTION",
        message: "Collection name must be a string",
      },
    };
  }
  return ctx.wrap<T[]>(async () => {
    const q =
      ctx.hooks.length > 0
        ? await ctx.runHooks("before", "find", collection, query, options)
        : query;

    // 🚀 ULTRA PATH: {_id} (+ tenantId / scalar status) → findById
    if (!options.includeDeleted && !options.bypassSafeQuery && !options.sort && !options.offset) {
      const lookup = parseIdLookup(q);
      if (lookup) {
        const fastOpts =
          lookup.tenantId !== undefined && !options.tenantId
            ? { ...options, tenantId: String(lookup.tenantId) }
            : options;
        const one = await ctx.findById<T>(
          collection,
          lookup.id as DatabaseId,
          fastOpts as FindOptions<T>,
        );
        if (!one.success) throw new Error(one.message || "findById failed");
        const row = applyLookupStatus(one.data, lookup);
        const data = row ? ([row] as T[]) : ([] as T[]);
        return ctx.hooks.length > 0
          ? ((await ctx.runHooks("after", "find", collection, data, options)) as T[])
          : data;
      }
    }

    const table = ctx.getTable(collection);
    if (!table) throw new Error(`Collection table not found: ${collection}`);
    ctx.onFindMany?.(collection, options);
    if (!ctx.registeredSchemas.has(collection)) {
      ctx.ensureTableSchemaRegistered(table, collection);
      ctx.registeredSchemas.add(collection);
    }

    const effectiveQuery = ctx.clampSoftDeleted<T>(table, q as QueryFilter<T>, options);

    // 🚀 PRE-COMPILED TEMPLATE PATH
    if (ctx.executeCompiled && !options.transaction) {
      try {
        const builder = new SqlQueryBuilder<T>(
          ctx as unknown as SqlQueryBuilderCore,
          collection,
          ctx.sqlDialect,
        );
        builder.applyFilterAndOptions(effectiveQuery, options, false);
        const compiled = builder.compile("list");
        if (compiled) {
          const rawRows = await ctx.executeCompiled(compiled.sql, compiled.params, options);
          const excludeData = ctx.shouldExcludeData(table, options);
          const data = convertArrayDatesToISO(rawRows as Record<string, unknown>[], {
            inPlace: true,
            table: collection,
            ...(excludeData ? { skipJson: true } : {}),
          });
          return ctx.hooks.length > 0
            ? ((await ctx.runHooks("after", "find", collection, data, options)) as T[])
            : (data as T[]);
        }
      } catch (err: unknown) {
        if (ctx.isMissingTableError(err)) return [];
      }
    }

    const where = ctx.mapQuery(table, effectiveQuery, options);

    const tableName = getTableName(table);
    const isDynamic =
      ctx.useDynamicSqlInFindMany &&
      (collection.toLowerCase().includes("benchmark") ||
        collection.startsWith("collection_") ||
        !isSystemTable(collection));

    let results;
    const excludeData = ctx.shouldExcludeData(table, options);
    try {
      if (isDynamic) {
        const hasCustomFields = Array.isArray(options.fields) && options.fields.length > 0;
        let columns: string[];
        let colList: string;

        if (!hasCustomFields) {
          let cachedEntry = ctx.dynamicColListCache.get(table);
          if (!cachedEntry) {
            cachedEntry = {};
            ctx.dynamicColListCache.set(table, cachedEntry);
          }
          const cacheKey = excludeData ? "withoutData" : "withData";
          let cached = cachedEntry[cacheKey];
          if (!cached) {
            const selection = ctx.getProjectedSelection(table, options);
            columns = Object.keys(selection as Record<string, Column>);
            colList = columns
              .map((c) => ctx.quoteIdentifier(assertSafeSqlIdentifier(c, "column")))
              .join(", ");
            cached = { colList, columns };
            cachedEntry[cacheKey] = cached;
          }
          columns = cached.columns;
          colList = cached.colList;
        } else {
          const selection = ctx.getProjectedSelection(table, options);
          columns = Object.keys(selection as Record<string, Column>);
          colList = columns
            .map((c) => ctx.quoteIdentifier(assertSafeSqlIdentifier(c, "column")))
            .join(", ");
        }

        let escapedTable = ctx.escapedTableNameCache.get(table);
        if (!escapedTable) {
          escapedTable = ctx.quoteIdentifier(assertSafeSqlIdentifier(tableName, "table"));
          ctx.escapedTableNameCache.set(table, escapedTable);
        }

        let sqlQuery = sql`SELECT ${sql.raw(colList)} FROM ${sql.raw(
          escapedTable,
        )} WHERE ${where || sql`1=1`}`;

        if (options.sort) {
          const sortConditions = ctx.buildDynamicOrderBy(collection, table, tableName, options);
          if (sortConditions.length > 0) {
            sqlQuery = sql`${sqlQuery} ORDER BY ${sql.join(sortConditions, sql`, `)}`;
          }
        }

        if (options.limit !== undefined) sqlQuery = sql`${sqlQuery} LIMIT ${options.limit}`;
        if (options.offset !== undefined) sqlQuery = sql`${sqlQuery} OFFSET ${options.offset}`;

        const db = ctx.getDrizzleInstance(options);
        const rawRows = await ctx.executeDynamicSql(db, sqlQuery, options);

        const numRows = rawRows.length;
        if (numRows > 0 && Array.isArray(rawRows[0])) {
          const numCols = columns.length;
          results = [];
          for (let r = 0; r < numRows; r++) {
            const row = rawRows[r] as unknown[];
            const obj: Record<string, unknown> = {};
            for (let c = 0; c < numCols; c++) {
              const val = row[c];
              if (val !== undefined) obj[columns[c]] = val;
            }
            results.push(obj);
          }
        } else {
          results = rawRows;
        }
      } else {
        const db = ctx.getDrizzleInstance(options);
        let queryBuilder = db
          .select(ctx.getProjectedSelection(table, options))
          .from(table)
          .where(where);
        queryBuilder = ctx.applyOrderBy(queryBuilder, table, options) as typeof queryBuilder;
        if (options.limit) queryBuilder = queryBuilder.limit(options.limit) as typeof queryBuilder;
        if (options.offset)
          queryBuilder = queryBuilder.offset(options.offset) as typeof queryBuilder;
        results = await queryBuilder;
      }
    } catch (err: unknown) {
      if (ctx.isMissingTableError(err)) {
        return [];
      }
      throw err;
    }

    const data = excludeData
      ? convertArrayDatesToISO(results as Record<string, unknown>[], {
          inPlace: true,
          table: collection,
          skipJson: true,
        })
      : convertArrayDatesToISO(results as Record<string, unknown>[], {
          inPlace: true,
          table: collection,
        });
    return ctx.hooks.length > 0
      ? ((await ctx.runHooks("after", "find", collection, data, options)) as T[])
      : (data as T[]);
  }, "FIND_MANY_FAILED");
}

/**
 * Keyset streaming is only equivalent to offset streaming when the caller starts
 * at the first row and either imposes no order or orders solely by `_id` asc.
 * Any other sort could reorder rows across pages and silently skip/duplicate them.
 */
function isIdAscendingStreamSort(sort: FindOptions<BaseEntity>["sort"]): boolean {
  if (sort === undefined) return true;
  if (Array.isArray(sort)) {
    return sort.length === 1 && sort[0]?.[0] === "_id" && sort[0]?.[1] === "asc";
  }
  const fields = Object.keys(sort);
  return fields.length === 1 && fields[0] === "_id" && sort._id === "asc";
}

/**
 * Executes a streamMany async iterator query on the SQL database adapter.
 */
export async function executeSqlStreamMany<T extends BaseEntity>(
  ctx: SqlCrudReadContext,
  collection: string,
  query: QueryFilter<T>,
  options: FindOptions<T> = {},
): Promise<DatabaseResult<AsyncIterable<T>>> {
  return ctx.wrap(async () => {
    const q =
      ctx.hooks.length > 0
        ? await ctx.runHooks("before", "find", collection, query, options)
        : query;
    const table = ctx.getTable(collection);
    if (!table) throw new Error(`Collection table not found: ${collection}`);
    const where = ctx.mapQuery(
      table,
      ctx.clampSoftDeleted(table, q as QueryFilter<T>, options),
      options,
    );
    const db = ctx.getDrizzleInstance(options);
    const selection = ctx.getPhysicalSelection(table);
    const convertOpts = { ...ctx.convertDatesOptions, table: collection };
    const applyOrderBy = ctx.applyOrderBy.bind(ctx);
    const pageSize = 500;
    const startOffset = options.offset ?? 0;
    const maxRows = options.limit ?? Number.MAX_SAFE_INTEGER;

    // `_id` keyset pagination needs a physical id column and a total order that
    // starts at the first row; anything else keeps the legacy offset loop.
    const idCol =
      startOffset === 0 && isIdAscendingStreamSort(options.sort)
        ? ctx.getColumn(table, "_id")
        : undefined;
    const keysetOptions: FindOptions<T> = { ...options, sort: { _id: "asc" } };

    async function* generator() {
      if (idCol) {
        let lastId: DatabaseId | undefined;
        let yielded = 0;
        while (yielded < maxRows) {
          const take = Math.min(pageSize, maxRows - yielded);
          const pageWhere = lastId === undefined ? where : and(where, gt(idCol, lastId));
          let pageQuery = db.select(selection).from(table).where(pageWhere);
          pageQuery = applyOrderBy(pageQuery, table, keysetOptions) as typeof pageQuery;
          pageQuery = pageQuery.limit(take);
          const results = await pageQuery;
          if (!results || results.length === 0) break;
          const data = convertDatesToISO(results, convertOpts) as T[];
          for (let i = 0; i < data.length; i++) {
            yield data[i];
          }
          yielded += data.length;
          const nextId = data[data.length - 1]?._id;
          if (nextId === undefined || nextId === null) break;
          lastId = nextId;
          if (data.length < take) break;
        }
        return;
      }

      let offset = startOffset;
      let yielded = 0;
      while (yielded < maxRows) {
        const take = Math.min(pageSize, maxRows - yielded);
        let pageQuery = db.select(selection).from(table).where(where);
        pageQuery = applyOrderBy(pageQuery, table, options) as typeof pageQuery;
        pageQuery = pageQuery.limit(take).offset(offset);
        const results = await pageQuery;
        if (!results || results.length === 0) break;
        const data = convertDatesToISO(results, convertOpts) as T[];
        for (let i = 0; i < data.length; i++) {
          yield data[i];
        }
        yielded += data.length;
        offset += data.length;
        if (data.length < take) break;
      }
    }

    return generator() as AsyncIterable<T>;
  }, "STREAM_MANY_FAILED");
}

/**
 * Executes an exists query on the SQL database adapter.
 */
export async function executeSqlExists<T extends BaseEntity>(
  ctx: SqlCrudReadContext,
  collection: string,
  query: QueryFilter<T>,
  options: BaseQueryOptions = {},
): Promise<DatabaseResult<boolean>> {
  return ctx.wrap(async () => {
    const table = ctx.getTable(collection);
    if (!table) return false;
    const idCol = ctx.getColumn(table, "_id") || ctx.getColumn(table, "id");
    if (!idCol) throw new Error("ID column not found");
    const where = ctx.mapQuery(table, ctx.clampSoftDeleted(table, query, options), options);
    const db = ctx.getDrizzleInstance(options);
    const results = await db.select({ id: idCol }).from(table).where(where).limit(1);
    return results.length > 0;
  }, "EXISTS_FAILED");
}

/**
 * Executes a count query on the SQL database adapter.
 */
export async function executeSqlCount<T extends BaseEntity>(
  ctx: SqlCrudReadContext,
  collection: string,
  query: QueryFilter<T> = {},
  options: CountOptions = {},
): Promise<DatabaseResult<number>> {
  return ctx.wrap(
    async () => {
      assertTenantContext(options, `${collection}.count`);
      const table = ctx.getTable(collection);
      if (!table) return 0;

      if (
        shouldUseEstimateCount(query, {
          mode: options.mode,
          tenantId: options.tenantId,
          includeDeleted: options.includeDeleted,
        })
      ) {
        const estimated = await ctx.estimateTableRows(table, collection);
        if (estimated !== null && estimated >= 0) return estimated;
      }

      const effectiveQuery = ctx.clampSoftDeleted(table, query || ({} as QueryFilter<T>), options);

      if (ctx.executeCompiled && !options.transaction) {
        try {
          const builder = new SqlQueryBuilder<T>(
            ctx as unknown as SqlQueryBuilderCore,
            collection,
            ctx.sqlDialect,
          );
          builder.applyFilterAndOptions(effectiveQuery, options, false);
          const compiled = builder.compile("count");
          if (compiled) {
            const rows = await ctx.executeCompiled(compiled.sql, compiled.params, options);
            return readCount(rows[0]);
          }
        } catch (err: unknown) {
          if (ctx.isMissingTableError(err)) return 0;
        }
      }

      const where = ctx.mapQuery(table, effectiveQuery, options);
      try {
        const db = ctx.getDrizzleInstance(options) as unknown as {
          select: (sel: unknown) => {
            from: (tbl: unknown) => {
              where: (wh: unknown) => Promise<Array<{ count: number }>>;
            };
          };
        };
        const result = await db.select({ count: drizzleCount() }).from(table).where(where);
        return result[0].count;
      } catch (err: unknown) {
        if (ctx.isMissingTableError(err)) {
          return 0;
        }
        throw err;
      }
    },
    "COUNT_FAILED",
    undefined,
    { skipMeta: options.skipMeta, bypassSafeQuery: options.bypassSafeQuery },
  );
}

// ─── SQL delete / restore pipelines ───
/**
 * Structural contract required by the delete pipeline.
 */
export interface SqlCrudDeleteContext {
  hooks: unknown[];
  getTable(collection: string): Table;
  getColumn(table: unknown, name: string): Column | undefined;
  getDrizzleInstance(options?: BaseQueryOptions): {
    delete: (table: unknown) => { where: (wh: unknown) => Promise<unknown> };
    update: (table: unknown) => {
      set: (s: unknown) => { where: (wh: unknown) => Promise<unknown> };
    };
  };
  mapQuery(table: unknown, query: unknown, options?: unknown): SQL | undefined;
  runHooks(
    stage: "before" | "after",
    operation: string,
    collection: string,
    payload: unknown,
    options?: unknown,
  ): Promise<unknown>;
  wrap<T>(
    operation: () => Promise<T>,
    errorCode: string,
    metricName?: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>>;
  buildSoftDeleteSet(table: unknown, userId?: DatabaseId | null): Record<string, unknown>;
}

/**
 * Builds the soft-delete SET payload with timestamps and optional userId.
 */
export function buildDefaultSoftDeleteSet(
  ctx: Pick<SqlCrudDeleteContext, "getColumn">,
  table: unknown,
  userId?: DatabaseId | null,
): Record<string, unknown> {
  const now = isoDateStringToDate(nowISODateString());
  const set: Record<string, unknown> = { isDeleted: true, updatedAt: now };
  if (ctx.getColumn(table, "deletedAt")) set.deletedAt = now;
  if (ctx.getColumn(table, "deletedBy") && userId != null) set.deletedBy = userId;
  return set;
}

/**
 * Single-record delete execution (soft or permanent).
 */
export async function executeSqlDelete(
  ctx: SqlCrudDeleteContext,
  collection: string,
  id: DatabaseId,
  options: BaseQueryOptions & {
    permanent?: boolean;
    userId?: DatabaseId;
  } = {},
): Promise<DatabaseResult<void>> {
  if (typeof collection !== "string") {
    return {
      success: false,
      message: `Invalid collection: expected string, got ${typeof collection}`,
      error: {
        code: "INVALID_COLLECTION",
        message: "Collection name must be a string",
      },
    };
  }
  if (id === undefined || id === null) {
    return {
      success: false,
      message: `Delete failed: ID is ${id}`,
      error: {
        code: "INVALID_ID",
        message: `Cannot delete from ${collection} with ${id} ID`,
      },
    };
  }
  return ctx.wrap(
    async () => {
      if (ctx.hooks.length > 0)
        await ctx.runHooks("before", "delete", collection, { _id: id }, options);
      const table = ctx.getTable(collection);
      if (!table) throw new Error(`Collection table not found: ${collection}`);
      const idCol = ctx.getColumn(table, "_id") || ctx.getColumn(table, "id");
      if (!idCol) throw new Error("ID column not found");

      const conditions: SQL[] = [eq(idCol as Column, id as string)];
      const tenantCol = ctx.getColumn(table, "tenantId");
      applyTenantFilter(conditions, tenantCol, options);

      const hasIsDeleted = !!ctx.getColumn(table, "isDeleted");
      if (options.permanent || !hasIsDeleted) {
        await ctx
          .getDrizzleInstance(options)
          .delete(table)
          .where(and(...conditions));
      } else {
        await ctx
          .getDrizzleInstance(options)
          .update(table)
          .set(ctx.buildSoftDeleteSet(table, options.userId))
          .where(and(...conditions));
      }
      if (ctx.hooks.length > 0)
        await ctx.runHooks("after", "delete", collection, { _id: id }, options);
    },
    "DELETE_FAILED",
    undefined,
    { ...options, isWrite: true },
  );
}

/**
 * Bulk-delete execution (soft or permanent).
 */
export async function executeSqlDeleteMany<T extends BaseEntity>(
  ctx: SqlCrudDeleteContext,
  collection: string,
  query: QueryFilter<T>,
  options: BaseQueryOptions & {
    permanent?: boolean;
    userId?: DatabaseId;
  } = {},
): Promise<DatabaseResult<{ deletedCount: number }>> {
  return ctx.wrap(
    async () => {
      const table = ctx.getTable(collection);
      if (!table) throw new Error(`Collection table not found: ${collection}`);
      const execWrite = async (builder: { run?: () => Promise<unknown> }) =>
        typeof builder.run === "function" ? builder.run() : builder;

      // A missing filter must not compile to DELETE/UPDATE with no WHERE.
      // mapQuery still adds a tenant predicate when one applies; confirmWipe
      // is the only way to affect every row.
      const whereCondition = ctx.mapQuery(table, query, options);
      const hasIsDeleted = !!ctx.getColumn(table, "isDeleted");
      const db = ctx.getDrizzleInstance(options);
      if (!whereCondition) {
        assertFilteredDelete(false, options.confirmWipe);
        if (options.permanent || !hasIsDeleted) {
          const wiped = await execWrite(db.delete(table) as { run?: () => Promise<unknown> });
          return { deletedCount: rowsAffected(wiped) ?? -1 };
        }
        const wiped = await execWrite(
          db.update(table).set(ctx.buildSoftDeleteSet(table, options.userId)) as {
            run?: () => Promise<unknown>;
          },
        );
        return { deletedCount: rowsAffected(wiped) ?? -1 };
      }
      // 🚀 Single-statement soft/hard delete instead of findMany + N deletes.
      if (options.permanent || !hasIsDeleted) {
        const hardDeleted = await execWrite(
          db.delete(table).where(whereCondition) as { run?: () => Promise<unknown> },
        );
        return { deletedCount: rowsAffected(hardDeleted) ?? -1 };
      }
      const res = await execWrite(
        db
          .update(table)
          .set(ctx.buildSoftDeleteSet(table, options.userId))
          .where(whereCondition) as {
          run?: () => Promise<unknown>;
        },
      );
      const affected = rowsAffected(res) ?? -1;
      return { deletedCount: affected };
    },
    "DELETE_MANY_FAILED",
    undefined,
    { ...options, isWrite: true },
  );
}

/**
 * Record restore execution clearing deletion markers.
 */
export async function executeSqlRestore(
  ctx: SqlCrudDeleteContext,
  collection: string,
  id: DatabaseId,
  options: BaseQueryOptions = {},
): Promise<DatabaseResult<void>> {
  if (id === undefined || id === null) {
    return {
      success: false,
      message: `Restore failed: ID is ${id}`,
      error: {
        code: "INVALID_ID",
        message: `Cannot restore in ${collection} with ${id} ID`,
      },
    };
  }
  return ctx.wrap(
    async () => {
      const table = ctx.getTable(collection);
      const idCol = ctx.getColumn(table, "_id") || ctx.getColumn(table, "id");
      if (!idCol) throw new Error("ID column not found");
      const conditions: SQL[] = [eq(idCol as Column, id as string)];
      applyTenantFilter(conditions, ctx.getColumn(table, "tenantId"), options);
      const restoreSet: Record<string, unknown> = { isDeleted: false, updatedAt: new Date() };
      if (ctx.getColumn(table, "deletedAt")) restoreSet.deletedAt = null;
      if (ctx.getColumn(table, "deletedBy")) restoreSet.deletedBy = null;
      await ctx
        .getDrizzleInstance(options)
        .update(table)
        .set(restoreSet)
        .where(and(...conditions));
    },
    "RESTORE_FAILED",
    undefined,
    { ...options, isWrite: true },
  );
}

// ─── SQL page runner ───
/**
 * Structural contract required by the page runner from the SQL adapter.
 */
export interface SqlPageRunnerContext {
  readonly type: string;
  readonly raw: {
    execute(sql: string, params?: any[]): Promise<any>;
  };
  findMany<T extends BaseEntity>(
    collection: string,
    query?: QueryFilter<T>,
    options?: FindOptions<T>,
  ): Promise<DatabaseResult<T[]>>;
  count<T extends BaseEntity>(
    collection: string,
    query?: QueryFilter<T>,
    options?: CountOptions,
  ): Promise<DatabaseResult<number>>;
}

/**
 * Normalize raw.execute / driver rows into a non-negative integer estimate.
 */
export function extractEstimateNumber(rows: unknown, field: string): number | null {
  if (rows == null) return null;
  let row: any;
  if (Array.isArray(rows)) {
    row = rows[0];
  } else if (typeof rows === "object" && rows !== null && "rows" in (rows as object)) {
    row = (rows as any).rows?.[0];
  } else if (typeof rows === "object") {
    row = rows;
  }
  if (!row) return null;
  const raw = row[field] ?? row[0];
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

/**
 * Fast table row estimation via engine metadata.
 */
export async function estimateSqlTableRows(
  ctx: SqlPageRunnerContext,
  table: any,
  _collection: string,
): Promise<number | null> {
  const tableName = getTableName(table);
  if (!tableName) return null;

  try {
    const dbType = (ctx.type || "").toLowerCase();

    if (dbType === "postgresql" || dbType === "postgres") {
      // pg_class.reltuples — planner estimate; free vs sequential COUNT(*)
      const rows = await ctx.raw.execute(
        `SELECT GREATEST(reltuples::bigint, 0) AS n FROM pg_class WHERE relname = $1 LIMIT 1`,
        [tableName],
      );
      return extractEstimateNumber(rows, "n");
    }

    if (dbType === "mariadb") {
      const rows = await ctx.raw.execute(
        `SELECT TABLE_ROWS AS n FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
        [tableName],
      );
      return extractEstimateNumber(rows, "n");
    }

    if (dbType === "sqlite") {
      // sqlite_stat1 after ANALYZE; if missing, exact COUNT is already sub-ms
      const rows = await ctx.raw.execute(
        `SELECT SUM(CAST(substr(stat, 1, instr(stat || ' ', ' ') - 1) AS INTEGER)) AS n
         FROM sqlite_stat1 WHERE tbl = ?`,
        [tableName],
      );
      const n = extractEstimateNumber(rows, "n");
      if (n === null || n === 0) return null;
      return n;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Executes a paginated query on a collection table with optional total count.
 */
export async function executeSqlFindPage<T extends BaseEntity>(
  ctx: SqlPageRunnerContext,
  collection: string,
  query: QueryFilter<T> = {},
  options: FindPageOptions<T> = {},
): Promise<DatabaseResult<FindPageResult<T>>> {
  const pageSize = options.limit && options.limit > 0 ? options.limit : DEFAULT_PAGE_SIZE;
  // Keyset-stable ordering: append the _id tiebreaker in the same direction
  // as the primary sort (matches mergeKeysetFilter's compound (field, _id)
  // cursor).
  const sortOpt = withIdTiebreaker(
    options.sort ?? defaultPageSortOption(),
  ) as FindOptions<T>["sort"];
  const resolvedSort = resolvePageSort(sortOpt);
  const cursor = decodePageCursor(options.cursor);
  const pageQuery = cursor
    ? (mergeKeysetFilter(query as Record<string, unknown>, cursor) as QueryFilter<T>)
    : query;

  const fetchOpts: FindOptions<T> = {
    ...options,
    sort: sortOpt,
    limit: pageSize + 1,
    offset: cursor ? 0 : options.offset,
  };

  const totalMode = options.total ?? "none";
  // Parallel: page fetch + optional total
  const countPromise =
    totalMode !== "none"
      ? ctx.count(collection, query, {
          tenantId: options.tenantId,
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
          bypassSafeQuery: options.bypassSafeQuery,
          skipMeta: true,
          mode: totalMode,
        })
      : null;

  const [rowsRes, countRes] = await Promise.all([
    ctx.findMany<T>(collection, pageQuery, fetchOpts),
    countPromise ?? Promise.resolve(null),
  ]);

  if (!rowsRes.success) {
    return {
      success: false,
      message: rowsRes.message,
      error: rowsRes.error,
    };
  }

  let totalMeta: { total: number; estimated: boolean } | undefined;
  if (countRes && countRes.success && typeof countRes.data === "number") {
    totalMeta = {
      total: countRes.data,
      estimated: shouldUseEstimateCount(query, {
        mode: totalMode === "none" ? "auto" : totalMode,
        tenantId: options.tenantId,
        includeDeleted: options.includeDeleted,
      }),
    };
  }

  return {
    success: true,
    data: buildFindPageResult(rowsRes.data ?? [], pageSize, totalMeta, resolvedSort),
  };
}
