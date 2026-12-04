/**
 * @file src/utils/media/download.ts
 * @description Shared browser download primitives for media assets.
 *
 * Features:
 * - One anchor implementation for the gallery page, grid and table (no duplicated fallbacks)
 * - Typed `DownloadTooLargeError` so callers can explain the in-memory limit in plain English
 * - `readBoundedBlob()` streams a response body and cancels it the moment it exceeds the bound
 * - AbortSignal-aware reads (timeouts surface as `AbortError` / `TimeoutError`)
 */

import { mediaUrl, resolveMediaPublicPath } from "@utils/media/media-utils";
import type { MediaBase, MediaImage, MediaItem } from "@utils/media/media-models";

/** Largest archive the browser may hold in memory before it is handed to the download manager. */
export const MAX_INLINE_DOWNLOAD_BYTES = 256 * 1024 * 1024;

export type MediaDownloadResult = { ok: true } | { ok: false; reason: "missing-url" };

/**
 * Public URL for the original asset, falling back to its stored path.
 *
 * The gallery rows type `_id`/timestamps as optional, so the cast mirrors the
 * long-standing call sites in `+page.svelte`, `media-grid.svelte` and
 * `media-table.svelte` rather than widening `mediaUrl`'s `MediaItem` contract.
 */
export function mediaDownloadHref(file: MediaBase | MediaImage): string {
  return mediaUrl(file as MediaItem) || resolveMediaPublicPath(file);
}

/**
 * Trigger the browser's download flow for one asset.
 *
 * Deliberately side-effect free (no toast): callers own the user-facing message
 * when the asset carries no URL.
 */
export function triggerMediaDownload(
  file: MediaBase | MediaImage,
  href: string = mediaDownloadHref(file),
): MediaDownloadResult {
  if (!href || typeof document === "undefined") {
    return { ok: false, reason: "missing-url" };
  }

  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = file.filename || "download";
  anchor.rel = "noopener noreferrer";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  return { ok: true };
}

/** Raised when a response body would exceed the in-memory download budget. */
export class DownloadTooLargeError extends Error {
  /** Bytes observed (declared `Content-Length` or streamed so far). */
  readonly sizeBytes: number;
  /** The bound that was exceeded. */
  readonly limitBytes: number;

  constructor(sizeBytes: number, limitBytes: number = MAX_INLINE_DOWNLOAD_BYTES) {
    super(`Download is ${sizeBytes} bytes, over the ${limitBytes}-byte limit`);
    this.name = "DownloadTooLargeError";
    this.sizeBytes = sizeBytes;
    this.limitBytes = limitBytes;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Read a response into a Blob without ever holding more than `maxBytes`.
 *
 * A declared `Content-Length` over the bound fails before the first read; a
 * streamed body is counted chunk by chunk and its reader is cancelled as soon
 * as the running total crosses the bound. Responses without a readable stream
 * fall back to `blob()` plus a post-hoc size check.
 */
export async function readBoundedBlob(
  response: Response,
  maxBytes: number = MAX_INLINE_DOWNLOAD_BYTES,
  signal?: AbortSignal,
): Promise<Blob> {
  const body = response.body;

  const cancelBody = async () => {
    await body?.cancel().catch(() => {});
  };

  try {
    throwIfAborted(signal);
  } catch (err) {
    await cancelBody();
    throw err;
  }

  const declaredHeader = response.headers.get("Content-Length");
  const declaredLength = declaredHeader ? Number.parseInt(declaredHeader, 10) : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    // Do not drain an archive we have already decided not to keep: cancelling
    // closes the server stream and lets its cleanup handler delete the temp file.
    await cancelBody();
    throw new DownloadTooLargeError(declaredLength, maxBytes);
  }

  if (!body) {
    const blob = await response.blob();
    throwIfAborted(signal);
    if (blob.size > maxBytes) throw new DownloadTooLargeError(blob.size, maxBytes);
    return blob;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  const cancelReader = () => {
    // The stream may already be errored by the abort signal; cancellation is best-effort.
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancelReader, { once: true });

  try {
    for (;;) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DownloadTooLargeError(received, maxBytes);
      }
      chunks.push(value);
    }
    throwIfAborted(signal);
  } finally {
    signal?.removeEventListener("abort", cancelReader);
  }

  return new Blob(chunks as BlobPart[], {
    type: response.headers.get("Content-Type") ?? "",
  });
}
