/**
 * @file tests/unit/services/sitemap-plan.test.ts
 * @description Unit tests for the chunked sitemap plan (index + child files).
 *
 * Features:
 * - Protocol limits: 50 001 URLs become an index with exactly two children and
 *   no child exceeds the sitemaps.org 50 000-URL cap
 * - Per-collection contract: `system_*` tables are never advertised,
 *   `seo.sitemap: false` opts a collection out, `pages` needs the site starter
 * - Public base: a configured frontend domain (headless install) is used for
 *   every `<loc>`; an API host is never advertised
 * - Tenant scope: each plan only ever contains the entries its own loader
 *   returned, so identical slugs in two tenants cannot cross over
 * - Failure isolation: one unreadable collection is skipped, the rest survive
 */

import { describe, expect, it, vi } from "vitest";
import {
  MAX_ENTRIES_PER_COLLECTION,
  buildSitemapPlan,
  collectionIsPublic,
  loadSitemapEntries,
  parseSitemapChunkPath,
  publicDiscoveryCollections,
  resolvePublicBase,
  sitemapChunkLoc,
  type SitemapCollectionSource,
} from "@src/services/content/seo/sitemap-plan.server";
import { SITEMAP_MAX_URLS_PER_FILE } from "@src/services/content/seo/sitemap-builder";
import type { SitemapEntryInput } from "@src/services/content/seo/sitemap-builder";

const ORIGIN = "https://api.example.com";

function plan(overrides: Partial<Parameters<typeof buildSitemapPlan>[0]> = {}) {
  return buildSitemapPlan({
    collections: [],
    loadEntries: async () => [],
    origin: ORIGIN,
    defaultLang: "en",
    siteStarterEnabled: false,
    ...overrides,
  });
}

function entry(slug: string, extra: Record<string, unknown> = {}): SitemapEntryInput {
  return { collection: "posts", slug, ...extra };
}

describe("resolvePublicBase", () => {
  it("prefers the configured frontend domain over the API request origin", () => {
    expect(resolvePublicBase("https://www.example.com", ORIGIN)).toBe("https://www.example.com");
    expect(resolvePublicBase("www.example.com/", ORIGIN)).toBe("https://www.example.com");
  });

  it("falls back to the request origin when the setting is blank or malformed", () => {
    expect(resolvePublicBase(undefined, ORIGIN)).toBe(ORIGIN);
    expect(resolvePublicBase("   ", ORIGIN)).toBe(ORIGIN);
    expect(resolvePublicBase("not a url", ORIGIN)).toBe(ORIGIN);
  });
});

describe("parseSitemapChunkPath / sitemapChunkLoc", () => {
  it("round-trips a hyphenated collection name", () => {
    const loc = sitemapChunkLoc("https://www.example.com", "blog-posts", 3);
    expect(loc).toBe("https://www.example.com/sitemap-blog-posts-3.xml");
    expect(parseSitemapChunkPath(new URL(loc).pathname)).toEqual({
      collection: "blog-posts",
      index: 3,
    });
  });

  it("rejects paths that are not child sitemaps", () => {
    expect(parseSitemapChunkPath("/sitemap.xml")).toBeNull();
    expect(parseSitemapChunkPath("/sitemap-posts-latest.xml")).toBeNull();
    expect(parseSitemapChunkPath("/posts-0.xml")).toBeNull();
  });
});

describe("collectionIsPublic", () => {
  it("honours seo.sitemap: false for every collection", () => {
    const optedOut: SitemapCollectionSource = { name: "posts", seo: { sitemap: false } };
    expect(collectionIsPublic(optedOut, true)).toBe(false);
  });

  it("requires the site starter for pages and defaults everything else public", () => {
    expect(collectionIsPublic({ name: "pages" }, false)).toBe(false);
    expect(collectionIsPublic({ name: "pages" }, true)).toBe(true);
    expect(collectionIsPublic({ name: "posts" }, false)).toBe(true);
    expect(collectionIsPublic({ name: "posts", seo: {} }, false)).toBe(true);
  });
});

