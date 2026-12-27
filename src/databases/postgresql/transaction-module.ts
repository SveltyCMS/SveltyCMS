/**
 * @file src/databases/postgresql/transaction-module.ts
 * @description PostgreSQL transaction dialect delegating shared lifecycle,
 * domain proxy binding, and retry mechanics to `SqlTransactionModule`.
 *
 * ### Features:
 * - Fail-fast connection check (`isConnected() && Boolean(sql)`)
 * - Single round-trip `set_config` GUC batching for tenant context + statement timeout
 *   (`SET LOCAL` semantics: settings auto-revert on commit/rollback)
 * - `isolationLevel` / `isWrite` options forwarded to the Drizzle transaction
 * - Bounded whole-transaction retry on `40P01` (deadlock) / `40001` (serialization)
 * - Postgres.js connection-loss classification (`CONNECTION_CLOSED`, `ECONNRESET`, `ECONNREFUSED`)
 * - Raw-path `sql` handle exposed on the scoped transaction (`session.client`)
 */

import {
  SqlTransactionModule,
  type SqlTransactionBaseOptions,
  type SqlTransactionDialect,
  type SqlTxnHandle,
} from "../core/sql-transaction-module";
import { getRequestDbAdapter } from "../tenant-adapter";
import type { PostgresAdapterCore } from "./adapter-core";

export interface PostgresTransactionOptions extends SqlTransactionBaseOptions {
  timeout?: number;
  isolationLevel?: string;
  isWrite?: boolean;
  /** Bind `app.tenant_id` for this transaction instead of the process-global tenant. */
  tenantId?: string;
}

const PG_ISOLATION_LEVELS = new Set([
  "read uncommitted",
  "read committed",
  "repeatable read",
  "serializable",
]);

/**
 * SQLSTATEs where PostgreSQL has already rolled back the whole transaction, so
 * re-running the callback is safe and is the documented client contract:
 * - `40P01` deadlock_detected — the victim is chosen and aborted by the server
 * - `40001` serialization_failure — only reachable under REPEATABLE READ / SERIALIZABLE
 */
const RETRYABLE_TXN_CODES = new Set(["40P01", "40001"]);
const DEFAULT_PG_MAX_ATTEMPTS = 3;

/** Walk the Drizzle → driver `cause` chain for a SQLSTATE (bounded, no allocation on success). */
function pgSqlState(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== "object" || depth > 3) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && RETRYABLE_TXN_CODES.has(code)) return code;
  return pgSqlState((error as { cause?: unknown }).cause, depth + 1);
}

/**
 * True only for transaction-level deadlock / serialization aborts. Message
 * matching is a fallback for drivers that drop the SQLSTATE on rethrow.
 */
function isPgRetryableTxnError(error: unknown): boolean {
  if (pgSqlState(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /deadlock detected/i.test(message) || /could not serialize access/i.test(message);
}

/**
 * Postgres.js v4 connection boundary loss detection during a transaction
 * (driver rejects with CONNECTION_CLOSED / "Connection closed" rather than leaking).
 */
function isPgConnectionLostError(error: unknown, message: string): boolean {
  const errCode = (error as { code?: string })?.code;
  return (
    errCode === "CONNECTION_CLOSED" ||
    errCode === "ECONNRESET" ||
    errCode === "ECONNREFUSED" ||
    /connection closed/i.test(message)
  );
}

const PG_TRANSACTION_DIALECT: SqlTransactionDialect<
  PostgresAdapterCore,
  PostgresTransactionOptions
> = {
  isReady: (core) => core.isConnected() && Boolean(core.sql),
  defaultMaxAttempts: DEFAULT_PG_MAX_ATTEMPTS,
  isRetryableError: isPgRetryableTxnError,
  isConnectionLostError: isPgConnectionLostError,

  runInTransaction(core, options, runBody) {
    const requestedLevel = options?.isolationLevel;
    const config =
      requestedLevel && PG_ISOLATION_LEVELS.has(requestedLevel)
        ? {
            isolationLevel: requestedLevel as
              | "read uncommitted"
              | "read committed"
              | "repeatable read"
              | "serializable",
            ...(options?.isWrite === false ? { accessMode: "read only" as const } : {}),
          }
        : undefined;
    const timeoutMs = Number(options?.timeout);
    // Resolve tenant from explicit option or request-scoped ALS — never mutable
    // process-wide singleton state.
    const tenantId =
      options?.tenantId ?? (getRequestDbAdapter()?.boundTenantId as string | undefined) ?? null;

    return core.db.transaction(async (tx) => {
      // 🚀 RAW-PATH HANDLE: drizzle's postgres-js session exposes the
      // begin()-scoped postgres.js instance as `session.client` so raw paths
      // (rawInsertReturning/rawUpdate/rawFindById/insertMany) participate in
      // the transaction instead of deferring to Drizzle.
      const txSql: unknown = (tx as { session?: { client?: unknown } }).session?.client ?? null;
      const txnHandle: SqlTxnHandle = txSql ? { db: tx, sql: txSql } : { db: tx };

      // 🚀 GUC BATCHING: tenant context + statement_timeout in ONE round trip.
      // SET LOCAL (third param = true) auto-reverts on commit/rollback.
      // Never call core.setTenantContext() or session-level set_config(..., false).
      const hasTenant = Boolean(txSql && tenantId);
      const hasTimeout = Boolean(txSql && Number.isFinite(timeoutMs) && timeoutMs > 0);
      if (hasTenant && hasTimeout) {
        await (txSql as (strings: TemplateStringsArray, ...values: unknown[]) => unknown)`
            SELECT set_config('app.tenant_id', ${tenantId}, true),
                   set_config('statement_timeout', ${String(Math.floor(timeoutMs))}, true)`;
      } else if (hasTenant) {
        await (txSql as (strings: TemplateStringsArray, ...values: unknown[]) => unknown)`
            SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      } else if (hasTimeout) {
        await (txSql as (strings: TemplateStringsArray, ...values: unknown[]) => unknown)`
            SELECT set_config('statement_timeout', ${String(Math.floor(timeoutMs))}, true)`;
      }

      return runBody({
        txnHandle,
        extendTransaction: () => ({ sql: txSql }),
      });
    }, config);
  },
};

export class TransactionModule extends SqlTransactionModule<
  PostgresAdapterCore,
  PostgresTransactionOptions
> {
  constructor(core: PostgresAdapterCore) {
    super(core, PG_TRANSACTION_DIALECT);
  }
}
