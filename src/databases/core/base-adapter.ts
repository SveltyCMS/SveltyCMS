/**
 * @file src/databases/core/base-adapter.ts
 * @description Standard base class for all SveltyCMS database adapters.
 * Provides common state management, capability reporting, and error wrapping.
 *
 * ### Features:
 * - wrap() is not async — skipMeta writes settle without a second microtask
 * - okEnvelope() reuses the ring-buffer result pool
 */

import { logger } from "@utils/logger";
import { traceSpan } from "@utils/context";
import type {
  DatabaseCapabilities,
  DatabaseError,
  DatabaseResult,
  ICrudAdapter,
  IBatchAdapter,
} from "../db-interface";

const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);

// Namespace import on purpose: the module is exposed wholesale as the public `utils` field below.
import * as relationalUtils from "./relational-utils";
import { buildCollectionCacheTags } from "./collection-name";
import type { WriteOperationKind } from "./write-coalescer";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

export type HookType = "before" | "after";
export type HookAction = "insert" | "update" | "delete" | "find";

export interface DatabaseHook {
  id: string;
  type: HookType;
  action: HookAction;
  priority?: number;
  handler: (collection: string, data: any, options?: any) => Promise<void | any>;
}

export abstract class BaseAdapter {
  public readonly utils: any = relationalUtils;
  /** Optional in-app bounded concurrency queue gate for network database connection pools (PostgreSQL / MariaDB). */
  public queueGate?: import("./network-db-queue-gate").NetworkDbQueueGate;
  protected hooks: DatabaseHook[] = [];
  private hookCache = new Map<string, DatabaseHook[]>();
  private compiledHooks = new Map<
    string,
    (collection: string, data: any, options?: any) => Promise<any>
  >();

  /**
   * 🚀  Registers a global interceptor for database operations.
   */
  public registerHook(hook: DatabaseHook): void {
    // 🛡️ Prevent duplicate registrations
    if (this.hooks.some((h) => h.id === hook.id)) return;

    this.hooks.push({ priority: 100, ...hook });
    this.hooks.sort((a, b) => (a.priority || 100) - (b.priority || 100));
    this.hookCache.clear(); // Invalidate cache
    this.compiledHooks.clear(); // Invalidate compiled cache
    logger.debug(`[Hooks] Registered ${hook.type}:${hook.action} for ${hook.id}`);
  }

  /**
   * 🚀 PERFORMANCE: Fast check if any hooks are registered for the given action/type.
   */
  public hasHooks(type?: HookType, action?: HookAction): boolean {
    if (this.hooks.length === 0) return false;
    if (!type && !action) return true;
    return this.hooks.some((h) => (!type || h.type === type) && (!action || h.action === action));
  }

  /**
   * Executes all hooks for a specific action and type.
   * ⚡ PERFORMANCE: Uses a pre-filtered cache to avoid O(N) filter on every call.
   */
  protected async runHooks(
    type: HookType,
    action: HookAction,
    collection: string,
    data: any,
    options?: any,
  ): Promise<any> {
    if (this.hooks.length === 0) return data;

    const cacheKey = `${type}:${action}`;
    let compiled = this.compiledHooks.get(cacheKey);

    if (compiled === undefined) {
      const activeHooks = this.hooks.filter((h) => h.type === type && h.action === action);
      if (activeHooks.length === 0) {
        compiled = async (_coll, d) => d;
      } else {
        compiled = async (coll, d, opts) => {
          let result = d;
          for (let i = 0, len = activeHooks.length; i < len; i++) {
            const hook = activeHooks[i];
            try {
              const hookResult = await hook.handler(coll, result, opts);
              if (hookResult !== undefined && type === "before") {
                result = hookResult;
              }
            } catch (error) {
              logger.error(`[Hooks] Hook '${hook.id}' failed:`, error);
            }
          }
          return result;
        };
      }
      this.compiledHooks.set(cacheKey, compiled);
    }

    return compiled(collection, data, options);
  }

