/**
 * @file src/utils/archive.server.ts
 * @description
 * Runtime-agnostic ZIP archive creation and extraction helper.
 *
 * Uses Bun v1.5.0's native `Bun.Archive` API when running on Bun for fast
 * native ZIP encoding/decoding, and falls back to a portable `node:zlib`
 * (raw DEFLATE + CRC-32) implementation on Node.js.
 *
 * ### Features:
 * - Zero-dependency ZIP creation (`createZipArchive`) and extraction (`extractZipArchive`)
 * - Native `Bun.Archive` acceleration on Bun v1.5.0+ with automatic Node.js fallback
 * - Fail-closed path-traversal protection (`..`, leading `/`, `\`, drive letters, null bytes)
 * - Central Directory pre-validation before decompression (prevents silent normalization and zip bombs)
 * - Entry count and total uncompressed size caps
 * - CRC-32 integrity verification on extraction
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Allowed payload types for an archive entry. */
export type ArchiveEntryInput = string | Uint8Array;

/** Options for {@link createZipArchive}. */
export interface CreateZipArchiveOptions {
  /**
   * Prefer Bun v1.5.0's native `Bun.Archive` when available (default: `true`).
   * Set to `false` to force the portable `node:zlib` implementation.
   */
  preferNative?: boolean;
}

/** Options for {@link extractZipArchive}. */
export interface ExtractZipArchiveOptions {
  /**
   * Prefer Bun v1.5.0's native `Bun.Archive` when available (default: `true`).
   * Set to `false` to force the portable `node:zlib` implementation.
   */
  preferNative?: boolean;
  /** Maximum number of archive entries allowed (default: 10,000). */
  maxEntries?: number;
  /** Maximum total uncompressed bytes allowed across all entries (default: 256 MiB). */
  maxTotalUncompressedBytes?: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MiB

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_VERSION_20 = 20;
const ZIP_MAX_COMMENT_LENGTH = 65_535;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

// ---------------------------------------------------------------------------
// Bun.Archive Runtime Detection (zero compile-time Bun dependency)
// ---------------------------------------------------------------------------

interface BunArchiveFile {
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface BunArchiveInstance {
  bytes(): Promise<Uint8Array>;
  files(): Promise<Map<string, BunArchiveFile>>;
}

interface BunArchiveConstructor {
  new (
    entries: Record<string, ArchiveEntryInput>,
    options?: { format?: "zip" | "tar" },
  ): BunArchiveInstance;
  new (data: Uint8Array | ArrayBuffer): BunArchiveInstance;
}

function getBunArchiveCtor(): BunArchiveConstructor | null {
  const bunGlobal = (globalThis as { Bun?: { Archive?: unknown } }).Bun;
  return typeof bunGlobal?.Archive === "function"
    ? (bunGlobal.Archive as BunArchiveConstructor)
    : null;
}

// ---------------------------------------------------------------------------
// IEEE 802.3 CRC-32 (portable across all Node/Bun versions)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Path-Traversal Protection
// ---------------------------------------------------------------------------

/**
 * Validates that an archive entry path is strictly relative and free of
 * traversal sequences, absolute prefixes, drive letters, backslashes, or null bytes.
 */
function assertSafeArchiveEntryPath(rawPath: string, allowTrailingSlash: boolean): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("Unsafe archive entry path: path must be a non-empty string.");
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Unsafe archive entry path "${rawPath}": null bytes are not allowed.`);
  }
  if (rawPath.includes("\\")) {
    throw new Error(`Unsafe archive entry path "${rawPath}": backslashes are not allowed.`);
  }
  if (rawPath.startsWith("/")) {
    throw new Error(`Unsafe archive entry path "${rawPath}": absolute paths are not allowed.`);
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw new Error(
      `Unsafe archive entry path "${rawPath}": Windows drive prefixes are not allowed.`,
    );
  }

  const trimmed = allowTrailingSlash && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (trimmed.length === 0) {
    throw new Error(`Unsafe archive entry path "${rawPath}": path cannot be empty.`);
  }

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Unsafe archive entry path "${rawPath}": invalid path segment "${segment}".`);
    }
  }

  return rawPath;
}

// ---------------------------------------------------------------------------
// Central Directory Pre-Validation & Parsing
// ---------------------------------------------------------------------------

interface CentralDirectoryEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, bytes.length - 22 - ZIP_MAX_COMMENT_LENGTH);
  for (let offset = bytes.length - 22; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) === ZIP_EOCD_SIG) {
      const commentLen = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLen === bytes.length) {
        return offset;
      }
    }
  }
  return -1;
}

