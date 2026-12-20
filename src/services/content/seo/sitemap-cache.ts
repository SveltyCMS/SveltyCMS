/**
 * @file src/services/content/seo/sitemap-cache.ts
 * @description In-memory cache for dynamic sitemaps and other crawler discovery documents.
 *
 * ### Features
 * - One namespaced key per document kind and tenant (`index`, `images`, `news`, `llms`)
 * - 5-minute TTL with a bounded map (clears above 100 entries)
 * - Namespaced invalidation clears every document family for a tenant on publish/delete
 */

export type SitemapDocumentKind = "index" | "images" | "news" | "llms";

interface SitemapCacheEntry {
  xml: string;
  timestamp: number;
}

const sitemapCache = new Map<string, SitemapCacheEntry>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Cache key for a crawler document. The sitemap index keeps the bare tenant key
 * (`<tenant>` / `global`) for backwards compatibility; the image, news and llms
 * documents are namespaced so the four document families never collide.
 */
export function sitemapCacheKey(kind: SitemapDocumentKind, tenantId?: string | null): string {
  const tenant = tenantId?.trim() || "global";
  return kind === "index" ? tenant : `${kind}:${tenant}`;
}

/**
 * Get sitemap from cache if valid
 */
export function getCachedSitemap(key: string): string | null {
  const entry = sitemapCache.get(key);
  if (entry && Date.now() - entry.timestamp < CACHE_TTL) {
    return entry.xml;
  }
  return null;
}

/**
 * Set sitemap cache
 */
export function setCachedSitemap(key: string, xml: string) {
  // Simple eviction: clear if too large (Enterprise safeguard)
  if (sitemapCache.size > 100) {
    sitemapCache.clear();
  }

  sitemapCache.set(key, {
    xml,
    timestamp: Date.now(),
  });
}

/**
 * Invalidates every cached discovery document for a tenant: the sitemap index,
 * the chunked collection entries, the image and news sitemaps, and `llms.txt`.
 * Accepts a bare tenant id or a namespaced key (the namespace is stripped).
 */
export function invalidateSitemapCache(tenantId?: string | null) {
  const raw = tenantId?.trim() || "global";
  const tenant = raw.replace(/^(?:images|news|llms):/, "");
  for (const kind of ["index", "images", "news", "llms"] as const) {
    sitemapCache.delete(sitemapCacheKey(kind, tenant));
  }
}
