/**
 * @file tests/unit/media/media-format-alignment.test.ts
 * @description MEDIA-05 — bytes, extension and MIME must always agree.
 *
 * Animated GIFs were re-encoded to WebP/JPEG by the browser optimizer while the
 * original `.gif` name (and `image/gif` type) was kept, so the stored bytes
 * disagreed with the file the server advertised. These are the pure decisions
 * both the browser optimizer and the server-side image editor share.
 */

import { describe, expect, it } from "vitest";
import {
  alignMediaFilenameExtension,
  browserOptimizationSupported,
  resolveManipulationEncoding,
} from "@utils/media/media-format";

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
