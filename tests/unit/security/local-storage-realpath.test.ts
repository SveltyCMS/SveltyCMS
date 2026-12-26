/**
 * @file tests/unit/security/local-storage-realpath.test.ts
 * @description Coverage for the `realpath()` containment guard in `LocalStorageAdapter`:
 * successful download/unlink/rm operations, ENOENT handling, and propagation of
 * non-ENOENT filesystem errors from the media root or target path.
 *
 * Features:
 * - download() reads a contained file through its resolved real path
 * - download() throws a synthesized ENOENT error for a missing contained file
 * - remove() and removeDirectory() delete contained paths
 * - non-ENOENT realpath errors propagate instead of being swallowed
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const realpathState = vi.hoisted(() => ({
  actual: null as null | ((p: string) => Promise<string>),
  mock: vi.fn<(p: string) => Promise<string>>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  realpathState.actual = actual.realpath;
  realpathState.mock.mockImplementation((p) => actual.realpath(p));
  return {
    ...actual,
    default: { ...actual, realpath: realpathState.mock },
    realpath: realpathState.mock,
  };
});

import { LocalStorageAdapter } from "@src/utils/media/storage-adapters";

const TEMP_ROOT = await mkdtemp(path.join(os.tmpdir(), "svelty-local-realpath-"));
const MEDIA_ROOT = path.join(TEMP_ROOT, "media");
const PREVIOUS_MEDIA_FOLDER = process.env.MEDIA_FOLDER;

function fileSystemError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

beforeAll(async () => {
  process.env.MEDIA_FOLDER = MEDIA_ROOT;
  await mkdir(MEDIA_ROOT, { recursive: true });
  await writeFile(path.join(MEDIA_ROOT, "keep.txt"), "keep-data");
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

describe("LocalStorageAdapter realpath containment", () => {
  const adapter = new LocalStorageAdapter();

  it("downloads a contained file through its resolved real path", async () => {
    const bytes = await adapter.download("keep.txt");

    expect(bytes.toString("utf-8")).toBe("keep-data");
    expect(realpathState.mock).toHaveBeenCalledWith(MEDIA_ROOT);
    expect(realpathState.mock).toHaveBeenCalledWith(path.join(MEDIA_ROOT, "keep.txt"));
  });

  it("throws an ENOENT error when downloading a missing contained file", async () => {
    await expect(adapter.download("missing.txt")).rejects.toMatchObject({
      code: "ENOENT",
      message: expect.stringContaining("ENOENT"),
    });
  });

  it("removes a contained file and a contained directory", async () => {
    const fileToUnlink = path.join(MEDIA_ROOT, "unlink-me.txt");
    await writeFile(fileToUnlink, "bye");
    await adapter.remove("unlink-me.txt");
    await expect(readFile(fileToUnlink, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });

    const directoryToRemove = path.join(MEDIA_ROOT, "remove-dir");
    await mkdir(directoryToRemove, { recursive: true });
    await writeFile(path.join(directoryToRemove, "nested.txt"), "nested");
    await adapter.removeDirectory("remove-dir");
    await expect(
      readFile(path.join(directoryToRemove, "nested.txt"), "utf-8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("propagates non-ENOENT realpath errors for the media root", async () => {
    realpathState.mock.mockImplementation(async (p) => {
      if (path.resolve(p) === path.resolve(MEDIA_ROOT)) {
        throw fileSystemError("root denied", "EACCES");
      }
      return realpathState.actual!(p);
    });

    await expect(adapter.download("keep.txt")).rejects.toThrow(/root denied/);
  });

  it("treats an ENOENT media root as a missing target", async () => {
    realpathState.mock.mockImplementation(async (p) => {
      if (path.resolve(p) === path.resolve(MEDIA_ROOT)) {
        throw fileSystemError("root missing", "ENOENT");
      }
      return realpathState.actual!(p);
    });

    await expect(adapter.download("keep.txt")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("propagates non-ENOENT realpath errors for the target path", async () => {
    realpathState.mock.mockImplementation(async (p) => {
      if (p.endsWith("keep.txt")) {
        throw fileSystemError("target denied", "EACCES");
      }
      return realpathState.actual!(p);
    });

    await expect(adapter.download("keep.txt")).rejects.toThrow(/target denied/);
  });
});
