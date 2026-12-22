/**
 * @vitest-environment node
 * @file tests/unit/hooks/reroute-languages.test.ts
 * @description Pins the cold-start language-matcher fix in the root `reroute`
 * hook: a direct reload of a non-English admin URL must warm the settings
 * cache before route resolution, otherwise `[language=language]` falls back to
 * `["en"]` and the request lands on the public `(site)/[...slug]` 404.
 *
 * Features:
 * - Cold cache + `/de/pages` loads settings once and enables the `de` matcher
 * - API/static/asset paths never trigger a settings warm-up
 * - Concurrent cold requests share one in-flight settings load
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settingsMock = vi.hoisted(() => ({
  getPublicSettingSync: vi.fn(),
  loadSettingsCache: vi.fn(),
}));

vi.mock("@src/services/core/settings-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/core/settings-service")>();
  return {
    ...actual,
    getPublicSettingSync: settingsMock.getPublicSettingSync,
    loadSettingsCache: settingsMock.loadSettingsCache,
  };
});

const { reroute } = await import("@src/hooks.server");
const { match, setConfiguredLanguages } = await import("../../../src/params/language");

function callReroute(pathname: string) {
  return reroute({ url: new URL(`http://localhost${pathname}`) } as never);
}

describe("reroute language matcher warm-up", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setConfiguredLanguages(null);
    settingsMock.getPublicSettingSync.mockReturnValue(undefined);
    settingsMock.loadSettingsCache.mockImplementation(async () => {
      settingsMock.getPublicSettingSync.mockReturnValue(["en", "de"]);
      return {};
    });
  });

  afterEach(() => {
    setConfiguredLanguages(null);
  });

  it("warms settings on a cold direct reload of a non-English admin URL", async () => {
    expect(match("de")).toBe(false);

    await callReroute("/de/pages");

    expect(settingsMock.loadSettingsCache).toHaveBeenCalledTimes(1);
    expect(match("de")).toBe(true);
  });

  it("does not warm settings for API or static paths", async () => {
    await callReroute("/api/system/health");
    await callReroute("/favicon.ico");

    expect(settingsMock.loadSettingsCache).not.toHaveBeenCalled();
  });

  it("coalesces concurrent cold requests into one settings load", async () => {
    let resolveLoad!: () => void;
    settingsMock.loadSettingsCache.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveLoad = () => {
          settingsMock.getPublicSettingSync.mockReturnValue(["en", "de"]);
          resolve();
        };
      }),
    );

    const first = callReroute("/de/pages");
    const second = callReroute("/de/team");

    await vi.waitFor(() => expect(settingsMock.loadSettingsCache).toHaveBeenCalledTimes(1));
    resolveLoad();
    await Promise.all([first, second]);

    expect(settingsMock.loadSettingsCache).toHaveBeenCalledTimes(1);
    expect(match("de")).toBe(true);
  });
});
