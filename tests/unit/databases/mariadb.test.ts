/**
 * @file tests/unit/databases/mariadb.test.ts
 * @description Unit tests for the MariaDB adapter surface: database clearing, collation
 * detection, FTS fallback, insert coalescing, monitoring, pool config, RETURNING, runtime
 * capability reset, schema sync, timezone handling, and version gating.
 *
 * Features:
 * - clearDatabase / monitoring / pool configuration
 * - Collation detection and case-insensitive behavior
 * - FTS adapter LIKE fallback coverage
 * - Insert coalescing gate and version-adaptive UPDATE ... RETURNING
 * - Runtime capability reset and schema-sync column checks
 * - UTC timestamp normalization/session pinning and version banner parsing
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { MariaDBAdapter } from "@src/databases/mariadb/mariadb-adapter";
import {
  isCaseInsensitiveCollation,
  AdapterCore,
  type MariaDbServerVersion,
  pinPoolSessionToUtc,
  isSupportedMariaDbVersion,
  parseMariaDbBanner,
} from "@src/databases/mariadb/adapter-core";
import { MariaDBFtsAdapter } from "@src/databases/mariadb/fts-adapter";
import { boolean, datetime, json, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import {
  registerTableSchema,
  isSqlTimestampString,
  sqlTimestampToIso,
} from "@src/databases/core/relational-utils";
import type {
  BaseEntity,
  BaseQueryOptions,
  ConnectionPoolOptions,
} from "@src/databases/db-interface";
import {
  provisionMariadbTable,
  type MariadbSchemaSyncContext,
} from "@src/databases/mariadb/schema-sync";
import type { SchemaData } from "@src/databases/core/schema-data";
import type { Table } from "drizzle-orm";

describe("mariadb-clear-database", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  interface FakeConnection {
    query: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  }

  function makePool(
    tables: string[],
    failOn?: string,
  ): {
    pool: { getConnection: ReturnType<typeof vi.fn>; query: ReturnType<typeof vi.fn> };
    events: string[];
  } {
    const events: string[] = [];
    const conn = {} as FakeConnection;
    conn.query = vi.fn(async (sqlText: string): Promise<unknown> => {
      events.push(sqlText);
      if (sqlText === "SHOW TABLES") {
        return [tables.map((name) => ({ [name]: name })), []];
      }
      if (failOn && sqlText === failOn) {
        throw new Error("DROP failed");
      }
      return [{ affectedRows: 0 }, []];
    });
    conn.release = vi.fn(() => {
      events.push("RELEASE");
    });
    const pool = {
      getConnection: vi.fn(async () => conn),
      query: vi.fn(async (): Promise<unknown> => [[], []]),
    };
    return { pool, events };
  }

  describe("MariaDB clearDatabase", () => {
    it("runs FK toggle and DDL on one pooled connection and restores in finally", async () => {
      const { pool, events } = makePool(["auth_users", "collection_posts", "bench_tmp"]);
      const adapter = new MariaDBAdapter();
      adapter.pool = pool as unknown as mysql.Pool;
      (adapter as unknown as { connected: boolean }).connected = true;

      const res = await adapter.clearDatabase();

      expect(res.success).toBe(true);
      expect(pool.getConnection).toHaveBeenCalledTimes(1);
      expect(pool.query).not.toHaveBeenCalled();
      expect(events).toEqual([
        "SHOW TABLES",
        "SET FOREIGN_KEY_CHECKS = 0",
        "TRUNCATE TABLE `auth_users`",
        "DROP TABLE IF EXISTS `collection_posts`",
        "DROP TABLE IF EXISTS `bench_tmp`",
        "SET FOREIGN_KEY_CHECKS = 1",
        "RELEASE",
      ]);
    });

    it("restores FOREIGN_KEY_CHECKS and releases the connection when DDL throws", async () => {
      const { pool, events } = makePool(
        ["auth_users", "collection_posts"],
        "DROP TABLE IF EXISTS `collection_posts`",
      );
      const adapter = new MariaDBAdapter();
      adapter.pool = pool as unknown as mysql.Pool;
      (adapter as unknown as { connected: boolean }).connected = true;

      const res = await adapter.clearDatabase();

      expect(res.success).toBe(false);
      expect(pool.getConnection).toHaveBeenCalledTimes(1);
      expect(pool.query).not.toHaveBeenCalled();
      expect(events).toEqual([
        "SHOW TABLES",
        "SET FOREIGN_KEY_CHECKS = 0",
        "TRUNCATE TABLE `auth_users`",
        "DROP TABLE IF EXISTS `collection_posts`",
        "SET FOREIGN_KEY_CHECKS = 1",
        "RELEASE",
      ]);
    });
  });
});

describe("mariadb-collation", () => {
  describe("isCaseInsensitiveCollation", () => {
    it("accepts the collations the fleet creates", () => {
      expect(isCaseInsensitiveCollation("utf8mb4_unicode_ci")).toBe(true);
      expect(isCaseInsensitiveCollation("utf8mb4_uca1400_ai_ci")).toBe(true);
      expect(isCaseInsensitiveCollation("utf8mb4_general_ci")).toBe(true);
    });

    it("rejects binary and case-sensitive collations", () => {
      expect(isCaseInsensitiveCollation("utf8mb4_bin")).toBe(false);
      expect(isCaseInsensitiveCollation("utf8mb4_0900_as_cs")).toBe(false);
      expect(isCaseInsensitiveCollation("utf8mb4_cs")).toBe(false);
    });

    it("fails safe on an empty or unknown name", () => {
      expect(isCaseInsensitiveCollation("")).toBe(false);
      expect(isCaseInsensitiveCollation("   ")).toBe(false);
    });
  });
});

describe("mariadb-fts-adapter-coverage", () => {
  describe("MariaDBFtsAdapter LIKE fallback", () => {
    it("falls back to LIKE when MATCH...AGAINST throws and returns items + total", async () => {
      const executedSql: string[] = [];
      const mockAdapter = {
        crud: {
          find: vi.fn(async (_collection: string, _filter: unknown, opts?: { sql?: string }) => {
            const sql = opts?.sql ?? "";
            executedSql.push(sql);
            // Simulate a missing FULLTEXT index: the MATCH path throws, the LIKE path succeeds.
            if (sql.includes("MATCH(")) {
              throw new Error("FULLTEXT index unavailable");
            }
            if (sql.includes("COUNT(*)")) {
              return { success: true, data: [{ total: "2" }] };
            }
            return {
              success: true,
              data: [
                { _id: "a", title: "Hello World" },
                { _id: "b", title: "Hello Again" },
              ],
            };
          }),
        },
      };

      const fts = new MariaDBFtsAdapter(mockAdapter as never);
      const res = await fts.search("posts", "hello", { columns: [{ name: "title" }] });

      expect(res.success).toBe(true);
      if (!res.success) throw new Error(res.message);
      expect(res.data.total).toBe(2);
      expect(res.data.items).toHaveLength(2);

      // The MATCH path attempted and threw, then the LIKE path produced the SQL.
      const matchQueries = executedSql.filter((q) => q.includes("MATCH("));
      const likeQueries = executedSql.filter((q) => q.includes("LIKE"));
      expect(matchQueries).toHaveLength(2);
      expect(likeQueries).toHaveLength(2);
      expect(likeQueries.some((q) => q.includes("COUNT(*)"))).toBe(true);
    });

    it("escapes LIKE wildcards and backslashes before SQL-literal quoting", async () => {
      const executedSql: string[] = [];
      const mockAdapter = {
        crud: {
          find: vi.fn(async (_collection: string, _filter: unknown, opts?: { sql?: string }) => {
            const sql = opts?.sql ?? "";
            executedSql.push(sql);
            if (sql.includes("MATCH(")) throw new Error("FULLTEXT index unavailable");
            if (sql.includes("COUNT(*)")) return { success: true, data: [{ total: "0" }] };
            return { success: true, data: [] };
          }),
        },
      };

      const fts = new MariaDBFtsAdapter(mockAdapter as never);
      await fts.search("posts", "a_b", { columns: [{ name: "title" }] });
      await fts.search("posts", "50%", { columns: [{ name: "title" }] });
      await fts.search("posts", "a\\b", { columns: [{ name: "title" }] });

      const likeSql = executedSql.filter((q) => q.includes("LIKE"));
      // LIKE metacharacters stay escaped through SQL-literal quoting: `a\_b`.
      expect(likeSql.some((q) => q.includes(String.raw`LIKE '%a\\_b%'`))).toBe(true);
      expect(likeSql.some((q) => q.includes(String.raw`LIKE '%50\\%%'`))).toBe(true);
      // A literal backslash is doubled for LIKE, then each backslash is doubled
      // again for the MySQL string literal (four backslashes on the wire).
      expect(likeSql.some((q) => q.includes(String.raw`LIKE '%a\\\\b%'`))).toBe(true);
    });
  });
});

describe("mariadb-insert-coalescer", () => {
  /** Real Drizzle def so getTableName/getColumn/synthesizeInsertRow see real metadata. */
  const postsTable = mysqlTable("test_posts", {
    _id: varchar("_id", { length: 36 }).primaryKey(),
    tenantId: varchar("tenantId", { length: 36 }),
    data: json("data"),
    status: varchar("status", { length: 32 }),
    slug: varchar("slug", { length: 200 }),
    isDeleted: boolean("isDeleted").default(false),
    createdAt: datetime("createdAt"),
    updatedAt: datetime("updatedAt"),
  });

  registerTableSchema(
    "posts",
    ["_id", "tenantId", "data", "status", "slug", "isDeleted", "createdAt", "updatedAt"],
    ["isDeleted"],
  );

  class ProbeAdapter extends AdapterCore {
    rawInsertManyBatch(
      table: unknown,
      collection: string,
      values: Record<string, any>[],
      options: BaseQueryOptions = {},
    ): Promise<BaseEntity[] | null> {
      return this.rawInsertManyReturning<BaseEntity>(table, collection, values, options);
    }

    get coalescingGate(): boolean {
      return this.insertCoalescingEnabled;
    }
  }

  interface MockPool {
    execute: ReturnType<typeof vi.fn>;
  }

  function makePool(): MockPool {
    return { execute: vi.fn(async () => []) };
  }

  const ORIGINAL_COALESCING = process.env.SVELTY_WRITE_COALESCING;

  afterEach(() => {
    if (ORIGINAL_COALESCING === undefined) delete process.env.SVELTY_WRITE_COALESCING;
    else process.env.SVELTY_WRITE_COALESCING = ORIGINAL_COALESCING;
  });

  describe("MariaDB insert coalescing (Option 3)", () => {
    it("gates on SVELTY_WRITE_COALESCING like the PostgreSQL lane", () => {
      const adapter = new ProbeAdapter();
      delete process.env.SVELTY_WRITE_COALESCING;
      expect(adapter.coalescingGate).toBe(true);
      process.env.SVELTY_WRITE_COALESCING = "1";
      expect(adapter.coalescingGate).toBe(true);
      process.env.SVELTY_WRITE_COALESCING = "0";
      expect(adapter.coalescingGate).toBe(false);
    });

    it("executes ONE multi-VALUES statement and maps synthesized rows in input order", async () => {
      const adapter = new ProbeAdapter();
      const pool = makePool();
      (adapter as unknown as { pool: MockPool }).pool = pool;

      const now = new Date("2026-10-09T10:00:00.000Z");
      const rows = await adapter.rawInsertManyBatch(postsTable, "posts", [
        {
          _id: "a",
          tenantId: "t1",
          data: { title: "First" },
          status: "draft",
          createdAt: now,
          updatedAt: now,
        },
        {
          _id: "b",
          tenantId: "t1",
          data: { title: "Second" },
          status: "published",
          slug: "second",
          createdAt: now,
          updatedAt: now,
        },
      ]);

      expect(pool.execute).toHaveBeenCalledTimes(1);
      const [sqlText, params] = pool.execute.mock.calls[0] as [string, unknown[]];
      // ONE statement, two tuples, no RETURNING (synthesis, not read-back).
      expect(sqlText).toMatch(/^INSERT INTO `test_posts` \([^)]*\) VALUES \([^)]*\), \([^)]*\)$/);
      expect(sqlText).not.toContain("RETURNING");
      // Row 1 lacks slug → binds DEFAULT (heterogeneous shapes share one statement).
      expect(sqlText).toContain("DEFAULT");
      // Objects bound as JSON text (parity with the single-row path), Date natively.
      expect(params).toContain('{"title":"First"}');
      expect(params).toContain('{"title":"Second"}');
      expect(params).toContain(now);
      // Boolean default coerced to the 0/1 the intBooleans contract requires.
      expect(params).toContain(0);
      // 8 columns × 2 rows minus the one DEFAULT literal.
      expect(params.length).toBe(15);

      // Input-order mapping: rows come back in submission order, date-normalized.
      expect(rows).toHaveLength(2);
      const out = rows as unknown as Record<string, any>[];
      expect(out[0]._id).toBe("a");
      expect(out[1]._id).toBe("b");
      expect(out[0].status).toBe("draft");
      expect(out[1].slug).toBe("second");
      expect(out[0].createdAt).toBe("2026-10-09T10:00:00.000Z");
      // data blob flattened onto the row root (mariaDoubleParseJson).
      expect(out[0].title).toBe("First");
      expect(out[1].title).toBe("Second");
    });

    it("declines with null when the statement fails so the coalescer replays per row", async () => {
      const adapter = new ProbeAdapter();
      const pool = makePool();
      (adapter as unknown as { pool: MockPool }).pool = pool;
      pool.execute.mockRejectedValueOnce(new Error("ER_NO_SUCH_TABLE"));

      const rows = await adapter.rawInsertManyBatch(postsTable, "posts", [
        { _id: "x", status: "draft" },
      ]);
      expect(rows).toBeNull();
    });

    it("declines inside a foreign transaction without a raw handle", async () => {
      const adapter = new ProbeAdapter();
      const pool = makePool();
      (adapter as unknown as { pool: MockPool }).pool = pool;

      const rows = await adapter.rawInsertManyBatch(
        postsTable,
        "posts",
        [{ _id: "x", status: "draft" }],
        { transaction: {} },
      );
      expect(rows).toBeNull();
      expect(pool.execute).not.toHaveBeenCalled();
    });

    it("returns [] for an empty batch without touching the pool", async () => {
      const adapter = new ProbeAdapter();
      const pool = makePool();
      (adapter as unknown as { pool: MockPool }).pool = pool;

      expect(await adapter.rawInsertManyBatch(postsTable, "posts", [])).toEqual([]);
      expect(pool.execute).not.toHaveBeenCalled();
    });

    it("insert() coalesces two concurrent inserts into one statement when the gate is open", async () => {
      process.env.SVELTY_WRITE_COALESCING = "1";
      const adapter = new ProbeAdapter();
      const pool = makePool();
      (adapter as unknown as { pool: MockPool }).pool = pool;
      (adapter as unknown as { connected: boolean }).connected = true;

      // RFC 9562 UUIDv7 — the enterprise _id contract validateEntryId enforces.
      const idA = "0190123456787abc8def0123456789aa";
      const idB = "0190123456787abc8def0123456789bb";
      const p1 = adapter.insert("entries", { _id: idA, title: "First", status: "draft" } as never);
      const p2 = adapter.insert("entries", {
        _id: idB,
        title: "Second",
        status: "published",
      } as never);
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(pool.execute).toHaveBeenCalledTimes(1);
      const [sqlText] = pool.execute.mock.calls[0] as [string, unknown[]];
      expect(sqlText).toContain("INSERT INTO `collection_entries`");
      expect(sqlText).not.toContain("RETURNING");

      expect(r1.success).toBe(true);
      expect(r2.success).toBe(true);
      if (!r1.success || !r2.success) return;
      const d1 = r1.data as unknown as Record<string, any>;
      const d2 = r2.data as unknown as Record<string, any>;
      expect(d1._id).toBe(idA);
      expect(d2._id).toBe(idB);
      expect(d1.title).toBe("First");
      expect(d2.title).toBe("Second");
    });
  });
});

