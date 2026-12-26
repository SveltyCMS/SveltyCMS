/**
 * @file tests/unit/databases/ensure-full-initialization-shard-audit.test.ts
 * @description Unit tests for the test-mode audit SQLite file selection in
 * `ensureFullInitialization()` (src/databases/db.ts): parallel local test
 * shards get a per-shard audit database so they cannot clobber each other.
 *
 * Mocked boundaries: private config loading, adapter factory/boot, resilience
 * connection + pool pre-warm, tenant-guard wrappers, and non-DB boot services.
 * No live config file or real database is touched.
 *
 * ### Features:
 * - valid TEST_SHARD_ID selects integration_audit_<shard>.sqlite
 * - unset TEST_SHARD_ID selects integration_audit.sqlite
 * - invalid TEST_SHARD_ID falls back to the shared audit database
 * - boot reaches READY and returns the initialized adapter/auth pair
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IDBAdapter } from "@src/databases/db-interface";

// The shared test setup may stub @src/databases/db — restore the real module here
// so the boot wiring under test is the production code.
vi.mock("@src/databases/db", async (importOriginal) => importOriginal());

vi.mock("@src/databases/config-state", () => ({
  loadPrivateConfig: vi.fn(async () => ({ DB_TYPE: "sqlite", host: ":memory:" })),
  getPrivateEnv: vi.fn(() => ({})),
  setPrivateEnv: vi.fn(),
  clearPrivateConfigCache: vi.fn(),
}));

vi.mock("@src/databases/db-init", () => ({
  loadAdapters: vi.fn(),
  initializeDatabase: vi.fn(async () => {}),
  dbPluginRegistry: { register: vi.fn(), reset: vi.fn(), bootAll: vi.fn() },
}));

vi.mock("@src/databases/resilience-integration", () => ({
  connectDatabaseWithResilience: vi.fn(async () => ({ success: true })),
}));

vi.mock("@src/databases/database-resilience", () => ({
  preWarmConnectionPool: vi.fn(async () => {}),
}));

vi.mock("@src/databases/crud-tenant-guard", () => ({
  createTenantGuardedCrud: vi.fn((inner: unknown) => inner),
  createTenantGuardedNamespace: vi.fn((ns: unknown) => ns),
}));

vi.mock("@src/databases/core/cache-module", () => ({
  createCountCachedCrud: vi.fn((inner: unknown) => inner),
}));

vi.mock("@src/services/core/settings-service", () => ({
  loadSettingsCache: vi.fn(async () => {}),
}));

vi.mock("@src/services/intelligence/behavioral-learner", () => ({
  startBehavioralEngine: vi.fn(),
}));

vi.mock("@src/services/intelligence/semantic-index", () => ({
  initializeSemanticIndex: vi.fn(),
}));

import { ensureFullInitialization, getBootPhase, resetDbInitPromise } from "@src/databases/db";
import { connectDatabaseWithResilience } from "@src/databases/resilience-integration";
import { initializeDatabase, loadAdapters } from "@src/databases/db-init";

const MUTATED_ENV_KEYS = [
  "TEST_MODE",
  "TEST_SHARD_ID",
  "DB_TYPE",
  "DATABASE_ENGINE",
  "DB_REPLICAS",
  "SVELTYCMS_DEMO",
] as const;

function makeAdapter(): IDBAdapter {
  return {
    type: "sqlite",
    isConnected: vi.fn(() => true),
    connect: vi.fn(async () => ({ success: true })),
    crud: {},
    auth: {},
    authService: {},
  } as unknown as IDBAdapter;
}

function resetBootGlobals(): void {
  resetDbInitPromise();
  const globals = globalThis as Record<string, unknown>;
  delete globals.__DB_ADAPTER_INSTANCE__;
  delete globals.__AUTH_INSTANCE__;
  delete globals.__CACHED_CONFIG__;
  delete globals.__DB_REPLICA_ROUTER__;
}

describe("ensureFullInitialization test-mode audit database selection", () => {
  const loadAdaptersMock = vi.mocked(loadAdapters);
  const initializeDatabaseMock = vi.mocked(initializeDatabase);
  const connectMock = vi.mocked(connectDatabaseWithResilience);
  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = Object.fromEntries(MUTATED_ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.TEST_MODE = "true";
    process.env.DB_TYPE = "sqlite";
    delete process.env.DATABASE_ENGINE;
    delete process.env.DB_REPLICAS;
    delete process.env.SVELTYCMS_DEMO;
    delete process.env.TEST_SHARD_ID;

    resetBootGlobals();
    loadAdaptersMock.mockReset();
    loadAdaptersMock.mockImplementation(async () => makeAdapter());
    initializeDatabaseMock.mockReset();
    initializeDatabaseMock.mockResolvedValue(undefined);
    connectMock.mockReset();
    connectMock.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    resetBootGlobals();
    for (const key of MUTATED_ENV_KEYS) {
      const original = envSnapshot[key];
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
  });

  it("uses the per-shard audit file when TEST_SHARD_ID is set", async () => {
    process.env.TEST_SHARD_ID = "shard-2";

    const result = await ensureFullInitialization();

    expect(loadAdaptersMock).toHaveBeenCalledTimes(1);
    expect(loadAdaptersMock).toHaveBeenCalledWith(
      expect.objectContaining({
        DB_TYPE: "sqlite",
        host: "./config/test-database/integration_audit_shard-2.sqlite",
      }),
    );
    expect(initializeDatabaseMock).toHaveBeenCalledTimes(1);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(result?.adapter).toBeTruthy();
    expect(result?.auth).toBeTruthy();
    expect(getBootPhase()).toBe("READY");
  });

  it("falls back to the shared audit file when TEST_SHARD_ID is unset", async () => {
    await ensureFullInitialization();

    expect(loadAdaptersMock).toHaveBeenCalledWith(
      expect.objectContaining({
        DB_TYPE: "sqlite",
        host: "./config/test-database/integration_audit.sqlite",
      }),
    );
  });

  it("falls back to the shared audit file when TEST_SHARD_ID is invalid", async () => {
    process.env.TEST_SHARD_ID = "../live";

    await ensureFullInitialization();

    expect(loadAdaptersMock).toHaveBeenCalledWith(
      expect.objectContaining({
        DB_TYPE: "sqlite",
        host: "./config/test-database/integration_audit.sqlite",
      }),
    );
  });
});
