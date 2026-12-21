/**
 * @file src/services/site/page-resolver.server.ts
 * @description Resolves public site pages from the `pages` collection via LocalCMS,
 * with a narrow fallback to published blog entries (`posts` / `post`) so imported
 * WordPress posts remain reachable at `/<slug>`.
 */

import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { logger } from "@utils/logger";
import { sanitizeHtml } from "@src/utils/sanitize-html.server";
import { pathToPageSlug } from "./site-config.server";
import type { SiteContentBlock, SitePage, SitePageContent } from "./types";

export interface ResolveSitePageOptions {
  pathname: string;
  tenantId?: string | null;
  draft?: boolean;
  entryId?: string;
  user?: any;
}

/**
 * Pick the string for `lang`, tolerating legacy/malformed shapes.
 *
 * Rows exist where a locale maps to an object (`{ en: { title, content } }`)
 * rather than HTML; treating that as text made the render-side sanitizer throw
 * on `.includes`. A non-string falls back to its `content` field when present,
 * then to the empty string, so a data problem cannot 500 the page.
 */
function localizeField(value: unknown, lang: string): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";

  const record = value as Record<string, unknown>;
  const candidate = record[lang] ?? record.en ?? Object.values(record)[0];
  if (typeof candidate === "string") return candidate;

  if (candidate && typeof candidate === "object") {
    const content = (candidate as Record<string, unknown>).content;
    if (typeof content === "string") return content;
  }

  return "";
}

/**
 * Sanitize rich-text block bodies before they reach the renderer's `{@html}`
 * sink. The client never parses authored HTML (the parser is server-only), so
 * this is the render-side trust boundary; the write path already sanitizes
 * persisted values.
 */
function sanitizeContent(content: SitePage["content"]): SitePage["content"] {
  if (!content) return content;

  const sanitizeBlocks = (document: SitePageContent): SitePageContent => ({
    ...document,
    blocks: document.blocks?.map((block: SiteContentBlock) =>
      block.type === "richtext" && block.body
        ? { ...block, body: sanitizeHtml(block.body) }
        : block,
    ),
  });

  if (typeof content === "string") {
    try {
      return JSON.stringify(sanitizeBlocks(JSON.parse(content) as SitePageContent));
    } catch {
      // Unparsable content renders nothing in the client parser; keep it as-is.
      return content;
    }
  }

  return sanitizeBlocks(content);
}

export function localizeSitePage(page: SitePage, lang: string): SitePage {
  return {
    ...page,
    title: localizeField(page.title, lang),
    heroHeading: localizeField(page.heroHeading, lang),
    heroSubheading: localizeField(page.heroSubheading, lang),
    body: sanitizeHtml(localizeField(page.body, lang)),
    content: sanitizeContent(page.content),
    ctaText: localizeField(page.ctaText, lang),
  };
}

export const FALLBACK_RENDERABLE_COLLECTIONS = ["posts", "post"] as const;

/**
 * Project a blog post row onto the site renderer's page shape.
 *
 * WordPress imports store rich text in `content`, while the site renderer reads
 * `body`. Keep the original row (title/slug/SEO) and only bridge the body.
 */
export function toRenderableSitePage(row: Record<string, unknown>): SitePage {
  const body = row.body ?? row.content;
  // Only structured block documents belong in `content`; imported WordPress
  // rich text is an HTML string and must render through the sanitized `body`
  // sink, never ride along as an unsanitized hydration payload.
  const structuredContent =
    row.content && typeof row.content === "object"
      ? (row.content as SitePage["content"])
      : undefined;
  return {
    ...(row as SitePage),
    body: body as SitePage["body"],
    content: structuredContent,
    slug: (row.slug as string | undefined) ?? (row._slug as string | undefined),
  };
}

/**
 * Fetches a site page entry by URL path or preview entry id.
 *
 * Resolution is published-only unless `draft` is true. When no `pages` entry
 * matches `/<slug>`, published rows from the small allowlist of renderable blog
 * collections are tried too; drafts and unknown collections stay unresolved.
 */
export async function resolveSitePage(options: ResolveSitePageOptions): Promise<SitePage | null> {
  if (!dbAdapter) return null;

  const { pathname, tenantId, draft = false, entryId, user } = options;
  const cms = new LocalCMS(dbAdapter, { tenantId: tenantId ?? undefined });
  const slug = pathToPageSlug(pathname);
  const filter: Record<string, unknown> = entryId ? { _id: entryId } : { slug };

  const findOne = async (collectionId: string): Promise<Record<string, unknown> | null> => {
    try {
      const result = await cms.collections.find(collectionId, {
        filter,
        limit: 1,
        tenantId,
        publicationFilter: draft ? "all" : "published",
        user,
        system: draft ? true : undefined,
      });
      if (!result?.success || !Array.isArray(result.data) || result.data.length === 0) {
        return null;
      }
      return result.data[0] as Record<string, unknown>;
    } catch (err) {
      // An install with no `pages` collection is the normal empty homepage
      // (the loader then redirects). That is not a failed resolve.
      const code = (err as { code?: string } | null)?.code;
      if (code === "COLLECTION_NOT_FOUND") {
        logger.debug("[Site] Site collection is not installed", { collectionId, slug, entryId });
        return null;
      }
      logger.warn("[Site] Page resolve failed", { collectionId, slug, entryId, error: err });
      return null;
    }
  };

  const page = await findOne("pages");
  if (page) return page as SitePage;
  if (entryId) return null;

  for (const collectionId of FALLBACK_RENDERABLE_COLLECTIONS) {
    const row = await findOne(collectionId);
    if (row) return toRenderableSitePage(row);
  }

  return null;
}
