/**
 * @file tests/unit/security/media-streaming-svg-guard.test.ts
 * @description Streaming (>5 MB) upload guards reject SVG markup found anywhere in the
 * 2048-byte sniff window via `hasSvgMarkupInHead`, even when the declared MIME and
 * leading bytes claim another type (comment/whitespace-padded SVG polyglots).
 *
 * Features:
 * - MediaService.saveMedia large-file streaming branch rejects HTML-wrapped SVG polyglot
 * - executeUploadNewVersion large-file streaming branch rejects the same polyglot
 * - Zero real storage/DB writes (rejection happens before any I/O)
 */

import { describe, expect, it, vi } from "vitest";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";

// Avoid heavy storage/sharp side effects; the guard throws before either is used.
vi.mock("@src/utils/media/media-storage.server", () => ({
  fileExists: vi.fn(async () => true),
  getFile: vi.fn(),
  saveFile: vi.fn(),
  saveResizedImages: vi.fn(async () => ({})),
  buildDocumentPreview: vi.fn(async () => ({ metadata: {}, thumbnails: {} })),
}));

vi.mock("@src/services/media/image-processor", () => ({
  processImageWithPresets: vi.fn(async () => []),
}));

import { MediaService } from "@src/utils/media/media-service.server";
import {
  executeUploadNewVersion,
  type VersioningContext,
} from "@src/utils/media/media-versioning.server";

const FIVE_MB = 5 * 1024 * 1024;
const PADDING = " ".repeat(400);
// Sniffs as HTML (leading doctype) yet contains `<svg` in the 2048-byte window.
const HTML_WRAPPED_SVG_POLYGLOT = Buffer.from(
  `<!DOCTYPE html><html><body>${PADDING}<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg></body></html>`,
  "utf-8",
);

function makeLargeFile(name: string, type: string, header: Buffer) {
  return {
    name,
    type,
    size: FIVE_MB + 1024,
    slice(start: number, end?: number) {
      const bytes = header.subarray(start, end ?? header.length);
      return {
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    },
    stream: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
  };
}

function makeMockDb() {
  return {
    media: {
      files: {
        getByHash: vi.fn(async () => ({ success: true, data: null })),
        upload: vi.fn(async () => ({ success: true, data: { _id: "media-1" } })),
      },
    },
    crud: {
      findOne: vi.fn(async () => ({
        success: true,
        data: { _id: "media-1", filename: "polyglot.png", metadata: {} },
      })),
      update: vi.fn(async () => ({ success: true })),
    },
    registerHook: undefined,
  } as unknown as IDBAdapter;
}

function makeVersioningContext(): VersioningContext {
  return {
    db: makeMockDb(),
    updateMedia: vi.fn(async () => undefined),
    enrichMediaWithUrl: vi.fn((item: Record<string, unknown>) => item),
    ensureOriginalOnDisk: vi.fn(async () => "tenant/hash/original/polyglot.png"),
    buildDerivativeSet: vi.fn(async () => ({ metadata: {}, thumbnails: {} })),
    generateVariantsForStreamedFile: vi.fn(),
    mapFileSystemError: vi.fn(),
  };
}

describe("streaming >5 MB upload SVG polyglot guard", () => {
  it("MediaService.saveMedia rejects an HTML-wrapped SVG polyglot on the streaming path", async () => {
    const db = makeMockDb();
    const service = new MediaService(db);
    const file = makeLargeFile("polyglot.png", "image/png", HTML_WRAPPED_SVG_POLYGLOT);

    const result = await service.saveMedia(
      file,
      "user-1",
      "public",
      "tenant-a" as DatabaseId,
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(result.success).toBe(false);
    expect((result as { success: false; message: string }).message).toMatch(
      /SVG content cannot use the streaming upload path/,
    );
    expect(db.media.files.upload).not.toHaveBeenCalled();
  });

  it("executeUploadNewVersion rejects an HTML-wrapped SVG polyglot on the streaming path", async () => {
    const ctx = makeVersioningContext();
    const file = makeLargeFile("polyglot.png", "image/png", HTML_WRAPPED_SVG_POLYGLOT);

    const result = await executeUploadNewVersion(
      ctx,
      "media-1",
      file,
      "user-1",
      "tenant-a" as DatabaseId,
    );

    expect(result.success).toBe(false);
    expect((result as { success: false; message: string }).message).toMatch(
      /SVG content cannot use the streaming upload path/,
    );
    expect(ctx.updateMedia).not.toHaveBeenCalled();
    expect(ctx.ensureOriginalOnDisk).not.toHaveBeenCalled();
  });
});
