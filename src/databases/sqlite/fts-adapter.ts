/**
 * @file src/databases/sqlite/fts-adapter.ts
 * @description
 * SQLite Full-Text Search adapter using FTS5 virtual tables.
 *
 * Features:
 * - FTS5 MATCH queries with BM25 relevance scoring
 * - LIKE fallback when FTS5 virtual table is not configured
 * - Soft-delete filtering (`isDeleted = 0`) and shared FTS helpers
 */

import type {
  BaseEntity,
  DatabaseResult,
  FindOptions,
  IDBAdapter,
  IFtsAdapter,
  QueryFilter,
} from "../db-interface";
import { logger } from "@utils/logger";
import { assertSafeSqlIdentifier } from "../core/relational-utils";
import {
  buildFtsFilterSql,
  clampFtsLimit,
  clampFtsOffset,
  escapeSqliteLiteral,
  resolveHasIsDeletedColumn,
  unwrapFtsQueryResults,
  type FtsCountRow,
} from "../core/sql-query-builder";

type FtsSearchOptions = NonNullable<Parameters<IFtsAdapter["search"]>[2]> & {
  includeDeleted?: boolean;
};

type FtsRow = BaseEntity & Record<string, unknown>;
type FtsCountEntity = BaseEntity & FtsCountRow;
type RawSqlFindOptions<T extends BaseEntity> = FindOptions<T> & {
  rawSql: true;
  sql: string;
};

export class SQLiteFtsAdapter implements IFtsAdapter {
  private adapter: IDBAdapter;

  constructor(adapter: IDBAdapter) {
    this.adapter = adapter;
  }

  async search(
    collection: string,
    query: string,
    options?: FtsSearchOptions,
  ): Promise<DatabaseResult<{ items: Record<string, unknown>[]; total: number }>> {
    const limit = clampFtsLimit(options?.limit);
    const offset = clampFtsOffset(options?.offset);

    try {
      return await this.searchWithFts5(collection, query, limit, offset, options);
    } catch {
      logger.debug("[SQLiteFtsAdapter] FTS5 not available, falling back to LIKE");
      return this.searchWithLike(collection, query, options?.columns, limit, offset, options);
    }
  }

  private async runPair(
    collection: string,
    rawSQL: string,
    countSQL: string,
  ): Promise<{ items: FtsRow[]; total: number }> {
    const [dataResult, countResult] = await Promise.all([
      this.adapter.crud.find<FtsRow>(collection, {} as QueryFilter<FtsRow>, {
        rawSql: true,
        sql: rawSQL,
      } satisfies RawSqlFindOptions<FtsRow>),
      this.adapter.crud.find<FtsCountEntity>(collection, {} as QueryFilter<FtsCountEntity>, {
        rawSql: true,
        sql: countSQL,
      } satisfies RawSqlFindOptions<FtsCountEntity>),
    ]);

    return unwrapFtsQueryResults(dataResult, countResult);
  }

  private async searchWithFts5(
    collection: string,
    query: string,
    limit: number,
    offset: number,
    options?: Pick<FtsSearchOptions, "tenantId" | "filters" | "includeDeleted">,
  ): Promise<DatabaseResult<{ items: Record<string, unknown>[]; total: number }>> {
    const safeCollection = assertSafeSqlIdentifier(collection, "table");
    const safeFtsTable = assertSafeSqlIdentifier(`${collection}_fts`, "table");
    const ftsQuery = query
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t.replace(/"/g, '""')}"`)
      .join(" AND ");

    const filterSQL = buildFtsFilterSql("sqlite", {
      tenantId: options?.tenantId,
      filters: options?.filters,
      includeDeleted: options?.includeDeleted,
      hasIsDeleted: resolveHasIsDeletedColumn(this.adapter, collection),
      tableAlias: "c",
    });

    // The FTS5 virtual table is created at boot by the schema bootstrap with
    // an explicit "_id" column (UNINDEXED) that mirrors content_nodes._id (TEXT
    // UUID) via triggers — see src/databases/system-schema-spec.ts. The
    // implicit FTS rowid is an integer and can never match a TEXT UUID, so the
    // join must use the mirror column.
    const safeLimit = clampFtsLimit(limit);
    const safeOffset = clampFtsOffset(offset);
    const safeMatch = escapeSqliteLiteral(ftsQuery);
    const rawSQL = `
      SELECT c.*, bm25(${safeFtsTable}) AS relevance
      FROM "${safeFtsTable}" fts
      JOIN "${safeCollection}" c ON c._id = fts."_id"
      WHERE ${safeFtsTable} MATCH '${safeMatch}'
      ${filterSQL}
      ORDER BY relevance
      LIMIT ${safeLimit} OFFSET ${safeOffset}
    `;

    // Real COUNT with the same MATCH expression + filters — items.length is
    // capped by LIMIT and would lie about pagination metadata.
    const countSQL = `
      SELECT COUNT(*) AS total
      FROM "${safeFtsTable}" fts
      JOIN "${safeCollection}" c ON c._id = fts."_id"
      WHERE ${safeFtsTable} MATCH '${safeMatch}'
      ${filterSQL}
    `;

    const data = await this.runPair(collection, rawSQL, countSQL);
    return { success: true, data };
  }

  private async searchWithLike(
    collection: string,
    query: string,
    columns: Array<{ name: string; weight?: string }> | undefined,
    limit: number,
    offset: number,
    options?: Pick<FtsSearchOptions, "tenantId" | "filters" | "includeDeleted">,
  ): Promise<DatabaseResult<{ items: Record<string, unknown>[]; total: number }>> {
    const safeCollection = assertSafeSqlIdentifier(collection, "table");
    const colNames = columns?.map((c) => `"${assertSafeSqlIdentifier(c.name, "column")}"`) ?? [
      '"title"',
      '"content"',
      '"description"',
    ];
    const safeLimit = clampFtsLimit(limit);
    const safeOffset = clampFtsOffset(offset);
    const escapedQuery = escapeSqliteLiteral(query)
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_");
    const orConditions = colNames
      .map((col) => `${col} LIKE '%${escapedQuery}%' ESCAPE '\\'`)
      .join(" OR ");
    const filterSQL = buildFtsFilterSql("sqlite", {
      tenantId: options?.tenantId,
      filters: options?.filters,
      includeDeleted: options?.includeDeleted,
      hasIsDeleted: resolveHasIsDeletedColumn(this.adapter, collection),
    });

    const rawSQL = `
      SELECT *, 0.5 AS relevance
      FROM "${safeCollection}"
      WHERE (${orConditions})
      ${filterSQL}
      LIMIT ${safeLimit} OFFSET ${safeOffset}
    `;

    const countSQL = `
      SELECT COUNT(*) AS total
      FROM "${safeCollection}"
      WHERE (${orConditions})
      ${filterSQL}
    `;

    const data = await this.runPair(collection, rawSQL, countSQL);
    return { success: true, data };
  }
}
