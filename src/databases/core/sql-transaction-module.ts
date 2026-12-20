/**
 * @file src/databases/core/sql-transaction-module.ts
 * @description Shared transaction module for SQL database adapters (PostgreSQL,
 * SQLite, MariaDB) with connection-bound domain scoping, prepared point-read
 * routing, lifecycle state guards, and optional bounded retry/backoff.
 *
 * ### Features:
 * - Fail-fast connection check via dialect `isReady()` without tripping throwing getters
 * - Dedicated `RollbackSignal` so intentional rollbacks never log as crashes
 * - `commit()`/`rollback()` state guards: operations after commit fail fast
 * - `findById` routed to `core.findById` prepared point-read instead of dynamic AST
 * - Domain modules (auth/content/media/system/batch/collection) deep-proxied so every
 *   call receives `{ transaction }` and stays on the same connection
 * - Bounded whole-transaction retry with deterministic exponential backoff for
 *   dialects that classify retryable abort errors (e.g. PG 40P01 / 40001)
 * - Dialect-configurable connection-loss detection and transaction surface extensions
 */

import type {
  BaseEntity,
  BaseQueryOptions,
  DatabaseId,
  DatabaseResult,
  DatabaseTransaction,
  EntityCreate,
  EntityUpdate,
} from "../db-interface";
import { createDatabaseError } from "./relational-utils";

/** Distinct error subclass for intentional rollbacks (vs. DB crashes). */
class RollbackSignal extends Error {
  constructor() {
    super("ROLLBACK_TRANSACTION");
    this.name = "RollbackSignal";
  }
}

/** Options object injected into domain-module calls on a transaction connection. */
export interface SqlTxnHandle {
  db: unknown;
  sql?: unknown;
  conn?: unknown;
}

/** Shared retryable options accepted by SQL transaction modules. */
export interface SqlTransactionBaseOptions {
  /** Total attempts for retryable aborts (1 disables retries, capped at 5). */
  maxAttempts?: number;
}

