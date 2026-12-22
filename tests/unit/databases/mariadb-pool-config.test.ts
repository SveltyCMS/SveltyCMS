/**
 * @file tests/unit/databases/mariadb-pool-config.test.ts
 * @description Pool hardening contracts for the primary and dedicated tenant pools.
 *
 * ### Features:
 * - TCP object-config branch carries maxPreparedStatements (regression)
 * - every pool uses utf8mb4_unicode_ci, timezone "Z", and the shared timeout/idle tuning
 * - setTenantPool inherits timezone, connectTimeout, maxIdle, idleTimeout, queueLimit
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { AdapterCore } from "@src/databases/mariadb/adapter-core";
import type { ConnectionPoolOptions } from "@src/databases/db-interface";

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
