/**
 * @file tests/unit/media/media-namespace-listing.test.ts
 * @description MediaNamespace recursive root listing, pooled-envelope snapshots, sorting, and failure paths.
 *
 * Features:
 * - media-namespace-pooled-envelope: merged suite preserved verbatim under its stem describe
 * - media-namespace-recursive: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaNamespace } from "@src/services/sdk/namespaces/media-namespace";
import type { DatabaseId } from "@src/content/types";
import { AppError } from "@utils/error-handling";

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
}));

vi.mock("@utils/media/media-service.server", () => ({
  MediaService: class {
    enrichMediaWithUrl(item: unknown): unknown {
      return item;
    }
  },
}));

describe("media-namespace-pooled-envelope", () => {
  function mediaRow(id: string, overrides: Record<string, unknown> = {}) {
    return {
      _id: id,
      filename: `${id}.jpg`,
      path: `${id}.jpg`,
      mimeType: "image/jpeg",
      size: 1,
      ...overrides,
    };
  }

  function listAdapter(getByFolder: unknown) {
    return { type: "sqlite", media: { files: { getByFolder } }, crud: { findMany: vi.fn() } };
  }

  function pointAdapter(findOne: unknown) {
    return { type: "sqlite", crud: { findOne } };
  }

  describe("MediaNamespace pooled-envelope snapshots", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("snapshots the getByFolder envelope before caching the folder listing", async () => {
      const tenantId = "tenant-pooled-find" as DatabaseId;
      // A pooled wrap() envelope: the next wrap() call overwrites `slot.data`.
      const pooled = {
        success: true as const,
        data: { items: [mediaRow("pooled-1")], total: 1 },
      };
      const getByFolder = vi.fn(async () => pooled);
      const ns = new MediaNamespace(listAdapter(getByFolder) as never);

      // First call populates the request cache for this exact cache key.
      await ns.find({ tenantId, recursive: false, limit: 100 });

      // Simulate the ring buffer recycling the slot while it sits in the LRU.
      (pooled as { data?: unknown }).data = undefined;

      // Second call must serve the snapshot, not the recycled object.
      const second = await ns.find({ tenantId, recursive: false, limit: 100 });
      expect(getByFolder).toHaveBeenCalledTimes(1);
      expect(second.success).toBe(true);
      if (!second.success) throw new Error("expected cached media listing to succeed");
      const ids = (second.data.items as Array<{ _id: string }>).map((item) => item._id);
      expect(ids).toEqual(["pooled-1"]);
    });

    it("snapshots the crud.findOne envelope before caching the point record", async () => {
      const tenantId = "tenant-pooled-findbyid" as DatabaseId;
      const pooled = {
        success: true as const,
        data: mediaRow("doc-1"),
      };
      const findOne = vi.fn(async () => pooled);
      const ns = new MediaNamespace(pointAdapter(findOne) as never);

      await ns.findById("doc-1", { tenantId });

      // Simulate the ring buffer recycling the slot while it sits in the LRU.
      (pooled as { data?: unknown }).data = null;

      const second = await ns.findById("doc-1", { tenantId });
      expect(findOne).toHaveBeenCalledTimes(1);
      expect(second.success).toBe(true);
      if (!second.success) throw new Error("expected cached media point read to succeed");
      expect(second.data).toEqual(expect.objectContaining({ _id: "doc-1" }));
    });
  });
});

describe("media-namespace-recursive", () => {
  function mediaRow(id: string, overrides: Record<string, unknown> = {}) {
    return {
      _id: id,
      filename: `${id}.jpg`,
      path: `${id}.jpg`,
      mimeType: "image/jpeg",
      size: 1,
      ...overrides,
    };
  }

  function makeAdapter(getByFolderImpl: unknown, findManyImpl: unknown) {
    return {
      type: "sqlite",
      media: { files: { getByFolder: getByFolderImpl } },
      crud: { findMany: findManyImpl },
    };
  }

  describe("MediaNamespace.find — recursive root listing", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("lists folder-scoped assets when recursive=true and no folderId", async () => {
      // `getByFolder` ignores `recursive` and returns only root rows (relational parity gap).
      const getByFolder = vi.fn(async () => ({
        success: true,
        data: { items: [mediaRow("root-1")], total: 1 },
      }));
      const findMany = vi.fn(async () => ({
        success: true,
        data: [
          mediaRow("root-1"),
          mediaRow("folder-1", { path: "collections/posts/folder-1.jpg" }),
        ],
      }));

      const ns = new MediaNamespace(makeAdapter(getByFolder, findMany) as never);
      const result = await ns.find({
        tenantId: "tenant-a" as DatabaseId,
        recursive: true,
        limit: 100,
      });

      expect(result.success).toBe(true);
      if (!result.success) throw new Error("expected recursive media listing to succeed");
      const ids = (result.data.items as Array<{ _id: string }>).map((item) => item._id);
      expect(ids).toContain("folder-1");
      expect(ids).toContain("root-1");
      // The recursive path must not depend on `getByFolder` (which drops subfolders).
      expect(getByFolder).not.toHaveBeenCalled();
      expect(findMany).toHaveBeenCalledWith("media", {}, expect.objectContaining({ limit: 101 }));
    });

    it("still delegates non-recursive listings to getByFolder", async () => {
      const getByFolder = vi.fn(async () => ({
        success: true,
        data: { items: [mediaRow("root-1")], total: 1 },
      }));
      const findMany = vi.fn(async () => ({ success: true, data: [] }));

      const ns = new MediaNamespace(makeAdapter(getByFolder, findMany) as never);
      const result = await ns.find({
        tenantId: "tenant-b" as DatabaseId,
        recursive: false,
        limit: 100,
      });

      expect(result.success).toBe(true);
      expect(getByFolder).toHaveBeenCalledTimes(1);
      expect(findMany).not.toHaveBeenCalled();
    });

    it("throws a 503 AppError when crud.findMany is missing", async () => {
      const ns = new MediaNamespace(makeAdapter(vi.fn(), undefined) as never);
      const promise = ns.find({
        tenantId: "missing-crud" as DatabaseId,
        recursive: true,
        limit: 10,
      });

      await expect(promise).rejects.toBeInstanceOf(AppError);
      await expect(promise).rejects.toMatchObject({
        status: 503,
        code: "MEDIA_ADAPTER_UNAVAILABLE",
      });
    });

    it("returns a failing findMany result unchanged (success:false)", async () => {
      const failure = { success: false, message: "db down", error: "ECONNREFUSED" };
      const findMany = vi.fn(async () => failure);

      const ns = new MediaNamespace(makeAdapter(vi.fn(), findMany) as never);
      const result = await ns.find({
        tenantId: "failure" as DatabaseId,
        recursive: true,
        limit: 10,
      });

      expect(result).toBe(failure);
      expect(result.success).toBe(false);
    });

    it("returns a findMany result unchanged when data is not an array", async () => {
      const res = { success: true, data: "not-an-array" };
      const findMany = vi.fn(async () => res);

      const ns = new MediaNamespace(makeAdapter(vi.fn(), findMany) as never);
      const result = await ns.find({
        tenantId: "non-array" as DatabaseId,
        recursive: true,
        limit: 10,
      });

      expect(result).toBe(res);
    });

    it("sorts numeric size ascending and keeps equal rows stable", async () => {
      const findMany = vi.fn(async () => ({
        success: true,
        data: [
          mediaRow("s20", { size: 20 }),
          mediaRow("s3a", { size: 3 }),
          mediaRow("s5", { size: 5 }),
          mediaRow("s3b", { size: 3 }),
        ],
      }));

      const ns = new MediaNamespace(makeAdapter(vi.fn(), findMany) as never);
      const result = await ns.find({
        tenantId: "sort-asc" as DatabaseId,
        recursive: true,
        limit: 100,
        sortField: "size",
        sortDirection: "asc",
      });

      expect(result.success).toBe(true);
      if (!result.success) throw new Error("expected recursive media listing to succeed");
      const ids = (result.data.items as Array<{ _id: string }>).map((item) => item._id);
      expect(ids).toEqual(["s3a", "s3b", "s5", "s20"]);
    });

    it("sorts numeric size descending and pushes null fields to the end", async () => {
      const findMany = vi.fn(async () => ({
        success: true,
        data: [
          mediaRow("n1", { size: null }),
          mediaRow("n5", { size: 5 }),
          mediaRow("n2", { size: 2 }),
          mediaRow("n9", { size: 9 }),
          mediaRow("n0", { size: null }),
        ],
      }));

      const ns = new MediaNamespace(makeAdapter(vi.fn(), findMany) as never);
      const result = await ns.find({
        tenantId: "sort-desc" as DatabaseId,
        recursive: true,
        limit: 100,
        sortField: "size",
        sortDirection: "desc",
      });

      expect(result.success).toBe(true);
      if (!result.success) throw new Error("expected recursive media listing to succeed");
      const ids = (result.data.items as Array<{ _id: string }>).map((item) => item._id);
      // Numeric descending first (9, 5, 2); nulls last and stable relative to each other.
      expect(ids).toEqual(["n9", "n5", "n2", "n1", "n0"]);
    });

    it("reports hasNextPage when findMany returns more rows than limit", async () => {
      const findMany = vi.fn(async () => ({
        success: true,
        data: [mediaRow("a", { size: 1 }), mediaRow("b", { size: 2 }), mediaRow("c", { size: 3 })],
      }));

      const ns = new MediaNamespace(makeAdapter(vi.fn(), findMany) as never);
      const result = await ns.find({
        tenantId: "next-page" as DatabaseId,
        recursive: true,
        limit: 2,
        sortField: "size",
        sortDirection: "asc",
      });

      expect(result.success).toBe(true);
      if (!result.success) throw new Error("expected recursive media listing to succeed");
      expect(result.data.hasNextPage).toBe(true);
      expect(result.data.items).toHaveLength(2);
      expect(result.data.pageSize).toBe(2);
      expect(findMany).toHaveBeenCalledWith("media", {}, expect.objectContaining({ limit: 3 }));
    });

    it("reports hasNextPage false when findMany returns no more than limit rows", async () => {
      const findMany = vi.fn(async () => ({
        success: true,
        data: [mediaRow("a", { size: 1 }), mediaRow("b", { size: 2 })],
      }));

      const ns = new MediaNamespace(makeAdapter(vi.fn(), findMany) as never);
      const result = await ns.find({
        tenantId: "no-next-page" as DatabaseId,
        recursive: true,
        limit: 2,
      });

      expect(result.success).toBe(true);
      if (!result.success) throw new Error("expected recursive media listing to succeed");
      expect(result.data.hasNextPage).toBe(false);
      expect(result.data.items).toHaveLength(2);
    });
  });
});