/**
 * Parses and validates the ZIP Central Directory before any decompression runs.
 *
 * This guarantees identical fail-closed path-traversal rejection and size/entry
 * caps on BOTH Bun (`Bun.Archive` silently strips leading `../` and `/`) and
 * the Node.js fallback.
 */
function parseAndValidateCentralDirectory(
  bytes: Uint8Array,
  maxEntries: number,
  maxTotalUncompressedBytes: number,
): CentralDirectoryEntry[] {
  if (bytes.length < 22) {
    throw new Error("Invalid ZIP archive: input is smaller than the minimum EOCD size.");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory record not found.");
  }

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${entryCount} > ${maxEntries}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid ZIP archive: Central Directory extends past EOCD.");
  }

  const entries: CentralDirectoryEntry[] = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: truncated Central Directory header.");
    }
    if (view.getUint32(cursor, true) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new Error("Invalid ZIP archive: bad Central Directory header signature.");
    }

    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    const nextCursor = nameEnd + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: truncated Central Directory entry metadata.");
    }

    const name = textDecoder.decode(bytes.subarray(nameStart, nameEnd));
    assertSafeArchiveEntryPath(name, true);

    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new Error(`Unsupported ZIP compression method ${method} for entry "${name}".`);
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new Error(
        `ZIP archive exceeds maximum uncompressed size limit (${totalUncompressed} > ${maxTotalUncompressedBytes} bytes).`,
      );
    }

    entries.push({
      name,
      method,
      crc32: expectedCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = nextCursor;
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Portable Node.js ZIP Writer & Reader
// ---------------------------------------------------------------------------

function toUint8Array(value: ArchiveEntryInput): Uint8Array {
  return typeof value === "string" ? textEncoder.encode(value) : value;
}

function createZipWithNodeZlib(entries: Record<string, ArchiveEntryInput>): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  let entryCount = 0;

  for (const [name, rawValue] of Object.entries(entries)) {
    const nameBytes = textEncoder.encode(name);
    const rawBytes = toUint8Array(rawValue);
    const checksum = crc32(rawBytes);

    let method = ZIP_METHOD_STORE;
    let payload: Uint8Array = rawBytes;
    if (rawBytes.byteLength > 0) {
      const deflated = deflateRawSync(rawBytes);
      if (deflated.byteLength < rawBytes.byteLength) {
        method = ZIP_METHOD_DEFLATE;
        payload = new Uint8Array(deflated.buffer, deflated.byteOffset, deflated.byteLength);
      }
    }

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, ZIP_LOCAL_FILE_HEADER_SIG, true);
    lv.setUint16(4, ZIP_VERSION_20, true);
    lv.setUint16(6, ZIP_UTF8_FLAG, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0, true); // mod date
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, rawBytes.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true); // extra length
    localHeader.set(nameBytes, 30);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, ZIP_CENTRAL_DIR_HEADER_SIG, true);
    cv.setUint16(4, ZIP_VERSION_20, true); // version made by
    cv.setUint16(6, ZIP_VERSION_20, true); // version needed
    cv.setUint16(8, ZIP_UTF8_FLAG, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true); // mod time
    cv.setUint16(14, 0, true); // mod date
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, rawBytes.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true); // extra length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk number start
    cv.setUint16(36, 0, true); // internal file attrs
    cv.setUint32(38, 0, true); // external file attrs
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    offset += localHeader.byteLength + payload.byteLength;
    entryCount += 1;
  }

  let centralSize = 0;
  for (const part of centralParts) {
    centralSize += part.byteLength;
  }

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, ZIP_EOCD_SIG, true);
  ev.setUint16(4, 0, true); // disk number
  ev.setUint16(6, 0, true); // disk with CD
  ev.setUint16(8, entryCount, true);
  ev.setUint16(10, entryCount, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true); // comment length

  const totalLength = offset + centralSize + eocd.byteLength;
  const output = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of localParts) {
    output.set(part, pos);
    pos += part.byteLength;
  }
  for (const part of centralParts) {
    output.set(part, pos);
    pos += part.byteLength;
  }
  output.set(eocd, pos);

  return output;
}

