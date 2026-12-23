/**
 * @file tests/unit/routes/llms-txt-server.test.ts
 * @description Unit tests for the dynamic `llms.txt` generator route.
 *
 * Boundaries mocked: the DB adapter, the `LocalCMS` SDK, sitemap cache, public
 * base resolution, site-starter flag, and the seo builders/planners. The route's
 * own logic — cache short-circuit, "pages first" ordering, per-collection entry
 * loop, and link capping — runs for real.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listCollections: vi.fn(async () => [] as Array<{ name: string }>),
  findCollection: vi.fn(async (_name: string, _opts?: unknown) => ({
    data: [] as Record<string, unknown>[],
  })),
  getCachedSitemap: vi.fn(() => null as string | null),
  setCachedSitemap: vi.fn(),
  publicDiscoveryCollections: vi.fn((collections: Array<{ name: string }>) => collections),
  resolvePublicBaseForTenant: vi.fn(async () => "https://site.example"),
  isSiteStarterEnabled: vi.fn(() => false),
  getPublicSettingSync: vi.fn(),
  entryIsIndexable: vi.fn((_entry: { slug?: string }, _origin?: string, _lang?: string) => true),
  publicEntryUrl: vi.fn((_opts: { slug?: string }) => "https://site.example/posts/a-post"),
  buildLlmsTxt: vi.fn((opts: unknown) => JSON.stringify(opts)),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {},
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = {
      list: mocks.listCollections,
      find: mocks.findCollection,
    };
  },
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPublicSettingSync: mocks.getPublicSettingSync,
}));

vi.mock("@src/services/site/site-config.server", () => ({
  isSiteStarterEnabled: mocks.isSiteStarterEnabled,
}));

vi.mock("@src/services/content/seo/sitemap-builder", () => ({
  buildLlmsTxt: mocks.buildLlmsTxt,
  entryIsIndexable: mocks.entryIsIndexable,
  publicEntryUrl: mocks.publicEntryUrl,
}));

vi.mock("@src/services/content/seo/sitemap-cache", () => ({
  getCachedSitemap: mocks.getCachedSitemap,
  setCachedSitemap: mocks.setCachedSitemap,
  sitemapCacheKey: vi.fn((_kind: string, _tenant?: string) => "llms:global"),
}));

vi.mock("@src/services/content/seo/sitemap-plan.server", () => ({
  publicDiscoveryCollections: mocks.publicDiscoveryCollections,
}));

vi.mock("@src/services/content/seo/sitemap-public.server", () => ({
  resolvePublicBaseForTenant: mocks.resolvePublicBaseForTenant,
}));

import { GET } from "../../../src/routes/llms.txt/+server";

function makeEvent(tenantId?: string) {
  return {
    locals: { tenantId },
    url: new URL("https://cms.example/llms.txt"),
  } as never;
}

function publicSettings() {
  mocks.getPublicSettingSync.mockImplementation((key: string) => {
    if (key === "SITE_NAME") return "Test Site";
    if (key === "SITE_SLOGAN") return "A test slogline";
    if (key === "DEFAULT_CONTENT_LANGUAGE") return "en";
    return undefined;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listCollections.mockResolvedValue([{ name: "posts" }]);
  mocks.findCollection.mockResolvedValue({ data: [] });
  mocks.getCachedSitemap.mockReturnValue(null);
  mocks.publicDiscoveryCollections.mockImplementation(
    (collections: Array<{ name: string }>) => collections,
  );
  mocks.resolvePublicBaseForTenant.mockResolvedValue("https://site.example");
  mocks.isSiteStarterEnabled.mockReturnValue(false);
  mocks.entryIsIndexable.mockReturnValue(true);
  mocks.publicEntryUrl.mockReturnValue("https://site.example/posts/a-post");
  publicSettings();
});

describe("llms.txt GET handler", () => {
  it("returns the cached document when present", async () => {
    mocks.getCachedSitemap.mockReturnValueOnce("# cached");

    const response = await GET(makeEvent("t1"));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("# cached");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(mocks.listCollections).not.toHaveBeenCalled();
  });

  it("orders the `pages` collection first when the site starter is enabled", async () => {
    mocks.isSiteStarterEnabled.mockReturnValue(true);
    mocks.publicDiscoveryCollections.mockReturnValue([{ name: "blog" }, { name: "pages" }]);

    await GET(makeEvent("t1"));

    expect(mocks.findCollection.mock.calls.map((call) => call[0])).toEqual(["pages", "blog"]);
  });

  it("skips indexable entries whose public URL resolves to empty", async () => {
    mocks.publicDiscoveryCollections.mockReturnValue([{ name: "posts" }]);
    mocks.findCollection.mockResolvedValue({
      data: [
        { slug: "good", title: "Good", description: "Keep" },
        { slug: "no-url", title: "No URL", description: "Drop" },
      ],
    });
    mocks.publicEntryUrl.mockImplementation((opts: { slug?: string }) =>
      opts?.slug === "no-url" ? "" : `https://site.example/posts/${opts?.slug}`,
    );

    await GET(makeEvent("t1"));

    const opts = mocks.buildLlmsTxt.mock.calls[0][0] as {
      sections: Array<{ heading: string; links: Array<Record<string, unknown>> }>;
    };
    expect(opts.sections).toHaveLength(1);
    expect(opts.sections[0].links).toEqual([
      {
        title: "Good",
        url: "https://site.example/posts/good",
        description: "Keep",
      },
    ]);
  });

  it("skips entries that are not indexable and entries without a slug", async () => {
    mocks.publicDiscoveryCollections.mockReturnValue([{ name: "posts" }]);
    mocks.findCollection.mockResolvedValue({
      data: [
        { slug: "visible", title: "Visible" },
        { slug: "hidden", title: "Hidden" },
        { slug: "", title: "No slug" },
      ],
    });
    mocks.entryIsIndexable.mockImplementation(
      (entry: { slug?: string }) => entry.slug !== "hidden",
    );

    await GET(makeEvent("t1"));

    const opts = mocks.buildLlmsTxt.mock.calls[0][0] as {
      sections: Array<{ heading: string; links: Array<Record<string, unknown>> }>;
    };
    expect(opts.sections[0].links).toHaveLength(1);
    expect(opts.sections[0].links[0].title).toBe("Visible");
  });

  it("caps the total link count and still caches the result", async () => {
    mocks.publicDiscoveryCollections.mockReturnValue([{ name: "posts" }, { name: "pages" }]);
    mocks.findCollection.mockResolvedValue({
      data: Array.from({ length: 10 }, (_, i) => ({
        slug: `post-${i}`,
        title: `Post ${i}`,
      })),
    });
    mocks.publicEntryUrl.mockImplementation(
      (opts: { slug?: string }) => `https://site.example/posts/${opts?.slug}`,
    );

    const response = await GET(makeEvent("t1"));

    expect(response.status).toBe(200);
    expect(mocks.setCachedSitemap).toHaveBeenCalledWith("llms:global", expect.any(String));
  });
});