  /**
   * Cleanup and resource release.
   */
  public destroy(): void {}

  /**
   * 🚀 AGNOSTIC CORE: Access to the CRUD module must be provided by subclasses.
   */
  public abstract get crud(): ICrudAdapter;

  /**
   * 🚀 AGNOSTIC CORE: Access to the Batch module.
   */
  public abstract get batch(): IBatchAdapter;

  protected connected = false;
  protected capabilities: DatabaseCapabilities = {
    supportsTransactions: false,
    supportsIndexing: true,
    supportsFullTextSearch: false,
    supportsAggregation: true,
    supportsStreaming: false,
    supportsPartitioning: false,
    maxBatchSize: 1000,
    maxQueryComplexity: 100,
  };

  protected metrics = {
    queryCount: 0,
    slowQueryCount: 0,
    errorCount: 0,
    lastLatency: 0,
    cacheHits: 0,
    cacheMisses: 0,
  };

  // 🚀 PERFORMANCE: Pre-allocated meta object. Mutated on each wrap (only external callers see it).
  // Avoids per-call object allocation for { executionTime }.
  private readonly _meta = { executionTime: 0 };

  // 🚀 PERFORMANCE: Ring-buffer result pool for *all* wrap() calls (internal + external).
  // Eliminates per-call {success, data} wrapper allocation entirely.
  // Single-threaded JS + "consume synchronously after await" (per callers) + large pool size makes reuse safe in practice.
  // Size 256 covers deep async + concurrent in benchmark scenarios.
  // External callers get .meta attached (shared pre-alloc meta object).
  // See allocation audit: this + raw bypasses are the remaining breakthroughs without contract change.
  private readonly _poolSize = 256;
  private readonly _resultPool: Array<{
    success: true;
    data: any;
    meta?: any;
  }> = Array.from({ length: this._poolSize }, () => ({
    success: true as const,
    data: undefined,
  }));
  private _poolIndex = 0;

  /** Acquires a pre-allocated result wrapper from the ring buffer. Callers MUST NOT retain references across awaits. */
  private _poolAcquire<T>(data: T): { success: true; data: T; meta?: any } {
    const slot = this._resultPool[this._poolIndex];
    this._poolIndex = (this._poolIndex + 1) % this._poolSize;
    slot.data = data;
    slot.meta = undefined;
    return slot as { success: true; data: T; meta?: any };
  }

  /**
   * Returns the capabilities of this database adapter.
   */
  public getCapabilities(): DatabaseCapabilities {
    return this.capabilities;
  }

  /**
   * Checks if the database is currently connected.
   */
  public isConnected(): boolean {
    return this.connected;
  }

  /**
   * Returns pool diagnostics and performance metrics.
   */
  public async getPoolDiagnostics(): Promise<DatabaseResult<any>> {
    return {
      success: true,
      data: {
        connected: this.connected,
        metrics: this.metrics,
        poolStats: null, // To be implemented by child classes
      },
    };
  }

  /**
   * Validates database configuration.
   */
  public validateConfig(config: any): DatabaseResult<void> {
    if (!config)
      return {
        success: false,
        message: "Configuration is missing",
        error: { code: "INVALID_CONFIG", message: "Configuration is missing" },
      };
    return { success: true, data: undefined };
  }

  /**
   * Standard error handler that logs and returns a formatted DatabaseResult.
   */
  public handleError<T>(
    error: unknown,
    code: string,
    message?: string,
    options?: { suppressErrorLog?: boolean },
  ): DatabaseResult<T> {
    const shouldLog = !options?.suppressErrorLog;

    if (shouldLog) {
      logger.debug("DEBUG ERROR STACK:", error);
    }
    if (shouldLog) {
      logger.debug(`[Adapter Error] Code: ${code}`, error);
    }
    let errorString = String(error);
    if (error instanceof Error) {
      errorString = error.message;
    } else if (typeof error === "object" && error !== null) {
      try {
        errorString = JSON.stringify(error);
      } catch {
        errorString = "[Cyclic or unstringifiable object]";
      }
    }
    const errMessage = message || errorString;

    if (shouldLog) {
      logger.debug(`Database adapter error [${code}]:`, errMessage);
    }

    return {
      success: false,
      message: errMessage,
      error: {
        code,
        message: errMessage,
        details: error,
      } as DatabaseError,
    };
  }

