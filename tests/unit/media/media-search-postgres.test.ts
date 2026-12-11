/**
 * @file tests/unit/media/media-search-postgres.test.ts
 * @description MEDIA-06 — gallery search must be case-insensitive on PostgreSQL.
 *
 * The relational media module branched on `adapter.dialect`, a property no SQL
 * adapter exposes (they carry `type`), so PostgreSQL took the case-sensitive
 * `LIKE` branch. The shared resolver is the single source of truth.
 */

import { describe, expect, it } from "vitest";
import { isPostgresMediaAdapter } from "@utils/media/media-query-filters";

describe("isPostgresMediaAdapter", () => {
  it("recognises the PostgreSQL adapter's `type`", () => {
    expect(isPostgresMediaAdapter({ type: "postgresql" })).toBe(true);
    expect(isPostgresMediaAdapter({ type: "postgres" })).toBe(true);
    expect(isPostgresMediaAdapter({ type: "pg" })).toBe(true);
  });

  it("recognises a dialect-only descriptor", () => {
    expect(isPostgresMediaAdapter({ dialect: "postgresql" })).toBe(true);
    expect(isPostgresMediaAdapter({ dialect: "postgres" })).toBe(true);
  });

  it("rejects the other SQL engines and an unknown adapter", () => {
    expect(isPostgresMediaAdapter({ type: "sqlite" })).toBe(false);
    expect(isPostgresMediaAdapter({ type: "mariadb" })).toBe(false);
    expect(isPostgresMediaAdapter({})).toBe(false);
    expect(isPostgresMediaAdapter({ dialect: "sqlite" })).toBe(false);
  });
});
