/**
 * @file tests/unit/databases/sql-fts-helpers.test.ts
 * @description Unit tests for shared SQLite/MariaDB full-text search helpers.
 *
 * Features:
 * - Limit/offset clamping bounds
 * - Dialect-specific escaping and identifier quoting
 * - Tenant + soft-delete (`isDeleted = 0`) + alias filter SQL parity
 * - Dual-query result unwrapping
 */

import { describe, expect, it } from "vitest";
import {
  buildFtsFilterSql,
  clampFtsLimit,
  clampFtsOffset,
  escapeMariaSqlLiteral,
  escapeSqliteLiteral,
  resolveHasIsDeletedColumn,
  unwrapFtsQueryResults,
} from "@src/databases/core/sql-query-builder";

describe("sql-fts-helpers", () => {
  it("clamps limit and offset to safe bounds", () => {
    expect(clampFtsLimit()).toBe(50);
    expect(clampFtsLimit(0)).toBe(1);
    expect(clampFtsLimit(-10)).toBe(1);
    expect(clampFtsLimit(5000)).toBe(1000);
    expect(clampFtsLimit(12.9)).toBe(12);
    expect(clampFtsLimit(Number.NaN)).toBe(50);

    expect(clampFtsOffset()).toBe(0);
    expect(clampFtsOffset(-5)).toBe(0);
    expect(clampFtsOffset(42.7)).toBe(42);
    expect(clampFtsOffset(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("escapes SQLite and MariaDB string literals safely", () => {
    expect(escapeSqliteLiteral("O'Brien\0")).toBe("O''Brien");
    expect(escapeMariaSqlLiteral("a\\b'c\0")).toBe("a\\\\b''c");
  });

  it("builds SQLite filters with soft-delete parity and table alias", () => {
    expect(
      buildFtsFilterSql("sqlite", {
        tenantId: "t1",
        tableAlias: "c",
        filters: { status: "publish" },
      }),
    ).toBe(`AND c."tenantId" = 't1' AND c."isDeleted" = 0 AND c."status" = 'publish'`);

    expect(
      buildFtsFilterSql("sqlite", {
        tenantId: null,
        includeDeleted: true,
      }),
    ).toBe(`AND "tenantId" IS NULL`);
  });

  it("builds MariaDB filters with backticks, escaping, and soft-delete parity", () => {
    expect(
      buildFtsFilterSql("mysql", {
        tenantId: "tenant'a",
        filters: { category: "a\\b'c" },
      }),
    ).toBe("AND `tenantId` = 'tenant''a' AND `isDeleted` = 0 AND `category` = 'a\\\\b''c'");

    expect(
      buildFtsFilterSql("mysql", {
        hasIsDeleted: false,
      }),
    ).toBe("");
  });

  it("detects isDeleted column presence via adapter introspection and defaults to true", () => {
    expect(resolveHasIsDeletedColumn({}, "posts")).toBe(true);
    expect(
      resolveHasIsDeletedColumn(
        {
          getTable: () => ({ name: "posts" }),
          getColumn: (_t: unknown, col: string) => (col === "isDeleted" ? {} : null),
        },
        "posts",
      ),
    ).toBe(true);
    expect(
      resolveHasIsDeletedColumn(
        {
          getTable: () => ({ name: "audit_logs" }),
          getColumn: () => null,
        },
        "audit_logs",
      ),
    ).toBe(false);
  });

  it("unwraps dual-query data and count results with fallback total", () => {
    expect(
      unwrapFtsQueryResults(
        { success: true, data: [{ _id: "1" }, { _id: "2" }] },
        { success: true, data: [{ total: "17" }] },
      ),
    ).toEqual({ items: [{ _id: "1" }, { _id: "2" }], total: 17 });

    expect(
      unwrapFtsQueryResults(
        { success: true, data: [{ _id: "1" }] },
        { success: false, message: "boom", error: { code: "ERR", message: "boom" } },
      ),
    ).toEqual({ items: [{ _id: "1" }], total: 1 });

    expect(unwrapFtsQueryResults(undefined, undefined)).toEqual({ items: [], total: 0 });
  });
});
