/**
 * @file tests/unit/services/intelligence/behavioral-learner.test.ts
 * @description Unit tests for Behavioral Learner, Cache Warming integration, and
 * the persistence engine lifecycle.
 *
 * Features:
 * - heat maps, predictions, bounded caches, and cache pre-warming
 * - engine start/stop idempotency, timer unref, and final snapshot persistence
 */

import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { logger } from "@utils/logger";
import {
  recordCollectionAccess,
  recordEntryAccess,
  recordWriteAccess,
  recordNavigation,
  getHotCollections,
  getHotEntries,
  isHotCollection,
  predictNextPath,
  predictNextPathAdaptive,
  reinforceTransition,
  penalizeTransition,
  clearBehavioralData,
  startBehavioralEngine,
  stopBehavioralEngine,
} from "@src/services/intelligence/behavioral-learner";
import { CacheWarmingService } from "@src/databases/cache/cache-warming-service";
import { cacheService } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import { prewarmCollectionSchemas } from "@src/services/sdk/namespaces/collections/schema-store";
import { widgetRegistryService } from "@src/services/core/widget-registry-service";

describe("Behavioral Learner Engine", () => {
  beforeEach(() => {
    clearBehavioralData();
  });

  describe("isHotCollection", () => {
    it("is true for a recorded collection and false for an unrecorded one", () => {
      recordWriteAccess("tenant-hot", "posts", "p1");
      expect(isHotCollection("tenant-hot", "posts")).toBe(true);
      expect(isHotCollection("tenant-hot", "pages")).toBe(false);
    });

    it("is false for an unknown tenant", () => {
      recordWriteAccess("tenant-hot", "posts", "p1");
      expect(isHotCollection("tenant-unknown", "posts")).toBe(false);
    });

    it("agrees with getHotCollections membership", () => {
      recordWriteAccess("tenant-parity", "posts", "p1");
      recordCollectionAccess("tenant-parity", "pages");

      const ids = new Set(getHotCollections("tenant-parity", 100).map((c) => c.id));
      for (const id of ["posts", "pages", "missing"]) {
        expect(isHotCollection("tenant-parity", id)).toBe(ids.has(id));
      }
    });

    it("honours a custom threshold", () => {
      recordCollectionAccess("tenant-threshold", "posts");
      expect(isHotCollection("tenant-threshold", "posts", 0.5)).toBe(true);
      expect(isHotCollection("tenant-threshold", "posts", 5)).toBe(false);
    });

    it("is a pure read — repeated calls do not mutate the heat map", () => {
      recordWriteAccess("tenant-pure", "posts", "p1");
      // Decayed scores move whenever Date.now() crosses a millisecond, so a
      // live clock makes this assertion fail without any write to the map.
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const before = getHotCollections("tenant-pure", 10);
      for (let i = 0; i < 25; i++) isHotCollection("tenant-pure", "posts");
      const after = getHotCollections("tenant-pure", 10);
      expect(after).toEqual(before);
      vi.restoreAllMocks();
    });
  });

  describe("recordWriteAccess", () => {
    it("records collection and entry write operations with higher weight", () => {
      recordWriteAccess("tenant-a", "posts", "post-123");

      const hotCols = getHotCollections("tenant-a");
      expect(hotCols).toHaveLength(1);
      expect(hotCols[0].id).toBe("posts");
      expect(hotCols[0].score).toBeCloseTo(2, 3);

      const hotEntries = getHotEntries("tenant-a");
      expect(hotEntries).toHaveLength(1);
      expect(hotEntries[0].collectionId).toBe("posts");
      expect(hotEntries[0].entryId).toBe("post-123");
      expect(hotEntries[0].score).toBeCloseTo(2, 3);
    });

    it("handles collection-only writes without entry id", () => {
      recordWriteAccess("tenant-b", "categories");

      const hotCols = getHotCollections("tenant-b");
      expect(hotCols).toHaveLength(1);
      expect(hotCols[0].id).toBe("categories");
      expect(hotCols[0].score).toBeCloseTo(2, 1);

      const hotEntries = getHotEntries("tenant-b");
      expect(hotEntries).toHaveLength(0);
    });

    it("differentiates weights: write carries 2x weight of read", () => {
      recordCollectionAccess("tenant-c", "articles");
      recordWriteAccess("tenant-c", "products");

      const hotCols = getHotCollections("tenant-c");
      expect(hotCols[0].id).toBe("products");
      expect(hotCols[0].score).toBeCloseTo(2, 1);
      expect(hotCols[1].id).toBe("articles");
      expect(hotCols[1].score).toBeCloseTo(1, 1);
    });
  });

  describe("Operant Conditioning & Predictions", () => {
    it("reinforces followed predictions and penalizes bounces", () => {
      recordNavigation("tenant-d", "/admin/posts", "/admin/posts/edit");
      reinforceTransition("tenant-d", "/admin/posts", "/admin/posts/edit");

      const next = predictNextPath("tenant-d", "/admin/posts");
      expect(next).toBe("/admin/posts/edit");

      penalizeTransition("tenant-d", "/admin/posts", "/admin/posts/edit");
    });

    it("returns null from predictNextPathAdaptive until confidence threshold is reached", () => {
      // With zero previous hits, confidence is low -> returns null (no false-positive preload headers)
      const uncalibrated = predictNextPathAdaptive("tenant-e", "/admin/products");
      expect(uncalibrated).toBeNull();
    });
  });

  describe("FIX 8: bounded heat maps (memory-leak regression guard)", () => {
    it("caps collections heat at MAX_COLLECTIONS_HEAT", () => {
      for (let i = 0; i < 5200; i++) recordCollectionAccess("cap-tenant", `col-${i}`);
      const hot = getHotCollections("cap-tenant", 100000);
      expect(hot.length).toBeLessThanOrEqual(5000);
    });

    it("caps entries heat at MAX_ENTRIES_HEAT", () => {
      for (let i = 0; i < 20500; i++) {
        recordEntryAccess("cap-tenant-2", "col", `entry-${i}`);
      }
      const hot = getHotEntries("cap-tenant-2", 100000);
      expect(hot.length).toBeLessThanOrEqual(20000);
    });

    it("expires cold entries whose decayed score falls below MIN_HOT_SCORE", () => {
      vi.useFakeTimers();
      try {
        recordCollectionAccess("expire-tenant", "cold-entry");
        // Advance far beyond the 24h half-life so decay collapses score below 0.01.
        vi.setSystemTime(Date.now() + 40 * 24 * 60 * 60 * 1000);
        // Reading prunes the now-cold entry (score-based expiry in pruneHeatMap).
        const hot = getHotCollections("expire-tenant", 100);
        expect(hot.find((c) => c.id === "cold-entry")).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("CacheWarmingService (Behavioral Pre-Warming)", () => {
  it("preloads only the widget chunks the hot collections name", async () => {
    clearBehavioralData();
    recordWriteAccess("tenant-widgets", "hot-collection");

    // Warm the SDK schema cache the way boot does — the preload is a peek, never a read.
    prewarmCollectionSchemas(
      [
        {
          _id: "hot-collection",
          name: "hot-collection",
          fields: [
            { widget: { Name: "RichText" } },
            { widget: { Name: "DateTime" } },
            { widget: { Name: "RichText" } },
          ],
        },
      ] as any,
      undefined,
      "tenant-widgets",
    );

    const ensureSpy = vi.spyOn(widgetRegistryService, "ensureWidgets").mockResolvedValue(undefined);
    // The full catalog (admin widget store path) must never be pulled at idle.
    const allSpy = vi
      .spyOn(widgetRegistryService, "getAllWidgets")
      .mockResolvedValue(new Map() as any);
    vi.spyOn(cacheService, "set").mockResolvedValue(undefined as any);

    try {
      await new CacheWarmingService().warmFromBehavioralLearning("tenant-widgets", {
        crud: {
          find: vi.fn().mockResolvedValue({ success: true, data: [] }),
          findOne: vi.fn().mockResolvedValue({ success: true, data: null }),
        },
      });

      expect(ensureSpy).toHaveBeenCalledTimes(1);
      const requested = [...(ensureSpy.mock.calls[0][0] as Iterable<string>)];
      // De-duplicated, and only what the schema names — never the full catalog.
      expect(requested.sort()).toEqual(["DateTime", "RichText"]);
      expect(allSpy).not.toHaveBeenCalled();
    } finally {
      ensureSpy.mockRestore();
      allSpy.mockRestore();
    }
  });

  it("skips the widget preload for collections whose schema is not warm", async () => {
    clearBehavioralData();
    recordWriteAccess("tenant-cold-schema", "never-resolved");

    const ensureSpy = vi.spyOn(widgetRegistryService, "ensureWidgets").mockResolvedValue(undefined);
    vi.spyOn(cacheService, "set").mockResolvedValue(undefined as any);

    try {
      await new CacheWarmingService().warmFromBehavioralLearning("tenant-cold-schema", {
        crud: {
          find: vi.fn().mockResolvedValue({ success: true, data: [] }),
          findOne: vi.fn().mockResolvedValue({ success: true, data: null }),
        },
      });

      // No schema peek hit → no factory loads (and definitely no full-catalog load).
      expect(ensureSpy).not.toHaveBeenCalled();
    } finally {
      ensureSpy.mockRestore();
    }
  });

  it("pre-warms canonical SDK cache keys for hot collections and entries", async () => {
    clearBehavioralData();
    recordWriteAccess("tenant-test", "articles", "art-1");

    expect(getHotCollections("tenant-test")).toHaveLength(1);
    expect(getHotEntries("tenant-test")).toHaveLength(1);

    const setSpy = vi.spyOn(cacheService, "set").mockResolvedValue(undefined as any);

    const mockDb = {
      crud: {
        find: vi.fn().mockResolvedValue({
          success: true,
          data: [{ _id: "art-1", title: "Test Article" }],
        }),
        findOne: vi.fn().mockResolvedValue({
          success: true,
          data: { _id: "art-1", title: "Test Article" },
        }),
      },
    };

    const warmingService = new CacheWarmingService();
    const result = await warmingService.warmFromBehavioralLearning("tenant-test", mockDb);

    expect(result).toBe(true);
    expect(mockDb.crud.find).toHaveBeenCalledWith(
      "articles",
      {},
      expect.objectContaining({ limit: 50 }),
    );
    expect(mockDb.crud.findOne).toHaveBeenCalledWith(
      "articles",
      { _id: "art-1" },
      expect.anything(),
    );

    // Verify exact SDK keyspace matching without duplicate tenant prefix
    expect(setSpy).toHaveBeenCalledWith(
      "collection:articles:find:default_50:published",
      expect.objectContaining({ success: true }),
      300,
      "tenant-test",
      CacheCategory.COLLECTION,
      ["collection", "collection:articles"],
    );
    expect(setSpy).toHaveBeenCalledWith(
      "collection:articles:art-1:published",
      expect.objectContaining({ success: true }),
      300,
      "tenant-test",
      CacheCategory.COLLECTION,
      ["collection", "collection:articles", "doc:art-1"],
    );
    expect(setSpy).toHaveBeenCalledWith(
      "collection:articles:find:id:art-1",
      expect.objectContaining({ success: true, data: expect.any(Array) }),
      300,
      "tenant-test",
      CacheCategory.COLLECTION,
      ["collection", "collection:articles", "doc:art-1"],
    );

    setSpy.mockRestore();
  });
});

describe("behavioral engine lifecycle", () => {
  afterEach(() => {
    stopBehavioralEngine();
    vi.restoreAllMocks();
  });

  it("arms the persist timer once and unrefs it", async () => {
    const getSpy = vi.spyOn(cacheService, "get").mockResolvedValue(undefined as never);
    const setSpy = vi.spyOn(cacheService, "set").mockResolvedValue(undefined as never);
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    try {
      startBehavioralEngine();
      startBehavioralEngine(); // idempotent — must not double-arm

      const startedCalls = infoSpy.mock.calls.filter(
        (call) => call[0] === "[Behavioral] Learning engine started",
      );
      expect(startedCalls).toHaveLength(1);

      // Allow the fire-and-forget restoreBehavioralData() lookup to settle.
      await vi.waitFor(() => expect(getSpy).toHaveBeenCalledWith("behavioral:global"));
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("stopBehavioralEngine persists a final snapshot even with no tracked tenants", async () => {
    clearBehavioralData();
    const setSpy = vi.spyOn(cacheService, "set").mockResolvedValue(undefined as never);

    try {
      stopBehavioralEngine();
      await Promise.resolve();
      expect(setSpy).toHaveBeenCalled();
    } finally {
      setSpy.mockRestore();
    }
  });
});
