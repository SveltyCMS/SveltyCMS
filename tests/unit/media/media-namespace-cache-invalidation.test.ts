/**
 * @file tests/unit/media/media-namespace-cache-invalidation.test.ts
 * @description Regression pins for `MediaNamespace` request-cache invalidation.
 *
 * Folder listings cached by `MediaNamespace.find` embed the stored rows (size,
 * URL, thumbnails). An in-place edit (`manipulate` / `batchProcess`) must evict
 * those list entries, otherwise the media picker keeps returning the pre-edit
 * asset for the 60s LRU TTL even after the API-level cache is cleared.
 *
 * Features:
 * - `manipulate` evicts cached recursive folder listings for the tenant
 * - `delete` evicts cached folder listings as well as the point record
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId } from "@src/content/types";

const mediaServiceMocks = vi.hoisted(() => ({
  manipulateMedia: vi.fn(),
  deleteMedia: vi.fn(),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
}));

vi.mock("@utils/media/media-service.server", () => ({
  MediaService: class {
    enrichMediaWithUrl(item: unknown): unknown {
      return item;
    }

    manipulateMedia(...args: unknown[]) {
      return mediaServiceMocks.manipulateMedia(...args);
    }

    deleteMedia(...args: unknown[]) {
      return mediaServiceMocks.deleteMedia(...args);
    }
  },
}));

import { MediaNamespace } from "@src/services/sdk/namespaces/media-namespace";

function mediaRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    _id: id,
    filename: `${id}.png`,
    path: `${id}.png`,
    mimeType: "image/png",
    size: 1,
    ...overrides,
  };
}

beforeEach(() => {
  mediaServiceMocks.manipulateMedia.mockReset();
  mediaServiceMocks.deleteMedia.mockReset();
});

describe("MediaNamespace request-cache invalidation", () => {
  it("evicts cached folder listings after manipulate", async () => {
    const tenantId = "tenant-media-manipulate-cache" as DatabaseId;
    const findMany = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        data: [mediaRow("m1", { size: 1_060_000, hash: "old-hash" })],
      })
      .mockResolvedValueOnce({
        success: true,
        data: [mediaRow("m1", { size: 605_184, hash: "cropped-hash" })],
      });
    mediaServiceMocks.manipulateMedia.mockResolvedValueOnce({
      success: true,
      data: mediaRow("m1", { size: 605_184, hash: "cropped-hash" }),
    });

    const ns = new MediaNamespace({
      type: "sqlite",
      crud: { findMany },
    } as never);

    const first = await ns.find({ tenantId, recursive: true, limit: 100 });
    expect(first.success).toBe(true);
    if (!first.success) throw new Error("expected initial listing to succeed");
    expect(first.data.items[0].size).toBe(1_060_000);

    // Second read comes from the request cache (no DB call).
    await ns.find({ tenantId, recursive: true, limit: 100 });
    expect(findMany).toHaveBeenCalledTimes(1);

    const manipulated = await ns.manipulate(
      "m1",
      { resize: { width: 800 }, saveBehavior: "overwrite" },
      { userId: "user-1", tenantId },
    );
    expect(manipulated.success).toBe(true);

    const after = await ns.find({ tenantId, recursive: true, limit: 100 });
    expect(findMany).toHaveBeenCalledTimes(2);
    if (!after.success) throw new Error("expected refreshed listing to succeed");
    expect(after.data.items[0].size).toBe(605_184);
  });

  it("skips the request cache when bypassCache is set", async () => {
    const tenantId = "tenant-media-bypass-cache" as DatabaseId;
    const findMany = vi
      .fn()
      .mockResolvedValueOnce({ success: true, data: [mediaRow("b1", { size: 1 })] })
      .mockResolvedValueOnce({ success: true, data: [mediaRow("b1", { size: 2 })] });

    const ns = new MediaNamespace({
      type: "sqlite",
      crud: { findMany },
    } as never);

    const first = await ns.find({ tenantId, recursive: true, bypassCache: true });
    const second = await ns.find({ tenantId, recursive: true, bypassCache: true });

    expect(findMany).toHaveBeenCalledTimes(2);
    if (!first.success || !second.success) throw new Error("expected bypass listings to succeed");
    expect(first.data.items[0].size).toBe(1);
    expect(second.data.items[0].size).toBe(2);
  });

  it("evicts cached folder listings after delete", async () => {
    const tenantId = "tenant-media-delete-cache" as DatabaseId;
    const findMany = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        data: [mediaRow("m2", { size: 500 })],
      })
      .mockResolvedValueOnce({ success: true, data: [] });
    mediaServiceMocks.deleteMedia.mockResolvedValueOnce({ success: true });

    const ns = new MediaNamespace({
      type: "sqlite",
      crud: { findMany },
    } as never);

    await ns.find({ tenantId, recursive: true, limit: 100 });
    await ns.find({ tenantId, recursive: true, limit: 100 });
    expect(findMany).toHaveBeenCalledTimes(1);

    await ns.delete("m2", { tenantId });

    const after = await ns.find({ tenantId, recursive: true, limit: 100 });
    expect(findMany).toHaveBeenCalledTimes(2);
    if (!after.success) throw new Error("expected refreshed listing to succeed");
    expect(after.data.items).toHaveLength(0);
  });
});