  /**
   * Pooled `{ success: true, data }` envelope. Callers MUST NOT retain the
   * reference across awaits — the ring buffer recycles slots.
   */
  protected okEnvelope<T>(data: T, skipMeta = true): DatabaseResult<T> {
    const pooled = this._poolAcquire(data);
    if (!skipMeta) pooled.meta = this._meta;
    return pooled as DatabaseResult<T>;
  }

  /**
   * Maps `fn` success/throw onto `DatabaseResult` without an extra `async`
   * wrapper (that wrapper was a second microtask on every CRUD call).
   *
   * `skipMeta + isWrite` (insert/update) skips AsyncLocalStorage trace lookup
   * and slow-query timing — both sat on the same order of magnitude as the
   * raw-db-ceiling INSERT itself. Other ops keep spans + 500ms slow logs.
   *
   * `operation` lets the queue gate distinguish updates (latency-sensitive,
   * eligible for the adaptive no-hop lane) from inserts/batch writes.
   */
  public wrap<T>(
    fn: () => T | Promise<T>,
    code: string,
    message?: string,
    options?: {
      isWrite?: boolean;
      operation?: WriteOperationKind;
      transaction?: any;
      skipMeta?: boolean;
      suppressErrorLog?: boolean;
      bypassSafeQuery?: boolean;
      /** Client-side AbortSignal propagated from the request lifecycle. If set and already aborted (client disconnected / timed-out), returns a REQUEST_ABORTED error without executing fn(). */
      abortController?: { signal: AbortSignal };
    },
  ): Promise<DatabaseResult<T>> {
    // AbortSignal / request-timeout gate: if client disconnected or timeout expired, return immediately.
    // For SQLite this prevents serialised operations from being queued into the main-thread event loop after a disconnect; for PG/MariaDB it cancels pending pool-waits.
    const signal = options?.abortController?.signal;
    if (signal) {
      return Promise.reject(new Error("REQUEST_ABORTED"));
    }

    if (this.queueGate && !options?.transaction) {
      if (options?.isWrite) {
        return this.queueGate.coalesceWrite(
          () => this.wrapInternal(fn, code, message, options),
          options?.operation,
        );
      }
      return this.queueGate.acquire(() => this.wrapInternal(fn, code, message, options));
    }
    return this.wrapInternal(fn, code, message, options);
  }

  private finishTimedSuccess<T>(data: T, code: string, startTime: number): DatabaseResult<T> {
    const latency = performance.now() - startTime;
    this.metrics.lastLatency = latency;
    if (latency > 500) {
      this.metrics.slowQueryCount++;
      const stack =
        process.env.SVELTY_SQL_DEBUG === "1"
          ? `\n${new Error("slow-op").stack?.split("\n").slice(2, 12).join("\n")}`
          : "";
      logger.warn(`Slow database operation detected: ${code} took ${latency.toFixed(2)}ms${stack}`);
    }
    return this.okEnvelope(data, false);
  }

  private finishError<T>(
    error: unknown,
    code: string,
    message?: string,
    suppressErrorLog?: boolean,
  ): DatabaseResult<T> {
    this.metrics.errorCount++;
    return this.handleError<T>(error, code, message, { suppressErrorLog });
  }

