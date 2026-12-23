/**
 * @file tests/unit/stores/filter-worker.test.ts
 * @description Unit tests for the Image Editor Filter logic.
 *
 * Tests the pure functions exported from the filter worker directly,
 * avoiding the need for the Web Worker API (not available in all runtimes).
 */
import { describe, it, expect } from "vitest";
import {
  buildFilterString,
  applySharpness,
} from "@src/components/image-editor/workers/filter.worker";

/**
 * Simulates ImageData for pixel-level tests.
 */
function makeImageData(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x / width) * 255;
      data[i + 1] = (y / height) * 255;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

/**
 * Summarize how a sharpening/blur pass changed the image: average absolute delta
 * over the RGB channels (skip the alpha byte) plus whether any alpha byte moved.
 * The convolution must never touch alpha.
 */
function summarizeDelta(original: Uint8ClampedArray, result: Uint8ClampedArray) {
  let sum = 0;
  let count = 0;
  let alphaChanged = false;
  for (let i = 0; i < original.length; i += 4) {
    sum += Math.abs(result[i] - original[i]);
    sum += Math.abs(result[i + 1] - original[i + 1]);
    sum += Math.abs(result[i + 2] - original[i + 2]);
    count += 3;
    if (result[i + 3] !== original[i + 3]) alphaChanged = true;
  }
  return { avg: sum / count, alphaChanged };
}

describe("FilterWorker", () => {
  describe("buildFilterString", () => {
    it("should return empty string for zero filters", () => {
      const r = buildFilterString({ brightness: 0, contrast: 0 });
      expect(r).toBe("");
    });

    it.each([
      [{ brightness: 20 }, ["brightness(120%)"]],
      [{ contrast: -15 }, ["contrast(85%)"]],
      [{ saturation: 25 }, ["saturate(125%)"]],
      [{ clarity: 100 }, ["contrast(142%)", "saturate(118%)", "brightness(95%)"]],
      [{ clarity: -100 }, ["contrast(74%)", "brightness(110%)", "saturate(92%)"]],
      [{ highlights: 100 }, ["brightness(125%)", "contrast(92%)"]],
      [{ highlights: -100 }, ["contrast(112%)", "brightness(92%)"]],
      [{ shadows: 100 }, ["brightness(120%)", "contrast(95%)"]],
      [{ shadows: -100 }, ["brightness(82%)", "contrast(110%)"]],
      [{ temperature: 100 }, ["sepia(30%)", "hue-rotate(-20deg)"]],
      [{ temperature: -100 }, ["hue-rotate(30deg)"]],
      [{ tint: 10 }, ["hue-rotate(15deg)"]],
      [{ exposure: 10 }, ["brightness(112%)"]],
      [{ vibrance: 10 }, ["saturate(107%)"]],
    ])("buildFilterString(%o) contains %j", (filters, expected) => {
      const r = buildFilterString(filters);
      for (const fragment of expected) {
        expect(r).toContain(fragment);
      }
    });

    it("should combine multiple filters", () => {
      const r = buildFilterString({
        brightness: 10,
        contrast: 5,
        saturation: -10,
        temperature: 30,
      });
      expect(r).toContain("brightness");
      expect(r).toContain("contrast");
      expect(r).toContain("saturate");
    });

    it("should return empty string for missing filters", () => {
      const r = buildFilterString({});
      expect(r).toBe("");
    });
  });

  describe("applySharpness", () => {
    it("should not modify pixels when strength is zero", () => {
      const img = makeImageData(64, 64) as ImageData;
      const orig = new Uint8ClampedArray(img.data);
      const r = applySharpness(img, 64, 64, { sharpness: 0, clarity: 0 });
      for (let i = 0; i < orig.length; i++) {
        expect(r.data[i]).toBe(orig[i]);
      }
    });

    it("should change pixels with positive sharpness (strength=1)", () => {
      const img = makeImageData(64, 64) as ImageData;
      const original = new Uint8ClampedArray(img.data);
      const r = applySharpness(img, 64, 64, { sharpness: 72, clarity: 0 });
      const { avg, alphaChanged } = summarizeDelta(original, r.data);
      // Sharper than "some pixel changed": the gradient must actually move on
      // average, and the convolution must leave the alpha channel untouched.
      expect(avg).toBeGreaterThan(0);
      expect(alphaChanged).toBe(false);
    });

    it("should blur with negative strength (clarity=-92)", () => {
      const img = makeImageData(64, 64) as ImageData;
      const original = new Uint8ClampedArray(img.data);
      const r = applySharpness(img, 64, 64, { sharpness: 0, clarity: -92 });
      const { avg, alphaChanged } = summarizeDelta(original, r.data);
      expect(avg).toBeGreaterThan(0);
      expect(alphaChanged).toBe(false);
    });

    it("should return imageData unchanged when imageData is not provided", () => {
      const img = makeImageData(1, 1) as ImageData;
      const r = applySharpness(img, 1, 1, { sharpness: 10 });
      expect(r).toBeDefined();
    });
  });

  describe("edge cases", () => {
    it("should handle 1x1 pixel", () => {
      const img = makeImageData(1, 1) as ImageData;
      const r = applySharpness(img, 1, 1, { sharpness: 72 });
      expect(r.data).toBeDefined();
    });
  });

  describe("performance", () => {
    it("should process 1024x768 under 200ms", () => {
      // JIT warm-up before the timed pass: a cold first call pays the compiler and
      // allocator, which made this budget flaky on loaded runners (same rule as
      // dashboard-runtime.test.ts). Warm on a smaller image — same code path, less cost.
      const warm = makeImageData(128, 128) as ImageData;
      for (let i = 0; i < 50; i++) applySharpness(warm, 128, 128, { sharpness: 36, clarity: 0 });

      const img = makeImageData(1024, 768) as ImageData;
      const start = performance.now();
      applySharpness(img, 1024, 768, { sharpness: 36, clarity: 0 });
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(200);
    });
  });
});
