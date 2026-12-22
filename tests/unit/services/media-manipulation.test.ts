/**
 * @file tests/unit/services/media-manipulation.test.ts
 * @description Sharp pipeline integration tests for MediaService.manipulateMedia.
 *
 * Covers behaviors unique to this suite: fractional focal point storage,
 * save-as-new upload, error propagation, and that filter/watermark/annotation
 * operations persist the manipulated buffer and metadata. Pixel-level operation
 * parity lives in media-manipulation-parity.test.ts.
 *
 * ⚠️ Isolated from the main media-service.test.ts to avoid mock bleeding
 * from vi.clearAllMocks() called in other test suites.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { createMediaRecord } from "@tests/unit/services/media-manipulation-fixture";

// ── Module-level mocks (hoisted by Vitest) ──

vi.mock("@src/utils/media/media-storage.server", () => ({
  getFile: vi.fn(),
  saveFile: vi.fn(),
  fileExists: vi.fn(),
}));

// ── Tests ──

const TEST_IMAGE = path.resolve("tests/e2e/testthumb.png");
const mockDbAdapter = (globalThis as any).mockDbAdapter;

describe("MediaService — Sharp Pipeline", () => {
  let mediaService: any;
  let testBuffer: Buffer;
  let storageMock: any;

  beforeAll(async () => {
    testBuffer = await fs.readFile(TEST_IMAGE);
    storageMock = await import("@src/utils/media/media-storage.server");
    // We never clearAllMocks in this file — set implementations once
    storageMock.getFile.mockResolvedValue(testBuffer);
    storageMock.saveFile.mockResolvedValue(undefined);
    storageMock.fileExists.mockResolvedValue(true);
  });

  beforeEach(async () => {
    // Reset DB mocks only (not file I/O)
    vi.clearAllMocks();
    // Re-apply file I/O mocks that clearAllMocks wiped
    storageMock.getFile.mockResolvedValue(testBuffer);
    storageMock.saveFile.mockResolvedValue(undefined);
    storageMock.fileExists.mockResolvedValue(true);

    const { MediaService } = await import("@src/utils/media/media-service.server");
    mediaService = new MediaService(mockDbAdapter as any);
  });

  function mockRecord(overrides: Record<string, unknown> = {}) {
    return createMediaRecord(testBuffer.length, overrides);
  }

  function mockUpdateOk() {
    (mockDbAdapter.crud.update as any).mockResolvedValue({ success: true });
  }

  function mockFinalFindOne() {
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord({ path: "updated/out.png", hash: "newhash" }),
    });
  }

  function expectOverwritePersisted() {
    const saved = storageMock.saveFile.mock.calls.at(-1);
    expect(saved?.[0]).toBeInstanceOf(Buffer);
    expect(saved?.[0].byteLength).toBeGreaterThan(0);

    const payload = mockDbAdapter.crud.update.mock.calls.at(-1)?.[2];
    expect(payload).toMatchObject({
      updatedBy: "user-1",
      metadata: expect.any(Object),
    });
    expect(payload.hash).toEqual(expect.any(String));
    expect(payload.path).toContain("testthumb");
    expect(payload.path).toMatch(/\.png$/);
    expect(saved?.[1]).toBe(payload.path);
  }

  it("stores a fractional focal point as a 0-100 percent", async () => {
    mockUpdateOk();
    mockFinalFindOne();
    (mockDbAdapter.crud.findOne as any).mockResolvedValueOnce({
      success: true,
      data: mockRecord({ metadata: { altText: "thumb" } }),
    });

    await mediaService.manipulateMedia(
      "img-test",
      { saveBehavior: "overwrite", focalPoint: { x: 0.35, y: 0.7 } },
      "user-1",
    );

    const payload = (mockDbAdapter.crud.update as any).mock.calls.at(-1)?.[2];
    expect(payload.metadata.focalPoint).toEqual({ x: 35, y: 70 });
    expect(payload.metadata.altText).toBe("thumb");
  });

  it("saves as new media record when saveBehavior is 'new'", async () => {
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord(),
    });
    (mockDbAdapter.media.files.upload as any).mockResolvedValue({
      success: true,
      data: mockRecord({ _id: "img-new", path: "new/out.png" }),
    });

    const result = await mediaService.manipulateMedia(
      "img-test",
      { rotation: 90, saveBehavior: "new" },
      "user-1",
    );

    expect(result).toBeDefined();
    expect(result._id).toBe("img-new");
    expect(mockDbAdapter.media.files.upload).toHaveBeenCalledWith(
      expect.objectContaining({ originalId: "img-test", createdBy: "user-1" }),
      expect.any(Object),
    );
  });

  // ── Error handling ──

  it("throws when media record is not found", async () => {
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: false,
      data: null,
    });

    await expect(
      mediaService.manipulateMedia(
        "nonexistent",
        { rotation: 90, saveBehavior: "overwrite" },
        "user-1",
      ),
    ).rejects.toThrow("Media not found");
  });

  it("throws when update fails", async () => {
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord(),
    });
    (mockDbAdapter.crud.update as any).mockResolvedValue({
      success: false,
      message: "Database error",
    });

    await expect(
      mediaService.manipulateMedia(
        "img-test",
        { rotation: 90, saveBehavior: "overwrite" },
        "user-1",
      ),
    ).rejects.toThrow("Database error");
  });

  // ── Advanced filters & composites persist through the write path ──

  it("persists sepia, grayscale and temperature filter edits", async () => {
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord(),
    });
    mockUpdateOk();
    mockFinalFindOne();

    const result = await mediaService.manipulateMedia(
      "img-test",
      {
        filters: { sepia: 80, grayscale: 50, temperature: 10 },
        saveBehavior: "overwrite",
      },
      "user-1",
    );

    expect(result._id).toBe("img-test");
    expectOverwritePersisted();
  });

  it("persists a text watermark overlay", async () => {
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord(),
    });
    mockUpdateOk();
    mockFinalFindOne();

    const result = await mediaService.manipulateMedia(
      "img-test",
      {
        watermarks: [
          {
            type: "text",
            text: "CONFIDENTIAL",
            x: 20,
            y: 30,
            fontSize: 24,
            color: "#ff0000",
            opacity: 0.7,
          },
        ],
        saveBehavior: "overwrite",
      },
      "user-1",
    );

    expect(result._id).toBe("img-test");
    expectOverwritePersisted();
  });

  it("persists rect, line and text annotations", async () => {
    (mockDbAdapter.crud.findOne as any).mockResolvedValue({
      success: true,
      data: mockRecord(),
    });
    mockUpdateOk();
    mockFinalFindOne();

    const result = await mediaService.manipulateMedia(
      "img-test",
      {
        annotations: [
          {
            type: "rect",
            x: 10,
            y: 10,
            width: 80,
            height: 60,
            stroke: "#00ff00",
          },
          {
            type: "line",
            x: 5,
            y: 5,
            width: 90,
            height: 0,
            stroke: "#0000ff",
            strokeWidth: 3,
          },
          {
            type: "text",
            x: 40,
            y: 40,
            text: "Hello",
            fontSize: 18,
            stroke: "#ffffff",
          },
        ],
        saveBehavior: "overwrite",
      },
      "user-1",
    );

    expect(result._id).toBe("img-test");
    expectOverwritePersisted();
  });
});
