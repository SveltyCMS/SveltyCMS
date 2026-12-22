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
});
