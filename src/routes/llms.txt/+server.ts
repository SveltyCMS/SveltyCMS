/**
 * @file src/routes/llms.txt/+server.ts
 * @description Dynamic llms.txt generator for LLM crawlers and agents
 * (https://llmstxt.org/): site name + description, then curated per-collection
 * sections linking the published entries. Served as text/plain with a short
 * in-memory cache per tenant.
 *
 * Features:
 * - Uses the sitemap plugin's `frontendDomain` (headless installs) so links point
 *   at the public frontend, not the API host
 * - Honours `seo.sitemap: false`, per-entry `noindex` / external canonical, and the
 *   site-starter `pages` gate — the same visibility contract as the XML sitemap
 * - Caches per tenant with the shared discovery cache (invalidated on publish/delete)
 */

import type { RequestHandler } from "@sveltejs/kit";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { isSiteStarterEnabled } from "@src/services/site/site-config.server";
import {
  buildLlmsTxt,
  entryIsIndexable,
  publicEntryUrl,
  type LlmsSection,
} from "@src/services/content/seo/sitemap-builder";
import {
  getCachedSitemap,
  setCachedSitemap,
  sitemapCacheKey,
} from "@src/services/content/seo/sitemap-cache";
import {
  publicDiscoveryCollections,
  type SitemapCollectionSource,
} from "@src/services/content/seo/sitemap-plan.server";
import { resolvePublicBaseForTenant } from "@src/services/content/seo/sitemap-public.server";

const MAX_LINKS_PER_COLLECTION = 50;
const MAX_COLLECTIONS = 20;
const MAX_TOTAL_LINKS = 500;

type LlmsCollection = SitemapCollectionSource & { label?: string };

export const GET: RequestHandler = async ({ locals, url }) => {
  const tenantId = (locals.tenantId as string | null | undefined) ?? undefined;
  if (!dbAdapter) return new Response("Database not initialized", { status: 500 });

  const cacheKey = sitemapCacheKey("llms", tenantId);
  const cached = getCachedSitemap(cacheKey);
  if (cached) {
    return new Response(cached, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "max-age=300",
      },
    });
  }

  const cms = new LocalCMS(dbAdapter, { tenantId });
  const siteStarterEnabled = isSiteStarterEnabled();
  const publicBase = await resolvePublicBaseForTenant(tenantId, url.origin);
  const siteName = getPublicSettingSync("SITE_NAME") || "SveltyCMS";
  const description = getPublicSettingSync("SITE_SLOGAN") || "";
  const defaultLang = getPublicSettingSync("DEFAULT_CONTENT_LANGUAGE") || "en";

  const collections = (await cms.collections.list()) as LlmsCollection[];
  const publicCollections = publicDiscoveryCollections(collections, siteStarterEnabled);
  // Site pages first when the site starter owns the public routes.
  const ordered = [...publicCollections].sort((a, b) => {
    const aPage = siteStarterEnabled && a.name === "pages" ? 0 : 1;
    const bPage = siteStarterEnabled && b.name === "pages" ? 0 : 1;
    return aPage - bPage;
  });

  const targetCols = ordered.slice(0, MAX_COLLECTIONS);
  // Fetch all target collections concurrently instead of serially (up to N× speedup).
  const fetchedRows = await Promise.all(
    targetCols.map(async (col) => {
      try {
        const result = await cms.collections.find(col.name, {
          publicationFilter: "published",
          tenantId,
          limit: MAX_LINKS_PER_COLLECTION,
        });
        return { col, rows: Array.isArray(result?.data) ? result.data : [] };
      } catch {
        // Gracefully skip collections that fail to resolve (e.g., schema cache mismatch)
        return { col, rows: [] as Record<string, unknown>[] };
      }
    }),
  );

  const sections: LlmsSection[] = [];
  let totalLinks = 0;

  for (const { col, rows } of fetchedRows) {
    if (totalLinks >= MAX_TOTAL_LINKS) break;
    const links: LlmsSection["links"] = [];
    for (const entry of rows) {
      const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
      if (!slug) continue;
      if (!entryIsIndexable({ ...entry, collection: col.name }, publicBase, defaultLang)) continue;

      const entryUrl = publicEntryUrl({
        origin: publicBase,
        collection: col.name,
        slug,
        siteStarterEnabled,
      });
      if (!entryUrl) continue;

      const rawTitle = entry.title;
      const title =
        typeof rawTitle === "string"
          ? rawTitle
          : rawTitle && typeof rawTitle === "object"
            ? String(
                (rawTitle as Record<string, unknown>)[defaultLang] ??
                  (rawTitle as Record<string, unknown>).en ??
                  Object.values(rawTitle as Record<string, unknown>)[0] ??
                  "",
              )
            : String(entry.name ?? slug);
      const description = typeof entry.description === "string" ? entry.description : "";

      links.push({ title, url: entryUrl, description });
      totalLinks += 1;
      if (totalLinks >= MAX_TOTAL_LINKS) break;
    }

    if (links.length > 0) {
      sections.push({ heading: String(col.label ?? col.name), links });
    }
  }

  const txt = buildLlmsTxt({ siteName, description, sections });
  setCachedSitemap(cacheKey, txt);

  return new Response(txt, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "max-age=300",
    },
  });
};
