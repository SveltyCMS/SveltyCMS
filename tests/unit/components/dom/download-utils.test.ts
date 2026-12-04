/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/download-utils.test.ts
 * @description Behavioural tests for the shared media download helper.
 *
 * ### Features:
 * - missing-URL results are reported instead of creating an anchor
 * - a declared `Content-Length` over the bound fails before the body is read
 * - a streamed body is cancelled and rejected as soon as it crosses the bound
 * - an already-aborted signal rejects before any read
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DownloadTooLargeError,
  readBoundedBlob,
  triggerMediaDownload,
} from "@utils/media/download";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("triggerMediaDownload", () => {
  it("creates, clicks and removes an anchor for a download URL", () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const result = triggerMediaDownload(
      { filename: "photo.png" } as never,
      "https://cdn.example.test/photo.png",
    );

    expect(result).toEqual({ ok: true });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("reports a missing URL without touching the document", () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const result = triggerMediaDownload({ filename: "photo.png" } as never, "");

    expect(result).toEqual({ ok: false, reason: "missing-url" });
    expect(clickSpy).not.toHaveBeenCalled();
  });
});

describe("readBoundedBlob", () => {
  it("rejects a declared Content-Length above the bound before reading", async () => {
    const response = new Response(new Uint8Array(4), {
      headers: { "Content-Length": "100" },
    });

    await expect(readBoundedBlob(response, 10)).rejects.toBeInstanceOf(DownloadTooLargeError);
  });

  it("cancels a streamed body that crosses the bound", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
        controller.enqueue(new Uint8Array(4));
        // Left open so the helper's `reader.cancel()` reaches the source.
      },
      cancel() {
        cancelled = true;
      },
    });

    await expect(readBoundedBlob(new Response(stream), 5)).rejects.toMatchObject({
      name: "DownloadTooLargeError",
      sizeBytes: 8,
      limitBytes: 5,
    });
    expect(cancelled).toBe(true);
  });

  it("returns a Blob when the streamed body stays within the bound", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.enqueue(new Uint8Array([5, 6, 7, 8]));
        controller.close();
      },
    });

    const blob = await readBoundedBlob(new Response(stream), 10);
    expect(blob.size).toBe(8);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      readBoundedBlob(new Response(new Uint8Array(1)), 10, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
