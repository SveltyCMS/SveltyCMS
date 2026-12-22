/**
 * @file src/databases/mariadb/adapter/index.ts
 * @description Main MariaDB adapter class that composes feature modules and entry point.
 *
 * Features:
 * - CRUD operations
 * - Authentication
 * - Content management
 * - Media management
 * - System preferences
 * - Virtual folders
 * - Themes
 * - Widgets
 * - Website tokens
 * - Batch operations
 * - Transactions
 * - Performance monitoring
 * - Cache management
 * - Collection management
 * - Query builder
 */

import type {
  BaseEntity,
  DatabaseResult,
  IDBAdapter,
  IFtsAdapter,
  QueryBuilder,
  IMonitoringAdapter,
} from "../db-interface";
import { SqlQueryBuilder, MARIADB_DIALECT } from "../core/sql-query-builder";
import { AdapterCore } from "./adapter-core";
import { MariaDBFtsAdapter } from "./fts-adapter";
import { logger } from "@src/utils/logger";
import { withMigrationLock } from "../migration-lock";
import { PerformanceModule } from "../core/base-adapter";
import { CacheModule } from "../core/cache-module";

function quoteMariaIdentifier(identifier: string): string {
  return `\`${identifier.replace(/`/g, "``")}\``;
}

export class MariaDBAdapter extends AdapterCore implements IDBAdapter {
  public readonly type = "mariadb";
  private _monitoring: IMonitoringAdapter | null = null;

  public get monitoring(): IMonitoringAdapter {
    return (this._monitoring ??= {
      performance: new PerformanceModule(this as any),
      cache: new CacheModule(this as any),
      getConnectionPoolStats: () => this.getConnectionPoolStats(),
    });
  }

  private _fts?: IFtsAdapter;

  public get fts(): IFtsAdapter {
    return (this._fts ??= new MariaDBFtsAdapter(this as unknown as IDBAdapter));
  }

  constructor(_config: any = {}) {
    super();
  }

  async connect(
    connection: string | import("mysql2/promise").PoolOptions,
    options?: unknown,
  ): Promise<DatabaseResult<void>>;
  async connect(
    poolOptions?: import("../db-interface").ConnectionPoolOptions,
  ): Promise<DatabaseResult<void>>;
  public async connect(
    connectionOrOptions?:
      | string
      | import("mysql2/promise").PoolOptions
      | import("../db-interface").ConnectionPoolOptions,
    options?: unknown,
  ): Promise<DatabaseResult<void>> {
    const result = await super.connect(connectionOrOptions as any, options);
    // Setup connection probes open the pool without touching the schema; the
    // wizard provisions system tables on its explicit Next/Complete step.
    const skipSchemaBootstrap = (options as { skipSchemaBootstrap?: boolean } | undefined)
      ?.skipSchemaBootstrap;
    if (result.success && this.pool && !skipSchemaBootstrap) {
      const { bootstrapSystemSchema } = await import("../core/system-schema-bootstrap");
      const pool = this.pool; // narrowed non-null for the lock closure
      // 🛡️ HARDENING: Advisory lock so only one instance runs boot provisioning
      let migrationError: string | null = null;
      await withMigrationLock(this as any, "mariadb", async () => {
        const migrationResult = await bootstrapSystemSchema("mariadb", pool);
        if (!migrationResult.success) {
          migrationError = migrationResult.error || "Unknown schema bootstrap error";
        }
      });
      if (migrationError) {
        return {
          success: false,
          message: "Migration failed",
          error: {
            code: "MIGRATION_FAILED",
            message: migrationError,
          } as any,
        };
      }
    }
    return result;
  }

  public async disconnect(): Promise<DatabaseResult<void>> {
    this._versionCache = null;
    return super.disconnect();
  }

