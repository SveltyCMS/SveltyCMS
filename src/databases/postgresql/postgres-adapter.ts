/**
 * @file src/databases/postgresql/postgres-adapter.ts
 * @description
 * High-performance PostgreSQL database adapter implementation for SveltyCMS.
 * Extends PostgresAdapterCore with system lifecycle hooks, connection bootstrap,
 * cached version checks, atomic schema clearing, and bounded batch maintenance.
 *
 * Features:
 * - Boot schema bootstrap with advisory migration locking
 * - Cached getVersion() to eliminate repetitive server roundtrips
 * - Single-transaction atomic clearDatabase() with CASCADE truncate/drop and connection pool recycling
 * - Bounded ctid batch cleanup of expired sessions and tokens with dedicated partial index
 * - Query builder binding for relational SQL compilation
 */

import { logger } from "@src/utils/logger";
import type {
  IDBAdapter,
  IMonitoringAdapter,
  IFtsAdapter,
  DatabaseResult,
  BaseEntity,
} from "../db-interface";
import { PostgresAdapterCore } from "./adapter-core";
import {
  PG_MIN_SUPPORTED_MAJOR_VERSION,
  PG_MIN_SUPPORTED_VERSION_NUM,
  buildBloatCandidatesSql,
  buildRepackTableSql,
  parsePgMajorVersion,
  type BloatCandidateRow,
  type BloatQueryOptions,
} from "./pg19-features";
import { createDatabaseError } from "../core/relational-utils";
import { SqlQueryBuilder, POSTGRES_DIALECT } from "../core/sql-query-builder";
import { PostgresFtsAdapter } from "./fts-adapter";
import { withMigrationLock } from "../migration-lock";
import { SYSTEM_TABLE_NAMES } from "../system-schema-spec";
import { PerformanceModule } from "../core/base-adapter";
import { CacheModule } from "../core/cache-module";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema";

const CLEANUP_BATCH = 5_000;

interface RepackPgError {
  code?: string;
  message?: string;
  detail?: string;
}

const REPACK_NON_FALLBACK_PG_CODES = new Set([
  "42501", // insufficient_privilege
  "42601", // syntax_error
  "42703", // undefined_column
  "42P01", // undefined_table
  "55P03", // lock_not_available
  "57014", // query_canceled
]);

/**
 * Only documented "cannot repack concurrently" prerequisites fall back to
 * `VACUUM (ANALYZE)`: an unsupported feature (`0A000`) or a missing primary
 * key / replica identity. Privilege, syntax, lock, and timeout failures must
 * surface instead of silently degrading.
 */
export function isRepackFallbackError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const pgError = error as RepackPgError;
  const code = typeof pgError.code === "string" ? pgError.code : "";
  if (REPACK_NON_FALLBACK_PG_CODES.has(code)) return false;
  if (code === "0A000") return true;
  const message = `${pgError.message ?? ""} ${pgError.detail ?? ""}`.toLowerCase();
  if (!message) return false;
  return (
    /(primary key|replica identity)/.test(message) &&
    /(repack|concurrent|require|must|missing|does not have|has no|without|lacks)/.test(message)
  );
}

function unsupportedPgVersionError(major: number): Error {
  return new Error(
    `Unsupported PostgreSQL version (${major}): SveltyCMS requires PostgreSQL ${PG_MIN_SUPPORTED_MAJOR_VERSION}.0+ (18–19).`,
  );
}

function repackModeError(tableName: string, mode: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(
    `PostgreSQL repackTable failed in mode "${mode}" for "${tableName}": ${message}`,
    error instanceof Error ? { cause: error } : undefined,
  ) as Error & { code?: string; pgMode?: string };
  const pgCode =
    error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (typeof pgCode === "string") wrapped.code = pgCode;
  wrapped.pgMode = mode;
  return wrapped;
}

export class PostgreSQLAdapter extends PostgresAdapterCore implements IDBAdapter {
  public readonly type = "postgresql";
  private _monitoring: IMonitoringAdapter | null = null;
  private _fts?: IFtsAdapter;
  private _version: string | null = null;
  private _cleanupIndexed = false;

