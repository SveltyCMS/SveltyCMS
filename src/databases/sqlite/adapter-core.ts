/**
 * @file src/databases/sqlite/adapter-core.ts
 * @description Core functionality for SQLite adapter, optimized for performance and Windows resilience.
 */

import { logger } from "@utils/logger";
import {
  SqlAdapterCore,
  RAW_DECLINED,
  MAX_LAZY_INDEXES,
  RESERVED_DYNAMIC_COLUMNS_EXTENDED,
  SAFE_SQL_FIELD_RE,
  boundedSqlIndexName,
  collectRowColumnUnion,
  getSqlErrorMessage,
  stripUndefinedEntries,
  type DrizzleDbHandle,
  type ListIndexRequest,
  type RawFindResult,
  type RawPointWireStreamResult,
  type RawListWireStreamResult,
  type SqlModelSchemaInput,
} from "../core/sql-adapter-core";
import { getJsonDataPatch, parseJsonDataBlob } from "../core/query-primitives";
import { executeSqlAtomicIncrement } from "../core/sql-atomic-increment";
import {
  buildDynamicColumnAdditions,
  buildJsonDataReadSql,
  buildPublishedListIndexDdl,
} from "@databases/shared/sql-adapter-helpers";
import type {
  BaseEntity,
  BaseQueryOptions,
  ConnectionPoolOptions,
  DatabaseCapabilities,
  DatabaseResult,
  DatabaseId,
  DatabaseTransaction,
  EntityCreate,
  IDBAdapter,
  ISqlAdapter,
} from "../db-interface";
import type { SchemaData } from "../core/schema-data";
import { shouldMaterializeField } from "../core/drizzle-sql-helpers";
import { buildSqliteJsonPath, escapeSqliteJsonPathLabel } from "./json-path";
import { resolveSqliteAdapterPath } from "./path-resolver";
import { provisionSqliteTable } from "./schema-sync";
import { FastLRU, generateUUID } from "@utils/native-utils";
import { getTableName, type Column, type Table } from "drizzle-orm";
import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import nodePath from "node:path";
// Namespace import on purpose: exposed as `adapter.schema` (public surface, see the class field).
import * as schema from "./schema";
import { sql, type SQL } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  index,
  type SQLiteColumnBuilderBase,
} from "drizzle-orm/sqlite-core";
import {
  assertSafeSqlIdentifier,
  buildRawTenantClause,
  convertArrayDatesToISO,
  convertDatesToISO,
  createDatabaseError,
  registerTableSchema,
} from "../core/relational-utils";
import { normalizeCollectionTableName } from "../core/collection-name";
import { SQLITE_DIALECT, type SqlDialect } from "../core/sql-query-builder";
import { TransactionModule } from "./transaction-module";
import { WriteBatcher, type PendingWrite } from "./write-batcher";
import { sqliteWriteMutex } from "./write-mutex";
import { SqliteWireStreamEngine } from "./sqlite-wire-stream";
import { withMigrationLock } from "../migration-lock";
import { getHardwareProfile } from "@utils/hardware-profile";
import { PROFILE_WRITE_ENABLED, profileMark } from "@utils/write-profiler";

/**
 * PROFILE_DB=1 adds per-statement exec timing + busy-retry counters.
 * Read once: env vars are static at boot, and a per-statement `process.env`
 * lookup sits on the hot write path.
 */
const PROFILE_DB_ENABLED = typeof process !== "undefined" && process.env.PROFILE_DB === "1";

/**
 * `SVELTY_SQLITE_GROUP_COMMIT=0` disables the default-ON group-commit path:
 * single-statement writes go through `WriteBatcher` by default — writes queued
 * during one drain share a single `BEGIN IMMEDIATE … COMMIT` instead of one
 * commit each. Default ON since the measured 8c write-lane gain (create +2.94 ms /
 * update +2.23 ms tail reduction); `=0` restores the per-write commit path
 * (A/B control lane). Read once at boot — a per-statement env lookup would sit
 * on the hot write path.
 */
const SQLITE_GROUP_COMMIT_ENABLED =
  typeof process !== "undefined" && process.env.SVELTY_SQLITE_GROUP_COMMIT !== "0";

/**
 * Only DML/DDL statements may join a group transaction. Transaction-control and
 * PRAGMA statements stay on the direct mutex path — nesting a raw `BEGIN` inside
 * the batch's `BEGIN IMMEDIATE` (or running `wal_checkpoint` inside a txn) is invalid.
 */
const BATCHABLE_WRITE_RE = /^\s*(?:insert|update|delete|replace|create|drop|alter)\b/i;

/**
 * Statements that mutate the database — including CTE-prefixed DML
 * (`WITH … INSERT/UPDATE/DELETE`), pragmas and maintenance commands — must run
 * under the single-writer mutex so reads never race a writer on the connection.
 */
const SQLITE_WRITE_SQL_RE =
  /^\s*(?:with\b[\s\S]*?\b(?:insert|update|delete|replace)\b|(?:insert|update|delete|replace|create|drop|alter|pragma|vacuum|analyze|reindex|begin|commit|rollback|savepoint|release)\b)/i;

export function isSqliteWriteStatement(sqlText: string): boolean {
  return SQLITE_WRITE_SQL_RE.test(sqlText);
}

const SQLITE_STATEMENT_CACHE_CAPACITY = 1000;
const SQLITE_BUSY_TIMEOUT_DEFAULT_MS = 30_000;

// --- Types ---
import type { SQLiteConfig } from "./path-resolver";
export type { SQLiteConfig } from "./path-resolver";

/** Minimal prepared statement surface shared by `bun:sqlite` and `node:sqlite`. */
export interface SQLiteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes?: number; lastInsertRowid?: number | bigint };
  values?(...params: unknown[]): unknown[][];
  setReturnArrays?(enabled: boolean): void;
}

/** Minimal synchronous SQLite client surface shared by `bun:sqlite` and `node:sqlite`. */
export interface SQLiteClient {
  prepare(sqlText: string): SQLiteStatement;
  query?(sqlText: string): SQLiteStatement;
  exec(sqlText: string): void;
  close(): void;
  clearStatementCache?: () => void;
}

export type SQLiteDB = DrizzleDbHandle;

/** Optional SQLite profiling counters attached to `metrics` under `PROFILE_DB=1`. */
interface SqliteProfileMetrics {
  queryCount: number;
  queryTimeMs?: number;
  busyRetries?: number;
}

// Isolation for multi-threaded testing
const testWorkerContext = new AsyncLocalStorage<string>();

/**
 * 🚀 PERFORMANCE: The re-entrant FIFO write mutex now lives in `write-mutex.ts`
 * (a leaf module) so `transaction-module.ts` can share it without a runtime
 * import back into this file. Kept as a static alias for existing callers.
 */

async function getRequire() {
  try {
    const { createRequire } = await import("node:module");
    return createRequire(import.meta.url);
  } catch {
    return null;
  }
}

export abstract class SQLiteAdapterCore extends SqlAdapterCore implements ISqlAdapter {
  public type = "sqlite";
  public static readonly writeMutex = sqliteWriteMutex;
  public readonly schema = schema;

  /** tableName → INSERT SQL (no RETURNING — row is synthesized, same as PostgreSQL). */
  private _insertTemplateCache = new Map<string, { cols: string[]; sqlText: string }>();
  /** table|cols|returning|tenant → UPDATE SQL. */
  private _updateSqlCache = new Map<string, string>();

  /** Engine for Direct-to-Wire SQL JSON stream queries. */
  private _wireStreamEngine = new SqliteWireStreamEngine();

  /** Clients whose prepare()/proxy path owns a clearable statement cache. */
  protected _preparedStatementClients = new Set<SQLiteClient>();

  /**
   * Group-commit batcher (default ON, opt-out `SVELTY_SQLITE_GROUP_COMMIT=0`).
   * Lazily built per adapter instance because its runner needs this instance's
   * connection.
   */
  private _writeBatcher: WriteBatcher | null = null;

  /** Published-list partial indexes already requested (DDL is never retried per request). */
  private _publishedListIndexKeys = new Set<string>();

  /**
   * Clear all cached prepared statements (call after any DDL that changes
   * table shape: createModel, clearDatabase, migrations).
   */
  public override clearStatementCaches(): void {
    super.clearStatementCaches();
    for (const client of this._preparedStatementClients) {
      try {
        client.clearStatementCache?.();
      } catch (err: unknown) {
        logger.debug(`[SQLite] clearStatementCache failed: ${getSqlErrorMessage(err)}`);
      }
    }
    const clients = new Set<SQLiteClient>();
    if (this._sqlite) clients.add(this._sqlite);
    for (const conn of this.connections.values()) clients.add(conn.sqlite);
    for (const client of clients) {
      this._statementCaches.get(client)?.clear();
    }
    this._insertTemplateCache.clear();
    this._updateSqlCache.clear();
  }

  // --------------------------------------------------------------------------
  // Abstract hook implementations
  // --------------------------------------------------------------------------

  public get insertReturnsRows(): boolean {
    return true;
  }
  public get updateReturnsRows(): boolean {
    return true;
  }
  public get shouldJsonSerializeInPrepare(): boolean {
    return true;
  }

  /**
   * SQLite's only JSON merge primitive is `json_patch` (RFC 7396): it merges
   * nested objects recursively and drops keys patched with `null`. Patches that
   * contain either are merged in JS instead, so the observable contract stays
   * the shallow, null-keeping merge MongoDB's `$set` provides.
   */
  public override get jsonPatchMergeMode(): "operator" | "subset" {
    return "subset";
  }

  /**
   * `json_patch` merges a top-level key's object value *recursively* and deletes
   * keys whose patch value is `null` — both deviate from the shallow, null-keeping
   * contract (MongoDB `$set`). Only patches `jsonPatchNeedsJsMerge()` clears reach
   * a SQL merge here; the wrapper itself is correct for them.
   */
  public override jsonMergeWrapper(colSql: string): { prefix: string; suffix: string } {
    return { prefix: `json_patch(COALESCE(${colSql}, '{}'), `, suffix: `)` };
  }

  /**
   * Key-level JSON patch: `json_set(doc, '$.key', json(value))` per key, nested.
   *
   * `json_set` replaces exactly one top-level key, so a concurrent patch of a
   * different key survives the write. `json(?)` parses the bound text first —
   * without it the value would be stored as a JSON *string*; and a JSON `null`
   * stays a value (SQL NULL would drop the key). `COALESCE` covers a NULL column.
   * `buildSqliteJsonPath` quotes keys whose stored name contains `.`, `[` or `"`,
   * so the patch cannot be redirected into a nested member.
   */
  public override jsonKeyPatchExpression(
    colSql: string,
    entries: ReadonlyArray<readonly [string, string]>,
  ): SQL {
    let expr: SQL = sql`COALESCE(${sql.raw(colSql)}, '{}')`;
    for (const [key, jsonText] of entries) {
      expr = sql`json_set(${expr}, ${buildSqliteJsonPath(key)}, json(${jsonText}))`;
    }
    return expr;
  }

  /**
   * Read the JSON `data` column of one row for the JS merge path (the only reader
   * of a single column on this adapter). Returns null when the row is absent, which
   * the caller treats as fail-closed — a merge with nothing to merge into must not
   * write the patch as the whole document.
   */
  public override async readJsonDataColumn(
    table: unknown,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<Record<string, unknown> | null> {
    const tableName = getTableName(table as Table);
    const idColName = this.getIdColumn(table)?.name ?? "_id";
    const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "sqlite");
    const row = this.prepareAndExecute(
      buildJsonDataReadSql({
        tableName: assertSafeSqlIdentifier(tableName, "table"),
        idColumn: assertSafeSqlIdentifier(idColName, "column"),
        quote: '"',
        idPlaceholder: "?",
        tenantSql,
      }),
      "get",
      String(id),
      ...tenantParams,
    ) as { data?: unknown } | undefined;
    return parseJsonDataBlob(row?.data);
  }

