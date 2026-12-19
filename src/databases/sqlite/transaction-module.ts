/**
 * @file src/databases/sqlite/transaction-module.ts
 * @description SQLite transaction dialect delegating shared lifecycle and domain
 * proxy binding to `SqlTransactionModule`.
 *
 * ### Features:
 * - Fail-fast connection check (`isConnected() && Boolean(sqlite)`)
 * - Mutex-guarded `BEGIN IMMEDIATE` preventing read-to-write upgrade deadlocks
 * - Manual `COMMIT`/`ROLLBACK` hooks wired into the shared lifecycle guards
 * - Exposes `insertMany` and scoped `crud` namespace on the transaction surface
 */

import type {
  BaseEntity,
  BaseQueryOptions,
  DatabaseId,
  EntityCreate,
  EntityUpdate,
  QueryFilter,
} from "../db-interface";
import {
  SqlTransactionModule,
  type SqlTransactionBaseOptions,
  type SqlTransactionDialect,
} from "../core/sql-transaction-module";
import type { SQLiteAdapterCore } from "./adapter-core";
import { sqliteWriteMutex } from "./write-mutex";

export interface SqliteTransactionOptions extends SqlTransactionBaseOptions {
  isolationLevel?: "READ UNCOMMITTED" | "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE";
}

const SQLITE_TRANSACTION_DIALECT: SqlTransactionDialect<
  SQLiteAdapterCore,
  SqliteTransactionOptions
> = {
  isReady: (core) => core.isConnected() && Boolean(core.sqlite),

  runInTransaction(core, _options, runBody) {
    return sqliteWriteMutex.runExclusive(async () => {
      const sqlite = core.sqlite!;
      let committed = false;
      let rolledBack = false;

      try {
        // Use BEGIN IMMEDIATE to lock the database immediately for writes.
        // This prevents deadlocks where two transactions start as READ and then try to upgrade to WRITE.
        sqlite.exec("BEGIN IMMEDIATE");

        return await runBody({
          txnHandle: { db: core.db },
          autoCommit: true,
          rollbackOnFailureEnvelope: "return",
          onCommit: () => {
            sqlite.exec("COMMIT");
            committed = true;
          },
          onRollback: () => {
            sqlite.exec("ROLLBACK");
            rolledBack = true;
          },
          extendTransaction: ({ assertActive, txnHandle }) => {
            const txOpts = { transaction: txnHandle };
            const insertMany = async <T2 extends BaseEntity>(
              collection: string,
              data: EntityCreate<T2>[],
              opts: BaseQueryOptions = {},
            ) => {
              assertActive();
              return core.crud.insertMany<T2>(collection, data, {
                ...opts,
                ...txOpts,
              });
            };

            return {
              insertMany,
              crud: {
                insert: async <T2 extends BaseEntity>(
                  collection: string,
                  data: EntityCreate<T2>,
                  opts: BaseQueryOptions = {},
                ) => {
                  assertActive();
                  return core.crud.insert<T2>(collection, data, {
                    ...opts,
                    ...txOpts,
                  });
                },
                insertMany,
                update: async <T2 extends BaseEntity>(
                  collection: string,
                  id: DatabaseId,
                  data: EntityUpdate<T2>,
                  opts: BaseQueryOptions = {},
                ) => {
                  assertActive();
                  return core.crud.update<T2>(collection, id, data, {
                    ...opts,
                    ...txOpts,
                  });
                },
                delete: async (collection: string, id: DatabaseId, opts: BaseQueryOptions = {}) => {
                  assertActive();
                  return core.crud.delete(collection, id, {
                    ...opts,
                    ...txOpts,
                  });
                },
                findOne: async <T2 extends BaseEntity>(
                  collection: string,
                  query: QueryFilter<T2>,
                  opts: BaseQueryOptions = {},
                ) => {
                  assertActive();
                  return core.crud.findOne<T2>(collection, query, {
                    ...opts,
                    ...txOpts,
                  });
                },
                deleteMany: async (
                  collection: string,
                  query: QueryFilter<BaseEntity>,
                  opts: BaseQueryOptions = {},
                ) => {
                  assertActive();
                  return core.crud.deleteMany(collection, query, {
                    ...opts,
                    ...txOpts,
                  });
                },
              },
            };
          },
        });
      } catch (error) {
        if (!rolledBack && !committed) {
          try {
            sqlite.exec("ROLLBACK");
          } catch {
            // catch-allow: ignore secondary rollback errors if SQLite already aborted the transaction
          }
        }
        throw error;
      }
    });
  },
};

export class TransactionModule extends SqlTransactionModule<
  SQLiteAdapterCore,
  SqliteTransactionOptions
> {
  constructor(core: SQLiteAdapterCore) {
    super(core, SQLITE_TRANSACTION_DIALECT);
  }
}
