/**
 * @file src/databases/postgresql/adapter-core.ts
 * @description
 * Core functionality for PostgreSQL database adapter.
 *
 * Responsibilities include:
 * - Establishing connection to PostgreSQL using postgres.js.
 * - Implementing PostgreSQL-specific CRUD hooks and table provisioning.
 *
 * ### Features:
 * - connection pooling and health checks
 * - native postgres JSONB querying
 * - optimized single-statement atomic increment
 * - PgBouncer compatibility (DATABASE_PREPARE flag)
 * - read replica support
 * - per-tenant connection pooling for enterprise isolation
 * - shallow JSONB merge on partial updates (`jsonb || jsonb` — a PATCH keeps
 *   every field it does not mention, matching MongoDB's per-field `$set`)
 * - declared field renames and exact decimal/bigint/calendarDay/bytes SQL types
 */

import { logger } from "@src/utils/logger";
import { getHardwareProfile } from "@utils/hardware-profile";
import { PROFILE_WRITE_ENABLED, profileMark } from "@utils/write-profiler";
import {
  SqlAdapterCore,
  MAX_LAZY_INDEXES,
  RESERVED_DYNAMIC_COLUMNS,
  SAFE_SQL_FIELD_RE,
  collectRowColumnUnion,
  stripUndefinedEntries,
  type ListIndexRequest,
  type RawFindResult,
  type RawPointWireStreamResult,
  type RawListWireStreamResult,
  type SqlModelSchemaInput,
} from "../core/sql-adapter-core";
import { POSTGRES_DIALECT, type SqlDialect } from "../core/sql-query-builder";
import { executeSqlAtomicIncrement } from "../core/sql-write";
import {
  buildDynamicColumnAdditions,
  buildJsonDataReadSql,
  buildMultiRowValuesSql,
  buildPostgresJsonPath,
  buildPublishedListIndexDdl,
  jsonPathSegments,
  quoteSqlIdentifierList,
} from "@databases/shared/sql-adapter-helpers";
import { isDefaultListSort } from "../core/page-utils";
import { PostgresWireStreamEngine } from "./postgresql-wire-stream";
import { parseJsonDataBlob } from "../core/query-primitives";
import type {
  BaseEntity,
  BaseQueryOptions,
  ConnectionPoolOptions,
  ConnectionPoolStats,
  DatabaseCapabilities,
  DatabaseResult,
  DatabaseId,
  DatabaseTransaction,
  EntityCreate,
  IDBAdapter,
  SchemaData,
} from "../db-interface";
import { provisionPostgresTable } from "./schema-sync";
import {
  bindPgParam,
  executePostgresBatchUpdateValues,
  executePostgresSingleUpdate,
  resolvePgColumnTypePlan,
  resolveUpdateProjection,
  type PgColumnTypePlan,
  type PostgresUpdateContext,
} from "./update-templates";
import { getPostgresTenantPool, setPostgresTenantPool } from "./tenant-pool";
import { eq, getTableName, type Column, type Table } from "drizzle-orm";
// Namespace import on purpose: the whole module is exposed as `adapter.schema` (public surface).
// Not dead — removing it breaks adapter construction (verified 2026-09-27).
import * as schema from "./schema";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { sql as drizzleSql, type SQL } from "drizzle-orm";
import {
  pgTable,
  varchar,
  jsonb,
  timestamp,
  boolean,
  integer,
  type PgColumnBuilderBase,
} from "drizzle-orm/pg-core";
import {
  assertSafeSqlIdentifier,
  buildRawTenantClause,
  convertArrayDatesToISO,
  convertDatesToISO,
  registerTableSchema,
} from "../core/relational-utils";
import { generateUUID } from "@src/utils/native-utils";
import { TenantPoolManager } from "../core/tenant-pool-manager";
import { getRequestDbAdapter } from "../tenant-adapter";
import { PG_STATEMENT_WARMUP_ENV } from "./statement-warmup";

import {
  PG_TEXT_DATE_TYPES,
  pgConnectionParameters,
  pgIdleTimeout,
  pgPrepareEnabled,
  pgSafeIndexName,
} from "./postgres-utils";
import {
  PG19_MAJOR_VERSION,
  PG_MIN_SUPPORTED_MAJOR_VERSION,
  PG_MIN_SUPPORTED_VERSION_NUM,
  buildWaitForLsnSql,
  isValidPgLsn,
  parsePgMajorVersion,
} from "./pg19-features";
export { PG_TEXT_DATE_TYPES, pgConnectionParameters, pgIdleTimeout, pgSafeIndexName };

export const PG_CACHE_INVALIDATION_CHANNEL = "svelty_cache_invalidation";
const MAX_PG_NOTIFY_PAYLOAD_BYTES = 7500;

type PostgresClient = ReturnType<typeof postgres>;
type PostgresUnsafeParams = postgres.ParameterOrJSON<never>[];
type PostgresUnsafeClient = {
  unsafe(
    query: string,
    parameters?: PostgresUnsafeParams,
    options?: { prepare?: boolean },
  ): Promise<postgres.RowList<postgres.Row[]>>;
};
type PostgresClientOptions = postgres.Options<Record<string, postgres.PostgresType>>;

interface PostgresConnectionConfigObject extends ConnectionPoolOptions {
  host?: string;
  DB_HOST?: string;
  port?: number | string;
  DB_PORT?: number | string;
  user?: string;
  DB_USER?: string;
  password?: string;
  DB_PASSWORD?: string;
  database?: string;
  DB_NAME?: string;
  max?: number | string;
  connect_timeout?: number | string;
  ssl?: boolean | "require" | "allow" | "prefer" | "verify-full" | Record<string, unknown>;
  prepare?: boolean | string;
  idle_timeout?: number | string;
  max_lifetime?: number | string;
  connection?: Record<string, unknown>;
  synchronous_commit?: string;
  work_mem?: string;
}

/**
 * Map libpq `sslmode` query values to postgres.js `ssl` options without
 * silently downgrading `verify-full` / `verify-ca` to plaintext TCP.
 */
export function resolvePostgresSslMode(
  sslmode: string | null | undefined,
): boolean | "require" | "allow" | "prefer" | "verify-full" {
  const mode = (sslmode ?? "").trim().toLowerCase();
  if (!mode || mode === "disable" || mode === "false" || mode === "0") return false;
  if (mode === "verify-full" || mode === "verify-ca" || mode === "true" || mode === "1") {
    return "verify-full";
  }
  if (mode === "require" || mode === "prefer" || mode === "allow") {
    return mode;
  }
  return "verify-full";
}

export abstract class PostgresAdapterCore extends SqlAdapterCore {
  public type = "postgresql";
  public capabilities: DatabaseCapabilities = {
    supportsTransactions: true,
    supportsIndexing: true,
    supportsFullTextSearch: true,
    // The documented pipeline subset runs through `core/aggregation.ts`;
    // stages SQL cannot express fail closed with `NOT_SUPPORTED`.
    supportsAggregation: true,
    supportsStreaming: true,
    supportsPartitioning: true,
    supportsNativeJson: true,
    supportsReturning: true,
    supportsWriteCoalescing: true,
    supportsPreparedStatementWarmup: true,
    supportsWireStreaming: true,
    supportsVectorSearch: false,
    maxBatchSize: 1000,
    maxQueryComplexity: 100,
  };

  public sql: ReturnType<typeof postgres> | null = null;
  public get db(): PostgresJsDatabase<typeof schema> {
    if (!this._db) {
      throw new Error(
        `[PostgreSQLAdapter] Database not connected (state: ${this.connected ? "connected" : "idle"})`,
      );
    }
    return this._db;
  }

  public static resolveUpdateProjection(
    table: unknown,
    fields: string[],
    getColumn: (t: unknown, name: string) => { name: string } | undefined,
  ): string[] {
    return resolveUpdateProjection(table, fields, getColumn);
  }

  protected _db: PostgresJsDatabase<typeof schema> | null = null;
  protected _readDb: PostgresJsDatabase<typeof schema> | null = null;
  private replicaSqls = new Map<string, ReturnType<typeof postgres>>();
  private allReplicaSqls: ReturnType<typeof postgres>[] = [];
  private _pgListenHandle: { unlisten?: () => Promise<void> } | null = null;
  protected _rawConnectionConfig?: { finalConnection: string; options: PostgresClientOptions };
  /** Numeric PostgreSQL `server_version_num` captured at connect (e.g. `190000` for PG 19.0). */
  protected _serverVersionNum = 0;

  /** Numeric PostgreSQL server version (`server_version_num`, 0 if undetected). */
  public get serverVersionNum(): number {
    return this._serverVersionNum;
  }

  /** PostgreSQL major version (e.g. `19` for 19.0, `18` for 18.7, `0` if undetected). */
  public get pgMajorVersion(): number {
    return parsePgMajorVersion(this._serverVersionNum);
  }

  /** True when connected to PostgreSQL 19+ (native REPACK, WAIT FOR LSN). */
  public get supportsPg19Features(): boolean {
    return this.pgMajorVersion >= PG19_MAJOR_VERSION;
  }

  /** True when this adapter was wired as a read replica by `ReplicaRouterAdapter`. */
  private _isReadReplica = false;

  /**
   * Marks this adapter as a read-replica target so standby-only commands
   * (`WAIT FOR LSN`) may execute on its own connection instead of being
   * rejected as the primary writer pool.
   */
  public markAsReadReplica(): void {
    this._isReadReplica = true;
  }

  public get isReadReplica(): boolean {
    return this._isReadReplica;
  }

  // --------------------------------------------------------------------------
  // Per-Tenant Connection Pools
  // --------------------------------------------------------------------------

  /** Tenant → dedicated postgres.js pool, in-flight counters and LRU state. */
  private _tenantPools = new TenantPoolManager<ReturnType<typeof postgres>>({
    label: "PostgreSQLAdapter",
    closePool: (pool) => pool.end(),
    closedAllMessage: "Closed all per-tenant connection pools",
  });

  /** Active tenant for the current async request context (ALS), never process-wide mutable state. */
  public get currentTenantId(): string | null {
    return (getRequestDbAdapter()?.boundTenantId as string | undefined) ?? null;
  }

  protected _transactionModule?: import("./transaction-module").TransactionModule;

  // --------------------------------------------------------------------------
  // Abstract hook implementations
  // --------------------------------------------------------------------------

  /** postgres.js binds timestamptz as ISO text — skip ISO→Date→ISO. */
  public get persistTimestampsAsDate(): boolean {
    return false;
  }

  /** PostgreSQL supports RETURNING on INSERT and UPDATE. */
  public get insertReturnsRows(): boolean {
    return true;
  }

  public get updateReturnsRows(): boolean {
    return true;
  }

  /**
   * Tx-scoped postgres.js instance when inside a transaction started by the
   * PG TransactionModule (which stashes the begin()-scoped instance on
   * `transaction.sql`). Falls back to reading it off the drizzle tx session.
   * Returns null when the transaction carries no raw handle (callers then
   * defer to the Drizzle path, preserving rollback semantics).
   */
  protected getTxnSql(options: BaseQueryOptions): PostgresClient | null {
    return this.extractTransactionRawHandle<PostgresClient>(options, "sql");
  }

  protected _insertTemplateCache = new Map<
    string,
    {
      synthCols: string[];
      sqlText: string;
      unnestSqlText: string;
      isJsonMap: boolean[];
    }
  >();

  /** Per-table column type plans (physical name, safe identifier, JSON flag, cast). */
  private _columnTypePlanCache = new Map<object, Map<string, PgColumnTypePlan>>();

  protected getColumnTypePlan(table: unknown, col: string): PgColumnTypePlan {
    const tableObj = table as object;
    let perCol = this._columnTypePlanCache.get(tableObj);
    if (!perCol) {
      perCol = new Map();
      this._columnTypePlanCache.set(tableObj, perCol);
    }
    let plan = perCol.get(col);
    if (!plan) {
      plan = resolvePgColumnTypePlan(this.getColumn(table, col), col);
      perCol.set(col, plan);
    }
    return plan;
  }

  private _insertManyTemplateCache = new Map<
    string,
    {
      colList: string;
      safeTable: string;
      unnestSqlText: string;
      keys: string[];
      isJsonMap: boolean[];
    }
  >();

