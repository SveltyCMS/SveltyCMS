/**
 * @file tests/unit/databases/mariadb-version.test.ts
 * @description Fail-closed MariaDB banner parsing and connect-time version gating.
 *
 * ### Features:
 * - strips the `5.5.5-` MariaDB compatibility prefix
 * - requires a MariaDB marker, rejects Oracle MySQL/garbage banners
 * - falls back to the last numeric triple for vendor-prefixed banners
 * - rejects MariaDB below 11.4 and drives version-adaptive capabilities on connect
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import {
  AdapterCore,
  isSupportedMariaDbVersion,
  parseMariaDbBanner,
} from "@src/databases/mariadb/adapter-core";
import type { ConnectionPoolOptions } from "@src/databases/db-interface";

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
