/**
 * @file src/routes/sitemap-news.xml/+server.ts
 * @description Specialized Google News XML sitemap for recent news/editorial articles (≤48h).
 *
 * Features:
 * - Conforms to Google News Sitemap specification (xmlns:news)
 * - Restricts to articles published in the last 48 hours per Google News indexing rules
 * - Paginates up to 1 000 published entries per collection so recent articles are not
 *   missed past the SDK page clamp
 * - Uses the sitemap plugin's `frontendDomain` (headless installs) and honours
 *   per-collection `seo.sitemap: false` and the site-starter `pages` gate
 * - 5-minute in-memory cache per tenant
 */

import type { RequestHandler } from "@sveltejs/kit";
import { logger } from "@utils/logger";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { isSiteStarterEnabled } from "@src/services/site/site-config.server";
import { buildNewsSitemapXml } from "@src/services/content/seo/sitemap-builder";
import {
  getCachedSitemap,
  setCachedSitemap,
  sitemapCacheKey,
} from "@src/services/content/seo/sitemap-cache";
import {
  loadSitemapEntries,
  publicDiscoveryCollections,
  type SitemapCollectionSource,
} from "@src/services/content/seo/sitemap-plan.server";
import { resolvePublicBaseForTenant } from "@src/services/content/seo/sitemap-public.server";

/** Recent-news window is 48h; a bounded scan keeps the request cheap on huge archives. */
const NEWS_MAX_ENTRIES_PER_COLLECTION = 1_000;

export const GET: RequestHandler = async ({ locals, url }) => {
  const tenantId = (locals.tenantId as string | null | undefined) ?? undefined;
  if (!dbAdapter) return new Response("Database not initialized", { status: 500 });

  const cacheKey = sitemapCacheKey("news", tenantId);
  const cached = getCachedSitemap(cacheKey);
  if (cached) {
    return new Response(cached, {
      headers: { "Content-Type": "application/xml", "Cache-Control": "max-age=300" },
    });
  }

  const cms = new LocalCMS(dbAdapter, { tenantId });
  const siteStarterEnabled = isSiteStarterEnabled();
  const publicBase = await resolvePublicBaseForTenant(tenantId, url.origin);

  // 1. Fetch every publicly routable collection concurrently.
  const collections = (await cms.collections.list()) as SitemapCollectionSource[];
  const publicCollections = publicDiscoveryCollections(collections, siteStarterEnabled);

  const perCollection = await Promise.all(
    publicCollections.map(async (col) => {
      try {
        return await loadSitemapEntries(
          async (name, limit, offset) => {
            const result = await cms.collections.find(name, {
              publicationFilter: "published",
              tenantId,
              limit,
              offset,
            });
            return Array.isArray(result?.data) ? result.data : [];
          },
          col.name,
          NEWS_MAX_ENTRIES_PER_COLLECTION,
        );
      } catch (error) {
        // One unreadable collection must not blank the rest of the sitemap.
        logger.warn("[Sitemap] Skipping news collection that failed to load", {
          collection: col.name,
          error,
        });
        return [];
      }
    }),
  );
  const entries = perCollection.flat();

  const rawSiteName = getPublicSettingSync("SITE_NAME");
  const siteName =
    typeof rawSiteName === "string" && rawSiteName.trim() ? rawSiteName.trim() : "SveltyCMS";

  const rawDefaultLang = getPublicSettingSync("DEFAULT_CONTENT_LANGUAGE");
  const defaultLang =
    typeof rawDefaultLang === "string" && rawDefaultLang.trim() ? rawDefaultLang.trim() : "en";

  // 2. Generate Google News Sitemap XML (last 48 hours)
  const xml = buildNewsSitemapXml({
    origin: publicBase,
    entries,
    defaultLang,
    publicationName: siteName,
    siteStarterEnabled,
    maxAgeHours: 48,
  });

  setCachedSitemap(cacheKey, xml);

  return new Response(xml, {
    headers: { "Content-Type": "application/xml", "Cache-Control": "max-age=300" },
  });
};
