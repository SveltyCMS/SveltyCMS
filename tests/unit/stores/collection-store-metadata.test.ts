/**
 * @file tests/unit/stores/collection-store-metadata.test.ts
 * @description Unit tests for collectionMetadata reactive store and tag color mapping.
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  collectionMetadata,
  getTagColor,
  type TagColor,
} from "@src/stores/collection-store.svelte";
import { resetCollectionMetadata } from "../../helpers/store-resets";

const TAG_HUES = ["tertiary", "primary", "secondary", "warning", "success"] as const;

/** Assert a TagColor conforms to the status-shade contract (one shade per hue ramp). */
function expectTagColorContract(color: TagColor): string {
  const match = color.bg.match(/^bg-(tertiary|primary|secondary|warning|success)-500\/10$/);
  expect(match).not.toBeNull();
  const hue = match![1] as (typeof TAG_HUES)[number];
  expect(TAG_HUES).toContain(hue);
  expect(color.text).toBe(`text-${hue}-500 dark:text-${hue}-400`);
  expect(color.border).toBe(`border-${hue}-500/30`);
  return hue;
}

describe("collectionMetadata store", () => {
  describe("favorites and tags", () => {
    beforeEach(() => {
      resetCollectionMetadata("test_user");
    });

    it("toggles favorite status correctly", () => {
      expect(collectionMetadata.isFavorite("col_1")).toBe(false);

      const added = collectionMetadata.toggleFavorite("col_1");
      expect(added).toBe(true);
      expect(collectionMetadata.isFavorite("col_1")).toBe(true);
      expect(collectionMetadata.favorites).toContain("col_1");

      const removed = collectionMetadata.toggleFavorite("col_1");
      expect(removed).toBe(false);
      expect(collectionMetadata.isFavorite("col_1")).toBe(false);
      expect(collectionMetadata.favorites).not.toContain("col_1");
    });

    it("manages tags correctly", () => {
      expect(collectionMetadata.getTags("col_2")).toEqual([]);

      collectionMetadata.addTag("col_2", "news");
      collectionMetadata.addTag("col_2", "featured");
      expect(collectionMetadata.getTags("col_2")).toEqual(["news", "featured"]);

      // Does not duplicate tags
      collectionMetadata.addTag("col_2", "news");
      expect(collectionMetadata.getTags("col_2")).toEqual(["news", "featured"]);

      // Removes tag
      collectionMetadata.removeTag("col_2", "news");
      expect(collectionMetadata.getTags("col_2")).toEqual(["featured"]);

      // Overwrites tags
      collectionMetadata.setTags("col_2", ["blog", "article"]);
      expect(collectionMetadata.getTags("col_2")).toEqual(["blog", "article"]);

      // Cleans up empty tags
      collectionMetadata.setTags("col_2", []);
      expect(collectionMetadata.getTags("col_2")).toEqual([]);
      expect(collectionMetadata.tagMap["col_2"]).toBeUndefined();
    });

    it("returns sorted unique tags across all collections", () => {
      collectionMetadata.setTags("col_a", ["tech", "ai"]);
      collectionMetadata.setTags("col_b", ["ai", "robotics", "gadgets"]);

      expect(collectionMetadata.getAllUniqueTags()).toEqual(["ai", "gadgets", "robotics", "tech"]);
    });
  });

  describe("getTagColor", () => {
    it("is deterministic for a given tag", () => {
      expect(getTagColor("news")).toEqual(getTagColor("news"));
      expect(getTagColor("blog")).toEqual(getTagColor("blog"));
    });

    it("returns a status-shade token shape for every hue ramp", () => {
      // "a".."e" hash to distinct palette indices (see the distinct-colors test),
      // so each of the 5 ramps is exercised and checked against the contract.
      const hues = new Set<string>();
      for (const tag of ["a", "b", "c", "d", "e"]) {
        hues.add(expectTagColorContract(getTagColor(tag)));
      }
      expect(hues.size).toBe(5);
    });

    it("is case-insensitive", () => {
      expect(getTagColor("News")).toEqual(getTagColor("news"));
      expect(getTagColor("NEWS")).toEqual(getTagColor("news"));
      expect(getTagColor("Blog")).toEqual(getTagColor("BLOG"));
    });

    it("falls back deterministically for empty and whitespace-only tags", () => {
      // Both trim to "" and hash to the same first palette entry.
      expect(getTagColor("")).toEqual(getTagColor("   "));
      expectTagColorContract(getTagColor(""));
      expectTagColorContract(getTagColor("   "));
    });

    it("handles long and unicode tags deterministically", () => {
      const long = "a-very-long-tag-name-that-exceeds-any-reasonable-label-length";
      const unicode = "日本語のタグ";
      expect(getTagColor(long)).toEqual(getTagColor(long));
      expect(getTagColor(unicode)).toEqual(getTagColor(unicode));
      expectTagColorContract(getTagColor(long));
      expectTagColorContract(getTagColor(unicode));
    });

    it("produces distinct colors where the palette allows", () => {
      // Single-char tags hash to distinct palette indices (97→2, 98→3, 99→4,
      // 100→0, 101→1), so the full 5-hue ramp is reachable.
      const bgs = new Set(["a", "b", "c", "d", "e"].map((tag) => getTagColor(tag).bg));
      expect(bgs.size).toBe(5);
    });
  });
});