describe("mariadb-monitoring", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("MariaDB monitoring.getConnectionPoolStats", () => {
    it("delegates to getConnectionPoolStats and reports fake pool counts", async () => {
      const fakePool = {
        config: { connectionLimit: 12 },
        _allConnections: [1, 2, 3, 4, 5],
        _freeConnections: [1, 2],
        _connectionQueue: [1],
      };
      const adapter = new MariaDBAdapter();
      adapter.pool = fakePool as unknown as mysql.Pool;
      (adapter as unknown as { connected: boolean }).connected = true;

      const res = await adapter.monitoring.getConnectionPoolStats?.();

      expect(res?.success).toBe(true);
      if (!res || !res.success) throw new Error("Expected pool stats");
      expect(res.data).toEqual({
        total: 12,
        active: 3,
        idle: 2,
        waiting: 1,
        avgConnectionTime: 0,
      });
    });

    it("returns the not-connected envelope when no pool exists", async () => {
      const adapter = new MariaDBAdapter();
      (adapter as unknown as { connected: boolean }).connected = true;
      const res = await adapter.monitoring.getConnectionPoolStats?.();
      expect(res?.success).toBe(false);
    });
  });
});

describe("mariadb-pool-config", () => {
  class ProbeAdapter extends AdapterCore {}

  function createFakePool(): {
    query: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  } {
    const pool = {
      query: vi.fn(async (sqlText: string): Promise<unknown> => {
        if (sqlText.includes("@@collation_server")) return [[{ coll: "utf8mb4_unicode_ci" }]];
        if (sqlText.includes("SELECT VERSION() AS ver;")) {
          throw new Error("multi-statement disabled");
        }
        if (sqlText.includes("SELECT VERSION() AS ver")) {
          return [[{ ver: "11.4.2-MariaDB-1:11.4.2+maria~ubu2204" }]];
        }
        return [[{ "1": 1 }]];
      }),
      end: vi.fn(async (): Promise<void> => undefined),
      on: vi.fn(() => pool),
    };
    return pool;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("MariaDB pool configuration", () => {
    it("TCP object-config connect sets maxPreparedStatements, timezone, charset, and timeouts", async () => {
      const fakePool = createFakePool();
      let captured: Record<string, unknown> | undefined;
      vi.spyOn(mysql, "createPool").mockImplementation((config) => {
        captured = config as unknown as Record<string, unknown>;
        return fakePool as unknown as mysql.Pool;
      });

      const adapter = new ProbeAdapter();
      const result = await adapter.connect({
        host: "192.0.2.10",
        port: 3307,
        user: "user",
        password: "pass",
        database: "db",
        max: 7,
      } as unknown as ConnectionPoolOptions);

      expect(result.success).toBe(true);
      expect(captured).toBeDefined();
      expect(captured?.host).toBe("192.0.2.10");
      expect(captured?.port).toBe(3307);
      expect(captured?.connectionLimit).toBe(7);
      expect(captured?.charset).toBe("utf8mb4_unicode_ci");
      expect(captured?.timezone).toBe("Z");
      expect(captured?.connectTimeout).toBe(30000);
      expect(captured?.maxIdle).toEqual(expect.any(Number));
      expect(captured?.idleTimeout).toBe(60000);
      expect(captured?.queueLimit).toBe(0);
      expect(captured?.waitForConnections).toBe(true);
      expect(captured?.enableKeepAlive).toBe(true);
      expect(captured?.keepAliveInitialDelay).toBe(0);
      expect(captured?.maxPreparedStatements).toEqual(expect.any(Number));
    });

    it("setTenantPool applies the shared tuning to object and URI configs", () => {
      const captured: Array<Record<string, unknown>> = [];
      vi.spyOn(mysql, "createPool").mockImplementation((config) => {
        captured.push(config as unknown as Record<string, unknown>);
        return createFakePool() as unknown as mysql.Pool;
      });

      const adapter = new ProbeAdapter();
      const expectedLimit = Number(process.env.TENANT_DB_POOL_SIZE || 10);

      adapter.setTenantPool("tenant-object", {
        host: "192.0.2.11",
        user: "user",
        password: "pass",
        database: "db",
        connectionLimit: 99,
      });
      adapter.setTenantPool("tenant-uri", "mysql://user:pass@192.0.2.12:3306/db");

      expect(captured).toHaveLength(2);
      for (const config of captured) {
        expect(config.charset).toBe("utf8mb4_unicode_ci");
        expect(config.timezone).toBe("Z");
        expect(config.connectTimeout).toBe(30000);
        expect(config.maxIdle).toEqual(expect.any(Number));
        expect(config.idleTimeout).toBe(60000);
        expect(config.queueLimit).toBe(0);
        expect(config.connectionLimit).toBe(expectedLimit);
        expect(config.waitForConnections).toBe(true);
        expect(config.maxPreparedStatements).toEqual(expect.any(Number));
      }
      expect(captured[0]?.host).toBe("192.0.2.11");
      expect(captured[1]?.uri).toBe("mysql://user:pass@192.0.2.12:3306/db");
    });
  });
});

describe("mariadb-returning", () => {
  const VALID_ID = "0190123456787abc8def0123456789aa";

  const probeTable = mysqlTable("raw_probe_table", {
    _id: varchar("_id", { length: 36 }).primaryKey(),
    status: varchar("status", { length: 32 }),
    updatedAt: datetime("updatedAt"),
  });
  registerTableSchema("raw_probe", ["_id", "status", "updatedAt"], []);

  class ProbeAdapter extends AdapterCore {
    rawInsertProbe(
      table: unknown,
      collection: string,
      values: Record<string, unknown>,
      options: BaseQueryOptions = {},
    ): Promise<BaseEntity | null> {
      return this.rawInsertReturning<BaseEntity>(table, collection, values, options);
    }
  }

  interface FakePool {
    query: ReturnType<typeof vi.fn>;
    execute: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  }

  function createFakePool(banner: string): FakePool {
    const pool = {} as FakePool;
    pool.query = vi.fn(async (sqlText: string): Promise<unknown> => {
      if (sqlText.includes("@@collation_server")) {
        return [[{ coll: "utf8mb4_unicode_ci" }]];
      }
      if (sqlText.includes("SELECT VERSION() AS ver;")) {
        throw new Error("multi-statement disabled");
      }
      if (sqlText.includes("SELECT VERSION() AS ver")) {
        return [[{ ver: banner }]];
      }
      return [[{ "1": 1 }]];
    });
    pool.execute = vi.fn(async (): Promise<unknown> => [[]]);
    pool.end = vi.fn(async (): Promise<void> => undefined);
    pool.on = vi.fn(() => pool);
    return pool;
  }

  async function connectWithBanner(banner: string): Promise<{
    adapter: ProbeAdapter;
    pool: FakePool;
  }> {
    const pool = createFakePool(banner);
    vi.spyOn(mysql, "createPool").mockImplementation(() => pool as unknown as mysql.Pool);
    const adapter = new ProbeAdapter();
    const result = await adapter.connect({
      host: "192.0.2.10",
      user: "test",
      password: "test",
      database: "test",
    } as unknown as ConnectionPoolOptions);
    expect(result.success).toBe(true);
    return { adapter, pool };
  }

  function mysqlError(
    message: string,
    errno: number,
    code: string,
  ): Error & {
    errno: number;
    code: string;
  } {
    return Object.assign(new Error(message), { errno, code });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("MariaDB version-adaptive UPDATE ... RETURNING", () => {
    it("13.0 uses a single UPDATE ... RETURNING * statement", async () => {
      const { adapter, pool } = await connectWithBanner("13.0.1-MariaDB");
      const row = {
        _id: VALID_ID,
        status: "published",
        updatedAt: "2026-12-01T00:00:00.000Z",
        data: "{}",
      };
      pool.execute.mockResolvedValueOnce([[row], []]);
      adapter.registerReadSchema("posts");

      const res = await adapter.update(
        "posts",
        VALID_ID as never,
        { status: "published" } as never,
      );

      expect(res.success).toBe(true);
      expect(pool.execute).toHaveBeenCalledTimes(1);
      const [sqlText] = pool.execute.mock.calls[0] as [string, unknown[]];
      expect(sqlText).toContain("UPDATE `collection_posts`");
      expect(sqlText).toContain("RETURNING *");
      expect((res as unknown as { data: Record<string, unknown> }).data.status).toBe("published");
    });

    it("12.3 uses UPDATE then rawFindById without RETURNING", async () => {
      const { adapter, pool } = await connectWithBanner("12.3.1-MariaDB");
      const row = {
        _id: VALID_ID,
        status: "published",
        updatedAt: "2026-12-01T00:00:00.000Z",
        data: "{}",
      };
      pool.execute.mockImplementation(async (sqlText: string): Promise<unknown> => {
        if (sqlText.startsWith("UPDATE")) return [{ affectedRows: 1 }, []];
        return [[row], []];
      });
      adapter.registerReadSchema("posts");

      const res = await adapter.update(
        "posts",
        VALID_ID as never,
        { status: "published" } as never,
      );

      expect(res.success).toBe(true);
      expect(pool.execute).toHaveBeenCalledTimes(2);
      const [updateSql] = pool.execute.mock.calls[0] as [string, unknown[]];
      const [selectSql] = pool.execute.mock.calls[1] as [string, unknown[]];
      expect(updateSql).toContain("UPDATE `collection_posts`");
      expect(updateSql).not.toContain("RETURNING");
      expect(selectSql).toContain("SELECT");
      expect((res as unknown as { data: Record<string, unknown> }).data.status).toBe("published");
    });

    it("overrides insertReturnsRows and wires rawInsertReturning to the transaction-aware executor", async () => {
      const { adapter, pool } = await connectWithBanner("11.4.2-MariaDB");
      expect(adapter.insertReturnsRows).toBe(true);

      const row = { _id: VALID_ID, status: "draft", updatedAt: "2026-12-01T00:00:00.000Z" };
      pool.execute.mockResolvedValueOnce([[row], []]);
      const inserted = await adapter.rawInsertProbe(probeTable, "raw_probe", {
        _id: VALID_ID,
        status: "draft",
      });
      expect(inserted?._id).toBe(VALID_ID);
      const [insertSql] = pool.execute.mock.calls[0] as [string, unknown[]];
      expect(insertSql).toContain("INSERT INTO `raw_probe_table`");
      expect(insertSql).toContain("RETURNING *");

      pool.execute.mockClear();
      pool.execute.mockResolvedValueOnce([{ affectedRows: 1 }, []]);
      const skipped = await adapter.rawInsertProbe(
        probeTable,
        "raw_probe",
        { _id: VALID_ID, status: "draft" },
        { skipReturning: true },
      );
      expect(skipped?._id).toBe(VALID_ID);
      const [skipSql] = pool.execute.mock.calls[0] as [string, unknown[]];
      expect(skipSql).not.toContain("RETURNING");

      pool.execute.mockClear();
      const declined = await adapter.rawInsertProbe(
        probeTable,
        "raw_probe",
        { _id: VALID_ID, status: "draft" },
        { transaction: {} } as unknown as BaseQueryOptions,
      );
      expect(declined).toBeNull();
      expect(pool.execute).not.toHaveBeenCalled();
    });

    it("constraint errors propagate and never downgrade capability flags", async () => {
      const { adapter, pool } = await connectWithBanner("13.0.1-MariaDB");
      adapter.registerReadSchema("auth_users");
      pool.execute.mockRejectedValueOnce(
        mysqlError("Duplicate entry for key 'PRIMARY'", 1062, "ER_DUP_ENTRY"),
      );

      const res = await adapter.upsert(
        "auth_users",
        { _id: VALID_ID } as never,
        { email: "user@example.com" } as never,
      );

      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error?.code).toBe("UPSERT_FAILED");
      }
      expect(pool.execute).toHaveBeenCalledTimes(1);
      expect(adapter.capabilities.supportsReturning).toBe(true);
      const internals = adapter as unknown as { _updateReturningSupported: boolean };
      expect(internals._updateReturningSupported).toBe(true);
    });

    it("atomicIncrement rethrows non-syntax failures instead of replaying UPDATE + SELECT", async () => {
      const { adapter, pool } = await connectWithBanner("12.3.1-MariaDB");
      adapter.registerReadSchema("posts");
      pool.execute.mockRejectedValueOnce(
        mysqlError(
          "Cannot add or update a child row: foreign key constraint fails",
          1452,
          "ER_NO_REFERENCED_ROW_2",
        ),
      );

      const res = await adapter.atomicIncrement("posts", VALID_ID as never, "views", 1);

      expect(res.success).toBe(false);
      expect(pool.execute).toHaveBeenCalledTimes(1);
    });

    it("classifies only syntax/parse errors as RETURNING-unsupported", () => {
      const classifier = (
        AdapterCore as unknown as {
          isMariaReturningUnsupportedError(err: unknown): boolean;
        }
      ).isMariaReturningUnsupportedError;
      expect(classifier(mysqlError("syntax error near RETURNING", 1064, "ER_PARSE_ERROR"))).toBe(
        true,
      );
      expect(classifier(mysqlError("Duplicate entry", 1062, "ER_DUP_ENTRY"))).toBe(false);
      expect(
        classifier(mysqlError("foreign key constraint fails", 1452, "ER_NO_REFERENCED_ROW_2")),
      ).toBe(false);
      expect(classifier(new Error("RETURNING is not supported"))).toBe(true);
    });
  });

  describe("MariaDB version-adaptive capabilities", () => {
    it("stores parsed major/minor fields for adaptive paths", async () => {
      const { adapter } = await connectWithBanner("12.3.1-MariaDB");
      const internals = adapter as unknown as { _serverVersion: MariaDbServerVersion | null };
      expect(internals._serverVersion).toEqual({ major: 12, minor: 3, patch: 1 });
    });
  });
});