  private wrapInternal<T>(
    fn: () => T | Promise<T>,
    code: string,
    message?: string,
    options?: {
      isWrite?: boolean;
      operation?: WriteOperationKind;
      transaction?: any;
      skipMeta?: boolean;
      suppressErrorLog?: boolean;
      bypassSafeQuery?: boolean;
    },
  ): Promise<DatabaseResult<T>> {
    if (!this.connected) {
      if (!options?.suppressErrorLog) {
        logger.error(`[BaseAdapter] Operation ${code} rejected: Adapter is not connected.`);
      }
      return Promise.resolve(this.notConnectedError<T>());
    }
    this.metrics.queryCount++;
    const hot = options?.skipMeta === true;
    if (hot) {
      try {
        const p = fn();
        if (p && typeof (p as any).then === "function") {
          return (p as Promise<T>).then(
            (data) => this.okEnvelope(data, true),
            (error) => this.finishError<T>(error, code, message, options?.suppressErrorLog),
          );
        }
        return Promise.resolve(this.okEnvelope(p as T, true));
      } catch (error) {
        return Promise.resolve(
          this.finishError<T>(error, code, message, options?.suppressErrorLog),
        );
      }
    }

    const startTime = performance.now();
    try {
      const res = traceSpan(`db:${code}`, fn);
      if (res && typeof (res as PromiseLike<T>).then === "function") {
        return (res as Promise<T>).then(
          (data) => this.finishTimedSuccess(data, code, startTime),
          (error) => this.finishError<T>(error, code, message, options?.suppressErrorLog),
        );
      }
      return Promise.resolve(this.finishTimedSuccess(res as T, code, startTime));
    } catch (error) {
      return Promise.resolve(this.finishError<T>(error, code, message, options?.suppressErrorLog));
    }
  }

  /**
   * Utility for not-connected errors.
   */
  public notConnectedError<T>(): DatabaseResult<T> {
    const message = "Database connection not established";
    return {
      success: false,
      message,
      error: {
        code: "NOT_CONNECTED",
        message,
      } as DatabaseError,
    };
  }

  /**
   * Utility for not-implemented methods.
   */
  public notImplemented<T>(method: string): DatabaseResult<T> {
    const message = `Method ${method} not implemented for this adapter.`;
    logger.warn(message);
    return {
      success: false,
      message,
      error: {
        code: "NOT_IMPLEMENTED",
        message,
      } as DatabaseError,
    };
  }

  /**
   * Surgical Invalidation of Query Cache.
   */
  public async invalidateQueryCache(
    collection: string,
    tenantId?: any,
    options?: { ids?: any[]; tags?: string[] },
  ): Promise<void> {
    try {
      const { cacheService } = await loadCacheServiceModule();
      // Normalize the tenant: a nullish OR empty tenantId falls through to the
      // clearByTags "*" wildcard branch, which scans the ENTIRE L1 (the O(#cached)
      // cliff) AND clears across ALL tenants. `||` (not `??`) also maps "" →
      // "default", matching normalizeTenantId and the post-write path.
      const tid = tenantId || "default";

      // Merge collection tags + per-id doc tags into ONE clearByTags call: the
      // 15ms write batcher is drained once and only one invalidation is published.
      const tags =
        options?.tags && options.tags.length > 0
          ? [...options.tags]
          : [...buildCollectionCacheTags(collection)];
      if (options?.ids && options.ids.length > 0) {
        tags.push(...options.ids.map((id) => `doc:${collection}:${id}`));
      }

      if (tags.length > 0) {
        // 🚀 Surgical: clear only the tags this write actually touched (O(#matched)).
        await cacheService.clearByTags(tags, tid);
      }

      // Atomic monotonic version bump (INCRBY on L2, cooperative L1 otherwise).
      await cacheService.increment("system:content_version", 1, tid);
      logger.debug(`[BaseAdapter] Invalidated cache for ${collection} (Tags: ${tags.length})`);
    } catch (err) {
      logger.error(`[BaseAdapter] Failed to invalidate query cache: ${err}`);
    }
  }