  protected isMissingTableError(err: unknown): boolean {
    const e = err as {
      code?: string;
      message?: string;
      cause?: { code?: string; message?: string };
    } | null;
    const direct = e?.code === "SQLITE_ERROR" || e?.code === "ERR_SQLITE_ERROR";
    const viaCause = e?.cause?.code === "SQLITE_ERROR" || e?.cause?.code === "ERR_SQLITE_ERROR";
    const hasMsg =
      Boolean(e?.message?.includes("no such table")) ||
      Boolean(e?.cause?.message?.includes("no such table"));
    // Fallback: message-only match catches Drizzle/SQLite wrapper errors
    // that lose the SQLITE_ERROR code in the chain
    return hasMsg || direct || viaCause;
  }

  protected override async executeDynamicSql(
    db: unknown,
    sqlQuery: SQL,
    _options?: BaseQueryOptions,
  ): Promise<unknown[]> {
    try {
      const rendered = this.renderDrizzleSql(sqlQuery);
      if (rendered) {
        const rows = this.prepareAndExecute(rendered.sql, "all", ...rendered.params);
        return Array.isArray(rows) ? rows : [];
      }
    } catch {
      /* fall through to Drizzle values() */
    }
    return (db as { values: (q: SQL) => Promise<unknown[]> }).values(sqlQuery);
  }

  protected override rawExecOneSync<R = Record<string, unknown>>(
    sqlText: string,
    params: readonly unknown[],
    _options?: BaseQueryOptions,
  ): R | null {
    const rawRow = this.executePreparedStatement(sqlText, "get", params);
    return rawRow ? (rawRow as R) : null;
  }

  protected override async rawExec<R = Record<string, unknown>>(
    sqlText: string,
    params: readonly unknown[],
    _options?: BaseQueryOptions,
  ): Promise<R[] | null> {
    const rawRow = this.executePreparedStatement(sqlText, "get", params);
    return rawRow ? [rawRow as R] : [];
  }

  /**
   * Direct-to-Wire point stream optimization for SQLite:
   * Generates `{ success: true, data: { ... } }` directly inside SQLite C engine
   * via json_object and json_patch, completely bypassing V8 JS object hydration and JSON.stringify.
   */
  public override async rawFindPointWireStream(
    table: unknown,
    _collection: string,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<RawPointWireStreamResult> {
    return this._wireStreamEngine.findPointWireStream(
      this,
      table as object,
      getTableName(table as Table),
      id,
      options,
    );
  }

  /**
   * Direct-to-Wire List Streaming for SQLite (Phase 2 & 3).
   *
   * Aggregates rows directly in the SQLite engine using `json_group_array`,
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
    const tableName = getTableName(table as Table);
    if (
      !options?.transaction &&
      options?.requirePublished === true &&
      options.sortField &&
      this.getColumn(table, options.sortField)
    ) {
      const tenantClause = buildRawTenantClause(options, "sqlite");
      this.schedulePublishedListIndex(
        tableName,
        options.sortField,
        options.sortDirection === "desc" ? "desc" : "asc",
        Boolean(this.getColumn(table, "tenantId")) && tenantClause.sql.length > 0,
        Boolean(this.getColumn(table, "isDeleted")),
      );
    }
    return this._wireStreamEngine.findListWireStream(this, table as object, tableName, options);
  }

  /**
   * Raw single-statement INSERT…RETURNING for SQLite — same prepared-cache
   * reuse as rawFindById. Dates bind as epoch-ms integers (the adapter stores
   * INTEGER timestamps); objects are JSON-stringified (data column). Skips the
   * Drizzle AST build on the hot write path.
   *
   * Parameter coercion (boolean→1/0, Date→epoch ms, object→JSON text,
   * Uint8Array→binary) is handled centrally by prepareAndExecute — do NOT
   * pre-map here (double coercion cost + Uint8Array blobs would corrupt).
   */
  protected override async rawInsertReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    values: Record<string, unknown>,
    _options: BaseQueryOptions,
  ): Promise<T | null> {
    try {
      const tableName = getTableName(table as Table);
      if (Object.keys(values).length === 0) return null;
      const mSynth = PROFILE_WRITE_ENABLED ? profileMark("db:ins:synth") : null;
      const synthesized = this.synthesizeInsertRow(table, values);
      mSynth?.();
      const cols = Object.keys(synthesized);
      const cacheKey = `${tableName}|${cols.join(",")}`;
      let tpl = this._insertTemplateCache.get(cacheKey);
      if (!tpl) {
        const colList = cols.map((c) => `"${assertSafeSqlIdentifier(c, "column")}"`).join(", ");
        const placeholders = cols.map(() => "?").join(", ");
        const sqlText = `INSERT INTO "${assertSafeSqlIdentifier(tableName, "table")}" (${colList}) VALUES (${placeholders})`;
        tpl = { cols, sqlText };
        this.evictIfFull(this._insertTemplateCache);
        this._insertTemplateCache.set(cacheKey, tpl);
      }
      const params = tpl.cols.map((c) => synthesized[c]);
      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
      await this.executePreparedStatementWrite(tpl.sqlText, "run", params);
      mStmt?.();
      const mConv = PROFILE_WRITE_ENABLED ? profileMark("db:ins:conv") : null;
      const converted = convertDatesToISO(synthesized, {
        ...this.convertDatesOptions,
        table: collection,
        inPlace: true,
      }) as unknown as T;
      mConv?.();
      return converted;
    } catch {
      return null;
    }
  }

