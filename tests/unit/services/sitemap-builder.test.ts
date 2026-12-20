/**
 * @file tests/unit/services/sitemap-builder.test.ts
 * @description Unit tests for the pure sitemap and robots.txt serializers.
 *
 * Covers XML escaping, W3C date conversion, locale discovery, per-entry
 * indexing controls (noindex / external canonical), site-starter URL mapping
 * with hreflang alternates, and robots.txt content.
 */

import { describe, expect, it } from "vitest";
import {
  buildImageSitemapXml,
  buildLlmsTxt,
  buildNewsSitemapXml,
  buildRobotsTxt,
  buildSitemapXml,
  entryIsIndexable,
  entryLocales,
  escapeXml,
  publicEntryUrl,
  toW3CDateTime,
  type SitemapEntryInput,
} from "@src/services/content/seo/sitemap-builder";

const ORIGIN = "https://example.com";

describe("escapeXml", () => {
  it("escapes all XML-significant characters", () => {
    expect(escapeXml(`a&b<c>"d"'e'`)).toBe("a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;");
  });
});

describe("toW3CDateTime", () => {
  it("passes valid ISO strings through and drops invalid values", () => {
    expect(toW3CDateTime("2026-10-08")).toBe("2026-10-08");
    expect(toW3CDateTime("2026-10-08T12:00:00.000Z")).toBe("2026-10-08T12:00:00.000Z");
    expect(toW3CDateTime("not a date")).toBeNull();
    expect(toW3CDateTime(undefined)).toBeNull();
    expect(toW3CDateTime(null)).toBeNull();
  });

  it("normalizes Date objects and numeric timestamps", () => {
    const date = new Date("2026-10-08T12:00:00.000Z");
    expect(toW3CDateTime(date)).toBe("2026-10-08T12:00:00.000Z");
    expect(toW3CDateTime(date.getTime())).toBe("2026-10-08T12:00:00.000Z");
    expect(toW3CDateTime(new Date("invalid"))).toBeNull();
    expect(toW3CDateTime(Number.NaN)).toBeNull();
  });
});

describe("entryLocales", () => {
  it("collects locales from SEO data, translations metadata and translated fields", () => {
    const entry: SitemapEntryInput = {
      collection: "pages",
      slug: "home",
      seo: { en: { title: "T" }, de: { title: "T" } },
      translations: [
        { languageTag: "fr", translationName: "Français" },
        { languageTag: "de", translationName: "Deutsch" },
      ],
      title: { en: "Home", "pt-BR": "Início" },
    };
    expect(entryLocales(entry)).toEqual(["de", "en", "fr", "pt-BR"]);
  });

  it("ignores non-locale record keys", () => {
    const entry: SitemapEntryInput = {
      collection: "pages",
      slug: "home",
      seo: { title: "Flat", description: "No locales here" },
      content: { blocks: ["a", "b"] },
    };
    expect(entryLocales(entry)).toEqual([]);
  });
});

describe("entryIsIndexable", () => {
  it("skips entries with noindex or none robots directives", () => {
    const noindex: SitemapEntryInput = {
      collection: "pages",
      slug: "hidden",
      seo: { en: { robotsMeta: "noindex, nofollow" } },
    };
    expect(entryIsIndexable(noindex, ORIGIN, "en")).toBe(false);

    const none: SitemapEntryInput = {
      collection: "pages",
      slug: "hidden2",
      seo: { en: { robotsMeta: "none" } },
    };
    expect(entryIsIndexable(none, ORIGIN, "en")).toBe(false);
  });

  it("keeps indexable entries and entries without SEO data", () => {
    expect(entryIsIndexable({ collection: "pages", slug: "about" }, ORIGIN, "en")).toBe(true);
    expect(
      entryIsIndexable(
        { collection: "pages", slug: "about", seo: { en: { robotsMeta: "index, follow" } } },
        ORIGIN,
        "en",
      ),
    ).toBe(true);
  });

  it("treats an external canonical URL as a duplicate and skips the entry", () => {
    const duplicate: SitemapEntryInput = {
      collection: "pages",
      slug: "copy",
      seo: { en: { canonicalUrl: "https://other-site.com/original" } },
    };
    expect(entryIsIndexable(duplicate, ORIGIN, "en")).toBe(false);
  });

  it("keeps same-origin canonical URLs", () => {
    const sameOrigin: SitemapEntryInput = {
      collection: "pages",
      slug: "canonical-target",
      seo: { en: { canonicalUrl: "https://example.com/other-page" } },
    };
    expect(entryIsIndexable(sameOrigin, ORIGIN, "en")).toBe(true);
  });
});

