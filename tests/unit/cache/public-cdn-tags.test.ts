/**
 * @file tests/unit/cache/public-cdn-tags.test.ts
 * @description Unit tests for Surrogate-Key / Cache-Tag headers on public vs authenticated collection reads.
 *
 * Features:
 * - List and point-read tag formatting for public CDN headers
 * - Authenticated ETag headers omit CDN tags; public ETag headers include them
 * - Shared tag vocabulary with the public page cache policy and purge expansion
 */

import { describe, expect, it } from "vitest";
import {
  buildPublicCdnTagHeaders,
  collectionEtagResponseHeaders,
  type PublicCdnTagParams,
} from "@src/services/cache/collection-etag";
import { buildPublicPageHeaders } from "@src/services/cache/page-response-cache-policy";
import { expandCdnPurgeTags } from "@src/databases/core/collection-name";

describe("Public CDN Surrogate-Key and Cache-Tag headers", () => {
  it("formats list Surrogate-Key and Cache-Tag headers scoped by tenant and collection", () => {
    expect(buildPublicCdnTagHeaders("t1", "posts")).toEqual({
      "Surrogate-Key": "t:t1 c:posts",
      "Cache-Tag": "t:t1,c:posts",
    });

    expect(buildPublicCdnTagHeaders(null, "posts")).toEqual({
      "Surrogate-Key": "t:global c:posts",
      "Cache-Tag": "t:global,c:posts",
    });
  });

  it("includes entry tag for public point reads", () => {
    expect(buildPublicCdnTagHeaders("t1", "posts", "entry-99")).toEqual({
      "Surrogate-Key": "t:t1 c:posts e:entry-99",
      "Cache-Tag": "t:t1,c:posts,e:entry-99",
    });
  });

  it("omits CDN tags on authenticated ETag headers by default and includes them when public", () => {
    const authed = collectionEtagResponseHeaders('W/"123"');
    expect(authed["Surrogate-Key"]).toBeUndefined();
    expect(authed["Cache-Tag"]).toBeUndefined();
    expect(authed.ETag).toBe('W/"123"');

    const anon = collectionEtagResponseHeaders('W/"123"', {
      tenantId: "t1",
      collectionId: "posts",
      entryId: "entry-99",
    });
    expect(anon["Surrogate-Key"]).toBe("t:t1 c:posts e:entry-99");
    expect(anon["Cache-Tag"]).toBe("t:t1,c:posts,e:entry-99");
    expect(anon.ETag).toBe('W/"123"');
  });

  it.each([
    {
      label: "list read (no entry id)",
      opts: { tenantId: "t1", collectionId: "posts" },
      surrogateKey: "t:t1 c:posts",
      cacheTag: "t:t1,c:posts",
    },
    {
      label: "point read (entry id)",
      opts: { tenantId: "t1", collectionId: "posts", entryId: "entry-99" },
      surrogateKey: "t:t1 c:posts e:entry-99",
      cacheTag: "t:t1,c:posts,e:entry-99",
    },
    {
      label: "global tenant list read",
      opts: { tenantId: null, collectionId: "posts" },
      surrogateKey: "t:global c:posts",
      cacheTag: "t:global,c:posts",
    },
  ] as Array<{
    label: string;
    opts: PublicCdnTagParams;
    surrogateKey: string;
    cacheTag: string;
  }>)("shapes public ETag response tags for a $label", ({ opts, surrogateKey, cacheTag }) => {
    const headers = collectionEtagResponseHeaders('W/"123"', opts);
    expect(headers.ETag).toBe('W/"123"');
    expect(headers["Surrogate-Key"]).toBe(surrogateKey);
    expect(headers["Cache-Tag"]).toBe(cacheTag);
  });

  it("shares the tag vocabulary with the public page cache policy", () => {
    const pageHeaders = buildPublicPageHeaders({ tenantId: "t1", entryId: "page-42" });
    const cdnHeaders = buildPublicCdnTagHeaders("t1", "pages", "page-42");

    expect(pageHeaders["Surrogate-Key"]).toBe(cdnHeaders["Surrogate-Key"]);
    expect(pageHeaders["Cache-Tag"]).toBe(cdnHeaders["Cache-Tag"]);
  });

  it("expands collection and doc tags into the CDN purge vocabulary", () => {
    expect(expandCdnPurgeTags(["collection:posts", "doc:posts:123", "count:posts"])).toEqual([
      "collection:posts",
      "doc:posts:123",
      "count:posts",
      "c:posts",
      "e:123",
    ]);
    // Already-expanded spellings are deduped instead of repeated.
    expect(expandCdnPurgeTags(["collection:posts", "c:posts"])).toEqual([
      "collection:posts",
      "c:posts",
    ]);
  });
});
