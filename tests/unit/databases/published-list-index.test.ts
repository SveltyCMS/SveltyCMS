/**
 * @file tests/unit/databases/published-list-index.test.ts
 * @description DDL contract for the lazy publication-clamped list index per SQL dialect.
 *
 * The wire list filters `status IN ('publish','published')`; the partial index
 * predicate must carry that exact clamp or the planner cannot use the partial
 * index. PostgreSQL renders `CONCURRENTLY` and `"isDeleted" = false`, while
 * SQLite renders `"isDeleted" = 0` (its boolean integer encoding). A tenant
 * equality moves `tenantId` to the leading column; without one the index must
 * not lead with it (the compiled query has no tenant predicate).
 *
 * Features:
 * - exact per-dialect DDL (PostgreSQL `CONCURRENTLY` vs SQLite plain index)
 * - tenant-leading vs tenant-less column order and deleted-row predicate
 * - identifier rejection for non-plain SQL names
 * - generated index names stay within PostgreSQL/SQLite's 63-character bound
 */

import { describe, it, expect } from "vitest";
import { buildPublishedListIndexDdl } from "@databases/shared/sql-adapter-helpers";
import { pgSafeIndexName } from "@src/databases/postgresql/postgres-utils";
import { boundedSqlIndexName } from "@src/databases/core/sql-adapter-core";

interface DialectCase {
  label: "postgresql" | "sqlite";
  dialect: "postgres" | "sqlite";
  safeName: (name: string) => string;
  createPrefix: string;
  deletedPredicate: string;
}

const DIALECTS: readonly DialectCase[] = [
  {
    label: "postgresql",
    dialect: "postgres",
    safeName: pgSafeIndexName,
    createPrefix: "CREATE INDEX CONCURRENTLY IF NOT EXISTS",
    deletedPredicate: '"isDeleted" = false',
  },
  {
    label: "sqlite",
    dialect: "sqlite",
    safeName: boundedSqlIndexName,
    createPrefix: "CREATE INDEX IF NOT EXISTS",
    deletedPredicate: '"isDeleted" = 0',
  },
];

describe("buildPublishedListIndexDdl", () => {
  it("builds the no-tenant partial index with the dialect deleted-row predicate", () => {
    for (const spec of DIALECTS) {
      const { indexName, safeTable, ddl } = buildPublishedListIndexDdl({
        dialect: spec.dialect,
        tableName: "collection_articles",
        column: "views",
        direction: "desc",
        withTenant: false,
        hasDeleted: true,
        safeName: spec.safeName,
      });

      expect(indexName, spec.label).toBe("collection_articles_views_o_pub_list_id");
      expect(safeTable, spec.label).toBe("collection_articles");
      expect(ddl, spec.label).toBe(
        `${spec.createPrefix} "collection_articles_views_o_pub_list_id" ON "collection_articles" ("views" DESC, "_id" DESC) WHERE "status" IN ('publish', 'published') AND ${spec.deletedPredicate}`,
      );
    }
  });

  it("leads with tenantId and omits the deleted predicate when the table has no isDeleted", () => {
    for (const spec of DIALECTS) {
      const { indexName, ddl } = buildPublishedListIndexDdl({
        dialect: spec.dialect,
        tableName: "collection_articles",
        column: "views",
        direction: "asc",
        withTenant: true,
        hasDeleted: false,
        safeName: spec.safeName,
      });

      expect(indexName, spec.label).toBe("collection_articles_views_t_pub_list_id");
      expect(ddl, spec.label).toContain('("tenantId", "views" ASC, "_id" ASC)');
      expect(ddl, spec.label).not.toContain('"isDeleted"');
      expect(ddl.endsWith(`WHERE "status" IN ('publish', 'published')`), spec.label).toBe(true);
    }
  });

  it("rejects identifiers that are not plain SQL names", () => {
    for (const spec of DIALECTS) {
      expect(() =>
        buildPublishedListIndexDdl({
          dialect: spec.dialect,
          tableName: "collection_articles; DROP TABLE users",
          column: "views",
          direction: "desc",
          withTenant: false,
          hasDeleted: true,
          safeName: spec.safeName,
        }),
      ).toThrow();
      expect(() =>
        buildPublishedListIndexDdl({
          dialect: spec.dialect,
          tableName: "collection_articles",
          column: 'views" --',
          direction: "desc",
          withTenant: false,
          hasDeleted: true,
          safeName: spec.safeName,
        }),
      ).toThrow();
    }
  });

  it("keeps the generated index name within the 63-character identifier bound", () => {
    const longNames: Record<DialectCase["dialect"], { tableName: string; column: string }> = {
      postgres: {
        tableName: `collection_${"a".repeat(40)}`,
        column: "views_that_are_counted_in_a_long_name".slice(0, 40),
      },
      sqlite: {
        tableName: `collection_${"a".repeat(45)}`,
        column: "views_that_are_counted_in_a_long_name",
      },
    };

    for (const spec of DIALECTS) {
      const { indexName } = buildPublishedListIndexDdl({
        dialect: spec.dialect,
        tableName: longNames[spec.dialect].tableName,
        column: longNames[spec.dialect].column,
        direction: "desc",
        withTenant: true,
        hasDeleted: true,
        safeName: spec.safeName,
      });
      expect(indexName.length, spec.label).toBeLessThanOrEqual(63);
    }
  });
});