describe("mariadb-runtime-reset", () => {
  class ProbeAdapter extends AdapterCore {}

  interface FakePool {
    query: ReturnType<typeof vi.fn>;
    execute: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  }

  function createPool(banner: string): FakePool {
    const pool = {} as FakePool;
    pool.query = vi.fn(async (sqlText: string): Promise<unknown> => {
      if (sqlText.includes("@@collation_server")) return [[{ coll: "utf8mb4_unicode_ci" }]];
      if (sqlText.includes("SELECT VERSION() AS ver;")) {
        throw new Error("multi-statement disabled");
      }
      if (sqlText.includes("SELECT VERSION() AS ver")) return [[{ ver: banner }]];
      return [[{ "1": 1 }]];
    });
    pool.execute = vi.fn(async (): Promise<unknown> => [[]]);
    pool.end = vi.fn(async (): Promise<void> => undefined);
    pool.on = vi.fn(() => pool);
    return pool;
  }

  interface ScenarioInternals {
    _db: unknown;
    _serverVersion: unknown;
    _updateReturningSupported: boolean;
    _jsonPathParamsSupported: boolean | null;
    _ciCollation: boolean;
    _dynamicSortIndexes: Map<string, string>;
    _rawPoolConfig: unknown;
  }

  function internalsOf(adapter: ProbeAdapter): ScenarioInternals {
    return adapter as unknown as ScenarioInternals;
  }

  async function connectWithBanner(banner: string): Promise<{
    adapter: ProbeAdapter;
    pool: FakePool;
    result: Awaited<ReturnType<ProbeAdapter["connect"]>>;
  }> {
    const pool = createPool(banner);
    vi.spyOn(mysql, "createPool").mockImplementation(() => pool as unknown as mysql.Pool);
    const adapter = new ProbeAdapter();
    const result = await adapter.connect({
      host: "192.0.2.10",
      user: "test",
      password: "test",
      database: "test",
    } as unknown as ConnectionPoolOptions);
    return { adapter, pool, result };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("MariaDB runtime capability reset", () => {
    it("disconnect resets probes, dynamic sort indexes, and version-derived flags", async () => {
      const { adapter, pool, result } = await connectWithBanner("13.0.1-MariaDB");
      expect(result.success).toBe(true);
      const internals = internalsOf(adapter);
      expect(adapter.capabilities.supportsReturning).toBe(true);

      internals._jsonPathParamsSupported = true;
      internals._ciCollation = false;
      internals._dynamicSortIndexes.set("posts\0views", "done");

      const disconnected = await adapter.disconnect();
      expect(disconnected.success).toBe(true);
      expect(pool.end).toHaveBeenCalledTimes(1);
      expect(adapter.pool).toBeNull();
      expect(internals._db).toBeNull();
      expect(internals._serverVersion).toBeNull();
      expect(internals._updateReturningSupported).toBe(false);
      expect(adapter.capabilities.supportsReturning).toBe(false);
      expect(internals._jsonPathParamsSupported).toBeNull();
      expect(internals._ciCollation).toBe(true);
      expect(internals._dynamicSortIndexes.size).toBe(0);
      expect(internals._rawPoolConfig).toBeNull();
    });

    it("connect failure leaves _db null and resets capability state", async () => {
      const { adapter, pool, result } = await connectWithBanner("8.0.36");
      expect(result.success).toBe(false);
      expect(pool.end).toHaveBeenCalledTimes(1);
      const internals = internalsOf(adapter);
      expect(adapter.pool).toBeNull();
      expect(internals._db).toBeNull();
      expect(internals._serverVersion).toBeNull();
      expect(internals._updateReturningSupported).toBe(false);
      expect(adapter.capabilities.supportsReturning).toBe(false);
      expect(internals._jsonPathParamsSupported).toBeNull();
      expect(internals._ciCollation).toBe(true);
      expect(internals._dynamicSortIndexes.size).toBe(0);
      expect(internals._rawPoolConfig).toBeNull();
    });
  });
});

describe("mariadb-schema-sync", () => {
  const TABLE_NAME = "collection_items";
  const BASE_COLUMNS = [
    "_id",
    "tenantId",
    "status",
    "isDeleted",
    "deletedAt",
    "deletedBy",
    "createdAt",
    "updatedAt",
    "data",
    "collection",
    "slug",
    "locale",
    "publishedAt",
  ];

  const itemsTable = mysqlTable(TABLE_NAME, {
    _id: varchar("_id", { length: 36 }).primaryKey(),
    data: json("data"),
  });

  interface RawCall {
    sqlText: string;
    params: unknown[];
  }

  function makeContext(initialColumns: string[]): {
    ctx: MariadbSchemaSyncContext;
    calls: RawCall[];
    columns: Set<string>;
  } {
    const calls: RawCall[] = [];
    const columns = new Set(initialColumns);

    const execute = async (sqlText: string, params: unknown[] = []): Promise<unknown[]> => {
      calls.push({ sqlText, params });
      if (sqlText.startsWith("SELECT COLUMN_NAME FROM information_schema.COLUMNS")) {
        const [tableName, columnName] = params;
        if (tableName === TABLE_NAME && columns.has(String(columnName))) {
          return [{ COLUMN_NAME: columnName }];
        }
        return [];
      }
      const addMatch = /^ALTER TABLE `[^`]+` ADD COLUMN `([^`]+)`/.exec(sqlText);
      if (addMatch) {
        columns.add(addMatch[1]);
      }
      return [];
    };

    const ctx: MariadbSchemaSyncContext = {
      getTable: () => itemsTable as unknown as Table,
      raw: { execute },
      provisionedTables: new Set<string>(),
      materializedColumns: new Map<string, Map<string, string>>(),
      tableRegistry: new Map<string, Table>(),
      wrap: async <T>(op: () => Promise<T>): Promise<{ success: true; data: T }> => ({
        success: true,
        data: await op(),
      }),
    };
    return { ctx, calls, columns };
  }

  const schemaData = {
    _id: "items",
    fields: [{ label: "foo_bar", db_fieldName: "foo_bar", type: "string", indexed: true }],
  } as unknown as SchemaData;

  describe("provisionMariadbTable column existence check", () => {
    it("adds foo_bar even when fooXbar exists (no LIKE wildcard match)", async () => {
      const { ctx, calls } = makeContext([...BASE_COLUMNS, "fooXbar"]);

      await provisionMariadbTable(ctx, schemaData);

      const probe = calls.find((c) =>
        c.sqlText.startsWith("SELECT COLUMN_NAME FROM information_schema.COLUMNS"),
      );
      expect(probe).toBeDefined();
      expect(probe?.sqlText).toContain("TABLE_SCHEMA = DATABASE()");
      expect(probe?.sqlText).toContain("TABLE_NAME = ?");
      expect(probe?.sqlText).toContain("COLUMN_NAME = ?");
      expect(probe?.sqlText).not.toContain("LIKE");
      expect(calls.some((c) => c.params[0] === TABLE_NAME && c.params[1] === "foo_bar")).toBe(true);
      expect(
        calls.some((c) =>
          c.sqlText.startsWith(`ALTER TABLE \`${TABLE_NAME}\` ADD COLUMN \`foo_bar\``),
        ),
      ).toBe(true);
    });

    it("skips ALTER TABLE when the exact foo_bar column already exists", async () => {
      const { ctx, calls } = makeContext([...BASE_COLUMNS, "foo_bar"]);

      await provisionMariadbTable(ctx, schemaData);

      expect(
        calls.some((c) =>
          c.sqlText.startsWith(`ALTER TABLE \`${TABLE_NAME}\` ADD COLUMN \`foo_bar\``),
        ),
      ).toBe(false);
    });
  });
});

describe("mariadb-timezone", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("API-12: sqlTimestampToIso", () => {
    it("normalises MariaDB/MySQL DATETIME wall-clock to strict UTC ISO", () => {
      expect(sqlTimestampToIso("2026-08-09 22:25:38")).toBe("2026-08-09T22:25:38.000Z");
      expect(sqlTimestampToIso("2026-08-09 22:25:38.4")).toBe("2026-08-09T22:25:38.400Z");
      expect(sqlTimestampToIso("2026-08-09 22:25:38.48")).toBe("2026-08-09T22:25:38.480Z");
      expect(sqlTimestampToIso("2026-08-09 22:25:38.488")).toBe("2026-08-09T22:25:38.488Z");
      // More than millisecond precision is truncated, never rounded.
      expect(sqlTimestampToIso("2026-08-09 22:25:38.4889")).toBe("2026-08-09T22:25:38.488Z");
    });

    it("does not reinterpret the wall-clock through the host time zone", () => {
      // A pure string transform: the same input yields the same output regardless
      // of the runner's TZ, so the label is never shifted by the local offset.
      expect(sqlTimestampToIso("2026-01-01 00:00:00")).toBe("2026-01-01T00:00:00.000Z");
      expect(sqlTimestampToIso("2026-12-31 23:59:59.999")).toBe("2026-12-31T23:59:59.999Z");
    });

    it("recognises only zone-less SQL timestamps", () => {
      expect(isSqlTimestampString("2026-08-09 22:25:38")).toBe(true);
      expect(isSqlTimestampString("2026-08-09 22:25:38.488")).toBe(true);
      expect(isSqlTimestampString("2026-08-09T22:25:38.488Z")).toBe(false);
      expect(isSqlTimestampString("2026-08-09 22:25:38+00:00")).toBe(false);
      expect(isSqlTimestampString("not-a-timestamp")).toBe(false);
    });
  });

  describe("API-12: MariaDB session UTC pinning", () => {
    it("registers a connection hook that runs SET time_zone = '+00:00'", () => {
      const query = vi.fn();
      const listeners: Array<(connection: unknown) => void> = [];
      const fakePool = {
        on: vi.fn((event: string, listener: (connection: unknown) => void) => {
          if (event === "connection") listeners.push(listener);
          return fakePool;
        }),
      } as unknown as mysql.Pool;

      pinPoolSessionToUtc(fakePool);

      expect(fakePool.on).toHaveBeenCalledWith("connection", expect.any(Function));
      expect(listeners).toHaveLength(1);

      listeners[0]({ query });
      expect(query).toHaveBeenCalledWith("SET time_zone = '+00:00'", expect.any(Function));
    });

    it("sets timezone: 'Z' on the pool config and pins the pool to UTC", async () => {
      let capturedConfig: Record<string, unknown> | undefined;
      const query = vi.fn();
      const listeners: Array<(connection: unknown) => void> = [];

      const fakePool = {
        query: vi.fn().mockRejectedValue(new Error("no database")),
        end: vi.fn().mockResolvedValue(undefined),
        on: vi.fn((event: string, listener: (connection: unknown) => void) => {
          if (event === "connection") listeners.push(listener);
          return fakePool;
        }),
      };

      vi.spyOn(mysql, "createPool").mockImplementation((config) => {
        capturedConfig = config as unknown as Record<string, unknown>;
        return fakePool as unknown as mysql.Pool;
      });

      const adapter = new MariaDBAdapter();
      // `connect` bails after the failed probe, but the pool is created and pinned
      // before the probe, which is exactly what this contract asserts.
      await adapter.connect({
        host: "127.0.0.1",
        user: "test",
        password: "test",
        database: "test",
      });

      expect(capturedConfig?.timezone).toBe("Z");
      expect(fakePool.on).toHaveBeenCalledWith("connection", expect.any(Function));

      listeners[0]({ query });
      expect(query).toHaveBeenCalledWith("SET time_zone = '+00:00'", expect.any(Function));
    });
  });
});

describe("mariadb-version", () => {
  class ProbeAdapter extends AdapterCore {}

  interface FakePool {
    query: ReturnType<typeof vi.fn>;
    execute: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  }

  function createVersionPool(banner: string): FakePool {
    const pool = {} as FakePool;
    pool.query = vi.fn(async (sqlText: string): Promise<unknown> => {
      if (sqlText.includes("@@collation_server")) {
        return [[{ coll: "utf8mb4_unicode_ci" }]];
      }
      if (sqlText.includes("SELECT VERSION() AS ver;")) {
        throw new Error("multi-statement disabled");
      }
      if (sqlText.includes("SELECT VERSION() AS ver")) {
        return [[{ ver: banner }]];
      }
      return [[{ "1": 1 }]];
    });
    pool.execute = vi.fn(async (): Promise<unknown> => [[]]);
    pool.end = vi.fn(async (): Promise<void> => undefined);
    pool.on = vi.fn(() => pool);
    return pool;
  }

  async function connectWithBanner(banner: string): Promise<{
    adapter: ProbeAdapter;
    result: Awaited<ReturnType<ProbeAdapter["connect"]>>;
    pool: FakePool;
  }> {
    const pool = createVersionPool(banner);
    vi.spyOn(mysql, "createPool").mockImplementation(() => pool as unknown as mysql.Pool);
    const adapter = new ProbeAdapter();
    const result = await adapter.connect({
      host: "192.0.2.10",
      user: "test",
      password: "test",
      database: "test",
    } as unknown as ConnectionPoolOptions);
    return { adapter, result, pool };
  }

  interface ProbeInternals {
    _db: unknown;
    _serverVersion: { major: number; minor: number; patch: number } | null;
    _updateReturningSupported: boolean;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("parseMariaDbBanner", () => {
    it("parses MariaDB banners with and without the 5.5.5- compatibility prefix", () => {
      expect(parseMariaDbBanner("11.4.2-MariaDB-1:11.4.2+maria~ubu2204")).toEqual({
        major: 11,
        minor: 4,
        patch: 2,
      });
      expect(parseMariaDbBanner("5.5.5-11.4.5-MariaDB-1:11.4.5+maria~ubu2204")).toEqual({
        major: 11,
        minor: 4,
        patch: 5,
      });
      expect(parseMariaDbBanner("12.3.1-MariaDB-log")).toEqual({ major: 12, minor: 3, patch: 1 });
      expect(parseMariaDbBanner("13.0.2-MariaDB-0+deb13u1")).toEqual({
        major: 13,
        minor: 0,
        patch: 2,
      });
    });

    it("falls back to the last numeric triple for weird vendor-prefixed banners", () => {
      expect(parseMariaDbBanner("  5.5.5-10.11.6-MariaDB-0ubuntu0.22.04.1  ")).toEqual({
        major: 10,
        minor: 11,
        patch: 6,
      });
      expect(parseMariaDbBanner("1:11.4.2-MariaDB-1:11.4.2")).toEqual({
        major: 11,
        minor: 4,
        patch: 2,
      });
      expect(parseMariaDbBanner("MariaDB-server-11.4.3-release")).toEqual({
        major: 11,
        minor: 4,
        patch: 3,
      });
      expect(parseMariaDbBanner("5.5.5-12.3.4-MariaDB")).toEqual({ major: 12, minor: 3, patch: 4 });
      expect(parseMariaDbBanner("1:11.4.2-MariaDB-0ubuntu0.22.04.1")).toEqual({
        major: 11,
        minor: 4,
        patch: 2,
      });
      expect(parseMariaDbBanner("5.5.5-12.3.4-MariaDB-0ubuntu0.24.04.1")).toEqual({
        major: 12,
        minor: 3,
        patch: 4,
      });
    });

    it("rejects Oracle MySQL, garbage, and MariaDB banners without a version triple", () => {
      expect(parseMariaDbBanner("8.0.36")).toBeNull();
      expect(parseMariaDbBanner("8.0.36-0ubuntu0.22.04.1")).toBeNull();
      expect(parseMariaDbBanner("5.7.44-log")).toBeNull();
      expect(parseMariaDbBanner("garbage")).toBeNull();
      expect(parseMariaDbBanner("")).toBeNull();
      expect(parseMariaDbBanner("   ")).toBeNull();
      expect(parseMariaDbBanner(null)).toBeNull();
      expect(parseMariaDbBanner(undefined)).toBeNull();
      expect(parseMariaDbBanner({})).toBeNull();
      expect(parseMariaDbBanner("MariaDB")).toBeNull();
    });

    it("enforces the 11.4 floor", () => {
      const supported = (banner: string): boolean => {
        const parsed = parseMariaDbBanner(banner);
        return parsed ? isSupportedMariaDbVersion(parsed) : false;
      };
      expect(supported("11.4.0-MariaDB")).toBe(true);
      expect(supported("11.4.2-MariaDB")).toBe(true);
      expect(supported("12.3.1-MariaDB")).toBe(true);
      expect(supported("13.0.1-MariaDB")).toBe(true);
      expect(supported("10.11.6-MariaDB")).toBe(false);
      expect(supported("11.3.9-MariaDB")).toBe(false);
      expect(supported("5.5.5-10.6.18-MariaDB")).toBe(false);
      expect(supported("5.5.5-0.0.0-MariaDB")).toBe(false);
      expect(supported("8.0.36")).toBe(false);
    });
  });

  describe("MariaDB connect-time version gate", () => {
    it("accepts 11.4 and 13.0 banners and stores parsed version fields", async () => {
      const old = await connectWithBanner("5.5.5-11.4.2-MariaDB-1:11.4.2+maria~ubu2204");
      expect(old.result.success).toBe(true);
      const oldInternals = old.adapter as unknown as ProbeInternals;
      expect(oldInternals._serverVersion).toEqual({ major: 11, minor: 4, patch: 2 });
      expect(oldInternals._updateReturningSupported).toBe(false);
      expect(old.adapter.capabilities.supportsReturning).toBe(false);
      vi.restoreAllMocks();

      const current = await connectWithBanner("13.0.1-MariaDB-1:13.0.1+maria~ubu2404");
      expect(current.result.success).toBe(true);
      const currentInternals = current.adapter as unknown as ProbeInternals;
      expect(currentInternals._serverVersion).toEqual({ major: 13, minor: 0, patch: 1 });
      expect(currentInternals._updateReturningSupported).toBe(true);
      expect(current.adapter.capabilities.supportsReturning).toBe(true);
    });

    it("fails closed for Oracle MySQL, garbage, and pre-11.4 MariaDB", async () => {
      for (const banner of ["8.0.36", "garbage", "11.3.2-MariaDB", "10.11.6-MariaDB"]) {
        const { adapter, result, pool } = await connectWithBanner(banner);
        expect(result.success, banner).toBe(false);
        if (result.success) throw new Error(`expected failure for ${banner}`);
        expect(result.message, banner).toContain("Unsupported MariaDB/MySQL server version");
        expect(adapter.pool).toBeNull();
        expect(pool.end).toHaveBeenCalledTimes(1);
        const internals = adapter as unknown as ProbeInternals;
        expect(internals._db, banner).toBeNull();
        expect(internals._serverVersion, banner).toBeNull();
        expect(internals._updateReturningSupported, banner).toBe(false);
        expect(adapter.capabilities.supportsReturning, banner).toBe(false);
        vi.restoreAllMocks();
      }
    });
  });
});
