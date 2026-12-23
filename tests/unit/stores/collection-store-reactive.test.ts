/**
 * @file tests/unit/stores/collection-store-reactive.test.ts
 * @description Tests for collection-store reactivity — snapshot fix and reactive getters.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { collections } from "@src/stores/collection-store.svelte";
import type { ContentNode, DatabaseId, ISODateString } from "@src/content/types";
import { resetCollectionState } from "../../helpers/store-resets";

/**
 * Minimal, fully-typed ContentNode fixture. `DatabaseId`/`ISODateString` are
 * branded strings, so a plain `_id`/timestamp needs a narrow cast — this keeps
 * the casts in one place instead of sprinkling `as never[]` through the suite.
 */
function makeNode(overrides: {
  _id: string;
  name: string;
  nodeType: ContentNode["nodeType"];
  order: number;
}): ContentNode {
  return {
    _id: overrides._id as unknown as DatabaseId,
    createdAt: "2026-01-01T00:00:00.000Z" as unknown as ISODateString,
    updatedAt: "2026-01-01T00:00:00.000Z" as unknown as ISODateString,
    translations: [],
    name: overrides.name,
    nodeType: overrides.nodeType,
    order: overrides.order,
  };
}

describe("CollectionStore — Reactive Getters (snapshot fix)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset ALL mutable singleton state — mode/active/all/contentStructure are
    // order-dependent between tests in this file (and other suites importing the
    // same module graph).
    resetCollectionState(collections);
  });

  describe("singleton state", () => {
    it("loading should reflect loading state changes", () => {
      collections.loading = true;
      expect(collections.loading).toBe(true);

      collections.loading = false;
      expect(collections.loading).toBe(false);
    });

    it("error should reflect error state changes", () => {
      collections.error = "Something failed";
      expect(collections.error).toBe("Something failed");

      collections.error = null;
      expect(collections.error).toBeNull();
    });

    it("currentId should reflect id changes", () => {
      collections.currentId = "col-123";
      expect(collections.currentId).toBe("col-123");
    });

    it("selectedEntries should reflect selection changes", () => {
      collections.addEntry("entry-1");
      expect(collections.selectedEntries).toContain("entry-1");

      collections.clearSelected();
      expect(collections.selectedEntries).toEqual([]);
    });
  });

  describe("collection singleton methods", () => {
    it("setMode should change mode state", () => {
      collections.setMode("edit");
      expect(collections.mode).toBe("edit");
    });

    it("setCollectionValue should set active value with default status", () => {
      collections.setCollectionValue({ name: "Test" });
      expect(collections.activeValue).toHaveProperty("name", "Test");
    });

    it("deduplication should prevent redundant content structure updates", () => {
      const nodes = [makeNode({ _id: "1", name: "Test", nodeType: "collection", order: 0 })];
      collections.setContentStructure(nodes);
      const structureAfterFirst = collections.contentStructure;
      // Setting the same structure again should be a no-op (fingerprint circuit-breaker)
      collections.setContentStructure([...nodes]);
      expect(collections.contentStructure).toBe(structureAfterFirst);
    });

    it("rejects a stale remote echo until it confirms the pending draft", () => {
      const firstChange = [
        makeNode({ _id: "one", name: "One", nodeType: "collection", order: 0 }),
        makeNode({ _id: "two", name: "Two", nodeType: "collection", order: 1 }),
      ];
      const latestDraft = [
        makeNode({ _id: "one", name: "One", nodeType: "collection", order: 1 }),
        makeNode({ _id: "two", name: "Two", nodeType: "collection", order: 0 }),
      ];

      collections.setDraftContentStructure(latestDraft);

      expect(collections.applyRemoteContentStructure(firstChange)).toBe(false);
      expect(collections.contentStructure).toBe(latestDraft);
      expect(collections.applyRemoteContentStructure(latestDraft)).toBe(true);
      expect(collections.contentStructure).toBe(latestDraft);
    });

    it("should track total as a number", () => {
      // total is computed from Object.keys(all).length
      expect(typeof collections.total).toBe("number");
      // The collection store's `all` is populated by load functions,
      // not by setContentStructure (which updates contentStructure).
      // In the test environment, `all` remains empty.
      expect(collections.total).toBe(0);
    });

    it("selected entries management", () => {
      collections.addEntry("e1");
      collections.addEntry("e2");
      expect(collections.hasSelected).toBe(true);

      collections.removeEntry("e1");
      expect(collections.selectedEntries).toEqual(["e2"]);

      collections.clearSelected();
      expect(collections.hasSelected).toBe(false);
    });

    it("patchActiveSchema updates active collection without resetting mode", () => {
      collections.setMode("edit");
      collections.setCollection({
        _id: "posts",
        name: "Posts",
        fields: [{ db_fieldName: "title" } as never],
      } as never);
      collections.setCollectionValue({ title: "Hello" });

      collections.patchActiveSchema({
        _id: "posts",
        name: "Posts",
        fields: [{ db_fieldName: "title" } as never, { db_fieldName: "slug" } as never],
      } as never);

      expect(collections.mode).toBe("edit");
      expect(collections.activeValue).toMatchObject({ title: "Hello" });
      expect(collections.active?.fields).toHaveLength(2);
    });
  });

  describe("selected entries management (table-driven)", () => {
    it.each([
      { ids: ["entry-1"], expected: ["entry-1"] },
      { ids: ["entry-1", "entry-2"], expected: ["entry-1", "entry-2"] },
      { ids: ["entry-1", "entry-1"], expected: ["entry-1"] },
      { ids: ["entry-1", "entry-1", "entry-2"], expected: ["entry-1", "entry-2"] },
    ])("addEntry dedupes ids: $ids", ({ ids, expected }) => {
      for (const id of ids) collections.addEntry(id);
      expect(collections.selectedEntries).toEqual(expected);
    });

    it.each([
      { initial: ["a", "b"], remove: "a", expected: ["b"] },
      { initial: ["a", "b"], remove: "b", expected: ["a"] },
      { initial: ["a"], remove: "missing", expected: ["a"] },
    ])("removeEntry($remove) from $initial", ({ initial, remove, expected }) => {
      for (const id of initial) collections.addEntry(id);
      collections.removeEntry(remove);
      expect(collections.selectedEntries).toEqual(expected);
    });

    it("clearSelected empties the selection", () => {
      collections.addEntry("e1");
      collections.addEntry("e2");
      collections.clearSelected();
      expect(collections.hasSelected).toBe(false);
      expect(collections.selectedEntries).toEqual([]);
    });
  });

  describe("change detection (AUD-016)", () => {
    it("ignores key order for the same data", () => {
      collections.setInitialSnapshot({ title: "Impressum", slug: "impressum" });

      expect(collections.compareWithCurrent({ slug: "impressum", title: "Impressum" })).toBe(false);
      expect(collections.hasChanges).toBe(false);
    });

    it("ignores key order inside nested objects", () => {
      collections.setInitialSnapshot({ seo: { title: "T", description: "D" } });

      expect(collections.compareWithCurrent({ seo: { description: "D", title: "T" } })).toBe(false);
    });

    it("ignores key order inside arrays of objects", () => {
      collections.setInitialSnapshot({ items: [{ a: 1, b: 2 }, { c: 3 }] });

      expect(collections.compareWithCurrent({ items: [{ b: 2, a: 1 }, { c: 3 }] })).toBe(false);
      expect(collections.hasChanges).toBe(false);
    });

    it("still treats array element order as data for arrays of objects", () => {
      collections.setInitialSnapshot({ items: [{ a: 1 }, { b: 2 }] });
      collections.markInteracted();

      expect(collections.compareWithCurrent({ items: [{ b: 2 }, { a: 1 }] })).toBe(true);
      expect(collections.hasChanges).toBe(true);
    });

    it("stays clean when a widget normalises a value on mount", () => {
      // The form opens with `isFeatured: null`; the Checkbox widget writes `false`
      // back. That is not a user edit, so the entry must stay clean.
      collections.setInitialSnapshot({ title: "Impressum", isFeatured: null });

      expect(collections.compareWithCurrent({ title: "Impressum", isFeatured: false })).toBe(false);
      expect(collections.hasChanges).toBe(false);
    });

    it("still reports a real edit", () => {
      collections.setInitialSnapshot({ title: "Impressum" });
      collections.markInteracted();

      expect(collections.compareWithCurrent({ title: "Impressum QA" })).toBe(true);
      expect(collections.hasChanges).toBe(true);
    });

    it("treats array order as data", () => {
      collections.setInitialSnapshot({ tags: ["a", "b"] });
      collections.markInteracted();

      expect(collections.compareWithCurrent({ tags: ["b", "a"] })).toBe(true);
    });

    it("resets the interaction gate when a new snapshot is taken", () => {
      collections.setInitialSnapshot({ title: "A" });
      collections.markInteracted();
      collections.setInitialSnapshot({ title: "B" });

      expect(collections.compareWithCurrent({ title: "B" })).toBe(false);
      expect(collections.interacted).toBe(false);
    });

    /**
     * Change detection runs on every keystroke (`syncFieldToStore`). Serialising
     * the entry to compare it is O(size) *and* allocates a fresh string per call;
     * the first version of this fix cost ~38 ms per keystroke on a 49 KB entry.
     *
     * Asserting the shape (no serialisation on the comparison path) is stable in
     * a way a millisecond budget is not: a timing bound flakes under load without
     * telling you anything the call count does not.
     */
    it("does not serialise the entry on every comparison", () => {
      const large = { title: "Impressum", content: "x".repeat(50_000) };
      collections.setInitialSnapshot(large);
      collections.markInteracted();

      const stringify = vi.spyOn(JSON, "stringify");
      try {
        for (let index = 0; index < 100; index++) collections.compareWithCurrent(large);

        expect(stringify).not.toHaveBeenCalled();
      } finally {
        stringify.mockRestore();
      }
    });
  });
});
