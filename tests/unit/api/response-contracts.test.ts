/**
 * @file tests/unit/api/response-contracts.test.ts
 * @description API response contract tests: conditional ETag/304, streaming
 * NDJSON/CSV + JSON envelopes, response header merging, and content-length
 * negotiation. Consolidated from the response/streaming/etag unit suites.
 *
 * Features:
 * - Weak collection ETag parsing, If-None-Match lists, and 304/miss behaviour
 * - Dispatcher-level ETag, API versioning, and SSE streaming protection
 * - Streaming export (NDJSON/CSV) and pull-driven streaming JSON writers
 * - Dispatcher response header merge, JSON content-length, compression skip
 */

import { describe, it, expect, vi } from "vitest";
import { _handler } from "@src/routes/api/[...path]/+server";
import type { RequestEvent } from "@sveltejs/kit";
import {
  buildCollectionWeakEtag,
  parseCollectionWeakEtag,
  collectionEtagMatches,
  collectionReprHash,
  tryCollectionNotModified,
  getCollectionIdFromApiPath,
  type CollectionEpochStore,
} from "@src/services/cache/collection-etag";
import {
  streamingExportResponse,
  isChunkedExportResponse,
  isStreamingResponse,
  streamingJsonResponse,
} from "@src/routes/api/[...path]/handlers/streaming";
import { successResponse } from "@src/routes/api/[...path]/handlers/base";
import { handleCompression } from "@src/hooks/handle-compression";
import { mergeResponseHeaders } from "@src/routes/api/[...path]/response-headers";

describe("etag", () => {
  function createEvent(
    path: string,
    method = "GET",
    opts: { ifNoneMatch?: string; body?: string; contentType?: string } = {},
  ): RequestEvent {
    const headers = new Headers();
    if (opts.ifNoneMatch) headers.set("if-none-match", opts.ifNoneMatch);
    if (opts.contentType) headers.set("content-type", opts.contentType);
    // CSRF token to avoid CSRF_VIOLATION on mutating requests
    const csrfToken = "test-csrf-token";

    return {
      url: new URL(`http://localhost/api/${path}`),
      params: { path },
      request: new Request(`http://localhost/api/${path}`, {
        method,
        headers,
        ...(method !== "GET" && method !== "HEAD" ? { body: opts.body || undefined } : {}),
      }),
      locals: {
        user: { _id: "u1", role: "admin", isAdmin: true, permissions: [] },
        tenantId: "test",
        roles: [],
      },
      cookies: {
        get: vi.fn((name: string) => (name === "svelty-csrf" ? csrfToken : null)),
        set: vi.fn(),
        delete: vi.fn(),
      },
    } as unknown as RequestEvent;
  }

  describe("ETag Conditional Requests", () => {
    it("should return ETag header on GET 200 response", async () => {
      // Use settings/public which goes through the full handler chain (no early return)
      const event = createEvent("settings/public");
      const response = await _handler(event);

      expect(response.status).toBe(200);
      expect(response.headers.get("ETag")).toBeTruthy();
      expect(response.headers.get("ETag")).toMatch(/^"[a-f0-9]{16}"$/);
    });

    it("should return 304 when If-None-Match matches ETag", async () => {
      const event1 = createEvent("settings/public");
      const response1 = await _handler(event1);
      const etag = response1.headers.get("ETag")!;

      const event2 = createEvent("settings/public", "GET", { ifNoneMatch: etag });
      const response2 = await _handler(event2);

      expect(response2.status).toBe(304);
      expect(response2.headers.get("ETag")).toBe(etag);
    });

    it("should return 200 when If-None-Match does not match", async () => {
      const event = createEvent("settings/public", "GET", {
        ifNoneMatch: '"different-etag-123"',
      });
      const response = await _handler(event);

      expect(response.status).toBe(200);
      expect(response.headers.get("ETag")).toBeTruthy();
      expect(response.headers.get("ETag")).not.toBe('"different-etag-123"');
    });
  });

  describe("API Versioning", () => {
    it("should include X-API-Version header on GET responses", async () => {
      const event = createEvent("settings/public");
      const response = await _handler(event);

      expect(response.headers.get("X-API-Version")).toBe("1");
    });

    it("should route /api/v1/ paths to the correct handler", async () => {
      const event = createEvent("v1/settings/public");
      const response = await _handler(event);

      expect(response.status).toBe(200);
      expect(response.headers.get("X-API-Version")).toBe("1");
    });

    it("should return 304 for /api/v1/ path with matching ETag", async () => {
      const event1 = createEvent("v1/settings/public");
      const response1 = await _handler(event1);
      const etag = response1.headers.get("ETag")!;

      const event2 = createEvent("v1/settings/public", "GET", {
        ifNoneMatch: etag,
      });
      const response2 = await _handler(event2);

      expect(response2.status).toBe(304);
    });
  });

  describe("ETag Streaming Protection", () => {
    it("should not apply ETag to SSE streaming responses", async () => {
      const event = {
        url: new URL("http://localhost/api/events"),
        params: { path: "events" },
        request: new Request("http://localhost/api/events", { method: "GET" }),
        locals: {
          user: { _id: "u1", role: "admin", isAdmin: true, permissions: [] },
          tenantId: "test",
          roles: [],
        },
        cookies: {
          get: vi.fn(() => null),
          set: vi.fn(),
          delete: vi.fn(),
        },
      } as unknown as RequestEvent;

      const response = await _handler(event);

      // SSE responses should still get version header but no ETag
      expect(response.headers.get("X-API-Version")).toBe("1");
      expect(response.headers.get("ETag")).toBeNull();
    });
  });
});

