/**
 * @file tests/unit/databases/sqlite-version-floor.test.ts
 * @description Fail-closed SQLite engine version floor during connect().
 *
 * The version probe must never be swallowed: an unreadable/empty/malformed
 * `sqlite_version()` answer or an engine below 3.51 rejects the connection,
 * closes the driver and leaves the adapter's `_sqlite`/`_db` unbound.
 *
 * ### Features:
 * - below-floor version rejects connect, closes and nulls the driver
 * - probe exceptions and missing probe methods fail closed
 * - empty/malformed/NaN version results fail closed
 * - supported 3.51+ connects and applies PRAGMA order deterministically
 * - page_size is skipped for `:memory:` and readonly connections
 */

import { describe, expect, it, vi } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import type {
  SQLiteClient,
  SQLiteConfig,
  SQLiteStatement,
} from "@src/databases/sqlite/adapter-core";
import type { DatabaseResult } from "@src/databases/db-interface";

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
    expect(failureMessage(result)).toMatch(/Unable to read SQLite engine version: probe exploded/);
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
