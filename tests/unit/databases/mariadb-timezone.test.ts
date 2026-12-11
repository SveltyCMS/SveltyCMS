/**
 * @file tests/unit/databases/mariadb-timezone.test.ts
 * @description API-12 regression tests: the MariaDB boundary formatter must
 * label `DATETIME` wall-clock as UTC, the pool config must ask the driver to
 * parse/bind as UTC (`timezone: "Z"`), and every pooled session must be pinned
 * with `SET time_zone = '+00:00'`.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import mysql from "mysql2/promise";
import { isSqlTimestampString, sqlTimestampToIso } from "@src/databases/core/relational-utils";
import { MariaDBAdapter } from "@src/databases/mariadb/mariadb-adapter";
import { pinPoolSessionToUtc } from "@src/databases/mariadb/adapter-core";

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