describe("buildSitemapXml", () => {
  const baseEntry: SitemapEntryInput = {
    collection: "pages",
    slug: "about",
    updatedAt: "2026-10-08T12:00:00.000Z",
  };

  it("maps pages entries to site-starter routes with hreflang alternates", () => {
    const entry: SitemapEntryInput = {
      ...baseEntry,
      seo: { en: { title: "T" }, de: { title: "T" } },
    };
    const xml = buildSitemapXml({
      origin: ORIGIN,
      entries: [entry],
      defaultLang: "en",
      siteStarterEnabled: true,
    });
    expect(xml).toContain("<loc>https://example.com/about</loc>");
    expect(xml).toContain(
      '<xhtml:link rel="alternate" hreflang="de" href="https://example.com/about?lang=de" />',
    );
    expect(xml).toContain(
      '<xhtml:link rel="alternate" hreflang="x-default" href="https://example.com/about" />',
    );
    expect(
      xml,
      "a hard-coded <priority> is a guess Google ignores; the contract is lastmod only",
    ).not.toContain("<priority>");
    expect(xml).not.toContain("<changefreq>");
  });

  it("maps the home slug to the root without inventing priority or changefreq", () => {
    const xml = buildSitemapXml({
      origin: ORIGIN,
      entries: [{ collection: "pages", slug: "home" }],
      defaultLang: "en",
      siteStarterEnabled: true,
    });
    expect(xml).toContain("<loc>https://example.com/</loc>");
    expect(xml).not.toContain("<priority>");
    expect(xml).not.toContain("<changefreq>");
  });

  it("never advertises a draft row, even when the caller hands one in", () => {
    const xml = buildSitemapXml({
      origin: ORIGIN,
      entries: [
        { collection: "pages", slug: "live", status: "publish" },
        { collection: "pages", slug: "legacy-live", status: "published" },
        { collection: "pages", slug: "draft-row", status: "draft" },
        { collection: "pages", slug: "scheduled-row", status: "schedule" },
      ],
      defaultLang: "en",
      siteStarterEnabled: true,
    });
    expect(xml).toContain("/live<");
    expect(xml).toContain("/legacy-live<");
    expect(xml).not.toContain("draft-row");
    expect(xml).not.toContain("scheduled-row");
    expect(xml.match(/<url>/g)).toHaveLength(2);
  });

  it("uses the generic collection/slug pattern when the site starter is disabled", () => {
    const xml = buildSitemapXml({
      origin: ORIGIN,
      entries: [{ collection: "posts", slug: "hello-world" }],
      defaultLang: "en",
      siteStarterEnabled: false,
    });
    expect(xml).toContain("<loc>https://example.com/posts/hello-world</loc>");
    expect(xml).not.toContain("hreflang");
  });

  it("omits noindex entries and entries without a slug", () => {
    const xml = buildSitemapXml({
      origin: ORIGIN,
      entries: [
        { collection: "pages", slug: "visible" },
        { collection: "pages", slug: "hidden", seo: { en: { robotsMeta: "noindex" } } },
        { collection: "pages", slug: "" },
      ],
      defaultLang: "en",
      siteStarterEnabled: true,
    });
    expect(xml).toContain("visible");
    expect(xml).not.toContain("hidden");
    expect(xml.match(/<url>/g)).toHaveLength(1);
  });

  it("omits lastmod when the timestamp is missing or invalid", () => {
    const xml = buildSitemapXml({
      origin: ORIGIN,
      entries: [{ collection: "pages", slug: "about", updatedAt: "garbage" }],
      defaultLang: "en",
      siteStarterEnabled: true,
    });
    expect(xml).not.toContain("<lastmod>");
  });

  it("escapes slugs and locale tags in URLs", () => {
    const xml = buildSitemapXml({
      origin: ORIGIN,
      entries: [
        {
          collection: "pages",
          slug: "a&b/c<d>",
          seo: { en: { title: "T" }, "pt-BR": { title: "T" } },
        },
      ],
      defaultLang: "en",
      siteStarterEnabled: true,
    });
    expect(xml).toContain("<loc>https://example.com/a%26b/c%3Cd%3E</loc>");
    expect(xml).toContain('hreflang="pt-BR"');
  });
});

