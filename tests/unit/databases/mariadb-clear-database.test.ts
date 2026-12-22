/**
 * @file tests/unit/databases/mariadb-clear-database.test.ts
 * @description clearDatabase must pin one pooled connection for FOREIGN_KEY_CHECKS.
 *
 * ### Features:
 * - checks out one connection for SHOW TABLES, SET FOREIGN_KEY_CHECKS, and all DDL
 * - restores FOREIGN_KEY_CHECKS = 1 on the same connection in finally
 * - releases the connection exactly once even when DDL throws
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { MariaDBAdapter } from "@src/databases/mariadb/mariadb-adapter";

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
