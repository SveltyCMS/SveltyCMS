/**
 * @file tests/unit/hooks/csp-headers.test.ts
 * @description Tests for Content-Security-Policy header enforcement and the
 * response compression variant stash contract.
 *
 * Features tested:
 * - API CSP policy is strict (no inline scripts)
 * - BASE_HEADERS must not clobber SvelteKit nonce CSP on page routes
 * - applyAllSecurityHeaders only sets CSP on API routes
 * - Compression variant size/cardinality gates and stash supersession guards
 */

import { describe, it, expect } from "vitest";
import {
  API_CONTENT_SECURITY_POLICY,
  BASE_HEADERS,
  MEDIA_RESOURCE_HEADERS,
} from "@src/utils/security/constants";
import { applyAllSecurityHeaders } from "@src/hooks/handle-security-headers";
import { applySecurityHeaders } from "@src/utils/hook-utils";
import {
  buildCompressionVariants,
  scheduleTurboVariantStash,
  shouldStashVariants,
  STASH_MAX_BYTES,
  STASH_MIN_BYTES,
} from "@src/hooks/response-compression-stash";
import { responseCache } from "@src/services/cache/response-cache";
import { hasAsyncZstd, SYNC_MAX_SIZE } from "@src/hooks/handle-compression";

describe("Content-Security-Policy Headers", () => {
  it("should NOT include CSP in BASE_HEADERS (SvelteKit nonce CSP owns page routes)", () => {
    expect(BASE_HEADERS["Content-Security-Policy"]).toBeUndefined();
  });

  it("should define strict API_CONTENT_SECURITY_POLICY", () => {
    expect(API_CONTENT_SECURITY_POLICY).toContain("default-src 'self'");
    expect(API_CONTENT_SECURITY_POLICY).toContain("object-src 'none'");
    expect(API_CONTENT_SECURITY_POLICY).toContain("ws: wss:");
    expect(API_CONTENT_SECURITY_POLICY).toContain("frame-src 'none'");
    expect(API_CONTENT_SECURITY_POLICY).toContain("base-uri 'self'");
    expect(API_CONTENT_SECURITY_POLICY).toContain("form-action 'self'");
    expect(API_CONTENT_SECURITY_POLICY).toContain("img-src 'self' data: blob:");
  });

  it("should NOT contain unsafe-inline or unsafe-eval in API script-src", () => {
    const scriptSrcMatch = API_CONTENT_SECURITY_POLICY.match(/script-src[^;]+/);
    expect(scriptSrcMatch).toBeDefined();
    if (scriptSrcMatch) {
      expect(scriptSrcMatch[0]).not.toContain("'unsafe-inline'");
      expect(scriptSrcMatch[0]).not.toContain("'unsafe-eval'");
      expect(scriptSrcMatch[0]).not.toContain("iconify.design");
    }
  });

  it("should include all required security headers in BASE_HEADERS", () => {
    expect(BASE_HEADERS["X-Frame-Options"]).toBe("DENY");
    expect(BASE_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
    expect(BASE_HEADERS["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });

  it("sets nosniff on every /files response via MEDIA_RESOURCE_HEADERS", () => {
    expect(MEDIA_RESOURCE_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
    expect(MEDIA_RESOURCE_HEADERS["Cross-Origin-Resource-Policy"]).toBe("same-origin");
  });

  it("applySecurityHeaders must preserve existing SvelteKit nonce CSP on page responses", () => {
    const headers = new Headers({
      "Content-Security-Policy":
        "script-src 'self' blob: 'nonce-abc123'; style-src 'self' 'unsafe-inline'",
    });

    applySecurityHeaders(headers, false);

    expect(headers.get("Content-Security-Policy")).toContain("'nonce-abc123'");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("applyAllSecurityHeaders sets the exact API CSP on API routes", () => {
    const apiHeaders = new Headers();
    applyAllSecurityHeaders(apiHeaders, false, null, "/api/collections/posts");
    expect(apiHeaders.get("Content-Security-Policy")).toBe(API_CONTENT_SECURITY_POLICY);
  });
});

describe("response-compression-stash", () => {
  /** Highly compressible JSON, roughly 150 B per row. */
  function payload(rows: number): string {
    return JSON.stringify({
      success: true,
      data: Array.from({ length: rows }, (_, i) => ({
        _id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        title: `Synthetic row ${i}`,
        body: "lorem ipsum dolor sit amet, consectetur adipiscing elit ".repeat(3),
        status: "published",
      })),
    });
  }

  const KEY = (suffix: string) => `/api/collections/unit-stash-${suffix}?page=1`;
  const TENANT = "unit-stash-tenant";

  describe("shouldStashVariants", () => {
    it("gates on the size window", () => {
      expect(shouldStashVariants(STASH_MIN_BYTES, false)).toBe(false);
      expect(shouldStashVariants(STASH_MIN_BYTES + 1, false)).toBe(true);
      expect(shouldStashVariants(STASH_MAX_BYTES + 1, false)).toBe(false);
    });

    it("skips point reads whatever the size", () => {
      expect(shouldStashVariants(64 * 1024, true)).toBe(false);
    });
  });

  describe("buildCompressionVariants", () => {
    it("builds smaller variants for a compressible body inside every size window", async () => {
      const body = payload(200);
      const size = Buffer.byteLength(body, "utf8");
      expect(size).toBeGreaterThan(STASH_MIN_BYTES);
      expect(size).toBeLessThanOrEqual(SYNC_MAX_SIZE);

      const variants = await buildCompressionVariants(body, size);
      const entries = Object.entries(variants);
      expect(entries.length).toBeGreaterThan(0);
      for (const [, variant] of entries) expect(variant.byteLength).toBeLessThan(size);
      expect(variants.zstd).toBeDefined();
    });

    it("builds async br/gzip/zstd variants for large cached bodies above SYNC_MAX_SIZE", async () => {
      // Large cached lists (> 64 KiB) must not fall back to identity bytes just
      // because a client does not advertise zstd. Every encoder runs off-thread.
      const body = payload(1400);
      const size = Buffer.byteLength(body, "utf8");
      expect(size).toBeGreaterThan(SYNC_MAX_SIZE);

      const variants = await buildCompressionVariants(body, size);
      expect(variants.br).toBeDefined();
      expect(variants.gzip).toBeDefined();
      expect(variants.br!.byteLength).toBeLessThan(size);
      expect(variants.gzip!.byteLength).toBeLessThan(size);
      if (hasAsyncZstd()) {
        expect(variants.zstd).toBeDefined();
        expect(variants.zstd!.byteLength).toBeLessThan(size);
      }
    });

    it("drops expanded output", async () => {
      // 8 KiB of base64-ish entropy: nothing compresses smaller.
      const noise = Array.from({ length: 8192 }, (_, i) =>
        String.fromCharCode(33 + ((i * 97) % 90)),
      ).join("");
      const body = JSON.stringify({ blob: noise });
      const size = Buffer.byteLength(body, "utf8");
      const variants = await buildCompressionVariants(body, size);
      for (const [, variant] of Object.entries(variants)) {
        expect(variant.byteLength).toBeLessThan(size);
      }
    });
  });

  describe("scheduleTurboVariantStash", () => {
    it("attaches variants to an existing list entry", async () => {
      const body = payload(250);
      const size = Buffer.byteLength(body, "utf8");
      const key = KEY("hit");
      responseCache.set(key, { body, etag: '"v1"' }, 60_000, TENANT, { skipSharedL1: true });

      await scheduleTurboVariantStash({
        key,
        body,
        etag: '"v1"',
        byteLength: size,
        ttlMs: 60_000,
        tenantId: TENANT,
        setOptions: { skipSharedL1: true },
      });

      const entry = responseCache.get(key, TENANT);
      expect(entry?.compressed && Object.keys(entry.compressed).length).toBeGreaterThan(0);
      expect(entry?.stale).toBe(false);
    });

    it("never overwrites a superseded body", async () => {
      const body = payload(120);
      const size = Buffer.byteLength(body, "utf8");
      const key = KEY("superseded");
      responseCache.set(key, { body: "{}", etag: '"new"' }, 60_000, TENANT, { skipSharedL1: true });

      await scheduleTurboVariantStash({
        key,
        body,
        etag: '"old"',
        byteLength: size,
        ttlMs: 60_000,
        tenantId: TENANT,
        setOptions: { skipSharedL1: true },
      });

      const entry = responseCache.get(key, TENANT);
      expect(entry?.etag).toBe('"new"');
      expect(entry?.compressed).toBeUndefined();
    });

    it("never resurrects a list body evicted by a concurrent write", async () => {
      const collection = "unit-stash-stale";
      const key = `/api/collections/${collection}?page=1`;
      const body = payload(250);
      const size = Buffer.byteLength(body, "utf8");
      responseCache.set(key, { body, etag: '"v1"' }, 60_000, TENANT, { skipSharedL1: true });
      responseCache.invalidateLocal(collection, TENANT);
      expect(responseCache.get(key, TENANT)).toBeNull();

      await scheduleTurboVariantStash({
        key,
        body,
        etag: '"v1"',
        byteLength: size,
        ttlMs: 60_000,
        tenantId: TENANT,
        setOptions: { skipSharedL1: true },
      });

      expect(responseCache.get(key, TENANT)).toBeNull();
    });

    it("is a no-op below the size gate and for point-read keys", async () => {
      const tiny = '{"ok":true}';
      const tinyKey = KEY("tiny");
      responseCache.set(tinyKey, { body: tiny, etag: '"t"' }, 60_000, TENANT, {
        skipSharedL1: true,
      });
      await scheduleTurboVariantStash({
        key: tinyKey,
        body: tiny,
        etag: '"t"',
        byteLength: Buffer.byteLength(tiny, "utf8"),
        ttlMs: 60_000,
        tenantId: TENANT,
      });
      expect(responseCache.get(tinyKey, TENANT)?.compressed).toBeUndefined();

      const body = payload(250);
      const pointKey = `/api/collections/unit-stash-point/entry-1?page=1`;
      responseCache.set(pointKey, { body, etag: '"p"' }, 60_000, TENANT, { skipSharedL1: true });
      await scheduleTurboVariantStash({
        key: pointKey,
        body,
        etag: '"p"',
        byteLength: Buffer.byteLength(body, "utf8"),
        ttlMs: 60_000,
        tenantId: TENANT,
        skipPointRead: true,
      });
      expect(responseCache.get(pointKey, TENANT)?.compressed).toBeUndefined();
    });

    it("limits work to requested algorithms and preserves buffer + byteLength across stash updates", async () => {
      const key = KEY("algo-subset");
      const body = payload(200);
      const size = Buffer.byteLength(body, "utf8");
      expect(size).toBeLessThanOrEqual(SYNC_MAX_SIZE);
      const variants = await buildCompressionVariants(body, size, undefined, ["gzip"]);
      expect(Object.keys(variants)).toEqual(["gzip"]);

      responseCache.set(key, { body, etag: '"v1"', byteLength: size }, 60_000, TENANT, {
        skipSharedL1: true,
      });
      const initialBuffer = responseCache.get(key, TENANT)?.buffer;
      expect(Buffer.isBuffer(initialBuffer)).toBe(true);

      await scheduleTurboVariantStash({
        key,
        body,
        etag: '"v1"',
        byteLength: size,
        ttlMs: 60_000,
        tenantId: TENANT,
        setOptions: { skipSharedL1: true },
        algorithms: ["gzip"],
      });

      const updated = responseCache.get(key, TENANT);
      expect(Object.keys(updated?.compressed ?? {})).toEqual(["gzip"]);
      expect(updated?.buffer).toBe(initialBuffer);
      expect(updated?.byteLength).toBe(size);
    });
  });
});
