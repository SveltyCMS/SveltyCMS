/**
 * @file tests/unit/services/settings-service-boot-race.test.ts
 * @description Regression test for the cold-boot settings-cache poisoning.
 *
 * A request that arrives while the database adapter is still booting saw
 * `system.preferences` not mounted yet. The loader used to stamp the cache
 * `loaded = true` with an empty public snapshot, so for the next 5 minutes
 * (TTL) every request got no AVAILABLE_CONTENT_LANGUAGES (all non-English admin
 * URLs 404'd), no SITE_STARTER_ENABLED and no PREVIEW_SECRET — and the
 * boot-time warm load short-circuited on the poisoned entry.
 *
 * ### Features:
 * - first call while the adapter is not ready returns a transient snapshot
 * - the cache is NOT marked loaded, so the next call loads real settings
 * - boot race resolves once `system.preferences` is available
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  ready: false,
  publicSettings: {
    AVAILABLE_CONTENT_LANGUAGES: ["en", "de"],
    SITE_STARTER_ENABLED: true,
  } as Record<string, unknown>,
  calls: 0,
}));

// Exercise the real settings-service (the global unit mock must not apply here).
vi.mock("@src/services/core/settings-service", async (importOriginal) => {
  return await importOriginal<typeof import("@src/services/core/settings-service")>();
});

vi.mock("@src/databases/db", () => ({
  ensureFullInitialization: vi.fn(async () => undefined),
  getPrivateEnv: () => ({}),
  get dbAdapter() {
    state.calls++;
    if (!state.ready) {
      // Early boot: adapter exists but the preferences namespace is not mounted.
      return {};
    }
    return {
      system: {
        preferences: {
          getMany: vi.fn(async (keys: string[]) => {
            const data: Record<string, unknown> = {};
            for (const key of keys) {
              if (key in state.publicSettings) data[key] = state.publicSettings[key];
            }
            return { success: true, data };
          }),
        },
      },
    };
  },
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    getSync: vi.fn(() => null),
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
  },
}));

import {
  getPublicSettingSync,
  loadSettingsCache,
  settingsService,
} from "@src/services/core/settings-service";

describe("SettingsService boot race", () => {
  beforeEach(() => {
    state.ready = false;
    state.calls = 0;
    settingsService.clearCache();
  });

  it("does not cache the empty pre-boot snapshot for the whole TTL", async () => {
    const early = await loadSettingsCache();
    expect(early.public.AVAILABLE_CONTENT_LANGUAGES).toBeUndefined();

    // The boot completed between the two requests.
    state.ready = true;
    const loaded = await loadSettingsCache();

    expect(loaded.public.AVAILABLE_CONTENT_LANGUAGES).toEqual(["en", "de"]);
    expect(getPublicSettingSync("SITE_STARTER_ENABLED")).toBe(true);
  });
});
