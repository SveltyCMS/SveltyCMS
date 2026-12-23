/**
 * @file tests/unit/routes/well-known-routes.test.ts
 * @description Unit tests for the discovery routes served at the site root:
 * `indexnow.txt`, `llms.txt`, `robots.txt` and `sitemap.xml`.
 *
 * Boundaries are mocked (DB adapter, LocalCMS, settings); the pure sitemap
 * builders and the route-level error handling run for real, so the assertions
 * cover the documents a crawler actually receives. The in-memory sitemap cache
 * is real too — each test uses its own tenant key and starts from a cold cache.
 *
 * Features:
 * - Happy-path documents for every discovery route (indexnow, robots, llms, sitemaps)
 * - Tenant isolation, opt-out/noindex filtering, and concurrency
 * - Failure paths when the DB adapter is unavailable or settings reads throw
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  dbAdapter: { name: "well-known-route-test-adapter" } as Record<string, unknown> | null,
  getPublicSettingSync: vi.fn<(key: string) => unknown>(),
  listCollections: vi.fn<() => Promise<unknown>>(),
  findEntries: vi.fn<(collection: string, options?: unknown) => Promise<unknown>>(),
  getPluginState: vi.fn<(pluginId: string, tenantId: string) => Promise<unknown>>(),
  siteStarterEnabled: vi.fn<() => boolean>(() => false),
}));

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return h.dbAdapter;
  },
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = {
      list: () => h.listCollections(),
      find: (collection: string, options?: unknown) => h.findEntries(collection, options),
    };
  },
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPublicSettingSync: (key: string) => h.getPublicSettingSync(key),
}));

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    getPluginState: (pluginId: string, tenantId: string) => h.getPluginState(pluginId, tenantId),
  },
}));

vi.mock("@src/services/site/site-config.server", () => ({
  isSiteStarterEnabled: () => h.siteStarterEnabled(),
}));

import { GET as getIndexNow } from "../../../src/routes/indexnow.txt/+server";
import { GET as getLlms } from "../../../src/routes/llms.txt/+server";
import { GET as getRobots } from "../../../src/routes/robots.txt/+server";
import { GET as getSitemap } from "../../../src/routes/sitemap.xml/+server";
import { GET as getSitemapChunk } from "../../../src/routes/sitemap-[collection]-[n].xml/+server";
import { GET as getSitemapImages } from "../../../src/routes/sitemap-images.xml/+server";
import { GET as getSitemapNews } from "../../../src/routes/sitemap-news.xml/+server";
import { invalidateSitemapCache } from "@src/services/content/seo/sitemap-cache";
import { isPublicRoute } from "@src/utils/hook-utils";

type RouteEvent = Parameters<typeof getIndexNow>[0];

const ORIGIN = "https://cms.example.com";
const LLMS_TENANT_A = "llms-tenant-a";
const LLMS_TENANT_B = "llms-tenant-b";
const LLMS_TENANT_EDGE = "llms-tenant-edge";
const SITEMAP_TENANT_A = "sitemap-tenant-a";
const SITEMAP_TENANT_B = "sitemap-tenant-b";
const IMAGES_TENANT = "tenant-images";
const IMAGES_TENANT_EDGE = "tenant-images-edge";
const NEWS_TENANT = "tenant-news";
const NEWS_TENANT_EDGE = "tenant-news-edge";

function makeEvent(path: string, tenantId?: string): RouteEvent {
  return {
    url: new URL(`${ORIGIN}${path}`),
    locals: tenantId ? { tenantId } : {},
  } as unknown as RouteEvent;
}

function settings(values: Record<string, unknown>): void {
  h.getPublicSettingSync.mockImplementation((key: string) => values[key]);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.dbAdapter = { name: "well-known-route-test-adapter" };
  invalidateSitemapCache(`llms:${LLMS_TENANT_A}`);
  invalidateSitemapCache(`llms:${LLMS_TENANT_B}`);
  invalidateSitemapCache(LLMS_TENANT_EDGE);
  invalidateSitemapCache(SITEMAP_TENANT_A);
  invalidateSitemapCache(SITEMAP_TENANT_B);
  invalidateSitemapCache(IMAGES_TENANT);
  invalidateSitemapCache(IMAGES_TENANT_EDGE);
  invalidateSitemapCache(NEWS_TENANT);
  invalidateSitemapCache(NEWS_TENANT_EDGE);
  invalidateSitemapCache("global");
  h.listCollections.mockResolvedValue([]);
  h.findEntries.mockResolvedValue({ data: [] });
  h.getPluginState.mockResolvedValue(null);
  h.siteStarterEnabled.mockReturnValue(false);
});

describe("GET /indexnow.txt", () => {
  it("404s when INDEXNOW_KEY is not configured", async () => {
    settings({});

    const response = await getIndexNow(makeEvent("/indexnow.txt"));

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
    expect(h.getPublicSettingSync).toHaveBeenCalledWith("INDEXNOW_KEY");
  });

  it("serves the configured key as plain text", async () => {
    settings({ INDEXNOW_KEY: "a1b2c3d4e5f6" });

    const response = await getIndexNow(makeEvent("/indexnow.txt"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(await response.text()).toBe("a1b2c3d4e5f6");
  });
});

describe("GET /robots.txt", () => {
  it("serves the disallow rules and the absolute sitemap URL", async () => {
    settings({});

    const response = await getRobots(makeEvent("/robots.txt"));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(body).toContain("User-agent: *");
    expect(body).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
    for (const rule of [
      "/api/",
      "/login",
      "/setup",
      "/share",
      "/email-previews",
      "/config",
      "/dashboard",
      "/user",
      "/mediagallery",
      "/plugin",
      "/audit-history",
    ]) {
      expect(body).toContain(`Disallow: ${rule}`);
    }

    expect(body).toContain("Allow: /");
  });

  it("applies the AI crawler policy without blocking search crawlers", async () => {
    settings({ AI_CRAWLER_POLICY: "block-training" });

    const response = await getRobots(makeEvent("/robots.txt"));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("User-agent: GPTBot");
    expect(body).toContain("User-agent: CCBot");
    expect(body).not.toContain("User-agent: OAI-SearchBot");
  });
});

describe("GET /llms.txt", () => {
  it("renders site metadata and published collection links", async () => {
    settings({
      SITE_NAME: "Alpha CMS",
      SITE_SLOGAN: "Content, delivered fast",
      DEFAULT_CONTENT_LANGUAGE: "en",
    });
    h.listCollections.mockResolvedValue([
      { name: "posts", label: "Posts" },
      { name: "system_users" },
      { name: "redirects" },
    ]);
    h.findEntries.mockResolvedValue({
      data: [
        { slug: "hello-world", title: "Hello world", description: "First post" },
        { slug: "", title: "Unreachable entry" },
      ],
    });

    const response = await getLlms(makeEvent("/llms.txt", LLMS_TENANT_A));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(body).toContain("# Alpha CMS");
    expect(body).toContain("> Content, delivered fast");
    expect(body).toContain("## Posts");
    expect(body).toContain(
      "- [Hello world](https://cms.example.com/posts/hello-world): First post",
    );
    expect(body).not.toContain("system_users");
    expect(body).not.toContain("redirects");
    expect(body).not.toContain("Unreachable entry");
    expect(h.findEntries).toHaveBeenCalledTimes(1);
    expect(h.findEntries).toHaveBeenCalledWith(
      "posts",
      expect.objectContaining({
        publicationFilter: "published",
        tenantId: LLMS_TENANT_A,
        limit: 50,
      }),
    );
  });

  it("serves the tenant-scoped cache and keeps tenants isolated", async () => {
    settings({ SITE_NAME: "Alpha CMS" });
    h.listCollections.mockResolvedValue([{ name: "posts", label: "Posts" }]);
    h.findEntries.mockResolvedValue({ data: [{ slug: "first", title: "First" }] });

    const first = await getLlms(makeEvent("/llms.txt", LLMS_TENANT_A));
    const firstBody = await first.text();

    // A warm cache must answer without touching the data layer, even when the
    // underlying collection changed.
    h.findEntries.mockResolvedValue({ data: [{ slug: "second", title: "Second" }] });
    const cached = await getLlms(makeEvent("/llms.txt", LLMS_TENANT_A));
    const cachedBody = await cached.text();

    expect(cachedBody).toBe(firstBody);
    expect(h.listCollections).toHaveBeenCalledTimes(1);
    expect(h.findEntries).toHaveBeenCalledTimes(1);

    // Another tenant has its own cache namespace and rebuilds.
    settings({ SITE_NAME: "Beta CMS" });
    const otherTenant = await getLlms(makeEvent("/llms.txt", LLMS_TENANT_B));
    const otherBody = await otherTenant.text();

    expect(otherBody).toContain("# Beta CMS");
    expect(otherBody).toContain("second");
    expect(otherBody).not.toContain("/posts/first");
    expect(h.listCollections).toHaveBeenCalledTimes(2);
  });

  it("uses the public frontendDomain and honours opt-out, noindex, and the pages gate", async () => {
    settings({
      SITE_NAME: "Alpha CMS",
      DEFAULT_CONTENT_LANGUAGE: "en",
    });
    h.siteStarterEnabled.mockReturnValue(false);
    h.getPluginState.mockResolvedValue({
      settings: { frontendDomain: "https://www.example.com" },
    });
    h.listCollections.mockResolvedValue([
      { name: "posts", label: "Posts" },
      { name: "forms", label: "Forms", seo: { sitemap: false } },
      { name: "pages", label: "Pages" },
      { name: "redirects", label: "Redirects" },
    ]);
    h.findEntries.mockResolvedValue({
      data: [
        { slug: "hello", title: "Hello", description: "Visible" },
        { slug: "hidden", title: "Hidden", seo: { en: { robotsMeta: "noindex" } } },
      ],
    });

    const response = await getLlms(makeEvent("/llms.txt", LLMS_TENANT_EDGE));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("- [Hello](https://www.example.com/posts/hello): Visible");
    expect(body).not.toContain("cms.example.com");
    expect(body).not.toContain("Hidden");
    expect(body).not.toContain("Forms");
    expect(body).not.toContain("Pages");
    expect(body).not.toContain("Redirects");
    expect(h.findEntries).toHaveBeenCalledTimes(1);
    expect(h.findEntries).toHaveBeenCalledWith("posts", expect.anything());
  });
});

describe("GET /sitemap.xml", () => {
  it("serves a sitemap index and chunked children for public collections", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([
      { name: "posts" },
      { name: "system_users" },
      { name: "redirects" },
      { name: "articles" },
    ]);

    const firstPage = Array.from({ length: 200 }, (_, index) => ({
      slug: `post-${index}`,
      status: "publish",
      updatedAt: "2026-01-02T03:04:05.000Z",
    }));
    h.findEntries.mockImplementation(async (collection: string, options?: unknown) => {
      const offset = (options as { offset?: number } | undefined)?.offset ?? 0;
      if (collection === "posts") {
        return { data: offset === 0 ? firstPage : [{ slug: "post-last", status: "published" }] };
      }
      if (collection === "articles") {
        return {
          data: [{ slug: "getting-started", updatedAt: "2026-02-03T04:05:06.000Z" }],
        };
      }
      return { data: [] };
    });

    const response = await getSitemap(makeEvent("/sitemap.xml", SITEMAP_TENANT_A));
    const index = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/xml");
    expect(index).toContain('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(index).toContain("<loc>https://cms.example.com/sitemap-posts-0.xml</loc>");
    expect(index).toContain("<loc>https://cms.example.com/sitemap-articles-0.xml</loc>");
    // The index carries no entries at all, so no file can exceed the protocol cap.
    expect(index).not.toContain("<url>");
    expect(index).not.toContain("system_users");
    expect(index).not.toContain("redirects");

    const child = await getSitemapChunk(makeEvent("/sitemap-posts-0.xml", SITEMAP_TENANT_A));
    const childBody = await child.text();

    expect(child.status).toBe(200);
    expect(childBody).toContain("<urlset");
    expect(childBody).toContain("<loc>https://cms.example.com/posts/post-0</loc>");
    expect(childBody).toContain("<loc>https://cms.example.com/posts/post-last</loc>");
    expect(childBody).toContain("<lastmod>2026-01-02T03:04:05.000Z</lastmod>");
    expect(childBody).not.toContain("<changefreq>");
    expect(childBody).not.toContain("<priority>");
    expect(h.findEntries).toHaveBeenCalledWith(
      "posts",
      expect.objectContaining({ publicationFilter: "published", limit: 200, offset: 0 }),
    );
    expect(h.findEntries).toHaveBeenCalledWith(
      "posts",
      expect.objectContaining({ publicationFilter: "published", limit: 200, offset: 200 }),
    );
  });

  it("is anonymous by contract even with the site starter disabled", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.siteStarterEnabled.mockReturnValue(false);
    h.listCollections.mockResolvedValue([{ name: "posts" }]);

    // The hook decision is the contract: exact route + child prefix, no starter.
    expect(isPublicRoute("/sitemap.xml")).toBe(true);
    expect(isPublicRoute("/sitemap-posts-0.xml")).toBe(true);
    expect(isPublicRoute("/sitemap-news.xml")).toBe(true);
    expect(isPublicRoute("/robots.txt")).toBe(true);

    const response = await getSitemap(makeEvent("/sitemap.xml", SITEMAP_TENANT_A));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<sitemapindex");
  });

  it("never advertises a draft entry even when the data layer hands one in", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([{ name: "posts" }]);
    h.findEntries.mockResolvedValue({
      data: [
        { slug: "live", status: "publish" },
        { slug: "legacy-live", status: "published" },
        { slug: "secret-draft", status: "draft" },
        { slug: "future", status: "schedule" },
      ],
    });

    const child = await getSitemapChunk(makeEvent("/sitemap-posts-0.xml", SITEMAP_TENANT_A));
    const body = await child.text();

    expect(body).toContain("/posts/live");
    expect(body).toContain("/posts/legacy-live");
    expect(body).not.toContain("secret-draft");
    expect(body).not.toContain("/posts/future");
    expect(body.match(/<url>/g)).toHaveLength(2);
  });

  it("keeps tenants isolated with a per-tenant cache and base", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([{ name: "posts" }]);
    h.findEntries.mockResolvedValue({ data: [{ slug: "shared", status: "publish" }] });

    const a = await getSitemap(makeEvent("/sitemap.xml", SITEMAP_TENANT_A));
    const aBody = await a.text();

    // Tenant B has different collections and a different public domain; it must
    // never be served tenant A's cached index.
    h.listCollections.mockResolvedValue([{ name: "articles" }]);
    h.getPluginState.mockResolvedValue({
      settings: { frontendDomain: "https://beta.example.com" },
    });
    const b = await getSitemap(makeEvent("/sitemap.xml", SITEMAP_TENANT_B));
    const bBody = await b.text();

    expect(aBody).toContain("sitemap-posts-0.xml");
    expect(aBody).not.toContain("sitemap-articles-0.xml");
    expect(bBody).toContain("https://beta.example.com/sitemap-articles-0.xml");
    expect(bBody).not.toContain("posts");
    expect(bBody).not.toContain("cms.example.com");

    // A warm tenant cache answers without touching the data layer.
    h.listCollections.mockClear();
    const again = await getSitemap(makeEvent("/sitemap.xml", SITEMAP_TENANT_A));
    expect(await again.text()).toBe(aBody);
    expect(h.listCollections).not.toHaveBeenCalled();
  });

  it("builds every <loc> from the plugin's frontendDomain (headless install)", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([{ name: "posts" }]);
    h.findEntries.mockResolvedValue({ data: [{ slug: "hello", status: "publish" }] });
    h.getPluginState.mockResolvedValue({
      settings: { frontendDomain: "https://www.example.com" },
    });

    const index = await (await getSitemap(makeEvent("/sitemap.xml", SITEMAP_TENANT_A))).text();
    const child = await (
      await getSitemapChunk(makeEvent("/sitemap-posts-0.xml", SITEMAP_TENANT_A))
    ).text();

    expect(index).toContain("<loc>https://www.example.com/sitemap-posts-0.xml</loc>");
    expect(index).toContain("<loc>https://www.example.com/sitemap-images.xml</loc>");
    expect(index).toContain("<loc>https://www.example.com/sitemap-news.xml</loc>");
    expect(index).not.toContain("<loc>https://cms.example.com");
    expect(child).toContain("<loc>https://www.example.com/posts/hello</loc>");
    expect(child).not.toContain("cms.example.com");
  });

  it("404s a chunk for a collection opted out via seo.sitemap: false", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([{ name: "forms", seo: { sitemap: false } }]);

    const response = await getSitemapChunk(makeEvent("/sitemap-forms-0.xml", SITEMAP_TENANT_A));

    expect(response.status).toBe(404);
    expect(h.findEntries).not.toHaveBeenCalled();
  });

  it("serves concurrent chunk requests without cross-tenant bleed", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([{ name: "posts" }]);
    h.findEntries.mockImplementation(async () => ({
      data: [{ slug: "shared", status: "publish" }],
    }));
    h.getPluginState.mockImplementation(async (_pluginId: string, tenantId: string) =>
      tenantId === SITEMAP_TENANT_B
        ? { settings: { frontendDomain: "https://beta.example.com" } }
        : null,
    );

    const [a, b] = await Promise.all([
      getSitemapChunk(makeEvent("/sitemap-posts-0.xml", SITEMAP_TENANT_A)),
      getSitemapChunk(makeEvent("/sitemap-posts-0.xml", SITEMAP_TENANT_B)),
    ]);
    const [aBody, bBody] = await Promise.all([a.text(), b.text()]);

    expect(aBody).toContain("<loc>https://cms.example.com/posts/shared</loc>");
    expect(aBody).not.toContain("beta.example.com");
    expect(bBody).toContain("<loc>https://beta.example.com/posts/shared</loc>");
    expect(bBody).not.toContain("cms.example.com");
  });

  it("skips collections that fail to resolve and still serves the sitemap", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([{ name: "broken" }, { name: "posts" }]);
    h.findEntries.mockImplementation(async (collection: string) => {
      if (collection === "broken") throw new Error("schema cache mismatch");
      return { data: [{ slug: "survivor", title: "Survivor" }] };
    });

    const response = await getSitemap(makeEvent("/sitemap.xml", SITEMAP_TENANT_B));
    const index = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/xml");
    expect(index).toContain("sitemap-posts-0.xml");
    expect(index).not.toContain("broken");
    expect(h.findEntries).toHaveBeenCalledWith("broken", expect.anything());
    expect(h.findEntries).toHaveBeenCalledWith("posts", expect.anything());
  });
});

describe("GET /sitemap-images.xml", () => {
  it("renders Google Image XML sitemap for public collections", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.listCollections.mockResolvedValue([{ name: "gallery" }]);
    h.findEntries.mockResolvedValue({
      data: [{ slug: "photo-1", image: "/media/photo1.jpg", title: "Photo One" }],
    });

    const response = await getSitemapImages(makeEvent("/sitemap-images.xml", IMAGES_TENANT));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/xml");
    expect(body).toContain('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"');
    expect(body).toContain("<loc>https://cms.example.com/gallery/photo-1</loc>");
    expect(body).toContain("<image:loc>https://cms.example.com/media/photo1.jpg</image:loc>");
  });

  it("uses the public frontendDomain and skips opted-out, internal, and unroutable collections", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en" });
    h.siteStarterEnabled.mockReturnValue(false);
    h.getPluginState.mockResolvedValue({
      settings: { frontendDomain: "https://www.example.com" },
    });
    h.listCollections.mockResolvedValue([
      { name: "gallery" },
      { name: "forms", seo: { sitemap: false } },
      { name: "pages" },
      { name: "system_users" },
      { name: "redirects" },
    ]);
    h.findEntries.mockResolvedValue({
      data: [{ slug: "photo-1", image: "/media/photo1.jpg", title: "Photo One" }],
    });

    const response = await getSitemapImages(makeEvent("/sitemap-images.xml", IMAGES_TENANT_EDGE));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("<loc>https://www.example.com/gallery/photo-1</loc>");
    expect(body).toContain("<image:loc>https://www.example.com/media/photo1.jpg</image:loc>");
    expect(body).not.toContain("cms.example.com");
    expect(body).not.toContain("forms");
    expect(body).not.toContain("pages");
    expect(h.findEntries).toHaveBeenCalledTimes(1);
    expect(h.findEntries).toHaveBeenCalledWith("gallery", expect.anything());
  });
});

describe("GET /sitemap-news.xml", () => {
  it("renders Google News XML sitemap for recent articles", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en", SITE_NAME: "News Desk" });
    h.listCollections.mockResolvedValue([{ name: "news" }]);
    const recentDate = new Date(Date.now() - 3600 * 1000).toISOString();
    h.findEntries.mockResolvedValue({
      data: [{ slug: "breaking", title: "Breaking News", publishedAt: recentDate }],
    });

    const response = await getSitemapNews(makeEvent("/sitemap-news.xml", NEWS_TENANT));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/xml");
    expect(body).toContain('xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"');
    expect(body).toContain("<news:title>Breaking News</news:title>");
  });

  it("uses the public frontendDomain and skips opted-out collections", async () => {
    settings({ DEFAULT_CONTENT_LANGUAGE: "en", SITE_NAME: "News Desk" });
    h.getPluginState.mockResolvedValue({
      settings: { frontendDomain: "https://www.example.com" },
    });
    h.listCollections.mockResolvedValue([
      { name: "news" },
      { name: "forms", seo: { sitemap: false } },
    ]);
    const recentDate = new Date(Date.now() - 3600 * 1000).toISOString();
    h.findEntries.mockResolvedValue({
      data: [{ slug: "breaking", title: "Breaking News", publishedAt: recentDate }],
    });

    const response = await getSitemapNews(makeEvent("/sitemap-news.xml", NEWS_TENANT_EDGE));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("<news:title>Breaking News</news:title>");
    expect(body).not.toContain("cms.example.com");
    expect(body).not.toContain("forms");
    expect(h.findEntries).toHaveBeenCalledTimes(1);
    expect(h.findEntries).toHaveBeenCalledWith("news", expect.anything());
  });
});

describe("discovery routes without a database", () => {
  beforeEach(() => {
    h.dbAdapter = null;
  });

  it("llms.txt returns a 500 when the adapter is unavailable", async () => {
    const response = await getLlms(makeEvent("/llms.txt"));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Database not initialized");
  });

  it("sitemap.xml returns a 500 when the adapter is unavailable", async () => {
    const response = await getSitemap(makeEvent("/sitemap.xml"));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Database not initialized");
  });

  it("sitemap-images.xml returns a 500 when the adapter is unavailable", async () => {
    const response = await getSitemapImages(makeEvent("/sitemap-images.xml"));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Database not initialized");
  });

  it("sitemap-news.xml returns a 500 when the adapter is unavailable", async () => {
    const response = await getSitemapNews(makeEvent("/sitemap-news.xml"));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Database not initialized");
  });
});

describe("robots.txt with a broken settings read", () => {
  beforeEach(() => {
    h.dbAdapter = null;
  });

  it("rejects when the public setting cannot be read", async () => {
    h.getPublicSettingSync.mockImplementationOnce(() => {
      throw new Error("settings unavailable");
    });

    await expect(getRobots(makeEvent("/robots.txt"))).rejects.toThrow("settings unavailable");
  });
});
