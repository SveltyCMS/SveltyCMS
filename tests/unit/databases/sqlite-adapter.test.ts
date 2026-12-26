/**
 * @file tests/unit/databases/sqlite-adapter.test.ts
 * @description Unit tests for the SQLite adapter: core statement-cache coverage, lifecycle,
 * JSON path helpers, statement cache LRU bounds, version floor enforcement, and WAL truncation.
 *
 * Features:
 * - Statement-cache cleanup and dynamic table indexes
 * - Adapter lifecycle and version-floor enforcement
 * - JSON path compilation and JSON field handling
 * - Statement cache LRU bounds and eviction
 * - WAL truncate behavior against a real SQLite file
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi, afterAll, beforeAll } from "vitest";
import { getTableConfig, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import {
  type SQLiteClient,
  type SQLiteStatement,
  isSqliteWriteStatement,
  type SQLiteConfig,
} from "@src/databases/sqlite/adapter-core";
import { buildSqliteJsonPath } from "@src/databases/sqlite/json-path";
import { FastLRU } from "@utils/native-utils";
import type { DatabaseResult } from "@src/databases/db-interface";

describe("sqlite-adapter-core-coverage", () => {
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
          makeStatement(() =>
            sqlText.includes("sqlite_version()") ? { ver: "3.51.0" } : undefined,
          ),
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
});

describe("sqlite-adapter-lifecycle", () => {
  function createStatement(handler: (sqlText: string) => unknown): SQLiteStatement {
    return {
      all: () => [],
      get: () => handler("get"),
      run: () => ({ changes: 0 }),
    };
  }

  describe("SQLite health probe", () => {
    it("runs only SELECT 1 and never re-applies PRAGMAs", async () => {
      const execCalls: string[] = [];
      const queryCalls: string[] = [];
      const client: SQLiteClient = {
        prepare: () => createStatement(() => ({ 1: 1 })),
        query: (sqlText: string) => {
          queryCalls.push(sqlText);
          const stmt = createStatement(() =>
            sqlText === "PRAGMA quick_check" ? { quick_check: "ok" } : { 1: 1 },
          );
          return stmt;
        },
        exec: (cmd: string) => {
          execCalls.push(cmd);
        },
        close: vi.fn(),
      };
      const adapter = new SQLiteAdapter();
      (adapter as unknown as { _sqlite: SQLiteClient })._sqlite = client;

      const health = await adapter.getConnectionHealth();

      expect(health.success).toBe(true);
      if (!health.success) throw new Error(`expected healthy result: ${health.message}`);
      expect(health.data.healthy).toBe(true);
      expect(execCalls).toEqual([]);
      expect(queryCalls).toEqual(["SELECT 1"]);

      const deep = await adapter.getConnectionHealth({ deep: true });
      expect(deep.success).toBe(true);
      expect(execCalls).toEqual([]);
      expect(queryCalls).toEqual(["SELECT 1", "SELECT 1", "PRAGMA quick_check"]);
    });

    it("fails the deep check when quick_check is not ok", async () => {
      const client: SQLiteClient = {
        prepare: (sqlText: string) =>
          createStatement(() =>
            sqlText === "PRAGMA quick_check" ? { quick_check: "corrupt" } : {},
          ),
        exec: vi.fn(),
        close: vi.fn(),
      };
      const adapter = new SQLiteAdapter();
      (adapter as unknown as { _sqlite: SQLiteClient })._sqlite = client;

      const deep = await adapter.getConnectionHealth({ deep: true });

      expect(deep.success).toBe(false);
      if (deep.success) throw new Error("expected deep health failure");
      expect(deep.message).toMatch(/quick_check failed: corrupt/);
    });
  });

  describe("SQLite disconnect stats", () => {
    function createDisconnectHarness(options: {
      dbPath: string | null;
      config: string | { connectionString?: string; readonly?: boolean };
      failOptimize?: boolean;
    }): {
      adapter: SQLiteAdapter;
      calls: string[];
      closeSpy: ReturnType<typeof vi.fn>;
    } {
      const calls: string[] = [];
      const closeSpy = vi.fn(() => {
        calls.push("close");
      });
      const client: SQLiteClient = {
        prepare: () => createStatement(() => undefined),
        exec: (cmd: string) => {
          calls.push(`exec:${cmd}`);
          if (options.failOptimize && cmd === "PRAGMA optimize") {
            throw new Error("optimize failed");
          }
        },
        close: closeSpy,
      };
      const adapter = new SQLiteAdapter();
      const internals = adapter as unknown as {
        _sqlite: SQLiteClient | null;
        _resolvedDbPath: string | null;
        config: string | { connectionString?: string; readonly?: boolean };
      };
      internals._sqlite = client;
      internals._resolvedDbPath = options.dbPath;
      internals.config = options.config;
      return { adapter, calls, closeSpy };
    }

    it("runs analysis_limit + optimize before close on a writable file", async () => {
      const { adapter, calls, closeSpy } = createDisconnectHarness({
        dbPath: "config/test-database/sqlite-lifecycle.sqlite",
        config: "config/test-database/sqlite-lifecycle.sqlite",
      });

      const result = await adapter.disconnect();

      expect(result.success).toBe(true);
      expect(calls).toEqual(["exec:PRAGMA analysis_limit=400", "exec:PRAGMA optimize", "close"]);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it("skips optimize for :memory: and readonly connections", async () => {
      for (const harnessOptions of [
        { dbPath: ":memory:", config: ":memory:" },
        {
          dbPath: "config/test-database/sqlite-lifecycle-readonly.sqlite",
          config: {
            connectionString: "config/test-database/sqlite-lifecycle-readonly.sqlite",
            readonly: true,
          },
        },
      ]) {
        const { adapter, calls } = createDisconnectHarness(harnessOptions);
        const result = await adapter.disconnect();
        expect(result.success).toBe(true);
        expect(calls).toEqual(["close"]);
      }
    });

    it("does not leak an optimize failure and still closes the driver", async () => {
      const { adapter, calls, closeSpy } = createDisconnectHarness({
        dbPath: "config/test-database/sqlite-lifecycle-fail.sqlite",
        config: "config/test-database/sqlite-lifecycle-fail.sqlite",
        failOptimize: true,
      });

      const result = await adapter.disconnect();

      expect(result.success).toBe(true);
      expect(calls).toEqual(["exec:PRAGMA analysis_limit=400", "exec:PRAGMA optimize", "close"]);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("SQLite clearDatabase foreign-key pragma", () => {
    it("restores foreign_keys=ON when dropping/deleting throws", async () => {
      const execCalls: string[] = [];
      const client: SQLiteClient = {
        prepare: () => ({
          all: () => [{ name: "collection_posts" }],
          get: () => undefined,
          run: () => ({ changes: 0 }),
        }),
        exec: (cmd: string) => {
          execCalls.push(cmd);
          if (cmd.startsWith("DROP TABLE")) throw new Error("drop failed");
        },
        close: vi.fn(),
      };
      const adapter = new SQLiteAdapter();
      const internals = adapter as unknown as {
        _sqlite: SQLiteClient | null;
        connected: boolean;
      };
      internals._sqlite = client;
      internals.connected = true;

      const result = await adapter.clearDatabase();

      expect(result.success).toBe(false);
      expect(execCalls).toEqual([
        "PRAGMA foreign_keys = OFF;",
        'DROP TABLE IF EXISTS "collection_posts"',
        "PRAGMA foreign_keys = ON;",
      ]);
    });
  });

  describe("isSqliteWriteStatement", () => {
    it("classifies CTE DML, pragmas and maintenance commands as writes", () => {
      const writes = [
        "INSERT INTO t VALUES (1)",
        "UPDATE t SET a = 1",
        "DELETE FROM t",
        "REPLACE INTO t VALUES (1)",
        "CREATE TABLE t (a)",
        "DROP TABLE t",
        "ALTER TABLE t ADD COLUMN b",
        "PRAGMA table_info(t)",
        "VACUUM",
        "ANALYZE",
        "REINDEX",
        "BEGIN IMMEDIATE",
        "COMMIT",
        "ROLLBACK",
        "SAVEPOINT s",
        "RELEASE s",
        "WITH cte AS (SELECT 1) INSERT INTO t SELECT * FROM cte",
        "with recursive cte(x) as (select 1) update t set a = 1",
        "WITH cte AS (SELECT 1) DELETE FROM t WHERE a IN (SELECT x FROM cte)",
        "WITH cte AS (SELECT 1) REPLACE INTO t SELECT * FROM cte",
      ];
      for (const sqlText of writes) {
        expect(isSqliteWriteStatement(sqlText), sqlText).toBe(true);
      }
    });

    it("keeps read-only SELECTs and read CTEs off the write path", () => {
      const reads = [
        "SELECT 1",
        "select * from content_nodes",
        "WITH cte AS (SELECT 1) SELECT * FROM cte",
        "EXPLAIN SELECT * FROM t",
      ];
      for (const sqlText of reads) {
        expect(isSqliteWriteStatement(sqlText), sqlText).toBe(false);
      }
    });
  });
});

describe("sqlite-json-path", () => {
  describe("buildSqliteJsonPath", () => {
    it("returns the plain member path for identifier keys", () => {
      expect(buildSqliteJsonPath("title")).toBe("$.title");
      expect(buildSqliteJsonPath("_id")).toBe("$._id");
      expect(buildSqliteJsonPath("field1")).toBe("$.field1");
      expect(buildSqliteJsonPath("UPPER_2")).toBe("$.UPPER_2");
    });

    it("quotes keys containing a dot so they stay top-level", () => {
      expect(buildSqliteJsonPath("seo.title")).toBe('$."seo.title"');
      expect(buildSqliteJsonPath(".leading")).toBe('$.".leading"');
      expect(buildSqliteJsonPath("trailing.")).toBe('$."trailing."');
    });

    it("quotes keys containing array brackets", () => {
      expect(buildSqliteJsonPath("tags[0]")).toBe('$."tags[0]"');
      expect(buildSqliteJsonPath("[#]")).toBe('$."[#]"');
    });

    it("quotes keys containing whitespace", () => {
      expect(buildSqliteJsonPath("first name")).toBe('$."first name"');
    });

    it("escapes double quotes inside a quoted label", () => {
      expect(buildSqliteJsonPath('say"hi')).toBe('$."say\\"hi"');
      expect(buildSqliteJsonPath('"')).toBe('$."\\""');
    });

    it("escapes backslashes inside a quoted label", () => {
      expect(buildSqliteJsonPath("win\\path")).toBe('$."win\\\\path"');
      expect(buildSqliteJsonPath("\\")).toBe('$."\\\\"');
    });

    it("escapes a backslash that precedes a quote", () => {
      expect(buildSqliteJsonPath(String.raw`a\"b`)).toBe(String.raw`$."a\\\"b"`);
    });

    it("quotes unicode keys without altering the label", () => {
      expect(buildSqliteJsonPath("Grüße")).toBe('$."Grüße"');
      expect(buildSqliteJsonPath("ключ")).toBe('$."ключ"');
      expect(buildSqliteJsonPath("emoji😀")).toBe('$."emoji😀"');
    });

    it("never throws for arbitrary stored field names", () => {
      const keys = ["a.b", "tags[0]", 'say"hi', "win\\path", "Grüße", "$.injected", "a b"];

      for (const key of keys) {
        expect(() => buildSqliteJsonPath(key)).not.toThrow();
        expect(buildSqliteJsonPath(key).startsWith("$.")).toBe(true);
      }
    });
  });

  function compileJsonField(field: string): { sql: string; params: unknown[] } {
    const adapter = new SQLiteAdapter();
    const compiled = new SQLiteSyncDialect().sqlToQuery(adapter.getJsonField(field));
    return { sql: compiled.sql, params: [...compiled.params] };
  }

  describe("getJsonField escaping", () => {
    it("quotes each dotted segment and binds the path as a parameter", () => {
      const { sql, params } = compileJsonField("meta.lang");
      expect(sql).toBe("json_extract(data, ?)");
      expect(params).toEqual(['$."meta"."lang"']);
    });

    it("escapes double quotes in a field label", () => {
      expect(compileJsonField('say"hi').params).toEqual(['$."say\\"hi"']);
      expect(compileJsonField('meta.say"hi').params).toEqual(['$."meta"."say\\"hi"']);
    });

    it("escapes backslashes in a field label", () => {
      expect(compileJsonField("win\\path").params).toEqual(['$."win\\\\path"']);
      expect(compileJsonField("meta.win\\path").params).toEqual(['$."meta"."win\\\\path"']);
    });

    it("escapes a backslash that precedes a quote", () => {
      expect(compileJsonField(String.raw`a\"b`).params).toEqual([String.raw`$."a\\\"b"`]);
    });
  });
});

describe("sqlite-statement-cache-lru", () => {
  interface StubStatement {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number };
    values(...params: unknown[]): unknown[];
  }

  interface StubClient {
    prepare(sqlText: string): StubStatement;
  }

  /** Typed window onto the adapter internals under test. */
  interface StatementCacheInternals {
    _sqlite: StubClient | null;
    connections: Map<
      string,
      { sqlite: StubClient; db: unknown; statementCache: FastLRU<string, StubStatement> }
    >;
    getStatementCache(client: StubClient): FastLRU<string, StubStatement>;
    clearStatementCaches(): void;
    runInWorkerContext<T>(index: string, fn: () => T): T;
  }

  function createHarness(): {
    adapter: SQLiteAdapter;
    internals: StatementCacheInternals;
    prepared: string[];
  } {
    const prepared: string[] = [];
    const adapter = new SQLiteAdapter();
    const internals = adapter as unknown as StatementCacheInternals;
    internals._sqlite = {
      prepare(sqlText: string): StubStatement {
        prepared.push(sqlText);
        return {
          all: () => [],
          get: () => undefined,
          run: () => ({ changes: 0 }),
          values: () => [],
        };
      },
    };
    return { adapter, internals, prepared };
  }

  function cacheOf(internals: StatementCacheInternals): FastLRU<string, StubStatement> {
    if (!internals._sqlite) throw new Error("statement cache harness has no client");
    return internals.getStatementCache(internals._sqlite);
  }

  describe("SQLite prepared-statement cache (LRU admission)", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("is a FastLRU bounded at 1,000 entries", () => {
      const { internals } = createHarness();
      const cache = cacheOf(internals);
      expect(cache).toBeInstanceOf(FastLRU);
      expect(cache.max).toBe(1000);
    });

    it("keeps admitting statements at the cap and evicts the oldest", () => {
      const { adapter, internals, prepared } = createHarness();
      const cache = cacheOf(internals);

      for (let i = 0; i <= 1000; i++) {
        adapter.executePreparedStatement(`SELECT ${i}`, "all");
      }

      expect(prepared).toHaveLength(1001);
      expect(cache.size).toBe(1000);
      // The 1,001st statement replaced the first one instead of being dropped.
      expect(cache.has("SELECT 0")).toBe(false);
      expect(cache.has("SELECT 1")).toBe(true);
      expect(cache.has("SELECT 1000")).toBe(true);
    });

    it("re-gets a hot key without re-preparing it after the next insert", () => {
      const { adapter, internals, prepared } = createHarness();
      const cache = cacheOf(internals);

      for (let i = 0; i <= 1000; i++) {
        adapter.executePreparedStatement(`SELECT ${i}`, "all");
      }
      expect(prepared).toHaveLength(1001);

      // Refresh recency: this hit must not call prepare.
      adapter.executePreparedStatement("SELECT 500", "all");
      expect(prepared).toHaveLength(1001);

      // One more unique statement evicts the least-recently used (`SELECT 1`),
      // never the hot key.
      adapter.executePreparedStatement("SELECT 1001", "all");
      expect(prepared).toHaveLength(1002);
      expect(cache.has("SELECT 500")).toBe(true);
      expect(cache.has("SELECT 1")).toBe(false);

      // The hot key is still served from the cache (no re-prepare).
      adapter.executePreparedStatement("SELECT 500", "all");
      expect(prepared).toHaveLength(1002);
    });

    it("clearStatementCaches() empties the cache (DDL invalidation)", () => {
      const { adapter, internals } = createHarness();
      const cache = cacheOf(internals);

      adapter.executePreparedStatement("SELECT 1", "all");
      adapter.executePreparedStatement("SELECT 2", "all");
      expect(cache.size).toBe(2);

      internals.clearStatementCaches();
      expect(cache.size).toBe(0);
      expect(cache.has("SELECT 1")).toBe(false);
    });

    it("re-prepares after a clear so the statement is usable again", () => {
      const { adapter, internals, prepared } = createHarness();
      adapter.executePreparedStatement("SELECT 1", "all");
      internals.clearStatementCaches();
      adapter.executePreparedStatement("SELECT 1", "all");
      expect(prepared).toEqual(["SELECT 1", "SELECT 1"]);
    });

    it("keeps prepared statements per connection (primary vs worker)", () => {
      vi.stubEnv("TEST_MODE", "true");
      const { adapter, internals } = createHarness();
      const primaryPrepared: string[] = [];
      const workerPrepared: string[] = [];
      const primaryClient: StubClient = {
        prepare(sqlText: string): StubStatement {
          primaryPrepared.push(sqlText);
          return {
            all: () => ["primary"],
            get: () => undefined,
            run: () => ({ changes: 0 }),
            values: () => [],
          };
        },
      };
      const workerClient: StubClient = {
        prepare(sqlText: string): StubStatement {
          workerPrepared.push(sqlText);
          return {
            all: () => ["worker"],
            get: () => undefined,
            run: () => ({ changes: 0 }),
            values: () => [],
          };
        },
      };
      internals._sqlite = primaryClient;
      internals.connections.set("worker-1", {
        sqlite: workerClient,
        db: null,
        statementCache: new FastLRU<string, StubStatement>(1000),
      });

      expect(adapter.executePreparedStatement("SELECT 1", "all")).toEqual(["primary"]);
      const workerRows = internals.runInWorkerContext("worker-1", () =>
        adapter.executePreparedStatement("SELECT 1", "all"),
      );

      expect(workerRows).toEqual(["worker"]);
      expect(primaryPrepared).toEqual(["SELECT 1"]);
      expect(workerPrepared).toEqual(["SELECT 1"]);
      expect(internals.getStatementCache(primaryClient)).not.toBe(
        internals.getStatementCache(workerClient),
      );
    });
  });
});