describe("collection-etag-304", () => {
  // ---------------------------------------------------------------------------
  // In-process epoch store — no DB, no Redis, process-local Map.
  // This is the exact interface the production defaultEpochStore adapts.
  // ---------------------------------------------------------------------------
  function makeStore(initial: Record<string, number> = {}): CollectionEpochStore {
    const epochs = new Map<string, number>(Object.entries(initial));
    return {
      get: (collection) => epochs.get(collection) ?? 0,
      bump: (collection) => {
        const next = (epochs.get(collection) ?? 0) + 1;
        epochs.set(collection, next);
        return next;
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Helper params factory
  // ---------------------------------------------------------------------------
  function params(overrides: Partial<Parameters<typeof tryCollectionNotModified>[0]> = {}) {
    return {
      pathname: "/api/collections/posts",
      search: "",
      ifNoneMatch: null,
      tenantId: null,
      userCacheId: "user-abc",
      store: makeStore(),
      ...overrides,
    };
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------
  describe("Collection weak ETag — parse / build round-trip", () => {
    it("round-trips a well-formed ETag", () => {
      const tag = buildCollectionWeakEtag({
        tenantId: "g",
        collectionId: "posts",
        epoch: 3,
        reprHash: "abcd1234",
      });
      expect(tag).toMatch(/^W\/"cv1\|/);
      const parsed = parseCollectionWeakEtag(tag);
      expect(parsed).toMatchObject({ tenantId: "g", collectionId: "posts", epoch: 3 });
    });

    it("returns null for non-collection ETags", () => {
      expect(parseCollectionWeakEtag('"random-cache-etag"')).toBeNull();
      expect(parseCollectionWeakEtag("")).toBeNull();
    });
  });

  describe("collectionEtagMatches — comma-separated If-None-Match", () => {
    const tag = buildCollectionWeakEtag({
      tenantId: "g",
      collectionId: "posts",
      epoch: 2,
      reprHash: "h1",
    });

    it("matches exact token", () => {
      expect(collectionEtagMatches(tag, tag)).toBe(true);
    });

    it("matches when the ETag appears in a comma-separated list", () => {
      const list = `"other-etag", ${tag}, "yet-another"`;
      expect(collectionEtagMatches(list, tag)).toBe(true);
    });

    it("does not match a stale token", () => {
      const stale = buildCollectionWeakEtag({
        tenantId: "g",
        collectionId: "posts",
        epoch: 1,
        reprHash: "h1",
      });
      expect(collectionEtagMatches(stale, tag)).toBe(false);
    });
  });

  describe("tryCollectionNotModified — 304 / miss behaviour", () => {
    it("returns null when If-None-Match is absent", () => {
      expect(tryCollectionNotModified(params({ ifNoneMatch: null }))).toBeNull();
      expect(tryCollectionNotModified(params({ ifNoneMatch: "" }))).toBeNull();
    });

    it("returns null for non-collection ETags (plain response-cache ETags)", () => {
      expect(tryCollectionNotModified(params({ ifNoneMatch: '"abc123"' }))).toBeNull();
    });

    it("returns a 304 Response with X-Cache: COL-304 on ETag match", () => {
      const store = makeStore({ posts: 1 });
      // Build the exact ETag the server would have sent on the previous response.
      const etag = buildCollectionWeakEtag({
        tenantId: "g",
        collectionId: "posts",
        epoch: 1,
        reprHash: collectionReprHash("/api/collections/posts", "", "user-abc"),
      });

      const result = tryCollectionNotModified(params({ ifNoneMatch: etag, store }));

      expect(result).not.toBeNull();
      expect(result?.status).toBe(304);
      expect(result?.headers.get("X-Cache")).toBe("COL-304");
      expect(result?.headers.get("ETag")).toBe(etag);
    });

    it("returns null (miss) after epoch advances — client must re-fetch", () => {
      const store = makeStore({ posts: 1 });
      const staleEtag = buildCollectionWeakEtag({
        tenantId: "g",
        collectionId: "posts",
        epoch: 1,
        reprHash: collectionReprHash("/api/collections/posts", "", "user-abc"),
      });

      // Simulate a write — bump the epoch.
      store.bump("posts");

      const result = tryCollectionNotModified(params({ ifNoneMatch: staleEtag, store }));
      expect(result).toBeNull();
    });

    it("excludes /api/collections/{id}/export from ETag negotiation", () => {
      expect(getCollectionIdFromApiPath("/api/collections/posts/export")).toBeNull();
    });

    it("excludes bypass=true even with a matching ETag", () => {
      const store = makeStore({ posts: 1 });
      const etag = buildCollectionWeakEtag({
        tenantId: "g",
        collectionId: "posts",
        epoch: 1,
        reprHash: collectionReprHash("/api/collections/posts", "", "user-abc"),
      });
      const result = tryCollectionNotModified(params({ ifNoneMatch: etag, store, bypass: true }));
      expect(result).toBeNull();
    });
  });
});

describe("collection-export-stream", () => {
  // ---------------------------------------------------------------------------
  // Helper: drain a ReadableStream into a raw string
  // ---------------------------------------------------------------------------
  async function drainText(response: Response): Promise<string> {
    const reader = response.body!.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((acc, c) => acc + c.length, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(merged);
  }

  // ---------------------------------------------------------------------------
  // Test data
  // ---------------------------------------------------------------------------
  async function* makeRecords(count: number): AsyncGenerator<Record<string, unknown>> {
    for (let i = 0; i < count; i++) {
      yield { id: i, name: `item-${i}`, value: i * 10 };
    }
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------
  describe("streamingExportResponse — NDJSON", () => {
    it("sets the correct Content-Type for ndjson", () => {
      const response = streamingExportResponse(makeRecords(5), {
        format: "ndjson",
        filename: "test-export.ndjson",
      });
      expect(response.headers.get("content-type")).toContain("ndjson");
    });

    it("sets Content-Disposition to attachment with the given filename", () => {
      const response = streamingExportResponse(makeRecords(5), {
        format: "ndjson",
        filename: "my-export.ndjson",
      });
      const cd = response.headers.get("content-disposition") || "";
      expect(cd).toContain("attachment");
      expect(cd).toContain("my-export.ndjson");
    });

    it("streams all records as newline-delimited JSON", async () => {
      const response = streamingExportResponse(makeRecords(10), {
        format: "ndjson",
        filename: "test.ndjson",
      });
      const body = await drainText(response);
      const lines = body.trim().split("\n").filter(Boolean);
      expect(lines).toHaveLength(10);
      // Every line must be valid JSON
      for (let i = 0; i < lines.length; i++) {
        const parsed = JSON.parse(lines[i]);
        expect(parsed.id).toBe(i);
      }
    });

    it("does NOT truncate at 1000 rows — streams all 1500 records", async () => {
      const response = streamingExportResponse(makeRecords(1500), {
        format: "ndjson",
        filename: "large.ndjson",
      });
      const body = await drainText(response);
      const lines = body.trim().split("\n").filter(Boolean);
      expect(lines).toHaveLength(1500);
    });
  });

  describe("streamingExportResponse — CSV", () => {
    it("sets the correct Content-Type for csv", () => {
      const response = streamingExportResponse(makeRecords(3), {
        format: "csv",
        filename: "test.csv",
        columns: ["id", "name", "value"],
      });
      expect(response.headers.get("content-type")).toContain("text/csv");
    });

    it("emits a CSV header row followed by data rows", async () => {
      const response = streamingExportResponse(makeRecords(3), {
        format: "csv",
        filename: "test.csv",
        columns: ["id", "name", "value"],
      });
      const body = await drainText(response);
      const lines = body.trim().split("\n").filter(Boolean);
      // First line is header
      expect(lines[0]).toBe("id,name,value");
      expect(lines).toHaveLength(4); // header + 3 data rows
    });
  });

  describe("isChunkedExportResponse", () => {
    it("returns true for responses with x-export-format header", () => {
      const r = new Response(null, { headers: { "x-export-format": "ndjson" } });
      expect(isChunkedExportResponse(r)).toBe(true);
    });

    it("returns true for ndjson Content-Type", () => {
      const r = new Response(null, { headers: { "content-type": "application/x-ndjson" } });
      expect(isChunkedExportResponse(r)).toBe(true);
    });

    it("returns true for text/csv Content-Type", () => {
      const r = new Response(null, { headers: { "content-type": "text/csv; charset=utf-8" } });
      expect(isChunkedExportResponse(r)).toBe(true);
    });

    it("returns true for Content-Disposition attachment (any format)", () => {
      const r = new Response(null, {
        headers: { "content-disposition": 'attachment; filename="data.json"' },
      });
      expect(isChunkedExportResponse(r)).toBe(true);
    });

    it("returns false for a standard JSON API response", () => {
      const r = new Response('{"success":true}', {
        headers: { "content-type": "application/json" },
      });
      expect(isChunkedExportResponse(r)).toBe(false);
    });
  });
});

describe("streaming-json-response", () => {
  async function* rows(n: number) {
    for (let i = 0; i < n; i++) yield { _id: String(i), n: i };
  }

  describe("streamingJsonResponse", () => {
    it("emits the same envelope as the legacy writer", async () => {
      const body = await streamingJsonResponse(rows(2), 2).text();
      expect(body).toBe(
        '{"success":true,"data":[{"_id":"0","n":0},{"_id":"1","n":1}],"metadata":{"totalCount":2,"returned":2}}',
      );
    });

    it("omits metadata when no totalCount is given", async () => {
      const body = await streamingJsonResponse([{ a: 1 }]).text();
      expect(body).toBe('{"success":true,"data":[{"a":1}]}');
    });

    it("stops at maxItems and reports the returned count", async () => {
      const body = await streamingJsonResponse(rows(10), 10, { maxItems: 3 }).text();
      expect(body).toBe(
        '{"success":true,"data":[{"_id":"0","n":0},{"_id":"1","n":1},{"_id":"2","n":2}],"metadata":{"totalCount":10,"returned":3}}',
      );
    });

    it("keeps partial data and appends the error marker when the iterator throws", async () => {
      async function* failing() {
        yield { ok: 1 };
        throw new Error("cursor exploded");
      }
      const body = await streamingJsonResponse(failing()).text();
      expect(body).toBe('{"success":true,"data":[{"ok":1}],"error":"Stream interrupted"}');
    });

    it("backs up the consumer without timer sleeps (500 items in well under a second)", async () => {
      // The legacy writer slept a fixed 10 ms whenever the queue was full
      // (HWM = 1), i.e. ≥ 5 s for 500 items; pull-driven streaming must be
      // bounded by the consumer, not by a per-item timer.
      const started = Date.now();
      const body = await streamingJsonResponse(rows(500), 500).text();
      const elapsed = Date.now() - started;
      expect(body.length).toBeGreaterThan(5000);
      expect(elapsed).toBeLessThan(1500);
    });
  });

  describe("isStreamingResponse", () => {
    it("flags the chunked JSON stream as non-bufferable", async () => {
      const response = streamingJsonResponse(rows(2), 2);
      expect(response.headers.get("transfer-encoding")).toBe("chunked");
      expect(isStreamingResponse(response)).toBe(true);
      await response.text();
    });

    it("does not flag a buffered JSON response", () => {
      const response = new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json" },
      });
      expect(isStreamingResponse(response)).toBe(false);
    });

    it("flags server-sent events", () => {
      const response = new Response("data: {}\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
      expect(isStreamingResponse(response)).toBe(true);
    });

    it("flags export streams too — they claim chunked transfer as well", async () => {
      const response = streamingExportResponse([{ a: 1 }], {
        format: "ndjson",
        filename: "export.ndjson",
      });
      expect(isChunkedExportResponse(response)).toBe(true);
      // `streamingExportResponse()` sets `Transfer-Encoding: chunked`, so the chunked
      // predicate matches too; the dispatcher skips buffering when either matches.
      expect(isStreamingResponse(response)).toBe(true);
      await response.text();
    });
  });
});

describe("json-response-headers", () => {
  describe("successResponse Content-Length", () => {
    it("sets content-length to the UTF-8 byte size of the JSON body", () => {
      const event = { locals: {} } as RequestEvent;
      const res = successResponse(event, { success: true, data: { _id: "a" } }, 201);
      const len = Number(res.headers.get("content-length"));
      expect(len).toBeGreaterThan(0);
      expect(len).toBe(Buffer.byteLength((event.locals as { apiBody?: string }).apiBody || ""));
    });
  });

  describe("handleCompression collection mutations", () => {
    it("returns the inner response untouched for POST /api/collections", async () => {
      const inner = new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      });
      const event = {
        locals: { __flags: { isStatic: false, isTestMode: false } },
        request: { method: "POST", headers: new Headers({ "accept-encoding": "gzip, br" }) },
        url: new URL("http://127.0.0.1/api/collections/Articles"),
      };
      const res = await handleCompression({
        event: event as unknown as RequestEvent,
        resolve: async () => inner,
      });
      expect(res).toBe(inner);
      expect(res.headers.get("content-encoding")).toBeNull();
    });
  });
});

describe("dispatcher-header-merge", () => {
  describe("dispatcher response header merge", () => {
    it("keeps the dispatcher default when a handler header collides case-insensitively", () => {
      const merged = mergeResponseHeaders(
        { "Cache-Control": "private, must-revalidate", "X-API-Version": "1", ETag: '"abc"' },
        new Headers({ "cache-control": "public, max-age=60", "x-request-id": "rid-1" }),
      );

      expect(merged["Cache-Control"]).toBe("private, must-revalidate");
      expect(merged["cache-control"]).toBeUndefined();
      expect(merged.ETag).toBe('"abc"');
      expect(merged["x-request-id"]).toBe("rid-1");
    });

    it("copies every novel header when nothing collides", () => {
      const merged = mergeResponseHeaders(
        { "X-API-Version": "1" },
        new Headers({ "content-type": "application/json", "x-total-count": "7" }),
      );

      expect(merged["content-type"]).toBe("application/json");
      expect(merged["x-total-count"]).toBe("7");
      expect(merged["X-API-Version"]).toBe("1");
    });
  });
});
