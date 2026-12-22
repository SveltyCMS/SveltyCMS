/**
 * @file tests/unit/databases/mariadb-monitoring.test.ts
 * @description The MariaDB monitoring facade delegates pool stats to the adapter method.
 *
 * ### Features:
 * - monitoring.getConnectionPoolStats returns the shared getConnectionPoolStats envelope
 * - reports total/active/idle/waiting from a fake mysql2 pool
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type mysql from "mysql2/promise";
import { MariaDBAdapter } from "@src/databases/mariadb/mariadb-adapter";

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
