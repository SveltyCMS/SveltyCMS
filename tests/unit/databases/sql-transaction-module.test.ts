/**
 * @file tests/unit/databases/sql-transaction-module.test.ts
 * @description Unit tests for SqlTransactionModule and PostgreSQL TransactionModule retry policy.
 *
 * Features:
 * - RollbackSignal triggers clean TRANSACTION_ROLLED_BACK envelopes on rollback() and failed envelopes
 * - rollback: false preserves non-rollback failure envelopes; "return" mode calls onRollback
 * - Post-commit and post-rollback state guards on CRUD, findById, and extendTransaction helpers
 * - Deep-proxied domain routing injects { transaction } across nested namespaces and arg shapes
 * - Deterministic exponential backoff retries on PostgreSQL 40P01 / 40001 aborts
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SqlTransactionModule,
  type SqlTransactionCore,
  type SqlTransactionExecutionContext,
  type SqlTxnHandle,
} from "@src/databases/core/sql-transaction-module";
import { TransactionModule as PostgresTransactionModule } from "@src/databases/postgresql/transaction-module";
import type { PostgresAdapterCore } from "@src/databases/postgresql/adapter-core";
import type { BaseEntity, DatabaseId, DatabaseResult } from "@src/databases/db-interface";

interface MockCoreState {
  core: SqlTransactionCore;
  crud: {
    insert: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  findById: ReturnType<typeof vi.fn>;
  handleError: ReturnType<typeof vi.fn>;
  notConnectedError: ReturnType<typeof vi.fn>;
  domainCalls: {
    authLogin: ReturnType<typeof vi.fn>;
    contentNestedGet: ReturnType<typeof vi.fn>;
    mediaNoArgs: ReturnType<typeof vi.fn>;
    systemSave: ReturnType<typeof vi.fn>;
    batchRun: ReturnType<typeof vi.fn>;
    collectionLookup: ReturnType<typeof vi.fn>;
  };
}

function createMockCore(connected = true): MockCoreState {
  const crud = {
    insert: vi.fn(async (_c: string, data: unknown) => ({ success: true, data })),
    update: vi.fn(async (_c: string, id: DatabaseId, data: unknown) => ({
      success: true,
      data: { _id: id, ...(data as object) },
    })),
    delete: vi.fn(async () => ({ success: true, data: undefined })),
  };
  const findById = vi.fn(async () => ({ success: true, data: null }));
  const handleError = vi.fn((error: unknown, code: string, message?: string) => ({
    success: false as const,
    message: message ?? (error instanceof Error ? error.message : String(error)),
    error: { code, message: message ?? String(error) },
  }));
  const notConnectedError = vi.fn(() => ({
    success: false as const,
    message: "Not connected",
    error: { code: "NOT_CONNECTED", message: "Not connected" },
  }));

  const domainCalls = {
    authLogin: vi.fn(async (_email: string, _opts?: unknown) => ({ success: true, data: "ok" })),
    contentNestedGet: vi.fn(async (_id: string, _opts?: unknown) => ({
      success: true,
      data: "entry",
    })),
    mediaNoArgs: vi.fn(async (_opts?: unknown) => ({ success: true, data: [] })),
    systemSave: vi.fn(async (_payload: unknown, _opts?: unknown) => ({
      success: true,
      data: true,
    })),
    batchRun: vi.fn(async (_ids: string[], _opts?: unknown) => ({ success: true, data: 1 })),
    collectionLookup: vi.fn(async (_when: Date, _opts?: unknown) => ({
      success: true,
      data: "col",
    })),
  };

  const core: SqlTransactionCore = {
    isConnected: () => connected,
    notConnectedError: notConnectedError as unknown as SqlTransactionCore["notConnectedError"],
    handleError: handleError as unknown as SqlTransactionCore["handleError"],
    crud: crud as unknown as SqlTransactionCore["crud"],
    findById: findById as unknown as SqlTransactionCore["findById"],
    auth: { login: domainCalls.authLogin },
    content: { nested: { get: domainCalls.contentNestedGet } },
    media: { listAll: domainCalls.mediaNoArgs },
    system: { save: domainCalls.systemSave },
    batch: { run: domainCalls.batchRun },
    collection: { lookupAt: domainCalls.collectionLookup },
  };

  return { core, crud, findById, handleError, notConnectedError, domainCalls };
}

describe("SqlTransactionModule", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns notConnectedError immediately when dialect.isReady() is false", async () => {
    const { core, notConnectedError } = createMockCore(false);
    const runInTransaction = vi.fn();
    const mod = new SqlTransactionModule(core, {
      isReady: () => false,
      runInTransaction,
    });

    const res = await mod.execute(async () => ({ success: true, data: 1 }));
    expect(res.success).toBe(false);
    expect(notConnectedError).toHaveBeenCalledTimes(1);
    expect(runInTransaction).not.toHaveBeenCalled();
  });

  it("maps explicit rollback() and failed envelopes to TRANSACTION_ROLLED_BACK", async () => {
    const { core, handleError } = createMockCore();
    const onRollback = vi.fn();
    const mod = new SqlTransactionModule(core, {
      isReady: (c) => c.isConnected(),
      runInTransaction: async (_c, _opts, runBody) =>
        runBody({ txnHandle: { db: "tx-db" }, onRollback }),
    });

    const explicit = await mod.execute(async (tx) => {
      await tx.rollback();
      return { success: true, data: "unreachable" };
    });
    expect(explicit.success).toBe(false);
    expect((explicit as { error?: { code?: string } }).error?.code).toBe("TRANSACTION_ROLLED_BACK");
    expect(onRollback).toHaveBeenCalledTimes(1);
    expect(handleError).not.toHaveBeenCalled();

    const envelopeFail = await mod.execute(
      async () =>
        ({
          success: false,
          message: "bad write",
          error: { code: "BAD_WRITE", message: "bad write" },
        }) as DatabaseResult<unknown>,
    );
    expect(envelopeFail.success).toBe(false);
    expect((envelopeFail as { error?: { code?: string } }).error?.code).toBe(
      "TRANSACTION_ROLLED_BACK",
    );

    const readMiss = {
      success: false,
      data: null,
      message: "not found",
      rollback: false,
    } as unknown as DatabaseResult<null>;
    const noRollback = await mod.execute(async () => readMiss);
    expect(noRollback).toBe(readMiss);
  });

  it("supports rollbackOnFailureEnvelope='return' with autoCommit", async () => {
    const { core } = createMockCore();
    const onCommit = vi.fn();
    const onRollback = vi.fn();
    const mod = new SqlTransactionModule(core, {
      isReady: () => true,
      runInTransaction: async (_c, _opts, runBody) =>
        runBody({
          txnHandle: { db: "sqlite-tx" },
          onCommit,
          onRollback,
          autoCommit: true,
          rollbackOnFailureEnvelope: "return",
        }),
    });

    const failure = {
      success: false,
      message: "constraint",
      error: { code: "CONSTRAINT", message: "constraint" },
    } as DatabaseResult<never>;
    const failRes = await mod.execute(async () => failure);
    expect(failRes).toBe(failure);
    expect(onRollback).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();

    const okRes = await mod.execute(async () => ({ success: true, data: "ok" }));
    expect(okRes).toEqual({ success: true, data: "ok" });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("enforces post-commit and post-rollback state guards", async () => {
    const { core, handleError } = createMockCore();
    const onCommit = vi.fn();
    let capturedAssertActive: (() => void) | null = null;
    const mod = new SqlTransactionModule(core, {
      isReady: () => true,
      runInTransaction: async (_c, _opts, runBody) =>
        runBody({
          txnHandle: { db: "tx-db" },
          onCommit,
          extendTransaction: ({ assertActive }) => {
            capturedAssertActive = assertActive;
            return { checkActive: assertActive };
          },
        } satisfies SqlTransactionExecutionContext),
    });

    const afterCommit = await mod.execute(async (tx) => {
      const scoped = tx as typeof tx & {
        insert: (c: string, d: Record<string, unknown>) => Promise<DatabaseResult<BaseEntity>>;
        update: (
          c: string,
          id: DatabaseId,
          d: Record<string, unknown>,
        ) => Promise<DatabaseResult<BaseEntity>>;
        delete: (c: string, id: DatabaseId) => Promise<DatabaseResult<void>>;
        findById: (c: string, id: DatabaseId) => Promise<DatabaseResult<BaseEntity | null>>;
      };
      await tx.commit();
      await tx.commit(); // idempotent second commit
      await expect(scoped.insert("posts", { title: "x" })).rejects.toThrow(
        "TRANSACTION_ALREADY_COMMITTED",
      );
      await expect(scoped.update("posts", "1" as DatabaseId, { title: "y" })).rejects.toThrow(
        "TRANSACTION_ALREADY_COMMITTED",
      );
      await expect(scoped.delete("posts", "1" as DatabaseId)).rejects.toThrow(
        "TRANSACTION_ALREADY_COMMITTED",
      );
      await expect(scoped.findById("posts", "1" as DatabaseId)).rejects.toThrow(
        "TRANSACTION_ALREADY_COMMITTED",
      );
      expect(() => capturedAssertActive?.()).toThrow("TRANSACTION_ALREADY_COMMITTED");
      return { success: true, data: "done" };
    });

    expect(afterCommit).toEqual({ success: true, data: "done" });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(handleError).not.toHaveBeenCalled();

    let rollbackGuardTriggered = false;
    const afterRollback = await mod.execute(async (tx) => {
      const scoped = tx as typeof tx & {
        findById: (c: string, id: DatabaseId) => Promise<DatabaseResult<BaseEntity | null>>;
      };
      await expect(tx.rollback()).rejects.toThrow("ROLLBACK_TRANSACTION");
      try {
        await scoped.findById("posts", "1" as DatabaseId);
      } catch (err) {
        rollbackGuardTriggered = true;
        throw err;
      }
      return { success: true, data: "unreachable" };
    });
    expect(rollbackGuardTriggered).toBe(true);
    expect((afterRollback as { error?: { code?: string } }).error?.code).toBe(
      "TRANSACTION_ROLLED_BACK",
    );
  });

  it("deep-proxies domain modules and routes CRUD/findById with the txnHandle", async () => {
    const { core, crud, findById, domainCalls } = createMockCore();
    const txnHandle: SqlTxnHandle = { db: "tx-drizzle", sql: "tx-sql" };
    const mod = new SqlTransactionModule(core, {
      isReady: () => true,
      runInTransaction: async (_c, _opts, runBody) => runBody({ txnHandle }),
    });

    await mod.execute(async (tx) => {
      const scoped = tx as typeof tx & {
        insert: (c: string, d: Record<string, unknown>) => Promise<DatabaseResult<BaseEntity>>;
        findById: (c: string, id: DatabaseId) => Promise<DatabaseResult<BaseEntity | null>>;
        auth: { login: (email: string, opts?: Record<string, unknown>) => Promise<unknown> };
        content: {
          nested: { get: (id: string, opts?: Record<string, unknown>) => Promise<unknown> };
        };
        media: { listAll: (opts?: Record<string, unknown>) => Promise<unknown> };
        system: {
          save: (
            payload: Record<string, unknown>,
            opts?: Record<string, unknown>,
          ) => Promise<unknown>;
        };
        batch: { run: (ids: string[], opts?: Record<string, unknown>) => Promise<unknown> };
        collection: { lookupAt: (when: Date, opts?: Record<string, unknown>) => Promise<unknown> };
      };
      const when = new Date("2026-12-20T00:00:00.000Z");
      await scoped.insert("posts", { title: "hello" });
      await scoped.findById("posts", "p1" as DatabaseId);
      await scoped.auth.login("a@b.test");
      await scoped.content.nested.get("e1", { locale: "en" });
      await scoped.media.listAll();
      await scoped.system.save({ k: "v" });
      await scoped.batch.run(["1", "2"]);
      await scoped.collection.lookupAt(when);
      return { success: true, data: "ok" };
    });

    expect(crud.insert).toHaveBeenCalledWith(
      "posts",
      { title: "hello" },
      { transaction: txnHandle },
    );
    expect(findById).toHaveBeenCalledWith("posts", "p1", { transaction: txnHandle });
    expect(domainCalls.authLogin).toHaveBeenCalledWith("a@b.test", { transaction: txnHandle });
    expect(domainCalls.contentNestedGet).toHaveBeenCalledWith("e1", {
      locale: "en",
      transaction: txnHandle,
    });
    expect(domainCalls.mediaNoArgs).toHaveBeenCalledWith({ transaction: txnHandle });
    expect(domainCalls.systemSave).toHaveBeenCalledWith({ k: "v" }, { transaction: txnHandle });
    expect(domainCalls.batchRun).toHaveBeenCalledWith(["1", "2"], { transaction: txnHandle });
    expect(domainCalls.collectionLookup).toHaveBeenCalledWith(
      new Date("2026-12-20T00:00:00.000Z"),
      { transaction: txnHandle },
    );
  });

  it("retries PostgreSQL 40P01 and 40001 aborts with deterministic exponential backoff", async () => {
    vi.useFakeTimers();
    const { core, handleError } = createMockCore();
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: TimerHandler, ms?: number) => {
      if (typeof ms === "number") delays.push(ms);
      return realSetTimeout(cb, ms);
    }) as typeof setTimeout);

    const txSql = vi.fn(async () => []);
    let attempt = 0;
    const pgCore = {
      ...core,
      sql: txSql,
      currentTenantId: "tenant-1",
      setTenantContext: vi.fn(async () => undefined),
      db: {
        transaction: vi.fn(async (cb: (tx: unknown) => Promise<DatabaseResult<string>>) => {
          attempt += 1;
          if (attempt === 1) {
            throw Object.assign(new Error("deadlock"), { code: "40P01" });
          }
          if (attempt === 2) {
            throw new Error("wrapped", {
              cause: Object.assign(new Error("serialization"), { code: "40001" }),
            });
          }
          return cb({ session: { client: txSql } });
        }),
      },
    } as unknown as PostgresAdapterCore;

    const mod = new PostgresTransactionModule(pgCore);
    const pending = mod.execute(async () => ({ success: true, data: "recovered" }), {
      maxAttempts: 3,
    });
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toEqual({ success: true, data: "recovered" });
    expect(attempt).toBe(3);
    expect(delays).toEqual([8, 16]);
    expect(handleError).not.toHaveBeenCalled();
  });

  it("caps retries at 5 attempts and records exponential delays up to 64ms before failing", async () => {
    vi.useFakeTimers();
    const { core, handleError } = createMockCore();
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: TimerHandler, ms?: number) => {
      if (typeof ms === "number") delays.push(ms);
      return realSetTimeout(cb, ms);
    }) as typeof setTimeout);

    let attempts = 0;
    const pgCore = {
      ...core,
      sql: vi.fn(),
      currentTenantId: undefined,
      setTenantContext: vi.fn(),
      db: {
        transaction: vi.fn(async () => {
          attempts += 1;
          throw Object.assign(new Error("still deadlocked"), { code: "40P01" });
        }),
      },
    } as unknown as PostgresAdapterCore;

    const mod = new PostgresTransactionModule(pgCore);
    const pending = mod.execute(async () => ({ success: true, data: "never" }), {
      maxAttempts: 99,
    });
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(attempts).toBe(5);
    expect(delays).toEqual([8, 16, 32, 64]);
    expect(result.success).toBe(false);
    expect(handleError).toHaveBeenCalledWith(expect.any(Error), "TRANSACTION_FAILED");
  });
});
