/**
 * @file tests/unit/hooks/compression-and-turbo-precompress.test.ts
 * @description Unit tests for handleCompression `__fastBody` zero-clone sync fast path
 * and serveTurboCacheEntry lazy pre-compression & variant reuse.
 *
 * Features:
 * - Zero-clone sync compression in `handleCompression` when `Response.__fastBody` is a string or Uint8Array
 * - Clean fallback to `response.clone()` when `__fastBody` is absent
 * - Lazy one-time compression and `Uint8Array` reference reuse in `serveTurboCacheEntry` (standard + fast-lane)
 * - Skip gates for `< 1024 B` payloads, `HEAD` requests, and `304 Not Modified` responses
 */

import { beforeAll, describe, expect, it, vi } from "vitest";
import { gunzipSync } from "node:zlib";
import type { RequestEvent } from "@sveltejs/kit";
import { handleCompression, hasNativeCompression } from "@src/hooks/handle-compression";
import { serveTurboCacheEntry } from "@src/hooks/handle-turbo-get";
import type { CachedResponseEntry } from "@src/services/cache/response-cache";

type FastResponseShape = Response & {
  __fastBody?: string | Uint8Array;
  __fastHeaders?: Record<string, string | string[]>;
};

function makeJsonPayload(repeatCount: number): string {
  return JSON.stringify({
    status: "ok",
    items: Array.from({ length: repeatCount }, (_, i) => ({
      id: `entry-${i}`,
      title: `SveltyCMS Turbo Compression Benchmark Item ${i}`,
      collection: "articles",
      tags: ["turbo", "compression", "precompress"],
    })),
  });
}

function createCompressionEvent(acceptEncoding = "gzip"): RequestEvent {
  const url = new URL("http://localhost/api/articles");
  const request = new Request(url.toString(), {
    method: "GET",
    headers: { "Accept-Encoding": acceptEncoding },
  });

  return {
    url,
    request,
    locals: {
      __flags: {
        isStatic: false,
        isApi: true,
        isBootstrap: false,
        isPublic: false,
        isTestMode: false,
      },
    },
    cookies: {
      get: vi.fn(() => null),
      set: vi.fn(),
      delete: vi.fn(),
    },
    params: {},
    route: { id: "/api/articles" },
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent;
}

function createTurboEvent(options: {
  method?: string;
  acceptEncoding?: string;
  ifNoneMatch?: string;
  isFastLane?: boolean;
}) {
  const url = new URL("http://localhost/api/collections/articles");
  const headers = new Headers();
  if (options.acceptEncoding !== undefined) {
    headers.set("Accept-Encoding", options.acceptEncoding);
  }
  if (options.ifNoneMatch !== undefined) {
    headers.set("If-None-Match", options.ifNoneMatch);
  }

  return {
    url,
    request: new Request(url.toString(), {
      method: options.method ?? "GET",
      headers,
    }),
    locals: options.isFastLane ? { __isFastLane: true } : {},
  };
}

function makeCachedEntry(body: string, etag = '"etag-turbo-1"'): CachedResponseEntry {
  const buffer = Buffer.from(body, "utf-8");
  return {
    body,
    etag,
    buffer,
    byteLength: buffer.byteLength,
  };
}

async function ensureNativeCompressionReady(): Promise<void> {
  if (hasNativeCompression()) return;
  await handleCompression({
    event: createCompressionEvent("gzip"),
    resolve: async () => new Response(null, { status: 204 }),
  });
}

beforeAll(async () => {
  await ensureNativeCompressionReady();
});

describe("handleCompression — __fastBody zero-clone fast path", () => {
  it("compresses a string __fastBody without calling response.clone()", async () => {
    expect(hasNativeCompression()).toBe(true);

    const payload = makeJsonPayload(25);
    const byteLength = Buffer.byteLength(payload, "utf8");
    const response = new Response(payload, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(byteLength),
      },
    }) as FastResponseShape;
    response.__fastBody = payload;

    const cloneSpy = vi.spyOn(response, "clone");

    const out = await handleCompression({
      event: createCompressionEvent("gzip"),
      resolve: async () => response,
    });

    expect(cloneSpy).not.toHaveBeenCalled();
    expect(out.status).toBe(200);
    expect(out.headers.get("Content-Encoding")).toBe("gzip");
    expect(out.headers.get("X-Compression-Algorithm")).toBe("gzip");

    const compressedBytes = Buffer.from(await out.arrayBuffer());
    expect(compressedBytes.byteLength).toBeLessThan(byteLength);
    expect(gunzipSync(compressedBytes).toString("utf8")).toBe(payload);
  });

  it("compresses a Uint8Array __fastBody without calling response.clone()", async () => {
    expect(hasNativeCompression()).toBe(true);

    const payload = makeJsonPayload(25);
    const rawBytes = new TextEncoder().encode(payload);
    const response = new Response(rawBytes, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(rawBytes.byteLength),
      },
    }) as FastResponseShape;
    response.__fastBody = rawBytes;

    const cloneSpy = vi.spyOn(response, "clone");

    const out = await handleCompression({
      event: createCompressionEvent("gzip"),
      resolve: async () => response,
    });

    expect(cloneSpy).not.toHaveBeenCalled();
    expect(out.headers.get("Content-Encoding")).toBe("gzip");

    const compressedBytes = Buffer.from(await out.arrayBuffer());
    expect(gunzipSync(compressedBytes).toString("utf8")).toBe(payload);
  });

  it("falls back to response.clone() when __fastBody is absent", async () => {
    expect(hasNativeCompression()).toBe(true);

    const payload = makeJsonPayload(25);
    const byteLength = Buffer.byteLength(payload, "utf8");
    const response = new Response(payload, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(byteLength),
      },
    });

    const cloneSpy = vi.spyOn(response, "clone");

    const out = await handleCompression({
      event: createCompressionEvent("gzip"),
      resolve: async () => response,
    });

    expect(cloneSpy).toHaveBeenCalledTimes(1);
    expect(out.headers.get("Content-Encoding")).toBe("gzip");

    const compressedBytes = Buffer.from(await out.arrayBuffer());
    expect(gunzipSync(compressedBytes).toString("utf8")).toBe(payload);
  });
});

