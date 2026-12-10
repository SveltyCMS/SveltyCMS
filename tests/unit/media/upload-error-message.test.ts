/**
 * @vitest-environment node
 * @file tests/unit/media/upload-error-message.test.ts
 * @description Unit tests for upload HTTP 403/401 error extraction and media write gating (F-007).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractUploadErrorMessage, hasMediaWriteAccess } from "@utils/media/media-utils";

describe("extractUploadErrorMessage (F-007)", () => {
  it("extracts JSON message without altering explicit permission errors", () => {
    const msg = extractUploadErrorMessage(
      403,
      JSON.stringify({ success: false, message: "Insufficient permissions: media:write required" }),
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
