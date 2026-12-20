/**
 * @file src/routes/sitemap.xml/+server.ts
 * @description Sitemap index for the public site (sitemaps.org `<sitemapindex>`).
 *
 * ### Features
 * - Explicit public contract: reachable anonymously via `PUBLIC_EXACT_ROUTES`
 *   regardless of the site-starter flag, always answering with the same shape
 * - Emits a `<sitemapindex>`; collection URLs live in chunked child files
 *   (`/sitemap-<collection>-<n>.xml`) so no file exceeds 50 000 URLs / 50 MB,
 *   and the specialized image and news sitemaps are listed after the chunks
 * - Tenant-scoped: collections and entries are loaded for `locals.tenantId`, and
 *   the 5-minute cache key is that tenant id
 * - `<loc>` values come from the sitemap plugin's `frontendDomain` when it is
 *   set, so a headless install never advertises the API host
 * - Honours per-entry indexing controls and per-collection `seo.sitemap: false`
 * - 5-minute in-memory cache per tenant
 */

import type { RequestHandler } from "@sveltejs/kit";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { isSiteStarterEnabled } from "@src/services/site/site-config.server";
import {
  getCachedSitemap,
  setCachedSitemap,
  sitemapCacheKey,
} from "@src/services/content/seo/sitemap-cache";
import {
  buildSitemapPlan,
  loadSitemapEntries,
  type SitemapCollectionSource,
} from "@src/services/content/seo/sitemap-plan.server";
import { resolvePublicBaseForTenant } from "@src/services/content/seo/sitemap-public.server";

const XML_HEADERS = {
  "Content-Type": "application/xml",
  "Cache-Control": "max-age=300",
} as const;

export const GET: RequestHandler = async ({ locals, url }) => {
  const tenantId = (locals.tenantId as string | null | undefined) ?? undefined;
  if (!dbAdapter) return new Response("Database not initialized", { status: 500 });

  const cacheKey = sitemapCacheKey("index", tenantId);
  const cached = getCachedSitemap(cacheKey);
  if (cached) return new Response(cached, { headers: XML_HEADERS });

  const cms = new LocalCMS(dbAdapter, { tenantId });
  const collections = (await cms.collections.list()) as SitemapCollectionSource[];
  const publicBase = await resolvePublicBaseForTenant(tenantId, url.origin);

  const plan = await buildSitemapPlan({
    collections,
    loadEntries: (collection) =>
      loadSitemapEntries(async (name, limit, offset) => {
        const result = await cms.collections.find(name, {
          publicationFilter: "published",
          tenantId,
          limit,
          offset,
        });
        return Array.isArray(result?.data) ? result.data : [];
      }, collection),
    origin: url.origin,
    publicBase,
    defaultLang: getPublicSettingSync("DEFAULT_CONTENT_LANGUAGE") || "en",
    siteStarterEnabled: isSiteStarterEnabled(),
    extraIndexEntries: [
      { loc: `${publicBase}/sitemap-images.xml` },
      { loc: `${publicBase}/sitemap-news.xml` },
    ],
  });

  setCachedSitemap(cacheKey, plan.indexXml);

  return new Response(plan.indexXml, { headers: XML_HEADERS });
};