  public get monitoring(): IMonitoringAdapter {
    return (this._monitoring ??= {
      performance: new PerformanceModule(this as any),
      cache: new CacheModule(this as any),
      getConnectionPoolStats: () => this.getConnectionPoolStats(),
    });
  }

  public get fts(): IFtsAdapter {
    return (this._fts ??= new PostgresFtsAdapter(this as unknown as IDBAdapter));
  }

  constructor(_config: any = {}) {
    super();
  }

  async connect(connectionString: string, options?: unknown): Promise<DatabaseResult<void>>;
  async connect(
    poolOptions: import("../db-interface").ConnectionPoolOptions,
  ): Promise<DatabaseResult<void>>;
  async connect(connectionOrOptions: any, options?: any): Promise<DatabaseResult<void>> {
    const result = await super.connect(connectionOrOptions, options);
    if (!result.success || !this.sql) return result;

    // Setup connection probes open the pool without touching the schema; the
    // wizard provisions system tables on its explicit Next/Complete step.
    if ((options as { skipSchemaBootstrap?: boolean } | undefined)?.skipSchemaBootstrap) {
      return result;
    }

    const sql = this.sql;
    let migrationError: string | null = null;
    await withMigrationLock(this as any, "postgresql", async () => {
      const { bootstrapSystemSchema } = await import("../core/system-schema-bootstrap");
      const migrationResult = await bootstrapSystemSchema("postgresql", sql);
      if (!migrationResult.success) {
        migrationError = migrationResult.error || "Unknown schema bootstrap error";
      }
    });
    if (migrationError) {
      return {
        success: false,
        message: "Migration failed",
        error: createDatabaseError("MIGRATION_FAILED", migrationError),
      };
    }
    return result;
  }

  async getVersion(): Promise<DatabaseResult<string>> {
    if (this._version) return { success: true, data: this._version };
    return this.wrap(async () => {
      if (!this.sql) throw new Error("PostgreSQL client not available");
      const res = await this.sql`SELECT version() as version`;
      const version = String(res[0].version);
      if (this._serverVersionNum === 0) {
        const major = parsePgMajorVersion(version);
        if (major > 0) {
          const versionNum = major * 10_000;
          if (versionNum < PG_MIN_SUPPORTED_VERSION_NUM) {
            throw unsupportedPgVersionError(major);
          }
          this._serverVersionNum = versionNum;
        }
      }
      if (this._serverVersionNum > 0 && this._serverVersionNum < PG_MIN_SUPPORTED_VERSION_NUM) {
        throw unsupportedPgVersionError(this.pgMajorVersion);
      }
      this._version = version;
      return version;
    }, "GET_VERSION_FAILED");
  }

  /**
   * Inspect `pg_stat_user_tables` for high dead-tuple bloat candidates.
   */
  public async getBloatedTables(
    options: BloatQueryOptions = {},
  ): Promise<DatabaseResult<BloatCandidateRow[]>> {
    return this.wrap(async () => {
      if (!this.sql) throw new Error("Not connected");
      const rows = await this.sql.unsafe(buildBloatCandidatesSql(options));
      return Array.isArray(rows) ? (rows as unknown as BloatCandidateRow[]) : [];
    }, "GET_BLOATED_TABLES_FAILED");
  }

