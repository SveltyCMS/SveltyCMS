/**
 * @file src/routes/sitemap-[collection]-[n].xml/+server.ts
 * @description One chunked child sitemap (`<urlset>`) referenced by `/sitemap.xml`.
 *
 * ### Features
 * - Public by contract (`/sitemap-` is a public prefix) so crawlers never hit the
 *   login redirect, whatever the site-starter flag says
 * - Bounded files: at most 50 000 URLs (sitemaps.org limit), split by
 *   `buildSitemapPlan` so a 100 000-entry collection becomes two children
 * - Tenant-scoped: entries are loaded for `locals.tenantId`; a chunk only ever
 *   contains that tenant's URLs
 * - Only collections the CMS can route publicly are served — an unknown,
 *   opted-out (`seo.sitemap: false`) or unroutable collection is a 404, never an
 *   empty-but-valid file a crawler would keep retrying
 * - `<loc>` values come from the sitemap plugin's `frontendDomain` when set
 */

import type { RequestHandler } from "@sveltejs/kit";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { isSiteStarterEnabled } from "@src/services/site/site-config.server";
import {
  buildSitemapPlan,
  loadSitemapEntries,
  parseSitemapChunkPath,
  type SitemapCollectionSource,
} from "@src/services/content/seo/sitemap-plan.server";
import { resolvePublicBaseForTenant } from "@src/services/content/seo/sitemap-public.server";

const NOT_FOUND = () => new Response("Not found", { status: 404 });

export const GET: RequestHandler = async ({ locals, url }) => {
  const target = parseSitemapChunkPath(url.pathname);
  if (!target) return NOT_FOUND();

  const tenantId = (locals.tenantId as string | null | undefined) ?? undefined;
  if (!dbAdapter) return new Response("Database not initialized", { status: 500 });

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
    onlyCollection: target.collection,
  });

  const chunk = plan.chunks.find((candidate) => candidate.index === target.index);
  if (!chunk) return NOT_FOUND();

  return new Response(chunk.xml, {
    headers: { "Content-Type": "application/xml", "Cache-Control": "max-age=300" },
  });
};
