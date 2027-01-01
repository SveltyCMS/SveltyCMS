/**
 * @file tests/unit/api/testing-handlers-cache-invalidation.test.ts
 * @description Unit tests verifying testing-shared and testing-seed cache invalidation hooks.
 *
 * ### Features:
 * - Verifies `loadHandleTurboGetModule` resolves `turbo-auth-cache`
 * - Verifies `invalidateAllCaches` clears authorization caches without hook imports
 * - Verifies redirect seeding invalidates `redirect-cache.server`
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const authCacheMocks = vi.hoisted(() => ({
  invalidateUserCountCache: vi.fn(async () => {}),
  invalidateRolesCache: vi.fn(async () => {}),
}));

const redirectCacheMocks = vi.hoisted(() => ({
  invalidateRedirectCache: vi.fn(),
}));

const seedSettingsMocks = vi.hoisted(() => ({
  seedSettings: vi.fn(async () => {}),
}));

const settingsServiceMocks = vi.hoisted(() => ({
  setPublicSetting: vi.fn(async () => {}),
  clearSettingsCache: vi.fn(),
}));

const setupCheckMocks = vi.hoisted(() => ({
  invalidateSetupCache: vi.fn(),
}));

vi.mock("@src/databases/auth/turbo-auth-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@src/databases/auth/turbo-auth-cache")>()),
  ...authCacheMocks,
}));
vi.mock("@src/services/cache/redirect-cache.server", () => redirectCacheMocks);
vi.mock("@src/utils/server/setup-check", () => setupCheckMocks);
vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: { invalidateAll: vi.fn(async () => {}) },
}));
vi.mock("@src/stores/content-registry.svelte", () => ({
  contentStore: { clear: vi.fn() },
}));
vi.mock("@src/services/sdk/namespaces/collections/schema-store", () => ({
  clearSchemaCache: vi.fn(),
}));
vi.mock("@src/services/security/response-service", () => ({
  securityResponseService: { reset: vi.fn() },
}));
vi.mock("@src/services/core/settings-service", () => settingsServiceMocks);
vi.mock("@src/services/openapi/openapi-generator", () => ({
  invalidateSpecCache: vi.fn(),
}));
const themeManagerMocks = vi.hoisted(() => ({
  initialized: false,
  refresh: vi.fn(async () => {}),
}));
vi.mock("@src/databases/theme-manager", () => ({
  DEFAULT_THEME: { _id: "default", name: "Default", path: "/themes/default", isDefault: true },
  ThemeManager: {
    getInstance: () => ({
      clearCache: vi.fn(),
      isInitialized: () => themeManagerMocks.initialized,
      refresh: themeManagerMocks.refresh,
    }),
  },
}));
vi.mock("@src/content/index.server", () => ({
  contentSystem: { initialize: vi.fn(async () => {}) },
}));
vi.mock("@src/services/setup/seed", () => ({
  seedRoles: vi.fn(async () => {}),
  seedSettings: seedSettingsMocks.seedSettings,
}));
vi.mock("@src/services/setup/setup.server", () => ({
  seedRolesAndPermissions: vi.fn(async () => ({ success: true })),
}));

describe("Testing handlers cache invalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads turbo-auth-cache and invalidates authorization caches in testing-shared", async () => {
    const { loadHandleTurboGetModule, invalidateAllCaches } =
      await import("@src/routes/api/[...path]/handlers/testing/testing-shared");

    const turboMod = await loadHandleTurboGetModule();
    expect(typeof turboMod.clearTurboAuthCache).toBe("function");

    await invalidateAllCaches("t-1" as never);
    expect(authCacheMocks.invalidateUserCountCache).toHaveBeenCalledWith("t-1");
    expect(authCacheMocks.invalidateRolesCache).toHaveBeenCalledWith("t-1");
  });

  it("invalidates authorization and redirect caches in testing-seed", async () => {
    const { handleTestingSeedRoutes } =
      await import("@src/routes/api/[...path]/handlers/testing/testing-seed");

    const seedRes = await handleTestingSeedRoutes({
      action: "seed",
      tenantId: "t-1" as never,
      params: { email: "seed@example.com", password: "TestPassword123!" },
      initializedAdapter: {
        system: { themes: { ensure: vi.fn(async () => ({ success: true })) } },
        crud: { insert: vi.fn(async () => ({ success: true })) },
      } as never,
      event: {} as never,
      cms: {
        auth: {
          createUser: vi.fn(async () => ({ success: true, data: { _id: "u-1" } })),
        },
      } as never,
    });

    expect(seedRes?.status).toBe(200);
    expect(authCacheMocks.invalidateUserCountCache).toHaveBeenCalledWith("t-1");
    expect(authCacheMocks.invalidateRolesCache).toHaveBeenCalledWith("t-1");

    const redirectRes = await handleTestingSeedRoutes({
      action: "create-redirect",
      tenantId: "t-1" as never,
      params: { source: "/old", target: "/new", status: 301 },
      initializedAdapter: {
        crud: { insert: vi.fn(async () => ({ success: true })) },
      } as never,
      event: {} as never,
      cms: {} as never,
    });

    expect(redirectRes?.status).toBe(200);
    expect(redirectCacheMocks.invalidateRedirectCache).toHaveBeenCalledWith("t-1");
  });

  it("awaits themes.ensure before refreshing the ThemeManager", async () => {
    const { handleTestingSeedRoutes } =
      await import("@src/routes/api/[...path]/handlers/testing/testing-seed");

    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    const ensure = vi.fn(async () => {
      await ensureGate;
      return { success: true };
    });
    themeManagerMocks.initialized = true;
    themeManagerMocks.refresh.mockClear();

    const pending = handleTestingSeedRoutes({
      action: "seed",
      tenantId: "t-1" as never,
      params: { email: "order@example.com", password: "TestPassword123!" },
      initializedAdapter: {
        system: { themes: { ensure } },
        crud: { insert: vi.fn(async () => ({ success: true })) },
      } as never,
      event: {} as never,
      cms: {
        auth: {
          createUser: vi.fn(async () => ({ success: true, data: { _id: "u-1" } })),
        },
      } as never,
    });

    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    // The refresh must not run while themes.ensure is still pending.
    expect(themeManagerMocks.refresh).not.toHaveBeenCalled();

    releaseEnsure();
    await pending;
    expect(themeManagerMocks.refresh).toHaveBeenCalledTimes(1);
    themeManagerMocks.initialized = false;
  });

  it("enables SEASONS in the testing seed database", async () => {
    const { handleTestingSeedRoutes } =
      await import("@src/routes/api/[...path]/handlers/testing/testing-seed");

    const res = await handleTestingSeedRoutes({
      action: "seed",
      tenantId: "t-1" as never,
      params: { email: "seasons@example.com", password: "TestPassword123!" },
      initializedAdapter: {
        system: { themes: { ensure: vi.fn(async () => ({ success: true })) } },
        crud: { insert: vi.fn(async () => ({ success: true })) },
      } as never,
      event: {} as never,
      cms: {
        auth: {
          createUser: vi.fn(async () => ({ success: true, data: { _id: "u-1" } })),
        },
      } as never,
    });

    expect(res?.status).toBe(200);
    expect(settingsServiceMocks.setPublicSetting).toHaveBeenCalledWith("SEASONS", true, "t-1");
  });

  it("awaits the SEASONS override before finishing the seed", async () => {
    const { handleTestingSeedRoutes } =
      await import("@src/routes/api/[...path]/handlers/testing/testing-seed");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    settingsServiceMocks.setPublicSetting.mockImplementationOnce(async () => {
      await gate;
    });
    setupCheckMocks.invalidateSetupCache.mockClear();

    const pending = handleTestingSeedRoutes({
      action: "seed",
      tenantId: "t-1" as never,
      params: { email: "seasons-order@example.com", password: "TestPassword123!" },
      initializedAdapter: {
        system: { themes: { ensure: vi.fn(async () => ({ success: true })) } },
        crud: { insert: vi.fn(async () => ({ success: true })) },
      } as never,
      event: {} as never,
      cms: {
        auth: {
          createUser: vi.fn(async () => ({ success: true, data: { _id: "u-1" } })),
        },
      } as never,
    });

    await vi.waitFor(() => expect(settingsServiceMocks.setPublicSetting).toHaveBeenCalled());
    // The setup cache must not be invalidated while the SEASONS write is still pending.
    expect(setupCheckMocks.invalidateSetupCache).not.toHaveBeenCalled();

    release();
    await pending;
    expect(setupCheckMocks.invalidateSetupCache).toHaveBeenCalled();
  });
});
