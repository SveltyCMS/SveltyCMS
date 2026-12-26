/**
 * @file src/databases/mariadb/adapter-core.ts
 * @description
 * Core functionality for MariaDB database adapter.
 *
 * Responsibilities include:
 * - Establishing connection pool to MariaDB/MySQL.
 * - Implementing MariaDB-specific CRUD hooks and table provisioning.
 *
 * ### Features:
 * - automated database auto-creation
 * - JSON_SET / JSON_EXTRACT atomic increments
 * - transaction handling and metadata mapping
 * - declared field renames and exact decimal/bigint/calendarDay/bytes SQL types
 */

import { logger } from "@src/utils/logger";
import { getHardwareProfile } from "@utils/hardware-profile";
import {
  SqlAdapterCore,
  MAX_LAZY_INDEXES,
  RESERVED_DYNAMIC_COLUMNS,
  SAFE_SQL_FIELD_RE,
  boundedSqlIndexName,
  collectRowColumnUnion,
  getSqlErrorMessage,
  stripUndefinedEntries,
  type DrizzleDbHandle,
  type ListIndexRequest,
  type RawPointWireStreamResult,
  type RawListWireStreamResult,
  type SqlModelSchemaInput,
} from "../core/sql-adapter-core";
import { MariadbWireStreamEngine } from "./mariadb-wire-stream";
import { MARIADB_DIALECT, type SqlDialect } from "../core/sql-query-builder";
import { executeSqlAtomicIncrement } from "../core/sql-atomic-increment";
import {
  buildDynamicColumnAdditions,
  buildJsonDataReadSql,
  buildMariaDbJsonPath,
  buildMultiRowValuesSql,
  computeRowChunkSize,
  quoteSqlIdentifier,
  quoteSqlIdentifierList,
} from "@databases/shared/sql-adapter-helpers";
import { PROFILE_WRITE_ENABLED, profileMark } from "@utils/write-profiler";
import {
  getJsonDataPatch,
  jsonPatchNeedsJsMerge,
  parseJsonDataBlob,
} from "../core/query-primitives";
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
  EntityUpdate,
  QueryFilter,
} from "../db-interface";
import type { SchemaData } from "../core/schema-data";
import { provisionMariadbTable } from "./schema-sync";
import { getTableName, type Table } from "drizzle-orm";
// Namespace import on purpose: exposed as `adapter.schema` (public surface, see the class field).
import * as schema from "./schema";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { sql, type SQL } from "drizzle-orm";
import {
  mysqlTable,
  varchar,
  json,
  datetime,
  boolean,
  int,
  type MySqlColumnBuilderBase,
} from "drizzle-orm/mysql-core";
import {
  assertSafeSqlIdentifier,
  buildRawTenantClause,
  convertArrayDatesToISO,
  convertDatesToISO,
  registerTableSchema,
} from "../core/relational-utils";
import { generateUUID } from "@src/utils/native-utils";
import { parseISODateStringStrict } from "@utils/date";
import { extractPkConflictId } from "../core/query-primitives";
import { TenantPoolManager } from "../core/tenant-pool-manager";
import { getRequestDbAdapter } from "../tenant-adapter";

/** Options bag accepted by the inherited `BaseAdapter.wrap` error wrapper. */
type AdapterWrapOptions = NonNullable<Parameters<SqlAdapterCore["wrap"]>[3]>;

type MysqlPoolConfig = mysql.PoolOptions & { uri?: string };
type MysqlExecuteValues = Parameters<mysql.Pool["execute"]>[1];

interface MysqlConnectionConfigObject extends ConnectionPoolOptions {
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
  uri?: string;
}

interface MysqlInternalPool {
  pool?: MysqlInternalPool;
  config?: { connectionLimit?: number };
  _allConnections?: unknown[];
  _freeConnections?: unknown[];
  _connectionQueue?: unknown[];
}

interface MysqlConnectionLike {
  execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
}

type MysqlChunkExecutor = (sql: string, params?: unknown[]) => Promise<unknown>;

/**
 * A MariaDB collation folds case when its name ends in `_ci`. `_bin` and `_cs`
 * do not; an unknown/empty name is treated as case-sensitive so the filter
 * compiler falls back to `lower()`.
 */
export function isCaseInsensitiveCollation(name: string): boolean {
  if (!name.trim()) return false;
  return !/_(?:bin|cs)$/i.test(name);
}

export interface MariaDbServerVersion {
  major: number;
  minor: number;
  patch: number;
}

const MARIADB_MIN_MAJOR = 11;
const MARIADB_MIN_MINOR = 4;
const MARIADB_COMPAT_PREFIX = "5.5.5-";
const MARIADB_TRIPLE_RE = /(\d+)\.(\d+)\.(\d+)/g;

/**
 * Parse the `SELECT VERSION()` banner emitted by MariaDB. Fail closed: the
 * banner must identify MariaDB (Oracle MySQL and garbage return `null`).
 * MariaDB prepends the MySQL `5.5.5-` compatibility token by default; strip
 * it first, then fall back to the last numeric triple for vendor-prefixed
 * banners (`1:11.4.2-MariaDB`).
 */
export function parseMariaDbBanner(banner: unknown): MariaDbServerVersion | null {
  const raw = String(banner ?? "").trim();
  if (!raw) return null;
  const withoutCompatPrefix = raw.startsWith(MARIADB_COMPAT_PREFIX)
    ? raw.slice(MARIADB_COMPAT_PREFIX.length)
    : raw;
  if (!/mariadb/i.test(withoutCompatPrefix)) return null;

  // Prefer the triple immediately before the MariaDB marker: distro suffixes
  // like `-MariaDB-0ubuntu0.22.04.1` also contain numeric triples that must
  // not win. Without a prefix triple, fall back to the last numeric triple.
  const markerIndex = withoutCompatPrefix.toLowerCase().indexOf("mariadb");
  const beforeMarker = markerIndex > 0 ? withoutCompatPrefix.slice(0, markerIndex) : "";
  const beforeMatches = [...beforeMarker.matchAll(MARIADB_TRIPLE_RE)];
  const matches = [...withoutCompatPrefix.matchAll(MARIADB_TRIPLE_RE)];
  const chosen = beforeMatches[beforeMatches.length - 1] ?? matches[matches.length - 1];
  if (!chosen) return null;
  return {
    major: Number(chosen[1]),
    minor: Number(chosen[2]),
    patch: Number(chosen[3]),
  };
}

/** Supported window starts at MariaDB 11.4 LTS. */
export function isSupportedMariaDbVersion(version: MariaDbServerVersion): boolean {
  return (
    version.major > MARIADB_MIN_MAJOR ||
    (version.major === MARIADB_MIN_MAJOR && version.minor >= MARIADB_MIN_MINOR)
  );
}

/** Shared mysql2 pool tuning for the primary pool and dedicated tenant pools. */
function buildMysqlPoolTuning(connectionLimit: number): Partial<mysql.PoolOptions> {
  const hw = getHardwareProfile();
  return {
    connectionLimit,
    waitForConnections: true,
    connectTimeout: 30000,
    maxIdle: Math.max(hw.dbPoolMin, 2),
    idleTimeout: 60000,
    queueLimit: 0,
    // mysql2 maps a plain "utf8mb4" charset to utf8mb4_general_ci; the unicode_ci
    // collation matches the fleet's boot-table collation and the case-insensitive
    // filter compiler's expectation.
    charset: "utf8mb4_unicode_ci",
    timezone: "Z",
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    maxPreparedStatements: Number(process.env.MARIADB_MAX_PREPARED || 2000),
  };
}

/**
 * Minimal callback-style connection surface emitted by mysql2's pool
 * `connection` event. At runtime the event hands back the *core* (callback)
 * connection, not the typed promise wrapper, so the event is read through this
 * precise structural view rather than `any`.
 */
interface UtcSessionConnection {
  query(sql: string, callback?: (error: Error | null) => void): unknown;
}

/** Structural view of a mysql2 pool carrying only the event emitter we need. */
interface ConnectionEventPool {
  on(event: "connection", listener: (connection: UtcSessionConnection) => void): unknown;
}

/**
 * API-12: pin every pooled MariaDB session to UTC.
 *
 * The driver `timezone: "Z"` option only controls how mysql2 parses/binds JS
 * `Date` values — it does not change the *server session* time zone. Without
 * this pin, `CURRENT_TIMESTAMP` / `NOW()` DDL defaults and raw updates store
 * local wall-clock, and `sqlTimestampToIso` then labels that wall-clock `Z`,
 * baking the DB offset into the instant with no way to recover it at the
 * boundary. Running `SET time_zone = '+00:00'` on each freshly created
 * connection makes session-local timestamp functions emit UTC wall-clock, which
 * matches the driver parse/bind contract.
 *
 * The listener is registered synchronously inside the pool's connect path, so
 * the `SET` is queued on the connection before it is handed to the caller.
 */
export function pinPoolSessionToUtc(pool: mysql.Pool): void {
  const evented = pool as unknown as ConnectionEventPool;
  evented.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
      if (error) {
        logger.warn(
          `[mariadb] Failed to pin session time zone to UTC: ${getSqlErrorMessage(error)}`,
        );
      }
    });
  });
}

export abstract class AdapterCore extends SqlAdapterCore {
  public type = "mariadb";
  public capabilities: DatabaseCapabilities = {
    supportsTransactions: true,
    supportsIndexing: true,
    supportsFullTextSearch: true,
    // The documented pipeline subset runs through `core/aggregation-translator.ts`;
    // stages SQL cannot express fail closed with `NOT_SUPPORTED`.
    supportsAggregation: true,
    supportsStreaming: true,
    supportsPartitioning: true,
    supportsNativeJson: true,
    supportsReturning: false,
    supportsWriteCoalescing: true,
    supportsPreparedStatementWarmup: true,
    supportsWireStreaming: true,
    supportsVectorSearch: false,
    maxBatchSize: 1000,
    maxQueryComplexity: 100,
  };

  public pool: mysql.Pool | null = null;
  /**
   * True when the server default collation folds case (`*_ci`). The cheap
   * `col = ?` / `LIKE` predicates are only sound under a case-insensitive
   * collation; a `*_bin` / `*_cs` server falls back to `lower()`.
   */
  private _ciCollation = true;
  /** Tenant → dedicated mysql2 pool and current tenant context. */
  private _tenantPools = new TenantPoolManager<mysql.Pool>({
    label: "MariaDBAdapter",
    closePool: (pool) => pool.end(),
    closedAllMessage: "Closed all per-tenant connection pools in MariaDB",
  });
  private _rawPoolConfig: MysqlPoolConfig | null = null;
  private _serverVersion: MariaDbServerVersion | null = null;

  /** Active tenant for the current async request context (ALS), never process-wide mutable state. */
  public get currentTenantId(): string | null {
    return (getRequestDbAdapter()?.boundTenantId as string | undefined) ?? null;
  }

  /**
   * MariaDB's cheap case-insensitive form is only equivalent under a CI
   * collation. A binary/case-sensitive server default switches the shared
   * compiler back to `lower()` for every MariaDB filter.
   */
  protected override get caseInsensitiveFilterDialect(): "mariadb" | undefined {
    return this._ciCollation ? "mariadb" : undefined;
  }

  public get db(): MySql2Database<typeof schema> {
    if (!this._db) {
      throw new Error(
        `[MariaDBAdapter] Database not connected (state: ${this.isConnected() ? "connected" : "idle"})`,
      );
    }
    return this._db;
  }

