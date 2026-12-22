/**
 * @file tests/unit/media/media-namespace-recursive.test.ts
 * @description Regression pin for recursive root media listing (MEDIA-03).
 *
 * The media picker fetches `/api/media?limit=100&recursive=true` with no folderId.
 * `MediaNamespace.find` forwarded `recursive` to `media.files.getByFolder`, which
 * only the MongoDB adapter honors — the relational adapters collapse it to
 * "root folder only". Assets stored in a subfolder therefore vanished from the
 * picker ("0 assets / No media found") even though the gallery listed them.
 *
 * Features:
 * - `recursive=true` + no folderId lists every tenant asset, folder-agnostic
 * - non-recursive listing keeps delegating to `getByFolder`
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
}));

vi.mock("@utils/media/media-service.server", () => ({
  MediaService: class {
    // Identity enrichment keeps the test focused on folder scoping.
    enrichMediaWithUrl(item: unknown): unknown {
      return item;
    }
  },
}));

import { MediaNamespace } from "@src/services/sdk/namespaces/media-namespace";
import { AppError } from "@utils/error-handling";
import type { DatabaseId } from "@src/content/types";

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
      data: [mediaRow("root-1"), mediaRow("folder-1", { path: "collections/posts/folder-1.jpg" })],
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
