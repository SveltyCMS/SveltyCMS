/**
 * @file tests/unit/services/sitemap-cache.test.ts
 * @description Namespaced discovery cache: document kinds never collide and one
 * tenant invalidation clears the index, images, news, and llms entries.
 */

import { describe, expect, it, beforeEach } from "vitest";
import {
  getCachedSitemap,
  invalidateSitemapCache,
  setCachedSitemap,
  sitemapCacheKey,
} from "@src/services/content/seo/sitemap-cache";

const TENANT_A = "cache-tenant-a";
const TENANT_B = "cache-tenant-b";
const KINDS = ["index", "images", "news", "llms"] as const;

beforeEach(() => {
  invalidateSitemapCache(TENANT_A);
  invalidateSitemapCache(TENANT_B);
  invalidateSitemapCache(undefined);
});

describe("sitemapCacheKey", () => {
  it("keeps the index on the bare tenant key and namespaces the other kinds", () => {
    expect(sitemapCacheKey("index", TENANT_A)).toBe(TENANT_A);
    expect(sitemapCacheKey("images", TENANT_A)).toBe(`images:${TENANT_A}`);
    expect(sitemapCacheKey("news", TENANT_A)).toBe(`news:${TENANT_A}`);
    expect(sitemapCacheKey("llms", TENANT_A)).toBe(`llms:${TENANT_A}`);
    expect(sitemapCacheKey("index", null)).toBe("global");
    expect(sitemapCacheKey("images", null)).toBe("images:global");
  });
});

describe("invalidateSitemapCache", () => {
  it("clears every document kind for one tenant without touching another", () => {
    for (const kind of KINDS) {
      setCachedSitemap(sitemapCacheKey(kind, TENANT_A), `<${kind}-a/>`);
      setCachedSitemap(sitemapCacheKey(kind, TENANT_B), `<${kind}-b/>`);
    }

    invalidateSitemapCache(TENANT_A);

    for (const kind of KINDS) {
      expect(getCachedSitemap(sitemapCacheKey(kind, TENANT_A))).toBeNull();
      expect(getCachedSitemap(sitemapCacheKey(kind, TENANT_B))).toBe(`<${kind}-b/>`);
    }
  });

  it("accepts a namespaced key and strips the namespace", () => {
    setCachedSitemap(TENANT_A, "<index/>");
    setCachedSitemap(`llms:${TENANT_A}`, "<llms/>");

    invalidateSitemapCache(`llms:${TENANT_A}`);

    expect(getCachedSitemap(TENANT_A)).toBeNull();
    expect(getCachedSitemap(`llms:${TENANT_A}`)).toBeNull();
  });

  it("falls back to the global namespace for a blank tenant", () => {
    setCachedSitemap("global", "<index/>");
    setCachedSitemap("images:global", "<images/>");

    invalidateSitemapCache(undefined);

    expect(getCachedSitemap("global")).toBeNull();
    expect(getCachedSitemap("images:global")).toBeNull();
  });
});
