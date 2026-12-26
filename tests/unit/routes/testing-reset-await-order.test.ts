/**
 * @file tests/unit/routes/testing-reset-await-order.test.ts
 * @description The reset-to-ready handler must await `system.themes.ensure`
 * before refreshing the ThemeManager — a floating ensure promise would refresh
 * the theme cache before the default theme row exists.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@src/routes/api/[...path]/handlers/testing/testing-shared", () => ({
  invalidateAllCaches: vi.fn(async () => {}),
  loadEngineServerModule: vi.fn(async () => ({ refreshContent: vi.fn(async () => {}) })),
  rawResponse: vi.fn((body: unknown) => new Response(JSON.stringify(body), { status: 200 })),
  resetSystemStores: vi.fn(async () => {}),
  wipeMediaFolder: vi.fn(async () => {}),
}));
vi.mock("@utils/private-config-policy", () => ({
  isAutomatedTestHarness: () => true,
  resolvePrivateConfigFileName: () => "private.test.ts",
  assertLocalMustNotMutatePrivateTs: () => {},
}));
vi.mock("@src/content/index.server", () => ({
  contentSystem: { initialize: vi.fn(async () => {}) },
}));
const themeMocks = vi.hoisted(() => ({
  initialized: true,
  refresh: vi.fn(async () => {}),
}));
vi.mock("@src/databases/theme-manager", () => ({
  DEFAULT_THEME: { _id: "default", name: "Default", path: "/themes/default", isDefault: true },
  ThemeManager: {
    getInstance: () => ({
      isInitialized: () => themeMocks.initialized,
      refresh: themeMocks.refresh,
    }),
  },
}));
vi.mock("@src/services/setup/seed", () => ({ seedRoles: vi.fn(async () => {}) }));
vi.mock("@src/services/setup/write-private-config", () => ({
  writePrivateConfig: vi.fn(async () => {}),
}));
vi.mock("@src/utils/server/setup-check", () => ({ invalidateSetupCache: vi.fn() }));

import { handleTestingResetRoutes } from "@src/routes/api/[...path]/handlers/testing/testing-reset";

describe("handleTestingResetRoutes reset-to-state ready", () => {
  it("awaits system.themes.ensure before refreshing the ThemeManager", async () => {
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    const ensure = vi.fn(async () => {
      await ensureGate;
      return { success: true };
    });
    themeMocks.refresh.mockClear();

    const pending = handleTestingResetRoutes({
      action: "reset-to-state",
      tenantId: "t-1" as never,
      params: { state: "ready", email: "reset@example.com", password: "TestPassword123!" },
      initializedAdapter: {
        clearDatabase: vi.fn(async () => {}),
        system: { themes: { ensure } },
      } as never,
      event: {} as never,
      cms: {
        auth: { createUser: vi.fn(async () => ({ success: true })) },
      } as never,
    });

    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    expect(themeMocks.refresh).not.toHaveBeenCalled();

    releaseEnsure();
    await pending;
    expect(themeMocks.refresh).toHaveBeenCalledTimes(1);
  });
});
