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
import { reroute } from "@src/hooks.server";
import { match, setConfiguredLanguages } from "@src/params/language";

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

  it("restores the languages when the matcher was reset to the fallback in between", async () => {
    // The settings cache hands back the SAME array reference on every read. An
    // SSR render of an `(app)` page used to call `initPublicEnv` with a partial
    // layout payload and reset the matcher to ['en']; a reference-equality guard
    // then skipped every later sync and `/de/...` kept 404ing. The reroute must
    // re-apply the languages even when the array is the same object.
    const cachedLanguages = ["en", "de"];
    settingsMock.getPublicSettingSync.mockReturnValue(cachedLanguages);

    await callReroute("/de/pages");
    expect(match("de")).toBe(true);

    setConfiguredLanguages(null);
    expect(match("de")).toBe(false);

    await callReroute("/de/pages");
    expect(match("de")).toBe(true);
  });
});
