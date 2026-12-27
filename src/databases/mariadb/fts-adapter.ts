/**
 * @file src/databases/mariadb/fts-adapter.ts
 * @description
 * MariaDB Full-Text Search adapter using MATCH...AGAINST with FULLTEXT index.
 *
 * Features:
 * - boolean mode MATCH...AGAINST queries
 * - LIKE fallback when FULLTEXT index is unavailable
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
import { assertSafeSqlIdentifier } from "../core/relational-utils";
import {
  buildFtsFilterSql,
  clampFtsLimit,
  clampFtsOffset,
  escapeMariaSqlLiteral,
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

export class MariaDBFtsAdapter implements IFtsAdapter {
  private adapter: IDBAdapter;

  constructor(adapter: IDBAdapter) {
    this.adapter = adapter;
  }

  async search(
    collection: string,
    query: string,
    options?: FtsSearchOptions,
  ): Promise<DatabaseResult<{ items: Record<string, unknown>[]; total: number }>> {
    const columns = options?.columns ?? [
      { name: "title" },
      { name: "content" },
      { name: "description" },
    ];

    const limit = clampFtsLimit(options?.limit);
    const offset = clampFtsOffset(options?.offset);

    try {
      return await this.searchWithMatch(collection, query, columns, limit, offset, options);
    } catch {
      return this.searchWithLike(collection, query, columns, limit, offset, options);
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

  private async searchWithMatch(
    collection: string,
    query: string,
    columns: Array<{ name: string }>,
    limit: number,
    offset: number,
    options?: Pick<FtsSearchOptions, "tenantId" | "filters" | "includeDeleted">,
  ): Promise<DatabaseResult<{ items: Record<string, unknown>[]; total: number }>> {
    const safeCollection = assertSafeSqlIdentifier(collection, "table");
    const columnNames = columns
      .map((c) => `\`${assertSafeSqlIdentifier(c.name, "column")}\``)
      .join(", ");
    const filterSQL = buildFtsFilterSql("mysql", {
      tenantId: options?.tenantId,
      filters: options?.filters,
      includeDeleted: options?.includeDeleted,
      hasIsDeleted: resolveHasIsDeletedColumn(this.adapter, collection),
    });

    const safeLimit = clampFtsLimit(limit);
    const safeOffset = clampFtsOffset(offset);
    const matchExpr = `MATCH(${columnNames}) AGAINST('${escapeMariaSqlLiteral(query)}' IN BOOLEAN MODE)`;

    const rawSQL = `
      SELECT *, ${matchExpr} AS relevance
      FROM \`${safeCollection}\`
      WHERE ${matchExpr}
      ${filterSQL}
      ORDER BY relevance DESC
      LIMIT ${safeLimit} OFFSET ${safeOffset}
    `;

    const countSQL = `
      SELECT COUNT(*) AS total
      FROM \`${safeCollection}\`
      WHERE ${matchExpr}
      ${filterSQL}
    `;

    const data = await this.runPair(collection, rawSQL, countSQL);
    return { success: true, data };
  }

  private async searchWithLike(
    collection: string,
    query: string,
    columns: Array<{ name: string }>,
    limit: number,
    offset: number,
    options?: Pick<FtsSearchOptions, "tenantId" | "filters" | "includeDeleted">,
  ): Promise<DatabaseResult<{ items: Record<string, unknown>[]; total: number }>> {
    const safeCollection = assertSafeSqlIdentifier(collection, "table");
    const colNames = columns.map((c) => `\`${assertSafeSqlIdentifier(c.name, "column")}\``);
    const safeLimit = clampFtsLimit(limit);
    const safeOffset = clampFtsOffset(offset);
    // Escape LIKE metacharacters first (backslash included), then quote the
    // pattern as a MySQL string literal. Escaping the backslash here prevents a
    // pattern backslash from escaping the SQL quote or the LIKE wildcard escape.
    const likePattern = query.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
    const escapedQuery = escapeMariaSqlLiteral(likePattern);
    const orConditions = colNames.map((col) => `${col} LIKE '%${escapedQuery}%'`).join(" OR ");
    const filterSQL = buildFtsFilterSql("mysql", {
      tenantId: options?.tenantId,
      filters: options?.filters,
      includeDeleted: options?.includeDeleted,
      hasIsDeleted: resolveHasIsDeletedColumn(this.adapter, collection),
    });

    const rawSQL = `
      SELECT *, 0.5 AS relevance
      FROM \`${safeCollection}\`
      WHERE (${orConditions})
      ${filterSQL}
      LIMIT ${safeLimit} OFFSET ${safeOffset}
    `;

    const countSQL = `
      SELECT COUNT(*) AS total
      FROM \`${safeCollection}\`
      WHERE (${orConditions})
      ${filterSQL}
    `;

    const data = await this.runPair(collection, rawSQL, countSQL);
    return { success: true, data };
  }
}