describe("buildRobotsTxt", () => {
  it("advertises the sitemap and disallows the admin/auth/system routes", () => {
    const txt = buildRobotsTxt("https://example.com/sitemap.xml");
    expect(txt).toContain("User-agent: *");
    expect(txt).toContain("Allow: /");
    expect(txt).toContain("Disallow: /api/");
    expect(txt).toContain("Disallow: /login");
    expect(txt).toContain("Disallow: /setup");
    expect(txt).toContain("Allow: /");
    for (const adminRoute of [
      "/config",
      "/dashboard",
      "/user",
      "/mediagallery",
      "/plugin",
      "/audit-history",
    ]) {
      expect(txt, `${adminRoute} must never be crawled`).toContain(`Disallow: ${adminRoute}`);
    }
    expect(txt).toContain("Sitemap: https://example.com/sitemap.xml");
    expect(txt).not.toContain("GPTBot");
  });

  it("block-training disallows training crawlers but keeps search surfaces", () => {
    const txt = buildRobotsTxt("https://example.com/sitemap.xml", "block-training");
    expect(txt).toContain("User-agent: GPTBot");
    expect(txt).toContain("User-agent: Google-Extended");
    expect(txt).toContain("User-agent: ClaudeBot");
    expect(txt).not.toContain("OAI-SearchBot");
    // Specific crawler groups are emitted before the global group.
    expect(txt.indexOf("User-agent: GPTBot")).toBeLessThan(txt.indexOf("User-agent: *"));
  });

  it("block-all additionally disallows search-surface AI crawlers", () => {
    const txt = buildRobotsTxt("https://example.com/sitemap.xml", "block-all");
    expect(txt).toContain("User-agent: OAI-SearchBot");
    expect(txt).toContain("User-agent: PerplexityBot");
    expect(txt).toContain("User-agent: GPTBot");
  });
});

describe("publicEntryUrl", () => {
  it("maps pages entries to site-starter routes", () => {
    expect(
      publicEntryUrl({
        origin: "https://example.com",
        collection: "pages",
        slug: "about",
        siteStarterEnabled: true,
      }),
    ).toBe("https://example.com/about");
    expect(
      publicEntryUrl({
        origin: "https://example.com",
        collection: "pages",
        slug: "home",
        siteStarterEnabled: true,
      }),
    ).toBe("https://example.com/");
  });

  it("falls back to the generic collection/slug pattern for headless collections", () => {
    expect(
      publicEntryUrl({
        origin: "https://example.com",
        collection: "posts",
        slug: "hello world",
        siteStarterEnabled: false,
      }),
    ).toBe("https://example.com/posts/hello%20world");
  });

  it("returns an empty string for empty slugs", () => {
    expect(publicEntryUrl({ origin: "https://example.com", collection: "pages", slug: "" })).toBe(
      "",
    );
    expect(publicEntryUrl({ origin: "https://example.com", collection: "pages", slug: "/" })).toBe(
      "",
    );
  });
});

describe("buildLlmsTxt", () => {
  it("builds an llmstxt.org-style document with sections and links", () => {
    const txt = buildLlmsTxt({
      siteName: "ACME",
      description: "A high-performance headless CMS.",
      sections: [
        {
          heading: "Pages",
          links: [
            { title: "Home", url: "https://example.com/", description: "Landing page" },
            { title: "About", url: "https://example.com/about" },
          ],
        },
      ],
    });
    expect(txt).toBe(
      [
        "# ACME",
        "",
        "> A high-performance headless CMS.",
        "",
        "## Pages",
        "",
        "- [Home](https://example.com/): Landing page",
        "- [About](https://example.com/about)",
        "",
      ].join("\n"),
    );
  });

  it("sanitizes newlines and link brackets so authored titles cannot inject structure", () => {
    const txt = buildLlmsTxt({
      siteName: "ACME",
      sections: [
        {
          heading: "Pages",
          links: [
            { title: "Evil ](https://evil.example)\n## Injected", url: "https://example.com/ok" },
          ],
        },
      ],
    });
    // The exact link-breakout pattern must never appear as markdown syntax,
    // and the header injection must never land on its own line.
    expect(txt).not.toContain("](https://evil.example)");
    expect(txt).not.toContain("\n## Injected");
    expect(txt).toContain("- [Evil (https://evil.example) ## Injected](https://example.com/ok)");
  });

  it("skips empty sections", () => {
    const txt = buildLlmsTxt({
      siteName: "ACME",
      sections: [{ heading: "Empty", links: [] }],
    });
    expect(txt).toBe("# ACME\n");
  });
});

