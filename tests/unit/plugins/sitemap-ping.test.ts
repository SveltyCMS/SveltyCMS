/**
 * @file tests/unit/plugins/sitemap-ping.test.ts
 * @description The sitemap plugin must ping indexing services for every status
 * the content normaliser considers published.
 *
 * Features:
 * - `"publish"` (canonical) and `"published"` (legacy/imported) both ping
 * - `"draft"`, `"schedule"`, `"unpublish"` never ping
 * - The advertised sitemap URL uses the plugin's `frontendDomain`, not localhost
 * - Cache invalidation is independent of the ping gate
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn(async (_url: string) => new Response("ok", { status: 200 }));

vi.stubGlobal("fetch", fetchMock);

import { hooks } from "@src/plugins/sitemap/index.server";
import { getCachedSitemap, setCachedSitemap } from "@src/services/content/seo/sitemap-cache";

function context(tenantId = "tenant-a") {
  return {
    tenantId,
    pluginConfig: { frontendDomain: "https://www.example.com" },
    settings: {},
  } as unknown as Parameters<NonNullable<typeof hooks.afterSave>>[0];
}

async function runAfterSave(status: string) {
  await hooks.afterSave!(context(), "posts", { status } as never);
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("sitemap plugin afterSave", () => {
  beforeEach(() => {
    fetchMock.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each(["publish", "published"])("pings Bing for %s", async (status) => {
    await runAfterSave(status);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("bing.com/ping");
    expect(decodeURIComponent(url)).toContain("https://www.example.com/sitemap.xml");
  });

  it.each(["draft", "schedule", "unpublish", "archived"])(
    "does not ping for %s",
    async (status) => {
      await runAfterSave(status);

      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("invalidates the tenant's cached sitemap even when nothing is pinged", async () => {
    setCachedSitemap("tenant-a", "<urlset/>");
    expect(getCachedSitemap("tenant-a")).toBe("<urlset/>");

    await hooks.afterSave!(context("tenant-a"), "posts", { status: "draft" } as never);

    expect(getCachedSitemap("tenant-a")).toBeNull();
  });
});