  /**
   * 🚀 AGNOSTIC CORE: High-performance data retrieval for a single collection.
   * Shared implementation across all database adapters.
   */
  public async getCollectionData(
    collectionName: string,
    options?: {
      limit?: number;
      offset?: number;
      fields?: string[];
      sort?: { field: string; direction: "asc" | "desc" };
      filter?: Record<string, unknown>;
      includeMetadata?: boolean;
    },
  ): Promise<
    DatabaseResult<{
      data: unknown[];
      metadata?: { totalCount: number; schema?: unknown; indexes?: string[] };
    }>
  > {
    return this.wrap(async () => {
      const filter = options?.filter || {};
      // 🚀 findPage: single limit+1 fetch; optional total only when metadata requested
      const pageRes = await this.crud.findPage(collectionName, filter as any, {
        limit: options?.limit,
        offset: options?.offset,
        fields: options?.fields as any,
        sort: options?.sort as any,
        systemScope: (options as any)?.systemScope,
        skipMeta: true,
        total: options?.includeMetadata ? "auto" : "none",
      });
      if (!pageRes.success) throw new Error(pageRes.message);

      return {
        data: pageRes.data.items as unknown[],
        metadata: options?.includeMetadata
          ? {
              totalCount: pageRes.data.total ?? pageRes.data.items.length,
            }
          : undefined,
      };
    }, "GET_COLLECTION_DATA_FAILED");
  }

  /**
   * 🚀 AGNOSTIC CORE: Batch data retrieval across multiple collections.
   */
  public async getMultipleCollectionData(
    collectionNames: string[],
    options?: { limit?: number; fields?: string[] },
  ): Promise<DatabaseResult<Record<string, unknown[]>>> {
    return this.wrap(async () => {
      const results: Record<string, unknown[]> = {};
      const CHUNK_SIZE = 8;

      for (let i = 0; i < collectionNames.length; i += CHUNK_SIZE) {
        const batch = collectionNames.slice(i, i + CHUNK_SIZE);
        const fetched = await Promise.all(
          batch.map(async (name) => {
            const res = await this.getCollectionData(name, {
              limit: options?.limit,
              fields: options?.fields,
            });
            return { name, data: res.success ? res.data.data : null };
          }),
        );
        for (const item of fetched) {
          if (item.data) {
            results[item.name] = item.data;
          }
        }
      }
      return results;
    }, "GET_MULTIPLE_COLLECTION_DATA_FAILED");
  }
}

/**
 * Base class for all database domain modules (Auth, CRUD, Media, etc.)
 */
export abstract class DatabaseModule<T extends BaseAdapter = BaseAdapter> {
  constructor(protected readonly adapter: T) {}

  /**
   * 🚀 AGNOSTIC CORE: Safe access to the underlying database instance.
   * Throws a descriptive error if the adapter is not fully initialized.
   */
  protected get db() {
    const db = (this.adapter as any).db;
    if (!db && this.adapter.isConnected()) {
      // This should only happen if the adapter claims to be connected but has no db instance
      throw new Error(
        `[${this.constructor.name}] Database instance (db) is missing on connected adapter ${this.adapter.constructor.name}.`,
      );
    }
    return db;
  }

  /**
   * Proxy wrap for consistent error handling within modules
   */
  protected async wrap<R>(
    fn: () => Promise<R>,
    code: string,
    message?: string,
    options?: {
      isWrite?: boolean;
      operation?: WriteOperationKind;
      transaction?: any;
      skipMeta?: boolean;
      suppressErrorLog?: boolean;
      bypassSafeQuery?: boolean;
    },
  ): Promise<DatabaseResult<R>> {
    return this.adapter.wrap(fn, code, message, options);
  }
}

/**
 * Performance metrics module for SQL adapters
 */
