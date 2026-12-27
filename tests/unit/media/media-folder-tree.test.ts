/**
 * @file tests/unit/media/media-folder-tree.test.ts
 * @description Virtual-folder validation, deletion blockers, and move cycle guards.
 *
 * Features:
 * - media-folder-validation: merged suite preserved verbatim under its stem describe
 * - folder-tree-cycle: merged suite preserved verbatim under its stem describe
 */

import { describe, expect, it } from "vitest";
import { validateMediaFolder } from "@utils/media/media-utils";
import {
  folderDeletionBlocker,
  buildFolderParentMap,
  folderMoveCreatesCycle,
} from "@utils/media/folder-tree";

describe("media-folder-validation", () => {
  function accepted(value: string): string {
    const result = validateMediaFolder(value);
    expect(result.ok, `expected "${value}" to be accepted`).toBe(true);
    return result.ok ? result.folder : "";
  }

  function rejected(value: string): void {
    expect(validateMediaFolder(value).ok, `expected "${value}" to be rejected`).toBe(false);
  }

  describe("validateMediaFolder", () => {
    it("accepts the id and path shapes the upload lanes send", () => {
      expect(accepted("global")).toBe("global");
      expect(accepted("0192f3a0-7c1e-7d4b-9b7a-2f6c1d9e8a10")).toBe(
        "0192f3a0-7c1e-7d4b-9b7a-2f6c1d9e8a10",
      );
      expect(accepted("collections/posts")).toBe("collections/posts");
      expect(accepted("images/2026/Q4")).toBe("images/2026/Q4");
    });

    it("keeps localized folder names", () => {
      expect(accepted("Ordner/Überblick")).toBe("Ordner/Überblick");
      expect(accepted("документы/2026")).toBe("документы/2026");
      expect(accepted("مجلد/صور")).toBe("مجلد/صور");
    });

    it("trims surrounding whitespace", () => {
      expect(accepted("  collections/posts  ")).toBe("collections/posts");
    });

    it("rejects empty and whitespace-only values", () => {
      rejected("");
      rejected("   ");
      rejected("\t");
    });

    it("rejects traversal and relative segments", () => {
      rejected("../etc");
      rejected("a/../b");
      rejected("./x");
      rejected("a/./b");
      rejected("a/..");
    });

    it("rejects absolute paths and empty segments", () => {
      rejected("/etc");
      rejected("trailing/");
      rejected("a//b");
    });

    it("rejects drive, scheme and Windows-illegal characters", () => {
      rejected("C:evil");
      rejected("\\\\server\\share");
      rejected("a\\b");
      rejected("a?b");
      rejected('a"b');
      rejected("a|b");
      rejected("a*b");
      rejected("a<b");
    });

    it("rejects control and zero-width characters", () => {
      rejected("a\u0000b");
      rejected("a\u0007b");
      rejected("a\u200bb");
      rejected("a\u2028b");
    });

    it("caps the value length", () => {
      expect(accepted("a".repeat(255))).toHaveLength(255);
      rejected("a".repeat(256));
    });
  });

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
});

describe("folder-tree-cycle", () => {
  describe("folder-tree - move cycle guard", () => {
    const folders = [
      { _id: "root", parentId: null },
      { _id: "a", parentId: "root" },
      { _id: "b", parentId: "a" },
      { _id: "c", parentId: "b" },
      { _id: "sibling", parentId: "root" },
    ];
    const parentById = buildFolderParentMap(folders);

    it("builds a normalized id to parent map", () => {
      expect(parentById.get("root")).toBeNull();
      expect(parentById.get("b")).toBe("a");
    });

    it("rejects moving a folder into itself", () => {
      expect(folderMoveCreatesCycle(parentById, "a", "a")).toBe(true);
    });

    it("rejects moving a folder under one of its descendants", () => {
      expect(folderMoveCreatesCycle(parentById, "a", "c")).toBe(true);
      expect(folderMoveCreatesCycle(parentById, "b", "c")).toBe(true);
    });

    it("allows moving under a sibling or to the root", () => {
      expect(folderMoveCreatesCycle(parentById, "a", "sibling")).toBe(false);
      expect(folderMoveCreatesCycle(parentById, "c", "root")).toBe(false);
      expect(folderMoveCreatesCycle(parentById, "a", null)).toBe(false);
    });

    it("terminates on a pre-existing corrupt cycle", () => {
      const corrupt = new Map<string, string | null>([
        ["a", "b"],
        ["b", "a"],
      ]);
      expect(folderMoveCreatesCycle(corrupt, "other", "a")).toBe(false);
    });
  });
});
