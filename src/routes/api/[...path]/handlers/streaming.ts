/**
 * @file src/routes/api/[...path]/handlers/streaming.ts
 * @description Streaming response utilities — JSON chunks for large datasets and Server-Sent Events for real-time updates.
 *
 * Features:
 * - Streaming JSON arrays (lower TTFB, reduced memory for large responses)
 * - NDJSON / CSV cursor exports (chunked, backpressure-aware)
 * - Backpressure-aware chunking with configurable safety limits
 * - Graceful error handling — sends partial data + error marker on failure
 * - Client disconnect detection via AbortSignal
 * - Server-Sent Events (SSE) helper for real-time push streams
 */

import { logger } from "@utils/logger";
import { safeContentDispositionFilename } from "@utils/security/constants";
import {
  csvRowFromRecord,
  encodeCsvHeader,
  encodeNdjsonLine,
  exportContentType,
  type CollectionExportFormat,
} from "@utils/export-encode";
// ─── Streaming JSON Response ─────────────────────────────────────────────────

const SHARED_TEXT_ENCODER = new TextEncoder();
const OPEN_DATA_CHUNK = SHARED_TEXT_ENCODER.encode('{"success":true,"data":[');
const COMMA_CHUNK = SHARED_TEXT_ENCODER.encode(",");
const STREAM_ERROR_CHUNK = SHARED_TEXT_ENCODER.encode('],"error":"Stream interrupted"}');

/**
 * Reusable encoding buffer for high-throughput stream serialization.
 * Avoids per-record Uint8Array allocations when record size fits within 64KB.
 */
const POOL_BUFFER_SIZE = 65536;
const encodePoolBuffer = new Uint8Array(POOL_BUFFER_SIZE);

/**
 * Efficiently encodes a string to a Uint8Array, utilizing the pool buffer for
 * small-to-medium records (avoiding new Uint8Array header/buffer allocation overhead).
 */
function encodeOptimized(str: string): Uint8Array {
  // If string length in UTF-8 might exceed the pool, fall back to direct encode
  if (str.length * 3 > POOL_BUFFER_SIZE) {
    return SHARED_TEXT_ENCODER.encode(str);
  }
  const result = SHARED_TEXT_ENCODER.encodeInto(str, encodePoolBuffer);
  // Return a subarray slice of the exact written bytes
  return encodePoolBuffer.slice(0, result.written);
}

/** True when the source exposes an async iterator (DB cursor/generator) rather than a plain array. */
function isAsyncIterableSource(source: unknown): source is AsyncIterable<unknown> {
  return (
    typeof (source as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

/** Normalize an async-iterable-or-array source to one iterator; `pull()` awaits either protocol. */
function toStreamIterator(
  source: AsyncIterable<unknown> | Iterable<unknown>,
): AsyncIterator<unknown> | Iterator<unknown> {
  return isAsyncIterableSource(source) ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
}

/**
 * Creates a streaming JSON response from an async iterable or array.
 *
 * @param iterator - Async iterable (cursor, generator) or plain array
 * @param totalCount - Optional total count included in response metadata
 * @param options - Streaming options for safety limits and backpressure
 */
export function streamingJsonResponse(
  iterator: AsyncIterable<any> | any[],
  totalCount?: number,
  options: {
    maxItems?: number;
  } = {},
) {
  const { maxItems = Infinity } = options;
  const iter = toStreamIterator(iterator);

  let itemCount = 0;
  let first = true;
  let done = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Opening bracket (pre-encoded zero-allocation chunk)
      controller.enqueue(OPEN_DATA_CHUNK);
    },

    /**
     * Pull-driven: the stream calls this only when its queue wants data, so
     * backpressure is the stream's own model — no timers. The previous
     * `start()`-loop slept a hard-coded 10 ms whenever `desiredSize <= 0`
     * (HWM defaults to 1), which cost 8–15 ms per large list response.
     */
    async pull(controller) {
      if (done) return;
      if (itemCount >= maxItems) {
        finishJsonStream(controller, totalCount, itemCount);
        done = true;
        return;
      }

      let step: IteratorResult<unknown>;
      try {
        step = await iter.next();
      } catch (err) {
        logger.error("[Streaming] Error during JSON stream:", err);
        // Send partial data with an error marker rather than corrupting the JSON
        try {
          controller.enqueue(STREAM_ERROR_CHUNK);
        } catch {
          /* already closed */
        }
        controller.close();
        done = true;
        return;
      }

      if (step.done) {
        finishJsonStream(controller, totalCount, itemCount);
        done = true;
        return;
      }

      if (!first) controller.enqueue(COMMA_CHUNK);
      controller.enqueue(encodeOptimized(JSON.stringify(step.value)));
      first = false;
      itemCount++;
    },

    cancel() {
      done = true;
      void (iter as { return?: () => unknown }).return?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/json",
      "Transfer-Encoding": "chunked",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-cache",
    },
  });
}

