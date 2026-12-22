/**
 * @file tests/unit/databases/mariadb-returning.test.ts
 * @description Version-adaptive RETURNING paths and error-classification contracts.
 *
 * ### Features:
 * - 13.0 servers use `UPDATE ... RETURNING *` (one round trip); 12.x read back via rawFindById
 * - `insertReturnsRows` is true on the 11.4+ floor and `rawInsertReturning` uses the tx-aware executor
 * - constraint errors surface as failures and never downgrade version-derived capabilities
 * - only syntax/parse rejections trigger the upsert / atomicIncrement fallback
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { AdapterCore, type MariaDbServerVersion } from "@src/databases/mariadb/adapter-core";
import { registerTableSchema } from "@src/databases/core/relational-utils";
import type {
  BaseEntity,
  BaseQueryOptions,
  ConnectionPoolOptions,
} from "@src/databases/db-interface";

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

    const res = await adapter.update("posts", VALID_ID as never, { status: "published" } as never);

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

    const res = await adapter.update("posts", VALID_ID as never, { status: "published" } as never);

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