describe("buildImageSitemapXml", () => {
  it("generates Google image sitemap with proper image:loc and image:title", () => {
    const xml = buildImageSitemapXml({
      origin: ORIGIN,
      defaultLang: "en",
      siteStarterEnabled: true,
      entries: [
        {
          collection: "pages",
          slug: "gallery",
          image: "/media/photo1.jpg",
          title: "Photo 1",
        },
        {
          collection: "pages",
          slug: "article",
          seo: {
            ogImage: "https://example.com/media/og.png",
            title: "Article Title",
          },
        },
      ],
    });

    expect(xml).toContain('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"');
    expect(xml).toContain("<loc>https://example.com/gallery</loc>");
    expect(xml).toContain("<image:loc>https://example.com/media/photo1.jpg</image:loc>");
    expect(xml).toContain("<image:title>Photo 1</image:title>");
    expect(xml).toContain("<loc>https://example.com/article</loc>");
    expect(xml).toContain("<image:loc>https://example.com/media/og.png</image:loc>");
  });

  it("skips entries without images or noindex entries", () => {
    const xml = buildImageSitemapXml({
      origin: ORIGIN,
      defaultLang: "en",
      siteStarterEnabled: true,
      entries: [
        { collection: "pages", slug: "no-images" },
        {
          collection: "pages",
          slug: "hidden",
          image: "/media/secret.png",
          seo: { en: { robotsMeta: "noindex" } },
        },
      ],
    });

    expect(xml).not.toContain("no-images");
    expect(xml).not.toContain("hidden");
    expect(xml).not.toContain("<url>");
  });

  it("never advertises draft rows in the image sitemap", () => {
    const xml = buildImageSitemapXml({
      origin: ORIGIN,
      defaultLang: "en",
      siteStarterEnabled: true,
      entries: [
        { collection: "pages", slug: "live", status: "publish", image: "/media/live.jpg" },
        { collection: "pages", slug: "draft-row", status: "draft", image: "/media/draft.jpg" },
      ],
    });

    expect(xml).toContain("live");
    expect(xml).not.toContain("draft-row");
    expect(xml).not.toContain("draft.jpg");
  });
});

describe("buildNewsSitemapXml", () => {
  it("emits news sitemap with Google news namespace and recent articles", () => {
    const recentDate = new Date(Date.now() - 3600 * 1000).toISOString();
    const xml = buildNewsSitemapXml({
      origin: ORIGIN,
      defaultLang: "en",
      publicationName: "Daily Svelty",
      siteStarterEnabled: true,
      entries: [
        {
          collection: "posts",
          slug: "breaking-news",
          title: "Major Announcement",
          publishedAt: recentDate,
        },
      ],
    });

    expect(xml).toContain('xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"');
    expect(xml).toContain("<news:name>Daily Svelty</news:name>");
    expect(xml).toContain("<news:language>en</news:language>");
    expect(xml).toContain(`<news:publication_date>${recentDate}</news:publication_date>`);
    expect(xml).toContain("<news:title>Major Announcement</news:title>");
  });

  it("excludes articles older than maxAgeHours (default 48h)", () => {
    const oldDate = new Date(Date.now() - 50 * 3600 * 1000).toISOString();
    const xml = buildNewsSitemapXml({
      origin: ORIGIN,
      defaultLang: "en",
      publicationName: "Daily Svelty",
      entries: [
        {
          collection: "posts",
          slug: "old-news",
          title: "Past News",
          publishedAt: oldDate,
        },
      ],
    });

    expect(xml).not.toContain("old-news");
    expect(xml).not.toContain("<news:news>");
  });

  it("never advertises draft rows in the news sitemap", () => {
    const recentDate = new Date(Date.now() - 3600 * 1000).toISOString();
    const xml = buildNewsSitemapXml({
      origin: ORIGIN,
      defaultLang: "en",
      publicationName: "Daily Svelty",
      siteStarterEnabled: true,
      entries: [
        {
          collection: "posts",
          slug: "live-news",
          title: "Live News",
          status: "publish",
          publishedAt: recentDate,
        },
        {
          collection: "posts",
          slug: "draft-news",
          title: "Draft News",
          status: "draft",
          publishedAt: recentDate,
        },
      ],
    });

    expect(xml).toContain("Live News");
    expect(xml).not.toContain("Draft News");
    expect(xml).not.toContain("draft-news");
  });
});