/** Closing bracket + optional metadata — identical bytes to the legacy writer. */
function finishJsonStream(
  controller: ReadableStreamDefaultController<Uint8Array>,
  totalCount: number | undefined,
  itemCount: number,
): void {
  const metadata =
    totalCount !== undefined
      ? `,"metadata":{"totalCount":${totalCount},"returned":${itemCount}}`
      : "";
  controller.enqueue(SHARED_TEXT_ENCODER.encode(`]${metadata}}`));
  controller.close();
}

/**
 * Convenience wrapper for streaming plain arrays (non-async iterables).
 */
export function streamingArrayResponse(
  items: any[],
  totalCount?: number,
  options?: { maxItems?: number },
) {
  return streamingJsonResponse(items, totalCount, options);
}
const NEWLINE_CHUNK = SHARED_TEXT_ENCODER.encode("\n");

export interface StreamingExportOptions {
  format: CollectionExportFormat;
  filename: string;
  columns?: readonly string[];
  maxItems?: number;
}

/**
 * Stream collection entries as NDJSON or CSV from a DB cursor / async iterable.
 * Does not buffer the full result set — each record is encoded and enqueued.
 */
/** True when the dispatcher must not buffer the body to compute an ETag. */
export function isChunkedExportResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type") || "";
  return (
    !!response.headers.get("x-export-format") ||
    contentType.includes("ndjson") ||
    contentType.includes("text/csv") ||
    (response.headers.get("content-disposition") || "").includes("attachment")
  );
}

/** True when the dispatcher must not buffer the body: SSE or any chunked transfer. */
export function isStreamingResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type") || "";
  // `streamingJsonResponse()` streams with an `application/json` content type plus
  // `Transfer-Encoding: chunked`, which `isChunkedExportResponse()` does not match.
  return (
    contentType.includes("text/event-stream") ||
    (response.headers.get("transfer-encoding") || "").toLowerCase().includes("chunked")
  );
}

export function streamingExportResponse(
  iterator: AsyncIterable<any> | any[],
  options: StreamingExportOptions,
): Response {
  const { format, filename, columns = [], maxItems = Infinity } = options;
  const isCsv = format === "csv";
  const iter = toStreamIterator(iterator);
  let itemCount = 0;
  let done = false;

  // Pull-driven (2026-09-28): the cursor advances only when the stream wants a
  // record, so backpressure is structural — the previous `start()`-loop yielded
  // `setTimeout(0)` per record, a per-row tax on every large export.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (isCsv) {
        controller.enqueue(SHARED_TEXT_ENCODER.encode(encodeCsvHeader(columns)));
      }
    },

    async pull(controller) {
      if (done) return;
      if (itemCount >= maxItems) {
        finishExportStream(controller, isCsv, itemCount);
        done = true;
        return;
      }

      let step: IteratorResult<unknown>;
      try {
        step = await iter.next();
      } catch (err) {
        logger.error("[StreamingExport] Error during export stream:", err);
        controller.close();
        done = true;
        return;
      }

      if (step.done) {
        finishExportStream(controller, isCsv, itemCount);
        done = true;
        return;
      }

      const record =
        step.value && typeof step.value === "object"
          ? (step.value as Record<string, unknown>)
          : { value: step.value };
      controller.enqueue(
        encodeOptimized(isCsv ? csvRowFromRecord(record, columns) : encodeNdjsonLine(record)),
      );
      itemCount++;
    },

    cancel() {
      done = true;
      void (iter as { return?: () => unknown }).return?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": exportContentType(format),
      "Content-Disposition": `attachment; filename="${safeContentDispositionFilename(filename)}"`,
      "Transfer-Encoding": "chunked",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "X-Export-Format": format,
    },
  });
}

/** Empty-NDJSON newline, then close — identical bytes to the legacy writer. */
function finishExportStream(
  controller: ReadableStreamDefaultController<Uint8Array>,
  isCsv: boolean,
  itemCount: number,
): void {
  if (!isCsv && itemCount === 0) {
    controller.enqueue(NEWLINE_CHUNK);
  }
  controller.close();
}
