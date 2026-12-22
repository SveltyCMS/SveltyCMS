/**
 * @vitest-environment node
 * @file tests/unit/plugins/infer-collection.test.ts
 * @description Unit tests for migration target collection inference.
 */

import { describe, it, expect } from "vitest";
import {
  inferTargetCollectionFromMigration,
  inferTargetCollectionsForContentTypes,
  normalizeContentTypeTargets,
  resolveEntryTargetCollection,
  resolveTargetCollection,
} from "@plugins/smart-importer/infer-collection";
import type { SNCEntry } from "@plugins/smart-importer/types";

function entryWithType(type: string): SNCEntry {
  return {
    externalId: "1",
    title: "Test",
    slug: "test",
    status: "draft",
    taxonomies: { vocabularies: [], terms: {} },
    rawCustomFields: { type },
    assetsToMirror: [],
  };
}

describe("infer-collection", () => {
  it("uses WordPress post_type from detected content types", () => {
    expect(
      inferTargetCollectionFromMigration({
        format: "wordpress",
        contentTypes: ["post"],
      }),
    ).toBe("post");
  });

  it("uses primary content type from parsed entries", () => {
    expect(
      inferTargetCollectionFromMigration({
        format: "wordpress",
        contentTypes: ["post", "page"],
        entries: [entryWithType("post"), entryWithType("post"), entryWithType("page")],
      }),
    ).toBe("post");
  });

  it("uses first selected type when multiple types lack entry samples", () => {
    expect(
      inferTargetCollectionFromMigration({
        format: "wordpress",
        contentTypes: ["post", "page"],
        selectedContentTypes: ["post", "page"],
      }),
    ).toBe("post");
    expect(
      inferTargetCollectionFromMigration({
        format: "wordpress",
        contentTypes: ["post", "page"],
        selectedContentTypes: ["page", "post"],
      }),
    ).toBe("page");
  });

  it("prefers explicit user collection name", () => {
    expect(
      resolveTargetCollection("My Articles", {
        format: "wordpress",
        contentTypes: ["post"],
      }),
    ).toBe("my_articles");
  });

  it("infers from entries when explicit name is empty", () => {
    expect(
      resolveTargetCollection("", {
        format: "wordpress",
        entries: [entryWithType("product")],
      }),
    ).toBe("product");
  });

  it("routes WordPress posts and pages to separate default collections", () => {
    expect(
      inferTargetCollectionsForContentTypes({
        format: "wordpress",
        contentTypes: ["post", "page"],
      }),
    ).toEqual({ post: "post", page: "pages" });
  });

  it("prefers installed collection aliases per content type", () => {
    expect(
      inferTargetCollectionsForContentTypes({
        format: "wordpress",
        contentTypes: ["post", "page", "article"],
        existingCollections: [
          { _id: "post", name: "Blog Posts", path: "/post", slug: "post" },
          { _id: "pages", name: "Pages", path: "/pages", slug: "pages" },
          { _id: "articles", name: "Articles", path: "/articles", slug: "articles" },
        ],
      }),
    ).toEqual({ post: "post", page: "pages", article: "articles" });
  });

  it("normalizes per-content-type target maps from form JSON", () => {
    expect(normalizeContentTypeTargets('{"Page":"Pages","POST":" My Posts "}')).toEqual({
      page: "pages",
      post: "my_posts",
    });
    expect(normalizeContentTypeTargets("not json")).toEqual({});
    expect(normalizeContentTypeTargets(null)).toEqual({});
  });

  it("routes entries by source content type with a fallback", () => {
    const targets = { post: "post", page: "pages" };
    expect(resolveEntryTargetCollection(entryWithType("page"), "post", targets)).toBe("pages");
    expect(resolveEntryTargetCollection(entryWithType("PAGE"), "post", targets)).toBe("pages");
    expect(resolveEntryTargetCollection(entryWithType("product"), "post", targets)).toBe("post");
  });
});
