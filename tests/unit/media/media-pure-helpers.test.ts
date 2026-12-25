/**
 * @file tests/unit/media/media-pure-helpers.test.ts
 * @description Focal-point normalization, worker concurrency bounds, and media format alignment.
 *
 * Features:
 * - focal-point: merged suite preserved verbatim under its stem describe
 * - media-concurrency: merged suite preserved verbatim under its stem describe
 * - media-format-alignment: merged suite preserved verbatim under its stem describe
 */

import { describe, expect, it } from "vitest";
import { normalizeFocalPercent } from "@utils/media/focal-point";
import {
  MAX_MEDIA_CONCURRENCY,
  resolveMediaConcurrency,
} from "../../../src/utils/media/media-concurrency";
import {
  alignMediaFilenameExtension,
  browserOptimizationSupported,
  resolveManipulationEncoding,
} from "@utils/media/media-format";

describe("focal-point", () => {
  describe("normalizeFocalPercent", () => {
    it("defaults a missing point to the center", () => {
      expect(normalizeFocalPercent(null)).toEqual({ x: 50, y: 50 });
      expect(normalizeFocalPercent(undefined)).toEqual({ x: 50, y: 50 });
    });

    it("keeps integer percentages", () => {
      expect(normalizeFocalPercent({ x: 35, y: 70 })).toEqual({ x: 35, y: 70 });
      expect(normalizeFocalPercent({ x: 1, y: 1 })).toEqual({ x: 1, y: 1 });
    });

    it("scales a 0–1 fraction up to a percentage", () => {
      expect(normalizeFocalPercent({ x: 0.5, y: 0.25 })).toEqual({ x: 50, y: 25 });
    });

    it("clamps out of range values", () => {
      expect(normalizeFocalPercent({ x: -10, y: 140 })).toEqual({ x: 0, y: 100 });
    });

    it("falls back to the center for non-finite values", () => {
      expect(normalizeFocalPercent({ x: NaN, y: 50 })).toEqual({ x: 50, y: 50 });
      expect(normalizeFocalPercent({ x: Infinity, y: 0 })).toEqual({ x: 50, y: 50 });
    });

    it("scales both axes when either axis is a fraction, then clamps", () => {
      expect(normalizeFocalPercent({ x: 0.5, y: 2 })).toEqual({ x: 50, y: 100 });
    });

    it("keeps integer 0 and 1 on the percent scale", () => {
      expect(normalizeFocalPercent({ x: 0, y: 1 })).toEqual({ x: 0, y: 1 });
    });

    it("rounds a fractional percentage", () => {
      expect(normalizeFocalPercent({ x: 33.6, y: 66.4 })).toEqual({ x: 34, y: 66 });
    });
  });
});

describe("media-concurrency", () => {
  describe("media-concurrency — resolveMediaConcurrency", () => {
    it.each([undefined, null, Number.NaN, 0, -3, Number.POSITIVE_INFINITY, "", "abc"])(
      "falls back to the caller default for %s",
      (configured) => {
        expect(resolveMediaConcurrency(configured, 4)).toBe(4);
      },
    );

    it("keeps a valid configured value", () => {
      expect(resolveMediaConcurrency(4, 2)).toBe(4);
    });

    it("caps an oversized configured value at the hard ceiling", () => {
      expect(resolveMediaConcurrency(100, 4)).toBe(MAX_MEDIA_CONCURRENCY);
      expect(MAX_MEDIA_CONCURRENCY).toBe(8);
    });

    it("floors fractional values", () => {
      expect(resolveMediaConcurrency(8.9, 4)).toBe(8);
    });

    it("uses the fallback when flooring a sub-1 fraction would yield zero", () => {
      expect(resolveMediaConcurrency(0.5, 2)).toBe(2);
    });

    it("never returns fewer than one worker", () => {
      expect(resolveMediaConcurrency(0, 0)).toBe(1);
    });
  });
});

describe("media-format-alignment", () => {
  describe("alignMediaFilenameExtension", () => {
    it("rewrites a mismatched extension to the detected MIME", () => {
      // WebP bytes that arrived under a `.gif` name (canvas re-encode).
      expect(alignMediaFilenameExtension("loop.gif", "image/webp")).toBe("loop.webp");
      expect(alignMediaFilenameExtension("photo.png", "image/jpeg")).toBe("photo.jpg");
    });

    it("adds an extension when the name has none", () => {
      expect(alignMediaFilenameExtension("download", "image/jpeg")).toBe("download.jpg");
    });

    it("keeps an already-correct extension (including jpeg aliases)", () => {
      expect(alignMediaFilenameExtension("photo.jpg", "image/jpeg")).toBe("photo.jpg");
      expect(alignMediaFilenameExtension("photo.jpeg", "image/jpeg")).toBe("photo.jpeg");
      expect(alignMediaFilenameExtension("photo.PNG", "image/png")).toBe("photo.PNG");
      expect(alignMediaFilenameExtension("doc.pdf", "application/pdf")).toBe("doc.pdf");
    });

    it("leaves the name alone for an unknown MIME", () => {
      expect(alignMediaFilenameExtension("blob.bin", "application/octet-stream")).toBe("blob.bin");
    });
  });

  describe("browserOptimizationSupported", () => {
    it("never sends a GIF through the canvas re-encoder", () => {
      expect(browserOptimizationSupported("image/gif")).toBe(false);
      expect(browserOptimizationSupported("IMAGE/GIF")).toBe(false);
    });

    it("optimizes static raster images", () => {
      expect(browserOptimizationSupported("image/jpeg")).toBe(true);
      expect(browserOptimizationSupported("image/png")).toBe(true);
      expect(browserOptimizationSupported("image/webp")).toBe(true);
    });

    it("never sends SVG (would rasterize vector art)", () => {
      expect(browserOptimizationSupported("image/svg+xml")).toBe(false);
    });
  });

  describe("resolveManipulationEncoding", () => {
    it("keeps GIF output as GIF instead of silently writing JPEG bytes", () => {
      expect(resolveManipulationEncoding({ ext: "gif", mime: "image/gif", pages: 1 })).toEqual({
        refuse: false,
        format: "gif",
        ext: "gif",
        mime: "image/gif",
      });
    });

    it("refuses animated sources (the editor cannot preserve frames)", () => {
      const decision = resolveManipulationEncoding({ ext: "gif", mime: "image/gif", pages: 4 });
      expect(decision.refuse).toBe(true);
      expect(decision.reason).toMatch(/animated/i);
    });

    it("maps the remaining encoders and defaults unknown sources to JPEG", () => {
      expect(resolveManipulationEncoding({ ext: "png", mime: "image/png" })).toMatchObject({
        format: "png",
        ext: "png",
        mime: "image/png",
      });
      expect(resolveManipulationEncoding({ ext: "webp", mime: "image/webp" })).toMatchObject({
        format: "webp",
        ext: "webp",
        mime: "image/webp",
      });
      expect(resolveManipulationEncoding({ ext: "bmp", mime: "image/bmp" })).toMatchObject({
        format: "jpeg",
        ext: "jpg",
        mime: "image/jpeg",
      });
    });
  });
});
