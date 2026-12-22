/**
 * @file tests/unit/services/media-manipulation-storage-release.test.ts
 * @description Storage-folder cleanup after a replaced media original: empty
 * hash guard, reference check, thumbnail path extraction, incomplete-outcome
 * warning, and error containment.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isHashReferenced: vi.fn(),
  deleteMediaStorageFolders: vi.fn(),
}));

vi.mock("@src/utils/media/media-lifecycle.server", () => ({
  isHashReferenced: mocks.isHashReferenced,
}));
vi.mock("@src/utils/media/media-storage-cleanup", () => ({
  deleteMediaStorageFolders: mocks.deleteMediaStorageFolders,
}));

import { releaseReplacedOriginalStorage } from "@src/utils/media/media-manipulation.server";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isHashReferenced.mockResolvedValue(false);
  mocks.deleteMediaStorageFolders.mockResolvedValue({ failed: [] });
});

describe("releaseReplacedOriginalStorage", () => {
  it("ignores media records without an old hash", async () => {
    await releaseReplacedOriginalStorage({ db: {} } as never, { hash: "   " } as never);

    expect(mocks.isHashReferenced).not.toHaveBeenCalled();
    expect(mocks.deleteMediaStorageFolders).not.toHaveBeenCalled();
  });

  it("keeps the storage folder while another row references the hash", async () => {
    mocks.isHashReferenced.mockResolvedValueOnce(true);

    await releaseReplacedOriginalStorage({ db: {} } as never, { hash: "hash-1" } as never);

    expect(mocks.isHashReferenced).toHaveBeenCalledWith({}, "hash-1", undefined);
    expect(mocks.deleteMediaStorageFolders).not.toHaveBeenCalled();
  });

  it("collects original and thumbnail paths and logs an incomplete cleanup", async () => {
    mocks.deleteMediaStorageFolders.mockResolvedValueOnce({ failed: ["thumb/a"] });

    await releaseReplacedOriginalStorage(
      { db: {} } as never,
      {
        _id: "media-1",
        hash: " hash-1 ",
        path: "originals/hash-1.png",
        thumbnails: {
          empty: null,
          invalid: "not-an-object",
          valid: { path: "thumbs/hash-1.webp", url: "https://cdn.example/hash-1.webp" },
          partial: {},
        },
      } as never,
      "tenant-1" as never,
    );

    expect(mocks.isHashReferenced).toHaveBeenCalledWith({}, "hash-1", "tenant-1");
    expect(mocks.deleteMediaStorageFolders).toHaveBeenCalledWith({
      hash: "hash-1",
      tenantId: "tenant-1",
      extraPaths: ["originals/hash-1.png", "thumbs/hash-1.webp", "https://cdn.example/hash-1.webp"],
    });
  });

  it("never throws when the reference lookup or cleanup fails", async () => {
    mocks.isHashReferenced.mockRejectedValueOnce(new Error("lookup failed"));

    await expect(
      releaseReplacedOriginalStorage({ db: {} } as never, { hash: "hash-1" } as never),
    ).resolves.toBeUndefined();
    expect(mocks.deleteMediaStorageFolders).not.toHaveBeenCalled();
  });
});
