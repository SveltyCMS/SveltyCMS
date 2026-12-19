/**
 * @file tests/unit/utils/archive.server.test.ts
 * @description
 * Unit tests for runtime-agnostic ZIP archive creation and extraction in
 * `src/utils/archive.server.ts`, plus `ContentPackageService.packPackage` /
 * `unpackPackage` round-trip verification.
 *
 * ### Features:
 * - Round-trip creation/extraction for text, UTF-8, empty, nested, and binary entries
 * - Bun v1.5.0 native `Bun.Archive` ↔ Node `node:zlib` cross-runtime parity
 * - Fail-closed path-traversal rejection (`..`, leading `/`, `\`, drive letters, null bytes)
 * - CRC-32 tamper detection and entry/size budget enforcement
 * - ContentPackage ZIP serialization round-trip
 */

import { describe, expect, it } from "vitest";
import { createZipArchive, extractZipArchive } from "@utils/archive.server";
import {
  contentPackageService,
  type ContentPackage,
} from "@src/services/core/content-package-service";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * IEEE 802.3 CRC-32 helper used only to craft raw malicious ZIP fixtures
 * (bypassing `createZipArchive` path validation) so `extractZipArchive`
 * traversal and corruption checks are exercised against valid-CRC archives.
 */
function testCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Craft a minimal valid STORE ZIP containing a single arbitrary entry name. */
function craftRawZipWithEntry(entryName: string, content: string, corruptCrc = false): Uint8Array {
  const nameBytes = textEncoder.encode(entryName);
  const contentBytes = textEncoder.encode(content);
  const crc = corruptCrc ? (testCrc32(contentBytes) ^ 0xdeadbeef) >>> 0 : testCrc32(contentBytes);

  const localHeader = new Uint8Array(30 + nameBytes.length + contentBytes.length);
  const lv = new DataView(localHeader.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(6, 0x0800, true);
  lv.setUint16(8, 0, true); // STORE
  lv.setUint32(14, crc, true);
  lv.setUint32(18, contentBytes.length, true);
  lv.setUint32(22, contentBytes.length, true);
  lv.setUint16(26, nameBytes.length, true);
  localHeader.set(nameBytes, 30);
  localHeader.set(contentBytes, 30 + nameBytes.length);

  const centralHeader = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(centralHeader.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(8, 0x0800, true);
  cv.setUint16(10, 0, true); // STORE
  cv.setUint32(16, crc, true);
  cv.setUint32(20, contentBytes.length, true);
  cv.setUint32(24, contentBytes.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, 0, true);
  centralHeader.set(nameBytes, 46);

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, centralHeader.length, true);
  ev.setUint32(16, localHeader.length, true);

  const out = new Uint8Array(localHeader.length + centralHeader.length + eocd.length);
  out.set(localHeader, 0);
  out.set(centralHeader, localHeader.length);
  out.set(eocd, localHeader.length + centralHeader.length);
  return out;
}

describe("archive.server (ZIP creation & extraction)", () => {
  const binaryPayload = Uint8Array.from({ length: 256 }, (_, i) => i);
  const sampleEntries: Record<string, string | Uint8Array> = {
    "manifest.json": JSON.stringify({ schemaVersion: 1, label: "SveltyCMS-Über-🚀" }, null, 2),
    "collections/articles.ndjson": Array.from({ length: 50 }, (_, i) =>
      JSON.stringify({ _id: `art_${i}`, title: `Article ${i}`, status: "publish" }),
    ).join("\n"),
    "empty.txt": "",
    "nested/dir/binary.bin": binaryPayload,
  };

  it("round-trips text, UTF-8, empty, nested, and binary entries on default path", async () => {
    const zipBytes = await createZipArchive(sampleEntries);
    expect(zipBytes.byteLength).toBeGreaterThan(22);
    // PK\x03\x04 local file header magic
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);
    expect(zipBytes[2]).toBe(0x03);
    expect(zipBytes[3]).toBe(0x04);

    const extracted = await extractZipArchive(zipBytes);
    expect(extracted.size).toBe(4);
    expect(textDecoder.decode(extracted.get("manifest.json"))).toBe(sampleEntries["manifest.json"]);
    expect(textDecoder.decode(extracted.get("collections/articles.ndjson"))).toBe(
      sampleEntries["collections/articles.ndjson"],
    );
    expect(extracted.get("empty.txt")?.byteLength).toBe(0);
    expect(extracted.get("nested/dir/binary.bin")).toEqual(binaryPayload);
  });

  it("round-trips an empty archive on both native and fallback paths", async () => {
    const nativeEmpty = await createZipArchive({}, { preferNative: true });
    const fallbackEmpty = await createZipArchive({}, { preferNative: false });

    expect((await extractZipArchive(nativeEmpty, { preferNative: true })).size).toBe(0);
    expect((await extractZipArchive(nativeEmpty, { preferNative: false })).size).toBe(0);
    expect((await extractZipArchive(fallbackEmpty, { preferNative: true })).size).toBe(0);
    expect((await extractZipArchive(fallbackEmpty, { preferNative: false })).size).toBe(0);
  });

  it("maintains full cross-runtime parity between Bun.Archive and Node node:zlib fallback", async () => {
    const nativeZip = await createZipArchive(sampleEntries, { preferNative: true });
    const fallbackZip = await createZipArchive(sampleEntries, { preferNative: false });

    // Extract Bun-created ZIP with Node fallback and Node-created ZIP with Bun native
    const fromNativeViaFallback = await extractZipArchive(nativeZip, { preferNative: false });
    const fromFallbackViaNative = await extractZipArchive(fallbackZip, { preferNative: true });

    expect([...fromNativeViaFallback.keys()].sort()).toEqual(Object.keys(sampleEntries).sort());
    expect([...fromFallbackViaNative.keys()].sort()).toEqual(Object.keys(sampleEntries).sort());

    for (const key of Object.keys(sampleEntries)) {
      expect(fromNativeViaFallback.get(key)).toEqual(fromFallbackViaNative.get(key));
    }
  });

  it("rejects path traversal and unsafe entry names on creation", async () => {
    const unsafePaths = [
      "",
      "../evil.txt",
      "collections/../../evil.txt",
      "/etc/passwd",
      "a\\b.txt",
      "C:evil.txt",
      "foo\0bar.txt",
      "./relative.txt",
      "a//double-slash.txt",
    ];

    for (const badPath of unsafePaths) {
      await expect(createZipArchive({ [badPath]: "x" }, { preferNative: true })).rejects.toThrow(
        /Unsafe archive entry path/,
      );
      await expect(createZipArchive({ [badPath]: "x" }, { preferNative: false })).rejects.toThrow(
        /Unsafe archive entry path/,
      );
    }
  });

  it("rejects path traversal in crafted ZIP archives on both native and fallback extractors", async () => {
    const maliciousPaths = [
      "../evil.txt",
      "a/../../escape.txt",
      "/etc/passwd",
      "nested\\backslash.txt",
      "C:windows.txt",
      "null\0byte.txt",
    ];

    for (const badPath of maliciousPaths) {
      const crafted = craftRawZipWithEntry(badPath, "payload");
      await expect(extractZipArchive(crafted, { preferNative: true })).rejects.toThrow(
        /Unsafe archive entry path/,
      );
      await expect(extractZipArchive(crafted, { preferNative: false })).rejects.toThrow(
        /Unsafe archive entry path/,
      );
    }
  });

  it("rejects corrupt CRC-32, invalid archives, and exceeded limits", async () => {
    const badCrcZip = craftRawZipWithEntry("safe.txt", "tampered", true);
    await expect(extractZipArchive(badCrcZip, { preferNative: true })).rejects.toThrow();
    await expect(extractZipArchive(badCrcZip, { preferNative: false })).rejects.toThrow(/CRC-32/);

    await expect(extractZipArchive(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(/Invalid ZIP/);

    const zipBytes = await createZipArchive(sampleEntries);
    await expect(extractZipArchive(zipBytes, { maxEntries: 2 })).rejects.toThrow(
      /maximum entry limit/,
    );
    await expect(extractZipArchive(zipBytes, { maxTotalUncompressedBytes: 32 })).rejects.toThrow(
      /maximum uncompressed size limit/,
    );
  });

  it("round-trips a ContentPackage via ContentPackageService.packPackage / unpackPackage", async () => {
    const pkg: ContentPackage = {
      manifest: {
        schemaVersion: 1,
        operationType: "content-export",
        cmsVersion: "0.0.7",
        adapter: "sqlite",
        tenantId: "tenant-a",
        createdAt: "2026-12-19T00:00:00.000Z",
        createdBy: "user-1",
        resources: { articles: 2 },
        checksums: { "manifest.json": "abc" },
      },
      collections: {
        articles: '{"_id":"1","title":"Hello"}\n{"_id":"2","title":"World"}',
      },
      relationMap: { "1": { author: "author-1" } },
      mediaMap: { "/media/hero.webp": { url: "/media/hero.webp", alt: "Hero" } },
      checksums: { "manifest.json": "abc" },
    };

    const archive = await contentPackageService.packPackage(pkg);
    const restored = await contentPackageService.unpackPackage(archive);

    expect(restored).toEqual(pkg);
  });
});
