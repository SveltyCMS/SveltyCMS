/**
 * @file tests/unit/services/page-resolver.test.ts
 * @description Site page resolution: renderable fallback collections and
 * localized body shapes.
 *
 * Features:
 * - published imported posts resolve at `/<slug>` when `pages` has no match
 * - preview entry-id resolution stays restricted to `pages`
 * - `localizeSitePage` always hands the renderer strings, even for legacy or
 *   malformed body shapes
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  find: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({ dbAdapter: { mock: true } }));
vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = { find: mocks.find };
  },
}));
vi.mock("@src/services/site/site-config.server", () => ({
  pathToPageSlug: (pathname: string) => pathname.replace(/^\/+|\/+$/g, "") || "home",
}));

import {
  FALLBACK_RENDERABLE_COLLECTIONS,
  localizeSitePage,
  resolveSitePage,
  toRenderableSitePage,
} from "@src/services/site/page-resolver.server";
import type { SitePage } from "@src/services/site/types";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resolveSitePage — renderable fallback collections", () => {
  it("resolves a published imported post from the allowlist when pages has no match", async () => {
    mocks.find.mockImplementation(async (collectionId: string) => {
      if (collectionId === "pages") return { success: true, data: [] };
      if (collectionId === "posts") {
        return {
          success: true,
          data: [
            {
              _id: "post-1",
              title: "New Hamburg Office",
              slug: "new-hamburg-office",
              status: "publish",
              content: "<p>We opened in Hamburg.</p>",
            },
          ],
        };
      }
      return { success: true, data: [] };
    });

    const page = await resolveSitePage({
      pathname: "/new-hamburg-office",
      tenantId: "t1" as never,
    });

    expect(page).toMatchObject({
      title: "New Hamburg Office",
      slug: "new-hamburg-office",
      body: "<p>We opened in Hamburg.</p>",
    });
    expect(page?.content).toBeUndefined();
    expect(mocks.find).toHaveBeenNthCalledWith(
      1,
      "pages",
      expect.objectContaining({
        filter: { slug: "new-hamburg-office" },
        publicationFilter: "published",
      }),
    );
    expect(mocks.find).toHaveBeenNthCalledWith(
      2,
      "posts",
      expect.objectContaining({
        filter: { slug: "new-hamburg-office" },
        publicationFilter: "published",
      }),
    );
    const queried = mocks.find.mock.calls.map((call) => call[0]);
    expect(queried).toEqual(["pages", "posts"]);
    expect(
      queried.every(
        (id) =>
          id === "pages" || (FALLBACK_RENDERABLE_COLLECTIONS as readonly string[]).includes(id),
      ),
    ).toBe(true);
  });

  it("prefers a pages entry and never touches fallback collections", async () => {
    mocks.find.mockResolvedValue({
      success: true,
      data: [{ _id: "page-1", title: "Home", slug: "home", status: "publish" }],
    });

    const page = await resolveSitePage({ pathname: "/home", tenantId: "t1" as never });

    expect(page).toMatchObject({ _id: "page-1", title: "Home" });
    expect(mocks.find).toHaveBeenCalledTimes(1);
    expect(mocks.find).toHaveBeenCalledWith("pages", expect.anything());
  });

  it("returns null when no published page or fallback post matches", async () => {
    mocks.find.mockResolvedValue({ success: true, data: [] });

    const page = await resolveSitePage({ pathname: "/missing", tenantId: "t1" as never });

    expect(page).toBeNull();
    expect(mocks.find.mock.calls.map(([collectionId]) => collectionId)).toEqual([
      "pages",
      ...FALLBACK_RENDERABLE_COLLECTIONS,
    ]);
  });

  it("keeps preview entry-id resolution restricted to pages", async () => {
    mocks.find.mockResolvedValue({ success: true, data: [] });

    const page = await resolveSitePage({
      pathname: "/whatever",
      tenantId: "t1" as never,
      draft: true,
      entryId: "entry-1",
    });

    expect(page).toBeNull();
    expect(mocks.find).toHaveBeenCalledTimes(1);
    expect(mocks.find).toHaveBeenCalledWith(
      "pages",
      expect.objectContaining({ filter: { _id: "entry-1" }, publicationFilter: "all" }),
    );
  });

  it("maps blog rows onto the sanitized body sink and drops HTML content responses", () => {
    const page = toRenderableSitePage({
      _id: "post-2",
      title: "Post",
      _slug: "legacy-slug",
      content: "<script>alert('x')</script><p>Hi</p>",
    });

    expect(page.slug).toBe("legacy-slug");
    expect(page.body).toBe("<script>alert('x')</script><p>Hi</p>");
    expect(page.content).toBeUndefined();
  });
});

describe("localizeSitePage — body shapes", () => {
  it("keeps a plain localized string", () => {
    const page = localizeSitePage({ body: { en: "<p>Hello</p>", de: "<p>Hallo</p>" } }, "de");
    expect(page.body).toBe("<p>Hallo</p>");
  });

  it("extracts the content field from a legacy nested locale object", () => {
    const page = localizeSitePage(
      { body: { en: { title: "", content: "<p>Nested</p>" } } } as unknown as SitePage,
      "de",
    );
    expect(page.body).toBe("<p>Nested</p>");
  });

  it("falls back to an empty string for non-string values", () => {
    const page = localizeSitePage({ body: { en: 42 } } as unknown as SitePage, "en");
    expect(page.body).toBe("");
  });

  it("tolerates a missing body", () => {
    expect(localizeSitePage({}, "en").body).toBe("");
  });

  it("still sanitizes authored HTML", () => {
    const page = localizeSitePage({ body: "<p>ok</p><script>alert(1)</script>" }, "en");
    expect(page.body).toContain("<p>ok</p>");
    expect(page.body).not.toContain("script");
  });
});