  private _db: MySql2Database<typeof schema> | null = null;

  /** MariaDB 11.4+ supports INSERT … RETURNING natively; the mysql2 driver has no `.returning()`. */
  public override get insertReturnsRows(): boolean {
    return true;
  }

  /**
   * MariaDB 13.0+ supports single-table `UPDATE ... RETURNING`; 11.4–12.x
   * raises 1064 and runs the cached UPDATE + `rawFindById` read-back instead.
   * Derived from the parsed server banner during `connect()`.
   */
  private _updateReturningSupported = false;
  public activeDatabaseName: string = "unknown";
  private _transactionModule?: import("./transaction-module").TransactionModule;
  private _mariaInsertTplCache = new Map<
    string,
    {
      sqlPrefix: string;
      cols: string[];
    }
  >();
  /**
   * Prepared UPDATE template cache — parity with SQLite's `_updateSqlCache` and
   * PostgreSQL's `_updateTemplateCache`. Key captures the full column ORDER
   * (payload key order drives bind order), tenant clause, RETURNING choice and
   * the JSON merge mode; the per-call loop then only converts/binds values.
   * FIFO-capped like the SQLite twin.
   */
  private _mariaUpdateTplCache = new Map<string, { sqlSkip: string; sqlReturning: string }>();
  /** Upsert template cache: fixed column list + ON DUPLICATE KEY pairs per column set. */
  private _mariaUpsertTplCache = new Map<string, string>();
  /** rawInsertReturning template cache (fixed `?` placeholders, one per column). */
  private _mariaInsertReturningTplCache = new Map<string, string>();

  /**
   * Clear all cached prepared statements and templates (call after any DDL
   * that changes table shape: createModel, clearDatabase, migrations).
   */
  public override clearStatementCaches(): void {
    super.clearStatementCaches();
    this._mariaInsertTplCache.clear();
    this._mariaUpdateTplCache.clear();
    this._mariaUpsertTplCache.clear();
    this._mariaInsertReturningTplCache.clear();
  }

  /** Reset caches derived from the connected schema (safe across DDL, not disconnect). */
  protected override resetRuntimeCaches(): void {
    super.resetRuntimeCaches();
    this._dynamicSortIndexes.clear();
  }

  /** Reset capability probes and version-derived flags (disconnect / connect failure). */
  private resetMariaConnectionState(): void {
    this._serverVersion = null;
    this._updateReturningSupported = false;
    this.capabilities.supportsReturning = false;
    this._jsonPathParamsSupported = null;
    this._ciCollation = true;
    this._dynamicSortIndexes.clear();
    this._rawPoolConfig = null;
  }

  // --------------------------------------------------------------------------
  // Abstract hook implementations
  // --------------------------------------------------------------------------

  /**
   * `JSON_MERGE_PATCH` is RFC 7396 — recursive, and a `null` in the patch deletes
   * the key. Nested-object / explicit-null patches are therefore hydrated and
   * merged in JS so the observable contract matches MongoDB's shallow `$set`.
   */
  public override get jsonPatchMergeMode(): "operator" | "subset" {
    return "subset";
  }

  /**
   * `JSON_MERGE_PATCH` is RFC 7396 like SQLite's `json_patch` — recursive, and a
   * `null` in the patch deletes the key. Only patches that `jsonPatchNeedsJsMerge()`
   * clears are merged through it; the rest hydrate and merge in JS.
   */
  public override jsonMergeWrapper(colSql: string): { prefix: string; suffix: string } {
    return { prefix: `JSON_MERGE_PATCH(COALESCE(${colSql}, '{}'), `, suffix: `)` };
  }

  /**
   * Key-level JSON patch: `JSON_SET(doc, '$.key', value)` per key, nested.
   *
   * MariaDB has no `CAST(? AS JSON)` (a JSON column is LONGTEXT, and the value
   * argument of `JSON_SET` is typed as a *string*), so a bound JSON text would be
   * stored double-encoded (`"{\"a\":1}"`). `JSON_EXTRACT(?,'$')` parses the bound
   * text into a JSON value first — verified against MariaDB 13: objects, arrays,
   * strings and JSON `null` all round-trip, and `COALESCE` covers a NULL column.
   * Paths are bound parameters; `jsonKeyPatchSetValue` already rejected anything
   * that is not a plain top-level identifier.
   */
  public override jsonKeyPatchExpression(
    colSql: string,
    entries: ReadonlyArray<readonly [string, string]>,
  ): SQL {
    let expr: SQL = sql`COALESCE(${sql.raw(colSql)}, '{}')`;
    for (const [key, jsonText] of entries) {
      expr = sql`JSON_SET(${expr}, ${`$.${key}`}, JSON_EXTRACT(${jsonText}, '$'))`;
    }
    return expr;
  }

