/**
 * @file tests/unit/databases/pg-connection-hardening.test.ts
 * @description Unit tests for PostgreSQL connection hardening: fail-closed version floor,
 * centralized DATABASE_PREPARE parsing across primary, replica and tenant pools, and
 * dedicated-client repack maintenance.
 *
 * Features:
 * - Fail-closed when server_version_num probe throws or returns 0
 * - Reject PostgreSQL versions below 18.0 and prevent getVersion() backfill bypass
 * - DATABASE_PREPARE=false / 0 honored on URL, object, replica, and tenant pools
 * - repackTable runs statement_timeout reset only on a dedicated maintenance client
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { postgresMock } = vi.hoisted(() => ({ postgresMock: vi.fn() }));

vi.mock("postgres", () => ({ default: postgresMock }));
vi.mock("@src/databases/resilience-integration", () => ({
  createPostgresOnCloseHandler: vi.fn(() => () => {}),
}));

import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";
import { pgPrepareEnabled } from "@src/databases/postgresql/postgres-utils";
import { getPostgresTenantPool } from "@src/databases/postgresql/tenant-pool";
import type { TenantPoolManager } from "@src/databases/core/tenant-pool-manager";
import type postgres from "postgres";

type FakePostgresClient = ((
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<unknown[]>) & {
  unsafe: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  options: { parsers: Record<string, unknown>; serializers: Record<string, unknown> };
};

function makeFakeClient(probe: () => Promise<unknown[]>): FakePostgresClient {
  const tag = vi.fn(async (strings: TemplateStringsArray) => {
    const text = Array.isArray(strings) ? strings.join("") : String(strings);
    if (text.includes("server_version_num")) {
      return await probe();
    }
    return [];
  });
  return Object.assign(tag, {
    unsafe: vi.fn(async () => []),
    end: vi.fn(async () => {}),
    options: { parsers: {}, serializers: {} },
  }) as unknown as FakePostgresClient;
}

function failedMessage(result: { success: boolean; message?: string }): string {
  if (result.success) throw new Error("Expected a failure result");
  return result.message ?? "";
}

function asAdapterInternals(adapter: PostgreSQLAdapter): {
  sql: FakePostgresClient | null;
  connected: boolean;
  _serverVersionNum: number;
  _rawConnectionConfig?: { finalConnection: string; options: Record<string, unknown> };
} {
  return adapter as unknown as {
    sql: FakePostgresClient | null;
    connected: boolean;
    _serverVersionNum: number;
    _rawConnectionConfig?: { finalConnection: string; options: Record<string, unknown> };
  };
}

const ORIGINAL_PREPARE = process.env.DATABASE_PREPARE;
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
const ORIGINAL_POOLER_URL = process.env.DATABASE_POOLER_URL;

function restoreEnv(): void {
  if (ORIGINAL_PREPARE === undefined) delete process.env.DATABASE_PREPARE;
  else process.env.DATABASE_PREPARE = ORIGINAL_PREPARE;
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
  if (ORIGINAL_POOLER_URL === undefined) delete process.env.DATABASE_POOLER_URL;
  else process.env.DATABASE_POOLER_URL = ORIGINAL_POOLER_URL;
}

describe("PostgreSQL version floor fail-closed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.DATABASE_PREPARE;
    delete process.env.DATABASE_POOLER_URL;
  });

  afterEach(() => {
    restoreEnv();
  });

  it("rejects PostgreSQL versions below 18.0 and closes the pool", async () => {
    const client = makeFakeClient(async () => [{ version_num: 170000 }]);
    postgresMock.mockReturnValue(client);

    const adapter = new PostgreSQLAdapter();
    const result = await adapter.connect("postgres://user:pass@localhost:5432/cms", {
      skipSchemaBootstrap: true,
    });

    expect(result.success).toBe(false);
    expect(failedMessage(result)).toMatch(/Unsupported PostgreSQL version/i);
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(asAdapterInternals(adapter).sql).toBeNull();
    expect(adapter.isConnected()).toBe(false);
  });

  it("fails closed when the version probe throws", async () => {
    const client = makeFakeClient(async () => {
      throw new Error("permission denied for current_setting");
    });
    postgresMock.mockReturnValue(client);

    const adapter = new PostgreSQLAdapter();
    const result = await adapter.connect("postgres://user:pass@localhost:5432/cms", {
      skipSchemaBootstrap: true,
    });

    expect(result.success).toBe(false);
    expect(failedMessage(result)).toMatch(/unable to determine PostgreSQL version/i);
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(asAdapterInternals(adapter).sql).toBeNull();
    expect(adapter.isConnected()).toBe(false);
  });

  it("fails closed when the version probe returns zero", async () => {
    const client = makeFakeClient(async () => [{ version_num: 0 }]);
    postgresMock.mockReturnValue(client);

    const adapter = new PostgreSQLAdapter();
    const result = await adapter.connect("postgres://user:pass@localhost:5432/cms", {
      skipSchemaBootstrap: true,
    });

    expect(result.success).toBe(false);
    expect(failedMessage(result)).toMatch(/unable to determine PostgreSQL version/i);
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(asAdapterInternals(adapter).sql).toBeNull();
  });

  it("connects on PostgreSQL 19 and enables PG19 features", async () => {
    const client = makeFakeClient(async () => [{ version_num: 190000 }]);
    postgresMock.mockReturnValue(client);

    const adapter = new PostgreSQLAdapter();
    const result = await adapter.connect("postgres://user:pass@localhost:5432/cms", {
      skipSchemaBootstrap: true,
    });

    expect(result.success).toBe(true);
    expect(adapter.pgMajorVersion).toBe(19);
    expect(adapter.supportsPg19Features).toBe(true);
  });

  it("does not let getVersion() backfill bypass the version floor", async () => {
    const sql = vi.fn(async () => [{ version: "PostgreSQL 17.4 on x86_64-pc-linux-gnu" }]);
    const adapter = new PostgreSQLAdapter();
    const internals = asAdapterInternals(adapter);
    internals.sql = sql as unknown as FakePostgresClient;
    internals.connected = true;
    internals._serverVersionNum = 0;

    const result = await adapter.getVersion();

    expect(result.success).toBe(false);
    expect(failedMessage(result)).toMatch(/Unsupported PostgreSQL version/i);
    expect(internals._serverVersionNum).toBe(0);
  });
});

describe("PostgreSQL DATABASE_PREPARE resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.DATABASE_PREPARE;
    delete process.env.DATABASE_POOLER_URL;
  });

  afterEach(() => {
    restoreEnv();
  });

  it("honors DATABASE_PREPARE=false and 0 with explicit overrides", () => {
    expect(pgPrepareEnabled()).toBe(true);
    process.env.DATABASE_PREPARE = "false";
    expect(pgPrepareEnabled()).toBe(false);
    expect(pgPrepareEnabled(true)).toBe(true);
    process.env.DATABASE_PREPARE = "0";
    expect(pgPrepareEnabled()).toBe(false);
    expect(pgPrepareEnabled(false)).toBe(false);
    expect(pgPrepareEnabled("1")).toBe(true);
  });

  it("sets prepare:false on URL connect when DATABASE_PREPARE=false", async () => {
    process.env.DATABASE_PREPARE = "false";
    const client = makeFakeClient(async () => [{ version_num: 190000 }]);
    postgresMock.mockReturnValue(client);

    const adapter = new PostgreSQLAdapter();
    const result = await adapter.connect("postgres://user:pass@localhost:5432/cms", {
      skipSchemaBootstrap: true,
    });

    expect(result.success).toBe(true);
    expect(postgresMock).toHaveBeenCalledWith(
      "postgres://user:pass@localhost:5432/cms",
      expect.objectContaining({ prepare: false }),
    );
  });

  it("sets prepare:false on URL connect when DATABASE_PREPARE=0", async () => {
    process.env.DATABASE_PREPARE = "0";
    const client = makeFakeClient(async () => [{ version_num: 190000 }]);
    postgresMock.mockReturnValue(client);

    const adapter = new PostgreSQLAdapter();
    const result = await adapter.connect("postgres://user:pass@localhost:5432/cms", {
      skipSchemaBootstrap: true,
    });

    expect(result.success).toBe(true);
    expect(postgresMock).toHaveBeenCalledWith(
      "postgres://user:pass@localhost:5432/cms",
      expect.objectContaining({ prepare: false }),
    );
  });

  it("sets prepare:false on object-config connect (env or explicit false)", async () => {
    process.env.DATABASE_PREPARE = "false";
    const client = makeFakeClient(async () => [{ version_num: 190000 }]);
    postgresMock.mockReturnValue(client);
    const config = {
      host: "localhost",
      port: 5432,
      user: "user",
      password: "pass",
      database: "cms",
    };
    const connectWithOptions = (adapter: PostgreSQLAdapter) =>
      (
        adapter as unknown as {
          connect: (c: unknown, o: unknown) => Promise<{ success: boolean; message?: string }>;
        }
      ).connect.bind(adapter);

    const adapter = new PostgreSQLAdapter();
    const result = await connectWithOptions(adapter)(config, { skipSchemaBootstrap: true });

    expect(result.success).toBe(true);
    expect(postgresMock).toHaveBeenLastCalledWith("", expect.objectContaining({ prepare: false }));

    delete process.env.DATABASE_PREPARE;
    const second = new PostgreSQLAdapter();
    const explicit = await connectWithOptions(second)(config, { skipSchemaBootstrap: true });
    expect(explicit.success).toBe(true);
    expect(postgresMock).toHaveBeenLastCalledWith("", expect.objectContaining({ prepare: true }));
  });

  it("sets prepare:false on replica pools", () => {
    process.env.DATABASE_PREPARE = "false";
    const adapter = new PostgreSQLAdapter();
    (adapter as unknown as { configureReplicas: (urls: string[]) => void }).configureReplicas([
      "postgres://user:pass@replica-a:5432/cms",
    ]);

    expect(postgresMock).toHaveBeenCalledWith(
      "postgres://user:pass@replica-a:5432/cms",
      expect.objectContaining({ prepare: false }),
    );
  });

  it("sets prepare:false on tenant pools", () => {
    process.env.DATABASE_PREPARE = "false";
    process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/cms";
    const tenantPools = {
      acquire: vi.fn(() => undefined),
      evictOldestIdle: vi.fn(),
      set: vi.fn(),
    } as unknown as TenantPoolManager<ReturnType<typeof postgres>>;

    getPostgresTenantPool({ tenantPools }, "tenant-a");

    expect(postgresMock).toHaveBeenCalledWith(
      "postgres://user:pass@localhost:5432/cms",
      expect.objectContaining({ prepare: false }),
    );
  });
});

describe("PostgreSQL repackTable dedicated client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.DATABASE_PREPARE;
  });

  afterEach(() => {
    restoreEnv();
  });

  it("runs SET statement_timeout = 0 on a dedicated 1-conn client, never the pooled sql", async () => {
    const dedicated = makeFakeClient(async () => []);
    postgresMock.mockReturnValue(dedicated);
    const pooled = makeFakeClient(async () => []);

    const adapter = new PostgreSQLAdapter();
    const internals = asAdapterInternals(adapter);
    internals.sql = pooled;
    internals.connected = true;
    internals._serverVersionNum = 190000;
    internals._rawConnectionConfig = {
      finalConnection: "postgres://user:pass@localhost:5432/cms",
      options: { max: 8, onclose: () => {} },
    };

    const result = await adapter.repackTable("collection_Articles");

    expect(result.success).toBe(true);
    expect(postgresMock).toHaveBeenCalledWith(
      "postgres://user:pass@localhost:5432/cms",
      expect.objectContaining({ max: 1 }),
    );
    expect(dedicated.unsafe).toHaveBeenCalledWith("SET statement_timeout = 0");
    expect(dedicated.unsafe).toHaveBeenCalledWith(
      'REPACK (CONCURRENTLY, ANALYZE) "collection_Articles"',
    );
    expect(pooled.unsafe).not.toHaveBeenCalled();
    expect(dedicated.end).toHaveBeenCalledTimes(1);
  });

  it("never mutates statement_timeout on the pooled connection when no pool config is available", async () => {
    const pooled = makeFakeClient(async () => []);

    const adapter = new PostgreSQLAdapter();
    const internals = asAdapterInternals(adapter);
    internals.sql = pooled;
    internals.connected = true;
    internals._serverVersionNum = 190000;

    const result = await adapter.repackTable("collection_Articles");

    expect(result.success).toBe(true);
    expect(pooled.unsafe).toHaveBeenCalledWith(
      'REPACK (CONCURRENTLY, ANALYZE) "collection_Articles"',
    );
    expect(pooled.unsafe).not.toHaveBeenCalledWith("SET statement_timeout = 0");
  });
});
