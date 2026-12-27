/**
 * @file tests/unit/databases/sql-adapter-core-routing-coverage.test.ts
 * @description Coverage for SQL adapter core tenant routing and execution
 * helpers without a live database: MariaDB `executeCompiled`, PostgreSQL
 * `executeCompiled`, `getDrizzle` (primary vs dedicated tenant pool cache),
 * and transaction-local `setTenantContext`.
 *
 * Features:
 * - Fake pool/client boundaries created from the real adapter prototypes
 * - Explicit tenantId selects the dedicated pool; absent tenant uses primary
 * - PostgreSQL getDrizzle caches the per-client Drizzle handle in `_readDbs`
 */

import { describe, expect, it, vi } from "vitest";
import type { BaseQueryOptions, DatabaseId } from "@src/databases/db-interface";
import { AdapterCore as MariaDbAdapterCore } from "@src/databases/mariadb/adapter-core";
import { PostgresAdapterCore } from "@src/databases/postgresql/adapter-core";

describe("MariaDB AdapterCore.executeCompiled tenant routing", () => {
  it("routes to the dedicated tenant pool for explicit tenantId and primary otherwise", async () => {
    const primaryExecute = vi.fn(async () => [[{ source: "primary" }]]);
    const tenantExecute = vi.fn(async () => [[{ source: "tenant" }]]);
    const core = Object.create(MariaDbAdapterCore.prototype) as unknown as {
      pool: { execute: typeof primaryExecute };
      _tenantPools: { get: (tenantId: string) => unknown };
      queueGate?: unknown;
      executeCompiled: (
        sqlText: string,
        params: readonly unknown[],
        options?: BaseQueryOptions,
      ) => Promise<unknown[]>;
    };
    core.pool = { execute: primaryExecute };
    core._tenantPools = {
      get: (tenantId: string) => (tenantId === "tenant-a" ? { execute: tenantExecute } : undefined),
    };

    const tenantRows = await core.executeCompiled("SELECT 1", [], {
      tenantId: "tenant-a" as DatabaseId,
    });
    expect(tenantRows).toEqual([{ source: "tenant" }]);
    expect(tenantExecute).toHaveBeenCalledWith("SELECT 1", []);

    const primaryRows = await core.executeCompiled("SELECT 2", []);
    expect(primaryRows).toEqual([{ source: "primary" }]);
    expect(primaryExecute).toHaveBeenCalledWith("SELECT 2", []);
  });
});

describe("PostgreSQL AdapterCore routing and helpers", () => {
  function makePostgresCore() {
    const primaryUnsafe = vi.fn(async () => [{ source: "primary" }]);
    const tenantUnsafe = vi.fn(async () => [{ source: "tenant" }]);
    const primarySql = { id: "pg-primary", unsafe: primaryUnsafe };
    const tenantPool = {
      id: "pg-tenant-a",
      unsafe: tenantUnsafe,
      options: { parsers: {}, serializers: {} },
    };
    const dbMarker = { marker: "primary-drizzle-db" };
    const core = Object.create(PostgresAdapterCore.prototype) as unknown as {
      sql: unknown;
      _db: unknown;
      allReplicaSqls: unknown[];
      replicaSqls: Map<string, unknown>;
      _tenantPools: { acquire: (tenantId: string) => unknown };
      _readDbs: WeakMap<object, unknown>;
      getSql: (mode?: "read" | "write", tenantId?: string | null) => unknown;
      getDrizzle: (mode?: "read" | "write", tenantId?: string | null) => unknown;
      executeCompiled: (
        sqlText: string,
        params: readonly unknown[],
        options?: BaseQueryOptions,
      ) => Promise<unknown[]>;
      setTenantContext: (tenantId: string | null, sql?: unknown) => Promise<void>;
    };
    core.sql = primarySql;
    core._db = dbMarker;
    core.allReplicaSqls = [];
    core.replicaSqls = new Map();
    core._readDbs = new WeakMap();
    core._tenantPools = {
      acquire: (tenantId: string) => (tenantId === "tenant-a" ? tenantPool : undefined),
    };
    return { core, primaryUnsafe, tenantUnsafe, tenantPool, dbMarker };
  }

  it("executeCompiled routes explicit tenantId via getSql and otherwise uses primary", async () => {
    const { core, primaryUnsafe, tenantUnsafe } = makePostgresCore();

    const primaryRows = await core.executeCompiled("SELECT 1", [], {});
    expect(primaryRows).toEqual([{ source: "primary" }]);
    expect(primaryUnsafe).toHaveBeenCalledWith("SELECT 1", [], { prepare: true });

    const tenantRows = await core.executeCompiled("SELECT 2", [], {
      tenantId: "tenant-a" as DatabaseId,
    });
    expect(tenantRows).toEqual([{ source: "tenant" }]);
    expect(tenantUnsafe).toHaveBeenCalledWith("SELECT 2", [], { prepare: true });
  });

  it("getDrizzle returns this.db for the primary pool and caches tenant Drizzle handles", () => {
    const { core, tenantPool, dbMarker } = makePostgresCore();

    expect(core.getDrizzle("write")).toBe(dbMarker);

    const tenantDb = core.getDrizzle("write", "tenant-a");
    expect(tenantDb).not.toBe(dbMarker);
    expect(core._readDbs.get(tenantPool as object)).toBe(tenantDb);
    expect(core.getDrizzle("write", "tenant-a")).toBe(tenantDb);
  });

  it("setTenantContext binds the transaction-local GUC only on an explicit sql handle", async () => {
    const { core } = makePostgresCore();
    const txSql = vi.fn(async () => []);

    await core.setTenantContext("tenant-a", txSql);
    await core.setTenantContext(null, txSql);

    expect(txSql).toHaveBeenCalledTimes(2);
    expect((txSql.mock.calls[0] as unknown[])[1]).toBe("tenant-a");
    expect((txSql.mock.calls[1] as unknown[])[1]).toBe("global");
  });
});
