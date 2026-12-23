/**
 * @file tests/unit/media/media-namespace-pooled-envelope.test.ts
 * @description Regression pins for the `MediaNamespace` request-cache pooled-envelope race.
 *
 * `MediaNamespace.find` (via `media.files.getByFolder`) and `findById` (via
 * `crud.findOne`) both return a pooled `DatabaseModule.wrap()` envelope. Those
 * envelopes are ring-buffer slots that the next wrap() call recycles, so a
 * reference stored in the static request LRU would be mutated by a later query
 * and serve corrupted media rows to the next cache hit.
 *
 * Features:
 * - `find` snapshots the getByFolder envelope before caching
 * - `findById` snapshots the crud.findOne envelope before caching
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
}));

vi.mock("@utils/media/media-service.server", () => ({
  MediaService: class {
    // Identity enrichment keeps the test focused on the envelope snapshot.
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