  public async clearDatabase(): Promise<DatabaseResult<void>> {
    return this.wrap(async () => {
      const pool = this.pool;
      if (!pool) {
        throw new Error("Not connected");
      }

      // Checkout ONE pooled connection for the whole reset: FOREIGN_KEY_CHECKS is
      // session-scoped, so SET 0 / DDL / SET 1 must run on the same connection
      // and the restore must happen in finally before the connection is released.
      const conn = await pool.getConnection();
      let tables: string[] = [];
      try {
        const [rows] = await conn.query("SHOW TABLES");
        tables = (rows as Record<string, string>[]).map((row) => String(Object.values(row)[0]));

        if (tables.length > 0) {
          await conn.query("SET FOREIGN_KEY_CHECKS = 0");
          try {
            for (const name of tables) {
              const normalized = name.toLowerCase();
              const quoted = quoteMariaIdentifier(name);

              const isDynamicCollection = normalized.startsWith("collection_");
              const isBenchmarkTable =
                normalized.startsWith("bench_") || normalized.startsWith("benchmark_");
              const isMockTable = normalized.includes("mock") || normalized.includes("test_");

              if (isDynamicCollection || isBenchmarkTable || isMockTable) {
                await conn.query(`DROP TABLE IF EXISTS ${quoted}`);
              } else {
                await conn.query(`TRUNCATE TABLE ${quoted}`);
              }
            }
          } finally {
            try {
              await conn.query("SET FOREIGN_KEY_CHECKS = 1");
            } catch (restoreError) {
              logger.warn(
                `[MariaDB Adapter] Failed to restore FOREIGN_KEY_CHECKS: ${
                  restoreError instanceof Error ? restoreError.message : String(restoreError)
                }`,
              );
            }
          }
        }
      } finally {
        conn.release();
      }

      if (tables.length === 0) {
        this.resetRuntimeCaches();
        const { bootstrapSystemSchema } = await import("../core/system-schema-bootstrap");
        const migrationResult = await bootstrapSystemSchema("mariadb", pool);
        if (!migrationResult.success) {
          throw new Error(
            migrationResult.error || "Schema bootstrap failed after empty database reset",
          );
        }
        return;
      }

      this.resetRuntimeCaches();

      logger.info("[MariaDB Adapter] Database tables cleared/dropped (resilient clear)");
    }, "CLEAR_DATABASE_FAILED");
  }

  /**
   * Cleanup expired sessions and tokens (TTL-equivalent for SQL databases).
   * MongoDB handles this automatically via TTL indexes; SQL databases need manual cleanup.
   * @returns Number of rows cleaned up
   */
  public async cleanupExpiredData(): Promise<DatabaseResult<{ sessions: number; tokens: number }>> {
    return this.wrap(async () => {
      if (!this.pool) throw new Error("Not connected");
      // API-12: compare against UTC_TIMESTAMP() (wall-clock the session is pinned
      // to) rather than session-local NOW(), so expiry is offset-independent.
      const [sessionResult] = await this.pool.query(
        "DELETE FROM auth_sessions WHERE expires < UTC_TIMESTAMP()",
      );
      const [tokenResult] = await this.pool.query(
        "DELETE FROM auth_tokens WHERE (expires < UTC_TIMESTAMP()) OR (consumed = TRUE AND updatedAt < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY))",
      );
      const sessions = (sessionResult as { affectedRows?: number }).affectedRows || 0;
      const tokens = (tokenResult as { affectedRows?: number }).affectedRows || 0;
      return { sessions, tokens };
    }, "CLEANUP_EXPIRED_DATA_FAILED");
  }

  public queryBuilder = <T extends BaseEntity>(collection: string): QueryBuilder<T> => {
    return new SqlQueryBuilder<T>(this, collection, MARIADB_DIALECT);
  };

  private _versionCache: string | null = null;

  public async getVersion(): Promise<DatabaseResult<string>> {
    if (this._versionCache) {
      return { success: true, data: this._versionCache };
    }
    return this.wrap(async () => {
      if (!this.pool) throw new Error("MariaDB pool not available");
      const [rows] = await this.pool.query("SELECT version() as version");
      const ver = (rows as any)[0].version as string;
      this._versionCache = ver;
      return ver;
    }, "GET_VERSION_FAILED");
  }
}
