/**
 * @file tests/unit/plugins/ab-testing-settings.test.ts
 * @description A/B settings normalisation: safe defaults and range clamping so a
 * malformed stored setting never reaches the consent gate or the statistics.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_AB_SETTINGS, normalizeAbSettings } from "../../../src/plugins/ab-testing/settings";

describe("ab-testing settings", () => {
  it("falls back to defaults for missing or malformed input", () => {
    expect(normalizeAbSettings(null)).toEqual(DEFAULT_AB_SETTINGS);
    expect(normalizeAbSettings(undefined)).toEqual(DEFAULT_AB_SETTINGS);
    expect(normalizeAbSettings("nope")).toEqual(DEFAULT_AB_SETTINGS);
    expect(normalizeAbSettings([])).toEqual(DEFAULT_AB_SETTINGS);
  });

  it("clamps values to the ranges the declaration advertises", () => {
    const settings = normalizeAbSettings({
      defaultAlpha: 5,
      latencyTolerance: 0.5,
      errorDelta: -1,
      consentCookieName: "  my-consent  ",
    });
    expect(settings.defaultAlpha).toBe(0.2);
    expect(settings.latencyTolerance).toBe(1);
    expect(settings.errorDelta).toBe(0);
    expect(settings.consentCookieName).toBe("my-consent");
  });

  it("keeps valid values unchanged", () => {
    const settings = normalizeAbSettings({
      defaultAlpha: 0.01,
      latencyTolerance: 1.5,
      errorDelta: 0.05,
    });
    expect(settings.defaultAlpha).toBe(0.01);
    expect(settings.latencyTolerance).toBe(1.5);
    expect(settings.errorDelta).toBe(0.05);
    expect(settings.consentCookieName).toBe(DEFAULT_AB_SETTINGS.consentCookieName);
  });
});
