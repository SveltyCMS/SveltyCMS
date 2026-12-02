/**
 * @file src/routes/sitemap.xml/+server.ts
 * @description Sitemap index for the public site (sitemaps.org `<sitemapindex>`).
 *
 * ### Features
 * - Explicit public contract: reachable anonymously via `PUBLIC_EXACT_ROUTES`
 *   regardless of the site-starter flag, always answering with the same shape
 * - Emits a `<sitemapindex>`; the URLs live in chunked child files
 *   (`/sitemap-<collection>-<n>.xml`) so no file exceeds 50 000 URLs / 50 MB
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
import { pluginRegistry } from "@src/plugins/registry";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { isSiteStarterEnabled } from "@src/services/site/site-config.server";
import { getCachedSitemap, setCachedSitemap } from "@src/services/content/seo/sitemap-cache";
import {
  buildSitemapPlan,
  loadSitemapEntries,
  resolvePublicBase,
  type SitemapCollectionSource,
} from "@src/services/content/seo/sitemap-plan.server";

const XML_HEADERS = {
  "Content-Type": "application/xml",
  "Cache-Control": "max-age=300",
} as const;

/** The plugin's `frontendDomain` setting names the public site of a headless install. */
async function resolvePublicBaseForTenant(
  tenantId: string | undefined,
  requestOrigin: string,
): Promise<string> {
  const state = await pluginRegistry.getPluginState("sitemap", tenantId || "default");
  const settings = (state?.settings ?? {}) as Record<string, unknown>;
  return resolvePublicBase(settings.frontendDomain, requestOrigin);
}

export const GET: RequestHandler = async ({ locals, url }) => {
  const tenantId = (locals.tenantId as string | null | undefined) ?? undefined;
  if (!dbAdapter) return new Response("Database not initialized", { status: 500 });

  const cacheKey = tenantId ?? "global";
  const cached = getCachedSitemap(cacheKey);
  if (cached) return new Response(cached, { headers: XML_HEADERS });

  const cms = new LocalCMS(dbAdapter, { tenantId });
  const collections = (await cms.collections.list()) as SitemapCollectionSource[];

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
    publicBase: await resolvePublicBaseForTenant(tenantId, url.origin),
    defaultLang: getPublicSettingSync("DEFAULT_CONTENT_LANGUAGE") || "en",
    siteStarterEnabled: isSiteStarterEnabled(),
  });

  setCachedSitemap(cacheKey, plan.indexXml);

  return new Response(plan.indexXml, {
    headers: { "Content-Type": "application/xml", "Cache-Control": "max-age=3600" },
  });
};
