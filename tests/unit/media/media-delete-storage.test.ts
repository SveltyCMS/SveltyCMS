/**
 * @file tests/unit/media/media-delete-storage.test.ts
 * @description MEDIA-03 — deleting a row must remove the whole storage folder
 * (original + generated sizes), and failures are logged, never swallowed.
 *
 * The storage adapter is the boundary: the local adapter's `remove()` is a
 * single-file unlink, so a directory call must go through `removeDirectory`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
  removed: [] as string[],
  directories: [] as string[],
  failDirectory: false,
}));

vi.mock("@utils/media/storage-adapters", () => ({
  getStorageAdapter: () => ({
    remove: async (relPath: string) => {
      storage.removed.push(relPath);
    },
    removeDirectory: async (relPath: string) => {
      storage.directories.push(relPath);
      if (storage.failDirectory) throw new Error("permission denied");
    },
  }),
}));

const { deleteMediaStorageFolders } = await import("@utils/media/media-storage-cleanup");
const { MediaService } = await import("@utils/media/media-service.server");

const TENANT = "tenant-a";
const HASH = "a".repeat(64);

describe("deleteMediaStorageFolders", () => {
  beforeEach(() => {
    storage.removed.length = 0;
    storage.directories.length = 0;
    storage.failDirectory = false;
  });

  it("removes the tenant/hash folder that holds the original and every size", async () => {
    const result = await deleteMediaStorageFolders({ hash: HASH, tenantId: TENANT });

    expect(storage.directories).toEqual([`${TENANT}/${HASH}`]);
    expect(result.removed).toEqual([`${TENANT}/${HASH}`]);
    expect(result.failed).toEqual([]);
  });

  it("also removes explicit legacy original/thumbnail paths", async () => {
    await deleteMediaStorageFolders({
      hash: HASH,
      tenantId: TENANT,
      extraPaths: [
        "tenant-a/legacy/original/photo.jpg",
        "/files/tenant-a/legacy/thumbnail/photo.jpg",
      ],
    });

    expect(storage.removed).toEqual([
      "tenant-a/legacy/original/photo.jpg",
      "tenant-a/legacy/thumbnail/photo.jpg",
    ]);
  });

  it("reports a folder failure instead of hiding it, and still tries the extra paths", async () => {
    storage.failDirectory = true;

    const result = await deleteMediaStorageFolders({
      hash: HASH,
      tenantId: TENANT,
      extraPaths: ["tenant-a/legacy/original/photo.jpg"],
    });

    expect(result.removed).toEqual(["tenant-a/legacy/original/photo.jpg"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toContain("permission denied");
    expect(storage.removed).toEqual(["tenant-a/legacy/original/photo.jpg"]);
  });
});

describe("MediaService.deleteMedia", () => {
  beforeEach(() => {
    storage.removed.length = 0;
    storage.directories.length = 0;
    storage.failDirectory = false;
  });

  it("removes the whole hash folder after the row is deleted", async () => {
    const db = {
      crud: {
        findOne: async () => ({
          success: true,
          data: {
            _id: "media-1",
            tenantId: TENANT,
            hash: HASH,
            path: `${TENANT}/${HASH}/original/hero.png`,
            thumbnails: {},
            metadata: { versions: [] },
          },
        }),
        findMany: async () => ({ success: true, data: [] }),
      },
      media: { files: { delete: async () => ({ success: true }) } },
      registerHook: () => {},
    };

    await new MediaService(db as never).deleteMedia("media-1", TENANT as never);
    // Storage cleanup is fire-and-forget; let the queued microtasks run.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(storage.directories).toContain(`${TENANT}/${HASH}`);
  });
});
