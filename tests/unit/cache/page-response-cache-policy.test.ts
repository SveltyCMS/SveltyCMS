/**
 * @file tests/unit/cache/page-response-cache-policy.test.ts
 * @description Unit tests for the public HTML page cache policy.
 *
 * Pins the three behaviours the site route wiring depends on:
 * - anonymous published page → public Cache-Control + CDN tags (hit path)
 * - draft / signed-in / A/B variant → private policy (never a shared body)
 * - the emitted tags match the vocabulary the publish path purges, so an
 *   invalidate-after-publish reaches a cached HTML page.
 */

import { describe, expect, it, vi } from "vitest";
import {
  applyPublicPageHeaders,
  buildPublicPageHeaders,
  isPubliclyCacheablePage,
  PUBLIC_PAGE_CACHE_CONTROL,
  PRIVATE_PAGE_CACHE_CONTROL,
  type PublicPagePolicyInput,
} from "@src/services/cache/page-response-cache-policy";
import { PUBLIC_READ_CACHE_CONTROL } from "@src/services/cache/collection-read-cache-policy";
import { buildCollectionCacheTags, expandCdnPurgeTags } from "@src/databases/core/collection-name";

/** Capture what a loader would pass to SvelteKit's `setHeaders`. */
function captureHeaders() {
  const calls: Record<string, string>[] = [];
  const setHeaders = vi.fn((headers: Record<string, string>) => {
    calls.push(headers);
  });
  return { setHeaders, calls };
}

const published: PublicPagePolicyInput = {
  tenantId: "t1",
  entryId: "page-42",
  isDraft: false,
  signedIn: false,
  hasAbVariant: false,
};

describe("page response cache policy", () => {
  it("reuses the API read lane's public window as the single source of truth", () => {
    expect(PUBLIC_PAGE_CACHE_CONTROL).toBe(PUBLIC_READ_CACHE_CONTROL);
    expect(PRIVATE_PAGE_CACHE_CONTROL).toBe("private, must-revalidate");
    expect(PUBLIC_PAGE_CACHE_CONTROL).toBe(
      "public, max-age=0, s-maxage=60, stale-while-revalidate=300",
    );
  });

  it("sets the public policy and CDN tags for an anonymous published page (cache hit path)", () => {
    const headers = buildPublicPageHeaders(published);
    expect(headers["Cache-Control"]).toBe(PUBLIC_PAGE_CACHE_CONTROL);
    expect(headers.Vary).toBe("Accept-Encoding");
    expect(headers["Surrogate-Key"]).toBe("t:t1 c:pages e:page-42");
    expect(headers["Cache-Tag"]).toBe("t:t1,c:pages,e:page-42");
  });

  it("omits the entry tag when the loader resolved no entry id", () => {
    const headers = buildPublicPageHeaders({ ...published, entryId: null });
    expect(headers["Surrogate-Key"]).toBe("t:t1 c:pages");
    expect(headers["Cache-Tag"]).toBe("t:t1,c:pages");
  });

  it("treats an empty entry id string like an absent entry id", () => {
    const headers = buildPublicPageHeaders({ ...published, entryId: "" });
    expect(headers["Surrogate-Key"]).toBe("t:t1 c:pages");
    expect(headers["Cache-Tag"]).toBe("t:t1,c:pages");
  });

  it("uses the global tenant tag when tenantId is null", () => {
    const headers = buildPublicPageHeaders({ ...published, tenantId: null });
    expect(headers["Surrogate-Key"]).toBe("t:global c:pages e:page-42");
  });

  it.each([
    ["draft", { isDraft: true }],
    ["signed-in", { signedIn: true }],
    ["A/B variant", { hasAbVariant: true }],
    ["draft + signed-in + A/B variant", { isDraft: true, signedIn: true, hasAbVariant: true }],
  ])("refuses to make a %s page publicly cacheable", (_label, override) => {
    const input = { ...published, ...override };
    expect(isPubliclyCacheablePage(input)).toBe(false);

    const { setHeaders, calls } = captureHeaders();
    applyPublicPageHeaders(setHeaders, input);
    expect(calls).toHaveLength(1);
    expect(calls[0]["Cache-Control"]).toBe(PRIVATE_PAGE_CACHE_CONTROL);
    expect(calls[0].Vary).toBe("Cookie");
    expect(calls[0]["Surrogate-Key"]).toBeUndefined();
    expect(calls[0]["Cache-Tag"]).toBeUndefined();
  });

  it("applies the public headers through setHeaders for a published page", () => {
    const { setHeaders, calls } = captureHeaders();
    applyPublicPageHeaders(setHeaders, published);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(buildPublicPageHeaders(published));
  });

  it("emits tags the publish-path invalidation vocabulary already targets", () => {
    // The publish path clears `collection:<name>` tags and CDN-purges
    // `c:<name>`/`e:<id>` (shared `expandCdnPurgeTags`). A cached HTML page
    // must carry both so an invalidate-after-publish reaches it.
    const headers = buildPublicPageHeaders(published);
    const cdnTags = headers["Surrogate-Key"].split(" ");
    const collectionTags = buildCollectionCacheTags("pages");
    const purgeTargets = expandCdnPurgeTags(collectionTags);

    expect(cdnTags).toContain("c:pages");
    expect(cdnTags).toContain("e:page-42");
    expect(collectionTags).toContain("collection:pages");
    expect(purgeTargets).toContain("c:pages");
  });

  it("expands the collection tag to the CDN tag the purge targets", () => {
    const purgeTargets = new Set(expandCdnPurgeTags(buildCollectionCacheTags("pages")));
    const pageTags = buildPublicPageHeaders(published)["Cache-Tag"].split(",");

    expect(pageTags.filter((t) => purgeTargets.has(t)).length).toBeGreaterThan(0);
  });
});
