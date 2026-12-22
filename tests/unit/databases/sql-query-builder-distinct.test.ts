/**
 * @file tests/unit/databases/sql-query-builder-distinct.test.ts
 * @description Regression test for the fail-loud `distinct()` contract.
 *
 * The SQL query builders documented `distinct()` as a no-op and returned
 * `this`, so a caller would silently receive every duplicate row. A repo-wide
 * grep finds no caller, so the method now throws `UNSUPPORTED_OPERATION`
 * naming the adapter instead of returning wrong rows.
 */

import { describe, expect, it } from "vitest";
import {
  MARIADB_DIALECT,
  POSTGRES_DIALECT,
  SQLITE_DIALECT,
  SqlQueryBuilder,
  type SqlDialect,
  type SqlQueryBuilderCore,
} from "@src/databases/core/sql-query-builder";
import { AppError } from "@utils/error-handling";
import type { BaseEntity } from "@src/databases/db-interface";

interface Article extends BaseEntity {
  status: string;
}

const core: SqlQueryBuilderCore = { db: {} } as SqlQueryBuilderCore;

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

describe("SqlQueryBuilder.distinct", () => {
  const dialects: SqlDialect[] = [SQLITE_DIALECT, MARIADB_DIALECT, POSTGRES_DIALECT];

  it("throws UNSUPPORTED_OPERATION naming each adapter for a fielded distinct()", () => {
    for (const dialect of dialects) {
      const builder = new SqlQueryBuilder<Article>(core, "articles", dialect);

      const error = catchError(() => builder.distinct("status"));

      expect(error, dialect.id).toBeInstanceOf(AppError);
      const appError = error as AppError;
      expect(appError.code, dialect.id).toBe("UNSUPPORTED_OPERATION");
      expect(appError.status, dialect.id).toBe(501);
      expect(appError.message, dialect.id).toContain(dialect.id);
      expect(appError.message, dialect.id).toContain("distinct");
    }
  });

  it("rejects a field-less distinct() on every adapter too", () => {
    for (const dialect of dialects) {
      const builder = new SqlQueryBuilder<Article>(core, "articles", dialect);

      const error = catchError(() => builder.distinct());

      expect(error, dialect.id).toBeInstanceOf(AppError);
      const appError = error as AppError;
      expect(appError.code, dialect.id).toBe("UNSUPPORTED_OPERATION");
      expect(appError.status, dialect.id).toBe(501);
      expect(appError.message, dialect.id).toContain(dialect.id);
    }
  });
});
