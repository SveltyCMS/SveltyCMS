/**
 * @file tests/unit/security/bulk-archive-realpath.test.ts
 * @description Coverage for `createBulkArchive`'s `realpath()` containment checks:
 * successful archive of contained files, ENOENT skipping, and propagation of
 * non-ENOENT filesystem errors from the media root or an entry path.
 *
 * Features:
 * - valid contained file is archived via its resolved real path
 * - missing entry (ENOENT) is reported as blocked/skipped
 * - non-ENOENT target and root realpath errors propagate
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { StoredMedia } from "@src/utils/media/media-models";

const realpathState = vi.hoisted(() => ({
  actual: null as null | ((p: string) => Promise<string>),
  mock: vi.fn<(p: string) => Promise<string>>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  realpathState.actual = actual.realpath;
  realpathState.mock.mockImplementation((p) => actual.realpath(p));
  const actualDefault = (actual as unknown as { default?: typeof actual }).default ?? actual;
  return {
    ...actual,
    default: { ...actualDefault, realpath: realpathState.mock },
    realpath: realpathState.mock,
  };
});

import { createBulkArchive } from "@src/utils/media/sharing";

const TEMP_ROOT = await mkdtemp(path.join(os.tmpdir(), "svelty-bulk-realpath-"));
const MEDIA_ROOT = path.join(TEMP_ROOT, "media");
const PREVIOUS_MEDIA_FOLDER = process.env.MEDIA_FOLDER;
const outputDirs: string[] = [];

function fileSystemError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function storedMedia(relativePath: string, filename: string, size: number): StoredMedia {
  return {
    _id: "media-1",
    filename,
    originalFilename: filename,
    path: relativePath,
    size,
    hash: "abc123",
    mimeType: "image/jpeg",
    type: "image",
    url: `/files/${relativePath}`,
  } as unknown as StoredMedia;
}

async function makeOutputDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "svelty-bulk-out-"));
  outputDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  process.env.MEDIA_FOLDER = MEDIA_ROOT;
  await mkdir(path.join(MEDIA_ROOT, "tenant/ok/original"), { recursive: true });
  await writeFile(
    path.join(MEDIA_ROOT, "tenant/ok/original/photo.jpg"),
    Buffer.from("hello-archive"),
  );
});

afterAll(async () => {
  if (PREVIOUS_MEDIA_FOLDER === undefined) delete process.env.MEDIA_FOLDER;
  else process.env.MEDIA_FOLDER = PREVIOUS_MEDIA_FOLDER;
  await rm(TEMP_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  realpathState.mock.mockReset();
  realpathState.mock.mockImplementation((p) => realpathState.actual!(p));
});

afterEach(async () => {
  while (outputDirs.length > 0) {
    const dir = outputDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("createBulkArchive realpath containment", () => {
  it("archives a contained file via its resolved real path", async () => {
    const outputDir = await makeOutputDir();
    const bytes = Buffer.from("hello-archive");

    const archive = await createBulkArchive(
      [storedMedia("tenant/ok/original/photo.jpg", "photo.jpg", bytes.length)],
      outputDir,
    );

    expect(archive.size).toBeGreaterThan(0);
    expect(archive.skipped).toBe(0);
    expect(realpathState.mock).toHaveBeenCalledWith(MEDIA_ROOT);
    expect(realpathState.mock).toHaveBeenCalledWith(
      path.join(MEDIA_ROOT, "tenant/ok/original/photo.jpg"),
    );
  });

  it("skips a missing file whose realpath fails with ENOENT and reports it blocked", async () => {
    const outputDir = await makeOutputDir();

    await expect(
      createBulkArchive(
        [storedMedia("tenant/missing/original/gone.jpg", "gone.jpg", 10)],
        outputDir,
      ),
    ).rejects.toThrow(/No valid files to archive \(1 blocked\)/);
  });

  it("propagates non-ENOENT realpath errors for the target file", async () => {
    const outputDir = await makeOutputDir();
    realpathState.mock.mockImplementation(async (p) => {
      if (p.endsWith("boom.jpg")) {
        throw fileSystemError("target denied", "EACCES");
      }
      return realpathState.actual!(p);
    });

    await expect(
      createBulkArchive([storedMedia("tenant/err/original/boom.jpg", "boom.jpg", 10)], outputDir),
    ).rejects.toThrow(/target denied/);
  });

  it("propagates non-ENOENT realpath errors for the media root", async () => {
    const outputDir = await makeOutputDir();
    realpathState.mock.mockImplementation(async (p) => {
      if (path.resolve(p) === path.resolve(MEDIA_ROOT)) {
        throw fileSystemError("root denied", "EACCES");
      }
      return realpathState.actual!(p);
    });

    await expect(
      createBulkArchive([storedMedia("tenant/ok/original/photo.jpg", "photo.jpg", 13)], outputDir),
    ).rejects.toThrow(/root denied/);
  });

  it("treats an ENOENT media root as traversal blocked without throwing a fs error", async () => {
    const outputDir = await makeOutputDir();
    realpathState.mock.mockImplementation(async (p) => {
      if (path.resolve(p) === path.resolve(MEDIA_ROOT)) {
        throw fileSystemError("root missing", "ENOENT");
      }
      return realpathState.actual!(p);
    });

    await expect(
      createBulkArchive([storedMedia("tenant/ok/original/photo.jpg", "photo.jpg", 13)], outputDir),
    ).rejects.toThrow(/No valid files to archive \(1 blocked\)/);
  });
});