describe("serveTurboCacheEntry — lazy pre-compression and variant reuse", () => {
  it("warms gzip variant asynchronously on first hit and reuses the exact Uint8Array reference (standard Response)", async () => {
    expect(hasNativeCompression()).toBe(true);

    const payload = makeJsonPayload(25);
    const entry = makeCachedEntry(payload);
    expect(entry.compressed).toBeUndefined();

    // First hit stays non-blocking (uncompressed) and schedules microtask warm-up
    const warmRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip" }),
      entry,
    ) as FastResponseShape;
    expect(warmRes.status).toBe(200);
    expect(warmRes.headers.get("Content-Encoding")).toBeNull();

    // Flush microtask warm-up
    await Promise.resolve();
    const cachedVariant = entry.compressed?.gzip;
    expect(cachedVariant).toBeInstanceOf(Uint8Array);

    const secondRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip" }),
      entry,
    ) as FastResponseShape;
    expect(secondRes.headers.get("Content-Encoding")).toBe("gzip");
    expect(secondRes.__fastBody).toBe(cachedVariant);

    const bytes = Buffer.from(await secondRes.arrayBuffer());
    expect(gunzipSync(bytes).toString("utf8")).toBe(payload);

    const thirdRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip" }),
      entry,
    ) as FastResponseShape;
    expect(thirdRes.headers.get("Content-Encoding")).toBe("gzip");
    expect(entry.compressed?.gzip).toBe(cachedVariant);
    expect(thirdRes.__fastBody).toBe(cachedVariant);
  });

  it("warms gzip variant asynchronously on first hit and reuses the exact Uint8Array reference (__isFastLane: true)", async () => {
    expect(hasNativeCompression()).toBe(true);

    const payload = makeJsonPayload(25);
    const entry = makeCachedEntry(payload);
    expect(entry.compressed).toBeUndefined();

    const warmRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip", isFastLane: true }),
      entry,
    ) as FastResponseShape;
    expect(warmRes.status).toBe(200);
    expect(warmRes.__fastHeaders?.["content-encoding"]).toBeUndefined();

    await Promise.resolve();
    const cachedVariant = entry.compressed?.gzip;
    expect(cachedVariant).toBeInstanceOf(Uint8Array);
    expect(gunzipSync(Buffer.from(cachedVariant!)).toString("utf8")).toBe(payload);

    const secondRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip", isFastLane: true }),
      entry,
    ) as FastResponseShape;
    expect(secondRes.status).toBe(200);
    expect(secondRes.__fastHeaders?.["content-encoding"]).toBe("gzip");
    expect(secondRes.__fastHeaders?.["content-length"]).toBe(String(cachedVariant!.byteLength));
    expect(entry.compressed?.gzip).toBe(cachedVariant);
    expect(secondRes.__fastBody).toBe(cachedVariant);
  });

  it("skips compression for payloads under 1024 B on both standard and fast-lane paths", async () => {
    const smallPayload = JSON.stringify({ ok: true, id: "tiny" });
    expect(Buffer.byteLength(smallPayload, "utf-8")).toBeLessThan(1024);

    const standardEntry = makeCachedEntry(smallPayload);
    const standardRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip" }),
      standardEntry,
    );
    expect(standardRes.headers.get("Content-Encoding")).toBeNull();
    expect(standardEntry.compressed).toBeUndefined();
    expect(await standardRes.text()).toBe(smallPayload);

    const fastEntry = makeCachedEntry(smallPayload);
    const fastRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip", isFastLane: true }),
      fastEntry,
    ) as FastResponseShape;
    expect(fastRes.__fastHeaders?.["content-encoding"]).toBeUndefined();
    expect(fastEntry.compressed).toBeUndefined();
    expect(fastRes.__fastHeaders?.["content-length"]).toBe(
      String(Buffer.byteLength(smallPayload, "utf-8")),
    );
  });

  it("skips compression and returns empty body for HEAD requests on both standard and fast-lane paths", async () => {
    const payload = makeJsonPayload(25);

    const standardEntry = makeCachedEntry(payload);
    const standardRes = serveTurboCacheEntry(
      createTurboEvent({ method: "HEAD", acceptEncoding: "gzip" }),
      standardEntry,
    );
    expect(standardRes.status).toBe(200);
    expect(standardRes.headers.get("Content-Encoding")).toBeNull();
    expect(standardEntry.compressed).toBeUndefined();
    expect(await standardRes.text()).toBe("");

    const fastEntry = makeCachedEntry(payload);
    const fastRes = serveTurboCacheEntry(
      createTurboEvent({ method: "HEAD", acceptEncoding: "gzip", isFastLane: true }),
      fastEntry,
    ) as FastResponseShape;
    expect(fastRes.status).toBe(200);
    expect(fastRes.__fastHeaders?.["content-encoding"]).toBeUndefined();
    expect(fastRes.__fastHeaders?.["content-length"]).toBe("0");
    expect(fastRes.__fastBody).toBe("");
    expect(fastEntry.compressed).toBeUndefined();
  });

  it("returns 304 Not Modified with empty body without compressing on matching ETag", async () => {
    const payload = makeJsonPayload(25);
    const etag = '"etag-304-test"';

    const standardEntry = makeCachedEntry(payload, etag);
    const standardRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip", ifNoneMatch: etag }),
      standardEntry,
    );
    expect(standardRes.status).toBe(304);
    expect(standardEntry.compressed).toBeUndefined();
    expect(await standardRes.text()).toBe("");

    const fastEntry = makeCachedEntry(payload, etag);
    const fastRes = serveTurboCacheEntry(
      createTurboEvent({ acceptEncoding: "gzip", ifNoneMatch: etag, isFastLane: true }),
      fastEntry,
    ) as FastResponseShape;
    expect(fastRes.status).toBe(304);
    expect(fastRes.__fastBody).toBe("");
    expect(fastEntry.compressed).toBeUndefined();
  });
});