  /**
   * Online table bloat reclamation:
   * - PostgreSQL 19+: executes native `REPACK (CONCURRENTLY) "table"` without
   *   blocking concurrent reads or writes (replaces `VACUUM FULL` / `pg_repack`).
   * - PostgreSQL 18: falls back to non-blocking `VACUUM (ANALYZE) "table"`.
   * - REPACK→VACUUM fallback is limited to an unsupported feature (`0A000`) or a
   *   missing primary key / replica identity; other failures surface with the mode.
   *
   * Uses a dedicated 1-connection client with `statement_timeout = 0` when pool
   * config is available so long maintenance never mutates the serving pool's
   * session settings or starves its workers.
   */
  public async repackTable(
    tableName: string,
    options: { concurrently?: boolean; analyze?: boolean; schema?: string } = {},
  ): Promise<DatabaseResult<{ table: string; mode: "repack" | "vacuum-analyze"; sql: string }>> {
    return this.wrap(
      async () => {
        if (!this.sql) throw new Error("Not connected");
        if (this._serverVersionNum === 0) {
          await this.getVersion().catch(() => {});
        }
        const plan = buildRepackTableSql(tableName, {
          pgMajorVersion: this.pgMajorVersion,
          concurrently: options.concurrently,
          analyze: options.analyze,
          schema: options.schema,
        });

        let client: ReturnType<typeof postgres> | null = null;
        try {
          if (this._rawConnectionConfig) {
            const { onclose: _poolClose, ...maintOptions } =
              this._rawConnectionConfig.options ?? {};
            void _poolClose;
            client = postgres(this._rawConnectionConfig.finalConnection, {
              ...maintOptions,
              max: 1,
              idle_timeout: 10,
            });
            // Session-scoped timeout reset is safe on the dedicated 1-conn client;
            // never mutate statement_timeout on the pooled `this.sql`.
            await client.unsafe("SET statement_timeout = 0").catch(() => {});
          }
          const exec = client ?? this.sql;
          try {
            await exec.unsafe(plan.sql);
            return { table: tableName, mode: plan.mode, sql: plan.sql };
          } catch (repackErr) {
            if (plan.mode === "repack" && isRepackFallbackError(repackErr)) {
              // Documented fallback: table lacks a PK / REPLICA IDENTITY for REPACK CONCURRENTLY
              const fallback = buildRepackTableSql(tableName, {
                pgMajorVersion: 18,
                schema: options.schema,
              });
              try {
                await exec.unsafe(fallback.sql);
                return { table: tableName, mode: fallback.mode, sql: fallback.sql };
              } catch (fallbackErr) {
                throw repackModeError(tableName, fallback.mode, fallbackErr);
              }
            }
            throw repackModeError(tableName, plan.mode, repackErr);
          }
        } finally {
          if (client) await client.end().catch(() => {});
        }
      },
      "REPACK_TABLE_FAILED",
      undefined,
      { isWrite: true },
    );
  }

  getCapabilities(): import("../db-interface").DatabaseCapabilities {
    return super.getCapabilities();
  }

