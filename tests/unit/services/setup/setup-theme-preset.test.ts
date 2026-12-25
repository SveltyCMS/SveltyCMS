/**
 * @file tests/unit/services/setup/setup-theme-preset.test.ts
 * @description Theme-preset activation during setup completion. When the wizard
 * selects the monochrome preset, `completeSetup` imports the built-in monochrome
 * theme, looks up its persisted row and activates it, then records `THEME_PRESET`
 * for the design system.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const dbAdapter = {
    system: {
      preferences: {
        set: vi.fn(async () => ({ success: true, data: undefined })),
        get: vi.fn(async () => ({ success: true, data: undefined })),
      },
    },
    auth: {
      getUserCount: vi.fn(async () => ({ success: true, data: 0 })),
    },
  };

  return {
    dbAdapter,
    initializeWithConfig: vi.fn(async () => ({ adapter: dbAdapter })),
    activateTheme: vi.fn(async () => {}),
    listThemes: vi.fn(async () => [{ name: "SveltyCMS Monochrome", id: "theme-mono" }]),
    importThemeFromJson: vi.fn(async () => {}),
    persistInstallMarket: vi.fn(async () => {}),
    updatePrivateConfigMode: vi.fn(async () => {}),
    invalidateSettingsCache: vi.fn(),
    clearPrivateConfigCache: vi.fn(),
    loadPrivateConfig: vi.fn(async () => {}),
    resetMultiTenantCache: vi.fn(),
    createUserAndSession: vi.fn(async () => ({
      success: true,
      data: { session: { _id: "sess-1", user_id: "user-1" } },
    })),
    getUserByEmail: vi.fn(async () => null),
    getUserById: vi.fn(async () => ({ email: "admin@example.com" })),
    invalidateUserCountCache: vi.fn(async () => {}),
  };
});

vi.mock("@src/services/setup/setup-token.server", () => ({
  verifySetupToken: () => true,
  withSetupCompletionLock: (fn: () => unknown) => fn(),
}));

vi.mock("@src/services/setup/setup-manager", () => ({
  setupManager: {
    hasStarted: true,
    waitAll: vi.fn(async () => {}),
    waitTillDone: vi.fn(async () => {}),
    seedingError: null,
  },
}));

vi.mock("@src/utils/server/setup-check", () => ({
  invalidateFastSetupCache: vi.fn(),
  invalidateSetupCache: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  initializeWithConfig: mocks.initializeWithConfig,
  dbAdapter: mocks.dbAdapter,
}));

vi.mock("@src/services/setup/setup-utils", () => ({
  normalizeProductionUrl: (raw: unknown) => (typeof raw === "string" ? `https://${raw}` : null),
}));

vi.mock("@src/services/setup/market", () => ({
  legalPageBody: () => "Legal body",
  marketFromForm: () => ({
    homeCountry: "DE",
    taxRate: 19,
    reducedRate: 7,
    storeLanguage: "en",
    legalTitle: "Imprint",
    legalSlug: "imprint",
  }),
}));

vi.mock("@src/services/setup/seed", () => ({
  persistInstallMarket: mocks.persistInstallMarket,
}));

vi.mock("@src/services/setup/write-private-config", () => ({
  updatePrivateConfigMode: mocks.updatePrivateConfigMode,
}));

vi.mock("@src/services/core/settings-service", () => ({
  invalidateSettingsCache: mocks.invalidateSettingsCache,
  setPublicSetting: vi.fn(async () => {}),
}));

vi.mock("@src/databases/config-state", () => ({
  clearPrivateConfigCache: mocks.clearPrivateConfigCache,
  loadPrivateConfig: mocks.loadPrivateConfig,
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  resetMultiTenantCache: mocks.resetMultiTenantCache,
}));

vi.mock("@src/themes/builtin-defaults", () => ({
  buildBuiltinAdminThemeConfig: () => ({ name: "SveltyCMS Monochrome" }),
}));

vi.mock("@src/services/core/theme-file-sync", () => ({
  importThemeFromJson: mocks.importThemeFromJson,
}));

vi.mock("@src/services/core/admin-theme-service", () => ({
  adminThemeService: {
    listThemes: mocks.listThemes,
    activateTheme: mocks.activateTheme,
  },
}));

vi.mock("@src/databases/auth/session-cache", () => ({
  primeSessionMemoryCache: vi.fn(),
}));

vi.mock("@src/databases/auth/session-manager", () => ({
  getDefaultSessionStore: () => ({}),
}));

vi.mock("@src/databases/auth/constants", () => ({
  SESSION_COOKIE_NAME: "session",
}));

vi.mock("@src/databases/auth", () => ({
  Auth: class {
    getUserByEmail = mocks.getUserByEmail;
    createUserAndSession = mocks.createUserAndSession;
    getUserById = mocks.getUserById;
  },
}));

vi.mock("@src/databases/auth/authorization-cache", () => ({
  invalidateUserCountCache: mocks.invalidateUserCountCache,
}));

import { completeSetup } from "@src/services/setup/setup.server";

const ADMIN = {
  username: "admin",
  email: "admin@example.com",
  password: "Admin1234!@#",
  confirmPassword: "Admin1234!@#",
};

describe("completeSetup: theme preset activation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initializeWithConfig.mockResolvedValue({ adapter: mocks.dbAdapter });
    mocks.listThemes.mockResolvedValue([{ name: "SveltyCMS Monochrome", id: "theme-mono" }]);
    mocks.createUserAndSession.mockResolvedValue({
      success: true,
      data: { session: { _id: "sess-1", user_id: "user-1" } },
    });
    mocks.getUserByEmail.mockResolvedValue(null);
  });

  it("activates the monochrome built-in theme and records the preset", async () => {
    const result = await completeSetup(
      { type: "sqlite", host: "", port: "", name: "test" },
      ADMIN,
      { themePreset: "monochrome" },
      {},
      { setupToken: "token" },
    );

    expect(result.success).toBe(true);
    expect(mocks.importThemeFromJson).toHaveBeenCalledWith({ name: "SveltyCMS Monochrome" }, null);
    expect(mocks.listThemes).toHaveBeenCalledWith(null);
    expect(mocks.activateTheme).toHaveBeenCalledWith("theme-mono", null);
    expect(mocks.dbAdapter.system.preferences.set).toHaveBeenCalledWith(
      "THEME_PRESET",
      "monochrome",
      { scope: "system", category: "public" },
    );
  });
});
