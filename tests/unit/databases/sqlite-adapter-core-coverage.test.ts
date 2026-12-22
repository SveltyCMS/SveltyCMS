/**
 * @file tests/unit/databases/sqlite-adapter-core-coverage.test.ts
 * @description Branch coverage for SQLite adapter-core internals: statement-cache
 * cleanup, dynamic table indexes, Drizzle insertMany fallback, busy-timeout
 * parsing, worker connections, health probes, pragma failures, readonly driver
 * creation, and node:sqlite proxy parameter serialization.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import type { SQLiteClient, SQLiteStatement } from "@src/databases/sqlite/adapter-core";

function makeStatement(handler: (sqlText: string) => unknown): SQLiteStatement {
  return {
    all: () => [],
    get: () => handler(""),
    run: () => ({ changes: 0 }),
  };
}

function makeVersionClient(version: unknown, execute?: (sqlText: string) => void): SQLiteClient {
  return {
    prepare: (sqlText: string) => ({
      all: () => [],
      get: () => (sqlText.includes("sqlite_version()") ? version : undefined),
      run: () => ({ changes: 0 }),
    }),
    exec: (sqlText: string) => execute?.(sqlText),
    close: vi.fn(),
  } as unknown as SQLiteClient;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("SQLite statement-cache cleanup and dynamic table indexes", () => {
  it("clears prepared caches for worker connections and tolerates a failing clear hook", () => {
    const adapter = new SQLiteAdapter();
    const internals = adapter as unknown as {
      _preparedStatementClients: Set<unknown>;
      _statementCaches: Map<unknown, Map<string, SQLiteStatement>>;
      connections: Map<string, unknown>;
      clearStatementCaches: () => void;
    };
    const throwingClient = {
      clearStatementCache: () => {
        throw new Error("clear failed");
      },
    };
    const workerClient = { clearStatementCache: vi.fn() };
    const workerCache = new Map<string, SQLiteStatement>([["SELECT 1", makeStatement(() => 1)]]);
    internals._preparedStatementClients.add(throwingClient);
    internals._statementCaches.set(workerClient, workerCache);
    internals.connections.set("worker-1", {
      sqlite: workerClient,
      db: null,
      statementCache: workerCache,
    });

    expect(() => internals.clearStatementCaches()).not.toThrow();
    expect(workerCache.size).toBe(0);
  });

  it("adds per-column indexes to dynamic table definitions", () => {
    const adapter = new SQLiteAdapter();
    const table = adapter.createDynamicTableDefinition(
      "dyn_cov_table",
      new Map([
        ["title", "text"],
        ["flag", "boolean"],
      ]),
    );
    const config = getTableConfig(table as never);

    expect(config.indexes.length).toBeGreaterThanOrEqual(5);
  });
});

describe("SQLite node:sqlite driver branches", () => {
  it("probes versions through query(), rejects huge versions, and tolerates pragma failures", async () => {
    const adapter = new SQLiteAdapter();
    const internals = adapter as unknown as {
      createDriver: (path: string) => Promise<{ sqlite: SQLiteClient; db: unknown }>;
    };
    const queryClient = {
      query: (sqlText: string) =>
        makeStatement(() => (sqlText.includes("sqlite_version()") ? { ver: "3.51.0" } : undefined)),
      exec: vi.fn(),
      close: vi.fn(),
    } as unknown as SQLiteClient;
    internals.createDriver = async () => ({ sqlite: queryClient, db: {} });

    const connected = await adapter.connect(":memory:");
    expect(connected.success).toBe(true);
    await adapter.disconnect();

    const hugeVersionAdapter = new SQLiteAdapter();
    const hugeInternals = hugeVersionAdapter as unknown as {
      createDriver: (path: string) => Promise<{ sqlite: SQLiteClient; db: unknown }>;
    };
    const hugeClient = makeVersionClient({ ver: `3.${"9".repeat(400)}` });
    hugeInternals.createDriver = async () => ({ sqlite: hugeClient, db: {} });
    const rejected = await hugeVersionAdapter.connect(":memory:");
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.message).toMatch(/Unable to determine SQLite engine version/);
    }

    const pragmaAdapter = new SQLiteAdapter();
    const pragmaInternals = pragmaAdapter as unknown as {
      createDriver: (path: string) => Promise<{ sqlite: SQLiteClient; db: unknown }>;
    };
    const throwingExec = vi.fn(() => {
      throw new Error("pragma blocked");
    });
    pragmaInternals.createDriver = async () => ({
      sqlite: makeVersionClient({ ver: "3.51.0" }, throwingExec),
      db: {},
    });
    const tolerated = await pragmaAdapter.connect(":memory:");
    expect(tolerated.success).toBe(true);
    expect(throwingExec).toHaveBeenCalled();
    await pragmaAdapter.disconnect();
  });

  it("parses a valid busy timeout override and silently closes a failing driver", () => {
    vi.stubEnv("SQLITE_BUSY_TIMEOUT", "2500");
    const adapter = new SQLiteAdapter();
    const internals = adapter as unknown as {
      resolveBusyTimeoutMs: () => number;
      closeDriverQuietly: (client: SQLiteClient) => void;
    };

    expect(internals.resolveBusyTimeoutMs()).toBe(2500);
    expect(() =>
      internals.closeDriverQuietly({
        close: () => {
          throw new Error("close failed");
        },
      } as unknown as SQLiteClient),
    ).not.toThrow();
  });

  it("opens a readonly database file and registers worker connections", async () => {
    const dir = "config/test-database";
    const file = `${dir}/sqlite-readonly-coverage.sqlite`;
    mkdirSync(dir, { recursive: true });
    rmSync(file, { force: true });
    writeFileSync(file, Buffer.alloc(0));
    const readonlyAdapter = new SQLiteAdapter();
    try {
      const result = await readonlyAdapter.connect({
        connectionString: file,
        readonly: true,
      } as never);
      expect(result.success).toBe(true);
      if (result.success) await readonlyAdapter.disconnect();
    } finally {
      rmSync(file, { force: true });
    }

    const workerAdapter = new SQLiteAdapter();
    const internals = workerAdapter as unknown as {
      config: string;
      createDriver: (path: string) => Promise<{ sqlite: SQLiteClient; db: unknown }>;
      connections: Map<string, unknown>;
      initWorkerConnection: (index: string) => Promise<void>;
    };
    internals.config = "config/test-database/sqlite-worker-coverage.sqlite";
    const workerClient = {
      exec: vi.fn(),
      prepare: vi.fn(),
      close: vi.fn(),
    } as unknown as SQLiteClient;
    internals.createDriver = async () => ({ sqlite: workerClient, db: {} });

    await internals.initWorkerConnection("w1");

    expect(internals.connections.has("w1")).toBe(true);
    expect(workerClient.exec).toHaveBeenCalled();
  });

  it("reports health for an exec-only client and rejects deep checks without a query method", async () => {
    const adapter = new SQLiteAdapter();
    const exec = vi.fn();
    (adapter as unknown as { _sqlite: SQLiteClient })._sqlite = {
      exec,
      close: vi.fn(),
    } as unknown as SQLiteClient;

    const health = await adapter.getConnectionHealth();
    expect(health.success).toBe(true);
    expect(exec).toHaveBeenCalledWith("SELECT 1");

    const deep = await adapter.getConnectionHealth({ deep: true });
    expect(deep.success).toBe(false);
    if (!deep.success) {
      expect(deep.message).toMatch(/PRAGMA quick_check unavailable/);
    }
  });
});

describe("SQLite real-driver Drizzle fallback and proxy serialization", () => {
  it("falls back to Drizzle insertMany and serializes proxy params for get()", async () => {
    const adapter = new SQLiteAdapter();
    const connected = await adapter.connect(":memory:");
    expect(connected.success).toBe(true);
    await adapter.createModel({
      _id: "driz_cov",
      name: "driz_cov",
      fields: [{ db_fieldName: "title", widget: { Name: "Input" } }],
    } as never);

    try {
      const internals = adapter as unknown as {
        executePreparedStatementWrite: (...args: unknown[]) => Promise<unknown>;
      };
      const rawFailure = vi.fn().mockRejectedValueOnce(new Error("raw path unavailable"));
      const original = internals.executePreparedStatementWrite;
      internals.executePreparedStatementWrite = rawFailure;

      const inserted = await adapter.crud.insertMany(
        "driz_cov",
        [{ _id: "driz-1", title: "Fallback" }] as never,
        { tenantId: "t1" as never },
      );
      expect(inserted.success).toBe(true);
      expect(rawFailure).toHaveBeenCalled();
      internals.executePreparedStatementWrite = original;

      const db = (
        adapter as unknown as {
          _db: { get: (query: unknown) => Promise<unknown> };
        }
      )._db;
      const { sql } = await import("drizzle-orm");
      const row = await db.get(
        sql`SELECT ${true} AS flag, ${new Date(0)} AS ts, ${new Uint8Array([1, 2])} AS bin, ${{ a: 1 }} AS obj`,
      );
      expect(Array.isArray(row)).toBe(true);
    } finally {
      await adapter.disconnect();
    }
  });
});