  async clearDatabase(): Promise<DatabaseResult<void>> {
    return this.wrap(async () => {
      if (!this.sql) throw new Error("Not connected");

      const rows = await this.sql`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'
      `;
      const tables = rows.map((r: any) => String(r.table_name));

      if (tables.length === 0) {
        this.resetRuntimeCaches();
        const { bootstrapSystemSchema } = await import("../core/system-schema-bootstrap");
        const migrationResult = await bootstrapSystemSchema("postgresql", this.sql);
        if (!migrationResult.success) {
          throw new Error(
            migrationResult.error || "Schema bootstrap failed after clearing database",
          );
        }
        return;
      }

      const truncate: string[] = [];
      const drop: string[] = [];
      for (const table of tables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) continue;
        const quoted = `"${table}"`;
        if (SYSTEM_TABLE_NAMES.has(table.toLowerCase())) {
          truncate.push(quoted);
        } else {
          drop.push(quoted);
        }
      }

      // One transaction, one round trip per statement. CASCADE covers FK order.
      // slop:suppress -- safe static identifier array constructed from information_schema.tables
      await this.sql.begin(async (tx) => {
        if (truncate.length > 0) {
          await tx.unsafe(`TRUNCATE TABLE ${truncate.join(", ")} RESTART IDENTITY CASCADE`);
        }
        if (drop.length > 0) {
          await tx.unsafe(`DROP TABLE IF EXISTS ${drop.join(", ")} CASCADE`);
        }
      });

      this.resetRuntimeCaches();
      this._version = null;
      this._cleanupIndexed = false;

      // Pooled connections still hold prepared plans for the dropped OIDs.
      // Recycle the pool so subsequent queries acquire clean connections.
      if (this._rawConnectionConfig) {
        // The old pool's `onclose` handler probes `this.sql` — during the swap it
        // still points at the just-ended pool, so the probe failed and escalated
        // to `scheduleAdapterReconnection()`, marking a healthy adapter
        // disconnected (`connection-closed` cascade after every reset). Flag the
        // swap as intentional so the probe/scheduler stand down; the handle is
        // cleared once the replacement pool answers `SELECT 1`.
        this.markIntentionalDisconnect();
        try {
          await this.sql.end({ timeout: 5 });
          this.sql = postgres(
            this._rawConnectionConfig.finalConnection,
            this._rawConnectionConfig.options,
          );
          this._db = drizzle(this.sql, { schema });
          await this.sql`SELECT 1`;
          this.connected = true;
        } finally {
          (this as { __intentionalDisconnect__?: boolean }).__intentionalDisconnect__ = false;
        }
      }

      logger.info("[PostgreSQL Adapter] Fast single-shot database clear completed");
    }, "CLEAR_DATABASE_FAILED");
  }

  public queryBuilder<T extends BaseEntity>(
    collection: string,
  ): import("../db-interface").QueryBuilder<T> {
    return new SqlQueryBuilder<T>(this, collection, POSTGRES_DIALECT);
  }

  /**
   * Bounded deletes so one pass cannot hold a lock until statement_timeout.
   * Indexes are created once; without them both deletes are seq scans.
   */
  public async cleanupExpiredData(): Promise<DatabaseResult<{ sessions: number; tokens: number }>> {
    return this.wrap(async () => {
      if (!this.sql) throw new Error("Not connected");
      await this.ensureCleanupIndexes();

      const [sessions, tokens] = await Promise.all([
        this.deleteExpired(
          `DELETE FROM auth_sessions
           WHERE ctid IN (
             SELECT ctid FROM auth_sessions
             WHERE expires < CURRENT_TIMESTAMP
             LIMIT ${CLEANUP_BATCH}
           )`,
        ).catch((err: any) => {
          if (err?.code === "42P01") return 0;
          throw err;
        }),
        this.deleteExpired(
          `DELETE FROM auth_tokens
           WHERE ctid IN (
             SELECT ctid FROM auth_tokens
             WHERE expires < CURRENT_TIMESTAMP
                OR (consumed = TRUE AND "updatedAt" < CURRENT_TIMESTAMP - INTERVAL '7 days')
             LIMIT ${CLEANUP_BATCH}
           )`,
        ).catch((err: any) => {
          if (err?.code === "42P01") return 0;
          throw err;
        }),
      ]);

      return { sessions, tokens };
    }, "CLEANUP_EXPIRED_DATA_FAILED");
  }

  private async ensureCleanupIndexes(): Promise<void> {
    if (this._cleanupIndexed || !this.sql) return;
    try {
      await this.sql.unsafe(
        `CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON auth_sessions (expires)`,
      );
      await this.sql.unsafe(
        `CREATE INDEX IF NOT EXISTS auth_tokens_expires_idx ON auth_tokens (expires)`,
      );
      await this.sql.unsafe(
        `CREATE INDEX IF NOT EXISTS auth_tokens_consumed_updated_idx
         ON auth_tokens ("updatedAt") WHERE consumed = TRUE`,
      );
      this._cleanupIndexed = true;
    } catch (err: any) {
      if (err?.code !== "42P01") {
        logger.debug("[PostgresAdapter] Could not create cleanup indexes:", err);
      }
    }
  }

  private async deleteExpired(sqlText: string): Promise<number> {
    let removed = 0;
    const maxIterations = 200; // Cap to prevent runaway loops (up to 1,000,000 rows per call)
    for (let i = 0; i < maxIterations; i++) {
      const res = await this.sql!.unsafe(sqlText);
      const n = Number(res.count ?? 0);
      removed += n;
      if (n < CLEANUP_BATCH) return removed;
    }
    return removed;
  }
}
