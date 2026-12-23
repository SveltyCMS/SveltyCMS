/**
 * @file tests/unit/services/settings-service.test.ts
 * @description Tests for settings service — cache loading, replica scaling, and
 * write-through cache invalidation.
 *
 * Features:
 * - hot-loads read replicas via explicit dependency injection
 * - merges private config with dynamic database settings
 * - keeps the last-known snapshot readable through the synchronous accessor
 * - invalidates every tenant on a global write and one tenant on a scoped write
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IDBAdapter } from "@src/databases/db-interface";
import type { PrivateEnv } from "@src/services/core/settings-service";

// Exercise real settings-service (setup's default mock must not apply here).
vi.mock("@src/services/core/settings-service", async (importOriginal) => {
  return await importOriginal<typeof import("@src/services/core/settings-service")>();
});

import {
  loadSettingsCache,
  invalidateSettingsCache,
  getPublicSettingSync,
  settingsService,
} from "@src/services/core/settings-service";

interface SettingsTestAdapter {
  system: { preferences: { getMany: ReturnType<typeof vi.fn> } };
  configureReplicas: ReturnType<typeof vi.fn>;
  isConnected: ReturnType<typeof vi.fn>;
}

const asAdapter = (adapter: SettingsTestAdapter) => adapter as unknown as IDBAdapter;

describe("SettingsService - Dynamic Scaling Infrastructure", () => {
  let mockAdapter: SettingsTestAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateSettingsCache();

    mockAdapter = {
      system: {
        preferences: {
          getMany: vi.fn(async () => ({ success: true, data: {} })),
        },
      },
      configureReplicas: vi.fn(),
      isConnected: vi.fn(() => true),
    };
  });

  it("should hot-load read-replicas via explicit Dependency Injection", async () => {
    const replicaUrls = ["https://read-1.mysql.com", "https://read-2.mysql.com"];
    const getPrivateEnv = vi.fn(() => ({}) as PrivateEnv);

    // Setup mock to return replicas when private keys are requested
    mockAdapter.system.preferences.getMany.mockImplementation(async (keys: string[]) => {
      // Check if this is the private keys call (it won't have public only keys)
      if (keys.includes("DB_REPLICA_URLS") || keys.length > 20) {
        return { success: true, data: { DB_REPLICA_URLS: replicaUrls } };
      }
      return { success: true, data: {} };
    });

    // 🔥 USE DEPENDENCY INJECTION on GLOBAL_TENANT to prove core merge
    await loadSettingsCache("global", {
      dbAdapter: asAdapter(mockAdapter),
      getPrivateEnv,
    });

    // Verify configuration was triggered
    expect(mockAdapter.configureReplicas).toHaveBeenCalledWith(replicaUrls);
  });

  it("should merge private config with dynamic database settings via DI", async () => {
    const getPrivateEnv = vi.fn(
      () => ({ JWT_SECRET_KEY: "static-secret" }) as unknown as PrivateEnv,
    );

    mockAdapter.system.preferences.getMany.mockImplementation(async (keys: string[]) => {
      if (keys.includes("LICENSE_KEY") || keys.length > 20) {
        return { success: true, data: { LICENSE_KEY: "dynamic-license" } };
      }
      return { success: true, data: {} };
    });

    const cache = await loadSettingsCache("global", {
      dbAdapter: asAdapter(mockAdapter),
      getPrivateEnv,
    });

    expect(cache.private.JWT_SECRET_KEY).toBe("static-secret");
    expect((cache.private as Record<string, unknown>).LICENSE_KEY).toBe("dynamic-license");
  });

  it("keeps the last-known snapshot readable through a synchronous accessor after invalidation", async () => {
    const getPrivateEnv = vi.fn(() => ({}) as PrivateEnv);
    mockAdapter.system.preferences.getMany.mockImplementation(async () => ({
      success: true,
      data: { SITE_STARTER_ENABLED: true },
    }));

    await loadSettingsCache("global", {
      dbAdapter: asAdapter(mockAdapter),
      getPrivateEnv,
    });
    expect(getPublicSettingSync("SITE_STARTER_ENABLED")).toBe(true);

    // Invalidation must not leave an empty cache behind. `getPublicSettingSync`
    // cannot await a reload, so deleting the entry made it return `undefined`
    // (fail-closed) until an unrelated async load happened — the E2E seed wrote
    // the setting, invalidated, and the next request still redirected guests
    // to /login.
    invalidateSettingsCache();
    expect(getPublicSettingSync("SITE_STARTER_ENABLED")).toBe(true);
  });
});

describe("SettingsService write-through invalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsService.clearCache();
  });

  const CASES: Array<[string, () => Promise<unknown>, string | undefined]> = [
    [
      "a global private write",
      () => settingsService.setPrivateSetting("SITE_STARTER_ENABLED" as never, true as never),
      undefined,
    ],
    [
      "a tenant-scoped private write",
      () =>
        settingsService.setPrivateSetting(
          "SITE_STARTER_ENABLED" as never,
          true as never,
          "tenant-a",
        ),
      "tenant-a",
    ],
    [
      "a global public write",
      () => settingsService.setPublicSetting("SITE_NAME" as never, "New Site" as never),
      undefined,
    ],
    [
      "a tenant-scoped public write",
      () => settingsService.setPublicSetting("SITE_NAME" as never, "New Site" as never, "tenant-a"),
      "tenant-a",
    ],
  ];

  it.each(CASES)("invalidates the right cache scope on %s", async (_label, write, tenant) => {
    const spy = vi.spyOn(settingsService, "invalidateCache");
    try {
      await write();
      if (tenant === undefined) expect(spy).toHaveBeenCalledWith();
      else expect(spy).toHaveBeenCalledWith(tenant);
    } finally {
      spy.mockRestore();
    }
  });
});
