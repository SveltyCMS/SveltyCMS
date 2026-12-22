/**
 * @file tests/unit/databases/mariadb-runtime-reset.test.ts
 * @description Capability probes and version-derived flags reset on disconnect/failure.
 *
 * ### Features:
 * - disconnect clears `_jsonPathParamsSupported`, `_ciCollation`, `_dynamicSortIndexes`,
 *   version fields, `_updateReturningSupported`, and `capabilities.supportsReturning`
 * - a failed connect leaves `_db` null and resets the same state
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { AdapterCore } from "@src/databases/mariadb/adapter-core";
import type { ConnectionPoolOptions } from "@src/databases/db-interface";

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