  private _getInsertManyTemplate(
    table: unknown,
    tableName: string,
    cols: string[],
    skipReturning: boolean,
  ) {
    const key = `${tableName}:${cols.join(",")}:${skipReturning ? "s" : "r"}`;
    const hit = this._insertManyTemplateCache.get(key);
    if (hit) return hit;

    const colMeta = cols.map((c) => ({ key: c, ...this.getColumnTypePlan(table, c) }));
    const colList = quoteSqlIdentifierList(colMeta.map((m) => m.safeCol));
    const safeTable = assertSafeSqlIdentifier(tableName, "table");

    const unnestPlaceholders = colMeta.map((_, i) => `$${i + 1}::text[]`).join(", ");
    const selectCols = colMeta
      .map((m, i) => (m.pgType === "text" ? `u.c${i}` : `u.c${i}::${m.pgType}`))
      .join(", ");
    const uAliasCols = colMeta.map((_, i) => `c${i}`).join(", ");
    const unnestSqlText = `INSERT INTO "${safeTable}" (${colList}) SELECT ${selectCols} FROM UNNEST(${unnestPlaceholders}) AS u(${uAliasCols})${skipReturning ? "" : " RETURNING *"}`;

    const tpl = {
      colList,
      safeTable,
      unnestSqlText,
      keys: colMeta.map((m) => m.key),
      isJsonMap: colMeta.map((m) => m.isJson),
    };
    this.evictIfFull(this._insertManyTemplateCache);
    this._insertManyTemplateCache.set(key, tpl);
    return tpl;
  }

  private _getInsertTemplate(
    table: unknown,
    tableName: string,
    synthesized: Record<string, unknown>,
  ) {
    const synthCols = Object.keys(synthesized);
    const key = `${tableName}:${synthCols.join(",")}`;
    let tpl = this._insertTemplateCache.get(key);
    if (!tpl) {
      const safeTableName = assertSafeSqlIdentifier(tableName, "table");
      const plans = synthCols.map((c) => this.getColumnTypePlan(table, c));
      const isJsonMap = plans.map((p) => p.isJson);
      const colList = quoteSqlIdentifierList(plans.map((p) => p.safeCol));
      const placeholders = plans.map((p, i) => (p.isJson ? `$${i + 1}::jsonb` : `$${i + 1}`));
      const unnestPlaceholders = synthCols.map((_, i) => `$${i + 1}::text[]`).join(", ");
      const selectCols = plans
        .map((p, i) => (p.pgType === "text" ? `u.c${i}` : `u.c${i}::${p.pgType}`))
        .join(", ");
      const uAliasCols = synthCols.map((_, i) => `c${i}`).join(", ");
      const sqlText = `INSERT INTO "${safeTableName}" (${colList}) VALUES (${placeholders.join(", ")})`;
      const unnestSqlText = `INSERT INTO "${safeTableName}" (${colList}) SELECT ${selectCols} FROM UNNEST(${unnestPlaceholders}) AS u(${uAliasCols})`;
      tpl = { synthCols, sqlText, unnestSqlText, isJsonMap };
      this.evictIfFull(this._insertTemplateCache);
      this._insertTemplateCache.set(key, tpl);
    }
    return tpl;
  }

  /**
   * Clear all cached prepared statements and templates (call after any DDL
   * that changes table shape: createModel, clearDatabase, migrations).
   */
  public override clearStatementCaches(): void {
    super.clearStatementCaches();
    this._insertTemplateCache.clear();
    this._insertManyTemplateCache.clear();
    this._columnTypePlanCache.clear();
    this._rawBulkUpdateTemplateCache.clear();
    this._updateValuesTemplateCache.clear();
    this._updateTemplateCache.clear();
  }

