/**
 * @file tests/unit/databases/prepared-statement-cache.test.ts
 * @description Boundary tests for the MariaDB prepared-statement cache budget.
 *
 * The MariaDB adapter must pass `maxPreparedStatements` (default 2000, env
 * `MARIADB_MAX_PREPARED`) to every mysql2 pool it creates so Drizzle's dynamic
 * collection tables do not exhaust mysql2's 100-statement default. These tests
 * mock `mysql.createPool` and pin the config passed by the adapter rather than
 * reaching into mysql2 internals.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { MariaDBAdapter } from "@src/databases/mariadb/mariadb-adapter";

const ORIGINAL_MAX_PREPARED = process.env.MARIADB_MAX_PREPARED;

afterEach(() => {
  vi.restoreAllMocks();
  if (ORIGINAL_MAX_PREPARED === undefined) delete process.env.MARIADB_MAX_PREPARED;
  else process.env.MARIADB_MAX_PREPARED = ORIGINAL_MAX_PREPARED;
});

function createFakePool(): Record<string, unknown> {
  const pool: Record<string, unknown> = {};
  pool.query = vi.fn().mockRejectedValue(new Error("no database"));
  pool.end = vi.fn().mockResolvedValue(undefined);
  pool.on = vi.fn(() => pool);
  return pool;
}

describe("MariaDB prepared-statement pool budget", () => {
  it("passes maxPreparedStatements on the connect pool, default 2000 and env-tunable", async () => {
    const captured: Array<Record<string, unknown>> = [];
    vi.spyOn(mysql, "createPool").mockImplementation((config) => {
      captured.push(config as unknown as Record<string, unknown>);
      return createFakePool() as unknown as mysql.Pool;
    });

    for (const [envValue, expected] of [
      [undefined, 2000],
      ["321", 321],
    ] as const) {
      if (envValue === undefined) delete process.env.MARIADB_MAX_PREPARED;
      else process.env.MARIADB_MAX_PREPARED = envValue;

      const adapter = new MariaDBAdapter();
      await adapter.connect("mysql://test:test@127.0.0.1:3306/test");

      const config = captured.at(-1);
      expect(config?.maxPreparedStatements, String(envValue)).toBe(expected);
    }
  });

  it("passes maxPreparedStatements to dedicated tenant pools for URI and object configs", async () => {
    delete process.env.MARIADB_MAX_PREPARED;
    const captured: Array<Record<string, unknown>> = [];
    vi.spyOn(mysql, "createPool").mockImplementation((config) => {
      captured.push(config as unknown as Record<string, unknown>);
      return createFakePool() as unknown as mysql.Pool;
    });

    const adapter = new MariaDBAdapter();
    try {
      adapter.setTenantPool("tenant-uri", "mysql://test:test@127.0.0.1:3306/tenant_a");
      adapter.setTenantPool("tenant-object", {
        host: "127.0.0.1",
        user: "test",
        password: "test",
        database: "tenant_b",
      });

      expect(captured).toHaveLength(2);
      for (const config of captured) {
        expect(config.maxPreparedStatements).toBe(2000);
      }
    } finally {
      await adapter.closeAllTenantPools();
    }
  });
});