describe("publicDiscoveryCollections", () => {
  it("excludes internal tables, redirects, opt-outs, and unroutable pages", () => {
    const collections: SitemapCollectionSource[] = [
      { name: "system_users" },
      { name: "redirects" },
      { name: "forms", seo: { sitemap: false } },
      { name: "pages" },
      { name: "posts" },
    ];

    expect(publicDiscoveryCollections(collections, false).map((c) => c.name)).toEqual(["posts"]);
    expect(publicDiscoveryCollections(collections, true).map((c) => c.name)).toEqual([
      "pages",
      "posts",
    ]);
  });
});

describe("loadSitemapEntries", () => {
  it("paginates past the SDK page clamp instead of truncating the sitemap", async () => {
    const total = 450;
    const findPage = vi.fn(async (_name: string, limit: number, offset: number) =>
      Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, index) =>
        entry(`post-${offset + index}`),
      ),
    );

    const rows = await loadSitemapEntries(findPage, "posts");

    expect(rows).toHaveLength(total);
    expect(rows[0].collection).toBe("posts");
    expect(rows[449].slug).toBe("post-449");
    expect(findPage).toHaveBeenCalledTimes(3);
  });

  it("stops at the per-collection ceiling", async () => {
    const findPage = vi.fn(async (_name: string, limit: number, offset: number) =>
      Array.from({ length: limit }, (_, index) => entry(`post-${offset + index}`)),
    );

    const rows = await loadSitemapEntries(findPage, "posts", 400);

    expect(rows.length).toBeLessThanOrEqual(400);
    expect(findPage).toHaveBeenCalledTimes(2);
  });
});