  protected override async rawInsertReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    values: Record<string, unknown>,
    options: BaseQueryOptions,
  ): Promise<T | null> {
    const txnSql = this.getTxnSql(options);
    if (options?.transaction && !txnSql) return null;
    const exec = txnSql ?? this.sql!;
    try {
      const tableName = getTableName(table as Table);
      const valuesCols = Object.keys(values);
      if (valuesCols.length === 0) return null;

      let synthesized: Record<string, unknown>;
      try {
        synthesized = this.synthesizeInsertRow(table, values);
      } catch {
        return null;
      }

      const tpl = this._getInsertTemplate(table, tableName, synthesized);
      const numCols = tpl.synthCols.length;
      const boundValues: unknown[] = Array.from({ length: numCols });
      for (let i = 0; i < numCols; i++) {
        boundValues[i] = bindPgParam(synthesized[tpl.synthCols[i]], tpl.isJsonMap[i]);
      }

      // 🔬 Parity with the SQLite adapter's `db:ins:stmt`: one mark per statement, so
      // statement *counts* (N = Σ db:*:stmt ÷ ns:persist) and per-statement latency are
      // comparable across engines. On PostgreSQL this span additionally contains pool
      // acquisition + the TCP round trip, which SQLite's in-process call has no
      // equivalent of — that difference is exactly what the engine comparison measures.
      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
      await exec.unsafe(tpl.sqlText, boundValues as PostgresUnsafeParams, { prepare: true });
      mStmt?.();
      if (options?.skipReturning === true) {
        return synthesized as unknown as T;
      }
      return convertDatesToISO(synthesized, {
        ...this.convertDatesOptions,
        table: collection,
        inPlace: true,
      }) as unknown as T;
    } catch (err: unknown) {
      // Unique violations must not fall through to a second Drizzle INSERT.
      if ((err as { code?: string } | null)?.code === "23505") throw err;
      return null;
    }
  }

  /**
   * Phase 2 statement coalescing gate: concurrent single-row inserts for the
   * same collection coalesce into one UNNEST multi-row statement.
   * On by default — measured +12–18% create throughput at 8 workers on the
   * 100k-doc harness. `SVELTY_WRITE_COALESCING=0` restores pipelined
   * single-row inserts. A size-1 wave does not block the next wave.
   */
  protected override get insertCoalescingEnabled(): boolean {
    return process.env.SVELTY_WRITE_COALESCING !== "0";
  }

  /**
   * Fast multi-row raw INSERT for PostgreSQL:
   * Batches multiple synthesized rows into a single parameterized UNNEST query
   * with stable SQL text, hitting the postgres.js prepared statement cache.
   */
  protected override async rawInsertManyReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    batchValues: Record<string, unknown>[],
    options: BaseQueryOptions,
  ): Promise<T[] | null> {
    const txnSql = this.getTxnSql(options);
    if (options?.transaction && !txnSql) return null;
    const exec = txnSql ?? this.sql!;
    try {
      const len = batchValues.length;
      if (len === 0) return [];
      const tableName = getTableName(table as Table);

      const synthesizedRows: Record<string, unknown>[] = [];
      for (let i = 0; i < len; i++) {
        try {
          synthesizedRows.push(this.synthesizeInsertRow(table, batchValues[i]));
        } catch {
          return null;
        }
      }

      const tpl = this._getInsertTemplate(table, tableName, synthesizedRows[0]);
      const numCols = tpl.synthCols.length;

      const colArrays: unknown[][] = tpl.synthCols.map(() => Array.from({ length: len }));
      for (let r = 0; r < len; r++) {
        const row = synthesizedRows[r];
        for (let c = 0; c < numCols; c++) {
          const colName = tpl.synthCols[c];
          const val = bindPgParam(row[colName], tpl.isJsonMap[c]);
          colArrays[c][r] = val === null || val === undefined ? null : String(val);
        }
      }

      // 🔬 Parity with the single-row `db:ins:stmt` — one mark per statement.
      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
      await exec.unsafe(tpl.unnestSqlText, colArrays as PostgresUnsafeParams, { prepare: true });
      mStmt?.();

      return convertArrayDatesToISO(synthesizedRows, {
        ...this.convertDatesOptions,
        table: collection,
        inPlace: true,
      }) as unknown as T[];
    } catch (err) {
      logger.debug(`[PostgreSQL] rawInsertManyReturning error for ${collection}:`, err);
      return null;
    }
  }

  /**
   * Multi-row UPDATE…FROM (VALUES …) fast path (statement coalescing).
   * One pre-compiled template per size bucket (2/4/8/16) keeps the SQL text
   * stable for the prepared-statement cache while giving the planner an exact
   * row count (the UNNEST function scan's unknown cardinality made the planner
   * pick worse joins — the measured −14% regression). Partial buckets pad with
   * sentinel rows (impossible UUIDv7 — never matches, never writes).
   *
   * All rows in the batch share one column signature and the tenant shape
   * (guaranteed by the coalescer's group key). Returns null to decline — the
   * caller replays every row through its single-statement path.
   */
  protected _updateValuesTemplateCache = new Map<
    string,
    Array<{ size: number; sqlText: string }>
  >();
  protected _updateTemplateCache = new Map<
    string,
    {
      columns: string[];
      isJsonMap: boolean[];
      sqlWithReturning: string;
      sqlSkipReturning: string;
    }
  >();

  private _rawBulkUpdateTemplateCache = new Map<
    string,
    {
      physCols: Array<{ col: string; isJson: boolean }>;
      dataCol: boolean;
      rawSql: string;
    }
  >();

  /** Lazily-built, reused update context (P3) — `sql` stays fresh via getter. */
  private _pgUpdateContext?: PostgresUpdateContext;

  private _getUpdateContext(): PostgresUpdateContext {
    if (!this._pgUpdateContext) {
      const readSql = () => this.sql;
      this._pgUpdateContext = {
        get sql() {
          return readSql();
        },
        getColumn: (t, n) => this.getColumn(t, n),
        getColumnTypePlan: (t, c) => this.getColumnTypePlan(t, c),
        getTxnSql: (o) => this.getTxnSql(o),
        convertDatesOptions: this.convertDatesOptions,
        updateValuesTemplateCache: this._updateValuesTemplateCache,
        updateTemplateCache: this._updateTemplateCache,
      };
    }
    return this._pgUpdateContext;
  }

  protected override async rawUpdateManyReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    batch: Array<{ id: DatabaseId; values: Record<string, unknown>; options: BaseQueryOptions }>,
  ): Promise<T[] | null> {
    return executePostgresBatchUpdateValues(this._getUpdateContext(), table, collection, batch);
  }

  protected override async rawUpdateReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    values: Record<string, unknown>,
    idCol: Column | { name: string } | undefined,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<RawFindResult<T>> {
    return executePostgresSingleUpdate(
      this._getUpdateContext(),
      table,
      collection,
      values,
      idCol,
      id,
      options,
    );
  }

  // --------------------------------------------------------------------------
  // Raw findById fast path (PostgreSQL prepared statement)
  // --------------------------------------------------------------------------

  /**
   * Read the JSON `data` column of one row. PostgreSQL merges patches inside the
   * UPDATE (`jsonb || jsonb`), so this is only reached when the raw UPDATE could
   * not run — an unsupported transaction handle, or a SQL error — and the Drizzle
   * fallback would otherwise `SET "data" = <patch>`. Keeping the fallback a merge
   * means no path can silently replace the blob.
   */
  public override async readJsonDataColumn(
    table: unknown,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<Record<string, unknown> | null> {
    const txnSql = this.getTxnSql(options);
    if (options?.transaction && !txnSql) return null;
    const exec = txnSql ?? this.sql;
    if (!exec) return null;
    try {
      const tableName = getTableName(table as Table);
      const idColName = this.getIdColumn(table)?.name ?? "_id";
      const tenantClause = buildRawTenantClause(options, "postgres", { paramIndex: 2 });
      // 🛡️ Append the clause verbatim: it is "" for no tenant, `AND "tenantId" = $2`
      // for a real tenant, and `AND "tenantId" IS NULL` (empty params) for the
      // canonical global scope. The old `hasTenant` flag treated IS NULL as `= $2`,
      // producing a missing $2 and silently returning null for global-scope rows.
      const sqlText = buildJsonDataReadSql({
        tableName: assertSafeSqlIdentifier(tableName, "table"),
        idColumn: assertSafeSqlIdentifier(idColName, "column"),
        quote: '"',
        idPlaceholder: POSTGRES_DIALECT.bindAt(0),
        tenantSql: tenantClause.sql,
      });
      const params = [String(id), ...tenantClause.params];
      const rows = await exec.unsafe(sqlText, params as PostgresUnsafeParams, { prepare: true });
      return parseJsonDataBlob(Array.isArray(rows) && rows.length > 0 ? rows[0]?.data : null);
    } catch {
      return null;
    }
  }

  protected override async rawExec<R = Record<string, unknown>>(
    sqlText: string,
    params: readonly unknown[],
    options?: BaseQueryOptions,
  ): Promise<R[] | null> {
    const txnSql = options ? this.getTxnSql(options) : null;
    if (options?.transaction && !txnSql) return null;
    const exec = txnSql ?? this.sql;
    if (!exec) return null;
    const rows = await exec.unsafe(sqlText, [...params] as PostgresUnsafeParams, { prepare: true });
    return Array.isArray(rows) ? (rows as unknown as R[]) : [];
  }

  /** Cache for Direct-to-Wire SQL JSON statements (2027 architecture). */
  /** Engine for Direct-to-Wire SQL JSON stream queries. */
  private _wireStreamEngine = new PostgresWireStreamEngine();

  /**
   * Direct-to-Wire point stream optimization for PostgreSQL (2027 architecture):
   * Generates { success: true, data: { ... } } directly inside PostgreSQL
   * via jsonb_build_object, completely bypassing V8 JS object hydration and JSON.stringify.
   */
  public override async rawFindPointWireStream(
    table: unknown,
    _collection: string,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<RawPointWireStreamResult> {
    const txnSql = this.getTxnSql(options);
    if (options?.transaction && !txnSql) return { kind: "declined" };
    const exec = txnSql ?? this.sql!;
    return this._wireStreamEngine.findPointWireStream(
      this,
      exec as unknown as {
        unsafe(
          sqlText: string,
          params: unknown[],
          opts?: { prepare?: boolean },
        ): Promise<unknown[]>;
      },
      table as object,
      getTableName(table as Table),
      id,
      options,
    );
  }

  /**
   * Raw list direct-to-wire streaming for PostgreSQL (2027 architecture).
   * Aggregates rows directly in the PostgreSQL engine using jsonb_agg,
   * completely bypassing V8 object allocation and JSON.stringify.
   */
  protected override async rawFindListWireStream(
    table: unknown,
    _collection: string,
    options: BaseQueryOptions & {
      limit?: number;
      offset?: number;
      requirePublished?: boolean;
      sortField?: string;
      sortDirection?: "asc" | "desc";
      fields?: string[];
    },
  ): Promise<RawListWireStreamResult> {
    const txnSql = this.getTxnSql(options);
    if (options?.transaction && !txnSql) return { kind: "declined" };
    const tableName = getTableName(table as Table);
    // A publication-clamped list sorted by a physical column cannot use the
    // `(tenantId, status, <col>, _id)` composite: `status IN ('publish',
    // 'published')` breaks the index order, so the planner falls back to
    // `views_idx` + Incremental Sort and scans every published row. Schedule a
    // partial index whose predicate IS the clamp, ordered by the requested sort.
    // Without a tenant equality `(tenantId, ...)` is unusable, so the index omits
    // that prefix exactly like the compiled query does.
    if (
      !options?.transaction &&
      options?.requirePublished === true &&
      options.sortField &&
      this.getColumn(table, options.sortField)
    ) {
      const tenantClause = buildRawTenantClause(options, "postgres", { paramIndex: 1 });
      this.schedulePublishedListIndex(
        tableName,
        options.sortField,
        options.sortDirection === "asc" ? "asc" : "desc",
        tenantClause.params.length > 0,
        !!this.getColumn(table, "isDeleted"),
      );
    }
    const exec = txnSql ?? this.sql!;
    return this._wireStreamEngine.findListWireStream(
      this,
      exec as unknown as {
        unsafe(
          sqlText: string,
          params: unknown[],
          opts?: { prepare?: boolean },
        ): Promise<unknown[]>;
      },
      table as object,
      tableName,
      options,
    );
  }

  /**
   * Raw heterogeneous bulk UPDATE for PostgreSQL — one prepared statement
   * instead of N per-row UPDATEs (BatchModule.bulkUpdate's transactional
   * fallback loop, which also errored on blob-field payloads: Drizzle .set()
   * rejects keys that live in the jsonb `data` column).
   *
   * Builds `SET "col" = CASE "_id" WHEN $n THEN $n … ELSE "col" END` for
   * varying columns (rows omitting a column fall through to ELSE), plain
   * `"constCol" = $n` for columns every row sets to the same value
   * (updatedAt, tenantId), and `WHERE "_id" IN ($n, …)` + tenant clause.
   *
   * Values come from prepareUpdateValues (same semantics as crud.update);
   * binding mirrors rawUpdateReturning (bindPgParam: Date→ISO, data→jsonb
   * string, objects→JSON text). Chunks run inside exec.begin() so a batch
   * is all-or-nothing; returns null on any failure (nothing committed).
   */
  public override async rawBulkUpdate(
    table: unknown,
    _collection: string,
    updates: Array<{
      id: DatabaseId;
      data: Partial<Record<string, unknown>>;
    }>,
    now: Date,
    options: BaseQueryOptions,
  ): Promise<{ modifiedCount: number } | null> {
    const txnSql = this.getTxnSql(options);
    if (options?.transaction && !txnSql) return null;
    const exec = txnSql ?? this.sql!;
    let tableName = "unknown";
    try {
      const batch = this.prepareBulkUpdateBatch(table, updates, now, options);
      if (!batch) return null;
      tableName = batch.tableName;
      const { idColName, prepared, jsonPatches, setCols } = batch;

      const hasTenant =
        options?.tenantId !== undefined &&
        options.tenantId !== null &&
        options.tenantId !== "global";

      const tpl = this._getRawBulkUpdateTemplate(table, tableName, idColName, setCols, hasTenant);

      const maxRowsPerChunk = 500;
      let modifiedCount = 0;

      const runChunks = async (db: PostgresUnsafeClient) => {
        for (let start = 0; start < prepared.length; start += maxRowsPerChunk) {
          const chunk = prepared.slice(start, start + maxRowsPerChunk);
          const chunkIds = updates.slice(start, start + maxRowsPerChunk).map((u) => String(u.id));

          const boundParams: unknown[] = [chunkIds];

          for (const m of tpl.physCols) {
            const vals: unknown[] = Array.from({ length: chunk.length });
            const pres: string[] = Array.from({ length: chunk.length });
            for (let r = 0; r < chunk.length; r++) {
              const row = chunk[r];
              if (Object.hasOwn(row, m.col)) {
                pres[r] = "1";
                vals[r] = bindPgParam(row[m.col], m.isJson);
              } else {
                pres[r] = "0";
                vals[r] = null;
              }
            }
            boundParams.push(vals, pres);
          }

          if (tpl.dataCol) {
            const dataVals: unknown[] = Array.from({ length: chunk.length });
            const dataModes: string[] = Array.from({ length: chunk.length });
            for (let r = 0; r < chunk.length; r++) {
              const row = chunk[r];
              if (jsonPatches[start + r] !== undefined) {
                dataModes[r] = "patch";
                dataVals[r] = bindPgParam(row.data, true);
              } else if (Object.hasOwn(row, "data")) {
                dataModes[r] = "set";
                dataVals[r] = bindPgParam(row.data, true);
              } else {
                dataModes[r] = "keep";
                dataVals[r] = null;
              }
            }
            boundParams.push(dataVals, dataModes);
          }

          if (hasTenant) {
            boundParams.push(String(options.tenantId));
          }

          const res = await db.unsafe(tpl.rawSql, boundParams as PostgresUnsafeParams, {
            prepare: true,
          });
          modifiedCount += Number((res as { count?: number } | undefined)?.count ?? 0);
        }
      };

      if (options?.transaction || txnSql) {
        await runChunks(exec);
      } else {
        await exec.begin(async (tx) => {
          await runChunks(tx as unknown as PostgresUnsafeClient);
        });
      }

      return { modifiedCount };
    } catch (err) {
      logger.debug(`[PostgreSQL] rawBulkUpdate error for ${tableName}:`, err);
      return null;
    }
  }

  /**
   * Build + cache the constant UNNEST UPDATE statement for a (table, id column,
   * column set, tenant shape). The SQL text stays stable for the prepared-statement
   * cache; only the per-chunk binding arrays change between calls.
   */
  private _getRawBulkUpdateTemplate(
    table: unknown,
    tableName: string,
    idColName: string,
    setCols: string[],
    hasTenant: boolean,
  ) {
    const key = `${tableName}:${idColName}:${hasTenant ? "t" : "o"}:${setCols.join(",")}`;
    const hit = this._rawBulkUpdateTemplateCache.get(key);
    if (hit) return hit;

    const colMeta = setCols.map((col) => ({ col, ...this.getColumnTypePlan(table, col) }));
    const physCols = colMeta.filter((m) => m.physName !== "data");
    const dataCol = colMeta.find((m) => m.physName === "data");

    const safeTableName = assertSafeSqlIdentifier(tableName, "table");
    const safeIdCol = assertSafeSqlIdentifier(idColName, "column");

    const unnestPlaceholders: string[] = ["$1::text[]"];
    const vAliases: string[] = ["_unnest_id"];
    let paramCount = 1;
    const setClauses: string[] = [];

    for (let i = 0; i < physCols.length; i++) {
      const m = physCols[i];
      paramCount += 2;
      unnestPlaceholders.push(`$${paramCount - 1}::text[]`, `$${paramCount}::text[]`);
      const valAlias = `c${i}_val`;
      const presAlias = `c${i}_pres`;
      vAliases.push(valAlias, presAlias);
      const cast = m.pgType === "text" ? `v."${valAlias}"` : `v."${valAlias}"::${m.pgType}`;
      setClauses.push(
        `"${m.safeCol}" = CASE WHEN v."${presAlias}" = '1' THEN ${cast} ELSE t."${m.safeCol}" END`,
      );
    }

    if (dataCol) {
      paramCount += 2;
      unnestPlaceholders.push(`$${paramCount - 1}::text[]`, `$${paramCount}::text[]`);
      vAliases.push("data_val", "data_mode");
      setClauses.push(
        `"${dataCol.safeCol}" = CASE
            WHEN v."data_mode" = 'patch' THEN COALESCE(t."${dataCol.safeCol}", '{}'::jsonb) || v."data_val"::jsonb
            WHEN v."data_mode" = 'set' THEN v."data_val"::jsonb
            ELSE t."${dataCol.safeCol}"
          END`,
      );
    }

    let whereSql = `t."${safeIdCol}" = v."_unnest_id"`;
    if (hasTenant) whereSql += ` AND t."tenantId" = $${paramCount + 1}`;

    const rawSql = `UPDATE "${safeTableName}" AS t SET ${setClauses.join(", ")} FROM UNNEST(${unnestPlaceholders.join(", ")}) AS v(${vAliases.map((a) => `"${a}"`).join(", ")}) WHERE ${whereSql}`;

    const tpl = {
      physCols: physCols.map((m) => ({ col: m.col, isJson: m.isJson })),
      dataCol: dataCol !== undefined,
      rawSql,
    };
    this.evictIfFull(this._rawBulkUpdateTemplateCache);
    this._rawBulkUpdateTemplateCache.set(key, tpl);
    return tpl;
  }

  /**
   * Raw multi-VALUES INSERT fast path — mirrors the SQLite insertMany path:
   * one prepared statement per chunk (stable SQL text → postgres.js statement
   * cache) instead of Drizzle's per-call AST build. Chunked under the 65535
   * bind-parameter limit; falls back to the base Drizzle path on any error or
   * when inside an outer transaction. skipReturning (seed/outbox callers)
   * skips the RETURNING read-back and returns the prepared values as-is.
   */
  override async insertMany<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>[],
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T[]>> {
    if (!data || data.length === 0) return { success: true, data: [] };
    const skipReturning = options?.skipReturning === true;
    const inOuterTxn = Boolean(options?.transaction);
    const txnSql = this.getTxnSql(options);
    if (!inOuterTxn || txnSql) {
      const exec = txnSql ?? this.sql!;
      // 🛡️ Partial-write guard: once ANY chunk executed, falling back to
      // super.insertMany would re-insert the already-committed rows (PK
      // collisions / duplicates). Only a clean pre-write failure may fall back.
      let wroteAny = false;
      try {
        const table = this.getTable(collection);
        if (!table) throw new Error(`Table not found: ${collection}`);
        const now = this.writeNow();
        const len = data.length;
        const batchValues: Record<string, unknown>[] = Array.from({ length: len });
        for (let i = 0; i < len; i++) {
          const item = data[i];
          const id = ((item as { _id?: DatabaseId })?._id || generateUUID()) as DatabaseId;
          batchValues[i] = this.prepareValues(table, item, id, now, options);
        }
        // Union of column keys across rows — rows may omit optional physical
        // columns (status/slug/…) and the DB default fills them.
        const cols = collectRowColumnUnion(batchValues);
        if (cols.length > 0) {
          const tpl = this._getInsertManyTemplate(
            table,
            getTableName(table as Table),
            cols,
            skipReturning,
          );

          // UNNEST parameters are 1 array per column, bypassing scalar 65535 parameter limit
          const chunkSize = 2000;
          const rowsOut: Record<string, unknown>[] = [];

          for (let start = 0; start < len; start += chunkSize) {
            const chunk = batchValues.slice(start, start + chunkSize);

            // Check if any row has undefined fields relying on DB column DEFAULT
            let hasUndefined = false;
            for (let r = 0; r < chunk.length; r++) {
              const row = chunk[r];
              for (let c = 0; c < tpl.keys.length; c++) {
                if (row[tpl.keys[c]] === undefined) {
                  hasUndefined = true;
                  break;
                }
              }
              if (hasUndefined) break;
            }

            if (!hasUndefined) {
              // 🚀 FAST UNNEST PATH: identical SQL text for every chunk size, array binding
              const unnestParams = tpl.keys.map((key, idx) =>
                chunk.map((r) => bindPgParam(r[key], tpl.isJsonMap[idx])),
              );
              const rows = await exec.unsafe(
                tpl.unnestSqlText,
                unnestParams as PostgresUnsafeParams,
                { prepare: true },
              );
              wroteAny = true;
              if (Array.isArray(rows) && rows.length > 0) {
                rowsOut.push(...(rows as unknown as Record<string, unknown>[]));
              }
            } else {
              // Fallback for rows with undefined columns needing DB DEFAULT
              const isJsonByColumn = new Map<string, boolean>(
                tpl.keys.map((key, index) => [key, tpl.isJsonMap[index]]),
              );
              const { valuesSql, params } = buildMultiRowValuesSql(chunk, {
                columns: tpl.keys,
                defaultSql: "default",
                bind: (value, column, paramIndex) => {
                  if (value === undefined) return null;
                  const isJson = isJsonByColumn.get(column) === true;
                  return {
                    placeholder: isJson ? `$${paramIndex + 1}::jsonb` : `$${paramIndex + 1}`,
                    param: bindPgParam(value, isJson),
                  };
                },
              });
              const sqlText = `INSERT INTO "${tpl.safeTable}" (${tpl.colList}) VALUES ${valuesSql}${skipReturning ? "" : " RETURNING *"}`;
              // prepare: false so unique chunk shapes do not crowd out the statement cache
              const rows = await exec.unsafe(sqlText, params as PostgresUnsafeParams, {
                prepare: false,
              });
              wroteAny = true;
              if (Array.isArray(rows) && rows.length > 0) {
                rowsOut.push(...(rows as unknown as Record<string, unknown>[]));
              }
            }
          }
          if (skipReturning) {
            return { success: true as const, data: batchValues as unknown as T[] };
          }
          if (rowsOut.length === len) {
            return {
              success: true as const,
              data: convertArrayDatesToISO(rowsOut, {
                ...this.convertDatesOptions,
                table: collection,
                inPlace: true,
              }) as unknown as T[],
            };
          }
          if (wroteAny) {
            // RETURNING mismatch after committed chunks — retrying via the
            // base path would re-insert committed rows. Fail instead.
            return this.handleError(
              new Error(
                `Partial insertMany write for "${collection}" (${rowsOut.length}/${len} rows returned)`,
              ),
              "INSERT_MANY_PARTIAL_WRITE",
            );
          }
        }
      } catch (err) {
        if (wroteAny) {
          logger.warn(
            `[PostgreSQL insertMany] raw path partially wrote "${collection}" — returning failure instead of re-inserting committed chunks`,
          );
          return this.handleError(
            err instanceof Error ? err : new Error(String(err)),
            "INSERT_MANY_PARTIAL_WRITE",
          );
        }
        logger.debug(`[PostgreSQL] insertMany fallback for ${collection}:`, err);
        /* nothing written yet — safe to fall through to the base Drizzle path */
      }
    }
    return super.insertMany(collection, data, options);
  }

  public override get sqlDialect(): SqlDialect {
    return POSTGRES_DIALECT;
  }

  /** Same prepared postgres.js path findMany uses (`prepare: true`). */
  public override async executeCompiled(
    sqlText: string,
    params: readonly unknown[],
    options?: BaseQueryOptions,
  ): Promise<unknown[]> {
    const txnSql = this.getTxnSql(options ?? {});
    const exec =
      txnSql ??
      (this.sql ? this.getSql("write", options?.tenantId as string | null | undefined) : null);
    if (!exec) throw new Error("Database not connected");
    const run = async () => {
      const rows = await exec.unsafe(sqlText, [...params] as PostgresUnsafeParams, {
        prepare: true,
      });
      return Array.isArray(rows) ? rows : [];
    };
    if (txnSql || !this.queueGate || this.queueGate.isInsideActiveContext()) {
      return run();
    }
    return this.queueGate.acquire(run);
  }

  /**
   * Covering index for a query-builder list sorted by a physical column other
   * than `updatedAt`. Built off the pool (`CREATE INDEX CONCURRENTLY`) so the
   * list that discovered the sort does not wait on the scan.
   */
  protected override scheduleListSortIndex(tableName: string, plan: ListIndexRequest): void {
    const spec = this.buildListSortIndexSpec(tableName, plan, {
      includeDirection: true,
      safeName: pgSafeIndexName,
    });
    if (!spec) return;
    const ddl = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${spec.indexName}" ON "${spec.safeTable}" ${spec.cols}`;
    this.runIndexDdl(
      ddl,
      spec.safeTable,
      `list index for ${tableName}.${plan.column}`,
      spec.indexName,
    );
  }

  /**
   * Lazily provision the published-list covering index the Wire Plane needs.
   *
   * The wire list query clamps `status IN ('publish', 'published')`, which a
   * `(tenantId, status, <sort>, _id)` btree cannot serve in sort order (two
   * status values interleave). A partial index carrying the SAME predicate and
   * the requested order lets PostgreSQL stop after the first `LIMIT` rows
   * instead of scanning every published row into an Incremental Sort
   * (measured on 5.8M rows: 4.3 s → 0.17 ms). One attempt per
   * (table, column, direction, tenant prefix); bounded so a hostile sort
   * parameter cannot mint unbounded DDL.
   */
  private schedulePublishedListIndex(
    tableName: string,
    column: string,
    direction: "asc" | "desc",
    withTenant: boolean,
    hasDeleted: boolean,
  ): void {
    if (process.env.SVELTY_LAZY_SORT_INDEXES === "0") return;
    if (!SAFE_SQL_FIELD_RE.test(column)) return;
    if (column === "_id" || column === "status") return;
    const key = `${tableName}\0${column}\0${direction}\0${withTenant ? 1 : 0}\0${hasDeleted ? 1 : 0}`;
    if (this._publishedListIndexKeys.has(key)) return;
    if (this._publishedListIndexKeys.size >= MAX_LAZY_INDEXES) return;
    this._publishedListIndexKeys.add(key);

    const safeTable = assertSafeSqlIdentifier(tableName, "table");
    const safeCol = assertSafeSqlIdentifier(column, "column");
    const { ddl, indexName } = buildPublishedListIndexDdl({
      dialect: "postgres",
      tableName,
      column,
      direction,
      withTenant,
      hasDeleted,
      safeName: pgSafeIndexName,
    });
    this.runIndexDdl(ddl, safeTable, `published list index for ${tableName}.${safeCol}`, indexName);
  }

  /**
   * Run a `CREATE INDEX CONCURRENTLY` off the serving pool (dedicated 1-conn
   * client, `statement_timeout = 0`) so the list that discovered the sort never
   * waits on the build and the pool keeps every worker connection.
   */
  private runIndexDdl(ddl: string, safeTable: string, label: string, indexName?: string): void {
    void (async () => {
      let client: ReturnType<typeof postgres> | null = null;
      try {
        if (this._rawConnectionConfig) {
          // Drop the pool's onclose. Ending this one-shot client must not
          // schedule a reconnect of the serving adapter.
          const { onclose: _poolClose, ...indexOptions } = this._rawConnectionConfig.options ?? {};
          void _poolClose;
          client = postgres(this._rawConnectionConfig.finalConnection, {
            ...indexOptions,
            max: 1,
            idle_timeout: 10,
          });
        }
        const exec = client ?? this.sql;
        if (!exec) return;
        await exec.unsafe("SET statement_timeout = 0").catch(() => {});
        if (indexName) {
          // A cancelled `CREATE INDEX CONCURRENTLY` leaves an INVALID index behind,
          // and `IF NOT EXISTS` then refuses to build it again — permanently. The
          // query planner never uses an invalid index, so the cost silently stays.
          const rows = (await exec.unsafe(
            `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1`,
            [indexName],
          )) as Array<{ indisvalid?: boolean }>;
          if (rows.length > 0 && rows[0].indisvalid === false) {
            await exec.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${indexName}"`).catch(() => {});
          }
        }
        await exec.unsafe(ddl);
        await exec.unsafe(`ANALYZE "${safeTable}"`).catch(() => {});
      } catch (err) {
        logger.debug(
          `[Postgres] ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (client) await client.end().catch(() => {});
      }
    })();
  }

  /**
   * Prepared dynamic-SQL execution for findMany. `db.execute()` re-parses the
   * statement on every call (no prepared-statement reuse — measured as the PG
   * FIND MANY regression: ~1.9ms vs 0.95ms at the 08-04 ledger). Rendering the
   * Drizzle SQL once via toQuery() and running it through postgres.js
   * unsafe(..., { prepare: true }) hits the statement cache — parse-once +
   * bind/execute reuse, same as the raw insert/update paths. Falls back to the
   * base path when the query can't be rendered or inside a transaction without
   * a raw handle (pool execution would bypass the txn connection).
   */
  protected override async executeDynamicSql(
    _db: unknown,
    sqlQuery: SQL,
    options?: BaseQueryOptions,
  ): Promise<unknown[]> {
    const txnSql = this.getTxnSql(options ?? {});
    if (options?.transaction && !txnSql) {
      return super.executeDynamicSql(_db, sqlQuery, options);
    }
    const exec = txnSql ?? this.sql!;
    try {
      const rendered = this.renderDrizzleSql(sqlQuery);
      if (rendered) {
        const rows = await exec.unsafe(rendered.sql, rendered.params as PostgresUnsafeParams, {
          prepare: true,
        });
        return Array.isArray(rows) ? rows : [];
      }
    } catch {
      /* fall through to the base path */
    }
    return super.executeDynamicSql(_db, sqlQuery, options);
  }

  protected isMissingTableError(err: unknown): boolean {
    // drizzle-orm/postgres-js wraps the postgres.js error in a DrizzleQueryError
    // whose `.cause` carries the SQLSTATE — checking only the top level meant
    // auto-provision (insert) and empty-result fallbacks never fired on
    // PostgreSQL (`collection_migration_ledger`,
    // `collection_content_sync_channels` failed instead of being provisioned).
    let current = err as { code?: string; message?: string; cause?: unknown } | null | undefined;
    for (let depth = 0; current && depth < 4; depth++) {
      if (current.code === "42P01") return true;
      if (
        typeof current.message === "string" &&
        /relation "[^"]+" does not exist/i.test(current.message)
      ) {
        return true;
      }
      current = current.cause as typeof current;
    }
    return false;
  }

  public readonly schema = schema;

  public getJsonField(field: string): SQL {
    const path = buildPostgresJsonPath(field);
    if (path) return drizzleSql`data#>>${path}`;
    return drizzleSql`data->>${field}`;
  }

  /**
   * Key-level JSON patch: `jsonb_set(doc, '{key}', value, true)` per key, nested.
   *
   * `jsonb_set` replaces exactly one top-level key, so a concurrent patch of a
   * different key survives the write (the lost update the whole-blob
   * read-modify-write produced). `true` creates the key when it is absent and
   * `COALESCE` covers a NULL column. The value is bound as JSON text and cast,
   * so a JSON `null` stays a *value* — binding a JS `null` directly would send
   * SQL NULL and null the entire column.
   */
  public override jsonKeyPatchExpression(
    colSql: string,
    entries: ReadonlyArray<readonly [string, string]>,
  ): SQL {
    let expr: SQL = drizzleSql`COALESCE(${drizzleSql.raw(colSql)}, '{}'::jsonb)`;
    for (const [key, jsonText] of entries) {
      expr = drizzleSql`jsonb_set(${expr}, ${`{${key}}`}::text[], ${jsonText}::jsonb, true)`;
    }
    return expr;
  }

  /**
   * Lazy expression-index for dynamic sort fields.
   *
   * `ORDER BY data->>'count'` cannot be served by any stock index, so at 1M+
   * rows a filtered sort is a parallel seq scan + top-N heapsort (measured:
   * 3.8 s cold / ~0.2 s warm at 1.1M rows; linear in table size). The first
   * sorted query on a dynamic scalar field schedules
   * `CREATE INDEX IF NOT EXISTS ((data->>'field'))` in the background — the
   * ORDER BY already emits that exact literal expression, so PostgreSQL serves
   * every subsequent sort with an index scan (measured: ~1.6 ms at 1.1M rows).
   *
   * ### Features:
   * - Fire-and-forget: no query pays the index build; queries stay extraction-
   *   sorted until the build lands, then become index-served
   * - Bounded registry (FIFO) so a client-supplied sort cannot grow DDL
   *   without limit; one build per (collection, field) per process
   * - The field name is inlined as a literal, so it is regex-gated to plain
   *   identifiers first; dotted paths are skipped
   * - `SVELTY_LAZY_SORT_INDEXES=0` opts out entirely
   * - The physical-column materialization path (`indexed: true`) remains the
   *   documented explicit option; this index is its lazy, zero-schema-change
   *   complement and is unused (harmless) once a field is materialized
   */
  private _dynamicSortIndexes = new Map<string, "requested" | "done">();
  /** Published-list partial indexes already requested (DDL is never retried per request). */
  private _publishedListIndexKeys = new Set<string>();
  /** Tables whose tenant-less default-order index was already requested. */
  private _defaultOrderIndexKeys = new Set<string>();

  protected override onDynamicSort(collection: string, tableName: string, field: string): void {
    if (process.env.SVELTY_LAZY_SORT_INDEXES === "0") return;
    if (field.includes(".") || !SAFE_SQL_FIELD_RE.test(field)) return;
    const table = this.getTable(collection);
    // If field is already a physical column on the table, an expression index on (data->>'field') is pure write amplification
    if (table && this.getColumn(table, field)) return;

    // Only build lazy expression indexes for fields declared in the collection schema
    // (or when no schema is registered in contentStore for unit-test harness tables).
    const registeredSchemas = (globalThis as { __sveltySchemas?: Map<string, Set<string>> })
      .__sveltySchemas;
    const declaredForCollection =
      registeredSchemas?.get(collection) ?? registeredSchemas?.get(tableName);
    if (declaredForCollection && !declaredForCollection.has(field)) return;

    const key = `${collection}\0${field}`;
    if (this._dynamicSortIndexes.has(key)) return;
    if (this._dynamicSortIndexes.size >= MAX_LAZY_INDEXES) return;
    this._dynamicSortIndexes.set(key, "requested");

    const safeTable = assertSafeSqlIdentifier(tableName, "table");
    const rawIndexName = `${tableName}_${field}_expr_idx`;
    const indexName = assertSafeSqlIdentifier(pgSafeIndexName(rawIndexName), "index");
    void (async () => {
      let client: ReturnType<typeof postgres> | null = null;
      try {
        // Use a dedicated 1-connection client with statement_timeout = 0 so concurrent index creation
        // doesn't hog a pooled worker connection during the full table scan and isn't aborted by query timeout.
        if (this._rawConnectionConfig) {
          // Drop the pool's onclose. Ending this one-shot client must not
          // schedule a reconnect of the serving adapter.
          const { onclose: _poolClose, ...indexOptions } = this._rawConnectionConfig.options ?? {};
          void _poolClose;
          client = postgres(this._rawConnectionConfig.finalConnection, {
            ...indexOptions,
            max: 1,
            idle_timeout: 10,
          });
        }
        const exec = client ?? this.sql;
        if (exec) {
          await exec.unsafe("SET statement_timeout = 0").catch(() => {});
          await exec.unsafe(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${indexName}" ON "${safeTable}" ((data->>'${field}'))`,
          );
          await exec.unsafe(`ANALYZE "${safeTable}"`).catch(() => {});
        } else {
          await this.raw.execute(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${indexName}" ON "${safeTable}" ((data->>'${field}'))`,
          );
        }
        this._dynamicSortIndexes.set(key, "done");
      } catch (err) {
        // Unmark so a later sort may retry — the extraction fallback keeps serving meanwhile.
        this._dynamicSortIndexes.delete(key);
        // Repair invalid index if the build was interrupted/failed
        const cleanupExec = client ?? this.sql;
        if (cleanupExec) {
          await cleanupExec
            .unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${indexName}"`)
            .catch(() => {});
        }
        logger.debug(
          `[Postgres] lazy sort index failed for ${tableName}.${field}: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (client) {
          await client.end().catch(() => {});
        }
      }
    })();
  }

  /**
   * Provision the covering index for the SDK's default list order.
   *
   * `defaultListSortOption()` returns `[[updatedAt, desc], [_id, desc]]`, and the
   * docstring above it claims the order "rides the (tenantId, updatedAt, _id)
   * composite". That holds only when the compiled query carries a tenant
   * equality; single-tenant deployments omit `tenantId` entirely, so the leading
   * index column is unconstrained and PostgreSQL plans the LIMIT as a parallel
   * seq scan + top-N sort. Measured at 215k rows: **60.8ms** without this index,
   * **0.022ms** with it — and every write evicts the GraphQL body, so the mixed
   * lane paid that sort on each post-write GraphQL read.
   *
   * Unlike `onDynamicSort`, the sort keys are real columns; there is nothing to
   * inspect per field, so one index covers the shape. Bounded and idempotent.
   */
  protected override onFindMany(collection: string, options: unknown): void {
    if (process.env.SVELTY_LAZY_SORT_INDEXES === "0") return;
    if (!isDefaultListSort((options as { sort?: unknown } | undefined)?.sort)) return;
    const table = this.getTable(collection);
    if (!table) return;
    const tableName = getTableName(table as Table);
    if (this._defaultOrderIndexKeys.has(tableName)) return;
    if (this._defaultOrderIndexKeys.size >= MAX_LAZY_INDEXES) return;
    this._defaultOrderIndexKeys.add(tableName);

    const safeTable = assertSafeSqlIdentifier(tableName, "table");
    const indexName = assertSafeSqlIdentifier(pgSafeIndexName(`${tableName}_updated_id`), "index");
    this.runIndexDdl(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${indexName}" ON "${safeTable}" ("updatedAt" DESC, "_id" DESC)`,
      safeTable,
      `default-order index for ${tableName}`,
      indexName,
    );
  }

  /**
   * A previous process may have sorted this field while it still lived in
   * `data` and left `(data->>'field')` behind. Once the value is a real
   * column that index is only extra WAL on every update.
   */
  protected override onMaterializedFieldsRegistered(
    physicalTable: string,
    columns: Map<string, string>,
  ): void {
    if (!this.sql || columns.size === 0) return;
    for (const field of columns.keys()) {
      const rawIndexName = `${physicalTable}_${field}_expr_idx`;
      const indexName = pgSafeIndexName(rawIndexName);
      void this.raw
        .execute(`DROP INDEX IF EXISTS "${assertSafeSqlIdentifier(indexName, "index")}"`)
        .catch(() => {});
      if (rawIndexName.length > 63) {
        // Drop legacy truncated name (prior to pgSafeIndexName) so existing DBs don't retain duplicate indexes
        const legacyTruncated = rawIndexName.slice(0, 63);
        void this.raw
          .execute(`DROP INDEX IF EXISTS "${assertSafeSqlIdentifier(legacyTruncated, "index")}"`)
          .catch(() => {});
      }
    }
  }

  /**
   * Numeric range comparison on a JSON field via the JSON value itself
   * (`jsonb_typeof(data->'views') = 'number' AND data->'views' >= '4'::jsonb`).
   *
   * PostgreSQL's extraction (`->>`) is TEXT, so the default comparison is
   * lexicographic: `views >= 4` missed stored `16`/`32` because `'16' < '4'`.
   * Comparing JSONB instead is numeric and needs no cast (a `::int` cast would raise
   * on non-numeric data).
   *
   * The `jsonb_typeof` guard is **required**, not decoration: jsonb's total order is
   * Object > Array > Boolean > Number > String > Null, so every non-numeric value
   * sorts *below* every number. Measured 2026-09-22: `'"101"'::jsonb < '4'::jsonb`
   * is **true**, i.e. an unguarded `<`/`<=` range admits stored strings (`"101"`
   * matched `views < 4`) while `>`/`>=` silently drops them — the guard makes both
   * directions type-strict, matching SQLite's typed `json_extract` and MongoDB.
   * A missing key yields SQL NULL from `jsonb_typeof`, so absent fields never match.
   * Only numbers are handled; other filter types keep the extraction comparison.
   */
  protected override getJsonCompare(
    field: string,
    value: unknown,
    op: "$gt" | "$gte" | "$lt" | "$lte",
  ): SQL | null {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const segments = jsonPathSegments(field);
    const jsonPath = buildPostgresJsonPath(field);
    const path = jsonPath ? drizzleSql`data#>${jsonPath}` : drizzleSql`data->${segments[0]}`;
    const guard = drizzleSql`jsonb_typeof(${path}) = 'number'`;
    const probe = JSON.stringify(value);
    const cmp =
      op === "$gt"
        ? drizzleSql`${path} > ${probe}::jsonb`
        : op === "$gte"
          ? drizzleSql`${path} >= ${probe}::jsonb`
          : op === "$lt"
            ? drizzleSql`${path} < ${probe}::jsonb`
            : drizzleSql`${path} <= ${probe}::jsonb`;
    // Parenthesised: this condition is a conjunction, and `mapQuery` output can be
    // OR'd (`$or`) by callers — relying on the caller to group it would be implicit.
    return drizzleSql`(${guard} AND ${cmp})`;
  }

  /**
   * Numeric extraction for aggregation: PostgreSQL's `->>` renders every JSON scalar
   * as TEXT, so `SUM(...)`/`AVG(...)` need an explicit cast. SQLite's `json_extract`
   * is already typed and MariaDB coerces text in numeric aggregates, so both keep
   * the plain extraction.
   */
  public override getJsonNumericField(field: string): SQL {
    return drizzleSql`CAST(${this.getJsonField(field)} AS numeric)`;
  }

  /**
   * `$min`/`$max` cannot be answered type-safely from the JSON blob here, so the
   * translator refuses the stage instead of returning a wrong number:
   *
   * - the extraction (`->>`) is TEXT, so `MIN` is lexicographic — measured
   *   2026-09-22: `MIN(data->>'views')` over `{10, 2}` returns `"10"`;
   * - comparing the JSON value itself is not an option either: PostgreSQL defines
   *   no `min(jsonb)` aggregate (verified: `function min(jsonb) does not exist`),
   *   and a `::numeric` cast would raise on the string values a mixed-type blob may
   *   hold;
   * - `jsonb_typeof` cannot rescue it, because one aggregate cannot return the
   *   numeric MIN for numeric rows and the string MIN for string rows at once.
   *
   * A materialized column (declared `indexed` / `materialize: true`) is ordered by
   * the engine in its native column type and is the supported path.
   */
  public override getJsonOrderedField(_field: string): SQL | null {
    return null;
  }

  /**
   * 🌐 POSTGRES-NATIVE INDEXED JSON EQUALITY: `data @> '{"field": value}'::jsonb`
   * is served by the `jsonb_path_ops` GIN index on `data` (created for every
   * dynamic collection table in `createModel`), where the default text-extraction
   * comparison (`data->>'field' = $1`) can only ever be a sequential scan.
   *
   * Measured 2026-09-22 on 100k rows: extraction → Seq Scan **7.9–10.9 ms**,
   * containment → Bitmap Index Scan **0.1–1.7 ms**; index build 347 ms once, write
   * cost within run-to-run noise.
   *
   * Returns `null` (⇒ extraction fallback) for anything containment cannot express
   * faithfully:
   * - non-scalar payloads (objects/arrays are matched as a whole by containment,
   *   which is not what `=` on the extracted text meant),
   * - values that are not JSON scalars after `JSON.stringify` (functions, `NaN`,
   *   `undefined`).
   * Type fidelity is preserved by serializing the raw value: a number filter probes
   * a JSON number, a string filter a JSON string — exactly how the write path stores
   * widget values.
   */
  protected override getJsonEquals(field: string, value: unknown): SQL | null {
    if (value === null || value === undefined) return null;
    if (typeof value === "function" || typeof value === "symbol") return null;
    if (typeof value === "number" && !Number.isFinite(value)) return null;
    if (value instanceof Uint8Array) return null;
    if (typeof value === "object" && !(value instanceof Date)) return null;

    // Dotted paths probe a nested object (`a.b` → `{"a":{"b": value}}`), matching
    // the `data#>>'{a,b}'` extraction form. `undefined`/`null` key segments are
    // impossible: SQL path identifiers never contain a bare dot twice.
    const segments = jsonPathSegments(field);
    const probe: Record<string, unknown> = {};
    let cursor = probe;
    for (let i = 0; i < segments.length - 1; i++) {
      const next: Record<string, unknown> = {};
      cursor[segments[i]] = next;
      cursor = next;
    }
    cursor[segments[segments.length - 1]] = value instanceof Date ? value.toISOString() : value;

    try {
      return drizzleSql`data @> ${JSON.stringify(probe)}::jsonb`;
    } catch {
      return null;
    }
  }

  protected coerceJsonValue(val: unknown): unknown {
    // data->> returns text; bind scalars as text so `text = boolean/numeric`
    // never throws and JSON-stored booleans/numbers actually match.
    return typeof val === "boolean" || typeof val === "number" ? String(val) : val;
  }

  // --------------------------------------------------------------------------
  // Read Replicas
  // --------------------------------------------------------------------------

  public getSql(
    mode: "read" | "write" = "write",
    tenantId?: string | null,
  ): ReturnType<typeof postgres> {
    if (!this.sql) throw new Error("Database not connected");

    // If a per-tenant dedicated pool is active for the explicit or request-scoped
    // (ALS) tenant, use it for full connection-level isolation instead of the
    // shared pool. Never read process-wide mutable `_currentTenantId`.
    const resolvedTenantId =
      tenantId ?? (getRequestDbAdapter()?.boundTenantId as string | undefined) ?? null;
    if (resolvedTenantId) {
      const tenantPool = this._tenantPools.acquire(resolvedTenantId);
      if (tenantPool) return tenantPool;
    }

    if (mode === "write" || this.allReplicaSqls.length === 0) {
      return this.sql;
    }

    const region =
      (globalThis as typeof globalThis & { SVELTY_REGION?: string }).SVELTY_REGION || "unknown";
    if (this.replicaSqls.has(region)) {
      return this.replicaSqls.get(region)!;
    }

    const index = Math.floor(Math.random() * this.allReplicaSqls.length);
    return this.allReplicaSqls[index];
  }

  protected _readDbs = new WeakMap<
    ReturnType<typeof postgres>,
    PostgresJsDatabase<typeof schema>
  >();

  public getDrizzle(
    mode: "read" | "write" = "write",
    tenantId?: string | null,
  ): PostgresJsDatabase<typeof schema> {
    const client = this.getSql(mode, tenantId);
    if (!client || client === this.sql) return this.db;
    let cachedDb = this._readDbs.get(client);
    if (!cachedDb) {
      cachedDb = drizzle(client, { schema });
      this._readDbs.set(client, cachedDb);
    }
    return cachedDb;
  }

  public configureReplicas(urls: string[] | string): void {
    const replicaUrls = typeof urls === "string" ? (JSON.parse(urls) as string[]) : urls;
    if (!Array.isArray(replicaUrls)) return;
    for (const sql of this.allReplicaSqls)
      sql.end().catch(() => {
        logger.debug("Failed to end PostgreSQL replica SQL during reconfiguration");
      });
    this.allReplicaSqls = [];
    this.replicaSqls.clear();
    if (replicaUrls.length === 0) return;

    for (const urlStr of replicaUrls) {
      try {
        const url = new URL(urlStr);
        const region = url.searchParams.get("region") || "unknown";
        const replicaSql = postgres(urlStr, {
          max: 50,
          transform: { undefined: null },
          types: PG_TEXT_DATE_TYPES,
          fetch_types: false,
          infer: true,
          prepare: pgPrepareEnabled(),
          idle_timeout: pgIdleTimeout(),
          // postgres.js 4.x: pipelining is always enabled (`max_pipeline`
          // defaults to 100); TCP keepalive is `keep_alive` = initial delay in
          // seconds (10s mirrors the newer keepaliveInitialDelayMillis=10000).
          keep_alive: 10,
          max_lifetime: 60 * 60,
          connection: pgConnectionParameters({
            application_name: `sveltycms_replica_${region}`,
          }),
        });
        this.allReplicaSqls.push(replicaSql);
        if (region !== "unknown") this.replicaSqls.set(region, replicaSql);
      } catch (e) {
        logger.warn(`Failed to initialize replica ${urlStr}:`, e);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Connection
  // --------------------------------------------------------------------------

  public getClient(): ReturnType<typeof postgres> | null {
    return this.sql;
  }

  async connect(connectionString: string, options?: unknown): Promise<DatabaseResult<void>>;
  async connect(poolOptions: ConnectionPoolOptions): Promise<DatabaseResult<void>>;
  public async connect(
    connection?: string | PostgresConnectionConfigObject,
    _options?: unknown,
  ): Promise<DatabaseResult<void>> {
    try {
      const finalConnection = await this.resolveConnectionInput(
        connection,
        "Missing PostgreSQL connection configuration.",
      );
      // A setup probe passes `preferTcp` so the wizard tests the host and
      // credentials the operator entered instead of a trusted Unix socket.
      const preferTcp = (_options as { preferTcp?: boolean } | undefined)?.preferTcp === true;

      let options: PostgresClientOptions;

      const { createPostgresOnCloseHandler } = await import("../resilience-integration");
      const onclose = createPostgresOnCloseHandler(this as unknown as IDBAdapter);

      if (typeof finalConnection === "string") {
        let poolerUrl = process.env.DATABASE_POOLER_URL;
        let effectivePrepare = pgPrepareEnabled();

        if (poolerUrl) {
          const { getDbPoolerConfig } = await import("../config-state");
          const pooler = getDbPoolerConfig ? getDbPoolerConfig() : null;
          if (pooler) {
            poolerUrl = pooler.url || poolerUrl;
            if (pooler.prepare !== undefined) {
              effectivePrepare = pgPrepareEnabled(pooler.prepare);
            }
          }
        }

        let effectiveConnection = finalConnection;
        if (poolerUrl) {
          effectiveConnection = poolerUrl;
        }

        const url = new URL(effectiveConnection);
        const { detectPostgresSocketDir, preferIpv4Loopback } = await import("../db-local-socket");
        const urlPort = url.port ? Number(url.port) : undefined;
        const socketDir = preferTcp ? undefined : detectPostgresSocketDir(url.hostname, urlPort);
        const hw = getHardwareProfile();
        // 🚀 POOL SIZING: the hardware profile OWNS the default — it is CPU- and
        // memory-derived (2 × budget cores, memory-capped), so a 1-core/512 MB
        // box gets a handful of connections instead of the 20 a constant floor
        // forced (the anti-lean case). MariaDB/Mongo already read the profile
        // directly; this removes the last adapter-specific override.
        // `DATABASE_MAX_CONNECTIONS` always wins; high-concurrency sweeps on a
        // dedicated host raise `HARDWARE_CPU_BUDGET=1` (or set the env).
        options = {
          host: socketDir || preferIpv4Loopback(url.hostname),
          port: Number(url.port || 5432),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          database: url.pathname.slice(1),
          ssl: resolvePostgresSslMode(url.searchParams.get("sslmode")),
          onnotice: () => {},
          onclose,
          transform: { undefined: null },
          types: PG_TEXT_DATE_TYPES as Record<string, postgres.PostgresType>,
          fetch_types: false,
          // 🚀 Postgres.js: client-side type inference (`infer: true`) passes parameter OIDs
          // directly so queries bypass the extra roundtrip describe/flush stall on diverse workloads.
          infer: true,
          max: Number(process.env.DATABASE_MAX_CONNECTIONS) || hw.dbPoolSize,
          connect_timeout: 10,
          prepare: effectivePrepare,
          idle_timeout: pgIdleTimeout(),
          max_lifetime: 60 * 60,
          keep_alive: 10,
          debug: false,
          connection: pgConnectionParameters({
            ...(url.searchParams.get("synchronous_commit")
              ? { synchronous_commit: url.searchParams.get("synchronous_commit") }
              : {}),
            ...(url.searchParams.get("work_mem")
              ? { work_mem: url.searchParams.get("work_mem") }
              : {}),
          }),
        } as PostgresClientOptions;
      } else {
        const c = (finalConnection || {}) as PostgresConnectionConfigObject;
        const usePrepared = pgPrepareEnabled(c.prepare);
        const hw2 = getHardwareProfile();

        const { detectPostgresSocketDir, preferIpv4Loopback } = await import("../db-local-socket");
        const rawHost = c.host || c.DB_HOST || "127.0.0.1";
        const rawPort = Number(c.port || c.DB_PORT || 5432);
        const socketDirObj = preferTcp ? undefined : detectPostgresSocketDir(rawHost, rawPort);
        options = {
          host: socketDirObj || preferIpv4Loopback(String(rawHost)),
          port: rawPort,
          user: c.user || c.DB_USER || "postgres",
          password: c.password || c.DB_PASSWORD || "",
          database: c.database || c.DB_NAME,
          max: Number(c.max || process.env.DATABASE_MAX_CONNECTIONS) || hw2.dbPoolSize,
          connect_timeout: Number(c.connect_timeout || 10),
          ssl: c.ssl || false,
          onnotice: () => {},
          onclose,
          transform: { undefined: null },
          types: PG_TEXT_DATE_TYPES as Record<string, postgres.PostgresType>,
          fetch_types: false,
          infer: true,
          prepare: usePrepared,
          idle_timeout: pgIdleTimeout(c.idle_timeout),
          max_lifetime: Number(c.max_lifetime || 60 * 60),
          keep_alive: 10,
          debug: false,
          connection: pgConnectionParameters({
            ...c.connection,
            ...(c.synchronous_commit ? { synchronous_commit: c.synchronous_commit } : {}),
            ...(c.work_mem ? { work_mem: c.work_mem } : {}),
          }),
        } as PostgresClientOptions;
      }

      const connectionUrl = typeof finalConnection === "string" ? finalConnection : "";

      // Auto-create database if missing
      try {
        return await this.finishConnect(connectionUrl, options);
      } catch (err: unknown) {
        const pgErr = err as { code?: string; message?: string } | null;
        const isMissingDb = pgErr?.code === "3D000" || pgErr?.message?.includes("does not exist");

        if (isMissingDb && typeof finalConnection === "string") {
          const dbName = new URL(finalConnection).pathname.slice(1);
          if (dbName) {
            logger.info(`[postgresql] Database "${dbName}" not found. Attempting auto-creation...`);
            const adminOptions = { ...options, database: "postgres" };
            const adminSql = postgres(
              finalConnection.replace(`/${dbName}`, "/postgres"),
              adminOptions,
            );
            try {
              await adminSql.unsafe(`CREATE DATABASE "${dbName}"`);
              await adminSql.end();
              return await this.finishConnect(connectionUrl, options);
            } catch (createErr) {
              await adminSql.end();
              throw createErr;
            }
          }
        }
        throw err;
      }
    } catch (error) {
      this.connected = false;
      return this.handleError(error, "CONNECTION_FAILED");
    }
  }

  /** Close the half-open pool and fail the connect attempt. */
  private async abortConnect(message: string): Promise<never> {
    const client = this.sql;
    this.sql = null;
    this._db = null;
    this._rawConnectionConfig = undefined;
    this._serverVersionNum = 0;
    this.connected = false;
    if (client) await client.end().catch(() => {});
    throw new Error(message);
  }

  /** Shared post-connection success path: open pool → drizzle → probe → queue gate. */
  private async finishConnect(
    finalConnection: string,
    options: PostgresClientOptions,
  ): Promise<DatabaseResult<void>> {
    this.sql = postgres(finalConnection, options);
    this._db = drizzle(this.sql, { schema });
    let versionNum = 0;
    try {
      // Single-round-trip connectivity probe + server_version_num capture so
      // PostgreSQL 18–19 floor enforcement and PG 19+ capabilities (REPACK CONCURRENTLY,
      // WAIT FOR LSN) are known at boot without an extra query.
      const probe =
        await this.sql`SELECT current_setting('server_version_num')::int AS version_num`;
      versionNum = Number(probe?.[0]?.version_num);
    } catch (err) {
      return await this.abortConnect(
        `PostgreSQL: unable to determine PostgreSQL version: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Number.isFinite(versionNum) || versionNum <= 0) {
      return await this.abortConnect(
        "PostgreSQL: unable to determine PostgreSQL version (server_version_num probe returned no value)",
      );
    }
    this._serverVersionNum = versionNum;
    if (this._serverVersionNum < PG_MIN_SUPPORTED_VERSION_NUM) {
      return await this.abortConnect(
        `Unsupported PostgreSQL version (${this.pgMajorVersion}): SveltyCMS requires PostgreSQL ${PG_MIN_SUPPORTED_MAJOR_VERSION}.0+ (18–19).`,
      );
    }
    this._rawConnectionConfig = { finalConnection, options };
    this.connected = true;
    const poolMax = options.max || 20;
    this.initNetworkQueueGate("PostgreSQL", poolMax);
    logger.info(
      this.pgMajorVersion > 0
        ? `Connected to PostgreSQL ${this.pgMajorVersion}${this.supportsPg19Features ? " (PG19+ native features enabled)" : ""}`
        : "Connected to PostgreSQL",
    );
    void this.startCacheInvalidationBus(this._rawConnectionConfig?.finalConnection);
    return { success: true, data: undefined };
  }

  /**
   * Returns the current primary WAL LSN (`pg_current_wal_lsn()`) for PG 19+
   * replica Read-Your-Writes synchronization. Returns `null` when unavailable.
   */
  public async getCurrentWalLsn(): Promise<string | null> {
    if (!this.sql) return null;
    try {
      const rows = await this.sql`SELECT pg_current_wal_lsn()::text AS lsn`;
      const lsn = typeof rows?.[0]?.lsn === "string" ? rows[0].lsn : null;
      return isValidPgLsn(lsn) ? lsn : null;
    } catch {
      return null;
    }
  }

  /**
   * PostgreSQL 19+ standby Read-Your-Writes synchronization (`WAIT FOR LSN`).
   * Waits on a read replica until WAL replay reaches `lsn` (bounded by `timeoutMs`),
   * returning `true` when synchronized or `false` on PG ≤ 18 / timeout / primary.
   */
  public async waitForReplicaLsn(
    lsn: string,
    timeoutMs = 2_000,
    replicaClient?: ReturnType<typeof postgres> | null,
  ): Promise<boolean> {
    if (!this.sql || !this.supportsPg19Features || !isValidPgLsn(lsn)) return false;
    const explicitClient = replicaClient ?? null;
    const exec = explicitClient ?? this.getSql("read");
    if (!exec) return false;
    // A primary adapter's `getSql("read")` returns its own writer pool when no
    // local replicas are configured — never run a standby wait there. A replica
    // adapter (marked by ReplicaRouterAdapter) may wait on its own connection.
    if (exec === this.sql && !this._isReadReplica) return false;
    try {
      const waitSql = buildWaitForLsnSql(lsn, timeoutMs, true);
      const rows = (await exec.unsafe(waitSql)) as Array<{ status?: string }> | undefined;
      const status = rows?.[0]?.status;
      if (typeof status === "string" && status.toLowerCase() !== "success") {
        return false;
      }
      return true;
    } catch (err: unknown) {
      logger.debug(
        `[PostgreSQL] WAIT FOR LSN ${lsn} fell back: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Wire PostgreSQL LISTEN/NOTIFY as the cross-node L1 cache invalidation bus
   * fallback when Redis L2 is unavailable.
   */
  private async startCacheInvalidationBus(finalConnection: unknown): Promise<void> {
    if (
      process.env.BENCHMARK === "true" ||
      process.env.TEST_MODE === "true" ||
      process.env.SVELTY_PG_CACHE_BUS === "0" ||
      !this.sql ||
      !this.connected
    ) {
      return;
    }
    if (typeof finalConnection === "string" && finalConnection.includes("pgbouncer=true")) {
      return;
    }

    try {
      const { cacheService } = await import("@src/databases/cache/cache-service");
      if (!this.sql || !this.connected) return;

      cacheService.registerFallbackInvalidationTransport({
        publish: async (payload: string) => {
          if (!this.sql || !this.connected) return;
          const wirePayload =
            Buffer.byteLength(payload, "utf8") <= MAX_PG_NOTIFY_PAYLOAD_BYTES
              ? payload
              : JSON.stringify({ pattern: "*", nodeId: "overflow", timestamp: Date.now() });
          await this.sql`SELECT pg_notify(${PG_CACHE_INVALIDATION_CHANNEL}, ${wirePayload})`;
        },
        close: async () => {
          const handle = this._pgListenHandle;
          this._pgListenHandle = null;
          if (handle && typeof handle.unlisten === "function") {
            await handle.unlisten();
          }
        },
      });

      if (typeof this.sql.listen === "function") {
        this._pgListenHandle = await this.sql.listen(
          PG_CACHE_INVALIDATION_CHANNEL,
          (payload: string) => {
            cacheService.handleInvalidationPayload(payload);
          },
        );
      }
    } catch (err) {
      logger.debug(
        `[PostgreSQL] Cache LISTEN/NOTIFY fallback inactive: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async stopCacheInvalidationBus(): Promise<void> {
    const handle = this._pgListenHandle;
    this._pgListenHandle = null;
    try {
      const { cacheService } = await import("@src/databases/cache/cache-service");
      cacheService.registerFallbackInvalidationTransport(null);
    } catch (err) {
      logger.debug("[PostgreSQL] Failed unregistering cache fallback transport", err);
    }
    if (handle && typeof handle.unlisten === "function") {
      try {
        await handle.unlisten();
      } catch (err) {
        logger.debug("[PostgreSQL] Failed stopping cache LISTEN handle", err);
      }
    }
  }

  async disconnect(): Promise<DatabaseResult<void>> {
    // Mark as intentional so resilience hooks don't trigger reconnection
    this.markIntentionalDisconnect();
    // Clean up any per-tenant dedicated pools
    await this.closeAllTenantPools();
    await this.stopCacheInvalidationBus();

    if (this.queueGate) {
      this.queueGate.clear("PostgreSQL disconnected");
      this.queueGate = undefined;
    }
    if (this.sql) {
      await this.sql.end();
      this.sql = null;
      this._db = null;
      this.connected = false;
      logger.info("Disconnected from PostgreSQL");
    }
    return { success: true, data: undefined };
  }

  /**
   * Phase-1 statement warm-up (see statement-warmup.ts): crosses the planner's
   * custom-plan window on every pooled connection before traffic arrives, so
   * the first requests already run on generic plans.
   *
   * Non-fatal and env-gated (`SVELTY_PG_STATEMENT_WARMUP=0` disables).
   */
  public async warmPreparedStatements(): Promise<void> {
    if (process.env[PG_STATEMENT_WARMUP_ENV] === "0") return;
    if (!this.connected || !this.sql) return;
    try {
      const opts = this._rawConnectionConfig?.options as { max?: number } | undefined;
      const poolMax = Number(opts?.max) || 20;
      const { warmPgPreparedStatements } = await import("./statement-warmup");
      const stats = await warmPgPreparedStatements(this.sql, poolMax);
      logger.info(
        `[PostgreSQL] Statement warm-up: ${stats.warmed}/${stats.total} prepared statements on generic plans`,
      );
    } catch (err) {
      logger.debug(
        `[PostgreSQL] Statement warm-up skipped: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }

  async getConnectionHealth(): Promise<
    DatabaseResult<{
      healthy: boolean;
      latency: number;
      activeConnections: number;
    }>
  > {
    if (!(this.connected && this.sql)) {
      return this.notConnectedError();
    }
    const start = Date.now();
    try {
      await this.sql`SELECT 1`;
      const latency = Date.now() - start;
      return {
        success: true,
        data: {
          healthy: true,
          latency,
          activeConnections: 0,
        },
      };
    } catch (error) {
      return this.handleError(error, "HEALTH_CHECK_FAILED");
    }
  }

  async isEmpty(): Promise<DatabaseResult<boolean>> {
    if (!this.sql) return this.notConnectedError();
    try {
      const result = await this.sql`
        SELECT COUNT(*) as count FROM information_schema.tables
        WHERE table_schema = 'public'
      `;
      const count = Number(result[0]?.count ?? 0);
      return { success: true, data: count === 0 };
    } catch (error) {
      return this.handleError(error, "CHECK_EMPTY_FAILED");
    }
  }

  public async getConnectionPoolStats(): Promise<DatabaseResult<ConnectionPoolStats>> {
    if (!this.sql) return this.notConnectedError();
    try {
      const rows = await this.sql`
        SELECT
          count(*)::int as total,
          count(*) filter (where state = 'active')::int as active,
          count(*) filter (where state = 'idle')::int as idle,
          count(*) filter (where wait_event is not null)::int as waiting
        FROM pg_stat_activity
        WHERE datname = current_database()
      `;
      if (rows && rows[0]) {
        return {
          success: true,
          data: {
            total: Number(rows[0].total) || 0,
            active: Number(rows[0].active) || 0,
            idle: Number(rows[0].idle) || 0,
            waiting: Number(rows[0].waiting) || 0,
            avgConnectionTime: 0,
          },
        };
      }
    } catch {
      // Fallback to local pool options if pg_stat_activity cannot be queried
    }
    const max = (this.sql as { options?: { max?: number } }).options?.max || 10;
    const gateStats = this.queueGate?.getMetrics();
    return {
      success: true,
      data: {
        total: gateStats?.maxConcurrency ?? max,
        active: gateStats?.active ?? 0,
        idle: Math.max(0, (gateStats?.maxConcurrency ?? max) - (gateStats?.active ?? 0)),
        waiting: gateStats?.waiting ?? 0,
        avgConnectionTime: 0,
      },
    };
  }

  // --------------------------------------------------------------------------
  // Schema & Dynamic Tables
  // --------------------------------------------------------------------------

  public createDynamicTableDefinition(tableName: string, columnsToAdd?: Map<string, string>) {
    const booleanCols: string[] = ["isDeleted"];
    const columns: Record<string, PgColumnBuilderBase> = {
      _id: varchar("_id", { length: 36 }).primaryKey(),
      tenantId: varchar("tenantId", { length: 36 }),
      collection: varchar("collection", { length: 255 }),
      slug: varchar("slug", { length: 255 }),
      locale: varchar("locale", { length: 50 }),
      publishedAt: timestamp("publishedAt", { withTimezone: true }),
      data: jsonb("data").notNull().default({}),
      status: varchar("status", { length: 50 }).notNull().default("draft"),
      isDeleted: boolean("isDeleted").notNull().default(false),
      // Soft-delete audit pair (parity with Mongo): written by crud.delete/deleteMany
      // so the trash can show who deleted an entry and when.
      deletedAt: timestamp("deletedAt", { withTimezone: true }),
      deletedBy: varchar("deletedBy", { length: 36 }),
      createdAt: timestamp("createdAt", { withTimezone: true })
        .notNull()
        .default(drizzleSql`CURRENT_TIMESTAMP`),
      updatedAt: timestamp("updatedAt", { withTimezone: true })
        .notNull()
        .default(drizzleSql`CURRENT_TIMESTAMP`),
    };

    if (columnsToAdd) {
      const additions = buildDynamicColumnAdditions(columnsToAdd, RESERVED_DYNAMIC_COLUMNS);
      for (const { name, kind } of additions.columns) {
        columns[name] =
          kind === "integer"
            ? integer(name)
            : kind === "boolean"
              ? boolean(name)
              : varchar(name, { length: 255 });
      }
      booleanCols.push(...additions.booleanColumns);
    }

    registerTableSchema(tableName, Object.keys(columns), booleanCols);

    return pgTable(tableName, columns);
  }

  // --------------------------------------------------------------------------
  // Raw Access
  // --------------------------------------------------------------------------

  public get raw(): {
    execute: (sql: string, params?: unknown[]) => Promise<unknown[]>;
    client: PostgresClient | null;
  } {
    return {
      execute: async (sqlText: string, params: unknown[] = []) => {
        if (!this.sql) throw new Error("Database not connected");
        if (this.queueGate) {
          return this.queueGate.acquire(() =>
            this.sql!.unsafe(sqlText, params as PostgresUnsafeParams),
          );
        }
        return this.sql.unsafe(sqlText, params as PostgresUnsafeParams);
      },
      client: this.sql,
    };
  }

  // --------------------------------------------------------------------------
  // Transaction
  // --------------------------------------------------------------------------

  public transaction = async <T>(
    fn: (transaction: DatabaseTransaction) => Promise<DatabaseResult<T>>,
    options?: {
      timeout?: number;
      isolationLevel?: "read uncommitted" | "read committed" | "repeatable read" | "serializable";
      isWrite?: boolean;
      tenantId?: string;
      maxAttempts?: number;
    },
  ): Promise<DatabaseResult<T>> => {
    if (!this._transactionModule) {
      const { TransactionModule } = await import("./transaction-module");
      this._transactionModule = new TransactionModule(this);
    }
    if (this.queueGate) {
      return this.queueGate.acquire(() => this._transactionModule!.execute(fn, options));
    }
    return this._transactionModule.execute(fn, options);
  };

  // --------------------------------------------------------------------------
  // Upsert Native
  // --------------------------------------------------------------------------

  async upsertNative(
    table: unknown,
    values: Record<string, unknown>,
    conflictTarget: unknown[],
    options: BaseQueryOptions = {},
  ): Promise<void> {
    const resolvedTable = this.resolveTableOrThrow(table);
    const tableName = getTableName(resolvedTable);

    if (process.env.BENCHMARK_DEBUG === "true") {
      logger.info(
        `[upsertNative] Table: ${tableName}, ID: ${values._id}, source: ${values.source}, tenant: ${values.tenantId}`,
      );
    }

    await this.wrap(
      async () => {
        const db = this.getDrizzleInstance(options);
        const cleanValues = stripUndefinedEntries(values);
        const tenantCol = this.getColumn(resolvedTable, "tenantId");
        const setWhere =
          tenantCol && cleanValues.tenantId !== undefined && cleanValues.tenantId !== null
            ? eq(tenantCol, cleanValues.tenantId as string)
            : undefined;
        await db.insert(resolvedTable).values(cleanValues).onConflictDoUpdate!({
          target: conflictTarget,
          set: cleanValues,
          ...(setWhere ? { setWhere } : {}),
        });
      },
      "UPSERT_NATIVE_FAILED",
      undefined,
      { isWrite: true },
    );
  }

  // --------------------------------------------------------------------------
  // Atomic Increment
  // --------------------------------------------------------------------------

  async atomicIncrement(
    collection: string,
    id: DatabaseId,
    field: string,
    amount: number,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<Record<string, unknown>>> {
    const buildPgQuery = (plan: import("../core/sql-write").SqlAtomicIncrementPlan) => {
      const useJson = !plan.fieldIsColumn && plan.hasDataCol;
      const params = useJson
        ? [plan.idStr, plan.amountNum, plan.safeField, ...plan.tenantParams]
        : [plan.idStr, plan.amountNum, ...plan.tenantParams];
      const sqlQuery = useJson
        ? `UPDATE "${plan.tableName}" SET "data" = jsonb_set(CASE WHEN jsonb_typeof("data") = 'object' THEN "data" ELSE '{}'::jsonb END, ARRAY[$3]::text[], to_jsonb(coalesce(("data"->>$3)::numeric, 0) + $2::numeric)), "updatedAt" = now() WHERE "${plan.idColName}" = $1${plan.tenantSql} RETURNING *`
        : `UPDATE "${plan.tableName}" SET "${plan.safeField}" = coalesce("${plan.safeField}", 0) + $2::numeric, "updatedAt" = now() WHERE "${plan.idColName}" = $1${plan.tenantSql} RETURNING *`;
      return { sqlQuery, params };
    };
    const executeWithRetry = async (sql: string, params: unknown[]): Promise<unknown> => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          return await this.raw.execute(sql, params);
        } catch (err) {
          lastErr = err;
          const pgErr = err as { message?: string; code?: string };
          if (
            attempt < 4 &&
            (pgErr.message?.includes("too many clients") || pgErr.code === "53300")
          ) {
            await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    };
    return executeSqlAtomicIncrement(
      {
        dialect: "postgres",
        tenantParamIndex: (fieldIsColumn, hasDataCol) => (fieldIsColumn || !hasDataCol ? 3 : 4),
        getTable: (c) => this.getTable(c),
        getIdColumn: (t) => this.getIdColumn(t),
        getColumn: (t, name) => this.getColumn(t, name),
        wrap: (fn, code, ctx, opts) => this.wrap(fn, code, ctx, opts),
        execSkipReturning: async (plan) => {
          const { sqlQuery, params } = buildPgQuery(plan);
          const result = await executeWithRetry(sqlQuery.replace(/ RETURNING \*$/, ""), params);
          return Number((result as { count?: number } | undefined)?.count ?? 0);
        },
        execReturning: async (plan) => {
          const { sqlQuery, params } = buildPgQuery(plan);
          const rows = (await executeWithRetry(sqlQuery, params)) as unknown[];
          return Array.isArray(rows) && rows.length > 0
            ? (rows[0] as Record<string, unknown>)
            : null;
        },
      },
      collection,
      id,
      field,
      amount,
      options,
    );
  }

  // --------------------------------------------------------------------------
  // Create Model (Table Provisioning)
  // --------------------------------------------------------------------------

  public async createModel(schemaData: SqlModelSchemaInput, force = false): Promise<void> {
    const tableName = this.resolveAndRegisterModelSchema(schemaData);

    await provisionPostgresTable(
      {
        getTable: (col) => this.getTable(col) as Table,
        raw: this.raw,
        sql: this.sql,
        provisionedTables: this._provisionedTables,
        materializedColumns: this.materializedColumns,
        tableRegistry: this.tableRegistry as Map<string, Table>,
        wrap: (op, errCode, metric, opts) => this.wrap(op, errCode, metric, opts),
      },
      schemaData as unknown as SchemaData,
      force,
    );

    // Opt-in database-enforced isolation: a new collection table gets ENABLE +
    // FORCE + the `tenant_isolation` policy in the same provisioning step, so a
    // table can never exist in RLS mode without the boundary. Off by default —
    // see `tenant-rls.ts` for why the predicate stays the default guarantee.
    const { getTenantRlsMode } = await import("@src/databases/tenant-rls");
    if ((await getTenantRlsMode()) === "enforce") {
      const result = await this.enforceTenantPolicy(tableName, "system");
      if (!result.success) {
        throw new Error(
          `RLS is enabled (TENANT_RLS_ENABLED) but could not be applied to "${tableName}": ${result.message ?? result.error?.code ?? "unknown error"}`,
        );
      }
    }
  }

  // --------------------------------------------------------------------------
  // Row-Level Security (RLS) & Multi-Tenancy
  // --------------------------------------------------------------------------

  /**
   * Sets the tenant context for the current PostgreSQL session.
   *
   * ### What this does NOT do (read before relying on it)
   * On the **shared** pool — the request path for every ordinary deployment — this
   * returns early without touching `app.tenant_id`: there is no bound connection to
   * set it on, and a session-level GUC on a pooled socket would leak to the next
   * request anyway. Request isolation therefore comes from the `tenantId` predicate
   * every tenant-owned query carries, not from RLS. `enforceTenantPolicy()` refuses
   * to report success while that is the only guarantee, and
   * `tests/integration/databases/tenant-pool-isolation.test.ts` pins the behaviour.
   *
   * The GUC is set only where a scope can actually be pinned to one connection:
   * a dedicated per-tenant pool (opted in via `setTenantPool`), or an explicit
   * transaction handle — in which case `set_config(..., true)` is transaction-local
   * and reverts on commit/rollback.
   *
   * @param tenantId - The tenant ID to set, or null to use the "global" context
   * @param sql - Optional transaction-bound handle; makes the setting transaction-local
   * @throws {Error} if the database is not connected
   */
  public async setTenantContext(
    tenantId: string | null,
    sql?: ReturnType<typeof postgres> | null,
  ): Promise<void> {
    if (!this.sql) {
      throw new Error("[PostgreSQLAdapter] Database not connected — cannot set tenant context");
    }
    // Never mutate process-wide tenant state or run session-level set_config(..., false)
    // on a pooled connection — it would leak across concurrent requests sharing the pool.
    // Only bind transaction-local GUC (`is_local = true`) on an explicit transaction handle.
    if (!sql) return;
    const value = tenantId ?? "global";
    await sql`SELECT set_config('app.tenant_id', ${value}, true)`;
  }

  /**
   * Creates or replaces a PostgreSQL Row-Level Security policy on a collection table.
   * Enables RLS on the table and creates a policy that filters rows by `tenant_id`
   * using the session-level `app.tenant_id` setting.
   *
   * This should be called from the migration/setup process, not on every query.
   * Once the policy is in place and `setTenantContext()` is called per-request,
   * PostgreSQL automatically enforces tenant isolation on every query.
   *
   * **Not wired on purpose:** the shared pool cannot bind `app.tenant_id` (see
   * `setTenantContext`) and Postgres ignores RLS for the table owner without
   * `FORCE`. This method therefore verifies after the DDL that the policy can
   * actually filter, and fails instead of returning a false success.
   *
   * @param collection - The collection name (e.g., "posts")
   * @param _tenantId - Reserved for future use; the policy uses session context
   * @returns DatabaseResult indicating success or failure
   */
  public async enforceTenantPolicy(
    collection: string,
    _tenantId: string,
  ): Promise<DatabaseResult<void>> {
    return this.wrap(
      async () => {
        const normalizedName = collection.replace(/-/g, "");
        const table = this.getTable(normalizedName);
        if (!table) {
          throw new Error(`Table for collection "${collection}" could not be resolved`);
        }
        const physicalName = getTableName(table as Table);

        // `TENANT_RLS_ENABLED` decides whether the policy is FORCEd. Forced means
        // the table owner is filtered too, which is the only way RLS is a real
        // boundary when the CMS connects as the schema owner. It also means every
        // statement on this table must run with `app.tenant_id` bound (or on a
        // `BYPASSRLS` role): an unbound context hides EVERY row.
        const { getTenantRlsMode } = await import("@src/databases/tenant-rls");
        const forceRls = (await getTenantRlsMode()) === "enforce";

        await this.raw.execute(`ALTER TABLE "${physicalName}" ENABLE ROW LEVEL SECURITY`);
        if (forceRls) {
          await this.raw.execute(`ALTER TABLE "${physicalName}" FORCE ROW LEVEL SECURITY`);
        }

        // Create or replace the tenant isolation policy.
        // The USING clause compares the table's double-quoted "tenantId" column
        // (the exact name used in CREATE TABLE — unquoted tenant_id would fold
        // to lowercase and throw 42703) with the session variable set by
        // setTenantContext(). missing_ok=true makes an unset session context
        // Drop existing policy first to ensure idempotency across migrations
        await this.raw.execute(`DROP POLICY IF EXISTS tenant_isolation ON "${physicalName}"`);
        await this.raw.execute(
          `CREATE POLICY tenant_isolation ON "${physicalName}" FOR ALL USING ("tenantId" = current_setting('app.tenant_id', true))`,
        );

        // 🔒 Verify instead of assuming. Two silent failure modes can leave a policy
        // that looks enabled while filtering nothing or everything:
        //   1. PostgreSQL never applies a table's policies to its OWNER unless
        //      `FORCE ROW LEVEL SECURITY` is set, so `ENABLE` alone is a no-op for
        //      the role the CMS normally connects as.
        //   2. `current_setting('app.tenant_id', true)` is NULL when no tenant context
        //      was bound to the connection, and `"tenantId" = NULL` is never true —
        //      with FORCE (or a non-owner role) every row disappears.
        // A security control that reports success while enforcing nothing is worse
        // than an absent one, so this fails closed and names the remediation.
        const [state] = (await this.raw.execute(
          `SELECT c.relrowsecurity AS enabled,
                  c.relforcerowsecurity AS forced,
                  pg_has_role(current_user, c.relowner, 'MEMBER') AS is_owner
             FROM pg_class c
            WHERE c.oid = to_regclass($1)`,
          [`"${physicalName}"`],
        )) as Array<{ enabled: boolean; forced: boolean; is_owner: boolean }>;

        if (!state?.enabled) {
          throw new Error(
            `RLS did not enable on "${physicalName}" — refusing to report success for a policy that cannot filter`,
          );
        }
        if (state.is_owner && !state.forced) {
          throw new Error(
            `RLS on "${physicalName}" is bypassed for the owning role (relrowsecurity is ignored for a table owner). ` +
              `Connect as a non-owner role, or FORCE ROW LEVEL SECURITY and bind app.tenant_id transaction-locally ` +
              `(set_config(..., true)) on every request — an unset app.tenant_id hides EVERY row.`,
          );
        }
      },
      "ENFORCE_TENANT_POLICY_FAILED",
      `Failed to enforce tenant policy for collection "${collection}"`,
      { isWrite: true },
    );
  }

  /**
   * Returns the current tenant context from the PostgreSQL session.
   * Reads the `app.tenant_id` session setting via `current_setting()`.
   *
   * @returns DatabaseResult containing the current tenant ID as a string,
   *          or `null` if the setting was never configured
   */
  public async getTenantContext(): Promise<DatabaseResult<string | null>> {
    return this.wrap(
      async () => {
        if (!this.sql) {
          throw new Error("[PostgreSQLAdapter] Database not connected");
        }
        const result = await this.sql.unsafe(
          `SELECT current_setting('app.tenant_id', true) AS tenant_id`,
        );
        const tenantId = (result?.[0] as { tenant_id?: unknown } | undefined)?.tenant_id;
        return typeof tenantId === "string" ? tenantId : null;
      },
      "GET_TENANT_CONTEXT_FAILED",
      "Failed to retrieve tenant context from PostgreSQL session",
    );
  }

  // --------------------------------------------------------------------------
  // Per-Tenant Connection Pool Management
  // --------------------------------------------------------------------------

  // (Removed 2026-11-07) `_evictOldestIdleTenantPool` had no caller after the
  // tenant-pool extraction; `_tenantPools.evictOldestIdle` is invoked directly.

  /**
   * Tracks query start on a dedicated tenant pool for eviction safety.
   */
  public trackTenantPoolQueryStart(tenantId: string): void {
    this._tenantPools.trackQueryStart(tenantId);
  }

  /**
   * Tracks query completion on a dedicated tenant pool.
   */
  public trackTenantPoolQueryEnd(tenantId: string): void {
    this._tenantPools.trackQueryEnd(tenantId);
  }

  /**
   * Returns a dedicated postgres.js pool for the given tenant.
   * Creates one from the base DATABASE_URL if it doesn't exist yet.
   * The pool is tagged with `application_name=tenant_{tenantId}` for
   * easy identification in pg_stat_activity.
   *
   * @param tenantId - The tenant ID to get a pool for
   * @returns A postgres.js connection pool dedicated to this tenant
   * @throws {Error} if DATABASE_URL is not configured
   */
  public getTenantPool(tenantId: string): ReturnType<typeof postgres> {
    return getPostgresTenantPool({ tenantPools: this._tenantPools }, tenantId);
  }

  /**
   * Registers a dedicated database URL for a specific tenant.
   * This allows enterprise customers to configure true database-level
   * isolation per tenant (separate host/database).
   *
   * If a pool already exists for this tenant, it is closed and replaced.
   *
   * @param tenantId - The tenant ID to assign a dedicated URL for
   * @param connectionUrl - Full PostgreSQL connection URL for this tenant
   */
  public setTenantPool(tenantId: string, connectionUrl: string): void {
    setPostgresTenantPool({ tenantPools: this._tenantPools }, tenantId, connectionUrl);
  }

  /**
   * Closes and removes the dedicated connection pool for a tenant.
   * After calling this, the tenant will fall back to the shared pool.
   *
   * @param tenantId - The tenant ID whose pool should be closed
   */
  public async closeTenantPool(tenantId: string): Promise<void> {
    if (await this._tenantPools.close(tenantId)) {
      logger.info(`Closed dedicated connection pool for tenant "${tenantId}"`);
    }
  }

  /**
   * Closes and removes ALL per-tenant dedicated connection pools.
   * Should be called during shutdown to release all database connections.
   */
  public async closeAllTenantPools(): Promise<void> {
    await this._tenantPools.closeAll();
  }
}
