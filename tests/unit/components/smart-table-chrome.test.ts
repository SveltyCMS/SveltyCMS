/**
 * @file tests/unit/components/smart-table-chrome.test.ts
 * @description Unit tests for the shared smart-table CSS token module.
 *
 * These tokens keep entry-list, media gallery, user admin, and access-management
 * tables visually consistent. The test pins the layout-relevant contract so a
 * one-off class string cannot silently drift back in.
 */

import { describe, expect, it } from "vitest";
import {
  pinCellClass,
  SMART_TABLE,
  SMART_TABLE_COLUMN_MANAGER,
  SMART_TABLE_PAGINATION_BAR,
  SMART_TABLE_ROW_HOVER,
  SMART_TABLE_ROW_SELECTED,
  SMART_TABLE_SCROLL,
  SMART_TABLE_SHELL,
  SMART_TABLE_STATE_BODY,
  SMART_TABLE_TD,
  SMART_TABLE_TH,
  SMART_TABLE_THEAD,
  SMART_TABLE_TOOLBAR,
} from "@components/ui/smart-table/chrome";

describe("smart-table chrome tokens", () => {
  it("keeps the scroll container and shell flex-friendly", () => {
    expect(SMART_TABLE_SCROLL).toContain("overflow-auto");
    expect(SMART_TABLE_SHELL).toContain("flex");
    expect(SMART_TABLE_SHELL).toContain("flex-col");
  });

  it("defines sticky pagination and column-manager strips", () => {
    expect(SMART_TABLE_PAGINATION_BAR).toContain("sticky");
    expect(SMART_TABLE_PAGINATION_BAR).toContain("bottom-0");
    expect(SMART_TABLE_COLUMN_MANAGER).toContain("border-b");
    expect(SMART_TABLE_COLUMN_MANAGER).toContain("justify-center");
  });

  it("uses logical RTL-safe borders on header and body cells", () => {
    for (const token of [SMART_TABLE_TH, SMART_TABLE_TD]) {
      expect(token).toContain("border-e");
    }
  });

  it("pinCellClass returns start/end tokens and an empty string otherwise", () => {
    expect(pinCellClass("start")).toContain("inset-s-0");
    expect(pinCellClass("end")).toContain("end-0");
    expect(pinCellClass(false)).toBe("");
    expect(pinCellClass(null)).toBe("");
    expect(pinCellClass(undefined)).toBe("");
  });

  it("keeps selected and hover row styling distinct", () => {
    expect(SMART_TABLE_ROW_SELECTED).not.toBe(SMART_TABLE_ROW_HOVER);
    expect(SMART_TABLE_ROW_HOVER).toContain("hover:");
  });

  it("defines the base table, thead, toolbar, and empty-state tokens", () => {
    expect(SMART_TABLE).toContain("border-collapse");
    expect(SMART_TABLE_THEAD).toContain("sticky");
    expect(SMART_TABLE_TOOLBAR).toContain("flex");
    expect(SMART_TABLE_STATE_BODY).toContain("py-16");
  });
});
