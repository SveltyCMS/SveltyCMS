/**
 * @file tests/unit/databases/sql-wire-list-row.test.ts
 * @description API-09 regression guard: the canonical HTTP list-row projection.
 *
 * The unprojected wire list JSON is built from the `data` blob plus `_id`,
 * `status`, `slug` and the materialized field columns, so it never carries the
 * platform-managed system columns. The ORM fallback (`findMany` → row flattener)
 * returns every physical column. `projectListRow` converges both paths on one
 * key set before the shared HTTP trim, so a single request never has two row
 * shapes depending on which internal path answered it.
 */

import { describe, expect, it } from "vitest";
import { projectListRow } from "@src/databases/core/sql-wire-stream";

const SYSTEM_COLUMNS = [
  "tenantId",
  "createdAt",
  "updatedAt",
  "isDeleted",
  "deletedAt",
  "deletedBy",
  "collection",
  "locale",
  "publishedAt",
] as const;

/** A row shaped like the ORM fallback: every physical column plus content. */
function fallbackRow(): Record<string, unknown> {
  const row: Record<string, unknown> = {
    _id: "20000000-0000-7000-8000-000000000001",
    status: "published",
    slug: "probe-split-1",
    title: "Probe article",
    content: "Lorem ipsum",
    count: 10,
  };
  for (const column of SYSTEM_COLUMNS) {
    row[column] = column === "isDeleted" ? false : `${column}-value`;
  }
  return row;
}

describe("projectListRow (API-09)", () => {
  it("drops every platform-managed system column", () => {
    const projected = projectListRow(fallbackRow());
    for (const column of SYSTEM_COLUMNS) {
      expect(column in projected).toBe(false);
    }
  });

  it("keeps identity, publication control and content", () => {
    const projected = projectListRow(fallbackRow());
    expect(projected).toEqual({
      _id: "20000000-0000-7000-8000-000000000001",
      status: "published",
      slug: "probe-split-1",
      title: "Probe article",
      content: "Lorem ipsum",
      count: 10,
    });
  });

  it("returns the input reference unchanged when no system column is present", () => {
    const clean = { _id: "1", status: "draft", slug: "a", title: "A" };
    expect(projectListRow(clean)).toBe(clean);
  });

  it("never mutates the caller's row (the SDK cache / L2 may reference it)", () => {
    const row = fallbackRow();
    projectListRow(row);
    for (const column of SYSTEM_COLUMNS) {
      expect(column in row).toBe(true);
    }
    expect(row._id).toBe("20000000-0000-7000-8000-000000000001");
  });

  it("projects only the rows that need it — one request, one row shape", () => {
    const dirty = fallbackRow();
    const clean = { _id: "2", status: "draft", slug: "b", title: "B" };
    const [projectedDirty, projectedClean] = [dirty, clean].map(projectListRow);
    expect(projectedDirty).not.toBe(dirty);
    expect(projectedClean).toBe(clean);
    expect(Object.keys(projectedDirty).sort()).toEqual(
      ["_id", "content", "count", "slug", "status", "title"].sort(),
    );
  });
});
