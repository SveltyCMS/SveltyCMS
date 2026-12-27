/**
 * @file tests/unit/media/media-reference-index.test.ts
 * @description Media reference index batch lookup and rich-text HTML embed indexing.
 *
 * Features:
 * - media-reference-index: original suite (kept verbatim)
 * - media-reference-index-html: merged suite preserved verbatim under its stem describe
 */

import { describe, expect, it } from "vitest";
import {
  MediaReferenceIndex,
  mediaReferenceLookupKeys,
} from "@src/utils/media/media-reference-index";

describe("MediaReferenceIndex.collectPublishedIds", () => {
  it("returns only ids referenced by published entries", () => {
    const index = new MediaReferenceIndex();
    index.setReferences("img-a", [
      {
        mediaId: "img-a",
        mediaPath: "img-a",
        collectionId: "posts",
        collectionName: "Posts",
        entryId: "draft-1",
        fieldPath: "hero",
      },
    ]);
    index.setReferences("img-b", [
      {
        mediaId: "img-b",
        mediaPath: "img-b",
        collectionId: "posts",
        collectionName: "Posts",
        entryId: "live-1",
        fieldPath: "hero",
      },
    ]);
    index.markBuilt();

    const published = new Set(["live-1"]);
    expect(
      index.collectPublishedIds(["img-a", "img-b", "img-c"], (entryId) => published.has(entryId)),
    ).toEqual(["img-b"]);
  });

  it("maps 100 ids without allocating per-id promise machinery", () => {
    const index = new MediaReferenceIndex();
    const ids = Array.from({ length: 100 }, (_, i) => `m-${i}`);
    for (const id of ids) {
      index.setReferences(id, [
        {
          mediaId: id,
          mediaPath: id,
          collectionId: "c",
          collectionName: "C",
          entryId: "e1",
          fieldPath: "f",
        },
      ]);
    }
    index.markBuilt();

    // JIT warm-up outside the timed window: a cold run of this loop has been
    // measured at >70ms on CI, which flaked the budget below (parity rule:
    // "perf assertions need JIT warm-up"). Warm first, then take median of 5 batches.
    for (let n = 0; n < 1_000; n++) index.collectPublishedIds(ids, () => true);

    const batches: number[] = [];
    for (let b = 0; b < 5; b++) {
      const t0 = performance.now();
      for (let n = 0; n < 2_000; n++) {
        index.collectPublishedIds(ids, () => true);
      }
      batches.push(performance.now() - t0);
    }
    batches.sort((a, b) => a - b);
    const medianMs = batches[Math.floor(batches.length / 2)];
    expect(medianMs).toBeLessThan(process.env.CI ? 100 : 50);
    expect(index.collectPublishedIds(ids, () => true)).toHaveLength(100);
  });
});

describe("media-reference-index-html", () => {
  const HASH = "abc123def456";
  const PUBLIC_URL = `/files/global/${HASH}/original/hero.png`;
  const STORAGE_PATH = `global/${HASH}/original/hero.png`;

  function entryWith(body: string) {
    return {
      collectionId: "posts",
      collectionName: "Posts",
      entryId: "entry-1",
      status: "publish",
      data: { title: "Hello", body },
    };
  }

  describe("MediaReferenceIndex — rich-text HTML", () => {
    it("indexes a file URL embedded in rich-text HTML", () => {
      const index = new MediaReferenceIndex();
      index.rebuild([entryWith(`<p>Look at this</p><img src="${PUBLIC_URL}" alt="hero">`)]);

      const byPath = index.getReferences(PUBLIC_URL);
      const byStorage = index.getReferences(STORAGE_PATH);
      const byHash = index.getReferences(HASH);

      expect(byPath).toHaveLength(1);
      expect(byPath[0]).toMatchObject({ entryId: "entry-1", fieldPath: "body" });
      expect(byStorage).toHaveLength(1);
      expect(byHash).toHaveLength(1);
    });

    it("extracts every URL from one HTML value without duplicating references", () => {
      const index = new MediaReferenceIndex();
      index.rebuild([
        entryWith(
          `<img src="${PUBLIC_URL}"><a href="${PUBLIC_URL}?w=400">same</a><img src="/files/global/otherhash/original/second.png">`,
        ),
      ]);

      // The same URL twice in one field is one reference for that field.
      expect(index.getReferences(HASH)).toHaveLength(1);
      expect(index.getReferences("otherhash")).toHaveLength(1);
    });

    it("still indexes a bare media id stored in a normal media field", () => {
      const index = new MediaReferenceIndex();
      index.rebuild([
        {
          collectionId: "posts",
          collectionName: "Posts",
          entryId: "entry-2",
          data: { hero: "0123456789abcdef0123456789abcdef" },
        },
      ]);

      expect(index.getReferences("0123456789abcdef0123456789abcdef")).toHaveLength(1);
    });
  });

  describe("mediaReferenceLookupKeys", () => {
    it("builds every key a rich-text reference can be indexed under", () => {
      const keys = mediaReferenceLookupKeys({
        _id: "media-1",
        hash: HASH,
        path: STORAGE_PATH,
      });
      expect(keys).toContain("media-1");
      expect(keys).toContain(HASH);
      expect(keys).toContain(STORAGE_PATH);
      expect(keys).toContain(PUBLIC_URL);
    });

    it("normalises a stored `/files/` url and strips query strings", () => {
      const keys = mediaReferenceLookupKeys({
        _id: "media-2",
        url: `${PUBLIC_URL}?w=800&h=600`,
      });
      expect(keys).toContain(STORAGE_PATH);
      expect(keys).toContain(PUBLIC_URL);
    });
  });
});