  /**
   * Raw single-statement multi-row INSERT…RETURNING for SQLite.
   * Parameter coercion (boolean→1/0, Date→epoch ms, object→JSON text) is handled centrally by prepareAndExecute.
   */
  protected override async rawInsertManyReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    batchValues: Record<string, unknown>[],
    _options: BaseQueryOptions,
  ): Promise<T[] | null> {
    try {
      const len = batchValues.length;
      if (len === 0) return [];
      const tableName = getTableName(table as Table);
      const cols = Object.keys(batchValues[0]);
      if (cols.length === 0) return null;

      const colList = cols.map((c) => `"${assertSafeSqlIdentifier(c, "column")}"`).join(", ");
      const rowPlaceholder = `(${cols.map(() => "?").join(", ")})`;
      const rowTuples: string[] = [];
      const allParams: unknown[] = [];

      for (let r = 0; r < len; r++) {
        const row = batchValues[r];
        rowTuples.push(rowPlaceholder);
        for (let c = 0; c < cols.length; c++) {
          allParams.push(row[cols[c]]);
        }
      }

      const rawSql = `INSERT INTO "${tableName}" (${colList}) VALUES ${rowTuples.join(", ")} RETURNING *`;
      // 🔬 Parity with the single-row `db:ins:stmt` above — one mark per executed
      // statement keeps N = Σ db:*:stmt ÷ ns:persist comparable for bulk inserts.
      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
      const rows = await this.executePreparedStatementWrite(rawSql, "all", allParams);
      mStmt?.();
      if (Array.isArray(rows) && rows.length > 0) {
        return convertArrayDatesToISO(rows as Record<string, unknown>[], {
          ...this.convertDatesOptions,
          table: collection,
          inPlace: true,
        }) as unknown as T[];
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Raw single-statement UPDATE…RETURNING for SQLite — same prepared-cache
   * reuse as rawInsertReturning/rawFindById. The base SqlAdapterCore.update()
   * pays Drizzle's per-call AST build + `.returning()` SQL generation
   * (~2× INSERT latency on the hot write path); this keeps UPDATE at INSERT
   * parity with one bound statement + one round trip.
   *
   * `values` is the preparedValues output with the PK already stripped; all
   * columns are bound (stable SQL text → statement-cache hits).
   *
   * skipReturning (full-document callers): runs the UPDATE without RETURNING
   * and reconstructs the row from the prepared values — the no-read-back path
   * mirrors the Drizzle branch at raw-statement cost.
   *
   * Returns null to defer to the Drizzle `.returning()` path.
   */
  protected override async rawUpdateReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    values: Record<string, unknown>,
    idCol: Column | { name: string } | undefined,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<RawFindResult<T>> {
    try {
      const columns = Object.keys(values);
      if (columns.length === 0) return RAW_DECLINED;

      const tableName = getTableName(table as Table);
      const idColName = idCol?.name || "_id";
      const params: unknown[] = [];
      for (let i = 0; i < columns.length; i++) params.push(values[columns[i]]);

      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "sqlite");
      const skipReturning = options?.skipReturning === true;
      // A live partial-update patch marker means the `data` blob must MERGE, not
      // replace. Only patches that `json_patch` expresses exactly reach this point
      // (nested objects and explicit nulls were already merged in JS by
      // `executeUpdate`), so the operator is safe here.
      const mergeJsonData = getJsonDataPatch(values) !== undefined;
      const cacheKey = `${tableName}|${columns.join(",")}|${skipReturning ? 1 : 0}|${mergeJsonData ? 1 : 0}|${tenantSql}`;
      let rawSql = this._updateSqlCache.get(cacheKey);
      if (!rawSql) {
        const setPairs: string[] = [];
        for (let i = 0; i < columns.length; i++) {
          const col = columns[i];
          const phys = this.getColumn(table, col);
          const safeCol = assertSafeSqlIdentifier(phys?.name ?? col, "column");
          setPairs.push(
            this.isJsonColumn(phys) && mergeJsonData
              ? `"${safeCol}" = json_patch(COALESCE("${safeCol}", '{}'), ?)`
              : `"${safeCol}" = ?`,
          );
        }
        const whereSql = `"${assertSafeSqlIdentifier(idColName, "column")}" = ?${tenantSql}`;
        const setSql = setPairs.join(", ");
        rawSql = skipReturning
          ? `UPDATE "${assertSafeSqlIdentifier(tableName, "table")}" SET ${setSql} WHERE ${whereSql}`
          : `UPDATE "${assertSafeSqlIdentifier(tableName, "table")}" SET ${setSql} WHERE ${whereSql} RETURNING *`;
        this.evictIfFull(this._updateSqlCache);
        this._updateSqlCache.set(cacheKey, rawSql);
      }

      params.push(String(id));
      for (let i = 0; i < tenantParams.length; i++) params.push(tenantParams[i]);

      if (skipReturning) {
        const mStmtR = PROFILE_WRITE_ENABLED ? profileMark("db:upd:stmt") : null;
        await this.executePreparedStatementWrite(rawSql, "run", params);
        mStmtR?.();
        const reconstructed = {
          ...values,
          [idColName]: id,
        } as Record<string, unknown>;
        const mConvR = PROFILE_WRITE_ENABLED ? profileMark("db:upd:conv") : null;
        const converted = convertDatesToISO(reconstructed, {
          ...this.convertDatesOptions,
          table: collection,
          inPlace: true,
        }) as unknown as T;
        mConvR?.();
        return converted;
      }

      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:upd:stmt") : null;
      const rows = await this.executePreparedStatementWrite(rawSql, "all", params);
      mStmt?.();
      if (Array.isArray(rows) && rows.length > 0) {
        const mConv = PROFILE_WRITE_ENABLED ? profileMark("db:upd:conv") : null;
        const converted = convertDatesToISO(rows[0], {
          ...this.convertDatesOptions,
          table: collection,
          inPlace: true,
        }) as unknown as T;
        mConv?.();
        return converted;
      }
      return null;
    } catch {
      return RAW_DECLINED;
    }
  }

  /**
   * Raw single-statement multi-row UPDATE…CASE…WHERE _id IN (…).
   * Provides single-statement update coalescing for SQLite, avoiding per-row statement overhead.
   */
  protected override async rawUpdateManyReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    batch: Array<{ id: DatabaseId; values: Record<string, unknown>; options: BaseQueryOptions }>,
  ): Promise<T[] | null> {
    const len = batch.length;
    if (len === 0) return [];
    try {
      const tableName = getTableName(table as Table);
      const idColName = this.getColumn(table, "_id")?.name || "_id";
      const columns = Object.keys(batch[0].values).filter(
        (c) => c !== idColName && c !== "id" && c !== "tenantId",
      );
      if (columns.length === 0) return null;

      const options = batch[0].options;
      const skipReturning = options?.skipReturning === true;
      const chunkIds = batch.map((b) => String(b.id));

      const setPairs: string[] = [];
      const params: unknown[] = [];

      for (const col of columns) {
        const phys = this.getColumn(table, col);
        const safeCol = assertSafeSqlIdentifier(phys?.name ?? col, "column");
        const jsonWrap =
          this.isJsonColumn(phys) && batch.some((b) => getJsonDataPatch(b.values) !== undefined)
            ? this.jsonMergeWrapper(`"${safeCol}"`)
            : null;

        const whens: string[] = [];
        for (let i = 0; i < len; i++) {
          whens.push("WHEN ? THEN ?");
          params.push(chunkIds[i], batch[i].values[col]);
        }
        const safeIdCol = assertSafeSqlIdentifier(idColName, "column");
        const caseSql = `CASE "${safeIdCol}" ${whens.join(" ")} ELSE "${safeCol}" END`;
        setPairs.push(
          jsonWrap
            ? `"${safeCol}" = ${jsonWrap.prefix}${caseSql}${jsonWrap.suffix}`
            : `"${safeCol}" = ${caseSql}`,
        );
      }

      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "sqlite");
      const idPlaceholders = chunkIds.map(() => "?").join(", ");
      const safeTable = assertSafeSqlIdentifier(tableName, "table");
      const safeIdCol = assertSafeSqlIdentifier(idColName, "column");
      const whereSql = `"${safeIdCol}" IN (${idPlaceholders})${tenantSql}`;
      const rawSql = skipReturning
        ? `UPDATE "${safeTable}" SET ${setPairs.join(", ")} WHERE ${whereSql}`
        : `UPDATE "${safeTable}" SET ${setPairs.join(", ")} WHERE ${whereSql} RETURNING *`;

      if (skipReturning) {
        await this.prepareAndExecuteWrite(rawSql, "run", ...params, ...chunkIds, ...tenantParams);
        const reconstructed: T[] = [];
        for (const item of batch) {
          reconstructed.push(
            convertDatesToISO(
              { ...item.values, [idColName]: item.id },
              {
                ...this.convertDatesOptions,
                table: collection,
                inPlace: true,
              },
            ) as unknown as T,
          );
        }
        return reconstructed;
      }

      const rows = await this.prepareAndExecuteWrite(
        rawSql,
        "all",
        ...params,
        ...chunkIds,
        ...tenantParams,
      );
      if (Array.isArray(rows) && rows.length > 0) {
        return convertArrayDatesToISO(rows as Record<string, unknown>[], {
          ...this.convertDatesOptions,
          table: collection,
        }) as unknown as T[];
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Raw heterogeneous bulk UPDATE for SQLite — one prepared statement instead
   * of N per-row UPDATEs (BatchModule.bulkUpdate's transactional fallback loop).
   *
   * Builds `SET "col" = CASE "_id" WHEN ? THEN ? … ELSE "col" END` for every
   * varying column (rows omitting a column fall through to ELSE), plain
   * `"constCol" = ?` for columns every row sets to the same value (updatedAt,
   * tenantId), and `WHERE "_id" IN (…)` + the parameterized tenant clause.
   *
   * Values come from prepareUpdateValues (same semantics as crud.update:
   * ISO→Date, dynamic data blob, updatedAt/tenantId stamps). Parameter
   * coercion (Date→epoch ms, boolean→1/0, object→JSON text) is handled
   * centrally by prepareAndExecute — do NOT pre-map here.
   *
   * Chunked under SQLITE_MAX_VARIABLE_NUMBER (conservative 900, matching
   * executeUpsertById) and wrapped in BEGIN IMMEDIATE/COMMIT so the batch is
   * all-or-nothing. Returns null on ANY failure — the caller then falls back
   * to the transactional per-row loop (nothing was committed).
   */
  public override async rawBulkUpdate(
    table: unknown,
    _collection: string,
    updates: Array<{ id: DatabaseId; data: Partial<Record<string, unknown>> }>,
    now: Date,
    options: BaseQueryOptions,
  ): Promise<{ modifiedCount: number } | null> {
    try {
      const batch = this.prepareBulkUpdateBatch(table, updates, now, options);
      if (!batch) return null;
      const { safeTableName, idColName, prepared, setCols } = batch;
      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "sqlite");

      // Params per row: one CASE match id per varying column (WHEN/THEN = 2
      // params) + one id in WHERE IN. Constant columns add a single param.
      const maxParams = 900;
      const maxRowsPerChunk = Math.max(1, Math.floor(maxParams / (setCols.length * 2 + 1)));

      let modifiedCount = 0;
      const runChunks = () => {
        for (let start = 0; start < prepared.length; start += maxRowsPerChunk) {
          const chunk = prepared.slice(start, start + maxRowsPerChunk);
          const chunkIds = updates.slice(start, start + maxRowsPerChunk).map((u) => String(u.id));
          const { sql: rawSql, params } = this.buildBulkUpdateCaseChunk(
            table,
            safeTableName,
            idColName,
            setCols,
            chunk,
            chunkIds,
            tenantSql,
            tenantParams,
          );
          const res = this.executePreparedStatement(rawSql, "run", params);
          modifiedCount += (res as { changes?: number })?.changes ?? 0;
        }
      };

      // Atomicity across chunks: BEGIN IMMEDIATE acquires the write lock up
      // front; unless the caller already owns a transaction (options.transaction
      // → inside Drizzle's txn). 🔒 The whole BEGIN…COMMIT span runs under the
      // write mutex (withWriteLock) so no other writer interleaves mid-span;
      // reentrant when the caller's span already holds the lock.
      return this.withWriteLock(async () => {
        if (!options.transaction) {
          this.prepareAndExecute("BEGIN IMMEDIATE", "run");
          try {
            runChunks();
            this.prepareAndExecute("COMMIT", "run");
          } catch (err) {
            try {
              this.prepareAndExecute("ROLLBACK", "run");
            } catch {
              /* already aborted */
            }
            throw err;
          }
        } else {
          runChunks();
        }

        return { modifiedCount };
      });
    } catch {
      return null;
    }
  }

  // --------------------------------------------------------------------------
  // Dynamic columns hook for collection tables
  // --------------------------------------------------------------------------

  protected override getColumnsToAdd(
    collection: string,
    tableName: string,
    cleanName: string,
  ): Map<string, string> {
    const columnsToAdd = new Map<string, string>();
    if (this._provisionedTables.has(collection)) {
      columnsToAdd.set("collection", "text");
      columnsToAdd.set("slug", "text");
      columnsToAdd.set("locale", "text");
      columnsToAdd.set("publishedAt", "integer");
    }
    // 🚀 ROW-STORE HYBRID: materialized scalar columns (populated by
    // createModel — covers benchmark/auto-provisioned collections that have
    // no content_nodes structure row).
    const fromMap =
      this.materializedColumns.get(collection) ||
      this.materializedColumns.get(tableName) ||
      this.materializedColumns.get(cleanName);
    if (fromMap) {
      for (const [name, type] of fromMap.entries()) {
        if (!columnsToAdd.has(name)) columnsToAdd.set(name, type);
      }
    }

    try {
      const client = this._sqlite ? this.sqlite : null;
      if (client) {
        let row: { data?: unknown } | undefined;
        if (client.query) {
          row = client
            .query(`SELECT data FROM content_nodes WHERE _id = ? LIMIT 1`)
            .get(cleanName) as { data?: unknown } | undefined;
        } else if (client.prepare) {
          row = client
            .prepare(`SELECT data FROM content_nodes WHERE _id = ? LIMIT 1`)
            .get(cleanName) as { data?: unknown } | undefined;
        }
        if (row?.data) {
          const nodeData = (typeof row.data === "string" ? JSON.parse(row.data) : row.data) as {
            collectionDef?: unknown;
          };
          let def = nodeData.collectionDef;
          if (def) {
            if (typeof def === "string") def = JSON.parse(def);
            const defObj = def as { fields?: unknown } | null;
            if (defObj && Array.isArray(defObj.fields)) {
              for (const rawField of defObj.fields) {
                const field = rawField as {
                  db_fieldName?: string;
                  label?: string;
                  type?: string;
                };
                // Row-store hybrid: every scalar field becomes a column
                // (indexed/unique fields too, when scalar-shaped).
                if (shouldMaterializeField(field)) {
                  const fieldName = field.db_fieldName || field.label;
                  if (fieldName && !columnsToAdd.has(fieldName)) {
                    let colType = "text";
                    if (field.type === "number" || field.type === "integer") {
                      colType = "integer";
                    } else if (field.type === "boolean") {
                      colType = "boolean";
                    }
                    columnsToAdd.set(fieldName, colType);
                  }
                }
              }
            }
          }
        }
      }
    } catch {
      /* Safe fallback */
    }

    return columnsToAdd;
  }

  // --------------------------------------------------------------------------
  // getJsonField
  // --------------------------------------------------------------------------

  public getJsonField(field: string): SQL {
    // Quote each path segment individually: a plain field name is matched literally,
    // and a DOTTED path resolves NESTED keys — parity with PostgreSQL
    // (`data#>>'{meta,lang}'`) and MariaDB (`$.meta.lang`). The previous form quoted
    // the whole string (`$."meta.lang"`), i.e. one literal key named "meta.lang",
    // so a dotted filter matched nothing on SQLite while it worked on the other
    // engines. The path is BOUND as a parameter (never interpolated), so a field
    // name cannot inject SQL; each label is escaped per SQLite's JSON-path grammar
    // (`\` and `"`) via the shared helper.
    let path = "$";
    for (const segment of field.split(".")) {
      path += `."${escapeSqliteJsonPathLabel(segment)}"`;
    }
    return sql`json_extract(data, ${path})`;
  }

  // --------------------------------------------------------------------------
  // createDynamicTableDefinition
  // --------------------------------------------------------------------------

  public createDynamicTableDefinition(name: string, columnsToAdd?: Map<string, string>) {
    const booleanCols: string[] = ["isDeleted"];
    const columns: Record<string, SQLiteColumnBuilderBase> = {
      _id: text("_id").primaryKey().notNull(),
      tenantId: text("tenantId"),
      data: text("data").notNull().default("{}"),
      status: text("status").notNull().default("draft"),
      isDeleted: integer("isDeleted", { mode: "boolean" }).notNull().default(false),
      // Soft-delete audit pair (parity with Mongo): written by crud.delete/deleteMany
      // so the trash can show who deleted an entry and when.
      deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
      deletedBy: text("deletedBy"),
      createdAt: integer("createdAt", { mode: "timestamp_ms" })
        .notNull()
        .default(sql`(strftime('%s','now')*1000)`),
      updatedAt: integer("updatedAt", { mode: "timestamp_ms" })
        .notNull()
        .default(sql`(strftime('%s','now')*1000)`),
      // 🚀 ROW-STORE PARITY: the provisioning DDL adds these four materialized
      // columns to EVERY collection table (createModel base DDL). They must be
      // in the Drizzle def too, otherwise the read SELECT (built from the def)
      // omits them — the "ghost column" class: writes persisted slug/… to the
      // physical column while the API read served rows without them.
      collection: text("collection"),
      slug: text("slug"),
      locale: text("locale"),
      publishedAt: integer("publishedAt", { mode: "timestamp_ms" }),
    };

    const extra = buildDynamicColumnAdditions(columnsToAdd, RESERVED_DYNAMIC_COLUMNS_EXTENDED);
    for (const col of extra.columns) {
      if (col.kind === "boolean") {
        columns[col.name] = integer(col.name, { mode: "boolean" });
      } else if (col.kind === "integer") {
        columns[col.name] = integer(col.name);
      } else {
        columns[col.name] = text(col.name);
      }
    }
    booleanCols.push(...extra.booleanColumns);

    registerTableSchema(name, Object.keys(columns), booleanCols);

    return sqliteTable(name, columns, (t) => {
      const idxs = [
        index(`${name}_tenant_idx`).on(t.tenantId),
        index(`${name}_status_idx`).on(t.status),
        index(`${name}_updated_idx`).on(t.updatedAt),
        // The keyset tiebreaker variants (`..._tenant_status_updated_id`,
        // `..._tenant_updated_id`) are provisioned by createModel and subsume the
        // plain 2/3-column twins, which are no longer created (see createModel).
      ];
      if (columnsToAdd) {
        for (const colName of columnsToAdd.keys()) {
          if (t[colName]) idxs.push(index(`${name}_${colName}_idx`).on(t[colName]));
        }
      }
      return idxs;
    });
  }

  // --------------------------------------------------------------------------
  // Override insertMany — raw multi-VALUES INSERT fast path
  // --------------------------------------------------------------------------

  override async insertMany<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>[],
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T[]>> {
    if (!data || data.length === 0) return { success: true, data: [] };
    return this.wrap(
      async () => {
        const table = this.getTable(collection);
        if (!table) throw new Error(`Collection table not found: ${collection}`);
        const now = new Date();
        const len = data.length;
        const batchValues: Record<string, unknown>[] = Array.from({ length: len });
        for (let i = 0; i < len; i++) {
          const item = data[i];
          const id = ((item as { _id?: DatabaseId })?._id || generateUUID()) as DatabaseId;
          batchValues[i] = this.prepareValues(table, item, id, now, options);
        }

        // When already inside an outer transaction (seed multi-batch / explicit txn),
        // do not nest another BEGIN — SQLite forbids nested transactions and it
        // doubles fsync cost. RETURNING is skipped only when the caller opted in
        // explicitly (testing.ts seeds pass skipReturning: true) — the ambient
        // BENCHMARK env check was removed so benchmarks measure the production path.
        const skipReturning = options?.skipReturning === true;
        const inOuterTxn = Boolean(options?.transaction);

        // 🚀 RAW FAST PATH: single multi-VALUES INSERT is atomic on SQLite, so
        // the explicit BEGIN/COMMIT wrapper is unnecessary. One prepared
        // statement (stable SQL text → statement cache) beats the Drizzle AST
        // for 100 rows. Chunked below SQLite's bind-parameter limit (10,000).
        // Falls back to the Drizzle path on any error or outer-transaction use.
        if (!inOuterTxn) {
          // 🛡️ Partial-write guard: once ANY chunk executed, falling back to
          // Drizzle would re-insert the already-committed rows (PK collisions /
          // duplicates). Only a clean pre-write failure may fall through.
          let executedChunks = 0;
          try {
            // Union of column keys across rows — rows may omit optional
            // physical columns (status/slug/…) and the column default applies.
            const cols = new Set<string>(collectRowColumnUnion(batchValues));
            // prepareValues omits createdAt when the caller supplies _id, and
            // the physical SQLite DDL has no createdAt default — always write
            // both timestamps (undefined rows are filled in the bind loop).
            cols.add("createdAt");
            cols.add("updatedAt");
            if (cols.size > 0) {
              const colListArr = Array.from(cols);
              const colCount = colListArr.length;
              // SQLite 3.51+ allows up to 32,766 bind params; 10,000 keeps
              // 100–800 row batches in ONE atomic INSERT (1 WAL commit instead
              // of 2+ under the old 900-param ceiling).
              const maxParams = 10_000;
              const chunkSize = Math.max(1, Math.floor(maxParams / colCount));
              const tableName = getTableName(table as Table);
              const colList = colListArr
                .map((c) => `"${assertSafeSqlIdentifier(c, "column")}"`)
                .join(", ");
              const rowPlaceholder = `(${Array.from({ length: colCount }, () => "?").join(", ")})`;
              const nowMs = now.getTime();
              // Precompute per-column fallback defaults once (avoids 1,000+ string compares per batch)
              const colDefaults = colListArr.map((c) => {
                if (c === "createdAt" || c === "updatedAt") return nowMs;
                if (c === "isDeleted") return 0;
                if (c === "status") return "draft";
                if (c === "data") return "{}";
                return null;
              });
              const rowsOut: Record<string, unknown>[] = [];
              for (let start = 0; start < len; start += chunkSize) {
                const end = Math.min(len, start + chunkSize);
                const chunkLen = end - start;
                const params: unknown[] = [];
                params.length = chunkLen * colCount;
                let pIdx = 0;
                for (let r = start; r < end; r++) {
                  const row = batchValues[r];
                  for (let c = 0; c < colCount; c++) {
                    const v = row[colListArr[c]];
                    if (v === undefined) {
                      params[pIdx++] = colDefaults[c];
                    } else if (v instanceof Date) {
                      params[pIdx++] = v.getTime();
                    } else if (typeof v === "boolean") {
                      params[pIdx++] = v ? 1 : 0;
                    } else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
                      params[pIdx++] = JSON.stringify(v);
                    } else {
                      params[pIdx++] = v;
                    }
                  }
                }
                const valuesSql = Array.from({ length: chunkLen }, () => rowPlaceholder).join(", ");
                const sqlText = `INSERT INTO "${tableName}" (${colList}) VALUES ${valuesSql}${skipReturning ? "" : " RETURNING *"}`;
                const rawRows = await this.executePreparedStatementWrite(
                  sqlText,
                  skipReturning ? "run" : "all",
                  params,
                );
                executedChunks++;
                if (Array.isArray(rawRows) && rawRows.length > 0) {
                  rowsOut.push(...(rawRows as Record<string, unknown>[]));
                }
              }
              if (skipReturning) {
                // Seed / system-bulk callers don't consume the rows — returning
                // the prepared values WITHOUT JSON.parse/flatten conversion
                // halves the per-row bulk cost (the conversion was previously
                // identical on both paths, making skipReturning a no-op win).
                return batchValues as unknown as T[];
              }
              if (rowsOut.length === len) {
                return convertArrayDatesToISO(rowsOut, {
                  table: collection,
                  inPlace: true,
                }) as unknown as T[];
              }
              // RETURNING mismatch after committed chunks — re-inserting via
              // the Drizzle path would duplicate the committed rows.
              if (executedChunks > 0) {
                throw new Error(
                  `Partial insertMany write for "${collection}" (${rowsOut.length}/${len} rows returned)`,
                );
              }
            }
          } catch (rawErr) {
            if (executedChunks > 0) {
              // Chunks already committed — re-running via Drizzle would throw
              // SQLITE_CONSTRAINT_PRIMARYKEY or duplicate rows. Fail instead.
              throw rawErr;
            }
            /* fall through to the Drizzle path below (nothing written yet) */
          }
        }

        const runInsert = async (dbOrTx: DrizzleDbHandle): Promise<T[]> => {
          const query = dbOrTx.insert(table).values(batchValues);
          if (!skipReturning) {
            // SQLite 3.51+ always supports RETURNING: surface a failure instead
            // of silently re-executing the INSERT without a result set.
            if (!query.returning) {
              throw new Error(`SQLite INSERT ... RETURNING unavailable for "${collection}"`);
            }
            const results = await query.returning();
            return convertArrayDatesToISO(results as Record<string, unknown>[], {
              table: collection,
            }) as unknown as T[];
          }
          await query;
          return convertArrayDatesToISO(batchValues, {
            table: collection,
          }) as unknown as T[];
        };

        const db = this.getDrizzleInstance(options);
        if (inOuterTxn || !db.transaction) {
          return await runInsert(db);
        }
        // 🔒 TRANSACTION SPAN: the Drizzle BEGIN…COMMIT fallback runs under the
        // write mutex so no other writer interleaves mid-transaction.
        return await this.withWriteLock(() => db.transaction!((tx) => runInsert(tx)));
      },
      "INSERT_MANY_FAILED",
      undefined,
      { ...options, isWrite: true },
    );
  }

  // --------------------------------------------------------------------------
  // SQLite State & Connection
  // --------------------------------------------------------------------------

  protected _sqlite: SQLiteClient | null = null;
  protected _db: SQLiteDB | null = null;
  /** Absolute path of the main database file (used to size the `-wal` sidecar). */
  protected _resolvedDbPath: string | null = null;
  protected connections = new Map<
    string,
    { sqlite: SQLiteClient; db: SQLiteDB; statementCache: FastLRU<string, SQLiteStatement> }
  >();
  /**
   * Per-connection prepared-statement caches. A prepared statement belongs to
   * the Database/DatabaseSync handle that created it, so caches are keyed by
   * client — primary and worker/tenant connections never share statements. Each
   * cache is a bounded LRU: at the cap the coldest statement is evicted so hot
   * statements are not re-prepared while stale ones stay resident.
   */
  private _statementCaches = new WeakMap<SQLiteClient, FastLRU<string, SQLiteStatement>>();

  private getStatementCache(client: SQLiteClient): FastLRU<string, SQLiteStatement> {
    let cache = this._statementCaches.get(client);
    if (!cache) {
      cache = new FastLRU<string, SQLiteStatement>(SQLITE_STATEMENT_CACHE_CAPACITY);
      this._statementCaches.set(client, cache);
    }
    return cache;
  }

  protected state: "idle" | "connecting" | "connected" | "closing" | "closed" = "idle";
  protected config: string | SQLiteConfig = "";

  public get sqlite(): SQLiteClient {
    if (!this._sqlite)
      throw new Error(`[SQLite] Database client not initialized (state: ${this.state})`);
    const worker = testWorkerContext.getStore();
    if (worker && process.env.TEST_MODE === "true") {
      const conn = this.connections.get(worker);
      if (conn) return conn.sqlite;
    }
    return this._sqlite;
  }

  public getClient(): SQLiteClient {
    return this.sqlite;
  }

  public get db(): SQLiteDB {
    if (!this.isConnected()) {
      const worker = testWorkerContext.getStore();
      if (!(worker && process.env.TEST_MODE === "true")) {
        throw new Error(`[SQLite] Database connection not established (state: ${this.state})`);
      }
    }
    const worker = testWorkerContext.getStore();
    if (worker && process.env.TEST_MODE === "true") {
      const conn = this.connections.get(worker);
      if (conn) return conn.db;
      if (process.env.BENCHMARK_DEBUG === "true") {
        logger.warn(
          `[SQLite] Test worker ${worker} requested DB but connection not ready. Falling back.`,
        );
      }
      return this._db!;
    }
    return this._db!;
  }

  // --------------------------------------------------------------------------
  // Write Serialization — single-writer safety for SQLite
  // --------------------------------------------------------------------------
  // The write mutex is NO LONGER held for the whole `wrap` body: CPU-only work
  // (prepareValues, row synthesis, hooks) must not serialize other writers.
  // Instead, single-statement writes lock at the statement level
  // (prepareAndExecuteWrite) and multi-statement transaction spans lock
  // explicitly via withWriteLock. Inheriting `BaseAdapter.wrap` directly keeps
  // skipMeta writes free of an extra async hop.

  /**
   * Write critical-section hook — runs `fn` under the SQLite single-writer
   * mutex. Use for multi-statement transaction spans (BEGIN…COMMIT).
   * Reentrant via AsyncLocalStorage: nested calls inside an active span
   * (e.g. writes inside the TransactionModule) execute directly.
   */
  public override withWriteLock<T>(fn: () => T | Promise<T>): Promise<T> {
    return SQLiteAdapterCore.writeMutex.runExclusive(async () => fn());
  }

  // --------------------------------------------------------------------------
  // Connection
  // --------------------------------------------------------------------------

  private isReadonlyConnection(dbPath: string): boolean {
    const config = typeof this.config === "object" && this.config !== null ? this.config : null;
    return Boolean(config?.readonly) || dbPath.includes("mode=ro");
  }

  private resolveBusyTimeoutMs(): number {
    const raw = process.env.SQLITE_BUSY_TIMEOUT?.trim();
    if (raw && /^\d+$/.test(raw)) {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed) && parsed <= 2_147_483_647) return parsed;
    }
    return SQLITE_BUSY_TIMEOUT_DEFAULT_MS;
  }

  private closeDriverQuietly(sqlite: SQLiteClient): void {
    try {
      sqlite.close();
    } catch (err: unknown) {
      logger.debug(`[SQLite] Failed to close driver during cleanup: ${getSqlErrorMessage(err)}`);
    }
  }

  /** Feed `sqlite_stat1` for the query planner before the connection closes. */
  private finalizeConnectionStats(client: SQLiteClient): void {
    try {
      client.exec("PRAGMA analysis_limit=400");
      client.exec("PRAGMA optimize");
    } catch (err: unknown) {
      logger.debug(`[SQLite] PRAGMA optimize on close failed: ${getSqlErrorMessage(err)}`);
    }
  }

  /**
   * Reads `sqlite_version()` and fails closed on any unreadable/empty/malformed
   * answer or an engine below the 3.51 floor. A probe error is never swallowed:
   * an unknown engine cannot be trusted to support the RETURNING/JSON features
   * the adapter uses unconditionally.
   */
  private assertSupportedSqliteVersion(sqlite: SQLiteClient): void {
    const requirement =
      "SveltyCMS requires SQLite 3.51.0+ (3.51–3.54, bundled in Node 24.22+ / Bun 1.3.12+).";
    let verRow: unknown;
    try {
      if (typeof sqlite.query === "function") {
        verRow = sqlite.query("SELECT sqlite_version() AS ver").get();
      } else if (typeof sqlite.prepare === "function") {
        verRow = sqlite.prepare("SELECT sqlite_version() AS ver").get();
      } else {
        throw new Error("driver exposes neither query() nor prepare()");
      }
    } catch (error: unknown) {
      throw new Error(
        `Unable to read SQLite engine version: ${getSqlErrorMessage(error)}. ${requirement}`,
      );
    }

    const verRaw = (verRow as { ver?: unknown } | null | undefined)?.ver;
    const verStr = typeof verRaw === "string" ? verRaw.trim() : "";
    const rawLabel = typeof verRaw === "string" ? JSON.stringify(verRaw) : String(verRaw);
    const parts = verStr.split(".");
    if (verStr.length === 0 || parts.length < 2 || parts.some((part) => !/^\d+$/.test(part))) {
      throw new Error(
        `Unable to determine SQLite engine version (got ${rawLabel}). ${requirement}`,
      );
    }
    const major = Number(parts[0]);
    const minor = Number(parts[1]);
    if (!Number.isFinite(major) || !Number.isFinite(minor)) {
      throw new Error(
        `Unable to determine SQLite engine version (got ${rawLabel}). ${requirement}`,
      );
    }
    if (major < 3 || (major === 3 && minor < 51)) {
      throw new Error(`Unsupported SQLite engine version (${verStr}): ${requirement}`);
    }
  }

  async connect(connectionString: string, options?: unknown): Promise<DatabaseResult<void>>;
  async connect(poolOptions: ConnectionPoolOptions): Promise<DatabaseResult<void>>;
  public async connect(
    config?: string | SQLiteConfig | ConnectionPoolOptions,
    _options?: unknown,
  ): Promise<DatabaseResult<void>> {
    let finalConfig: string | SQLiteConfig = (config ?? "") as string | SQLiteConfig;

    if (!finalConfig) {
      const { getDatabaseConnectionString } = await import("../config-state");
      finalConfig = getDatabaseConnectionString();
    }

    if (this.state === "connected") {
      const currentPath = await this.resolvePath(this.config);
      const newPath = await this.resolvePath(finalConfig);
      if (currentPath === newPath) {
        return { success: true, data: undefined };
      }
      await this.disconnect();
    }

    this.state = "connecting";
    let driver: { sqlite: SQLiteClient; db: SQLiteDB } | null = null;

    try {
      this.config = finalConfig;
      const dbPath = await this.resolvePath(finalConfig);
      driver = await this.createDriver(dbPath);

      // Version floor is checked before pragmas touch the engine; a rejected
      // driver is closed and never left bound to the adapter.
      this.assertSupportedSqliteVersion(driver.sqlite);
      this.applyPragmas(driver.sqlite, {
        readonly: this.isReadonlyConnection(dbPath),
        inMemory: dbPath === ":memory:",
      });

      this._sqlite = driver.sqlite;
      this._db = driver.db;
      this._resolvedDbPath = dbPath;
      this.state = "connected";
      this.metrics.queryCount = 0;
      this.metrics.errorCount = 0;

      if (process.env.BENCHMARK_DEBUG === "true") {
        logger.info(`[SQLite] Connected -> ${dbPath}`);
      }
      this.connected = true;
      return { success: true, data: undefined };
    } catch (error) {
      if (driver) {
        this._preparedStatementClients.delete(driver.sqlite);
        this._statementCaches.delete(driver.sqlite);
        this.closeDriverQuietly(driver.sqlite);
      }
      this._sqlite = null;
      this._db = null;
      this._resolvedDbPath = null;
      this.state = "idle";
      this.connected = false;
      return this.handleError(error, "CONNECTION_FAILED");
    }
  }

  public async disconnect(): Promise<DatabaseResult<void>> {
    try {
      this.state = "closing";
      for (const timer of this.pendingIndexTimers) {
        clearTimeout(timer);
      }
      this.pendingIndexTimers.clear();
      this._versionCache = null;

      const client = this._sqlite;
      const dbPath = this._resolvedDbPath;
      if (client && dbPath && dbPath !== ":memory:" && !this.isReadonlyConnection(dbPath)) {
        this.finalizeConnectionStats(client);
      }

      this._resolvedDbPath = null;
      this.clearStatementCaches();
      if (client) {
        this._preparedStatementClients.delete(client);
        this._statementCaches.delete(client);
      }
      client?.close();

      for (const conn of this.connections.values()) {
        conn.statementCache.clear();
        conn.sqlite.close();
      }
      this.connections.clear();
      this._preparedStatementClients.clear();
      this._sqlite = null;
      this._db = null;
      this.state = "closed";
      if (this.connected) {
        if (process.env.BENCHMARK_DEBUG === "true") logger.info("[SQLite] Disconnected");
        this.connected = false;
      }
      return { success: true, data: undefined };
    } catch (error) {
      return this.handleError(error, "DISCONNECT_FAILED");
    }
  }

  public override isConnected(): boolean {
    return this.connected && this._sqlite !== null;
  }

  /**
   * Covering index for a query-builder list sorted by a physical column other
   * than `updatedAt`. Deferred one tick so the read that discovered the sort
   * does not wait on the build.
   */
  private readonly pendingIndexTimers = new Set<ReturnType<typeof setTimeout>>();

  /** Defer non-blocking DDL execution so index creation never stalls the active read path. */
  private deferIndexDdl(ddl: string, label: string): void {
    const timer = setTimeout(() => {
      this.pendingIndexTimers.delete(timer);
      if (!this.connected || !this._sqlite || this.state !== "connected") return;
      void this.prepareAndExecuteWrite(ddl, "run").catch((err: unknown) => {
        logger.debug(
          `[SQLite] ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, 0);
    timer.unref?.();
    this.pendingIndexTimers.add(timer);
  }

  protected override scheduleListSortIndex(tableName: string, plan: ListIndexRequest): void {
    const spec = this.buildListSortIndexSpec(tableName, plan);
    if (!spec) return;
    const ddl = `CREATE INDEX IF NOT EXISTS "${spec.indexName}" ON "${spec.safeTable}" ${spec.cols}`;
    this.deferIndexDdl(ddl, `list index for ${tableName}.${plan.column}`);
  }

  /**
   * Lazily provision a SQLite partial covering index matching published-list
   * wire queries (`WHERE status IN ('publish','published') [AND isDeleted = 0]`).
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
    const key = `${tableName}|${column}|${withTenant ? 1 : 0}|${hasDeleted ? 1 : 0}`;
    if (this._publishedListIndexKeys.has(key)) return;
    if (this._publishedListIndexKeys.size >= MAX_LAZY_INDEXES) return;
    this._publishedListIndexKeys.add(key);

    const { ddl } = buildPublishedListIndexDdl({
      dialect: "sqlite",
      tableName,
      column,
      direction,
      withTenant,
      hasDeleted,
      safeName: boundedSqlIndexName,
    });
    this.deferIndexDdl(ddl, `published list index for ${tableName}.${column}`);
  }

  public override get sqlDialect(): SqlDialect {
    return SQLITE_DIALECT;
  }

  /**
   * Run a compiled list/count statement on the prepared statement cache.
   * Direct invocation bypasses regex branching and wrapper allocation in `raw.execute`.
   */
  public override async executeCompiled(
    sqlText: string,
    params: readonly unknown[],
    _options?: BaseQueryOptions,
  ): Promise<unknown[]> {
    const rows = this.executePreparedStatement(sqlText, "all", params);
    return Array.isArray(rows) ? rows : [];
  }

  public transaction = async <T>(
    fn: (transaction: DatabaseTransaction) => Promise<DatabaseResult<T>>,
    options?: { timeout?: number; isolationLevel?: string },
  ): Promise<DatabaseResult<T>> => {
    const module = new TransactionModule(this);
    return module.execute(
      fn,
      options as
        | {
            isolationLevel?:
              | "READ UNCOMMITTED"
              | "READ COMMITTED"
              | "REPEATABLE READ"
              | "SERIALIZABLE";
          }
        | undefined,
    );
  };

  // --------------------------------------------------------------------------
  // Provisioning
  // --------------------------------------------------------------------------

  protected _provisioned = false;
  protected _provisionPromise: Promise<void> | null = null;

  public async provision() {
    if (this._provisioned) return;
    if (this._provisionPromise) return this._provisionPromise;

    this._provisionPromise = (async () => {
      try {
        const { bootstrapSystemSchema } = await import("../core/system-schema-bootstrap");
        const bootstrap = async () => {
          await bootstrapSystemSchema("sqlite", this._sqlite);
        };
        const inMemory = this._resolvedDbPath === ":memory:";
        if (inMemory) {
          // The file lock only serialises shared on-disk databases. A `:memory:`
          // database is private to this process, so a competing Vitest worker
          // winning the lock does NOT create these tables — the loser used to
          // mark itself provisioned and fail later with "no such table:
          // content_drafts". Bootstrap unconditionally instead.
          await bootstrap();
        } else {
          // 🛡️ HARDENING: File-based lock so only one instance runs boot provisioning
          await withMigrationLock(this as unknown as IDBAdapter, "sqlite", bootstrap);
        }
        await this._warmTableRegistry();
        this._provisioned = true;
      } catch (err: unknown) {
        logger.error(`[SQLite] Provisioning failed: ${getSqlErrorMessage(err)}`);
        this._provisionPromise = null;
        throw err;
      }
    })();
    return this._provisionPromise;
  }

  public async ensureAuth() {
    await this.provision();
  }
  public async ensureSystem() {
    await this.provision();
  }
  public async ensureMedia() {
    await this.provision();
  }
  public async ensureContent() {
    await this.provision();
  }
  public async ensureMonitoring() {
    await this.provision();
  }
  public async ensureCollections() {
    await this.provision();
  }

  private async _warmTableRegistry(): Promise<void> {
    const client = this._sqlite;
    if (!client) return;
    try {
      let rows: Array<{ _id?: unknown; data?: unknown }> = [];
      if (client.query) {
        rows = client
          .query("SELECT _id, data FROM content_nodes WHERE _id NOT LIKE 'system_%'")
          .all() as Array<{ _id?: unknown; data?: unknown }>;
      } else if (client.prepare) {
        rows = client
          .prepare("SELECT _id, data FROM content_nodes WHERE _id NOT LIKE 'system_%'")
          .all() as Array<{ _id?: unknown; data?: unknown }>;
      }
      let warmed = 0;
      for (const row of rows) {
        const collectionName = normalizeCollectionTableName(String(row._id));
        if (this.tableRegistry.has(collectionName)) continue;
        try {
          const table = this.getTable(collectionName);
          // The warm path intentionally skips createModel's DDL (cold-start fast
          // path), so a table provisioned before the soft-delete audit columns
          // existed must be widened here — the write path now sets them.
          await this.ensureSoftDeleteColumns(getTableName(table as Table));
          this._provisionedTables.add(collectionName);
          warmed++;
        } catch {
          /* skip */
        }
      }
      if (warmed > 0) {
        logger.info(
          `[SQLite] Table registry pre-warmed: ${warmed} collections ready (zero-DB request path)`,
        );
      }
    } catch {
      /* non-critical */
    }
  }

  /**
   * Adds the soft-delete audit columns to an existing collection table.
   * Idempotent: a boot with both columns present pays one PRAGMA and no ALTER.
   */
  private async ensureSoftDeleteColumns(physicalName: string): Promise<void> {
    const required = [
      { name: "deletedAt", type: "INTEGER" },
      { name: "deletedBy", type: "TEXT" },
    ];
    let existing: Set<string>;
    try {
      const info = this.prepareAndExecute(`PRAGMA table_info("${physicalName}")`, "all");
      if (!Array.isArray(info)) return;
      existing = new Set(
        info.map((column) => String((column as { name?: unknown } | null)?.name ?? "")),
      );
    } catch {
      // Table may not exist yet; createModel provisions it with both columns.
      return;
    }
    for (const column of required) {
      if (existing.has(column.name)) continue;
      try {
        await this.raw.execute(
          `ALTER TABLE "${physicalName}" ADD COLUMN "${column.name}" ${column.type}`,
        );
      } catch {
        /* column may already exist / ALTER unsupported on the proxy driver */
      }
    }
  }

  // --------------------------------------------------------------------------
  // Worker Test Connection
  // --------------------------------------------------------------------------

  public async initWorkerConnection(index: string): Promise<void> {
    if (this.connections.has(index)) return;
    const base = await this.resolvePath(this.config);
    const ext = nodePath.extname(base);
    // The base may resolve WITHOUT an extension (config-fallback path builds
    // `<folder>/<dbName>`). extname would be "" and replace() would then
    // PREPEND the suffix to the absolute path → an invalid worker file
    // (e.g. `_test_0D:/...`). Guard so the worker file always gets a real name.
    const workerPath = ext
      ? base.replace(ext, `_test_${index}${ext}`)
      : `${base}_test_${index}.sqlite`;
    const { sqlite, db } = await this.createDriver(workerPath);
    this.applyPragmas(sqlite, {
      readonly: this.isReadonlyConnection(workerPath),
      inMemory: workerPath === ":memory:",
    });
    const statementCache = new FastLRU<string, SQLiteStatement>(SQLITE_STATEMENT_CACHE_CAPACITY);
    this._statementCaches.set(sqlite, statementCache);
    this.connections.set(index, {
      sqlite,
      db,
      statementCache,
    });
  }

  public runInWorkerContext<T>(index: string, fn: () => T): T {
    return testWorkerContext.run(index, fn);
  }

  // --------------------------------------------------------------------------
  // Health & Diagnostics
  // --------------------------------------------------------------------------

  public async isEmpty(): Promise<DatabaseResult<boolean>> {
    return this.wrap(async () => {
      const tables = this.prepareAndExecute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        "all",
      ) as unknown[];
      return tables.length === 0;
    }, "CHECK_EMPTY_FAILED");
  }

  private _versionCache: string | null = null;

  public async getVersion(): Promise<DatabaseResult<string>> {
    if (this._versionCache) {
      return { success: true, data: this._versionCache };
    }
    return this.wrap(async () => {
      const row = this.prepareAndExecute("SELECT sqlite_version() as version", "get") as {
        version: string;
      };
      const ver = row.version;
      this._versionCache = ver;
      return ver;
    }, "GET_VERSION_FAILED");
  }

  // --------------------------------------------------------------------------
  // prepareAndExecute — internal SQLite execution helper
  // --------------------------------------------------------------------------

  public prepareAndExecute(
    sqlText: string,
    method: "all" | "get" | "run" | "values" = "all",
    ...params: unknown[]
  ): unknown {
    return this.executePreparedStatement(sqlText, method, params);
  }

  public executePreparedStatement(
    sqlText: string,
    method: "all" | "get" | "run" | "values" = "all",
    params: readonly unknown[] = [],
  ): unknown {
    const client = this.sqlite;
    const cache = this.getStatementCache(client);
    let stmt = cache.get(sqlText);
    if (!stmt) {
      stmt = client.prepare(sqlText);
      // Eviction is the LRU's job: reaching the cap evicts the least-recently
      // used statement instead of freezing admission (which re-prepared hot
      // statements while stale ones stayed resident).
      cache.set(sqlText, stmt);
    }
    this.metrics.queryCount++;
    // 🎯 PROFILE_DB=1: exec timing + busy-retry counts (WAL checkpoint stalls /
    // lock contention are invisible per request without this). Zero overhead
    // when the env flag is unset.
    const profileDb = PROFILE_DB_ENABLED;
    const t0 = profileDb ? performance.now() : 0;
    try {
      // node:sqlite only binds null/number/bigint/string/Uint8Array — JS
      // booleans throw "Provided value cannot be bound". Coerce once here so
      // every raw path (insert/update/bulk/atomic) binds like the Drizzle path:
      // - booleans → 1/0
      // - Dates → epoch ms (never JSON.stringify, which yields a quoted string
      //   that integer timestamp columns reject)
      // - Uint8Array/Buffer → kept binary (JSON.stringify would corrupt blobs
      //   into {"type":"Buffer",...} text)
      // - plain objects → JSON text
      const len = params.length;
      let bound: readonly unknown[] = params;
      if (len > 0) {
        let needsCoerce = false;
        for (let i = 0; i < len; i++) {
          const p = params[i];
          if (typeof p === "boolean" || (p !== null && typeof p === "object")) {
            needsCoerce = true;
            break;
          }
        }
        if (needsCoerce) {
          const coerced: unknown[] = [];
          coerced.length = len;
          for (let i = 0; i < len; i++) {
            const p = params[i];
            if (typeof p === "boolean") coerced[i] = p ? 1 : 0;
            else if (p instanceof Date) coerced[i] = p.getTime();
            else if (p instanceof Uint8Array) coerced[i] = p;
            else if (p !== null && typeof p === "object") coerced[i] = JSON.stringify(p);
            else coerced[i] = p;
          }
          bound = coerced;
        }
      }
      let out: unknown;
      if (method === "get") {
        if (len === 1) out = stmt.get(bound[0]);
        else if (len === 2) out = stmt.get(bound[0], bound[1]);
        else if (len === 0) out = stmt.get();
        else out = stmt.get(...bound);
      } else if (method === "all") {
        if (len === 1) out = stmt.all(bound[0]);
        else if (len === 2) out = stmt.all(bound[0], bound[1]);
        else if (len === 0) out = stmt.all();
        else out = stmt.all(...bound);
      } else if (method === "run") {
        if (len === 1) out = stmt.run(bound[0]);
        else if (len === 2) out = stmt.run(bound[0], bound[1]);
        else if (len === 0) out = stmt.run();
        else out = stmt.run(...bound);
      } else if (method === "values" && stmt.values) {
        out = stmt.values(...bound);
      } else {
        out = stmt.all(...bound);
      }
      return out;
    } catch (err: unknown) {
      if (profileDb && /busy|locked/i.test(getSqlErrorMessage(err))) {
        const m = this.metrics as SqliteProfileMetrics;
        m.busyRetries = (m.busyRetries || 0) + 1;
      }
      logger.error(`[SQLite] Execution error: ${sqlText}`, err);
      throw err;
    } finally {
      if (profileDb) {
        const m = this.metrics as SqliteProfileMetrics;
        m.queryTimeMs = (m.queryTimeMs || 0) + (performance.now() - t0);
      }
    }
  }

  /**
   * Execute a WRITE statement under the write mutex. The critical section is
   * the statement itself — the surrounding CPU work (prepareValues, row
   * synthesis, response conversion) runs outside the lock so other writers
   * are not serialized behind it. Reentrant: inside an active withWriteLock
   * span / transaction (AsyncLocalStorage) the lock is already held and
   * execution is direct.
   *
   * With group commit enabled (default; opt-out `SVELTY_SQLITE_GROUP_COMMIT=0`)
   * a batchable statement is submitted to the group-commit batcher instead, so
   * writes queued in the same drain share one commit. With the opt-out this is
   * byte-for-byte the previous direct path.
   */
  public prepareAndExecuteWrite(
    sqlText: string,
    method: "all" | "get" | "run" | "values" = "all",
    ...params: unknown[]
  ): Promise<unknown> {
    return this.executePreparedStatementWrite(sqlText, method, params);
  }

  /**
   * Array-taking counterpart of `prepareAndExecuteWrite` — avoids rest/spread
   * argument copying on hot single-row and multi-row write paths.
   */
  public executePreparedStatementWrite(
    sqlText: string,
    method: "all" | "get" | "run" | "values" = "all",
    params: readonly unknown[] = [],
  ): Promise<unknown> {
    const batcher = this.getWriteBatcher();
    if (
      batcher &&
      !SQLiteAdapterCore.writeMutex.isHeld() &&
      !testWorkerContext.getStore() &&
      BATCHABLE_WRITE_RE.test(sqlText)
    ) {
      return batcher.submit(() => this.executePreparedStatement(sqlText, method, params));
    }
    return SQLiteAdapterCore.writeMutex.runExclusive(() =>
      this.executePreparedStatement(sqlText, method, params),
    );
  }

  /** Lazily build the group-commit batcher; `null` unless the env flag opted in. */
  private getWriteBatcher(): WriteBatcher | null {
    if (!SQLITE_GROUP_COMMIT_ENABLED) return null;
    if (!this._writeBatcher) {
      this._writeBatcher = new WriteBatcher({
        runSingle: (job) =>
          SQLiteAdapterCore.writeMutex.runExclusive(() => {
            try {
              job.resolve(job.run());
            } catch (error) {
              job.reject(error);
            }
          }),
        runBatch: (jobs) =>
          SQLiteAdapterCore.writeMutex.runExclusive(() => this.runGroupCommit(jobs)),
      });
    }
    return this._writeBatcher;
  }

  /**
   * Run a drained batch of writes inside one `BEGIN IMMEDIATE … COMMIT`.
   *
   * Each op gets its own `SAVEPOINT`, so a failing statement rolls back only its
   * own changes (`ROLLBACK TO`) and the rest of the batch still commits — one
   * op's failure never corrupts a sibling's result. Results are buffered and
   * settled only after `COMMIT` succeeds, so a commit failure rejects every op
   * rather than resolving writes that were rolled back.
   *
   * Synchronous on purpose: nothing can interleave on the single connection while
   * the batch transaction is open.
   */
  private runGroupCommit(jobs: PendingWrite[]): void {
    const client = this.sqlite;

    // Optimistic pass: run the whole batch inside BEGIN IMMEDIATE ... COMMIT
    // without allocating per-job SAVEPOINT/RELEASE statements (~2N+2 SQL
    // compilations saved on every group commit). If any op throws, ROLLBACK
    // undoes the batch cleanly and the SAVEPOINT replay below isolates only the
    // failing op so valid sibling jobs still commit.
    const fastValues: unknown[] = [];
    let fastCommitted = false;
    try {
      client.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < jobs.length; i++) {
        fastValues.push(jobs[i].run());
      }
      client.exec("COMMIT");
      fastCommitted = true;
    } catch {
      try {
        client.exec("ROLLBACK");
      } catch {
        /* no active transaction */
      }
    }
    if (fastCommitted) {
      for (let i = 0; i < jobs.length; i++) {
        jobs[i].resolve(fastValues[i]);
      }
      return;
    }

    const outcomes: Array<{
      job: PendingWrite;
      value?: unknown;
      error?: unknown;
      failed: boolean;
    }> = [];
    let committed = false;
    try {
      client.exec("BEGIN IMMEDIATE");
      let index = 0;
      for (const job of jobs) {
        const savepoint = `svelty_gc_${index++}`;
        client.exec(`SAVEPOINT ${savepoint}`);
        try {
          outcomes.push({ job, value: job.run(), failed: false });
        } catch (error) {
          outcomes.push({ job, error, failed: true });
          try {
            client.exec(`ROLLBACK TO ${savepoint}`);
          } catch {
            /* the statement's own failure already rolled the savepoint back */
          }
          try {
            client.exec(`RELEASE ${savepoint}`);
          } catch {
            /* already released/rolled back */
          }
          continue;
        }
        client.exec(`RELEASE ${savepoint}`);
      }
      client.exec("COMMIT");
      committed = true;
    } catch (error) {
      if (!committed) {
        try {
          client.exec("ROLLBACK");
        } catch {
          /* no active transaction (already aborted) */
        }
      }
      // Anything buffered so far is undurable; ops not yet reached stay unsettled
      // and the batcher's safety net rejects them.
      for (const outcome of outcomes) outcome.job.reject(outcome.failed ? outcome.error : error);
      return;
    }
    for (const outcome of outcomes) {
      if (outcome.failed) outcome.job.reject(outcome.error);
      else outcome.job.resolve(outcome.value);
    }
  }

  /**
   * Size of the `-wal` sidecar in bytes (0 for `:memory:`, or when it does not
   * exist). Feeds the scheduled checkpoint's WAL-size cap so a never-idle server
   * cannot grow the log without bound.
   */
  public getWalSizeBytes(): number {
    const dbPath = this._resolvedDbPath;
    if (!dbPath || dbPath === ":memory:") return 0;
    try {
      const base = dbPath.startsWith("file:") ? dbPath.replace(/^file:\/\//, "") : dbPath;
      return statSync(`${base}-wal`).size;
    } catch {
      return 0;
    }
  }

  // --------------------------------------------------------------------------
  // Raw Access
  // --------------------------------------------------------------------------

  public get raw(): {
    execute: (sql: string, params?: unknown[]) => Promise<unknown>;
    client: SQLiteClient;
  } {
    return {
      execute: async (sqlText: string, params: unknown[] = []) => {
        const isNonSelect = isSqliteWriteStatement(sqlText);
        const method = isNonSelect ? "run" : "all";
        if (isNonSelect) {
          return this.prepareAndExecuteWrite(sqlText, method, ...params);
        }
        return this.prepareAndExecute(sqlText, method, ...params);
      },
      client: this.sqlite,
    };
  }

  // --------------------------------------------------------------------------
  // Capabilities
  // --------------------------------------------------------------------------

  public capabilities: DatabaseCapabilities = {
    supportsTransactions: true,
    supportsIndexing: true,
    supportsFullTextSearch: true,
    // The documented pipeline subset runs through `core/aggregation-translator.ts`;
    // stages SQL cannot express fail closed with `NOT_SUPPORTED`.
    supportsAggregation: true,
    supportsStreaming: false,
    supportsPartitioning: false,
    supportsNativeJson: true,
    supportsReturning: true,
    supportsWriteCoalescing: true,
    supportsPreparedStatementWarmup: true,
    supportsWireStreaming: true,
    supportsVectorSearch: false,
    maxBatchSize: 100,
    maxQueryComplexity: 50,
  };

  public async getConnectionHealth(options?: { deep?: boolean }): Promise<
    DatabaseResult<{
      healthy: boolean;
      latency: number;
      activeConnections: number;
      queryCount?: number;
      avgQueryMs?: number;
      busyRetries?: number;
    }>
  > {
    const start = performance.now();
    try {
      if (!this._sqlite) {
        return {
          success: true,
          data: { healthy: false, latency: 0, activeConnections: 0 },
        };
      }
      // Health probes are read-only: never re-apply PRAGMAs (which mutate
      // connection/DB state) from a polling loop. Only an explicit deep check
      // runs `PRAGMA quick_check` in addition to `SELECT 1`.
      const client = this._sqlite;
      if (typeof client.query === "function") {
        client.query("SELECT 1").get();
      } else if (typeof client.prepare === "function") {
        client.prepare("SELECT 1").get();
      } else if (typeof client.exec === "function") {
        client.exec("SELECT 1");
      }
      if (options?.deep === true) {
        let checkRow: unknown;
        if (typeof client.query === "function") {
          checkRow = client.query("PRAGMA quick_check").get();
        } else if (typeof client.prepare === "function") {
          checkRow = client.prepare("PRAGMA quick_check").get();
        } else {
          throw new Error("PRAGMA quick_check unavailable: driver exposes no query/prepare");
        }
        const verdict =
          checkRow && typeof checkRow === "object"
            ? Object.values(checkRow as Record<string, unknown>)[0]
            : checkRow;
        if (verdict !== "ok") {
          throw new Error(`SQLite quick_check failed: ${String(verdict ?? "no result")}`);
        }
      }
      const data: {
        healthy: boolean;
        latency: number;
        activeConnections: number;
        queryCount?: number;
        avgQueryMs?: number;
        busyRetries?: number;
      } = {
        healthy: true,
        latency: performance.now() - start,
        activeConnections: 1,
      };
      // 🎯 PROFILE_DB=1 wait/queue breakdown (see prepareAndExecute).
      const m = this.metrics as SqliteProfileMetrics;
      if (m.queryTimeMs !== undefined && m.queryTimeMs > 0) {
        data.queryCount = m.queryCount || 0;
        data.avgQueryMs = m.queryTimeMs / (m.queryCount || 1);
        data.busyRetries = m.busyRetries || 0;
      }
      return { success: true, data };
    } catch (e: unknown) {
      const msg = getSqlErrorMessage(e);
      return {
        success: false,
        message: msg,
        error: createDatabaseError("HEALTH_CHECK_FAILED", msg, e),
      };
    }
  }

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
        // 🛡️ Conflict-target column names become raw SQL identifiers — assert
        // the allow-list (fail closed) instead of trusting quote-doubling alone.
        const rawNames = conflictTarget.map((col) => {
          const name =
            col && typeof col === "object" && "name" in col
              ? String((col as { name: unknown }).name)
              : String(col);
          return `"${assertSafeSqlIdentifier(name, "conflict-target")}"`;
        });
        const rawTarget = sql.raw(rawNames.join(", "));
        const cleanValues = stripUndefinedEntries(values);
        await db.insert(resolvedTable).values(cleanValues).onConflictDoUpdate!({
          target: rawTarget,
          set: cleanValues,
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
    const buildSqliteQuery = (
      plan: import("../core/sql-atomic-increment").SqlAtomicIncrementPlan,
      returning: boolean,
    ) => {
      const useJson = plan.hasDataCol && !plan.fieldIsColumn;
      const jsonPath = `$.${plan.safeField}`;
      const suffix = returning ? " RETURNING *" : "";
      const sql = plan.fieldIsColumn
        ? `UPDATE "${plan.tableName}" SET "${plan.safeField}" = coalesce("${plan.safeField}", 0) + ?, "updatedAt" = ? WHERE "${plan.idColName}" = ?${plan.tenantSql}${suffix}`
        : plan.hasDataCol
          ? `UPDATE "${plan.tableName}" SET "data" = json_set(coalesce("data", '{}'), ?, coalesce(json_extract(coalesce("data", '{}'), ?), 0) + ?), "updatedAt" = ? WHERE "${plan.idColName}" = ?${plan.tenantSql}${suffix}`
          : `UPDATE "${plan.tableName}" SET "${plan.safeField}" = coalesce("${plan.safeField}", 0) + ?, "updatedAt" = ? WHERE "${plan.idColName}" = ?${plan.tenantSql}${suffix}`;
      const args = [
        ...(useJson ? [jsonPath, jsonPath] : []),
        plan.amountNum,
        Date.now(),
        plan.idStr,
        ...plan.tenantParams,
      ];
      return { sql, args };
    };
    return executeSqlAtomicIncrement(
      {
        dialect: "sqlite",
        getTable: (c) => this.getTable(c),
        getIdColumn: (t) => this.getIdColumn(t),
        getColumn: (t, name) => this.getColumn(t, name),
        wrap: (fn, code, ctx, opts) => this.wrap(fn, code, ctx, opts),
        execSkipReturning: (plan) =>
          this.withWriteLock(() => {
            const { sql, args } = buildSqliteQuery(plan, false);
            const info = this.prepareAndExecute(sql, "run", ...args) as { changes?: number };
            return Number(info?.changes ?? 0);
          }),
        execReturning: (plan) =>
          this.withWriteLock(() => {
            try {
              const { sql, args } = buildSqliteQuery(plan, true);
              const rows = this.prepareAndExecute(sql, "all", ...args);
              if (Array.isArray(rows) && rows.length > 0) {
                return rows[0] as Record<string, unknown>;
              }
            } catch (err: unknown) {
              logger.debug(
                `SQLite RETURNING failed, using inline SELECT fallback: ${getSqlErrorMessage(err)}`,
              );
            }
            return null;
          }),
        execUpdateAndSelect: (plan) =>
          this.withWriteLock(() => {
            const { sql, args } = buildSqliteQuery(plan, false);
            this.prepareAndExecute(sql, "run", ...args);
            const selectRows = this.prepareAndExecute(
              `SELECT * FROM "${plan.tableName}" WHERE "${plan.idColName}" = ?${plan.tenantSql} LIMIT 1`,
              "all",
              plan.idStr,
              ...plan.tenantParams,
            );
            return Array.isArray(selectRows) && selectRows.length > 0
              ? (selectRows[0] as Record<string, unknown>)
              : null;
          }),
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
    this.resolveAndRegisterModelSchema(schemaData);

    await provisionSqliteTable(
      {
        getTable: (col) => this.getTable(col) as Table,
        prepareAndExecute: (sqlText, method, params) =>
          this.executePreparedStatement(sqlText, method, params),
        raw: {
          execute: async (sqlText: string, params?: unknown[]) =>
            (await this.raw.execute(sqlText, params)) as unknown[],
        },
        provisionedTables: this._provisionedTables,
        materializedColumns: this.materializedColumns,
        tableRegistry: this.tableRegistry as Map<string, Table>,
        clearStatementCaches: () => this.clearStatementCaches(),
        wrap: (op, errCode, metric, opts) =>
          this.wrap(op, errCode, metric, opts as Parameters<SqlAdapterCore["wrap"]>[3]),
      },
      schemaData as unknown as SchemaData,
      force,
    );
  }

  // --------------------------------------------------------------------------
  // Driver Initialization
  // --------------------------------------------------------------------------

  private async createDriver(dbPath: string): Promise<{ sqlite: SQLiteClient; db: SQLiteDB }> {
    const versions = (process?.versions ?? {}) as NodeJS.ProcessVersions & { bun?: string };
    // Use process.versions.bun instead of typeof Bun — avoids TS "Cannot find name 'Bun'"
    const isBun = Boolean(versions.bun);
    const nodeVersion = versions.node;

    let normalizedPath = dbPath.replace(/\\/g, "/");
    if (process.platform === "win32") {
      const root = process.cwd().replace(/\\/g, "/").toLowerCase();
      const normLower = normalizedPath.toLowerCase();
      if (normLower.startsWith(root)) {
        normalizedPath = normalizedPath.substring(root.length).replace(/^\//, "");
      } else if (normalizedPath.includes(":/") && !normalizedPath.startsWith("file:")) {
        normalizedPath = `file:///${normalizedPath}`;
      }
    }

    logger.info(`[SQLite] Opening database at: ${normalizedPath} (Original: ${dbPath})`);

    const readonly = this.isReadonlyConnection(dbPath);
    const options = readonly ? { readonly } : {};

    if (isBun) {
      let bunClient: SQLiteClient | null = null;
      try {
        // Standard dynamic import — "bun:sqlite" is declared in app.d.ts and
        // listed in Vite's externals, so it is never statically bundled. The
        // outer isBun guard (process.versions.bun) keeps this off the Node
        // path; a failure still falls through to the node:sqlite fallback.
        // (Previously used `new Function('return import(...)')` — an RCE-class
        // eval sink that external scanners ban categorically.)
        const { Database } = await import("bun:sqlite");
        let sqlite: SQLiteClient | undefined;
        let lastErr: unknown;
        for (let i = 0; i < 10; i++) {
          try {
            const target = i >= 3 ? dbPath.replace(/\\/g, "/") : normalizedPath;
            sqlite = (Object.keys(options).length > 0
              ? new Database(target, options)
              : new Database(target)) as unknown as SQLiteClient;
            break;
          } catch (e: unknown) {
            lastErr = e;
            const errObj = e as { message?: string; code?: string; errno?: number } | null;
            const isRetryable =
              errObj?.message?.includes("misuse") ||
              errObj?.message?.includes("busy") ||
              errObj?.code === "SQLITE_MISUSE" ||
              errObj?.errno === 21;
            if (process.platform === "win32" && isRetryable) {
              await new Promise((r) => setTimeout(r, 250 * (i + 1)));
              continue;
            }
            throw e;
          }
        }
        if (!sqlite) throw lastErr;
        bunClient = sqlite;

        // 🚀 PREPARED-STATEMENT CACHE: Drizzle's SQLiteBunSession.prepareQuery
        // calls client.prepare(query.sql) on EVERY query (no reuse). Caching by
        // SQL text turns per-call sqlite3_prepare (~4µs, 6.6x slower) into an
        // LRU hit. Statements are safe to reuse: Drizzle never finalizes them
        // (session.js only calls stmt.run/all/values) and each call binds params
        // afresh. Schema-changing operations (createModel/clearDatabase) clear
        // the cache via clearStatementCaches().
        const stmtCache = new FastLRU<string, SQLiteStatement>(2000);
        const origPrepare = sqlite.prepare.bind(sqlite);
        sqlite.prepare = (sqlText: string) => {
          let stmt = stmtCache.get(sqlText);
          if (!stmt) {
            stmt = origPrepare(sqlText);
            stmtCache.set(sqlText, stmt);
          }
          return stmt;
        };
        sqlite.clearStatementCache = () => stmtCache.clear();
        this._preparedStatementClients.add(sqlite);

        const { drizzle } = await import("drizzle-orm/bun-sqlite");
        const db = drizzle(sqlite as unknown as import("bun:sqlite").Database, {
          schema,
        }) as unknown as SQLiteDB;
        const g = globalThis as typeof globalThis & { __SQLITE_DRIVER_LOGGED__?: boolean };
        if (!g.__SQLITE_DRIVER_LOGGED__) {
          logger.info(`[SQLite] 🚀 SUCCESS: Using high-performance 'bun:sqlite' driver.`);
          g.__SQLITE_DRIVER_LOGGED__ = true;
        }
        return { sqlite, db };
      } catch (e: unknown) {
        if (bunClient) {
          this._preparedStatementClients.delete(bunClient);
          this._statementCaches.delete(bunClient);
          this.closeDriverQuietly(bunClient);
        }
        logger.warn(
          `[SQLite] Bun driver failed: ${getSqlErrorMessage(e)}. Falling back to node:sqlite...`,
        );
        if (process.platform === "win32") {
          if (process.env.FORCE_SQLITE_FALLBACK !== "true") throw e;
        }
      }
    }

    if (nodeVersion) {
      let nodeSqlite: SQLiteClient | null = null;
      try {
        const req = await getRequire();
        if (!req) throw new Error("requireFunc not available");
        const { DatabaseSync } = req("node:sqlite") as {
          DatabaseSync: new (
            path: string,
            options?: { readOnly?: boolean; timeout?: number },
          ) => SQLiteClient;
        };
        const nodeOptions: { readOnly?: boolean; timeout?: number } = {
          timeout: this.resolveBusyTimeoutMs(),
        };
        if (readonly) nodeOptions.readOnly = true;
        const sqlite = new DatabaseSync(normalizedPath, nodeOptions);
        nodeSqlite = sqlite;

        // Per-connection closure cache: these statements belong to this
        // DatabaseSync handle only (never the adapter-wide raw cache).
        const stmtCache = new FastLRU<string, SQLiteStatement>(SQLITE_STATEMENT_CACHE_CAPACITY);
        const toRowValues = (row: unknown): unknown[] =>
          Array.isArray(row) ? row : Object.values(row as Record<string, unknown>);

        const { drizzle: proxyDrizzle } = await import("drizzle-orm/sqlite-proxy");
        const db = proxyDrizzle(
          async (sqlText, params = [], method) => {
            const serializedParams = (params || []).map((p) => {
              if (typeof p === "boolean") return p ? 1 : 0;
              // Dates → epoch ms (JSON.stringify yields a quoted string that
              // integer timestamp columns reject); Uint8Array/Buffer → kept
              // binary (node:sqlite binds those natively — stringifying
              // corrupts blobs into {"type":"Buffer",...} text).
              if (p instanceof Date) return p.getTime();
              if (p instanceof Uint8Array) return p;
              if (p !== null && typeof p === "object") return JSON.stringify(p);
              return p;
            });
            const isWrite = isSqliteWriteStatement(sqlText);
            const execute = async () => {
              let stmt = stmtCache.get(sqlText);
              if (!stmt) {
                stmt = sqlite.prepare(sqlText);
                // node:sqlite returns rows as value arrays directly, skipping
                // the per-row Object.values() allocation.
                if (typeof stmt.setReturnArrays === "function") {
                  stmt.setReturnArrays(true);
                }
                stmtCache.set(sqlText, stmt);
              }
              if (method === "all" || method === "values") {
                const result = stmt.all(...serializedParams);
                return { rows: (result || []).map(toRowValues) };
              }
              if (method === "get") {
                const result = stmt.get(...serializedParams);
                const rows = result === undefined ? undefined : toRowValues(result);
                return { rows: rows as unknown[] };
              }
              const result = stmt.run(...serializedParams);
              return {
                rows: [],
                lastInsertRowid: result.lastInsertRowid,
                changes: result.changes,
              };
            };
            if (isWrite) return SQLiteAdapterCore.writeMutex.runExclusive(execute);
            return execute();
          },
          { schema },
        ) as unknown as SQLiteDB;
        sqlite.clearStatementCache = () => stmtCache.clear();
        this._preparedStatementClients.add(sqlite);
        logger.info(`[SQLite] Using native 'node:sqlite' driver (shimmed via sqlite-proxy).`);
        return { sqlite, db };
      } catch (nodeErr: unknown) {
        if (nodeSqlite) {
          this._preparedStatementClients.delete(nodeSqlite);
          this._statementCaches.delete(nodeSqlite);
          this.closeDriverQuietly(nodeSqlite);
        }
        logger.error(`[SQLite] node:sqlite failed: ${getSqlErrorMessage(nodeErr)}`);
      }
    }

    throw new Error(`No compatible SQLite driver found (bun:sqlite or node:sqlite).`);
  }

  private applyPragmas(
    client: Pick<SQLiteClient, "exec">,
    context: { readonly: boolean; inMemory: boolean } = { readonly: false, inMemory: false },
  ) {
    const safeExec = (cmd: string) => {
      try {
        client.exec(cmd);
      } catch (err: unknown) {
        logger.debug(`[SQLite] PRAGMA failed (${cmd}): ${getSqlErrorMessage(err)}`);
      }
    };

    const VALID_SYNC_MODES = new Set(["OFF", "NORMAL", "FULL", "EXTRA"]);
    const rawSync = process.env.SQLITE_SYNCHRONOUS?.toUpperCase().trim();
    const syncMode = rawSync && VALID_SYNC_MODES.has(rawSync) ? rawSync : "NORMAL";

    const busyTimeout = String(this.resolveBusyTimeoutMs());

    // Off-request-path checkpointing is the default: disable SQLite's synchronous
    // auto-checkpoint and let `startWalHousekeeping()` run PASSIVE checkpoints when
    // the server is idle (plus a WAL-size cap). The 2026-09-27 A/B (achievements
    // §3.35) put every >10 ms write stall in the auto-checkpoint's synchronous fsync
    // path. An explicit SQLITE_WAL_AUTOCHECKPOINT still wins (classic behavior).
    const rawCheckpoint = process.env.SQLITE_WAL_AUTOCHECKPOINT?.trim();
    const walCheckpoint = rawCheckpoint && /^\d+$/.test(rawCheckpoint) ? rawCheckpoint : "0";

    const hw = getHardwareProfile();
    const cacheSizeKb = hw.sqliteCacheSizeKb;
    const mmapBytes = hw.sqliteMmapSizeBytes;

    if (!context.readonly) {
      // Page size only takes effect before the first page is written; setting it
      // after `journal_mode=WAL` leaves a new file at SQLite's 4 KiB default.
      if (!context.inMemory) safeExec("PRAGMA page_size=8192");
      safeExec("PRAGMA journal_mode=WAL");
    }
    safeExec(`PRAGMA synchronous=${syncMode}`);
    safeExec("PRAGMA foreign_keys=ON");
    safeExec(`PRAGMA busy_timeout=${busyTimeout}`);
    safeExec(`PRAGMA temp_store=${hw.sqliteTempStore}`);
    safeExec(`PRAGMA mmap_size=${mmapBytes}`);
    safeExec(`PRAGMA cache_size=-${cacheSizeKb}`);
    safeExec(`PRAGMA wal_autocheckpoint=${walCheckpoint}`);
  }

  /**
   * Run one WAL checkpoint now and report what it did.
   *
   * Exists so housekeeping can be *scheduled* instead of discovered. The 2026-09-27
   * interleaved A/B (achievements §3.35) put every >10 ms write statement in the
   * auto-checkpoint's fsync path — `db:upd:stmt` p50 0.108 ms → max 17.4 ms, zero
   * stalls with `SQLITE_WAL_AUTOCHECKPOINT=0` — and a checkpoint is a synchronous call
   * that blocks the event loop for its whole duration. A caller that knows the server
   * is idle can move that cost out of the request path; `wal_autocheckpoint=0` removes
   * the surprise version. `frames` is what remains uncheckpointed afterwards (0 = fully
   * caught up), so a scheduler can decide whether to come back.
   */
  public runWalCheckpoint(mode: "PASSIVE" | "FULL" | "TRUNCATE" = "PASSIVE"): {
    success: boolean;
    frames: number;
    busy: boolean;
  } {
    if (!this._sqlite) return { success: false, frames: -1, busy: false };
    try {
      const rows = this.prepareAndExecute(`PRAGMA wal_checkpoint(${mode})`, "all") as
        | Record<string, unknown>[]
        | undefined;
      const row = rows?.[0] ?? {};
      const pick = (name: string): number => {
        for (const [key, value] of Object.entries(row)) {
          if (key.toLowerCase() === name) return Number(value ?? 0);
        }
        return 0;
      };
      // Columns: busy | log | checkpointed.
      const log = pick("log");
      const checkpointed = pick("checkpointed");
      return { success: true, frames: Math.max(0, log - checkpointed), busy: pick("busy") !== 0 };
    } catch (error) {
      logger.debug(
        `[SQLite] wal_checkpoint(${mode}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { success: false, frames: -1, busy: false };
    }
  }

  private async resolvePath(config: string | SQLiteConfig): Promise<string> {
    return resolveSqliteAdapterPath(config);
  }
}
