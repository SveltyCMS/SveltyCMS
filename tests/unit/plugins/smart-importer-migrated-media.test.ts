/**
 * @vitest-environment node
 * @file tests/unit/plugins/smart-importer-migrated-media.test.ts
 * @description Unit coverage for `persistMigratedAsset`'s media-adapter path:
 * deduplication via `media.files.getByHash` and persistence via
 * `media.files.upload`, both under a tenant-scoped options bag (and the
 * system-scope fallback when no tenant is supplied). The heavy storage /
 * image-processing / optimization boundaries are mocked.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  hashFileContent: vi.fn(),
  saveFile: vi.fn(),
  saveResizedImages: vi.fn(),
  generateAltText: vi.fn(),
}));

vi.mock("@src/utils/media/media-processing.server", () => ({
  hashFileContent: h.hashFileContent,
}));

vi.mock("@src/utils/media/media-storage.server", () => ({
  saveFile: h.saveFile,
  saveResizedImages: h.saveResizedImages,
}));

vi.mock("@plugins/smart-importer/utils/media-optimize", () => ({
  generateAltText: h.generateAltText,
}));

import { persistMigratedAsset } from "@plugins/smart-importer/utils/migrated-media.server";

function mediaFilesApi(getByHash: ReturnType<typeof vi.fn>, upload: ReturnType<typeof vi.fn>) {
  return {
    dbAdapter: { media: { files: { getByHash, upload } } },
    getByHash,
    upload,
  };
}

describe("persistMigratedAsset media adapter path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.hashFileContent.mockResolvedValue("hash123");
    h.saveFile.mockResolvedValue(undefined);
    h.saveResizedImages.mockResolvedValue({});
    h.generateAltText.mockReturnValue("Photo");
  });

  it("dedupes an existing asset via getByHash and skips upload", async () => {
    const getByHash = vi.fn().mockResolvedValue({ success: true, data: { _id: "existing-1" } });
    const upload = vi.fn();
    const { dbAdapter } = mediaFilesApi(getByHash, upload);

    const result = await persistMigratedAsset(dbAdapter, {
      buffer: Buffer.from("fake-image-bytes"),
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      tenantId: "t1",
    });

    expect(result).toEqual({
      id: "existing-1",
      url: "/files/t1/hash123/original/photo-hash123.jpg",
    });
    expect(getByHash).toHaveBeenCalledWith("hash123", { tenantId: "t1" });
    expect(upload).not.toHaveBeenCalled();
  });

  it("uploads a new asset and returns its id when getByHash finds no match", async () => {
    const getByHash = vi.fn().mockResolvedValue({ success: true, data: null });
    const upload = vi.fn().mockResolvedValue({ success: true, data: { _id: "uploaded-1" } });
    const { dbAdapter } = mediaFilesApi(getByHash, upload);

    const result = await persistMigratedAsset(dbAdapter, {
      buffer: Buffer.from("fake-image-bytes"),
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      tenantId: "t1",
    });

    expect(result).toEqual({
      id: "uploaded-1",
      url: "/files/t1/hash123/original/photo-hash123.jpg",
    });
    expect(getByHash).toHaveBeenCalledWith("hash123", { tenantId: "t1" });
    expect(upload).toHaveBeenCalledTimes(1);

    const [payload, opts] = upload.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(payload).toMatchObject({
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      tenantId: "t1",
    });
    expect(opts).toEqual({ tenantId: "t1" });
  });

  it("falls back to a system scope when no tenant is supplied", async () => {
    const getByHash = vi.fn().mockResolvedValue({ success: true, data: null });
    const upload = vi.fn().mockResolvedValue({ success: true, data: { _id: "uploaded-2" } });
    const { dbAdapter } = mediaFilesApi(getByHash, upload);

    const result = await persistMigratedAsset(dbAdapter, {
      buffer: Buffer.from("fake-image-bytes"),
      filename: "photo.png",
      mimeType: "image/png",
      tenantId: null,
    });

    expect(result?.id).toBe("uploaded-2");
    expect(getByHash).toHaveBeenCalledWith(
      "hash123",
      expect.objectContaining({ systemScope: { kind: "system", reason: "bootstrap" } }),
    );
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ systemScope: { kind: "system", reason: "bootstrap" } }),
    );
  });
});
