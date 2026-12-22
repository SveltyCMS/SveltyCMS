/**
 * @file tests/unit/media/manipulation-metadata-version.test.ts
 * @description Regression pin for the image-editor save path (MEDIA-04).
 *
 * "Actions → Edit → Save" used to bake with the editor's default
 * `saveBehavior: "new"`, which created a second media row with the same filename
 * and dropped altText/caption/tags. The call sites now force `overwrite`, so the
 * bake updates the existing asset in place without retaining a version snapshot:
 * `metadata.versions` stays at 0 and the replaced original blob is released.
 *
 * Uses real Sharp + the shared test image; only storage I/O is mocked.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";

const mockDeleteMediaStorageFolders = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ removed: [], failed: [] }),
);

vi.mock("@src/utils/media/media-storage.server", () => ({
  getFile: vi.fn(),
  saveFile: vi.fn(),
  fileExists: vi.fn(),
}));

vi.mock("@src/utils/media/media-storage-cleanup", () => ({
  deleteMediaStorageFolders: mockDeleteMediaStorageFolders,
}));

const TEST_IMAGE = path.resolve("tests/e2e/testthumb.png");
const mockDbAdapter = (globalThis as any).mockDbAdapter;

describe("MediaService — overwrite preserves metadata without retaining a version", () => {
  let mediaService: any;
  let testBuffer: Buffer;
  let storageMock: any;

  beforeAll(async () => {
    testBuffer = await fs.readFile(TEST_IMAGE);
    storageMock = await import("@src/utils/media/media-storage.server");
    storageMock.getFile.mockResolvedValue(testBuffer);
    storageMock.saveFile.mockResolvedValue(undefined);
    storageMock.fileExists.mockResolvedValue(true);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    storageMock.getFile.mockResolvedValue(testBuffer);
    storageMock.saveFile.mockResolvedValue(undefined);
    storageMock.fileExists.mockResolvedValue(true);

    const { MediaService } = await import("@src/utils/media/media-service.server");
    mediaService = new MediaService(mockDbAdapter as any);
  });

  function mockRecord(overrides: Record<string, unknown> = {}) {
    return {
      _id: "img-test",
      filename: "testthumb.png",
      path: "global/testthumb.png",
      mimeType: "image/png",
      size: testBuffer.length,
      hash: "abc123",
      url: "/files/global/testthumb.png",
      metadata: {},
      access: "public",
      ...overrides,
    };
  }

  it("preserves caption/tags/altText, keeps versions empty, and releases the replaced original", async () => {
    (mockDbAdapter.crud.update as any).mockResolvedValue({ success: true });
    (mockDbAdapter.crud.findMany as any).mockResolvedValue({ success: true, data: [] });
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord({ path: "updated/out.png", hash: "newhash" }),
    });
    (mockDbAdapter.crud.findOne as any).mockResolvedValueOnce({
      success: true,
      data: mockRecord({
        metadata: {
          caption: "Sunset over the bay",
          tags: ["nature", "golden-hour"],
          altText: "A sunset",
        },
        folderId: "folder-1",
        tenantId: "tenant-1",
      }),
    });

    await mediaService.manipulateMedia(
      "img-test",
      { rotation: 90, saveBehavior: "overwrite" },
      "user-1",
    );

    const payload = (mockDbAdapter.crud.update as any).mock.calls.at(-1)?.[2];
    expect(payload.metadata.caption).toBe("Sunset over the bay");
    expect(payload.metadata.tags).toEqual(["nature", "golden-hour"]);
    expect(payload.metadata.altText).toBe("A sunset");
    expect(Array.isArray(payload.metadata.versions)).toBe(true);
    expect(payload.metadata.versions).toHaveLength(0);
    expect(mockDeleteMediaStorageFolders).toHaveBeenCalledWith(
      expect.objectContaining({ hash: "abc123" }),
    );
  });

  it("keeps an existing version list unchanged instead of appending the edited original", async () => {
    (mockDbAdapter.crud.update as any).mockResolvedValue({ success: true });
    (mockDbAdapter.crud.findMany as any).mockResolvedValue({ success: true, data: [] });
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord({ path: "updated/out.png", hash: "newhash" }),
    });
    const priorVersion = { version: 1, hash: "prior-hash", action: "replace" };
    (mockDbAdapter.crud.findOne as any).mockResolvedValueOnce({
      success: true,
      data: mockRecord({
        metadata: { altText: "A sunset", versions: [priorVersion] },
      }),
    });

    await mediaService.manipulateMedia(
      "img-test",
      { rotation: 90, saveBehavior: "overwrite" },
      "user-1",
    );

    const payload = (mockDbAdapter.crud.update as any).mock.calls.at(-1)?.[2];
    expect(payload.metadata.versions).toEqual([priorVersion]);
  });

  it("does not release the replaced original while another row still references it", async () => {
    (mockDbAdapter.crud.update as any).mockResolvedValue({ success: true });
    (mockDbAdapter.crud.findMany as any).mockResolvedValue({
      success: true,
      data: [{ _id: "other", hash: "abc123", metadata: {} }],
    });
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord({ path: "updated/out.png", hash: "newhash" }),
    });
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord({ metadata: { altText: "A sunset" } }),
    });

    await mediaService.manipulateMedia(
      "img-test",
      { rotation: 90, saveBehavior: "overwrite" },
      "user-1",
    );

    expect(mockDeleteMediaStorageFolders).not.toHaveBeenCalled();
  });
});
