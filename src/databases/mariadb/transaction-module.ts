/**
 * @file src/databases/mariadb/transaction-module.ts
 * @description MariaDB transaction dialect delegating shared lifecycle and
 * domain proxy binding to `SqlTransactionModule`.
 *
 * ### Features:
 * - Fail-fast connection check (`isConnected() && Boolean(pool)`)
 * - Raw-path `conn` handle exposed on the scoped transaction (`session.client`)
 * - MariaDB/mysql2 connection-loss classification (`PROTOCOL_CONNECTION_LOST`,
 *   `ER_SERVER_SHUTDOWN`, socket drops)
 */

import {
  SqlTransactionModule,
  type SqlTransactionBaseOptions,
  type SqlTransactionDialect,
  type SqlTxnHandle,
} from "../core/sql-transaction-module";
import type { AdapterCore } from "./adapter-core";

export interface MariaTransactionOptions extends SqlTransactionBaseOptions {
  isolationLevel?: "read uncommitted" | "read committed" | "repeatable read" | "serializable";
  timeout?: number;
}

/** Detect mysql2/MariaDB connection loss or socket drop mid-transaction. */
function isMariaConnectionLostError(error: unknown, message: string): boolean {
  const errCode = (error as { code?: string })?.code;
  return (
    errCode === "PROTOCOL_CONNECTION_LOST" ||
    errCode === "ECONNRESET" ||
    errCode === "ECONNREFUSED" ||
    errCode === "ETIMEDOUT" ||
    errCode === "ER_SERVER_SHUTDOWN" ||
    /connection lost|connection closed|server shutdown/i.test(message)
  );
}

const MARIADB_TRANSACTION_DIALECT: SqlTransactionDialect<AdapterCore, MariaTransactionOptions> = {
  isReady: (core) => core.isConnected() && Boolean(core.pool),
  isConnectionLostError: isMariaConnectionLostError,

  runInTransaction(core, options, runBody) {
    const drizzleConfig = options?.isolationLevel
      ? { isolationLevel: options.isolationLevel }
      : undefined;

    return core.db.transaction(async (tx) => {
      // 🚀 RAW-PATH HANDLE: drizzle's mysql2 session acquires a DEDICATED
      // pool connection for the transaction — `session.client` IS that
      // connection (released by drizzle on commit/rollback). Raw paths run
      // on it so the fast path participates in the transaction instead of
      // deferring to Drizzle (single code path, no rollback bypass).
      const txConn: unknown = (tx as { session?: { client?: unknown } }).session?.client ?? null;
      const txnHandle: SqlTxnHandle = txConn ? { db: tx, conn: txConn } : { db: tx };

      return runBody({
        txnHandle,
        extendTransaction: () => ({ conn: txConn }),
      });
    }, drizzleConfig);
  },
};

export class TransactionModule extends SqlTransactionModule<AdapterCore, MariaTransactionOptions> {
  constructor(core: AdapterCore) {
    super(core, MARIADB_TRANSACTION_DIALECT);
  }
}
