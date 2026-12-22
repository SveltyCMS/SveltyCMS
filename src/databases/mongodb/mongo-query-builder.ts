/**
 * @file src/databases/mongodb/MongoQueryBuilder.ts
 * @description MongoDB implementation of the QueryBuilder interface
 *
 * This class provides a fluent interface for building MongoDB queries with support for:
 * - Filtering with MongoDB query operators
 * - Sorting with multiple fields
 * - Pagination with skip/limit (keyset cursors are owned by `page-utils`/`findPage`)
 * - Field projection
 * - Distinct queries
 * - Count operations
 *
 * The builder translates the database-agnostic QueryBuilder interface into MongoDB-specific
 * query operations while maintaining type safety and performance.
 */

// System Logger
import { logger } from "@utils/logger";
import type { Model } from "mongoose";
import type {
  BaseEntity,
  DatabaseError,
  DatabaseResult,
  PaginationOptions,
  QueryBuilder,
  QueryMeta,
  QueryOptimizationHints,
} from "../db-interface";
import { normalizeSortDirection } from "../core/page-utils";
import { nowISODateString } from "@utils/date";
import {
  sanitizeAggregationPipeline,
  sanitizeMongoQuery,
} from "@src/utils/security/mongo-sanitize";

/**
 * Direction of the LAST key of a Mongo sort object. Object key order is
 * insertion order for non-integer keys, so this is the last `.sort()`/`.orderBy()`
 * clause — the clause the `_id` pagination tiebreak must follow.
 */
function lastSortKeyDirection(sort: Record<string, 1 | -1>): 1 | -1 {
  const keys = Object.keys(sort);
  const last = keys.length > 0 ? keys[keys.length - 1] : undefined;
  return last !== undefined ? sort[last] : 1;
}

export class MongoQueryBuilder<T extends BaseEntity> implements QueryBuilder<T> {
  private readonly model: Model<T>;
  private readonly mapQuery?: (query: Record<string, unknown>) => Record<string, unknown>;
  private query: Record<string, unknown> = {};
  private readonly sortOptions: Record<string, 1 | -1> = {};
  private limitValue?: number;
  private skipValue?: number;
  private projectionFields?: Record<string, boolean>;
  private distinctField?: keyof T;
  // private paginationOptions?: PaginationOptions; // Removed unused variable
  private optimizationHints?: QueryOptimizationHints;
  private timeoutMs?: number;
  private selectedFields?: (keyof T)[];
  private excludedFields?: (keyof T)[];
  private searchQuery?: { query: string; fields?: (keyof T)[] };
  private readonly inConditions: Array<{ field: keyof T; values: unknown[] }> = [];
  private readonly notInConditions: Array<{
    field: keyof T;
    values: unknown[];
  }> = [];
  private readonly betweenConditions: Array<{
    field: keyof T;
    min: unknown;
    max: unknown;
  }> = [];
  private readonly nullConditions: Array<{ field: keyof T; isNull: boolean }> = [];
  private groupByField?: keyof T;
  private multiSortOptions: Array<{
    field: keyof T;
    direction: "asc" | "desc";
  }> = [];

  constructor(
    model: Model<T>,
    mapQuery?: (query: Record<string, unknown>) => Record<string, unknown>,
  ) {
    this.model = model;
    this.mapQuery = mapQuery;
  }

  /** Lean docs are plain objects — stamp ISO dates in place (no per-row spread). */
  private stampIsoDatesInPlace(doc: T): T {
    if (!doc || typeof doc !== "object") return doc;
    const row = doc as unknown as Record<string, unknown>;
    const created = row.createdAt;
    if (created instanceof Date) row.createdAt = created.toISOString();
    const updated = row.updatedAt;
    if (updated instanceof Date) row.updatedAt = updated.toISOString();
    return doc;
  }

  where(conditions: Partial<T> | ((item: T) => boolean)): this {
    if (typeof conditions === "function") {
      // Function predicates cannot be translated to a MongoDB filter or evaluated
      // server-side — fail loudly instead of silently dropping the condition.
      throw new Error(
        "MongoQueryBuilder.where() does not support function predicates; use field conditions or aggregation",
      );
    }
    // Merge conditions into the existing query
    this.query = { ...this.query, ...conditions };
    return this;
  }