describe("buildSitemapPlan", () => {
  it("emits an index with two children for 50 001 URLs and never exceeds the cap", async () => {
    const total = 50_001;
    const rows = Array.from({ length: total }, (_, index) => entry(`post-${index}`));

    const result = await plan({
      collections: [{ name: "posts" }],
      loadEntries: async () => rows,
    });

    expect(result.chunks).toHaveLength(2);
    expect(result.chunks[0].urlCount).toBe(SITEMAP_MAX_URLS_PER_FILE);
    expect(result.chunks[1].urlCount).toBe(1);
    for (const chunk of result.chunks) {
      expect(chunk.urlCount).toBeLessThanOrEqual(SITEMAP_MAX_URLS_PER_FILE);
      expect((chunk.xml.match(/<url>/g) ?? []).length).toBe(chunk.urlCount);
    }
    expect(result.indexXml.match(/<sitemap>/g) ?? []).toHaveLength(2);
    expect(result.indexXml).toContain(`<loc>${ORIGIN}/sitemap-posts-0.xml</loc>`);
    expect(result.indexXml).toContain(`<loc>${ORIGIN}/sitemap-posts-1.xml</loc>`);
  });

  it("clamps a caller-supplied chunk size to the protocol limit", async () => {
    const rows = Array.from({ length: 60_000 }, (_, index) => entry(`post-${index}`));

    const result = await plan({
      collections: [{ name: "posts" }],
      loadEntries: async () => rows,
      maxUrlsPerFile: 1_000_000,
    });

    expect(result.chunks.map((chunk) => chunk.urlCount)).toEqual([
      SITEMAP_MAX_URLS_PER_FILE,
      SITEMAP_MAX_URLS_PER_FILE - 40_000,
    ]);
  });

  it("skips system collections and collections opted out of the sitemap", async () => {
    const loadEntries = vi.fn(async (collection: string) => [entry(`${collection}-slug`)]);

    const result = await plan({
      collections: [
        { name: "system_users" },
        { name: "posts" },
        { name: "forms", seo: { sitemap: false } },
        { name: "pages" },
      ],
      loadEntries,
      siteStarterEnabled: false,
    });

    expect(loadEntries.mock.calls.map(([name]) => name)).toEqual(["posts"]);
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0].collection).toBe("posts");
    expect(result.indexXml).not.toContain("system_users");
    expect(result.indexXml).not.toContain("forms");
    expect(result.indexXml).not.toContain("pages");
  });

  it("builds <loc> from the public frontend domain, not the API host", async () => {
    const result = await plan({
      collections: [{ name: "posts" }],
      loadEntries: async () => [entry("hello", { status: "publish" })],
      origin: "https://api.internal.example",
      publicBase: "https://www.example.com/",
    });

    expect(result.chunks[0].xml).toContain("<loc>https://www.example.com/posts/hello</loc>");
    expect(result.chunks[0].xml).not.toContain("api.internal.example");
    expect(result.indexXml).toContain("<loc>https://www.example.com/sitemap-posts-0.xml</loc>");
    expect(result.indexXml).not.toContain("api.internal.example");
  });

  it("keeps two tenants with identical slugs separate", async () => {
    const tenantA = await plan({
      collections: [{ name: "pages" }],
      loadEntries: async () => [entry("about", { collection: "pages", status: "publish" })],
      publicBase: "https://tenant-a.example.com",
      siteStarterEnabled: true,
    });
    const tenantB = await plan({
      collections: [{ name: "pages" }],
      loadEntries: async () => [entry("about", { collection: "pages", status: "publish" })],
      publicBase: "https://tenant-b.example.com",
      siteStarterEnabled: true,
    });

    // The same slug lives in both tenants; each document may only advertise the
    // base of the tenant that produced it.
    expect(tenantA.chunks[0].xml).toContain("<loc>https://tenant-a.example.com/about</loc>");
    expect(tenantA.chunks[0].xml).not.toContain("tenant-b.example.com");
    expect(tenantB.chunks[0].xml).toContain("<loc>https://tenant-b.example.com/about</loc>");
    expect(tenantB.chunks[0].xml).not.toContain("tenant-a.example.com");
  });

  it("skips a collection whose loader fails and keeps the rest", async () => {
    const result = await plan({
      collections: [{ name: "broken" }, { name: "posts" }],
      loadEntries: async (collection: string) => {
        if (collection === "broken") throw new Error("schema cache mismatch");
        return [entry("survivor")];
      },
    });

    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0].collection).toBe("posts");
    expect(result.indexXml).toContain("sitemap-posts-0.xml");
    expect(result.indexXml).not.toContain("broken");
  });

  it("never loads a collection a child-sitemap request did not ask for", async () => {
    const loadEntries = vi.fn(async (collection: string) => [entry(`${collection}-slug`)]);

    const result = await plan({
      collections: [{ name: "posts" }, { name: "articles" }],
      loadEntries,
      onlyCollection: "articles",
    });

    expect(loadEntries).toHaveBeenCalledTimes(1);
    expect(loadEntries).toHaveBeenCalledWith("articles");
    expect(result.chunks[0].collection).toBe("articles");
  });

  it("caps what one collection can contribute", async () => {
    expect(MAX_ENTRIES_PER_COLLECTION).toBe(SITEMAP_MAX_URLS_PER_FILE * 2);
  });

  it("appends extra sitemap documents (images/news) to the index", async () => {
    const result = await plan({
      collections: [{ name: "posts" }],
      loadEntries: async () => [entry("hello")],
      publicBase: "https://www.example.com",
      extraIndexEntries: [
        { loc: "https://www.example.com/sitemap-images.xml" },
        { loc: "https://www.example.com/sitemap-news.xml" },
      ],
    });

    expect(result.chunks).toHaveLength(1);
    expect(result.indexXml).toContain("<loc>https://www.example.com/sitemap-images.xml</loc>");
    expect(result.indexXml).toContain("<loc>https://www.example.com/sitemap-news.xml</loc>");
  });
});
