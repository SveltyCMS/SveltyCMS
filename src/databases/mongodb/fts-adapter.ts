/**
 * @file src/databases/mongodb/fts-adapter.ts
 * @description
 * MongoDB Full-Text Search adapter using $text index with field weights.
 *
 * Features:
 * - $text: { $search, $language? } with optional language
 * - Real error propagation (never a silent empty success)
 * - Escaped $regex fallback when the collection has no text index
 * - Documents limitations: text weights are index-time in MongoDB (the schema text
 *   index defines them); `columns` only selects regex-fallback search fields.
 */

import type {
  BaseEntity,
  DatabaseError,
  DatabaseResult,
  IDBAdapter,
  IFtsAdapter,
} from "../db-interface";
import { logger } from "@utils/logger";

type FtsItem = Record<string, unknown>;
type FtsResult = DatabaseResult<{ items: FtsItem[]; total: number }>;
type CrudFailure = { message?: string; error?: DatabaseError };

interface FtsSearchOptions {
  columns?: Array<{ name: string; weight?: "A" | "B" | "C" | "D" }>;
  limit?: number;
  offset?: number;
  tenantId?: string | null;
  language?: string;
  filters?: Record<string, unknown>;
}

/** Detects the MongoDB "text index required" failure that should trigger regex fallback. */
function isMissingTextIndexFailure(result: CrudFailure): boolean {
  const details = result.error?.details;
  const haystack = [
    result.message,
    result.error?.message,
    typeof details === "string" ? details : "",
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ")
    .toLowerCase();

  return (
    haystack.includes("text index required") ||
    haystack.includes("no text index") ||
    (haystack.includes("text") &&
      haystack.includes("index") &&
      (haystack.includes("not found") || haystack.includes("required")))
  );
}

function toFailure(result: CrudFailure, fallbackCode: string, fallbackMessage: string): FtsResult {
  const message = result.message || fallbackMessage;
  return {
    success: false,
    message,
    error: result.error ?? { code: fallbackCode, message },
  };
}

export class MongoFtsAdapter implements IFtsAdapter {
  private adapter: IDBAdapter;

  constructor(adapter: IDBAdapter) {
    this.adapter = adapter;
  }

  async search(collection: string, query: string, options?: FtsSearchOptions): Promise<FtsResult> {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const columns = options?.columns ?? [
      { name: "title" },
      { name: "content" },
      { name: "description" },
    ];

    const textResult = await this.searchWithText(collection, query, limit, offset, options);
    if (textResult.success) {
      return textResult;
    }

    if (isMissingTextIndexFailure(textResult)) {
      logger.debug("[MongoFtsAdapter] $text index unavailable, falling back to regex");
      return this.searchWithRegex(collection, query, columns, limit, offset, options);
    }

    // Real failures (connection, authorization, invalid query) propagate instead
    // of being disguised as an empty successful result.
    return textResult;
  }

  private async searchWithText(
    collection: string,
    query: string,
    limit: number,
    offset: number,
    options?: FtsSearchOptions,
  ): Promise<FtsResult> {
    const textCondition: Record<string, unknown> = { $search: query };
    if (options?.language) {
      textCondition.$language = options.language;
    }

    const mongoFilter: Record<string, unknown> = {
      $text: textCondition,
    };

    if (options?.filters) {
      Object.assign(mongoFilter, options.filters);
    }

    if (options?.tenantId) {
      mongoFilter.tenantId = options.tenantId;
    }

    const [result, countRes] = await Promise.all([
      this.adapter.crud.findMany<BaseEntity>(collection, mongoFilter as never, {
        limit,
        offset,
        tenantId: options?.tenantId as never,
      }),
      // Real COUNT with the same filter — items.length is capped by limit and
      // would lie about pagination metadata on the $text path.
      this.adapter.crud.count<BaseEntity>(collection, mongoFilter as never, {
        tenantId: options?.tenantId as never,
        mode: "exact",
      }),
    ]);

    if (!result.success) {
      return toFailure(result, "FTS_TEXT_SEARCH_FAILED", "MongoDB text search failed");
    }

    const items = (result.data ?? []) as unknown as FtsItem[];
    const total = countRes?.success ? countRes.data : items.length;
    return { success: true, data: { items, total } };
  }

  private async searchWithRegex(
    collection: string,
    query: string,
    columns: Array<{ name: string; weight?: "A" | "B" | "C" | "D" }>,
    limit: number,
    offset: number,
    options?: FtsSearchOptions,
  ): Promise<FtsResult> {
    const colNames = columns.map((column) => column.name).filter((name) => name.length > 0);
    if (colNames.length === 0) {
      return {
        success: false,
        message: "No searchable columns configured for regex fallback",
        error: {
          code: "FTS_NO_COLUMNS",
          message: "No searchable columns configured for regex fallback",
        },
      };
    }

    const escapedQuery = String(query ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regexFilter = { $regex: escapedQuery, $options: "i" };
    const orFilter = colNames.map((name) => ({ [name]: regexFilter }));

    const mongoFilter: Record<string, unknown> = {
      $or: orFilter,
    };

    if (options?.filters) {
      Object.assign(mongoFilter, options.filters);
    }

    if (options?.tenantId) {
      mongoFilter.tenantId = options.tenantId;
    }

    const [result, countRes] = await Promise.all([
      this.adapter.crud.findMany<BaseEntity>(collection, mongoFilter as never, {
        limit,
        offset,
        tenantId: options?.tenantId as never,
      }),
      // Real COUNT with the same filter (parity with the $text path).
      this.adapter.crud.count<BaseEntity>(collection, mongoFilter as never, {
        tenantId: options?.tenantId as never,
        mode: "exact",
      }),
    ]);

    if (!result.success) {
      return toFailure(result, "FTS_REGEX_SEARCH_FAILED", "MongoDB regex fallback search failed");
    }

    const items = (result.data ?? []) as unknown as FtsItem[];
    const total = countRes?.success ? countRes.data : items.length;
    return { success: true, data: { items, total } };
  }
}