function extractZipWithNodeZlib(
  bytes: Uint8Array,
  cdEntries: CentralDirectoryEntry[],
  maxTotalUncompressedBytes: number,
): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = new Map<string, Uint8Array>();
  let actualUncompressedTotal = 0;

  for (const entry of cdEntries) {
    if (entry.name.endsWith("/")) {
      continue;
    }

    const lhOffset = entry.localHeaderOffset;
    if (lhOffset + 30 > bytes.length) {
      throw new Error(`Invalid ZIP archive: local header out of bounds for "${entry.name}".`);
    }
    if (view.getUint32(lhOffset, true) !== ZIP_LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP archive: bad local header signature for "${entry.name}".`);
    }

    const localNameLen = view.getUint16(lhOffset + 26, true);
    const localExtraLen = view.getUint16(lhOffset + 28, true);
    const dataStart = lhOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.length) {
      throw new Error(`Invalid ZIP archive: compressed data truncated for "${entry.name}".`);
    }

    const compressed = bytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (entry.method === ZIP_METHOD_STORE) {
      data = compressed.slice();
    } else {
      const inflated = inflateRawSync(compressed, {
        maxOutputLength: maxTotalUncompressedBytes - actualUncompressedTotal,
      });
      data = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    }

    if (data.byteLength !== entry.uncompressedSize) {
      throw new Error(
        `Corrupt ZIP archive: uncompressed size mismatch for "${entry.name}" (${data.byteLength} !== ${entry.uncompressedSize}).`,
      );
    }

    const actualCrc = crc32(data);
    if (actualCrc !== entry.crc32) {
      throw new Error(
        `Corrupt ZIP archive: CRC-32 mismatch for "${entry.name}" (0x${actualCrc.toString(16)} !== 0x${entry.crc32.toString(16)}).`,
      );
    }

    actualUncompressedTotal += data.byteLength;
    if (actualUncompressedTotal > maxTotalUncompressedBytes) {
      throw new Error(
        `ZIP archive exceeds maximum uncompressed size limit (${actualUncompressedTotal} > ${maxTotalUncompressedBytes} bytes).`,
      );
    }

    result.set(entry.name, data);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Creates a ZIP archive from a map of relative entry paths to string or binary contents.
 *
 * Uses Bun v1.5.0's native `Bun.Archive` when available and falls back to a
 * portable `node:zlib` ZIP writer on Node.js. Rejects unsafe paths (`..`,
 * leading `/`, `\`, drive letters, null bytes) on all runtimes.
 */
export async function createZipArchive(
  entries: Record<string, ArchiveEntryInput>,
  options: CreateZipArchiveOptions = {},
): Promise<Uint8Array> {
  const validatedEntries: Record<string, ArchiveEntryInput> = {};
  for (const [entryPath, content] of Object.entries(entries)) {
    const safePath = assertSafeArchiveEntryPath(entryPath, false);
    validatedEntries[safePath] = content;
  }

  const preferNative = options.preferNative ?? true;
  const BunArchive = preferNative ? getBunArchiveCtor() : null;
  if (BunArchive) {
    const archive = new BunArchive(validatedEntries, { format: "zip" });
    return archive.bytes();
  }

  return createZipWithNodeZlib(validatedEntries);
}

/**
 * Extracts a ZIP archive into a map of validated relative entry paths to bytes.
 *
 * Pre-validates the Central Directory before decompression so path-traversal
 * attempts (`..`, leading `/`, `\`, drive letters, null bytes) and zip-bomb
 * limits fail closed identically on both Bun (`Bun.Archive`) and Node.js.
 */
export async function extractZipArchive(
  archiveBytes: Uint8Array,
  options: ExtractZipArchiveOptions = {},
): Promise<Map<string, Uint8Array>> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxTotalUncompressedBytes =
    options.maxTotalUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;

  const cdEntries = parseAndValidateCentralDirectory(
    archiveBytes,
    maxEntries,
    maxTotalUncompressedBytes,
  );
  if (cdEntries.length === 0) {
    return new Map();
  }

  const preferNative = options.preferNative ?? true;
  const BunArchive = preferNative ? getBunArchiveCtor() : null;
  if (BunArchive) {
    const archive = new BunArchive(archiveBytes);
    const files = await archive.files();
    const result = new Map<string, Uint8Array>();
    let totalBytes = 0;

    for (const [name, file] of files) {
      assertSafeArchiveEntryPath(name, true);
      if (name.endsWith("/")) continue;

      const bytes = new Uint8Array(await file.arrayBuffer());
      totalBytes += bytes.byteLength;
      if (totalBytes > maxTotalUncompressedBytes) {
        throw new Error(
          `ZIP archive exceeds maximum uncompressed size limit (${totalBytes} > ${maxTotalUncompressedBytes} bytes).`,
        );
      }
      result.set(name, bytes);
    }

    return result;
  }

  return extractZipWithNodeZlib(archiveBytes, cdEntries, maxTotalUncompressedBytes);
}