describe("sqlite-version-floor", () => {
  interface DriverStub {
    sqlite: SQLiteClient;
    execCalls: string[];
    closeSpy: ReturnType<typeof vi.fn>;
  }

  interface AdapterInternals {
    createDriver(dbPath: string): Promise<{ sqlite: SQLiteClient; db: unknown }>;
    _sqlite: SQLiteClient | null;
    _db: unknown;
  }

  function createDriverStub(versionResult: () => unknown): DriverStub {
    const execCalls: string[] = [];
    const closeSpy = vi.fn();
    const stmt: SQLiteStatement = {
      all: () => [],
      get: () => versionResult(),
      run: () => ({ changes: 0 }),
    };
    const sqlite: SQLiteClient = {
      prepare: () => stmt,
      exec: (cmd: string) => {
        execCalls.push(cmd);
      },
      close: closeSpy,
    };
    return { sqlite, execCalls, closeSpy };
  }

  function attachDriver(adapter: SQLiteAdapter, driver: DriverStub): AdapterInternals {
    const internals = adapter as unknown as AdapterInternals;
    internals.createDriver = async () => ({ sqlite: driver.sqlite, db: {} });
    return internals;
  }

  function connectWithConfig(
    adapter: SQLiteAdapter,
    config: string | SQLiteConfig,
  ): Promise<DatabaseResult<void>> {
    return (
      adapter as unknown as {
        connect(c: string | SQLiteConfig): Promise<DatabaseResult<void>>;
      }
    ).connect(config);
  }

  function failureMessage(result: DatabaseResult<void>): string {
    if (result.success) throw new Error("expected connect to fail");
    return result.message;
  }

  describe("SQLite version floor (fail-closed)", () => {
    it("rejects an engine below 3.51, closes the driver and nulls the fields", async () => {
      const driver = createDriverStub(() => ({ ver: "3.50.4" }));
      const adapter = new SQLiteAdapter();
      const internals = attachDriver(adapter, driver);

      const result = await adapter.connect(":memory:");

      expect(result.success).toBe(false);
      expect(failureMessage(result)).toMatch(/Unsupported SQLite engine version \(3\.50\.4\)/);
      expect(driver.closeSpy).toHaveBeenCalledTimes(1);
      expect(driver.execCalls).toEqual([]);
      expect(internals._sqlite).toBeNull();
      expect(internals._db).toBeNull();
      expect(adapter.isConnected()).toBe(false);
    });

    it("fails closed when the version probe throws", async () => {
      const driver = createDriverStub(() => {
        throw new Error("probe exploded");
      });
      const adapter = new SQLiteAdapter();
      const internals = attachDriver(adapter, driver);

      const result = await adapter.connect(":memory:");

      expect(result.success).toBe(false);
      expect(failureMessage(result)).toMatch(
        /Unable to read SQLite engine version: probe exploded/,
      );
      expect(driver.closeSpy).toHaveBeenCalledTimes(1);
      expect(driver.execCalls).toEqual([]);
      expect(internals._sqlite).toBeNull();
      expect(internals._db).toBeNull();
    });

    it("fails closed when the driver exposes no version probe method", async () => {
      const closeSpy = vi.fn();
      const sqlite = { exec: vi.fn(), close: closeSpy } as unknown as SQLiteClient;
      const adapter = new SQLiteAdapter();
      const internals = adapter as unknown as AdapterInternals;
      internals.createDriver = async () => ({ sqlite, db: {} });

      const result = await adapter.connect(":memory:");

      expect(result.success).toBe(false);
      expect(failureMessage(result)).toMatch(/Unable to read SQLite engine version/);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(internals._sqlite).toBeNull();
      expect(internals._db).toBeNull();
    });

    const malformed: Array<[string, unknown]> = [
      ["missing row", undefined],
      ["empty version", { ver: "" }],
      ["whitespace version", { ver: "   " }],
      ["non-numeric version", { ver: "banana" }],
      ["single part version", { ver: "3" }],
      ["NaN minor", { ver: "3.abc" }],
      ["empty minor", { ver: "3." }],
      ["numeric (non-string) version", { ver: 351 }],
    ];

    for (const [label, row] of malformed) {
      it(`fails closed on ${label}`, async () => {
        const driver = createDriverStub(() => row);
        const adapter = new SQLiteAdapter();
        const internals = attachDriver(adapter, driver);

        const result = await adapter.connect(":memory:");

        expect(result.success).toBe(false);
        expect(failureMessage(result)).toMatch(/Unable to determine SQLite engine version/);
        expect(driver.closeSpy).toHaveBeenCalledTimes(1);
        expect(driver.execCalls).toEqual([]);
        expect(internals._sqlite).toBeNull();
        expect(internals._db).toBeNull();
      });
    }

    it("accepts 3.51.0 and orders page_size before journal_mode=WAL", async () => {
      const driver = createDriverStub(() => ({ ver: "3.51.0" }));
      const adapter = new SQLiteAdapter();
      const internals = attachDriver(adapter, driver);

      const result = await adapter.connect("config/test-database/sqlite-version-floor-file.sqlite");

      expect(result.success).toBe(true);
      expect(internals._sqlite).toBe(driver.sqlite);
      const pageIdx = driver.execCalls.indexOf("PRAGMA page_size=8192");
      const walIdx = driver.execCalls.indexOf("PRAGMA journal_mode=WAL");
      expect(pageIdx).toBeGreaterThanOrEqual(0);
      expect(walIdx).toBeGreaterThan(pageIdx);
      expect(driver.execCalls.filter((cmd) => cmd === "PRAGMA page_size=8192")).toHaveLength(1);
      expect(driver.execCalls.filter((cmd) => cmd === "PRAGMA journal_mode=WAL")).toHaveLength(1);
      expect(driver.closeSpy).not.toHaveBeenCalled();

      await adapter.disconnect();
      expect(driver.closeSpy).toHaveBeenCalledTimes(1);
    });

    it("skips page_size for :memory: and skips page_size + WAL for readonly", async () => {
      const configs: Array<[string, string | SQLiteConfig, { expectWal: boolean }]> = [
        ["memory", ":memory:", { expectWal: true }],
        [
          "readonly",
          {
            connectionString: "config/test-database/sqlite-version-floor-readonly.sqlite",
            readonly: true,
          },
          { expectWal: false },
        ],
      ];

      for (const [label, config, expected] of configs) {
        const driver = createDriverStub(() => ({ ver: "3.51.0" }));
        const adapter = new SQLiteAdapter();
        attachDriver(adapter, driver);

        const result = await connectWithConfig(adapter, config);

        expect(result.success, label).toBe(true);
        expect(driver.execCalls, label).not.toContain("PRAGMA page_size=8192");
        if (expected.expectWal) {
          expect(driver.execCalls, label).toContain("PRAGMA journal_mode=WAL");
        } else {
          expect(driver.execCalls, label).not.toContain("PRAGMA journal_mode=WAL");
        }
        expect(driver.execCalls, label).toContain("PRAGMA foreign_keys=ON");

        await adapter.disconnect();
      }
    });
  });
});

