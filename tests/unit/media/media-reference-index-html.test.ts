/**
 * @file tests/unit/media/media-reference-index-html.test.ts
 * @description MEDIA-09 — rich-text HTML embeds must show up in the usage index.
 *
 * Rich text stores a whole HTML document. The index used the document string
 * itself as the key, so a lookup by media id (or by the referenced hash/path)
 * never matched. URLs inside the HTML are now extracted and indexed under the
 * public path, the storage path and the content-hash segment.
 */

import { describe, expect, it } from "vitest";
import { MediaReferenceIndex, mediaReferenceLookupKeys } from "@utils/media/media-reference-index";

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