  orWhere(clauses: Array<Record<string, unknown>>): this {
    if (!clauses.length) return this;
    const mapped = clauses.map((clause) => {
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(clause)) {
        next[key] = value === null ? null : value;
      }
      return next;
    });
    const existing = this.query.$or;
    this.query.$or = Array.isArray(existing) ? [...existing, ...mapped] : mapped;
    return this;
  }

  whereIn<K extends keyof T>(field: K, values: T[K][]): this {
    this.inConditions.push({ field, values });
    return this;
  }

  whereNotIn<K extends keyof T>(field: K, values: T[K][]): this {
    this.notInConditions.push({ field, values });
    return this;
  }

  whereBetween<K extends keyof T>(field: K, min: T[K], max: T[K]): this {
    this.betweenConditions.push({ field, min, max });
    return this;
  }

  whereNull<K extends keyof T>(field: K): this {
    this.nullConditions.push({ field, isNull: true });
    return this;
  }

  whereNotNull<K extends keyof T>(field: K): this {
    this.nullConditions.push({ field, isNull: false });
    return this;
  }

  search(query: string, fields?: (keyof T)[]): this {
    this.searchQuery = { query, fields };
    return this;
  }

  limit(value: number): this {
    this.limitValue = value;
    return this;
  }

  skip(value: number): this {
    this.skipValue = value;
    return this;
  }

  sort<K extends keyof T>(field: K, direction: "asc" | "desc"): this {
    // Normalize so the Mongo-style numeric form (`1`/`-1`) that untyped/passthrough
    // callers and `defaultPageSortOption()` emit can never invert to DESC here.
    this.sortOptions[field as string] = normalizeSortDirection(direction) === "asc" ? 1 : -1;
    return this;
  }

  orderBy<K extends keyof T>(sorts: Array<{ field: K; direction: "asc" | "desc" }>): this {
    this.multiSortOptions = sorts;
    // Also update sortOptions for backward compatibility
    sorts.forEach(({ field, direction }) => {
      this.sortOptions[field as string] = normalizeSortDirection(direction) === "asc" ? 1 : -1;
    });
    return this;
  }

  select<K extends keyof T>(fields: K[]): this {
    this.selectedFields = fields;
    return this;
  }

  exclude<K extends keyof T>(fields: K[]): this {
    this.excludedFields = fields;
    return this;
  }

  project<K extends keyof T>(fields: Partial<Record<K, boolean>>): this {
    this.projectionFields = fields as Record<string, boolean>;
    return this;
  }

  distinct<K extends keyof T>(field?: K): this {
    if (field) {
      this.distinctField = field;
    }
    return this;
  }

  groupBy<K extends keyof T>(field: K): this {
    this.groupByField = field;
    return this;
  }

  hint(hints: QueryOptimizationHints): this {
    this.optimizationHints = hints;
    return this;
  }

  timeout(milliseconds: number): this {
    this.timeoutMs = milliseconds;
    return this;
  }

  paginate(options: PaginationOptions): this {
    // Offset pagination only. `options.cursor` is deliberately ignored: keyset
    // pagination is owned by `page-utils` (`withIdTiebreaker`/`mergeKeysetFilter`)
    // and served by `findPage` / the SDK `collections.find` path. Do not grow a
    // second cursor implementation here — the removed `"field:value"` branch
    // compared raw strings and mapped numeric sort directions to the inverse seek.
    if (options.page && options.pageSize) {
      this.skipValue = (options.page - 1) * options.pageSize;
      this.limitValue = options.pageSize;
    }

    if (options.sortField && options.sortDirection) {
      this.sortOptions[options.sortField] =
        normalizeSortDirection(options.sortDirection) === "asc" ? 1 : -1;
    }
    return this;
  }

  private mergeFieldCondition(
    target: Record<string, unknown>,
    field: string,
    condition: Record<string, unknown>,
  ): void {
    if (target[field] === undefined) {
      target[field] = condition;
      return;
    }
    // Repeated conditions on the same field (e.g. where + whereIn) must AND,
    // never overwrite: `{ status: 'a' }` + `whereIn('status', [...])` used to lose
    // the first predicate.
    const existingAnd = target.$and;
    if (Array.isArray(existingAnd)) {
      existingAnd.push({ [field]: condition });
    } else {
      target.$and = [{ [field]: condition }];
    }
  }

  private buildQuery(): Record<string, unknown> {
    const finalQuery: Record<string, unknown> = { ...this.query };

    // Apply whereIn conditions
    this.inConditions.forEach(({ field, values }) => {
      this.mergeFieldCondition(finalQuery, field as string, { $in: values });
    });

    // Apply whereNotIn conditions
    this.notInConditions.forEach(({ field, values }) => {
      this.mergeFieldCondition(finalQuery, field as string, { $nin: values });
    });

    // Apply whereBetween conditions
    this.betweenConditions.forEach(({ field, min, max }) => {
      this.mergeFieldCondition(finalQuery, field as string, { $gte: min, $lte: max });
    });

    // Apply null/not null conditions
    this.nullConditions.forEach(({ field, isNull }) => {
      this.mergeFieldCondition(finalQuery, field as string, isNull ? { $eq: null } : { $ne: null });
    });

    // Apply text search
    if (this.searchQuery) {
      if (this.searchQuery.fields && this.searchQuery.fields.length > 0) {
        // Field-specific search using regex (escape metacharacters to prevent ReDoS)
        const escapedQuery = String(this.searchQuery.query ?? "").replace(
          /[.*+?^${}()|[\]\\]/g,
          "\\$&",
        );
        const searchConditions = this.searchQuery.fields.map((field) => ({
          [field as string]: { $regex: escapedQuery, $options: "i" },
        }));
        if (finalQuery.$or !== undefined) {
          const existingAnd = Array.isArray(finalQuery.$and) ? finalQuery.$and : [];
          existingAnd.push({ $or: searchConditions });
          finalQuery.$and = existingAnd;
        } else {
          finalQuery.$or = searchConditions;
        }
      } else {
        // Full text search if available
        finalQuery.$text = { $search: this.searchQuery.query };
      }
    }

    // Every query builder path is sanitized (and adapter-translated when wired)
    // before the raw driver or Mongoose sees it.
    return this.mapQuery ? this.mapQuery(finalQuery) : sanitizeMongoQuery(finalQuery);
  }

  private buildProjection(): Record<string, number> | undefined {
    if (this.selectedFields?.length) {
      const projection: Record<string, number> = {};
      this.selectedFields.forEach((field) => {
        projection[field as string] = 1;
      });
      return projection;
    }

    if (this.excludedFields?.length) {
      const projection: Record<string, number> = {};
      this.excludedFields.forEach((field) => {
        projection[field as string] = 0;
      });
      return projection;
    }

    return this.projectionFields as Record<string, number> | undefined;
  }

  private createDatabaseError(error: unknown, code: string, message: string): DatabaseError {
    logger.error(`${code}: ${message}`, error);
    return {
      code,
      message,
      details: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    };
  }

  private buildQueryMeta(startTime: number): QueryMeta {
    const executionTime = Date.now() - startTime;
    return {
      executionTime,
      cached: false, // MongoDB doesn't provide direct cache info
      indexesUsed: this.optimizationHints?.useIndex || [],
      // Note: MongoDB doesn't easily provide recordsExamined without explain()
      // For production monitoring, consider enabling explain() in development
    };
  }

  async count(): Promise<DatabaseResult<number>> {
    const startTime = Date.now();
    try {
      const query = this.buildQuery();
      const count = await this.model.countDocuments(query);
      const meta = this.buildQueryMeta(startTime);
      return { success: true, data: count, meta };
    } catch (error) {
      const dbError = this.createDatabaseError(
        error,
        "QUERY_COUNT_ERROR",
        "Failed to count documents",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
  }

  async exists(): Promise<DatabaseResult<boolean>> {
    const startTime = Date.now();
    try {
      const query = this.buildQuery();
      // LIMIT 1 + _id projection — countDocuments still plans a count even with .limit(1).
      const doc = await this.model.findOne(query, { _id: 1 }).lean().exec();
      const meta = this.buildQueryMeta(startTime);
      return { success: true, data: !!doc, meta };
    } catch (error) {
      const dbError = this.createDatabaseError(
        error,
        "QUERY_EXISTS_ERROR",
        "Failed to check document existence",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
  }

  async execute(): Promise<DatabaseResult<T[]>> {
    const startTime = Date.now();
    try {
      const query = this.buildQuery();
      let mongoQuery = this.model.find(query);

      // Apply optimization hints
      if (this.optimizationHints) {
        if (this.optimizationHints.useIndex?.length) {
          mongoQuery = mongoQuery.hint(this.optimizationHints.useIndex[0]);
        }
        if (this.optimizationHints.maxExecutionTime) {
          mongoQuery = mongoQuery.maxTimeMS(this.optimizationHints.maxExecutionTime);
        }
        if (this.optimizationHints.batchSize) {
          mongoQuery = mongoQuery.batchSize(this.optimizationHints.batchSize);
        }
      }

      // Apply timeout
      if (this.timeoutMs) {
        mongoQuery = mongoQuery.maxTimeMS(this.timeoutMs);
      }

      // Apply sorting (prioritize multi-sort over single sort)
      // 🚀 STABILITY TIE-BREAKER: the `_id` tiebreak follows the LAST sort key's
      // direction (parity with sql-query-builder.ts). A mixed-direction sort
      // ({createdAt: -1, _id: 1}) cannot be served by the compound index
      // ({createdAt: -1, _id: -1}) and forces a blocking in-memory SORT stage.
      // A tiebreak on the unique `_id` in either direction is still a total order.
      if (this.multiSortOptions.length > 0) {
        const sortObj: Record<string, 1 | -1> = {};
        this.multiSortOptions.forEach(({ field, direction }) => {
          sortObj[field as string] = normalizeSortDirection(direction) === "asc" ? 1 : -1;
        });
        if (this.limitValue !== undefined || this.skipValue !== undefined) {
          sortObj["_id"] = sortObj["_id"] ?? lastSortKeyDirection(sortObj);
        }
        mongoQuery = mongoQuery.sort(sortObj);
      } else if (Object.keys(this.sortOptions).length > 0) {
        const sortCopy = { ...this.sortOptions };
        if (this.limitValue !== undefined || this.skipValue !== undefined) {
          (sortCopy as Record<string, 1 | -1>)["_id"] =
            (sortCopy as Record<string, 1 | -1>)["_id"] ?? lastSortKeyDirection(sortCopy);
        }
        mongoQuery = mongoQuery.sort(sortCopy);
      } else if (this.limitValue !== undefined || this.skipValue !== undefined) {
        // No explicit sort but paginated — add deterministic _id tie-breaker
        mongoQuery = mongoQuery.sort({ _id: 1 });
      }

      // Apply field projection
      const projection = this.buildProjection();
      if (projection) {
        mongoQuery = mongoQuery.select(projection);
      }

      // Apply skip/limit
      if (this.skipValue !== undefined) {
        mongoQuery = mongoQuery.skip(this.skipValue);
      }
      if (this.limitValue !== undefined) {
        mongoQuery = mongoQuery.limit(this.limitValue);
      }

      // Handle distinct queries
      if (this.distinctField) {
        const distinctValues = await this.model.distinct(this.distinctField as string, query);
        const meta = this.buildQueryMeta(startTime);
        return { success: true, data: distinctValues as T[], meta };
      }

      // Handle group by queries using aggregation
      if (this.groupByField) {
        const pipeline = sanitizeAggregationPipeline([
          { $match: query },
          {
            $group: {
              _id: `$${this.groupByField as string}`,
              items: { $push: "$$ROOT" },
            },
          },
        ]);
        const results = await this.model.aggregate(pipeline);
        const flatResults = results.flatMap((group) => group.items);
        const meta = this.buildQueryMeta(startTime);
        return { success: true, data: flatResults as T[], meta };
      }

      // 🚀 Driver Fast-Path: bypass Mongoose Query execution when collection is available
      if (this.model.collection && typeof (this.model.collection as any).find === "function") {
        try {
          let cursor = (this.model.collection as any).find(query);
          if (projection && Object.keys(projection).length > 0) {
            cursor = cursor.project(projection);
          }
          if (this.multiSortOptions.length > 0) {
            const sortObj: Record<string, 1 | -1> = {};
            this.multiSortOptions.forEach(({ field, direction }) => {
              sortObj[field as string] = normalizeSortDirection(direction) === "asc" ? 1 : -1;
            });
            if (this.limitValue !== undefined || this.skipValue !== undefined) {
              sortObj["_id"] = sortObj["_id"] ?? lastSortKeyDirection(sortObj);
            }
            cursor = cursor.sort(sortObj);
          } else if (Object.keys(this.sortOptions).length > 0) {
            const sortCopy = { ...this.sortOptions };
            if (this.limitValue !== undefined || this.skipValue !== undefined) {
              (sortCopy as Record<string, 1 | -1>)["_id"] =
                (sortCopy as Record<string, 1 | -1>)["_id"] ?? lastSortKeyDirection(sortCopy);
            }
            cursor = cursor.sort(sortCopy);
          } else if (this.limitValue !== undefined || this.skipValue !== undefined) {
            cursor = cursor.sort({ _id: 1 });
          }
          if (this.skipValue !== undefined && this.skipValue > 0) {
            cursor = cursor.skip(this.skipValue);
          }
          if (this.limitValue !== undefined) {
            cursor = cursor.limit(this.limitValue);
          }
          const results = await cursor.toArray();
          for (let i = 0; i < results.length; i++) {
            this.stampIsoDatesInPlace(results[i] as T);
          }
          const meta = this.buildQueryMeta(startTime);
          return { success: true, data: results as T[], meta };
        } catch {
          // Fall back to Mongoose query execution below
        }
      }

      // Execute the query with lean() for better performance
      const results = await mongoQuery.lean().exec();
      for (let i = 0; i < results.length; i++) {
        this.stampIsoDatesInPlace(results[i] as T);
      }

      const meta = this.buildQueryMeta(startTime);
      return { success: true, data: results as T[], meta };
    } catch (error) {
      const dbError = this.createDatabaseError(
        error,
        "QUERY_EXECUTION_ERROR",
        "Failed to execute query",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
  }

  async stream(): Promise<DatabaseResult<AsyncIterable<T>>> {
    const startTime = Date.now();
    try {
      const query = this.buildQuery();
      let mongoQuery = this.model.find(query);

      // Apply optimization hints for streaming
      if (this.optimizationHints) {
        if (this.optimizationHints.batchSize) {
          mongoQuery = mongoQuery.batchSize(this.optimizationHints.batchSize);
        }
        if (this.optimizationHints.maxExecutionTime) {
          mongoQuery = mongoQuery.maxTimeMS(this.optimizationHints.maxExecutionTime);
        }
      }

      // Apply sorting
      if (this.multiSortOptions.length > 0) {
        const sortObj: Record<string, 1 | -1> = {};
        this.multiSortOptions.forEach(({ field, direction }) => {
          sortObj[field as string] = normalizeSortDirection(direction) === "asc" ? 1 : -1;
        });
        mongoQuery = mongoQuery.sort(sortObj);
      } else if (Object.keys(this.sortOptions).length > 0) {
        mongoQuery = mongoQuery.sort(this.sortOptions);
      }

      // Apply field projection
      const projection = this.buildProjection();
      if (projection) {
        mongoQuery = mongoQuery.select(projection);
      }

      // Create async iterable from cursor
      const cursor = mongoQuery.lean().cursor();
      const stampIso = (doc: T) => this.stampIsoDatesInPlace(doc);
      const asyncIterable = {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const doc of cursor) {
              yield stampIso(doc as T);
            }
          } catch (error) {
            if (error instanceof Error) {
              logger.error(`Stream iteration failed: ${error.message}`);
            } else {
              logger.error("Stream iteration failed with an unknown error", error);
            }
            throw error;
          }
        },
      };

      const meta = this.buildQueryMeta(startTime);
      return { success: true, data: asyncIterable, meta };
    } catch (error) {
      const dbError = this.createDatabaseError(
        error,
        "QUERY_STREAM_ERROR",
        "Failed to create query stream",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
  }

  async findOne(): Promise<DatabaseResult<T | null>> {
    const startTime = Date.now();
    try {
      const query = this.buildQuery();
      let mongoQuery = this.model.findOne(query);

      // Apply optimization hints
      if (this.optimizationHints?.maxExecutionTime) {
        mongoQuery = mongoQuery.maxTimeMS(this.optimizationHints.maxExecutionTime);
      }

      // Apply timeout
      if (this.timeoutMs) {
        mongoQuery = mongoQuery.maxTimeMS(this.timeoutMs);
      }

      // Apply field projection
      const projection = this.buildProjection();
      if (projection) {
        mongoQuery = mongoQuery.select(projection);
      }

      // Apply sorting (for consistent results when multiple docs match)
      if (this.multiSortOptions.length > 0) {
        const sortObj: Record<string, 1 | -1> = {};
        this.multiSortOptions.forEach(({ field, direction }) => {
          sortObj[field as string] = normalizeSortDirection(direction) === "asc" ? 1 : -1;
        });
        mongoQuery = mongoQuery.sort(sortObj);
      } else if (Object.keys(this.sortOptions).length > 0) {
        mongoQuery = mongoQuery.sort(this.sortOptions);
      }

      const result = await mongoQuery.lean().exec();

      if (!result) {
        const meta = this.buildQueryMeta(startTime);
        return { success: true, data: null, meta };
      }

      const meta = this.buildQueryMeta(startTime);
      return { success: true, data: this.stampIsoDatesInPlace(result as T), meta };
    } catch (error) {
      const dbError = this.createDatabaseError(
        error,
        "QUERY_FINDONE_ERROR",
        "Failed to find document",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
  }

  async findOneOrFail(): Promise<DatabaseResult<T>> {
    const result = await this.findOne();
    if (!result.success) {
      // The error object from findOne already has the correct shape
      return result;
    }
    if (result.data === null) {
      const dbError = this.createDatabaseError(
        new Error("Document not found"),
        "DOCUMENT_NOT_FOUND",
        "Required document not found",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
    return { success: true, data: result.data, meta: result.meta };
  }

  async updateMany(data: Partial<T>): Promise<DatabaseResult<{ modifiedCount: number }>> {
    const startTime = Date.now();
    try {
      const query = this.buildQuery();
      // createdAt is insert-only — never rewrite it through $set on updateMany.
      const {
        _id: _idOut,
        createdAt: _createdAt,
        ...updateData
      } = {
        ...data,
        updatedAt: nowISODateString(),
      } as any;
      const result = await this.model.updateMany(
        query,
        { $set: updateData },
        // 🐛 PARITY: `strict` would drop undeclared $set paths (dynamic fields).
        { cloneUpdate: false, strict: false },
      );
      const meta = this.buildQueryMeta(startTime);
      return {
        success: true,
        data: { modifiedCount: result.modifiedCount || 0 },
        meta,
      };
    } catch (error) {
      const dbError = this.createDatabaseError(
        error,
        "QUERY_UPDATE_MANY_ERROR",
        "Failed to update documents",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
  }

  async deleteMany(): Promise<DatabaseResult<{ deletedCount: number }>> {
    const startTime = Date.now();
    try {
      const query = this.buildQuery();
      const result = await this.model.deleteMany(query);
      const meta = this.buildQueryMeta(startTime);
      return {
        success: true,
        data: { deletedCount: result.deletedCount || 0 },
        meta,
      };
    } catch (error) {
      const dbError = this.createDatabaseError(
        error,
        "QUERY_DELETE_MANY_ERROR",
        "Failed to delete documents",
      );
      return {
        success: false,
        error: dbError,
        message: dbError.message,
      };
    }
  }
}