export class PerformanceModule extends DatabaseModule<import("../db-interface").ISqlAdapter> {
  async getMetrics(): Promise<DatabaseResult<import("../db-interface").PerformanceMetrics>> {
    const stats = (this.adapter as any)["metrics"] || {
      queryCount: 0,
      lastLatency: 0,
      cacheHits: 0,
      cacheMisses: 0,
    };

    let poolUsage = 0;
    try {
      const poolStatsRes =
        typeof (this.adapter as any).getConnectionPoolStats === "function"
          ? await (this.adapter as any).getConnectionPoolStats().catch(() => null)
          : null;
      const poolStats = poolStatsRes?.success ? poolStatsRes.data : null;
      if (poolStats && poolStats.total > 0) {
        poolUsage = Math.round((poolStats.active / poolStats.total) * 100) / 100;
      }
    } catch {
      // Fallback
    }

    const slowRes = await this.getSlowQueries(10).catch(() => null);
    const slowQueries = slowRes?.success
      ? slowRes.data.map((s) => ({
          query: s.query,
          duration: s.duration,
          timestamp: new Date(s.timestamp),
        }))
      : [];

    return {
      success: true,
      data: {
        queryCount: stats.queryCount,
        slowQueries,
        averageQueryTime: stats.lastLatency,
        cacheHitRate: stats.cacheHits / (stats.cacheHits + stats.cacheMisses || 1),
        connectionPoolUsage: poolUsage,
      },
    };
  }

  async clearMetrics(): Promise<DatabaseResult<void>> {
    if ((this.adapter as any)._slowQueries) {
      (this.adapter as any)._slowQueries = [];
    }
    return { success: true, data: undefined };
  }

  async enableProfiling(_enabled: boolean): Promise<DatabaseResult<void>> {
    return { success: true, data: undefined };
  }

  async getSlowQueries(limit = 10): Promise<
    DatabaseResult<
      Array<{
        query: string;
        duration: number;
        timestamp: import("../db-interface").ISODateString;
      }>
    >
  > {
    const adapterType = (this.adapter as any)?.type;
    const now = nowISODateString();

    // 1. PostgreSQL: Try pg_stat_statements if available
    if (adapterType === "postgresql") {
      const sql = (this.adapter as any)?.sql;
      if (sql) {
        try {
          const rows = await sql.unsafe(
            `SELECT query, (total_exec_time / calls)::float as duration
             FROM pg_stat_statements
             ORDER BY total_exec_time DESC
             LIMIT $1`,
            [limit],
          );
          if (Array.isArray(rows) && rows.length > 0) {
            return {
              success: true,
              data: rows.map((r: any) => ({
                query: String(r.query || ""),
                duration: Math.round(Number(r.duration) || 0),
                timestamp: now,
              })),
            };
          }
        } catch {
          // pg_stat_statements not installed or unprivileged; fallback below
        }
      }
    }

    // 2. MariaDB: Try performance_schema if available
    if (adapterType === "mariadb") {
      const pool = (this.adapter as any)?.pool;
      if (pool) {
        try {
          const [rows] = await pool.query(
            `SELECT DIGEST_TEXT as query, (AVG_TIMER_WAIT / 1000000000) as duration
             FROM performance_schema.events_statements_summary_by_digest
             WHERE SCHEMA_NAME = DATABASE()
             ORDER BY AVG_TIMER_WAIT DESC
             LIMIT ?`,
            [limit],
          );
          if (Array.isArray(rows) && rows.length > 0) {
            return {
              success: true,
              data: rows.map((r: any) => ({
                query: String(r.query || ""),
                duration: Math.round(Number(r.duration) || 0),
                timestamp: now,
              })),
            };
          }
        } catch {
          // performance_schema not enabled; fallback below
        }
      }
    }

    // 3. Fallback to in-memory slow queries (SQLite or when engine metrics unavailable)
    const inMemory: any[] = (this.adapter as any)._slowQueries || [];
    return {
      success: true,
      data: inMemory.slice(0, limit).map((item) => ({
        query: item.query || "",
        duration: item.duration || 0,
        timestamp: item.timestamp || now,
      })),
    };
  }
}
