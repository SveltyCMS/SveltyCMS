/**
 * @file tests/unit/databases/db-init-theme-sync.test.ts
 * @description Unit tests for the `theme-sync` boot plugin in `db-init.ts`. The
 * plugin initializes the theme manager non-fatally: a failing theme-manager init
 * is logged and swallowed so the rest of the boot DAG continues.
 *
 * Boundary modules (auth, content, media, cache, plugins) are mocked so this
 * exercises the real `initializeDatabase` → `DBPluginRegistry.bootAll` DAG and
 * the real theme-manager import, without touching live config or the DB.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { themeInitialize } = vi.hoisted(() => ({ themeInitialize: vi.fn(async () => {}) }));

vi.mock("@src/databases/config-state", () => ({
  loadPrivateConfig: vi.fn(async () => ({})),
}));
vi.mock("@src/databases/cache/cache-warming-service", () => ({
  cacheWarmingService: { initialize: vi.fn(async () => {}) },
}));
vi.mock("@src/databases/auth", () => ({
  Auth: class {
    constructor(_adapter: unknown, _store: unknown) {}
  },
}));
vi.mock("@src/databases/auth/session-manager", () => ({
  getDefaultSessionStore: vi.fn(() => ({})),
}));
vi.mock("@src/databases/auth/role-permissions-reconcile", () => ({
  ensureBuiltinRoleSet: vi.fn(async () => {}),
  reconcileBuiltinRolePermissions: vi.fn(async () => {}),
}));
vi.mock("@src/content/index.server", () => ({
  contentSystem: { initialize: vi.fn(async () => {}) },
}));
vi.mock("@src/utils/media/media-service.server", () => ({
  MediaService: class {
    constructor(_adapter: unknown) {}
  },
}));
vi.mock("@src/services/security/audit-service", () => ({
  auditService: { registerHooks: vi.fn(() => {}) },
}));
vi.mock("@src/plugins/init.server", () => ({
  initializePlugins: vi.fn(async () => {}),
}));
vi.mock("@src/services/core/theme-file-sync", () => ({
  syncAllThemeFiles: vi.fn(async () => {}),
}));
vi.mock("@src/databases/theme-manager", () => ({
  ThemeManager: { getInstance: () => ({ initialize: themeInitialize }) },
}));

describe("db-init theme-sync plugin", () => {
  beforeEach(() => {
    themeInitialize.mockReset();
    themeInitialize.mockResolvedValue(undefined);
  });

  it("initializes the theme manager non-fatally during boot", async () => {
    const { initializeDatabase } = await import("@src/databases/db-init");
    const fakeAdapter = {
      crud: { findMany: vi.fn(async () => ({ success: true, data: [] })) },
    };

    await expect(initializeDatabase(fakeAdapter as never)).resolves.toBeUndefined();
    expect(themeInitialize).toHaveBeenCalledTimes(1);
    expect(themeInitialize).toHaveBeenCalledWith(fakeAdapter);
  });

  it("swallows a failing theme-manager init and keeps booting", async () => {
    themeInitialize.mockRejectedValue(new Error("theme manager unavailable"));
    const { initializeDatabase } = await import("@src/databases/db-init");
    const fakeAdapter = {
      crud: { findMany: vi.fn(async () => ({ success: true, data: [] })) },
    };

    await expect(initializeDatabase(fakeAdapter as never)).resolves.toBeUndefined();
    expect(themeInitialize).toHaveBeenCalledTimes(1);
  });
});