/** Structural contract required from a SQL adapter core by `SqlTransactionModule`. */
export interface SqlTransactionCore {
  isConnected(): boolean;
  notConnectedError<T>(): DatabaseResult<T>;
  handleError<T>(error: unknown, code: string, message?: string): DatabaseResult<T>;
  crud: {
    insert<T extends BaseEntity>(
      collection: string,
      data: EntityCreate<T>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<T>>;
    update<T extends BaseEntity>(
      collection: string,
      id: DatabaseId,
      data: EntityUpdate<T>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<T>>;
    delete(
      collection: string,
      id: DatabaseId,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>>;
  };
  findById<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T | null>>;
  auth: unknown;
  content: unknown;
  media: unknown;
  system: unknown;
  batch: unknown;
  collection: unknown;
}

/** Transaction surface handed to the user callback (superset of DatabaseTransaction). */
export interface SqlScopedTransaction extends DatabaseTransaction {
  insert<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>>;
  update<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    data: EntityUpdate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>>;
  delete(
    collection: string,
    id: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<void>>;
  findById<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T | null>>;
  db: unknown;
  auth: unknown;
  content: unknown;
  media: unknown;
  system: unknown;
  batch: unknown;
  collection: unknown;
  [key: string]: unknown;
}

/** Context supplied by a dialect's `runInTransaction` when invoking the shared body runner. */
export interface SqlTransactionExecutionContext {
  /** Connection/Drizzle handle injected as `{ transaction: txnHandle }` into CRUD & domain calls. */
  txnHandle: SqlTxnHandle;
  /** Optional hook executed on explicit or auto-commit (used by manual-exec dialects like SQLite). */
  onCommit?: () => void | Promise<void>;
  /** Optional hook executed on explicit or failure-envelope rollback. */
  onRollback?: () => void | Promise<void>;
  /** When true, calls `onCommit()` automatically if callback finishes without commit/rollback. */
  autoCommit?: boolean;
  /**
   * How to handle `{ success: false }` callback envelopes (when `rollback !== false`):
   * - `"throw"` (default, Drizzle-managed txns): throw `RollbackSignal` so Drizzle rolls back.
   * - `"return"` (manual-exec txns like SQLite): call `onRollback()` and return the envelope directly.
   */
  rollbackOnFailureEnvelope?: "throw" | "return";
  /** Optional dialect-specific properties merged onto the `SqlScopedTransaction` surface. */
  extendTransaction?: (helpers: {
    assertActive: () => void;
    txnHandle: SqlTxnHandle;
  }) => Record<string, unknown>;
}

/** Dialect configuration driving `SqlTransactionModule`. */
export interface SqlTransactionDialect<
  TCore extends SqlTransactionCore,
  TOptions extends SqlTransactionBaseOptions = SqlTransactionBaseOptions,
> {
  /** Fail-fast connection check that avoids tripping throwing `db` getters. */
  isReady(core: TCore): boolean;
  /** Default attempt budget when `options.maxAttempts` is omitted (defaults to 1). */
  defaultMaxAttempts?: number;
  /** Returns true when the engine aborted the whole transaction and replay is safe. */
  isRetryableError?: (error: unknown) => boolean;
  /** Returns true when the error represents a lost socket / connection drop mid-transaction. */
  isConnectionLostError?: (error: unknown, message: string) => boolean;
  /** Opens a dialect transaction, prepares any session state, and invokes `runBody`. */
  runInTransaction<T>(
    core: TCore,
    options: TOptions | undefined,
    runBody: (ctx: SqlTransactionExecutionContext) => Promise<DatabaseResult<T>>,
  ): Promise<DatabaseResult<T>>;
}

const MAX_ATTEMPTS_CAP = 5;
const RETRY_BASE_DELAY_MS = 8;
const RETRY_MAX_DELAY_MS = 64;

/** Deterministic exponential backoff (no RNG: jitter is not worth a CSPRNG call here). */
function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
}

/**
 * Deep-binds a domain namespace (auth, content, media, system, batch, collection)
 * so every method receives `{ transaction: txnOpts }` in its options bag — domain
 * modules resolve `options.transaction` to run on the transaction connection
 * instead of checking out a second pool connection (which would break atomicity).
 */
function bindTransactionToNamespace<T extends object>(
  namespace: T | null | undefined,
  txnOpts: SqlTxnHandle,
): T | null | undefined {
  if (!namespace || typeof namespace !== "object") return namespace;
  return new Proxy(namespace, {
    get(target, prop, receiver) {
      const original: unknown = Reflect.get(target, prop, receiver);
      if (typeof original === "function") {
        const fn = original as (...callArgs: unknown[]) => unknown;
        return (...args: unknown[]) => {
          if (fn.length > 0 && args.length < fn.length) {
            while (args.length < fn.length - 1) {
              args.push(undefined);
            }
            args.push({ transaction: txnOpts });
          } else if (args.length > 0) {
            const lastArg = args[args.length - 1];
            if (
              lastArg &&
              typeof lastArg === "object" &&
              !Array.isArray(lastArg) &&
              !(lastArg instanceof Date)
            ) {
              args[args.length - 1] = {
                ...(lastArg as object),
                transaction: txnOpts,
              };
            } else {
              args.push({ transaction: txnOpts });
            }
          } else {
            args.push({ transaction: txnOpts });
          }
          return fn.apply(target, args);
        };
      }
      if (
        original &&
        typeof original === "object" &&
        !Array.isArray(original) &&
        !(original instanceof Date) &&
        !(original instanceof Promise)
      ) {
        return bindTransactionToNamespace(original as object, txnOpts);
      }
      return original;
    },
  });
}

/**
 * Unified SQL transaction module parameterized by a `SqlTransactionDialect`.
 * Dialect modules (`postgresql`, `sqlite`, `mariadb`) extend this class with
 * their respective dialect descriptors.
 */
export class SqlTransactionModule<
  TCore extends SqlTransactionCore,
  TOptions extends SqlTransactionBaseOptions = SqlTransactionBaseOptions,
> {
  protected readonly core: TCore;
  private readonly dialect: SqlTransactionDialect<TCore, TOptions>;

  constructor(core: TCore, dialect: SqlTransactionDialect<TCore, TOptions>) {
    this.core = core;
    this.dialect = dialect;
  }

  async execute<T>(
    fn: (transaction: DatabaseTransaction) => Promise<DatabaseResult<T>>,
    options?: TOptions,
  ): Promise<DatabaseResult<T>> {
    // 🛡️ SAFE CONNECTION CHECK: `core.db` is a throwing getter when disconnected —
    // probe the state flags first so a missing pool/handle returns the error
    // envelope instead of raising from property access.
    if (!this.dialect.isReady(this.core)) {
      return this.core.notConnectedError<T>();
    }

    const defaultAttempts = this.dialect.defaultMaxAttempts ?? 1;
    const requestedAttempts = Math.floor(Number(options?.maxAttempts ?? defaultAttempts));
    const maxAttempts = Math.min(
      MAX_ATTEMPTS_CAP,
      Number.isFinite(requestedAttempts) && requestedAttempts > 0 ? requestedAttempts : 1,
    );

    const runBody = async (ctx: SqlTransactionExecutionContext): Promise<DatabaseResult<T>> => {
      const { txnHandle } = ctx;
      let isCommitted = false;
      let isRolledBack = false;

      const assertActive = (): void => {
        if (isCommitted) {
          throw new Error(
            "TRANSACTION_ALREADY_COMMITTED: Cannot execute operations on a committed transaction.",
          );
        }
        if (isRolledBack) {
          throw new RollbackSignal();
        }
      };

      const extraProps = ctx.extendTransaction
        ? ctx.extendTransaction({ assertActive, txnHandle })
        : undefined;

      const dbTransaction: SqlScopedTransaction = {
        commit: async () => {
          if (!isCommitted && !isRolledBack) {
            await ctx.onCommit?.();
            isCommitted = true;
          }
          return { success: true, data: undefined };
        },
        rollback: async () => {
          if (!isRolledBack && !isCommitted) {
            await ctx.onRollback?.();
            isRolledBack = true;
          }
          throw new RollbackSignal();
        },
        insert: async <T2 extends BaseEntity>(
          collection: string,
          data: EntityCreate<T2>,
          opts: BaseQueryOptions = {},
        ) => {
          assertActive();
          return this.core.crud.insert<T2>(collection, data, {
            ...opts,
            transaction: txnHandle,
          });
        },
        update: async <T2 extends BaseEntity>(
          collection: string,
          id: DatabaseId,
          data: EntityUpdate<T2>,
          opts: BaseQueryOptions = {},
        ) => {
          assertActive();
          return this.core.crud.update<T2>(collection, id, data, {
            ...opts,
            transaction: txnHandle,
          });
        },
        delete: async (collection: string, id: DatabaseId, opts: BaseQueryOptions = {}) => {
          assertActive();
          return this.core.crud.delete(collection, id, {
            ...opts,
            transaction: txnHandle,
          });
        },
        // 🚀 FAST-PATH: core.findById hits the prepared rawFindById point-read
        // (tx-aware: runs on the transaction connection) instead of building a
        // dynamic findOne AST.
        findById: async <T2 extends BaseEntity>(
          collection: string,
          id: DatabaseId,
          opts: BaseQueryOptions = {},
        ) => {
          assertActive();
          return this.core.findById<T2>(collection, id, {
            ...opts,
            transaction: txnHandle,
          });
        },
        db: txnHandle.db,
        // 🛡️ BOUND DOMAIN MODULES: auto-inject the transaction handle so every
        // domain call runs on this connection and rolls back with the txn.
        auth: bindTransactionToNamespace(this.core.auth as object, txnHandle),
        content: bindTransactionToNamespace(this.core.content as object, txnHandle),
        media: bindTransactionToNamespace(this.core.media as object, txnHandle),
        system: bindTransactionToNamespace(this.core.system as object, txnHandle),
        batch: bindTransactionToNamespace(this.core.batch as object, txnHandle),
        collection: bindTransactionToNamespace(this.core.collection as object, txnHandle),
        ...extraProps,
      };

      const result = await fn(dbTransaction as DatabaseTransaction);

      // If the callback called tx.rollback() and swallowed RollbackSignal, still
      // enforce rollback instead of returning a misleading success envelope.
      if (isRolledBack) {
        throw new RollbackSignal();
      }

      if (ctx.rollbackOnFailureEnvelope === "return") {
        if (!isCommitted && !isRolledBack) {
          if (result && typeof result === "object" && "success" in result && !result.success) {
            await ctx.onRollback?.();
            isRolledBack = true;
            return result;
          }
          if (ctx.autoCommit) {
            await ctx.onCommit?.();
            isCommitted = true;
          }
        }
        if (!result || (typeof result === "object" && !("success" in result))) {
          return { success: true, data: result } as DatabaseResult<T>;
        }
        return result;
      }

      // A callback that returns a non-envelope value succeeded without throwing.
      if (!result || (typeof result === "object" && !("success" in result))) {
        if (ctx.autoCommit && !isCommitted && !isRolledBack) {
          await ctx.onCommit?.();
          isCommitted = true;
        }
        return { success: true, data: result } as DatabaseResult<T>;
      }

      if (!result.success && (result as { rollback?: boolean }).rollback !== false) {
        throw new RollbackSignal();
      }

      if (ctx.autoCommit && !isCommitted && !isRolledBack) {
        await ctx.onCommit?.();
        isCommitted = true;
      }
      return result;
    };

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.dialect.runInTransaction(this.core, options, runBody);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        // 🔁 Retryable transaction abort (e.g. PG deadlock / serialization):
        // the server already rolled the whole transaction back, so replaying
        // the callback cannot double-apply writes.
        if (attempt < maxAttempts && this.dialect.isRetryableError?.(error)) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
          continue;
        }

        // Intentional rollbacks (explicit rollback() / failed envelope) return an
        // envelope instead of surfacing as TRANSACTION_FAILED crashes.
        if (
          error instanceof RollbackSignal ||
          message === "ROLLBACK_TRANSACTION" ||
          /force rollback/i.test(message)
        ) {
          return {
            success: false,
            message: "Transaction rolled back",
            error: createDatabaseError("TRANSACTION_ROLLED_BACK", "Transaction rolled back"),
          } as DatabaseResult<T>;
        }

        if (this.dialect.isConnectionLostError?.(error, message)) {
          return this.core.handleError<T>(
            error,
            "DATABASE_CONNECTION_LOST",
            "Database connection lost during transaction",
          );
        }

        return this.core.handleError<T>(error, "TRANSACTION_FAILED");
      }
    }
  }
}
