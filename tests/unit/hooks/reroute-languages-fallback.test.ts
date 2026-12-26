/**
 * @vitest-environment node
 * @file tests/unit/hooks/reroute-languages-fallback.test.ts
 * @description Pins the cold-start fallback in the root `reroute` hook when no
 * content languages are configured yet: the matcher must stay on its `['en']`
 * fallback instead of syncing an empty/absent setting.
 *
 * Features:
 * - Fresh module state with `rerouteLanguages === null` applies the fallback
 * - A cold settings load that yields no language list keeps the fallback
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

describe("reroute language matcher fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setConfiguredLanguages(null);
    settingsMock.getPublicSettingSync.mockReturnValue(undefined);
    settingsMock.loadSettingsCache.mockResolvedValue({});
  });

  afterEach(() => {
    setConfiguredLanguages(null);
  });

  it("keeps the fallback matcher when no languages are configured yet", async () => {
    await expect(callReroute("/dashboard")).resolves.toBe("/dashboard");

    expect(settingsMock.loadSettingsCache).not.toHaveBeenCalled();
    expect(match("de")).toBe(false);
  });

  it("re-checks configured languages after a cold settings load without language data", async () => {
    await expect(callReroute("/de/pages")).resolves.toBe("/de/pages");

    expect(settingsMock.loadSettingsCache).toHaveBeenCalledTimes(1);
    expect(match("de")).toBe(false);
  });
});
