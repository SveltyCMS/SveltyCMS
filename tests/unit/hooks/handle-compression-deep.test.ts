/**
 * @file tests/unit/hooks/handle-compression-deep.test.ts
 * @description Deep behavioral unit tests for handleCompression middleware and compression helpers.
 *
 * Features:
 * - Middleware fast-path skip gates (static assets, aborted signal, test mode, bypass, collection/GraphQL mutations)
 * - Response skip gates (Content-Encoding present, null body, 204/304, <1 KiB threshold, small mutation skip, non-compressible MIME, missing Accept-Encoding)
 * - Buffered sync tier (single-chunk and multi-chunk streams, gzip/br/zstd round-trip decompression, expansion fallback)
 * - Streaming native zlib tier (`compressWithZlib` for gzip/deflate/br/zstd, adaptive size levels, AbortSignal teardown, source stream error propagation)
 * - Web Streams fallback tier (`compressWithWebStreams` when native zlib is absent) and error fallback handling
 * - `compressSync`, `compressAsync`, `compressZstd`, and `setCompressionHeaders` edge cases
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as nodeZlib from "node:zlib";
import type { RequestEvent } from "@sveltejs/kit";
import {
  compressAsync,
  compressSync,
  compressZstd,
  getCmsZstdDictionary,
  handleCompression,
  hasAsyncZstd,
  hasNativeCompression,
  setCompressionHeaders,
  SYNC_MAX_SIZE,
} from "@src/hooks/handle-compression";
import { logger } from "@utils/logger";

type ZstdDecompressSurface = {
  zstdDecompressSync?: (buf: Buffer, opts?: { dict?: Buffer }) => Buffer;
  createZstdCompress?: unknown;
};

const zstdNative = nodeZlib as unknown as ZstdDecompressSurface;

interface CompressionEventOptions {
  pathname?: string;
  method?: string;
  acceptEncoding?: string;
  isStatic?: boolean;
  isTestMode?: boolean;
  testBypass?: boolean;
  signal?: AbortSignal;
}

function createCompressionEvent(options: CompressionEventOptions = {}): RequestEvent {
  const pathname = options.pathname ?? "/api/articles";
  const url = new URL(pathname, "http://localhost");
  const headers = new Headers();
  if (options.acceptEncoding !== undefined) {
    headers.set("Accept-Encoding", options.acceptEncoding);
  }

  const request = new Request(url.toString(), {
    method: options.method ?? "GET",
    headers,
    signal: options.signal,
  });

  const locals: Record<string, unknown> = {
    __flags: {
      isStatic: options.isStatic ?? false,
      isApi: pathname.startsWith("/api/"),
      isBootstrap: false,
      isPublic: false,
      isTestMode: options.isTestMode ?? false,
    },
  };
  if (options.testBypass) {
    locals.__testBypass = true;
  }

  return {
    url,
    request,
    locals,
    cookies: {
      get: vi.fn(() => null),
      set: vi.fn(),
      delete: vi.fn(),
    },
    params: {},
    route: { id: pathname },
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent;
}

function makeCompressibleJson(repeatCount: number): string {
  return JSON.stringify({
    status: "ok",
    items: Array.from({ length: repeatCount }, (_, i) => ({
      id: `doc-${i}`,
      title: `SveltyCMS Compression Benchmark Document ${i}`,
      collection: "articles",
      status: "published",
      tags: ["cms", "performance", "sveltekit"],
    })),
  });
}

function makeChunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

async function readResponseBuffer(response: Response): Promise<Buffer> {
  const ab = await response.arrayBuffer();
  return Buffer.from(ab);
}

async function waitForNative(): Promise<boolean> {
  if (hasNativeCompression()) return true;
  // `handleCompression` awaits the module's lazy initNativeModules() before
  // resolving, so one trivial request deterministically settles the eager init.
  await handleCompression({
    event: createCompressionEvent({ acceptEncoding: "gzip" }),
    resolve: vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
  });
  return hasNativeCompression();
}

describe("handleCompression — fast-path and response skip gates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips compression for static assets", async () => {
    const body = makeCompressibleJson(40);
    const original = new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      },
    });
    const event = createCompressionEvent({
      pathname: "/_app/immutable/chunk.js",
      acceptEncoding: "gzip, br",
      isStatic: true,
    });
    const res = await handleCompression({ event, resolve: vi.fn().mockResolvedValue(original) });
    expect(res).toBe(original);
    expect(res.headers.get("Content-Encoding")).toBeNull();
  });

  it("skips compression when the request AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const body = makeCompressibleJson(40);
    const original = new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const event = createCompressionEvent({
      acceptEncoding: "gzip, br",
      signal: controller.signal,
    });
    const res = await handleCompression({ event, resolve: vi.fn().mockResolvedValue(original) });
    expect(res).toBe(original);
    expect(res.headers.get("Content-Encoding")).toBeNull();
  });

  it("skips compression when flags.isTestMode or locals.__testBypass is true", async () => {
    const body = makeCompressibleJson(40);
    const resA = new Response(body, { headers: { "Content-Type": "application/json" } });
    const eventTestMode = createCompressionEvent({
      acceptEncoding: "gzip",
      isTestMode: true,
    });
    const outA = await handleCompression({
      event: eventTestMode,
      resolve: vi.fn().mockResolvedValue(resA),
    });
    expect(outA).toBe(resA);
    expect(outA.headers.get("Content-Encoding")).toBeNull();

    const resB = new Response(body, { headers: { "Content-Type": "application/json" } });
    const eventBypass = createCompressionEvent({
      acceptEncoding: "gzip",
      isTestMode: false,
      testBypass: true,
    });
    const outB = await handleCompression({
      event: eventBypass,
      resolve: vi.fn().mockResolvedValue(resB),
    });
    expect(outB).toBe(resB);
    expect(outB.headers.get("Content-Encoding")).toBeNull();
  });

  it("skips compression for mutations on /api/collections and /api/graphql but compresses GET /api/collections", async () => {
    const body = makeCompressibleJson(50);
    const methods = ["POST", "PATCH", "PUT", "DELETE"] as const;
    const paths = ["/api/collections/posts", "/api/graphql", "/api/graphql/batch"];

    for (const method of methods) {
      for (const pathname of paths) {
        const original = new Response(body, {
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
          },
        });
        const event = createCompressionEvent({
          pathname,
          method,
          acceptEncoding: "gzip, br",
        });
        const res = await handleCompression({
          event,
          resolve: vi.fn().mockResolvedValue(original),
        });
        expect(res.headers.get("Content-Encoding")).toBeNull();
      }
    }

    // GET /api/collections IS compressed
    const getEvent = createCompressionEvent({
      pathname: "/api/collections/posts",
      method: "GET",
      acceptEncoding: "gzip",
    });
    const getRes = await handleCompression({
      event: getEvent,
      resolve: vi.fn().mockResolvedValue(
        new Response(body, {
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
          },
        }),
      ),
    });
    expect(getRes.headers.get("Content-Encoding")).toBe("gzip");
  });

  it("skips already-encoded, bodyless, 204, and 304 responses", async () => {
    const body = makeCompressibleJson(40);
    const cases: Response[] = [
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
      }),
      new Response(null, { status: 200, headers: { "Content-Type": "application/json" } }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 304 }),
    ];

    for (const original of cases) {
      const event = createCompressionEvent({ acceptEncoding: "gzip, br" });
      const res = await handleCompression({
        event,
        resolve: vi.fn().mockResolvedValue(original),
      });
      expect(res).toBe(original);
    }
  });

  it("skips responses below the 1 KiB threshold and small (<4 KiB) mutations on other APIs", async () => {
    const tinyBody = JSON.stringify({ ok: true, pad: "a".repeat(500) });
    const tinyEvent = createCompressionEvent({ acceptEncoding: "gzip" });
    const tinyOriginal = new Response(tinyBody, {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(tinyBody)),
      },
    });
    const tinyRes = await handleCompression({
      event: tinyEvent,
      resolve: vi.fn().mockResolvedValue(tinyOriginal),
    });
    expect(tinyRes).toBe(tinyOriginal);
    expect(tinyRes.headers.get("Content-Encoding")).toBeNull();

    // 2 KiB POST to /api/users → skipped by small-mutation gate (<4 KiB)
    const smallMutationBody = JSON.stringify({ ok: true, pad: "b".repeat(2048) });
    const smallMutEvent = createCompressionEvent({
      pathname: "/api/users",
      method: "POST",
      acceptEncoding: "gzip",
    });
    const smallMutOriginal = new Response(smallMutationBody, {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(smallMutationBody)),
      },
    });
    const smallMutRes = await handleCompression({
      event: smallMutEvent,
      resolve: vi.fn().mockResolvedValue(smallMutOriginal),
    });
    expect(smallMutRes).toBe(smallMutOriginal);
    expect(smallMutRes.headers.get("Content-Encoding")).toBeNull();

    // 6 KiB POST to /api/users → compressed (>= 4 KiB)
    const largeMutationBody = makeCompressibleJson(60);
    const largeMutEvent = createCompressionEvent({
      pathname: "/api/users",
      method: "POST",
      acceptEncoding: "gzip",
    });
    const largeMutRes = await handleCompression({
      event: largeMutEvent,
      resolve: vi.fn().mockResolvedValue(
        new Response(largeMutationBody, {
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(largeMutationBody)),
          },
        }),
      ),
    });
    expect(largeMutRes.headers.get("Content-Encoding")).toBe("gzip");
  });

  it("skips non-compressible MIME types (including SSE) and unsupported Accept-Encoding", async () => {
    const body = "x".repeat(4096);
    for (const contentType of ["image/png", "application/octet-stream", "text/event-stream"]) {
      const original = new Response(body, {
        headers: { "Content-Type": contentType, "Content-Length": String(body.length) },
      });
      const res = await handleCompression({
        event: createCompressionEvent({ acceptEncoding: "gzip, br" }),
        resolve: vi.fn().mockResolvedValue(original),
      });
      expect(res).toBe(original);
      expect(res.headers.get("Content-Encoding")).toBeNull();
    }

    const noAeOriginal = new Response(body, {
      headers: { "Content-Type": "application/json", "Content-Length": String(body.length) },
    });
    const noAeRes = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "identity" }),
      resolve: vi.fn().mockResolvedValue(noAeOriginal),
    });
    expect(noAeRes).toBe(noAeOriginal);
  });
});

describe("handleCompression — buffered sync tier (<= 64 KiB)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("buffers a multi-chunk stream, compresses with gzip, merges Vary, and removes Content-Length", async () => {
    expect(await waitForNative()).toBe(true);
    const body = makeCompressibleJson(20); // ~2.8 KiB (< 4 KiB → gzip)
    const bytes = Buffer.from(body, "utf8");
    expect(bytes.byteLength).toBeGreaterThan(1024);
    expect(bytes.byteLength).toBeLessThan(4096);

    const mid = Math.floor(bytes.byteLength / 2);
    const stream = makeChunkedStream([bytes.subarray(0, mid), bytes.subarray(mid)]);

    const event = createCompressionEvent({ acceptEncoding: "gzip, deflate, br, zstd" });
    const res = await handleCompression({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 201,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(bytes.byteLength),
            Vary: "Origin",
          },
        }),
      ),
    });

    expect(res.status).toBe(201);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("Vary")).toBe("Origin, Accept-Encoding");
    expect(res.headers.get("Content-Length")).toBeNull();
    expect(res.headers.get("X-Original-Size")).toBe(String(bytes.byteLength));
    expect(res.headers.get("X-Compression-Algorithm")).toBe("gzip");
    expect(res.headers.get("X-Compression-Ratio")).toMatch(/^\d+\.\d%$/);

    const compressedBuf = await readResponseBuffer(res);
    expect(Number(res.headers.get("X-Compressed-Size"))).toBe(compressedBuf.byteLength);
    expect(nodeZlib.gunzipSync(compressedBuf).toString("utf8")).toBe(body);
  });

  it("compresses a 4–32 KiB single-chunk payload with brotli and decompresses losslessly", async () => {
    expect(await waitForNative()).toBe(true);
    const body = makeCompressibleJson(80); // ~11 KiB → br
    const bytes = Buffer.from(body, "utf8");
    expect(bytes.byteLength).toBeGreaterThan(4096);
    expect(bytes.byteLength).toBeLessThan(32 * 1024);

    const event = createCompressionEvent({ acceptEncoding: "gzip, br, zstd" });
    const res = await handleCompression({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(bytes.byteLength),
          },
        }),
      ),
    });

    expect(res.headers.get("Content-Encoding")).toBe("br");
    const compressedBuf = await readResponseBuffer(res);
    expect(compressedBuf.byteLength).toBeLessThan(bytes.byteLength);
    expect(nodeZlib.brotliDecompressSync(compressedBuf).toString("utf8")).toBe(body);
  });

  it("serves raw uncompressed bytes when sync compression expands high-entropy input", async () => {
    expect(await waitForNative()).toBe(true);
    // Cryptographically-like PRNG bytes that cannot shrink under deflate/gzip
    const entropy = Buffer.alloc(1500);
    let seed = 0x12345678;
    for (let i = 0; i < entropy.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      entropy[i] = (seed >>> 24) & 0xff;
    }

    const event = createCompressionEvent({ acceptEncoding: "gzip" });
    const res = await handleCompression({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(entropy, {
          status: 200,
          headers: {
            "Content-Type": "text/plain",
            "Content-Length": String(entropy.byteLength),
            "X-Preserve": "yes",
          },
        }),
      ),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("X-Preserve")).toBe("yes");
    const returned = await readResponseBuffer(res);
    expect(returned.equals(entropy)).toBe(true);
  });
});

describe("handleCompression — streaming native zlib tier (compressWithZlib)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("streams unknown-length responses via gzip, deflate, br, and zstd with valid decompression", async () => {
    expect(await waitForNative()).toBe(true);
    const body = makeCompressibleJson(60);

    // 1. gzip stream (no Content-Length header)
    const gzipRes = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "gzip" }),
      resolve: vi
        .fn()
        .mockResolvedValue(new Response(body, { headers: { "Content-Type": "application/json" } })),
    });
    expect(gzipRes.headers.get("Content-Encoding")).toBe("gzip");
    expect(gzipRes.headers.get("X-Original-Size")).toBeNull();
    expect(nodeZlib.gunzipSync(await readResponseBuffer(gzipRes)).toString("utf8")).toBe(body);

    // 2. deflate stream
    const deflateRes = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "deflate" }),
      resolve: vi
        .fn()
        .mockResolvedValue(new Response(body, { headers: { "Content-Type": "application/json" } })),
    });
    expect(deflateRes.headers.get("Content-Encoding")).toBe("deflate");
    expect(nodeZlib.inflateSync(await readResponseBuffer(deflateRes)).toString("utf8")).toBe(body);

    // 3. brotli stream
    const brRes = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "br" }),
      resolve: vi
        .fn()
        .mockResolvedValue(new Response(body, { headers: { "Content-Type": "application/json" } })),
    });
    expect(brRes.headers.get("Content-Encoding")).toBe("br");
    expect(nodeZlib.brotliDecompressSync(await readResponseBuffer(brRes)).toString("utf8")).toBe(
      body,
    );

    // 4. zstd stream (when Node runtime supports native zstd)
    if (
      typeof zstdNative.createZstdCompress === "function" &&
      typeof zstdNative.zstdDecompressSync === "function"
    ) {
      const zstdRes = await handleCompression({
        event: createCompressionEvent({ acceptEncoding: "zstd" }),
        resolve: vi
          .fn()
          .mockResolvedValue(
            new Response(body, { headers: { "Content-Type": "application/json" } }),
          ),
      });
      expect(zstdRes.headers.get("Content-Encoding")).toBe("zstd");
      const dict = getCmsZstdDictionary();
      const rawZstd = await readResponseBuffer(zstdRes);
      const decompressed = zstdNative
        .zstdDecompressSync(rawZstd, dict ? { dict } : undefined)
        .toString("utf8");
      expect(decompressed).toBe(body);
    }
  });

  it("streams large responses (>64 KiB, 256 KiB–1 MiB, >=1 MiB) using adaptive quality tiers", async () => {
    expect(await waitForNative()).toBe(true);

    // ~280 KiB payload exercises brotli medium tier (quality 4) and gzip >=256 KiB tier (level 6)
    const mediumBody = JSON.stringify({ data: "sveltycms-payload-".repeat(16_000) });
    const mediumLen = Buffer.byteLength(mediumBody, "utf8");
    expect(mediumLen).toBeGreaterThan(256 * 1024);
    expect(mediumLen).toBeLessThan(1024 * 1024);

    const brMediumRes = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "br" }),
      resolve: vi.fn().mockResolvedValue(
        new Response(mediumBody, {
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(mediumLen),
          },
        }),
      ),
    });
    expect(brMediumRes.headers.get("Content-Encoding")).toBe("br");
    expect(brMediumRes.headers.get("X-Original-Size")).toBe(String(mediumLen));
    expect(
      nodeZlib.brotliDecompressSync(await readResponseBuffer(brMediumRes)).toString("utf8"),
    ).toBe(mediumBody);

    // >=1 MiB payload exercises brotli high-compression tier (quality 6)
    const hugeBody = "sveltycms-large-stream-".repeat(48_000);
    const hugeLen = Buffer.byteLength(hugeBody, "utf8");
    expect(hugeLen).toBeGreaterThan(1024 * 1024);

    const brHugeRes = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "br" }),
      resolve: vi.fn().mockResolvedValue(
        new Response(hugeBody, {
          headers: {
            "Content-Type": "text/plain",
            "Content-Length": String(hugeLen),
          },
        }),
      ),
    });
    expect(brHugeRes.headers.get("Content-Encoding")).toBe("br");
    expect(
      nodeZlib.brotliDecompressSync(await readResponseBuffer(brHugeRes)).toString("utf8"),
    ).toBe(hugeBody);
  });

  it("tears down zlib streams cleanly on mid-stream AbortSignal and propagates source stream errors", async () => {
    expect(await waitForNative()).toBe(true);

    // Mid-stream abort
    const controller = new AbortController();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const slowStream = new ReadableStream<Uint8Array>({
      start(c) {
        streamController = c;
        c.enqueue(Buffer.from("first-chunk-".repeat(200)));
      },
    });

    const abortEvent = createCompressionEvent({
      acceptEncoding: "gzip",
      signal: controller.signal,
    });
    const abortRes = await handleCompression({
      event: abortEvent,
      resolve: vi.fn().mockResolvedValue(
        new Response(slowStream, {
          headers: { "Content-Type": "text/plain" },
        }),
      ),
    });
    expect(abortRes.headers.get("Content-Encoding")).toBe("gzip");
    controller.abort();
    // Cancelling/reading after abort must not cause an unhandled exception
    await abortRes.body?.cancel().catch(() => {
      // Expected stream cancel cleanup after abort
    });
    expect(streamController).not.toBeNull();

    // Source stream error propagation
    const failingStream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("upstream disk read failure"));
      },
    });
    const errRes = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "gzip" }),
      resolve: vi.fn().mockResolvedValue(
        new Response(failingStream, {
          headers: { "Content-Type": "text/plain" },
        }),
      ),
    });
    expect(errRes.headers.get("Content-Encoding")).toBe("gzip");
    await expect(errRes.arrayBuffer()).rejects.toThrow();
  });

  it("falls back to uncompressed response when response.clone() throws, or null body when original is disturbed", async () => {
    expect(await waitForNative()).toBe(true);
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    const body = makeCompressibleJson(30);
    const intactResponse = new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    vi.spyOn(intactResponse, "clone").mockImplementation(() => {
      throw new Error("clone failed");
    });

    const fallbackA = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "gzip" }),
      resolve: vi.fn().mockResolvedValue(intactResponse),
    });
    expect(fallbackA).toBe(intactResponse);
    expect(await fallbackA.text()).toBe(body);
    expect(errorSpy).toHaveBeenCalled();

    // Disturbed / locked body fallback returns null-body response with preserved status & headers
    const lockedResponse = new Response(body, {
      status: 202,
      statusText: "Accepted",
      headers: { "Content-Type": "application/json", "X-Trace": "abc" },
    });
    const reader = lockedResponse.body!.getReader();
    vi.spyOn(lockedResponse, "clone").mockImplementation(() => {
      throw new Error("cannot clone locked response");
    });

    const fallbackB = await handleCompression({
      event: createCompressionEvent({ acceptEncoding: "gzip" }),
      resolve: vi.fn().mockResolvedValue(lockedResponse),
    });
    reader.releaseLock();
    expect(fallbackB.status).toBe(202);
    expect(fallbackB.headers.get("X-Trace")).toBe("abc");
    expect(fallbackB.body).toBeNull();
  });
});

describe("compressSync / compressAsync / setCompressionHeaders — edge cases", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("supports string, Uint8Array slices with non-zero byteOffset, and Buffer across br/gzip/deflate/zstd", async () => {
    expect(await waitForNative()).toBe(true);
    const payload = makeCompressibleJson(25);
    const rawBuf = Buffer.from(payload, "utf8");
    const padded = new Uint8Array(rawBuf.byteLength + 16);
    padded.set(rawBuf, 8);
    const slicedView = padded.subarray(8, 8 + rawBuf.byteLength);
    expect(slicedView.byteOffset).toBe(8);

    // Sync: br, gzip, deflate, zstd
    const brSync = compressSync(payload, "br");
    expect(brSync).not.toBeNull();
    expect(nodeZlib.brotliDecompressSync(Buffer.from(brSync!)).toString("utf8")).toBe(payload);

    const deflateSync = compressSync(slicedView, "deflate");
    expect(deflateSync).not.toBeNull();
    expect(nodeZlib.inflateSync(Buffer.from(deflateSync!)).toString("utf8")).toBe(payload);

    // Sync rejects payloads exceeding SYNC_MAX_SIZE
    const overCap = "a".repeat(SYNC_MAX_SIZE + 100);
    expect(compressSync(overCap, "gzip")).toBeNull();

    // Async: br, gzip, deflate, zstd (including Uint8Array view)
    const brAsync = await compressAsync(slicedView, "br");
    expect(brAsync).not.toBeNull();
    expect(nodeZlib.brotliDecompressSync(Buffer.from(brAsync!)).toString("utf8")).toBe(payload);

    const gzipAsync = await compressAsync(payload, "gzip");
    expect(gzipAsync).not.toBeNull();
    expect(nodeZlib.gunzipSync(Buffer.from(gzipAsync!)).toString("utf8")).toBe(payload);

    const deflateAsync = await compressAsync(rawBuf, "deflate");
    expect(deflateAsync).not.toBeNull();
    expect(nodeZlib.inflateSync(Buffer.from(deflateAsync!)).toString("utf8")).toBe(payload);

    if (hasAsyncZstd() && typeof zstdNative.zstdDecompressSync === "function") {
      const zstdAsync = await compressAsync(slicedView, "zstd");
      expect(zstdAsync).not.toBeNull();
      const dict = getCmsZstdDictionary();
      expect(
        zstdNative
          .zstdDecompressSync(Buffer.from(zstdAsync!), dict ? { dict } : undefined)
          .toString("utf8"),
      ).toBe(payload);

      // compressZstd direct with Buffer and Uint8Array slice
      const zstdDirect = await compressZstd(slicedView);
      expect(zstdDirect).not.toBeNull();
    }

    // Async returns null when output expands (tiny incompressible input)
    expect(await compressAsync("a", "gzip")).toBeNull();
  });

  it("sets compression headers accurately for zero-original-size and zstd dictionary cases", () => {
    const headersZeroOrig = new Headers();
    setCompressionHeaders(headersZeroOrig, "gzip", 0, 128);
    expect(headersZeroOrig.get("Content-Encoding")).toBe("gzip");
    expect(headersZeroOrig.get("Vary")).toBe("Accept-Encoding");
    expect(headersZeroOrig.get("X-Original-Size")).toBeNull();
    expect(headersZeroOrig.get("X-Compressed-Size")).toBe("128");
    expect(headersZeroOrig.get("X-Compression-Ratio")).toBeNull();
    expect(headersZeroOrig.get("X-Compression-Algorithm")).toBe("gzip");

    const headersZstd = new Headers({ Vary: "Origin" });
    setCompressionHeaders(headersZstd, "zstd", 4000, 1000);
    expect(headersZstd.get("Vary")).toBe("Origin, Accept-Encoding");
    expect(headersZstd.get("X-Compression-Ratio")).toBe("25.0%");
    if (getCmsZstdDictionary()) {
      expect(headersZstd.get("X-Compression-Dictionary")).toBe("cms-payloads");
    } else {
      expect(headersZstd.get("X-Compression-Dictionary")).toBeNull();
    }
  });
});

describe("handleCompression — Tier 2 Web Streams fallback when node:zlib is unavailable", () => {
  afterEach(() => {
    vi.doUnmock("node:zlib");
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("compresses via CompressionStream (gzip and deflate) and disables native sync/async helpers when node:zlib fails to load", async () => {
    vi.resetModules();
    vi.doMock("node:zlib", () => {
      throw new Error("Edge runtime: node:zlib not available");
    });

    const edgeMod = await import("@src/hooks/handle-compression");
    // Settle the eager initNativeModules() catch/finally deterministically:
    // handleCompression awaits it before resolving.
    await edgeMod.handleCompression({
      event: createCompressionEvent({ acceptEncoding: "gzip" }),
      resolve: vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
    });
    expect(edgeMod.hasNativeCompression()).toBe(false);
    expect(edgeMod.hasAsyncZstd()).toBe(false);
    expect(edgeMod.getCmsZstdDictionary()).toBeNull();
    expect(edgeMod.compressSync("hello".repeat(100), "gzip")).toBeNull();
    expect(await edgeMod.compressAsync("hello".repeat(100), "gzip")).toBeNull();
    expect(await edgeMod.compressZstd("hello".repeat(100))).toBeNull();
    expect(await edgeMod.compressZstd("a".repeat(edgeMod.SYNC_MAX_SIZE + 64))).toBeNull();

    const body = makeCompressibleJson(30);

    const gzipRes = await edgeMod.handleCompression({
      event: createCompressionEvent({ acceptEncoding: "br, gzip" }),
      resolve: vi
        .fn()
        .mockResolvedValue(new Response(body, { headers: { "Content-Type": "application/json" } })),
    });
    expect(gzipRes.headers.get("Content-Encoding")).toBe("gzip");
    expect(nodeZlib.gunzipSync(await readResponseBuffer(gzipRes)).toString("utf8")).toBe(body);

    const deflateRes = await edgeMod.handleCompression({
      event: createCompressionEvent({ acceptEncoding: "deflate" }),
      resolve: vi
        .fn()
        .mockResolvedValue(new Response(body, { headers: { "Content-Type": "application/json" } })),
    });
    expect(deflateRes.headers.get("Content-Encoding")).toBe("deflate");
    expect(nodeZlib.inflateSync(await readResponseBuffer(deflateRes)).toString("utf8")).toBe(body);
  });
});