  /**
   * Read the JSON `data` column of one row for the JS merge path. Null means the
   * row is absent — the caller then fails closed instead of writing the patch as
   * the whole document. Stays on the txn connection when the update is in one.
   */
  public override async readJsonDataColumn(
    table: unknown,
    id: DatabaseId,
    options: BaseQueryOptions,
  ): Promise<Record<string, unknown> | null> {
    const tableName = getTableName(table as Table);
    const idColName = this.getIdColumn(table)?.name ?? "_id";
    const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "mysql");
    const rows = (await this.getRawExec(options)(
      buildJsonDataReadSql({
        tableName: assertSafeSqlIdentifier(tableName, "table"),
        idColumn: assertSafeSqlIdentifier(idColName, "column"),
        quote: "`",
        idPlaceholder: MARIADB_DIALECT.bindAt(0),
        tenantSql,
      }),
      [String(id), ...tenantParams],
    )) as Array<{ data?: unknown }> | undefined;
    return parseJsonDataBlob(rows?.[0]?.data);
  }

  /** mysql2's execute/query return [rows, fields] — rows are the first element. */
  protected override async executeDynamicSql(db: unknown, sqlQuery: SQL): Promise<unknown[]> {
    try {
      const rendered = this.renderDrizzleSql(sqlQuery);
      if (rendered) {
        const rawExec = this.getRawExec({});
        const rows = await rawExec(rendered.sql, rendered.params);
        if (Array.isArray(rows) && rows.length >= 1 && Array.isArray(rows[0])) {
          return rows[0] as unknown[];
        }
        return Array.isArray(rows) ? rows : [];
      }
    } catch {
      /* fall through */
    }
    const execResult = await (db as DrizzleDbHandle).execute(sqlQuery);
    if (Array.isArray(execResult) && execResult.length >= 1 && Array.isArray(execResult[0])) {
      return execResult[0] as unknown[];
    }
    return Array.isArray(execResult) ? execResult : [];
  }

  protected override async rawExec<R = Record<string, unknown>>(
    sqlText: string,
    params: readonly unknown[],
    options?: BaseQueryOptions,
  ): Promise<R[] | null> {
    const exec = this.getRawExec(options ?? {});
    const rows = await exec(sqlText, [...params]);
    return Array.isArray(rows) ? (rows as R[]) : [];
  }

  private _wireStreamEngine = new MariadbWireStreamEngine();

  /**
   * Direct-to-Wire point stream optimization for MariaDB:
   * Generates `{ success: true, data: { ... } }` directly inside MariaDB C engine
   * via JSON_OBJECT and JSON_SET, completely bypassing V8 JS object hydration.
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
   * Direct-to-Wire list stream optimization for MariaDB:
   * Aggregates rows directly in the MariaDB C engine using `JSON_ARRAYAGG`,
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
    return this._wireStreamEngine.findListWireStream(
      this,
      table as object,
      getTableName(table as Table),
      options,
    );
  }

  /** MariaDB default sql_mode has no ANSI_QUOTES — identifiers need backticks. */
  protected override quoteIdentifier(name: string): string {
    return quoteSqlIdentifier(name, "`");
  }

  public override get convertDatesOptions(): Record<string, unknown> {
    return { mariaDoubleParseJson: true, inPlace: true };
  }

  protected isMissingTableError(err: unknown): boolean {
    // drizzle-orm/mysql2 wraps the mysql2 error — the real errno/code live on
    // `.cause`. Checking only the top level made auto-provision (insert) and
    // empty-result (findMany/count) fallbacks silently not fire on MariaDB.
    const raw = err as { cause?: unknown; errno?: number; code?: string } | null;
    const e = (raw?.cause ?? raw) as { errno?: number; code?: string } | null;
    return e?.errno === 1146 || e?.code === "ER_NO_SUCH_TABLE";
  }

  public readonly schema = schema;

  public getJsonField(field: string): SQL {
    const path = buildMariaDbJsonPath(field);
    return sql`JSON_UNQUOTE(JSON_EXTRACT(data, ${path}))`;
  }

  /**
   * `$min`/`$max` cannot be answered type-safely from the JSON blob here, so the
   * translator refuses the stage instead of returning a wrong number. MariaDB stores
   * JSON as text: both `JSON_UNQUOTE(JSON_EXTRACT(…))` and the raw `JSON_EXTRACT(…)`
   * compare as strings — measured 2026-09-22, `MIN` over `{10, 2}` returns `"10"`
   * for either form. A `CAST(… AS DECIMAL)` would fix numbers at the cost of
   * silently zeroing string values, and no single aggregate can return the numeric
   * MIN for numeric rows and the string MIN for string rows.
   *
   * A materialized column (declared `indexed` / `materialize: true`) is ordered by
   * the engine in its native column type and is the supported path.
   */
  public override getJsonOrderedField(_field: string): SQL | null {
    return null;
  }

  protected coerceJsonValue(val: unknown): unknown {
    // JSON_UNQUOTE(JSON_EXTRACT(...)) renders JSON booleans as the text
    // "true"/"false"; binding a JS boolean (1/0) never matches those rows.
    return typeof val === "boolean" ? String(val) : val;
  }

  // --------------------------------------------------------------------------
  // Connection
  // --------------------------------------------------------------------------

  async connect(connectionString: string, options?: unknown): Promise<DatabaseResult<void>>;
  async connect(poolOptions: ConnectionPoolOptions): Promise<DatabaseResult<void>>;
  public async connect(
    connection?: string | MysqlPoolConfig | MysqlConnectionConfigObject,
    options?: unknown,
  ): Promise<DatabaseResult<void>> {
    try {
      const finalConnection = await this.resolveConnectionInput(
        connection,
        "Missing MariaDB connection configuration.",
      );

      let poolConfig: MysqlPoolConfig;

      const { detectMysqlSocketPath, preferIpv4Loopback } = await import("../db-local-socket");

      if (typeof finalConnection === "string") {
        const hw = getHardwareProfile();
        let hostname = "127.0.0.1";
        try {
          hostname = new URL(finalConnection).hostname;
        } catch {
          /* uri parse optional */
        }
        const socketPath = detectMysqlSocketPath(hostname);
        const connectionLimit = Number(process.env.DATABASE_MAX_CONNECTIONS) || hw.dbPoolSize;
        poolConfig = socketPath
          ? {
              ...buildMysqlPoolTuning(connectionLimit),
              socketPath,
              user: new URL(finalConnection).username || "root",
              password: decodeURIComponent(new URL(finalConnection).password || ""),
              database: new URL(finalConnection).pathname.slice(1),
            }
          : {
              ...buildMysqlPoolTuning(connectionLimit),
              uri: finalConnection.replace("@localhost:", "@127.0.0.1:"),
            };
      } else {
        const c = (finalConnection || {}) as MysqlConnectionConfigObject;
        const hw = getHardwareProfile();
        const rawHost = c.host || c.DB_HOST || "127.0.0.1";
        const socketPath = detectMysqlSocketPath(rawHost);
        const connectionLimit =
          Number(c.max || process.env.DATABASE_MAX_CONNECTIONS) || hw.dbPoolSize;
        poolConfig = socketPath
          ? {
              ...buildMysqlPoolTuning(connectionLimit),
              socketPath,
              user: c.user || c.DB_USER || "root",
              password: c.password || c.DB_PASSWORD || "",
              database: c.database || c.DB_NAME,
            }
          : {
              ...buildMysqlPoolTuning(connectionLimit),
              host: preferIpv4Loopback(String(rawHost)),
              port: Number(c.port || c.DB_PORT || 3306),
              user: c.user || c.DB_USER || "root",
              password: c.password || c.DB_PASSWORD || "",
              database: c.database || c.DB_NAME,
            };
      }

      this._rawPoolConfig = poolConfig;
      // DATETIME columns carry no zone. `timezone: "Z"` (in buildMysqlPoolTuning)
      // makes mysql2 parse/bind Dates as UTC, matching the UTC wall-clock values
      // the adapter writes and the ETag/optimistic-lock comparisons.
      this.pool = mysql.createPool(poolConfig);
      // API-12: `timezone: "Z"` governs JS Date parse/bind only; pin the server
      // session zone too so CURRENT_TIMESTAMP/NOW() produce UTC wall-clock.
      pinPoolSessionToUtc(this.pool);
      this.activeDatabaseName =
        poolConfig.database ||
        (poolConfig.uri ? new URL(poolConfig.uri).pathname.slice(1) : "unknown");

      // Verification with Auto-Creation Support
      try {
        await this.pool.query("SELECT 1");
      } catch (err: unknown) {
        const dbErr = err as { code?: string; errno?: number; message?: string } | null;
        const isMissingDb =
          dbErr?.code === "ER_BAD_DB_ERROR" ||
          dbErr?.errno === 1049 ||
          Boolean(dbErr?.message?.includes("Unknown database"));

        if (
          isMissingDb &&
          !(options as { skipSchemaBootstrap?: boolean } | undefined)?.skipSchemaBootstrap
        ) {
          const dbName = this.activeDatabaseName;
          if (dbName && dbName !== "unknown") {
            logger.info(`[mariadb] Database "${dbName}" not found. Attempting auto-creation...`);
            const adminConfig = { ...poolConfig };
            delete adminConfig.database;
            if (adminConfig.uri) {
              const url = new URL(adminConfig.uri);
              url.pathname = "/";
              adminConfig.uri = url.toString();
            }

            const adminConn = await mysql.createConnection(adminConfig);
            try {
              await adminConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
              await adminConn.end();
              await this.pool.query("SELECT 1");
            } catch (createErr) {
              await adminConn.end();
              throw createErr;
            }
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }

      this._db = drizzle(this.pool, { schema, mode: "default" });
      const [verRows] = await this.pool
        .query("SELECT VERSION() AS ver; SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
        .catch(async () => {
          const [v] = await this.pool!.query("SELECT VERSION() AS ver");
          await this.pool!.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
          return [v];
        });
      const verRow = Array.isArray(verRows)
        ? Array.isArray(verRows[0])
          ? verRows[0][0]
          : verRows[0]
        : verRows;
      const verStr = String((verRow as { ver?: string } | undefined)?.ver ?? "");
      const parsedVersion = parseMariaDbBanner(verStr);
      if (!parsedVersion || !isSupportedMariaDbVersion(parsedVersion)) {
        throw new Error(
          `Unsupported MariaDB/MySQL server version ("${verStr || "unknown"}"): SveltyCMS requires MariaDB 11.4+ (11.4 LTS – 13.2).`,
        );
      }
      this._serverVersion = parsedVersion;
      this._updateReturningSupported = this._serverVersion.major >= 13;
      this.capabilities.supportsReturning = this._updateReturningSupported;

      this.connected = true;
      // The compiler's `col = ?` / `LIKE` form assumes a case-insensitive column
      // collation. Verify the server default once per connection; a `_bin` or
      // `_cs` server falls back to `lower()` so `$ieq` cannot become
      // case-sensitive. Per-column overrides are rare and remain a documented
      // residual (see docs/reference/database/mariadb-implementation.mdx).
      try {
        const [collRows] = await this.pool.query("SELECT @@collation_server AS coll");
        const collRow = (collRows as Array<{ coll?: unknown }> | undefined)?.[0];
        const collName = String(collRow?.coll ?? "");
        this._ciCollation = isCaseInsensitiveCollation(collName);
        if (!this._ciCollation) {
          logger.warn(
            `[mariadb] Server collation "${collName}" is case-sensitive — case-insensitive filters fall back to lower().`,
          );
        }
      } catch {
        // catch-allow: a failed probe must fail safe (use lower()),
        // not block the connection.
        this._ciCollation = false;
      }
      const poolMax = poolConfig.connectionLimit || 20;
      this.initNetworkQueueGate("MariaDB", poolMax);
      logger.info("Connected to MariaDB");
      return { success: true, data: undefined };
    } catch (error) {
      if (this.pool) {
        await this.pool.end().catch(() => {
          logger.debug("MariaDB pool end failed during connection error cleanup");
        });
        this.pool = null;
      }
      this._db = null;
      this.connected = false;
      this.resetRuntimeCaches();
      this.resetMariaConnectionState();
      return this.handleError(error, "CONNECTION_FAILED");
    }
  }

  public getClient(): import("mysql2/promise").Pool | null {
    return this.pool;
  }

  async disconnect(): Promise<DatabaseResult<void>> {
    this.resetRuntimeCaches();
    this.resetMariaConnectionState();
    await this.closeAllTenantPools();
    if (this.queueGate) {
      this.queueGate.clear("MariaDB disconnected");
      this.queueGate = undefined;
    }
    if (this.pool) {
      this.markIntentionalDisconnect();
      await this.pool.end();
      this.pool = null;
      this._db = null;
      this.connected = false;
      logger.info("Disconnected from MariaDB");
    }
    return { success: true, data: undefined };
  }

  private getInternalPool(): MysqlInternalPool {
    const rawPool = this.pool as unknown as MysqlInternalPool;
    return rawPool.pool ?? rawPool;
  }

  async getConnectionHealth(): Promise<
    DatabaseResult<{
      healthy: boolean;
      latency: number;
      activeConnections: number;
    }>
  > {
    if (!(this.connected && this.pool)) {
      return this.notConnectedError();
    }
    const start = Date.now();
    try {
      await this.pool.query("SELECT 1");
      const latency = Date.now() - start;
      const internalPool = this.getInternalPool();
      const all = internalPool._allConnections?.length || 0;
      const free = internalPool._freeConnections?.length || 0;

      return {
        success: true,
        data: {
          healthy: true,
          latency,
          activeConnections: Math.max(0, all - free),
        },
      };
    } catch (error) {
      return this.handleError(error, "HEALTH_CHECK_FAILED");
    }
  }

  async isEmpty(): Promise<DatabaseResult<boolean>> {
    if (!this.pool) return this.notConnectedError();
    try {
      const [rows] = await this.pool.execute(
        "SELECT COUNT(*) as count FROM information_schema.tables WHERE table_schema = ?",
        [this.activeDatabaseName],
      );
      const count = Number((rows as Array<{ count?: number }>)[0]?.count ?? 0);
      return { success: true, data: count === 0 };
    } catch (error) {
      return this.handleError(error, "CHECK_EMPTY_FAILED");
    }
  }

  async getConnectionPoolStats(): Promise<DatabaseResult<ConnectionPoolStats>> {
    if (!this.pool) return this.notConnectedError();
    return this.wrap(async () => {
      const internalPool = this.getInternalPool();

      const total = internalPool.config?.connectionLimit || 100;
      const all = internalPool._allConnections?.length || 0;
      const free = internalPool._freeConnections?.length || 0;
      const queue = internalPool._connectionQueue?.length || 0;
      const gateStats = this.queueGate?.getMetrics();

      return {
        total: gateStats?.maxConcurrency ?? total,
        active: gateStats?.active ?? Math.max(0, all - free),
        idle: free,
        waiting: (gateStats?.waiting ?? 0) + queue,
        avgConnectionTime: 0,
      };
    }, "POOL_STATS_FAILED");
  }

  // --------------------------------------------------------------------------
  // Schema & Table Management
  // --------------------------------------------------------------------------

  public createDynamicTableDefinition(tableName: string, columnsToAdd?: Map<string, string>) {
    const booleanCols: string[] = ["isDeleted"];
    const columns: Record<string, MySqlColumnBuilderBase> = {
      _id: varchar("_id", { length: 36 }).primaryKey(),
      tenantId: varchar("tenantId", { length: 36 }),
      collection: varchar("collection", { length: 255 }),
      slug: varchar("slug", { length: 255 }),
      locale: varchar("locale", { length: 50 }),
      publishedAt: datetime("publishedAt"),
      data: json("data").notNull().default({}),
      status: varchar("status", { length: 50 }).notNull().default("draft"),
      isDeleted: boolean("isDeleted").notNull().default(false),
      // Soft-delete audit pair (parity with Mongo): written by crud.delete/deleteMany
      // so the trash can show who deleted an entry and when.
      deletedAt: datetime("deletedAt", { fsp: 3 }),
      deletedBy: varchar("deletedBy", { length: 36 }),
      createdAt: datetime("createdAt", { fsp: 3 })
        .notNull()
        .default(sql`CURRENT_TIMESTAMP`),
      updatedAt: datetime("updatedAt", { fsp: 3 })
        .notNull()
        .default(sql`CURRENT_TIMESTAMP`),
    };

    if (columnsToAdd) {
      const additions = buildDynamicColumnAdditions(columnsToAdd, RESERVED_DYNAMIC_COLUMNS);
      for (const { name, kind } of additions.columns) {
        columns[name] =
          kind === "integer"
            ? int(name)
            : kind === "boolean"
              ? boolean(name)
              : varchar(name, { length: 255 });
      }
      booleanCols.push(...additions.booleanColumns);
    }

    registerTableSchema(tableName, Object.keys(columns), booleanCols);

    return mysqlTable(tableName, columns);
  }

  // --------------------------------------------------------------------------
  // Raw Access
  // --------------------------------------------------------------------------

  /**
   * Covering index for a query-builder list sorted by a physical column other
   * than `updatedAt`. Fire-and-forget so the discovering read does not wait.
   */
  protected override scheduleListSortIndex(tableName: string, plan: ListIndexRequest): void {
    const spec = this.buildListSortIndexSpec(tableName, plan);
    if (!spec) return;
    const ddl = `CREATE INDEX IF NOT EXISTS \`${spec.indexName}\` ON \`${spec.safeTable}\` ${spec.cols}`;
    void this.raw.execute(ddl).catch((err: unknown) => {
      logger.debug(
        `[MariaDB] list index failed for ${tableName}.${plan.column}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  public override get sqlDialect(): SqlDialect {
    return MARIADB_DIALECT;
  }

  /**
   * Run a compiled list/count statement on the MariaDB connection pool.
   * Direct invocation bypasses wrapper allocation in `raw.execute`.
   */
  public override async executeCompiled(
    sqlText: string,
    params: readonly unknown[],
    options?: BaseQueryOptions,
  ): Promise<unknown[]> {
    const tenantId =
      (options?.tenantId as string | undefined) ??
      (getRequestDbAdapter()?.boundTenantId as string | undefined) ??
      null;
    const pool = (tenantId && this._tenantPools.get(tenantId)) || this.pool;
    if (!pool) throw new Error("Database not connected");
    const run = async () => {
      const [rows] = await pool.execute(sqlText, [...params] as MysqlExecuteValues);
      return Array.isArray(rows) ? (rows as unknown[]) : [];
    };
    if (options?.transaction || !this.queueGate || this.queueGate.isInsideActiveContext()) {
      return run();
    }
    return this.queueGate.acquire(run);
  }

  public get raw(): {
    execute: (sql: string, params?: unknown[]) => Promise<unknown>;
    client: mysql.Pool | null;
  } {
    const tenantId = (getRequestDbAdapter()?.boundTenantId as string | undefined) ?? null;
    const pool = (tenantId && this._tenantPools.get(tenantId)) || this.pool;
    return {
      execute: async (sqlText: string, params: unknown[] = []) => {
        if (!pool) throw new Error("Database not connected");
        if (this.queueGate) {
          return this.queueGate.acquire(async () => {
            const [rows] = await pool.execute(sqlText, params as MysqlExecuteValues);
            return rows;
          });
        }
        const [rows] = await pool.execute(sqlText, params as MysqlExecuteValues);
        return rows;
      },
      client: pool,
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
    _conflictTarget: unknown[],
    options: BaseQueryOptions = {},
  ): Promise<void> {
    const resolvedTable = this.resolveTableOrThrow(table);
    await this.wrap(
      async () => {
        const db = this.getDrizzleInstance(options);
        const cleanValues = stripUndefinedEntries(values);
        await db.insert(resolvedTable).values(cleanValues).onDuplicateKeyUpdate!({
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

  /**
   * Whether JSON path arguments (`$.field`) may be bound as `?` parameters in
   * server-side prepared statements. Parameterized paths keep the statement
   * text stable per table so mysql2's prepared-statement cache hits for every
   * field instead of re-preparing per field name. Servers that reject a
   * parameter in a JSON path (ER_PARSE_ERROR) permanently fall back to the
   * interpolated (identifier-safe) path literal.
   */
  private _jsonPathParamsSupported: boolean | null = null;

  /** JSON-path token + bound params for the `data` column increment. */
  private mariaJsonPathTokens(safeField: string): { token: string; params: unknown[] } {
    const path = buildMariaDbJsonPath(safeField);
    if (this._jsonPathParamsSupported === false) {
      return { token: `'${path}'`, params: [] };
    }
    return { token: "?", params: [path, path] };
  }

  private static isMariaJsonPathError(err: unknown): boolean {
    const errno = (err as { errno?: number } | null)?.errno;
    const message = err instanceof Error ? err.message : "";
    return errno === 1064 || /syntax|parse error/i.test(message);
  }

  /** SQL fragment: JSON_SET(...) increment expression for the `data` column. */
  private mariaJsonSetExpr(token: string): string {
    return `JSON_SET(COALESCE(\`data\`, '{}'), ${token}, COALESCE(JSON_EXTRACT(COALESCE(\`data\`, '{}'), ${token}), 0) + ?)`;
  }

  /**
   * Narrow classifier for "this server rejects the RETURNING syntax" errors.
   * Constraint errors (1062 duplicate key, 1452 FK, …) must never trigger a
   * silent fallback or downgrade a version-derived capability flag.
   */
  private static isMariaReturningUnsupportedError(err: unknown): boolean {
    const raw = err as {
      errno?: number;
      code?: string;
      message?: string;
      cause?: unknown;
    } | null;
    const cause = (raw?.cause ?? raw) as {
      errno?: number;
      code?: string;
      message?: string;
    } | null;
    if (cause?.errno === 1064 || cause?.code === "ER_PARSE_ERROR") return true;
    const message = cause?.message ?? raw?.message ?? (err instanceof Error ? err.message : "");
    return /syntax error|parse error|returning.*not supported|unsupported.*returning/i.test(
      message,
    );
  }

  /** mysql2 Date serialization shape: 'YYYY-MM-DD HH:MM:SS.mmm' (UTC). */
  private static mariaDateString(d: Date): string {
    return d.toISOString().replace("T", " ").slice(0, 23);
  }

  /** Serialize non-Date objects to JSON text for mysql2 parameter binding. */
  private static bindMariaValue(v: unknown): unknown {
    return v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v;
  }

  /**
   * Execute a data-column JSON increment with parameterized paths, retrying
   * once with the interpolated path literal when the server rejects `?` in a
   * JSON path (the first rejection flips the flag permanently).
   */
  private async mariaExecJsonIncrement(
    buildSql: (token: string) => string,
    buildParams: (pathParams: unknown[]) => unknown[],
    safeField: string,
  ): Promise<unknown> {
    if (this._jsonPathParamsSupported === false) {
      const { token, params } = this.mariaJsonPathTokens(safeField);
      return this.raw.execute(buildSql(token), buildParams(params));
    }
    try {
      const { token, params } = this.mariaJsonPathTokens(safeField);
      const result = await this.raw.execute(buildSql(token), buildParams(params));
      this._jsonPathParamsSupported = true;
      return result;
    } catch (err) {
      if (this._jsonPathParamsSupported === null && AdapterCore.isMariaJsonPathError(err)) {
        this._jsonPathParamsSupported = false;
        logger.debug(
          `[mariadb] JSON path parameter rejected by the server, using interpolated path for atomicIncrement`,
        );
        const { token, params } = this.mariaJsonPathTokens(safeField);
        return this.raw.execute(buildSql(token), buildParams(params));
      }
      throw err;
    }
  }

  /**
   * Single-round-trip upsert when the conflict is on _id (or a unique column):
   * INSERT ... ON DUPLICATE KEY UPDATE ... RETURNING (guaranteed on MariaDB
   * 11.4+). Base upsert() would do findOne + update/insert (2 RT). Only a
   * server-side syntax rejection falls back to the shared path; constraint and
   * transport errors surface as failures.
   */
  override async upsert<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    data: EntityCreate<T>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T>> {
    try {
      const table = this.getTable(collection);
      if (!table) throw new Error(`Collection table not found: ${collection}`);
      const idCol = this.getIdColumn(table);
      if (!idCol) throw new Error("ID column not found");
      const idColName = idCol.name || "_id";

      // Only when the conflict filter is a pure _id lookup (common sync/import path)
      const lookupId = extractPkConflictId(query);
      if (!lookupId) return super.upsert(collection, query, data, options);

      const tableName = getTableName(table as Table);
      const now = new Date();
      const values = this.prepareValues(
        table,
        { ...data, [idColName]: lookupId },
        lookupId,
        now,
        options,
      );
      // Ensure PK present in the insert column list
      if (values[idColName] === undefined) values[idColName] = String(lookupId);

      const cols = Object.keys(values);
      if (cols.length === 0) return super.upsert(collection, query, data, options);

      // 🐛 PARTIAL-UPSERT MERGE: `col = VALUES(col)` (below) replaces the JSON `data`
      // blob wholesale, so every field the payload did not mention is deleted.
      // Measured on the live engine: `{"title":"Seed","value":7,"tags":["a"]}`
      // upserted with `{"title":"Upserted Partial"}` becomes
      // `{"title":"Upserted Partial"}` — value/tags gone. This override was added
      // after the shared path had already been fixed for exactly this data-loss class
      // (`jsonUpsertMergeSet`, and the docblock above it names the failing contract:
      // tests/integration/databases/adapter-parity.test.ts "keeps the fields a partial
      // upsert payload does not mention"), and it bypasses that fix.
      //
      // A payload that carries the blob therefore goes back through the shared path,
      // which applies the dialect-correct merge AND the JS hydration MariaDB needs for
      // RFC 7396 patches — reimplementing that here would be a second merge
      // implementation to keep in sync. The single-round-trip fast path stays for
      // payloads that only touch physical columns; a full-document upsert of a
      // blob-backed collection costs one extra round trip in exchange for not losing
      // columns (the correct trade for a sync/import path).
      const dataColumn = this.getColumn(table, "data");
      if (dataColumn && ("data" in values || (dataColumn.name ?? "") in values)) {
        return super.upsert(collection, query, data, options);
      }
      // Drizzle def property names may differ from physical column names
      // (e.g. plugin_storage: collectionName → `collection`).
      // 🚀 TEMPLATE CACHE: column list, placeholders and the ON DUPLICATE KEY
      // pairs depend only on the column ORDER — build once per shape.
      const tplKey = `${tableName}:${cols.join(",")}`;
      let sqlText = this._mariaUpsertTplCache.get(tplKey);
      if (!sqlText) {
        const physicalName = (c: string) =>
          assertSafeSqlIdentifier(this.getColumn(table, c)?.name ?? c, "column");
        const colList = quoteSqlIdentifierList(
          cols.map((c) => physicalName(c)),
          "`",
        );
        const placeholders = cols.map(() => "?").join(", ");
        // 🛡️ TENANT ISOLATION: never rewrite `tenantId` on the conflict branch, and
        // no-op every other assignment when the existing row belongs to a different
        // tenant. Without this, `ON DUPLICATE KEY UPDATE col = VALUES(col)` let a
        // cross-tenant PK collision overwrite and hijack the victim's row.
        const tenantPhys = this.getColumn(table, "tenantId") ? physicalName("tenantId") : undefined;
        const updatePairs = cols
          .filter((c) => c !== idColName)
          .map((c) => physicalName(c))
          .filter((phys) => !tenantPhys || phys !== tenantPhys)
          .map((phys) =>
            tenantPhys
              ? `\`${phys}\` = IF(\`${tenantPhys}\` <=> VALUES(\`${tenantPhys}\`), VALUES(\`${phys}\`), \`${phys}\`)`
              : `\`${phys}\` = VALUES(\`${phys}\`)`,
          );
        sqlText =
          updatePairs.length > 0
            ? `INSERT INTO \`${tableName}\` (${colList}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updatePairs.join(", ")} RETURNING *`
            : `INSERT INTO \`${tableName}\` (${colList}) VALUES (${placeholders}) RETURNING *`;
        this.evictIfFull(this._mariaUpsertTplCache);
        this._mariaUpsertTplCache.set(tplKey, sqlText);
      }
      const params = cols.map((c) => AdapterCore.bindMariaValue(values[c]));

      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "mysql");
      // Note: buildRawTenantClause may add a tenantId equality to WHERE; for upsert
      // we instead merge tenantId into the row values (done by prepareValues) and
      // rely on the PK conflict. Tenant WHERE on insert is not applicable.
      void tenantSql;
      void tenantParams;

      // 🔬 Parity with SQLite/PG's `db:ins:stmt` — the upsert is a *write* statement and
      // was the last unmarked MariaDB write path (measured N = 0.57 before this mark).
      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
      const rows = (await this.raw.execute(sqlText, params)) as unknown[];
      mStmt?.();
      if (Array.isArray(rows) && rows.length > 0) {
        return {
          success: true,
          data: convertDatesToISO(rows[0], {
            mariaDoubleParseJson: true,
            table: collection,
          }) as unknown as T,
        };
      }
      return super.upsert(collection, query, data, options);
    } catch (err: unknown) {
      if (AdapterCore.isMariaReturningUnsupportedError(err)) {
        logger.debug(
          `MariaDB upsert RETURNING unavailable, using base upsert path: ${getSqlErrorMessage(err)}`,
        );
        return super.upsert(collection, query, data, options);
      }
      return this.handleError<T>(err, "UPSERT_FAILED");
    }
  }

  /**
   * MariaDB 11.4+ supports INSERT … RETURNING natively, but Drizzle's mysql2
   * dialect does not expose `.returning()`. The base insert path calls this
   * raw prepared statement (one round trip with read-back). `skipReturning`
   * skips the RETURNING clause and reconstructs the row from bound values.
   * A foreign transaction without a raw handle declines (returns null) so the
   * caller falls through to Drizzle's transaction-aware path.
   */
  protected override async rawInsertReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    values: Record<string, unknown>,
    options: BaseQueryOptions,
  ): Promise<T | null> {
    if (options?.transaction && !this.getTxnConn(options)) return null;
    const tableName = assertSafeSqlIdentifier(getTableName(table as Table), "table");
    const cols = Object.keys(values);
    if (cols.length === 0) return null;
    // 🚀 NO-READ-BACK: skipReturning avoids RETURNING * round trip
    const skipReturning = options?.skipReturning === true;
    const tplKey = `${tableName}:${cols.join(",")}:${skipReturning ? 1 : 0}`;
    let sqlText = this._mariaInsertReturningTplCache.get(tplKey);
    if (!sqlText) {
      const colList = cols
        .map((c) => {
          // Drizzle def property names may differ from physical column names
          // (e.g. plugin_storage: collectionName → `collection`).
          const phys = this.getColumn(table, c);
          return assertSafeSqlIdentifier(phys?.name ?? c, "column");
        })
        .map((c) => `\`${c}\``)
        .join(", ");
      const placeholders = cols.map(() => "?").join(", ");
      sqlText = skipReturning
        ? `INSERT INTO \`${tableName}\` (${colList}) VALUES (${placeholders})`
        : `INSERT INTO \`${tableName}\` (${colList}) VALUES (${placeholders}) RETURNING *`;
      this.evictIfFull(this._mariaInsertReturningTplCache);
      this._mariaInsertReturningTplCache.set(tplKey, sqlText);
    }
    const params = cols.map((c) => AdapterCore.bindMariaValue(values[c]));
    // 🔬 Parity with SQLite's `db:ins:stmt` — see the PostgreSQL adapter for why the
    // count matters (N = Σ db:*:stmt ÷ ns:persist) and what this span contains.
    const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
    const rows = await this.getRawExec(options)(sqlText, params);
    mStmt?.();
    if (skipReturning) {
      return convertDatesToISO(values, {
        table: collection,
        inPlace: true,
      }) as unknown as T;
    }
    if (Array.isArray(rows) && rows.length > 0) {
      return convertDatesToISO(rows[0], {
        mariaDoubleParseJson: true,
        table: collection,
        inPlace: true,
      }) as unknown as T;
    }
    // INSERT already executed with RETURNING *; an empty result must not replay
    // the write through the Drizzle fallback — synthesize from the bound values.
    return convertDatesToISO(this.synthesizeInsertRow(table, values, { intBooleans: true }), {
      ...this.convertDatesOptions,
      table: collection,
    }) as unknown as T;
  }

  /**
   * Phase 2 statement coalescing gate: concurrent single-row inserts for the
   * same collection coalesce into one multi-VALUES statement (PostgreSQL
   * parity). On by default. `SVELTY_WRITE_COALESCING=0` restores one
   * statement per insert. A size-1 wave does not block the next wave.
   */
  protected override get insertCoalescingEnabled(): boolean {
    return process.env.SVELTY_WRITE_COALESCING !== "0";
  }

  /**
   * Tx-scoped mysql2 connection when inside a transaction started by the
   * Maria TransactionModule (which stashes the dedicated pool connection on
   * `transaction.conn`). Falls back to reading it off the drizzle tx session.
   * Returns null when the transaction carries no raw handle (callers then
   * defer to the Drizzle path, preserving rollback semantics).
   */
  protected getTxnConn(options: BaseQueryOptions): MysqlConnectionLike | null {
    return this.extractTransactionRawHandle<MysqlConnectionLike>(options, "conn");
  }

  /**
   * Raw statement executor honoring the tx connection: `conn.execute` returns
   * [rows, fields] (same unwrap as this.raw.execute) — bound here once so raw
   * paths stay single-line swaps between pool and txn.
   */
  getRawExec(options: BaseQueryOptions): (sql: string, params?: unknown[]) => Promise<unknown[]> {
    const txnConn = this.getTxnConn(options);
    if (txnConn) {
      return async (sqlText: string, params: unknown[] = []) => {
        const [rows] = await txnConn.execute(sqlText, params);
        return rows as unknown[];
      };
    }
    const tenantId =
      (options?.tenantId as string | undefined) ??
      (getRequestDbAdapter()?.boundTenantId as string | undefined) ??
      null;
    const pool = (tenantId && this._tenantPools.get(tenantId)) || this.pool;
    return async (sqlText: string, params: unknown[] = []) => {
      if (!pool) throw new Error("Database not connected");
      const [rows] = await pool.execute(sqlText, params as MysqlExecuteValues);
      // mysql2 returns OkPacket / ResultSetHeader for non-SELECT statements;
      // the raw callers only ever read rows, so the union is narrowed here.
      return rows as unknown as unknown[];
    };
  }

  override async insert<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T>> {
    if (typeof collection !== "string") {
      return this.invalidCollectionResult(collection);
    }
    const invalid = this.validateEntryId(collection, (data as { _id?: unknown })?._id);
    if (invalid) return invalid;
    // Phase 2 statement coalescing (PG parity): route through the base
    // executeInsert so concurrent same-collection inserts coalesce via the
    // per-collection StatementCoalescer into rawInsertManyReturning's one
    // multi-VALUES statement. `SVELTY_WRITE_COALESCING=0` keeps this
    // adapter's dedicated raw INSERT path hot (A/B control lane). Batches
    // that the engine declines replay per row through the base path's
    // missing-table provision (fault isolation).
    if (this.insertCoalescingEnabled && !options?.transaction) {
      return super.insert(collection, data, options);
    }
    // Inside an outer transaction WITHOUT a raw handle (a Drizzle tx from
    // another caller) the raw pool path would bypass the txn connection and
    // commit immediately — defer to the base Drizzle path. With the
    // TransactionModule's raw handle, run the raw INSERT on the txn
    // connection instead (single code path).
    const txnConn = this.getTxnConn(options);
    if (options?.transaction && !txnConn) {
      return super.insert(collection, data, options);
    }
    return this.wrap(
      async () => {
        const rawExec = this.getRawExec(options);
        const d =
          this.hooks.length > 0
            ? await this.runHooks("before", "insert", collection, data, options)
            : data;
        const table = this.getTable(collection);
        if (!table) throw new Error(`Collection table not found: ${collection}`);
        if (!this._registeredSchemas.has(collection)) {
          this.ensureTableSchemaRegistered(table, collection);
          this._registeredSchemas.add(collection);
        }
        const id = ((d as { _id?: DatabaseId })?._id || generateUUID()) as DatabaseId;
        const now = new Date();
        const values = this.prepareValues(table, d, id, now, options);
        // Old tables predate the DDL timestamp defaults — always write both
        // timestamps explicitly so createdAt is never NULL.
        if (values.createdAt === undefined) values.createdAt = now;

        const runInsert = async () => {
          const tableName = getTableName(table as Table);
          const cols = Object.keys(values);
          if (cols.length === 0) {
            return convertDatesToISO(values, {
              ...this.convertDatesOptions,
              table: collection,
            }) as unknown as T;
          }
          const tplKey = `${tableName}:${cols.join(",")}`;
          let tpl = this._mariaInsertTplCache.get(tplKey);
          if (!tpl) {
            const colList = cols
              .map((c) => {
                const phys = this.getColumn(table, c);
                return assertSafeSqlIdentifier(phys?.name ?? c, "column");
              })
              .map((c) => `\`${c}\``)
              .join(", ");
            tpl = {
              sqlPrefix: `INSERT INTO \`${tableName}\` (${colList}) VALUES (`,
              cols,
            };
            this._mariaInsertTplCache.set(tplKey, tpl);
          }
          const placeholders: string[] = [];
          const params: unknown[] = [];
          for (let i = 0; i < cols.length; i++) {
            const v = values[cols[i]];
            // Missing/undefined values bind as literal DEFAULT — mysql2
            // throws on undefined bind params.
            if (v === undefined) {
              placeholders.push("DEFAULT");
              continue;
            }
            params.push(AdapterCore.bindMariaValue(v));
            placeholders.push("?");
          }
          const sqlText = `${tpl.sqlPrefix}${placeholders.join(", ")})`;
          await rawExec(sqlText, params);
          return convertDatesToISO(this.synthesizeInsertRow(table, values, { intBooleans: true }), {
            ...this.convertDatesOptions,
            table: collection,
          }) as unknown as T;
        };

        let finalData: T;
        try {
          finalData = await runInsert();
        } catch (err: unknown) {
          // Auto-provision dynamic collection tables on first write.
          if (this.isMissingTableError(err)) {
            await this.createModel({
              _id: collection,
              name: collection,
              fields: [],
            });
            finalData = await runInsert();
          } else {
            throw err;
          }
        }

        return this.hooks.length > 0
          ? await this.runHooks("after", "insert", collection, finalData, options)
          : finalData;
      },
      "INSERT_FAILED",
      undefined,
      { ...options, isWrite: true, skipMeta: true },
    );
  }

  /**
   * Raw multi-VALUES INSERT fast path — serves both the seed `insertMany`
   * path and the Phase 2 StatementCoalescer contract: it receives prepared
   * `prepareValues` rows (timestamps/tenant baked in) and returns the created
   * rows in INPUT ORDER, or null to decline (the coalescer then replays per
   * row — fault isolation). One multi-row statement per chunk instead of the
   * Drizzle AST build. MariaDB materializes multi-row RETURNING (slow —
   * measured 62 RPS vs 190 for the no-read-back path), so RETURNING is
   * deliberately NOT used: rows are synthesized from the prepared values
   * exactly like the single-row no-read-back path, which makes the input
   * order mapping exact by construction. Falls back to the base path on any
   * error or inside an outer transaction.
   *
   * Measured and deliberately NOT replaced by `INSERT … SELECT FROM
   * JSON_TABLE` (A/B, 2026-10-04): direct binding beats JSON parse+extract
   * for inserts — the JSON_TABLE variant measured BULK INSERT (100)
   * 2.70 → 3.24 ms (+19 %) and seed burst 7,676 → 4,899 docs/s (−36 %),
   * because multi-VALUES binds values natively while JSON_TABLE pays a
   * full JSON document parse per batch. (The UPDATE twin DID win because it
   * replaced N per-row statements, not direct binding.)
   */
  protected override async rawInsertManyReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    batchValues: Record<string, unknown>[],
    options: BaseQueryOptions,
  ): Promise<T[] | null> {
    const inOuterTxn = Boolean(options?.transaction);
    const txnConn = this.getTxnConn(options);
    if (inOuterTxn && !txnConn) return null;

    let tableName = "unknown";
    try {
      const len = batchValues.length;
      if (len === 0) return [];
      const rawExec = this.getRawExec(options);
      tableName = getTableName(table as Table);
      const safeTableName = assertSafeSqlIdentifier(tableName, "table");

      const synthesizedRows: Record<string, unknown>[] = Array.from({ length: len });
      for (let i = 0; i < len; i++) {
        synthesizedRows[i] = this.synthesizeInsertRow(table, batchValues[i], { intBooleans: true });
      }

      const cols = collectRowColumnUnion(synthesizedRows);
      if (cols.length === 0) return [];

      const maxParams = 65000;
      const chunkSize = computeRowChunkSize(cols.length, maxParams);
      const colList = quoteSqlIdentifierList(
        cols.map((c) => assertSafeSqlIdentifier(this.getColumn(table, c)?.name ?? c, "column")),
        "`",
      );

      for (let start = 0; start < len; start += chunkSize) {
        const chunk = synthesizedRows.slice(start, start + chunkSize);
        const { valuesSql, params } = buildMultiRowValuesSql(chunk, {
          columns: cols,
          defaultSql: "DEFAULT",
          bind: (value) =>
            value === undefined
              ? null
              : { placeholder: "?", param: AdapterCore.bindMariaValue(value) },
        });
        const sqlText = `INSERT INTO \`${safeTableName}\` (${colList}) VALUES ${valuesSql}`;
        // 🔬 Parity with the single-row `db:ins:stmt` — one mark per *chunk*
        // statement (chunkSize is params-bound, so long batches emit several).
        const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
        await rawExec(sqlText, params);
        mStmt?.();
      }

      const skipReturning = options?.skipReturning === true;
      if (skipReturning) {
        return synthesizedRows as unknown as T[];
      }
      return convertArrayDatesToISO(synthesizedRows, {
        ...this.convertDatesOptions,
        mariaDoubleParseJson: true,
        table: collection,
        inPlace: true,
      }) as unknown as T[];
    } catch (err) {
      // Never swallow silently: an insertMany failure must be visible in logs,
      // not vanish into the caller's fallback unannounced.
      logger.debug(`[mariadb] rawInsertManyReturning failed for ${tableName}:`, err);
      return null;
    }
  }

  /**
   * MariaDB 13.0+ supports single-table `UPDATE ... RETURNING` (template
   * `tpl.sqlReturning`); 11.4–12.x runs the cached prepared `tpl.sqlSkip` and
   * reads the row back via the cached `rawFindById` statement.
   */
  override async update<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    data: EntityUpdate<T>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T>> {
    const skipReturning = options?.skipReturning === true;
    // Inside an outer transaction WITHOUT a raw handle (a Drizzle tx from
    // another caller) the raw pool path would bypass the txn connection —
    // defer to the base Drizzle path. With the TransactionModule's raw
    // handle, run the raw UPDATE on the txn connection (single code path).
    const txnConn = this.getTxnConn(options);
    if (options?.transaction && !txnConn) {
      return super.update(collection, id, data, options);
    }
    // ENTERPRISE `_id` CONTRACT: this override replaces the base `update()` in
    // SqlAdapterCore, which is where `validateEntryId()` runs. Without the call
    // here a non-UUID id reaches SQL, matches no row and surfaces as
    // UPDATE_NOT_FOUND instead of INVALID_ID_FORMAT (adapter-parity contract).
    const invalidId = this.validateEntryId(collection, id);
    if (invalidId) return invalidId;
    const rawExec = this.getRawExec(options);
    try {
      const d =
        this.hooks.length > 0
          ? await this.runHooks("before", "update", collection, data, options)
          : data;
      const table = this.getTable(collection);
      if (!table) throw new Error(`Collection table not found: ${collection}`);
      const idCol = this.getIdColumn(table);
      if (!idCol) throw new Error("ID column not found");
      const idColName = idCol.name || "_id";
      const tableName = getTableName(table as Table);

      const now = new Date();
      const values = this.prepareUpdateValues(table, d, id, now, options);
      // Drop the PK from SET (never write _id back)
      delete values[idColName];
      delete values["id"];

      // Same partial-update merge decision as the shared path: `JSON_MERGE_PATCH`
      // cannot express a nested-object or explicit-null patch, so hydrate and merge
      // the stored blob in JS first and write a complete document.
      const jsonPatch = getJsonDataPatch(values);
      if (jsonPatch && jsonPatchNeedsJsMerge(jsonPatch)) {
        await this.hydrateJsonDataPatch(values, table, id, options);
      }

      const setPairs: string[] = [];
      const params: unknown[] = [];
      const columns = Object.keys(values);
      if (columns.length === 0) {
        return super.update(collection, id, data, options);
      }
      // 🔀 PARTIAL-UPDATE MERGE: a live patch marker means the `data` blob must merge
      // (`JSON_MERGE_PATCH` is RFC 7396 — exact for the scalar/array patches that
      // reach this point; nested objects and explicit nulls were already merged in
      // JS just above). Without it a PATCH would replace every dynamic field.
      const mergeJsonData = getJsonDataPatch(values) !== undefined;

      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "mysql");

      // 🚀 TEMPLATE CACHE (parity with SQLite/PG): the SET list, WHERE clause and
      // both SQL variants depend only on the column ORDER (the key captures it),
      // tenant clause, merge mode and RETURNING choice — build once per shape.
      const cacheKey = `${tableName}|${columns.join(",")}|${skipReturning ? 1 : 0}|${mergeJsonData ? 1 : 0}|${tenantSql}`;
      let tpl = this._mariaUpdateTplCache.get(cacheKey);
      if (!tpl) {
        for (const col of columns) {
          // Drizzle def property names may differ from physical column names
          // (e.g. plugin_storage: collectionName → `collection`).
          const phys = this.getColumn(table, col);
          const safeCol = assertSafeSqlIdentifier(phys?.name ?? col, "column");
          setPairs.push(
            this.isJsonColumn(phys) && mergeJsonData
              ? `\`${safeCol}\` = JSON_MERGE_PATCH(COALESCE(\`${safeCol}\`, '{}'), ?)`
              : `\`${safeCol}\` = ?`,
          );
        }
        const safeIdCol = assertSafeSqlIdentifier(idColName, "column");
        const safeTable = assertSafeSqlIdentifier(tableName, "table");
        const whereSql = `\`${safeIdCol}\` = ?${tenantSql}`;
        const setSql = setPairs.join(", ");
        tpl = {
          sqlSkip: `UPDATE \`${safeTable}\` SET ${setSql} WHERE ${whereSql}`,
          sqlReturning: `UPDATE \`${safeTable}\` SET ${setSql} WHERE ${whereSql} RETURNING *`,
        };
        this.evictIfFull(this._mariaUpdateTplCache);
        this._mariaUpdateTplCache.set(cacheKey, tpl);
      }
      for (const col of columns) {
        const val = values[col];
        params.push(val === undefined ? null : AdapterCore.bindMariaValue(val));
      }

      const useReturning = !skipReturning && this._updateReturningSupported;
      const sqlText = useReturning ? tpl.sqlReturning : tpl.sqlSkip;
      // 🔬 Parity with SQLite/PG's `db:upd:stmt` — without this mark MariaDB's writes
      // produced fewer statement spans than writes (measured N = 0.44), which made its
      // round-trip count uncountable. One mark per statement, so
      // N = Σ db:*:stmt ÷ ns:persist and per-statement latency compare across engines.
      const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:upd:stmt") : null;
      const rows: unknown = await rawExec(sqlText, [...params, String(id), ...tenantParams]);
      mStmt?.();

      if (skipReturning) {
        const reconstructed = {
          ...values,
          [idColName]: id,
        } as Record<string, unknown>;
        const converted = convertDatesToISO(reconstructed, {
          mariaDoubleParseJson: true,
          table: collection,
          inPlace: true,
        }) as unknown as T;
        const finalData =
          this.hooks.length > 0
            ? await this.runHooks("after", "update", collection, converted, options)
            : converted;
        this.metrics.queryCount++;
        return this.okEnvelope(finalData, true);
      }

      if (useReturning && Array.isArray(rows) && rows.length > 0) {
        const converted = convertDatesToISO(rows[0], {
          mariaDoubleParseJson: true,
          table: collection,
          inPlace: true,
        }) as unknown as T;
        const finalData =
          this.hooks.length > 0
            ? await this.runHooks("after", "update", collection, converted, options)
            : converted;
        this.metrics.queryCount++;
        return this.okEnvelope(finalData, true);
      }

      // When UPDATE ... RETURNING is not used, `rows` is mysql2's ResultSetHeader.
      // Check affectedRows and read back the updated row via cached rawFindById.
      const affected = Number((rows as { affectedRows?: number } | undefined)?.affectedRows ?? -1);
      if (affected === 0) {
        return {
          success: false,
          message: `Record with id ${String(id)} not found in ${collection}`,
          error: {
            code: "UPDATE_NOT_FOUND",
            message: `Record with id ${String(id)} not found in ${collection}`,
          },
        };
      }
      const rawFetched = await this.rawFindById<T>(table, collection, id, options);
      if (rawFetched && typeof rawFetched === "object") {
        const finalData =
          this.hooks.length > 0
            ? await this.runHooks("after", "update", collection, rawFetched, options)
            : rawFetched;
        this.metrics.queryCount++;
        return this.okEnvelope(finalData as T, true);
      }
      const fetched = await this.findById<T>(collection, id, options);
      if (fetched.success && fetched.data) {
        const finalData =
          this.hooks.length > 0
            ? await this.runHooks("after", "update", collection, fetched.data, options)
            : fetched.data;
        this.metrics.queryCount++;
        return this.okEnvelope(finalData as T, true);
      }
    } catch (err: unknown) {
      // A version-derived capability is only downgraded on a genuine syntax
      // rejection — a constraint/transport error must not permanently disable it.
      if (this._updateReturningSupported && AdapterCore.isMariaReturningUnsupportedError(err)) {
        this._updateReturningSupported = false;
        this.capabilities.supportsReturning = false;
      }
      logger.debug(
        `MariaDB raw update path fell back to base update path: ${getSqlErrorMessage(err)}`,
      );
    }
    return super.update(collection, id, data, options);
  }

  /**
   * API-12 maintenance hook: surgically rewrite one stored timestamp column.
   *
   * Historical rows written on a non-UTC DB session hold local wall-clock that
   * `sqlTimestampToIso` labelled `Z`. The normal `crud.update` path cannot fix
   * them — `createdAt` is insert-only and `updatedAt` is re-stamped to "now" on
   * every write. This issues a single-column, tenant-scoped `UPDATE` with
   * validated identifiers, binding the corrected instant as a `Date` (which the
   * driver serialises to UTC wall-clock under `timezone: "Z"`).
   *
   * Callers are maintenance scripts with an explicit operator opt-in; this is
   * never reached by runtime request paths.
   *
   * @returns affected row count (0 when the id/tenant does not match)
   */
  public async repairStoredTimestamp(
    collection: string,
    id: DatabaseId,
    field: string,
    isoTimestamp: string,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<{ affected: number }>> {
    return this.wrap(
      async () => {
        const table = this.getTable(collection);
        if (!table) throw new Error(`Collection table not found: ${collection}`);
        const column = this.getColumn(table, field);
        if (!column?.name) throw new Error(`Column not found: ${collection}.${field}`);
        const idColumn = this.getColumn(table, "_id") || this.getColumn(table, "id");
        if (!idColumn?.name) throw new Error(`ID column not found: ${collection}`);
        const timestamp = parseISODateStringStrict(isoTimestamp);
        if (!timestamp) throw new Error(`Invalid ISO timestamp: ${isoTimestamp}`);

        const tableName = assertSafeSqlIdentifier(getTableName(table as Table), "table");
        const columnName = assertSafeSqlIdentifier(column.name, "column");
        const idColumnName = assertSafeSqlIdentifier(idColumn.name, "column");
        const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "mysql");

        const result = await this.raw.execute(
          `UPDATE \`${tableName}\` SET \`${columnName}\` = ? WHERE \`${idColumnName}\` = ?${tenantSql}`,
          [timestamp, String(id), ...tenantParams],
        );
        const affected = Number((result as { affectedRows?: number } | null)?.affectedRows ?? 0);
        return { affected };
      },
      "REPAIR_TIMESTAMP_FAILED",
      undefined,
      { ...options, isWrite: true },
    );
  }

  /**
   * Raw heterogeneous bulk UPDATE for MariaDB — one prepared statement
   * instead of N per-row UPDATEs (BatchModule.bulkUpdate's transactional
   * fallback loop, which also errored on blob-field payloads: Drizzle
   * mysql2 .set() rejects keys that live in the JSON `data` column).
   *
   * Builds `SET \`col\` = CASE \`_id\` WHEN ? THEN ? … ELSE \`col\` END` for
   * varying columns (rows omitting a column fall through to ELSE), plain
   * `\`constCol\` = ?` for columns every row sets to the same value
   * (updatedAt, tenantId), and `WHERE \`_id\` IN (?, …)` + tenant clause.
   *
   * Values come from prepareUpdateValues (same semantics as crud.update);
   * binding mirrors rawInsertReturning (objects→JSON text, Date objects
   * bound natively by mysql2). Chunks run inside a pool transaction so a
   * batch is all-or-nothing; returns null on any failure (nothing committed).
   */
  public override async rawBulkUpdate(
    table: unknown,
    _collection: string,
    updates: Array<{ id: DatabaseId; data: Partial<Record<string, unknown>> }>,
    now: Date,
    options: BaseQueryOptions,
  ): Promise<{ modifiedCount: number } | null> {
    let tableName = "unknown";
    try {
      if (!this.pool) return null;
      const txnConn = this.getTxnConn(options);
      if (options?.transaction && !txnConn) return null;
      const batch = this.prepareBulkUpdateBatch(table, updates, now, options);
      if (!batch) return null;
      tableName = batch.tableName;
      const { safeTableName, idColName, prepared, setCols } = batch;
      const { sql: tenantSql, params: tenantParams } = buildRawTenantClause(options, "mysql");

      // 🐛 PK CARRIER: prepareUpdateValues (isUpdate=true) deliberately omits the
      // primary key — crud.update must never write it back into SET. The
      // JSON_TABLE JOIN needs the id to match rows, so carry it on the prepared
      // row and let the setCols loop keep excluding it. Without this, every
      // heterogeneous MariaDB batch built its JOIN from String(undefined) and
      // silently updated zero rows.
      const ids = updates.map((u) => String(u.id));
      prepared.forEach((values, i) => {
        values[idColName] = ids[i];
      });

      // 🚀 JSON_TABLE FAST PATH: JSON_TABLE is guaranteed on MariaDB 11.4+, so
      // one bound JSON array parameter per chunk with CONSTANT SQL text per
      // column set lets mysql2's server-side prepared-statement cache hit for
      // every batch shape. An oversized cell (>16 KB) or runtime failure throws
      // and returns null so the caller's per-row loop handles it.
      return await this.rawBulkUpdateJsonTable(
        table,
        safeTableName,
        idColName,
        tenantSql,
        tenantParams,
        prepared,
        setCols,
        txnConn,
      );
    } catch (err) {
      // Never swallow silently: a JSON_TABLE runtime failure (e.g. the 1267
      // collation mix on default-collation tables) must be visible in logs,
      // not vanish into the per-row fallback unannounced.
      logger.debug(`[mariadb] rawBulkUpdate failed for ${tableName}:`, err);
      return null;
    }
  }

  /**
   * Raw multi-row UPDATE statement coalescing for MariaDB.
   * Dispatches updates to the bulk update engine and returns the updated items.
   */
  protected override async rawUpdateManyReturning<T extends BaseEntity>(
    table: unknown,
    collection: string,
    batch: Array<{ id: DatabaseId; values: Record<string, unknown>; options: BaseQueryOptions }>,
  ): Promise<T[] | null> {
    const len = batch.length;
    if (len === 0) return [];
    try {
      const updates = batch.map((b) => ({ id: b.id, data: b.values }));
      const options = batch[0].options;
      const res = await this.rawBulkUpdate(table, collection, updates, new Date(), options);
      if (!res) return null;

      const idColName = this.getColumn(table, "_id")?.name || "_id";
      const reconstructed: T[] = [];
      for (const item of batch) {
        reconstructed.push(
          convertDatesToISO(
            { ...item.values, [idColName]: item.id },
            {
              ...this.convertDatesOptions,
              table: collection,
            },
          ) as unknown as T,
        );
      }
      return reconstructed;
    } catch {
      return null;
    }
  }

  /**
   * Bulk UPDATE via `UPDATE … JOIN JSON_TABLE` — the MariaDB twin of the
   * PostgreSQL UNNEST path. Verified against MariaDB 12.3 (2026-10-04):
   * VARCHAR extraction unquotes JSON strings, JSON columns keep them quoted
   * (hence JSON_UNQUOTE for the `data` blob), and implicit assignment casts
   * handle INT/DATETIME/TINYINT. Booleans ride as 1/0 in the payload; Dates
   * are pre-formatted to mysql2's 'YYYY-MM-DD HH:MM:SS.mmm'.
   */
  private async rawBulkUpdateJsonTable(
    table: unknown,
    safeTableName: string,
    idColName: string,
    tenantSql: string,
    tenantParams: unknown[],
    prepared: Record<string, unknown>[],
    setCols: string[],
    txnConn: MysqlConnectionLike | null,
  ): Promise<{ modifiedCount: number }> {
    const safeIdCol = assertSafeSqlIdentifier(idColName, "column");
    const colMeta = setCols.map((col) => {
      const phys = this.getColumn(table, col);
      const physName = phys?.name ?? col;
      return {
        col,
        safeCol: assertSafeSqlIdentifier(physName, "column"),
        isJson: this.isJsonColumn(phys),
      };
    });
    const physCols = colMeta.filter((m) => !m.isJson);
    const dataCol = colMeta.find((m) => m.isJson);

    // Constant JSON_TABLE column shape per column set:
    //   $[0] = id, then (val, pres) per physical column, then (data_val, data_mode).
    // The JOIN compares in utf8mb4_bin (explicit collation beats the implicit
    // column collation), so it works for BOTH table collations in the fleet —
    // boot tables (utf8mb4_unicode_ci) and collection tables created under the
    // MariaDB 12 server default (utf8mb4_uca1400_ai_ci). Pinning the derived
    // columns to unicode_ci alone used to raise error 1267 (illegal mix of
    // collations) on default-collation tables, silently bailing the whole batch
    // into the per-row fallback loop. UUID ids are ASCII, so binary equality is
    // exact. The derived-column pins stay for the literal comparisons (c0_pres
    // = '1'), which have no collation conflict either way.
    const defs: string[] = ["_unnest_id VARCHAR(36) COLLATE utf8mb4_unicode_ci PATH '$[0]'"];
    const setPairs: string[] = [];
    physCols.forEach((m, i) => {
      const valIdx = 1 + i * 2;
      const presIdx = 2 + i * 2;
      defs.push(
        `c${i}_val VARCHAR(16383) COLLATE utf8mb4_unicode_ci PATH '$[${valIdx}]'`,
        `c${i}_pres VARCHAR(1) COLLATE utf8mb4_unicode_ci PATH '$[${presIdx}]'`,
      );
      setPairs.push(
        `\`${m.safeCol}\` = CASE WHEN v.c${i}_pres = '1' THEN v.c${i}_val ELSE t.\`${m.safeCol}\` END`,
      );
    });
    if (dataCol) {
      const dataIdx = 1 + physCols.length * 2;
      defs.push(
        `data_val JSON PATH '$[${dataIdx}]'`,
        `data_mode VARCHAR(5) COLLATE utf8mb4_unicode_ci PATH '$[${dataIdx + 1}]'`,
      );
      setPairs.push(
        `\`${dataCol.safeCol}\` = CASE
          WHEN v.data_mode = 'patch' THEN JSON_MERGE_PATCH(COALESCE(t.\`${dataCol.safeCol}\`, '{}'), JSON_UNQUOTE(v.data_val))
          WHEN v.data_mode = 'set' THEN JSON_UNQUOTE(v.data_val)
          ELSE t.\`${dataCol.safeCol}\`
        END`,
      );
    }

    const rawSql = `UPDATE \`${safeTableName}\` t JOIN JSON_TABLE(?, '$[*]' COLUMNS(${defs.join(
      ", ",
    )})) AS v ON t.\`${safeIdCol}\` = v._unnest_id COLLATE utf8mb4_bin${tenantSql} SET ${setPairs.join(", ")}`;

    const encodeCell = (v: unknown): unknown => {
      if (v === undefined) return null;
      if (v instanceof Date) return AdapterCore.mariaDateString(v);
      if (typeof v === "boolean") return v ? 1 : 0;
      if (v !== null && typeof v === "object") return JSON.stringify(v);
      if (typeof v === "string" && v.length > 16_000) {
        throw new Error("BULK_JSON_CELL_TOO_LARGE");
      }
      return v;
    };

    // Pre-build ALL chunk documents before executing anything: a cell that is
    // too large for a derived VARCHAR (or any encoding surprise) must bail to
    // the caller's per-row fallback BEFORE the first chunk commits (batch is
    // all-or-nothing).
    const maxRowsPerChunk = 500;
    const chunkDocs: string[] = [];
    for (let start = 0; start < prepared.length; start += maxRowsPerChunk) {
      const chunk = prepared.slice(start, start + maxRowsPerChunk);
      const rows: unknown[][] = chunk.map((values) => {
        const row: unknown[] = [String(values[idColName])];
        for (const m of physCols) {
          const has = Object.hasOwn(values, m.col);
          row.push(has ? encodeCell(values[m.col]) : null, has ? "1" : "0");
        }
        if (dataCol) {
          if (getJsonDataPatch(values) !== undefined) {
            row.push(encodeCell(values.data), "patch");
          } else if (Object.hasOwn(values, "data")) {
            row.push(encodeCell(values.data), "set");
          } else {
            row.push(null, "keep");
          }
        }
        return row;
      });
      chunkDocs.push(JSON.stringify(rows));
    }

    let modifiedCount = 0;
    const runChunks = async (rawExec: MysqlChunkExecutor) => {
      for (const doc of chunkDocs) {
        const res = await rawExec(rawSql, [doc, ...tenantParams]);
        modifiedCount += Number((res as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
      }
    };

    await this.runBulkUpdateChunks(txnConn, runChunks);

    return { modifiedCount };
  }

  /**
   * Execute a batch's chunks on the transaction connection when one is active,
   * otherwise on one pinned pool connection wrapped in BEGIN/COMMIT so the
   * whole batch is all-or-nothing.
   */
  private async runBulkUpdateChunks(
    txnConn: MysqlConnectionLike | null,
    runChunks: (rawExec: MysqlChunkExecutor) => Promise<void>,
  ): Promise<void> {
    if (txnConn) {
      await runChunks(async (sqlText: string, params: unknown[] = []) => {
        const [rows] = await txnConn.execute(sqlText, params);
        return rows;
      });
      return;
    }
    const pool = this.pool;
    if (!pool) throw new Error("Pool unavailable");
    // One pinned connection for the whole batch → atomic (mysql2 promise
    // Pool has no beginTransaction; transactions live on a connection).
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await runChunks(async (sqlText: string, params: unknown[] = []) => {
        const [rows] = await conn.execute(sqlText, params as MysqlExecuteValues);
        return rows;
      });
      await conn.commit();
    } catch (err) {
      try {
        await conn.rollback();
      } catch {
        /* already aborted */
      }
      throw err;
    } finally {
      conn.release();
    }
  }

  async atomicIncrement(
    collection: string,
    id: DatabaseId,
    field: string,
    amount: number,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<Record<string, unknown>>> {
    const execMariaUpdate = async (
      plan: import("../core/sql-atomic-increment").SqlAtomicIncrementPlan,
    ) => {
      if (plan.hasDataCol && !plan.fieldIsColumn) {
        return this.mariaExecJsonIncrement(
          (token) =>
            `UPDATE \`${plan.tableName}\` SET \`data\` = ${this.mariaJsonSetExpr(token)}, \`updatedAt\` = UTC_TIMESTAMP() WHERE \`${plan.idColName}\` = ?${plan.tenantSql}`,
          (pathParams) => [...pathParams, plan.amountNum, plan.idStr, ...plan.tenantParams],
          plan.safeField,
        );
      }
      return this.raw.execute(
        `UPDATE \`${plan.tableName}\` SET \`${plan.safeField}\` = COALESCE(\`${plan.safeField}\`, 0) + ?, \`updatedAt\` = UTC_TIMESTAMP() WHERE \`${plan.idColName}\` = ?${plan.tenantSql}`,
        [plan.amountNum, plan.idStr, ...plan.tenantParams],
      );
    };
    return executeSqlAtomicIncrement(
      {
        dialect: "mysql",
        mariaDoubleParseJson: true,
        getTable: (c) => this.getTable(c),
        getIdColumn: (t) => this.getIdColumn(t),
        getColumn: (t, name) => this.getColumn(t, name),
        wrap: (fn, code, ctx, opts) => this.wrap(fn, code, ctx, opts),
        execSkipReturning: async (plan) => {
          const header = await execMariaUpdate(plan);
          return Number((header as { affectedRows?: number })?.affectedRows ?? 0);
        },
        execReturning: async (plan) => {
          // Only use the single-round-trip upsert when unscoped; tenant-scoped calls
          // always use the tenant-filtered UPDATE + SELECT fallback below.
          if (plan.tenantSql.length > 0) return null;
          try {
            // API-12: UTC_TIMESTAMP() keeps row versions in the same UTC clock the session uses.
            const rows =
              plan.hasDataCol && !plan.fieldIsColumn
                ? ((await this.mariaExecJsonIncrement(
                    (token) =>
                      `INSERT INTO \`${plan.tableName}\` (\`_id\`, \`data\`, \`updatedAt\`) VALUES (?, '{}', UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE \`data\` = ${this.mariaJsonSetExpr(token)}, \`updatedAt\` = UTC_TIMESTAMP() RETURNING *`,
                    (pathParams) => [plan.idStr, ...pathParams, plan.amountNum],
                    plan.safeField,
                  )) as unknown[])
                : ((await this.raw.execute(
                    `INSERT INTO \`${plan.tableName}\` (\`_id\`, \`${plan.safeField}\`, \`updatedAt\`) VALUES (?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE \`${plan.safeField}\` = COALESCE(\`${plan.safeField}\`, 0) + ?, \`updatedAt\` = UTC_TIMESTAMP() RETURNING *`,
                    [plan.idStr, plan.amountNum, plan.amountNum],
                  )) as unknown[]);
            if (Array.isArray(rows) && rows.length > 0) {
              return rows[0] as Record<string, unknown>;
            }
          } catch (err: unknown) {
            if (AdapterCore.isMariaReturningUnsupportedError(err)) {
              logger.debug(
                `MariaDB INSERT...RETURNING unavailable, using inline SELECT fallback: ${getSqlErrorMessage(err)}`,
              );
              return null;
            }
            throw err;
          }
          return null;
        },
        execUpdateAndSelect: async (plan) => {
          await execMariaUpdate(plan);
          const fallbackRows = (await this.raw.execute(
            `SELECT * FROM \`${plan.tableName}\` WHERE \`${plan.idColName}\` = ?${plan.tenantSql} LIMIT 1`,
            [plan.idStr, ...plan.tenantParams],
          )) as unknown[];
          return Array.isArray(fallbackRows) && fallbackRows.length > 0
            ? (fallbackRows[0] as Record<string, unknown>)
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
    this.resolveAndRegisterModelSchema(schemaData);

    await provisionMariadbTable(
      {
        getTable: (col) => this.getTable(col) as Table,
        raw: {
          execute: async (sqlText: string, params?: unknown[]) =>
            (await this.raw.execute(sqlText, params)) as unknown[],
        },
        provisionedTables: this._provisionedTables,
        materializedColumns: this.materializedColumns,
        tableRegistry: this.tableRegistry as Map<string, Table>,
        wrap: (op, errCode, metric, opts) =>
          this.wrap(op, errCode, metric, opts as AdapterWrapOptions),
      },
      schemaData as unknown as SchemaData,
      force,
    );
  }

  // --------------------------------------------------------------------------
  // Per-Tenant Dedicated Connection Pool Partitioning (Phase 4)
  // --------------------------------------------------------------------------

  /**
   * Safe no-op kept for interface compatibility.
   * Pool routing resolves tenantId from explicit options or request-scoped ALS
   * (`getRequestDbAdapter()?.boundTenantId`), never process-wide mutable state.
   */
  public setTenantContext(_tenantId: string | null): void {
    // Intentional no-op: never mutate process-wide singleton tenant state.
  }

  /**
   * Retrieves or creates a dedicated connection pool slice for a tenant.
   */
  public getTenantPool(tenantId: string): mysql.Pool {
    const existing = this._tenantPools.get(tenantId);
    if (existing) return existing;

    if (!this._rawPoolConfig) {
      throw new Error(
        "[MariaDBAdapter] MariaDB is not connected — cannot create dedicated tenant pool",
      );
    }

    const poolSize = parseInt(process.env.TENANT_DB_POOL_SIZE || "10", 10);
    const tenantConfig = {
      ...this._rawPoolConfig,
      connectionLimit: poolSize,
    };

    const pool = mysql.createPool(tenantConfig);
    pinPoolSessionToUtc(pool);
    this._tenantPools.set(tenantId, pool);
    logger.debug(`Created dedicated connection pool for tenant "${tenantId}" (max: ${poolSize})`);
    return pool;
  }

  /**
   * Registers a dedicated connection URL or config for a specific tenant.
   * Replaces any existing pool for that tenant.
   */
  public setTenantPool(
    tenantId: string,
    connectionUrlOrConfig: string | Record<string, unknown>,
  ): void {
    const existing = this._tenantPools.get(tenantId);
    if (existing) {
      this._tenantPools.releaseExisting(tenantId);
    }

    const poolSize = parseInt(process.env.TENANT_DB_POOL_SIZE || "10", 10);
    let pool: mysql.Pool;
    // Parity with the main pool (connect()): timezone, charset, timeouts, keepalive
    // and prepared-statement budget so tenant pools never silently lose tuning.
    const poolTuning = buildMysqlPoolTuning(poolSize);
    if (typeof connectionUrlOrConfig === "string") {
      pool = mysql.createPool({
        uri: connectionUrlOrConfig,
        ...poolTuning,
      });
    } else {
      pool = mysql.createPool({
        ...(connectionUrlOrConfig as MysqlPoolConfig),
        ...poolTuning,
      });
    }
    pinPoolSessionToUtc(pool);

    this._tenantPools.set(tenantId, pool);
    logger.info(`Configured dedicated connection pool for tenant "${tenantId}" (max: ${poolSize})`);
  }

  /**
   * Closes and removes the dedicated connection pool for a tenant.
   */
  public async closeTenantPool(tenantId: string): Promise<void> {
    if (await this._tenantPools.close(tenantId)) {
      logger.info(`Closed dedicated connection pool for tenant "${tenantId}"`);
    }
  }

  /**
   * Closes and removes all dedicated connection pools across all tenants.
   */
  public async closeAllTenantPools(): Promise<void> {
    await this._tenantPools.closeAll();
  }

  // --------------------------------------------------------------------------
  // Dynamic JSON Field Sort Indexing (MariaDB W1 Resolution)
  // --------------------------------------------------------------------------

  private _dynamicSortIndexes = new Map<string, "requested" | "done" | "unsupported">();

  /**
   * Schedule a lazy virtual generated column + B-tree index for a dynamic JSON field
   * sorted via `JSON_UNQUOTE(JSON_EXTRACT(data, '$.field'))`.
   * MariaDB does not support MySQL 8 double-paren `((expr))` functional indexes (MDEV-10717);
   * instead, MariaDB 11.4+ indexes JSON paths via a `GENERATED ALWAYS AS (...) VIRTUAL`
   * column plus a standard B-tree index (`ADD COLUMN IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS`).
   */
  protected override onDynamicSort(collection: string, tableName: string, field: string): void {
    if (process.env.SVELTY_LAZY_SORT_INDEXES === "0") return;
    if (field.includes(".") || !SAFE_SQL_FIELD_RE.test(field)) return;
    const table = this.getTable(collection);
    // If field is already a physical column on the table, a generated column index on data is unnecessary
    if (table && this.getColumn(table, field)) return;

    const key = `${collection}\0${field}`;
    if (this._dynamicSortIndexes.has(key)) return;
    if (this._dynamicSortIndexes.size >= MAX_LAZY_INDEXES) return;
    this._dynamicSortIndexes.set(key, "requested");

    const safeTable = assertSafeSqlIdentifier(tableName, "table");
    const vcolName = assertSafeSqlIdentifier(boundedSqlIndexName(`_v_${field}`), "column");
    const rawIndexName = `${tableName}_${field}_expr_idx`;
    const indexName = assertSafeSqlIdentifier(boundedSqlIndexName(rawIndexName), "index");

    void (async () => {
      try {
        await this.raw.execute(
          `ALTER TABLE \`${safeTable}\` ADD COLUMN IF NOT EXISTS \`${vcolName}\` VARCHAR(255) GENERATED ALWAYS AS (LEFT(JSON_UNQUOTE(JSON_EXTRACT(\`data\`, '$.${field}')), 255)) VIRTUAL, ALGORITHM=INSTANT`,
        );
        await this.raw.execute(
          `CREATE INDEX IF NOT EXISTS \`${indexName}\` ON \`${safeTable}\` (\`${vcolName}\`)`,
        );
        this._dynamicSortIndexes.set(key, "done");
      } catch (err: unknown) {
        this._dynamicSortIndexes.set(key, "unsupported");
        logger.debug(
          `[MariaDB] onDynamicSort virtual column index skipped for ${tableName}.${field}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
  }
}
