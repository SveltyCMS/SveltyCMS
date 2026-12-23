/**
 * @file tests/unit/themes/preset-catalog.test.ts
 * @description Unit tests for the built-in theme preset catalog and its lookup helper.
 */

import { describe, expect, it } from "vitest";
import {
  BUILTIN_THEME_PRESETS,
  BUILTIN_THEME_PRESET_IDS,
  getBuiltinThemePresetMeta,
} from "@themes/preset-catalog";

describe("preset-catalog", () => {
  it("exposes a non-empty catalog with ids matching the id union", () => {
    expect(BUILTIN_THEME_PRESETS.length).toBeGreaterThan(0);
    expect(BUILTIN_THEME_PRESET_IDS).toEqual(BUILTIN_THEME_PRESETS.map((p) => p.id));
  });

  it("returns the matching preset for every known id", () => {
    for (const preset of BUILTIN_THEME_PRESETS) {
      expect(getBuiltinThemePresetMeta(preset.id)).toBe(preset);
    }
  });

  it("falls back to the first preset for an unknown or missing id", () => {
    const first = BUILTIN_THEME_PRESETS[0];

    expect(getBuiltinThemePresetMeta("does-not-exist")).toBe(first);
    expect(getBuiltinThemePresetMeta(null)).toBe(first);
    expect(getBuiltinThemePresetMeta(undefined)).toBe(first);
    expect(getBuiltinThemePresetMeta("")).toBe(first);
  });
});