describe("sqlite-wal-truncate", () => {
  const DIR = "config/test-database";
  const DB_PATH = `${DIR}/sveltycms_wal_truncate.sqlite`;
  const SIDE_FILES = [`${DB_PATH}-wal`, `${DB_PATH}-shm`];

  describe("SQLite WAL truncation", () => {
    let db: any;

    beforeAll(async () => {
      mkdirSync(DIR, { recursive: true });
      for (const file of [DB_PATH, ...SIDE_FILES]) rmSync(file, { force: true });

      const { SQLiteAdapter } = await import("../../../src/databases/sqlite/sqlite-adapter");
      db = new SQLiteAdapter() as any;
      const result = await db.connect(DB_PATH);
      if (!result.success) throw new Error(result.message);

      db.prepareAndExecute(
        "CREATE TABLE IF NOT EXISTS wal_probe (id INTEGER PRIMARY KEY, v TEXT)",
        "run",
      );
    });

    afterAll(async () => {
      try {
        if (db?.isConnected?.()) await db.disconnect();
      } finally {
        for (const file of [DB_PATH, ...SIDE_FILES]) rmSync(file, { force: true });
      }
    });

    it("TRUNCATE empties a WAL that holds frames", () => {
      const payload = "x".repeat(512);
      for (let i = 0; i < 400; i++) {
        db.prepareAndExecute("INSERT INTO wal_probe (v) VALUES (?)", "run", `${i}-${payload}`);
      }

      const before = db.getWalSizeBytes();
      expect(
        before,
        "the WAL must hold frames before the checkpoint is meaningful",
      ).toBeGreaterThan(0);

      const result = db.runWalCheckpoint("TRUNCATE");
      const after = db.getWalSizeBytes();

      expect(result.success).toBe(true);
      expect(result.busy, "a lone connection cannot leave the WAL busy").toBe(false);
      expect(after, `TRUNCATE must reset the WAL (before ${before} B, after ${after} B)`).toBe(0);
    });
  });
});
