/**
 * @file tests/unit/stores/screen-size.test.ts
 * @description Tests for screen size detection and responsive state management
 *
 * Tests:
 * - Screen size detection across every breakpoint boundary and common device widths
 * - Edge cases (zero and negative widths)
 * - Enum values and uniqueness
 */

import { getScreenSize, ScreenSize } from "@src/stores/screen-size-store.svelte";

describe("Screen Size Store - Size Detection", () => {
  it.each([
    // Extra small (<640)
    [0, ScreenSize.XS],
    [320, ScreenSize.XS],
    [360, ScreenSize.XS],
    [375, ScreenSize.XS],
    [414, ScreenSize.XS],
    [639, ScreenSize.XS],
    [-1, ScreenSize.XS],
    // Small (640–767)
    [640, ScreenSize.SM],
    [700, ScreenSize.SM],
    [767, ScreenSize.SM],
    // Medium (768–1023)
    [768, ScreenSize.MD],
    [900, ScreenSize.MD],
    [1023, ScreenSize.MD],
    // Large (1024–1279)
    [1024, ScreenSize.LG],
    [1100, ScreenSize.LG],
    [1279, ScreenSize.LG],
    // Extra large (1280–1535)
    [1280, ScreenSize.XL],
    [1366, ScreenSize.XL],
    [1400, ScreenSize.XL],
    [1440, ScreenSize.XL],
    [1535, ScreenSize.XL],
    // Extra extra large (≥1536)
    [1536, ScreenSize.XXL],
    [1920, ScreenSize.XXL],
    [2560, ScreenSize.XXL],
  ])("detects width %d as %s", (width, expected) => {
    expect(getScreenSize(width)).toBe(expected);
  });
});

describe("Screen Size Store - Enum Values", () => {
  it("should have unique string values", () => {
    const values = Object.values(ScreenSize);
    const unique = new Set(values);
    expect(unique.size).toBe(values.length);
  });

  it("should have correct string constants", () => {
    expect(ScreenSize.XS === "xs").toBe(true);
    expect(ScreenSize.SM === "sm").toBe(true);
    expect(ScreenSize.MD === "md").toBe(true);
    expect(ScreenSize.LG === "lg").toBe(true);
    expect(ScreenSize.XL === "xl").toBe(true);
    expect(ScreenSize.XXL === "2xl").toBe(true);
  });

  it("should return valid enum values for all widths", () => {
    const testWidths = [0, 320, 640, 768, 1024, 1280, 1536, 2560];
    const validSizes = Object.values(ScreenSize);

    testWidths.forEach((width) => {
      const size = getScreenSize(width);
      expect(validSizes).toContain(size);
    });
  });
});
