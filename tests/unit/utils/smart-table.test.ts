/**
 * @file tests/unit/utils/smart-table.test.ts
 * @description Unit tests for Smart Table layout prefs and saved views.
 *
 * Features:
 * - Density validation and column merge from layout prefs
 * - Saved views CRUD with a localStorage memory polyfill
 */

import { describe, expect, it, beforeEach } from "vitest";
import { mergeLayoutIntoColumns, isValidDensity } from "@components/ui/smart-table/layout-prefs";
import {
  deleteSavedView,
  listSavedViews,
  renameSavedView,
  saveView,
} from "@utils/smart-table-saved-views";

describe("smart-table-layout-prefs", () => {
  describe("smart-table layout-prefs", () => {
    it("validates density values", () => {
      expect(isValidDensity("compact")).toBe(true);
      expect(isValidDensity("spacious")).toBe(false);
    });

    it("applies visibility and column order from prefs", () => {
      const cols = [
        { key: "a", label: "A", visible: true },
        { key: "b", label: "B", visible: true },
        { key: "c", label: "C", visible: true },
      ];
      const merged = mergeLayoutIntoColumns(cols, {
        columnOrder: ["c", "a", "b"],
        visibility: { b: false },
      });
      expect(merged.map((c) => c.key)).toEqual(["c", "a", "b"]);
      expect(merged.find((c) => c.key === "b")?.visible).toBe(false);
      expect(merged.find((c) => c.key === "a")?.visible).toBe(true);
    });

    it("returns columns unchanged when prefs null", () => {
      const cols = [{ key: "x", visible: true }];
      expect(mergeLayoutIntoColumns(cols, null)).toEqual(cols);
    });
  });
});

describe("smart-table-saved-views", () => {
  const store = new Map<string, string>();

  const memoryStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  };

  // Works under both Vitest and Bun (vi.stubGlobal is Vitest-only)
  Object.defineProperty(globalThis, "localStorage", {
    value: memoryStorage,
    writable: true,
    configurable: true,
  });

  describe("smart-table-saved-views", () => {
    beforeEach(() => {
      store.clear();
    });

    it("creates, lists, renames, and deletes views", () => {
      const v = saveView("col_posts", {
        name: "Published",
        filters: { status: { contains: "publish" } },
        sort: { sortedBy: "updatedAt", isSorted: -1 },
      });
      expect(v.id).toBeTruthy();
      expect(listSavedViews("col_posts")).toHaveLength(1);

      const renamed = renameSavedView("col_posts", v.id, "Live");
      expect(renamed?.name).toBe("Live");

      expect(deleteSavedView("col_posts", v.id)).toBe(true);
      expect(listSavedViews("col_posts")).toHaveLength(0);
    });
  });
});
