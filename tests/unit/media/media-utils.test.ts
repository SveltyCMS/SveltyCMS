/**
 * @file tests/unit/media/media-utils.test.ts
 * @description Client-safe media utilities, upload error extraction/write gating, and preview/asset URL resolution.
 *
 * Features:
 * - media-utils: original suite (kept verbatim)
 * - upload-error-message: merged suite preserved verbatim under its stem describe
 * - media-preview-urls: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import {
  getMimeType,
  isAllowedUploadMime,
  getExtensionFromMimeType,
  sanitizedFilename,
  validateFile,
  validateBuffer,
  resolveMediaRelPath,
  buildOriginalRelPath,
  clampManipulatedDimensions,
  mediaDisplayUrl,
  extractUploadErrorMessage,
  hasMediaWriteAccess,
  mediaPreviewCandidates,
  mediaThumbnailUrl,
  mediaUrl,
} from "../../../src/utils/media/media-utils";
import { publicEnv } from "@src/stores/global-settings.svelte";
import type { MediaItem } from "../../../src/utils/media/media-models";

describe("media-utils — MIME lookup", () => {
  it("returns correct MIME for known extensions", () => {
    expect(getMimeType("photo.jpg")).toBe("image/jpeg");
    expect(getMimeType("image.png")).toBe("image/png");
    expect(getMimeType("doc.pdf")).toBe("application/pdf");
    expect(getMimeType("song.mp3")).toBe("audio/mpeg");
    expect(getMimeType("video.mp4")).toBe("video/mp4");
    expect(getMimeType("data.json")).toBe("application/json");
  });

  it("maps upload-allowlist aliases", () => {
    expect(getMimeType("scan.tif")).toBe("image/tiff");
    expect(getMimeType("clip.m4v")).toBe("video/mp4");
    expect(getMimeType("audio.oga")).toBe("audio/ogg");
    expect(getMimeType("archive.gz")).toBe("application/gzip");
    expect(getMimeType("photo.heic")).toBe("image/heic");
  });

  it("is case-insensitive", () => {
    expect(getMimeType("PHOTO.JPG")).toBe("image/jpeg");
    expect(getMimeType("Image.PnG")).toBe("image/png");
  });

  it("reads the extension from a path, not directory dots", () => {
    expect(getMimeType("global/ab.hash/original/hero.webp")).toBe("image/webp");
    expect(getMimeType("C:\\media\\foo.bar\\photo.jpg")).toBe("image/jpeg");
    expect(getMimeType("C:\\media\\foo.bar\\noext")).toBeNull();
  });

  it("returns null for unknown extension", () => {
    expect(getMimeType("file.xyz")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(getMimeType("")).toBeNull();
  });
});

describe("media-utils — upload allowlist", () => {
  it("allows CMS media types including HEIC/AVIF aliases", () => {
    expect(isAllowedUploadMime("image/jpeg")).toBe(true);
    expect(isAllowedUploadMime("image/avif")).toBe(true);
    expect(isAllowedUploadMime("image/heic")).toBe(true);
    expect(isAllowedUploadMime("image/svg+xml")).toBe(true);
    expect(isAllowedUploadMime("application/pdf")).toBe(true);
    expect(isAllowedUploadMime("audio/flac")).toBe(true);
  });

  it("strips RFC 7231 parameters before matching", () => {
    expect(isAllowedUploadMime("image/jpeg; charset=binary")).toBe(true);
  });

  it("rejects scriptable and office types", () => {
    expect(isAllowedUploadMime("text/html")).toBe(false);
    expect(isAllowedUploadMime("text/javascript")).toBe(false);
    expect(isAllowedUploadMime("application/xml")).toBe(false);
    expect(isAllowedUploadMime("application/msword")).toBe(false);
    expect(isAllowedUploadMime("application/octet-stream")).toBe(false);
  });
});

describe("media-utils — reverse MIME lookup", () => {
  it("returns extension from MIME type", () => {
    expect(getExtensionFromMimeType("image/jpeg")).toBe("jpeg");
    expect(getExtensionFromMimeType("image/png")).toBe("png");
    expect(getExtensionFromMimeType("application/pdf")).toBe("pdf");
  });

  it("returns false for unknown MIME", () => {
    expect(getExtensionFromMimeType("application/unknown")).toBe(false);
  });
});

describe("media-utils — filename sanitization", () => {
  it("splits filename into name and ext", () => {
    const result = sanitizedFilename("my photo.jpg");
    expect(result.name).toBe("my photo");
    expect(result.ext).toBe("jpg");
  });

  it("handles filenames without extension", () => {
    const result = sanitizedFilename("noext");
    expect(result.name).toBe("noext");
    expect(result.ext).toBe("");
  });

  it("throws on invalid input", () => {
    expect(() => sanitizedFilename("")).toThrow("Invalid filename");
  });
});

describe("media-utils — output dimension clamp", () => {
  it("leaves dimensions below the cap untouched", () => {
    expect(clampManipulatedDimensions(1920, 1080, 6000)).toEqual({ width: 1920, height: 1080 });
  });

  it("scales the longest edge down and preserves aspect ratio", () => {
    expect(clampManipulatedDimensions(12000, 8000, 6000)).toEqual({
      width: 6000,
      height: 4000,
    });
    expect(clampManipulatedDimensions(3000, 12000, 6000)).toEqual({
      width: 1500,
      height: 6000,
    });
  });

  it("never produces a zero-pixel edge", () => {
    expect(clampManipulatedDimensions(12000, 1, 10)).toEqual({ width: 10, height: 1 });
  });

  it("passes invalid dimensions through for the caller to validate", () => {
    expect(clampManipulatedDimensions(0, 100, 6000)).toEqual({ width: 0, height: 100 });
    expect(clampManipulatedDimensions(Number.NaN, 100, 6000)).toEqual({
      width: Number.NaN,
      height: 100,
    });
  });
});

describe("media-utils — path resolution", () => {
  it("builds hash-based original path", () => {
    const p = buildOriginalRelPath("abc123def", "photo.jpg");
    expect(p).toBe("global/abc123def/original/photo-abc123def.jpg");
  });

  it("resolves legacy hash rows", () => {
    const result = resolveMediaRelPath({
      path: "global/abc123",
      hash: "abc123",
      filename: "photo.jpg",
    });
    expect(result).toBe("global/abc123/original/photo-abc123.jpg");
  });

  it("strips path traversal segments from filename", () => {
    const posix = buildOriginalRelPath("abc123def", "../../etc/passwd.jpg");
    expect(posix).toBe("global/abc123def/original/passwd-abc123def.jpg");

    const win = buildOriginalRelPath("abc123def", "..\\..\\windows\\system32\\cmd.exe");
    expect(win).toBe("global/abc123def/original/cmd-abc123def.exe");
  });
});

describe("media-utils — gallery display URL", () => {
  it("prefers a named thumbnail over the original", () => {
    expect(
      mediaDisplayUrl(
        {
          url: "/files/global/original/hero.jpg",
          thumbnails: {
            thumbnail: { url: "/files/global/thumbnail/hero.jpg" },
            sm: { url: "/files/global/sm/hero.jpg" },
          },
        },
        "sm",
      ),
    ).toBe("/files/global/sm/hero.jpg");
  });

  it("falls back thumbnail → sm → md → original", () => {
    expect(
      mediaDisplayUrl({
        url: "/files/original.jpg",
        thumbnails: { md: { url: "/files/md.jpg" } },
      }),
    ).toBe("/files/md.jpg");
    expect(mediaDisplayUrl({ url: "/files/original.jpg" })).toBe("/files/original.jpg");
    expect(mediaDisplayUrl({})).toBe("");
  });

  it("uses the server-normalized thumbnail field", () => {
    expect(
      mediaDisplayUrl({
        url: "/files/original.jpg",
        thumbnail: { url: "/files/thumb.jpg" },
      }),
    ).toBe("/files/thumb.jpg");
  });
});

describe("media-utils — validation", () => {
  it("validateFile accepts valid file", () => {
    const file = new File(["test"], "photo.jpg", { type: "image/jpeg" });
    expect(validateFile(file, /^image\//).valid).toBe(true);
  });

  it("validateFile rejects wrong type", () => {
    const file = new File(["test"], "doc.pdf", { type: "application/pdf" });
    expect(validateFile(file, /^image\//).valid).toBe(false);
  });

  it("validateBuffer accepts valid buffer", () => {
    expect(validateBuffer(Buffer.from("test"), "photo.jpg", /^image\//).valid).toBe(true);
  });
});

describe("upload-error-message", () => {
  describe("extractUploadErrorMessage (F-007)", () => {
    it("extracts JSON message without altering explicit permission errors", () => {
      const msg = extractUploadErrorMessage(
        403,
        JSON.stringify({
          success: false,
          message: "Insufficient permissions: media:write required",
        }),
        "Upload failed",
      );
      expect(msg).toBe("Insufficient permissions: media:write required");
      expect(msg).not.toMatch(/sign in again/i);
    });

    it("returns permission-denied fallback on 403 when response is HTML or empty", () => {
      const fromEmpty = extractUploadErrorMessage(403, "", "Upload failed");
      const fromHtml = extractUploadErrorMessage(403, "<!DOCTYPE html><html>Forbidden</html>");
      for (const msg of [fromEmpty, fromHtml]) {
        expect(msg).toMatch(/403/);
        expect(msg).toMatch(/permission/i);
        expect(msg).not.toMatch(/sign in again/i);
      }
    });

    it("distinguishes 401 authentication errors from 403 authorization errors", () => {
      const msg = extractUploadErrorMessage(401, "", "Upload failed");
      expect(msg).toMatch(/401/);
      expect(msg).toMatch(/authentication required/i);
    });

    it("falls back to prefix + status for unexpected errors", () => {
      expect(extractUploadErrorMessage(500, "{malformed", "Stream upload failed")).toBe(
        "Stream upload failed (500)",
      );
    });
  });

  describe("hasMediaWriteAccess (F-007)", () => {
    it("respects explicit server-resolved canWriteMedia boolean", () => {
      expect(hasMediaWriteAccess({ canWriteMedia: false, isAdmin: true })).toBe(false);
      expect(hasMediaWriteAccess({ canWriteMedia: true, user: { role: "guest" } })).toBe(true);
    });

    it("denies reviewer and guest roles when canWriteMedia is absent", () => {
      expect(hasMediaWriteAccess({ isAdmin: false, user: { role: "reviewer" } })).toBe(false);
      expect(hasMediaWriteAccess({ isAdmin: false, user: { role: "guest" } })).toBe(false);
    });

    it("checks explicit permission arrays when present", () => {
      expect(
        hasMediaWriteAccess({
          isAdmin: false,
          user: { role: "editor", permissions: ["media:read"] },
        }),
      ).toBe(false);
      expect(
        hasMediaWriteAccess({
          isAdmin: false,
          user: { role: "editor", permissions: ["media:write"] },
        }),
      ).toBe(true);
    });
  });

  describe("uploadMediaFilesHandle propagates 403 JSON reason (F-007)", () => {
    const OriginalXHR = globalThis.XMLHttpRequest;

    beforeEach(() => {
      class MockForbiddenXHR {
        status = 403;
        responseText = JSON.stringify({ message: "Forbidden: missing media:write permission" });
        upload = { onprogress: null as null | ((e: ProgressEvent) => void) };
        onload: null | (() => void) = null;
        onerror: null | (() => void) = null;
        onabort: null | (() => void) = null;
        open = vi.fn();
        setRequestHeader = vi.fn();
        send = vi.fn(() => {
          queueMicrotask(() => this.onload?.());
        });
        abort = vi.fn();
      }
      vi.stubGlobal("XMLHttpRequest", MockForbiddenXHR);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      if (OriginalXHR) {
        globalThis.XMLHttpRequest = OriginalXHR;
      }
    });

    it("preserves server 403 message instead of generic Upload failed (403)", async () => {
      const { uploadMediaFilesHandle } = await import("@utils/media/upload-client");
      const file = new File(["hello"], "small.png", { type: "image/png" });
      const handle = uploadMediaFilesHandle([file], { formActionUrl: "/mediagallery?/upload" });
      const res = await handle.promise;
      expect(res.success).toBe(false);
      expect(res.message).toBe("Forbidden: missing media:write permission");
    });
  });
});

describe("media-preview-urls", () => {
  const MEDIA_SERVER = "https://media.example.com";

  /** Minimal media record for `mediaUrl()` — only `url` is read on these paths. */
  function original(url: string): MediaItem {
    return { url } as unknown as MediaItem;
  }

  afterEach(() => {
    publicEnv.MEDIASERVER_URL = undefined;
  });

  describe("mediaUrl — media server handling", () => {
    it("leaves absolute URLs untouched", () => {
      publicEnv.MEDIASERVER_URL = MEDIA_SERVER;

      expect(mediaUrl(original("https://cdn.example.com/global/hero.jpg"))).toBe(
        "https://cdn.example.com/global/hero.jpg",
      );
      expect(mediaUrl(original("http://cdn.example.com/global/hero.jpg"))).toBe(
        "http://cdn.example.com/global/hero.jpg",
      );
    });

    it("prefixes relative /files/ URLs when a media server is configured", () => {
      publicEnv.MEDIASERVER_URL = `${MEDIA_SERVER}/`;

      expect(mediaUrl(original("/files/global/hash/original/hero.jpg"))).toBe(
        `${MEDIA_SERVER}/files/global/hash/original/hero.jpg`,
      );
      expect(mediaUrl(original("global/hash/original/hero.jpg"))).toBe(
        `${MEDIA_SERVER}/files/global/hash/original/hero.jpg`,
      );
    });

    it("returns the relative URL when no media server is configured", () => {
      expect(mediaUrl(original("/files/global/hash/original/hero.jpg"))).toBe(
        "/files/global/hash/original/hero.jpg",
      );
      expect(mediaUrl(original("global/hash/original/hero.jpg"))).toBe(
        "/files/global/hash/original/hero.jpg",
      );
    });

    it("resolves a requested size through the same helper", () => {
      publicEnv.MEDIASERVER_URL = MEDIA_SERVER;

      const item = {
        type: "image",
        url: "/files/global/original/hero.jpg",
        thumbnails: { sm: { url: "/files/global/sm/hero.jpg" } },
      } as unknown as MediaItem;

      expect(mediaUrl(item, "sm")).toBe(`${MEDIA_SERVER}/files/global/sm/hero.jpg`);
    });
  });

  describe("mediaThumbnailUrl — document previews", () => {
    it("never falls back to the original document URL", () => {
      expect(mediaThumbnailUrl({ url: "/files/global/report.pdf" })).toBe("");
      expect(
        mediaThumbnailUrl({
          url: "/files/global/report.pdf",
          thumbnail: { url: "/files/global/report-normalized.jpg" },
        }),
      ).toBe("");
    });

    it("returns the first available derivative", () => {
      expect(
        mediaThumbnailUrl({
          url: "/files/global/report.pdf",
          thumbnails: { md: { url: "/files/global/md.jpg" } },
        }),
      ).toBe("/files/global/md.jpg");
    });
  });

  describe("mediaPreviewCandidates — rendition ladder", () => {
    const item = {
      url: "/files/global/original/hero.jpg",
      thumbnail: { url: "/files/global/normalized.jpg" },
      thumbnails: {
        thumbnail: { url: "/files/global/thumbnail.jpg" },
        sm: { url: "/files/global/sm.jpg" },
        md: { url: "/files/global/md.jpg" },
        lg: { url: "/files/global/lg.jpg" },
      },
    };

    it("starts with the preferred size, then thumbnail → sm → md → lg", () => {
      expect(mediaPreviewCandidates(item, "md")).toEqual([
        "/files/global/md.jpg",
        "/files/global/thumbnail.jpg",
        "/files/global/sm.jpg",
        "/files/global/lg.jpg",
      ]);
    });

    it("appends the normalized thumbnail and original only when asked", () => {
      expect(mediaPreviewCandidates(item, "thumbnail")).toEqual([
        "/files/global/thumbnail.jpg",
        "/files/global/sm.jpg",
        "/files/global/md.jpg",
        "/files/global/lg.jpg",
      ]);

      expect(mediaPreviewCandidates(item, "thumbnail", { includeOriginal: true })).toEqual([
        "/files/global/thumbnail.jpg",
        "/files/global/sm.jpg",
        "/files/global/md.jpg",
        "/files/global/lg.jpg",
        "/files/global/normalized.jpg",
        "/files/global/original/hero.jpg",
      ]);
    });

    it("resolves every candidate through the media server", () => {
      publicEnv.MEDIASERVER_URL = MEDIA_SERVER;

      expect(mediaPreviewCandidates(item, "sm")).toEqual([
        `${MEDIA_SERVER}/files/global/sm.jpg`,
        `${MEDIA_SERVER}/files/global/thumbnail.jpg`,
        `${MEDIA_SERVER}/files/global/md.jpg`,
        `${MEDIA_SERVER}/files/global/lg.jpg`,
      ]);
    });

    it("drops empty and duplicate URLs", () => {
      expect(
        mediaPreviewCandidates(
          {
            url: "/files/global/original/hero.jpg",
            thumbnail: { url: "/files/global/original/hero.jpg" },
            thumbnails: {
              thumbnail: { url: "" },
              sm: { url: "/files/global/sm.jpg" },
              md: { url: "/files/global/sm.jpg" },
            },
          },
          "thumbnail",
          { includeOriginal: true },
        ),
      ).toEqual(["/files/global/sm.jpg", "/files/global/original/hero.jpg"]);
    });
  });

  describe("mediaDisplayUrl — absolute candidates", () => {
    it("leaves an absolute derivative untouched when a media server is configured", () => {
      publicEnv.MEDIASERVER_URL = MEDIA_SERVER;

      expect(
        mediaDisplayUrl({
          url: "/files/global/original/hero.jpg",
          thumbnails: { sm: { url: "https://cdn.example.com/global/sm.jpg" } },
        }),
      ).toBe("https://cdn.example.com/global/sm.jpg");
    });
  });
});
