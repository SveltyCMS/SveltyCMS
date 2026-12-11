/**
 * @file tests/unit/media/media-folder-delete.test.ts
 * @description MEDIA-10 — deleting a parent folder must not orphan its contents.
 *
 * The virtual-folder DELETE endpoint removed only the folder row. Its child
 * folders (parentId dangling) and files (folderId dangling) disappeared from
 * the tree while still existing. The decision is pure and testable here.
 */

import { describe, expect, it } from "vitest";
import { folderDeletionBlocker } from "@utils/media/folder-tree";

describe("folderDeletionBlocker", () => {
  it("allows an empty folder", () => {
    expect(folderDeletionBlocker({ childFolderCount: 0, fileCount: 0 })).toBeNull();
  });

  it("refuses a folder that still has subfolders", () => {
    expect(folderDeletionBlocker({ childFolderCount: 2, fileCount: 0 })).toMatch(/2 subfolders?/);
  });

  it("refuses a folder that still has files", () => {
    expect(folderDeletionBlocker({ childFolderCount: 0, fileCount: 3 })).toMatch(/3 files?/);
  });

  it("names both blockers when the folder has children and files", () => {
    const message = folderDeletionBlocker({ childFolderCount: 1, fileCount: 1 });
    expect(message).toMatch(/1 subfolder/);
    expect(message).toMatch(/1 file/);
  });
});
