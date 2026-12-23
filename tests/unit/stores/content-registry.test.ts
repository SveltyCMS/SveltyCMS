/**
 * @file tests/unit/stores/content-registry.test.ts
 * @description Tests for the content registry — $state reactivity and event-driven reload.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { contentStore } from "@src/stores/content-registry.svelte";
import { resetContentStore } from "../../helpers/store-resets";

// Use the real contentStore singleton (globalThis-pinned)
describe("ContentRegistry", () => {
  beforeEach(() => {
    resetContentStore();
  });

  describe("$state reactivity", () => {
    it("should report uninitialized state", () => {
      contentStore.initState = "uninitialized";
      expect(contentStore.isInitialized).toBe(false);
      expect(contentStore.isReloading).toBe(false);
    });

    it("should report initializing as reloading", () => {
      contentStore.initState = "initializing";
      expect(contentStore.isReloading).toBe(true);
      expect(contentStore.isInitialized).toBe(false);
    });

    it("should report initialized state", () => {
      contentStore.initState = "initialized";
      expect(contentStore.isInitialized).toBe(true);
      expect(contentStore.isReloading).toBe(false);
    });

    it("should report error state", () => {
      contentStore.initState = "error";
      expect(contentStore.isInitialized).toBe(false);
      expect(contentStore.isReloading).toBe(false);
    });

    it("should track contentVersion as $state", () => {
      const v1 = contentStore.contentVersion;
      contentStore.updateVersion();
      expect(contentStore.contentVersion).toBe(v1 + 1);
    });
  });

  describe("waitForReload (event-driven)", () => {
    it("should resolve immediately when not reloading", async () => {
      contentStore.initState = "initialized";
      const start = Date.now();
      await contentStore.waitForReload();
      expect(Date.now() - start).toBeLessThan(50); // sub-50ms, no polling
    });

    it("should resolve when state leaves initializing", async () => {
      contentStore.initState = "initializing";
      const promise = contentStore.waitForReload();

      // Deterministic: the initState setter synchronously notifies waiters.
      contentStore.initState = "initialized";
      await promise;

      expect(contentStore.isInitialized).toBe(true);
    });

    it("should resolve when state leaves initializing to error", async () => {
      contentStore.initState = "initializing";
      const promise = contentStore.waitForReload();

      contentStore.initState = "error";
      await promise;

      expect(contentStore.initState).toBe("error");
    });

    it("resolves every concurrent waitForReload caller", async () => {
      contentStore.initState = "initializing";
      const first = contentStore.waitForReload();
      const second = contentStore.waitForReload();
      const third = contentStore.waitForReload();

      contentStore.initState = "initialized";
      await Promise.all([first, second, third]);

      expect(contentStore.isInitialized).toBe(true);
    });
  });

  describe("multi-tenant support", () => {
    it("should return isInitializedForTenant based on state", () => {
      contentStore.initState = "initialized";
      contentStore.markInitializedForTenant("tenant-1");
      expect(contentStore.isInitializedForTenant("tenant-1")).toBe(true);
      expect(contentStore.isInitializedForTenant("tenant-2")).toBe(false);

      contentStore.initState = "uninitialized";
      expect(contentStore.isInitializedForTenant("tenant-1")).toBe(false);
    });

    it("should start with zero nodes and collections", () => {
      // Fresh content store should have 0 nodes and 0 collections
      expect(contentStore.nodeCount).toBe(0);
      expect(contentStore.collectionCount).toBe(0);
    });
  });

  describe("getCollection with case-insensitive fallback", () => {
    it("should return undefined for non-existent collection", () => {
      expect(contentStore.getCollection("nonexistent")).toBeUndefined();
    });

    it("resolves a seeded collection case-insensitively by id and name", () => {
      contentStore.setCollections("global", [{ _id: "posts", name: "Blog Posts", fields: [] }]);
      try {
        expect(contentStore.getCollection("POSTS")?._id).toBe("posts");
        expect(contentStore.getCollection("Blog Posts")?._id).toBe("posts");
        expect(contentStore.getCollection("blog posts")?._id).toBe("posts");
      } finally {
        contentStore.clear();
      }
    });
  });
});
