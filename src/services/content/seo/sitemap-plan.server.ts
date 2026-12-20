/**
 * @file src/services/content/seo/sitemap-plan.server.ts
 * @description Builds the chunked sitemap plan (index + child urlset files) for one tenant.
 *
 * ### Features
 * - Collection selection is an explicit contract: `system_*` tables are never
 *   advertised, `seo.sitemap === false` opts a collection out, and a collection
 *   the CMS cannot route publicly is skipped instead of emitting a dead URL
 * - Tenant scope stays with the caller: the plan is built from the entries the
 *   caller loaded for `locals.tenantId`, and the child sitemap URLs are derived
 *   from that tenant's public base (never a global/process-wide value)
 * - Protocol limits: each child file holds at most `SITEMAP_MAX_URLS_PER_FILE`
 *   URLs, and the index points at `/sitemap-<collection>-<n>.xml` children
 * - `<loc>` comes from the public base (frontend domain on headless installs),
 *   so an API host is never advertised as a canonical page URL
 * - Dependency-injected loading keeps the plan pure enough to unit-test without
 *   a database
 */

import { logger } from "@utils/logger";
import {
  type SitemapEntryInput,
  type SitemapIndexEntry,
  SITEMAP_MAX_URLS_PER_FILE,
  buildSitemapIndexXml,
  buildUrlsetXml,
  chunkSitemapBlocks,
  sitemapUrlBlocks,
} from "./sitemap-builder";

/** Collection schemas the plan needs; a structural subset of `Schema`. */
export interface SitemapCollectionSource {
  name: string;
  seo?: { sitemap?: boolean } | null;
}

/** SDK page size — the list clamp never truncates a page below this. */
const SITEMAP_PAGE_SIZE = 200;

/** Upper bound per collection (2 child files at the protocol limit). */
export const MAX_ENTRIES_PER_COLLECTION = SITEMAP_MAX_URLS_PER_FILE * 2;

/** Returns one page of published entries for a collection. */
export type SitemapEntryPageFinder = (
  collection: string,
  limit: number,
  offset: number,
) => Promise<unknown[]>;

/**
 * Loads every published entry of one collection, paginated so the SDK's page-size
 * clamp never silently truncates large collections out of the sitemap.
 */
export async function loadSitemapEntries(
  findPage: SitemapEntryPageFinder,
  collection: string,
  maxEntries: number = MAX_ENTRIES_PER_COLLECTION,
): Promise<SitemapEntryInput[]> {
  const entries: SitemapEntryInput[] = [];
  let offset = 0;
  for (;;) {
    const rows = await findPage(collection, SITEMAP_PAGE_SIZE, offset);
    for (const row of rows) {
      entries.push({ ...(row as Record<string, unknown>), collection });
    }
    if (rows.length < SITEMAP_PAGE_SIZE) break;
    offset += SITEMAP_PAGE_SIZE;
    if (offset >= maxEntries) break;
  }
  return entries;
}

export interface SitemapPlanOptions {
  /** Collection schemas for the active tenant (already tenant-scoped by the caller). */
  collections: SitemapCollectionSource[];
  /** Loads every indexable entry of one collection for the active tenant. */
  loadEntries: (collection: string) => Promise<SitemapEntryInput[]>;
  /** Request origin — the API host, used only when no public base is configured. */
  origin: string;
  /** Public frontend base (plugin `frontendDomain`). Falls back to `origin`. */
  publicBase?: string | null;
  defaultLang: string;
  /** When true, `pages` entries map to the site-starter routes (`/slug`). */
  siteStarterEnabled: boolean;
  /** URLs per child file; clamped to the sitemaps.org limit. */
  maxUrlsPerFile?: number;
  /** Build only this collection (child-sitemap requests). */
  onlyCollection?: string;
  /** Additional sitemap documents (images, news) appended to the index. */
  extraIndexEntries?: SitemapIndexEntry[];
}

export interface SitemapChunk {
  collection: string;
  index: number;
  /** Absolute URL of the child sitemap file. */
  loc: string;
  urlCount: number;
  xml: string;
}

export interface SitemapPlan {
  indexXml: string;
  chunks: SitemapChunk[];
}

/** Collections that are never part of the public site. */
const SYSTEM_COLLECTION_PREFIX = "system_";

/**
 * Resolves the base URL for `<loc>`: the configured frontend domain when the
 * plugin has one (headless installs), otherwise the request origin.
 */
export function resolvePublicBase(frontendDomain: unknown, requestOrigin: string): string {
  const candidate =
    typeof frontendDomain === "string" && frontendDomain.trim() ? frontendDomain.trim() : "";
  if (!candidate) return stripTrailingSlashes(requestOrigin);

  const withProtocol = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
  try {
    return stripTrailingSlashes(new URL(withProtocol).toString());
  } catch {
    // catch-allow: a malformed setting must not take the sitemap down; the
    // request origin is the only base we can vouch for.
    return stripTrailingSlashes(requestOrigin);
  }
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Absolute URL of a child sitemap file. */
export function sitemapChunkLoc(publicBase: string, collection: string, index: number): string {
  return `${stripTrailingSlashes(publicBase)}/sitemap-${encodeURIComponent(collection)}-${index}.xml`;
}

/** Parses `/sitemap-<collection>-<n>.xml`; the collection may contain hyphens. */
export function parseSitemapChunkPath(
  pathname: string,
): { collection: string; index: number } | null {
  const match = /^\/sitemap-(.+)-(\d+)\.xml$/.exec(pathname);
  if (!match) return null;
  const [, rawCollection, rawIndex] = match;
  let collection = rawCollection;
  try {
    collection = decodeURIComponent(rawCollection);
  } catch {
    // catch-allow: an undecodable segment simply cannot name a collection.
    return null;
  }
  return { collection, index: Number(rawIndex) };
}

/**
 * Whether the CMS can prove a public URL for a collection's entries.
 *
 * - `pages` is only routed by the in-repo site starter (`/slug`); with the
 *   starter off nothing serves those entries, so advertising them would emit
 *   URLs that 404.
 * - Every other collection is served by the frontend app at
 *   `/{collection}/{slug}` — the documented headless pattern.
 * - `seo.sitemap: false` opts any collection out, whatever its route status.
 */
export function collectionIsPublic(
  collection: SitemapCollectionSource,
  siteStarterEnabled: boolean,
): boolean {
  if (collection.seo?.sitemap === false) return false;
  if (collection.name === "pages") return siteStarterEnabled;
  return true;
}

/**
 * Collections that may appear in public discovery documents: sitemap chunks,
 * image and news sitemaps, and `llms.txt`. Excludes CMS-internal tables and
 * the redirects collection, then applies `collectionIsPublic`.
 */
export function publicDiscoveryCollections<T extends SitemapCollectionSource>(
  collections: readonly T[],
  siteStarterEnabled: boolean,
): T[] {
  return collections.filter(
    (collection) =>
      typeof collection.name === "string" &&
      collection.name.length > 0 &&
      !collection.name.startsWith(SYSTEM_COLLECTION_PREFIX) &&
      collection.name !== "redirects" &&
      collectionIsPublic(collection, siteStarterEnabled),
  );
}

/**
 * Builds the index and every child file for the tenant the caller resolved.
 * Entries are loaded per collection — one collection never leaks into another's
 * file, and nothing here reads a global tenant.
 */
export async function buildSitemapPlan(options: SitemapPlanOptions): Promise<SitemapPlan> {
  const base = resolvePublicBase(options.publicBase, options.origin);

  const selected = publicDiscoveryCollections(
    options.collections,
    options.siteStarterEnabled,
  ).filter((collection) => !options.onlyCollection || collection.name === options.onlyCollection);

  const chunks: SitemapChunk[] = [];
  for (const collection of selected) {
    let entries: SitemapEntryInput[];
    try {
      entries = await options.loadEntries(collection.name);
    } catch (error) {
      // One unreadable collection (schema cache mismatch, dropped table) must
      // not take the whole public sitemap down: the other collections still
      // have a valid contract with the crawler.
      logger.warn("[Sitemap] Skipping collection that failed to load", {
        collection: collection.name,
        error,
      });
      continue;
    }
    const blocks = sitemapUrlBlocks({
      origin: base,
      entries,
      defaultLang: options.defaultLang,
      siteStarterEnabled: options.siteStarterEnabled,
    });

    const grouped = chunkSitemapBlocks(blocks, options.maxUrlsPerFile ?? SITEMAP_MAX_URLS_PER_FILE);
    grouped.forEach((group, index) => {
      chunks.push({
        collection: collection.name,
        index,
        loc: sitemapChunkLoc(base, collection.name, index),
        urlCount: group.length,
        xml: buildUrlsetXml(group.map((block) => block.xml)),
      });
    });
  }

  const children: SitemapIndexEntry[] = [
    ...chunks.map((chunk) => ({ loc: chunk.loc })),
    ...(options.extraIndexEntries ?? []),
  ];
  return { indexXml: buildSitemapIndexXml(children), chunks };
}
