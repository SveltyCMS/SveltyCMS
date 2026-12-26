/**
 * @file src/databases/mongodb/modules/crud-module.ts
 * @description CRUD operations module for MongoDB.
 */

import { DatabaseModule } from "../core/base-adapter";
import type {
  ICrudAdapter,
  DatabaseResult,
  QueryFilter,
  BaseQueryOptions,
  CountOptions,
  FindOptions,
  FindPageOptions,
  FindPageResult,
  EntityCreate,
  EntityUpdate,
  BaseEntity,
  DatabaseId,
} from "../db-interface";
import type { MongoAdapterCore } from "./adapter-core";
import { assertTenantContext, safeQuery, isMultiTenantMode } from "@src/utils/security/safe-query";
import { queryHasPredicate, UNFILTERED_DELETE_MESSAGE } from "@src/databases/core/relational-utils";
import { hasTenantBypass } from "../system-tenant-scope";
import { nowISODateString, toISOString } from "@utils/date";
import { serializeSuccessEnvelope } from "@utils/fast-json";
import { PROFILE_WRITE_ENABLED, profileMark } from "@utils/write-profiler";
import mongoose, { type Model, type UpdateQuery } from "mongoose";
import { createDatabaseError, generateId, processDates, validateId } from "./mongodb-utils";
import { isSystemTable } from "../core/drizzle-sql-helpers";
import {
  buildFindPageResult,
  DEFAULT_PAGE_SIZE,
  decodePageCursor,
  defaultPageSortOption,
  mergeKeysetFilter,
  normalizeSortDirection,
  resolvePageSort,
  shouldUseEstimateCount,
  withIdTiebreaker,
} from "../core/page-utils";
import { logger } from "@utils/logger";
import { applyLookupStatus, parseIdLookup } from "../core/query-primitives";
import { PUBLISHED_STATUS_LIST } from "@utils/security/publication-policy";
import { normalizeWriteConcern, type NormalizedWriteConcern } from "./adapter-core";
import { sanitizeAggregationPipeline } from "@src/utils/security/mongo-sanitize";
import { normalizeCollectionName } from "./mongodb-utils";

export class MongoCrudModule extends DatabaseModule<MongoAdapterCore> implements ICrudAdapter {
  private _repos: Map<string, MongoCrudMethods<any>> = new Map();

  private _getRepo(coll: string): MongoCrudMethods<any> {
    const normalizedColl = normalizeCollectionName(coll);
    if (this._repos.has(normalizedColl)) {
      return this._repos.get(normalizedColl)!;
    }

    const model = (this.adapter as any)._getOrCreateModel(normalizedColl);
    const repo = new MongoCrudMethods(model, this.adapter);
    this._repos.set(normalizedColl, repo);
    return repo;
  }

  async aggregate<R>(
    collection: string,
    pipeline: unknown[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<R[]>> {
    return this._getRepo(collection).aggregate(pipeline as any[], options);
  }

  async count<T extends BaseEntity>(
    collection: string,
    query?: QueryFilter<T>,
    options?: CountOptions,
  ): Promise<DatabaseResult<number>> {
    return this._getRepo(collection).count(query || {}, options);
  }

  async findPage<T extends BaseEntity>(
    collection: string,
    query?: QueryFilter<T>,
    options?: FindPageOptions<T>,
  ): Promise<DatabaseResult<FindPageResult<T>>> {
    return this._getRepo(collection).findPage(query || {}, options);
  }

  async delete(
    collection: string,
    id: DatabaseId,
    options?: BaseQueryOptions & { permanent?: boolean; userId?: DatabaseId },
  ): Promise<DatabaseResult<void>> {
    const res = await this._getRepo(collection).delete(id, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res;
  }

  async deleteMany<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    options?: BaseQueryOptions & { permanent?: boolean; userId?: DatabaseId },
  ): Promise<DatabaseResult<{ deletedCount: number }>> {
    const res = await this._getRepo(collection).deleteMany(query, options);
    if (res.success) {
      await this.adapter.invalidateQueryCache(collection, options?.tenantId);
      return {
        success: true as const,
        data: { deletedCount: res.data.deletedCount },
      };
    }
    return res as any;
  }

  async restore(
    collection: string,
    id: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<void>> {
    const res = await this._getRepo(collection).restore(id, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return { success: res.success, data: undefined } as any;
  }

  async exists<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    options?: BaseQueryOptions & { includeDeleted?: boolean },
  ): Promise<DatabaseResult<boolean>> {
    return this._getRepo(collection).exists(query, options);
  }

  async findByIds<T extends BaseEntity>(
    collection: string,
    ids: DatabaseId[],
    options?: FindOptions<T>,
  ): Promise<DatabaseResult<T[]>> {
    return this._getRepo(collection).findByIds(ids, options);
  }

  async findById<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    options?: FindOptions<T>,
  ): Promise<DatabaseResult<T | null>> {
    return this._getRepo(collection).findOne({ _id: id } as QueryFilter<T>, options);
  }

  async findPointWireStream(
    collection: string,
    id: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ wireBody: string; etag: string } | null>> {
    return this._getRepo(collection).findPointWireStream(collection, id, options);
  }

  async find<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    options: FindOptions<T> & {
      rawSql?: boolean;
      sql?: string;
      params?: any[];
      tx?: any;
    } = {},
  ): Promise<DatabaseResult<T[]>> {
    if (options.rawSql) {
      return {
        success: false,
        message: "rawSql not supported in MongoDB",
        error: {
          code: "NOT_SUPPORTED",
          message: "rawSql not supported in MongoDB",
        },
      };
    }
    return this.findMany(collection, query, options);
  }

  async findMany<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    options?: FindOptions<T>,
  ): Promise<DatabaseResult<T[]>> {
    return this._getRepo(collection).findMany(query, options);
  }

  async streamMany<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    options?: FindOptions<T>,
  ): Promise<DatabaseResult<AsyncIterable<T>>> {
    return this._getRepo(collection).streamMany(query, options);
  }

  async findOne<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    options?: FindOptions<T>,
  ): Promise<DatabaseResult<T | null>> {
    return this._getRepo(collection).findOne(query, options);
  }

  async insert<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>> {
    const res = await this._getRepo(collection).insert(data, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res;
  }

  async insertMany<T extends BaseEntity>(
    collection: string,
    data: EntityCreate<T>[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T[]>> {
    const res = await this._getRepo(collection).insertMany(data, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res;
  }

  async update<T extends BaseEntity>(
    collection: string,
    id: DatabaseId,
    data: EntityUpdate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>> {
    const res = await this._getRepo(collection).update(id, data, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res;
  }

  async updateMany<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    data: EntityUpdate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    const res = await this._getRepo(collection).updateMany(query, data, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res;
  }

  async upsert<T extends BaseEntity>(
    collection: string,
    query: QueryFilter<T>,
    data: EntityCreate<T>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>> {
    const res = await this._getRepo(collection).upsert(query, data, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res;
  }

  async upsertMany<T extends BaseEntity>(
    collection: string,
    items: Array<{ query: QueryFilter<T>; data: EntityCreate<T> }>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T[] | { upsertedCount: number; modifiedCount: number }>> {
    const res = await this._getRepo(collection).upsertMany(items, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res as any;
  }

  /**
   * 🚀 ATOMIC INCREMENT: Delegates to the repo's native `$inc` implementation.
   */
  async atomicIncrement(
    collection: string,
    id: DatabaseId,
    field: string,
    amount: number,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Record<string, unknown>>> {
    const res = await this._getRepo(collection).atomicIncrement(id, field, amount, options);
    if (res.success) await this.adapter.invalidateQueryCache(collection, options?.tenantId);
    return res;
  }
}

// --- Merged from crud-methods.ts ---

/**
 * Native `collection.findOne` may return a BSON ObjectId `_id`. Stringify so
 * REST JSON.stringify stays a plain UUID and does not walk a Buffer.
 */
function plainNativeDoc<T>(raw: unknown): T {
  if (!raw || typeof raw !== "object") return raw as T;
  const id = (raw as { _id?: unknown })._id;
  if (id && typeof id === "object" && (id as { _bsontype?: string })._bsontype === "ObjectId") {
    return { ...(raw as Record<string, unknown>), _id: String(id) } as T;
  }
  return raw as T;
}

/**
 * Normalize any accepted sort spec — `"-field"` string, `{ field: -1 }` object,
 * or arrays of strings / `[field, dir]` tuples / `{ field, direction }` objects —
 * into the `{ field: 1 | -1 }` form `$sort` expects, preserving key order.
 * Must consume the spec EXACTLY like mongoose `.sort()` (including the `_id`
 * tiebreaker `withIdTiebreaker` appends), or the facet page orders differently
 * from the two-query path inside tie groups.
 */
function toMongoSortSpec(sort: unknown): Record<string, 1 | -1> {
  const out: Record<string, 1 | -1> = {};
  if (!sort) return out;
  if (typeof sort === "string") {
    for (const token of sort.trim().split(/\s+/)) {
      if (!token) continue;
      const desc = token.startsWith("-");
      out[desc ? token.slice(1) : token] = desc ? -1 : 1;
    }
    return out;
  }
  if (Array.isArray(sort)) {
    for (const entry of sort) {
      if (typeof entry === "string") {
        const desc = entry.startsWith("-");
        out[desc ? entry.slice(1) : entry] = desc ? -1 : 1;
      } else if (Array.isArray(entry) && entry.length >= 1) {
        out[String(entry[0])] = normalizeSortDirection(entry[1]) === "asc" ? 1 : -1;
      } else if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const field = String(rec.field ?? rec.column ?? "");
        if (!field) continue;
        const dir = rec.direction ?? rec.dir ?? rec.order;
        out[field] = normalizeSortDirection(dir) === "asc" ? 1 : -1;
      }
    }
    return out;
  }
  if (typeof sort === "object") {
    for (const [field, dir] of Object.entries(sort as Record<string, unknown>)) {
      out[field] = normalizeSortDirection(dir) === "asc" ? 1 : -1;
    }
    return out;
  }
  return out;
}

/**
 * ISO-STRING DATE COLUMNS - coerce a JS `Date` filter value to the stored form.
 *
 * Mongo stores most date-ish fields as ISO strings (`schema.ts`: `type: String`,
 * default `nowISODateString()`), while a few are real Dates (auth-session
 * `expires`, auth-user `expiresAt`). Comparing a Date against a String field
 * matches nothing (BSON type order: String 2 < Date 9), so a media filter such as
 * `{createdAt: {$gte: new Date(...)}}` silently returns [].
 *
 * The SQL side solves this per column in `coerceDateColumnValue`
 * (drizzle-sql-helpers.ts). This is the Mongo twin: coerce ONLY when the model's
 * schema path is a String - genuine Date paths keep the Date object.
 */
function coerceFilterDates(model: unknown, filter: Record<string, unknown>): void {
  // Bound call: `schema.path` reads `this.paths`, so an unbound reference throws
  // a TypeError for every findMany (500s across the mongo suite).
  const pathOf = (name: string): { instance?: string } | null | undefined =>
    (
      model as { schema?: { path?: (n: string) => { instance?: string } | null } } | null
    )?.schema?.path?.(name);
  const walk = (node: Record<string, unknown>): void => {
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (key === "$and" || key === "$or" || key === "$nor") {
        if (Array.isArray(value)) {
          for (const sub of value) {
            if (sub && typeof sub === "object") walk(sub as Record<string, unknown>);
          }
        }
        continue;
      }
      if (key.startsWith("$")) continue;
      // Coerce UNLESS the model declares a real Date path: mongo storage in this
      // codebase is ISO strings by default (schema.ts `type: String`), and the
      // declared exceptions are the auth session/user expiry fields. An unknown
      // path (native wrapper without a mongoose schema) is treated as string.
      const isDatePath = pathOf?.(key)?.instance === "Date";
      if (isDatePath) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          walk(value as Record<string, unknown>);
        }
        continue;
      }
      if (value instanceof Date) {
        node[key] = value.toISOString();
        continue;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const ops = value as Record<string, unknown>;
        for (const op of Object.keys(ops)) {
          if (!op.startsWith("$")) continue;
          const opValue = ops[op];
          if (opValue instanceof Date) ops[op] = opValue.toISOString();
          else if (Array.isArray(opValue)) {
            ops[op] = opValue.map((i: unknown) => (i instanceof Date ? i.toISOString() : i));
          }
        }
      }
    }
  };
  walk(filter);
}

/**
 * Deep-clones aggregation pipeline stages so tenant injection and date coercion
 * never mutate the caller-owned pipeline (including nested `$lookup`/`$facet`
 * sub-pipelines).
 */
function clonePipelineValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((item) => clonePipelineValue(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    out[key] = clonePipelineValue(nested);
  }
  return out as T;
}

export interface MongoQueryMapper {
  mapQuery(query: Record<string, unknown>): unknown;
}

interface SchemaPathLike {
  instance?: string;
  options?: { type?: unknown };
  _userProvidedOptions?: { unique?: boolean };
}

interface AggregationStage {
  $match?: Record<string, unknown>;
  $lookup?: { pipeline?: Record<string, unknown>[] };
  $unionWith?: string | { coll?: string; pipeline?: Record<string, unknown>[] };
  [key: string]: unknown;
}

type MongoReadOptions = {
  readConcern?: NonNullable<NonNullable<BaseQueryOptions["hints"]>["mongo"]>["readConcern"];
  readPreference?: NonNullable<NonNullable<BaseQueryOptions["hints"]>["mongo"]>["readPreference"];
};

type RawWriteOptions = {
  writeConcern?: NormalizedWriteConcern;
};

export class MongoCrudMethods<T extends BaseEntity> {
  public readonly model: Model<T>;
  protected readonly adapter: MongoQueryMapper;
  private _skipDateWalk: boolean | null = null;
  private _uniqueFields: Set<string> | null = null;

  constructor(model: Model<T>, adapter: MongoQueryMapper) {
    this.model = model;
    this.adapter = adapter;
  }

  private mapQuery(query: Record<string, unknown>): Record<string, unknown> {
    return this.adapter.mapQuery(query) as Record<string, unknown>;
  }

  private buildReadOptions(options?: BaseQueryOptions): MongoReadOptions {
    const readOptions: MongoReadOptions = {};
    if (options?.hints?.mongo?.readConcern) {
      readOptions.readConcern = options.hints.mongo.readConcern;
    }
    if (options?.hints?.mongo?.readPreference) {
      readOptions.readPreference = options.hints.mongo.readPreference;
    }
    return readOptions;
  }

  private buildBulkOptions(options: BaseQueryOptions): mongoose.MongooseBulkWriteOptions {
    const ordered = options.ordered ?? options.hints?.mongo?.ordered ?? false;
    const writeConcern = this.resolveWriteConcern(options);
    return {
      ordered,
      ...(writeConcern ? { writeConcern } : {}),
    } as mongoose.MongooseBulkWriteOptions;
  }

  /**
   * Run an operation against the native MongoDB driver collection when available,
   * logging and falling back to the Mongoose model on driver error (unless
   * `shouldFallback` opts to rethrow, e.g. duplicate-key errors on `insertOne`).
   */
  /**
   * Shared date coercion for every read/aggregate filter path. Mongo stores most
   * date-ish fields as ISO strings, so JS `Date` filters must be converted once
   * after `mapQuery` (see `coerceFilterDates`).
   */
  private coerceFilterDates(filter: Record<string, unknown>): Record<string, unknown> {
    coerceFilterDates(this.model, filter);
    return filter;
  }

  /** Recursively coerces `$match` filters inside aggregation pipelines (including nested stages). */
  private coercePipelineDates(pipeline: unknown[]): void {
    for (const stage of pipeline) {
      if (!stage || typeof stage !== "object" || Array.isArray(stage)) continue;
      const record = stage as Record<string, unknown>;
      const match = record.$match;
      if (match && typeof match === "object" && !Array.isArray(match)) {
        this.coerceFilterDates(match as Record<string, unknown>);
      }
      const lookup = record.$lookup;
      if (lookup && typeof lookup === "object" && !Array.isArray(lookup)) {
        const nested = (lookup as { pipeline?: unknown }).pipeline;
        if (Array.isArray(nested)) this.coercePipelineDates(nested);
      }
      const union = record.$unionWith;
      if (union && typeof union === "object" && !Array.isArray(union)) {
        const nested = (union as { pipeline?: unknown }).pipeline;
        if (Array.isArray(nested)) this.coercePipelineDates(nested);
      }
      const facet = record.$facet;
      if (facet && typeof facet === "object" && !Array.isArray(facet)) {
        for (const branch of Object.values(facet as Record<string, unknown>)) {
          if (Array.isArray(branch)) this.coercePipelineDates(branch);
        }
      }
    }
  }

  /**
   * Deep-clones an aggregation pipeline, injects the mandatory tenant/soft-delete
   * `$match` into the pipeline and every nested `$lookup.pipeline`,
   * `$unionWith.pipeline` and `$facet` sub-pipeline, coerces dates and runs the
   * aggregation sanitizer (blocking `$where`/`$function`/`$accumulator`).
   */
  private prepareAggregationPipeline(
    pipeline: unknown[],
    tenantFilter: Record<string, unknown>,
  ): AggregationStage[] {
    const securePipeline = clonePipelineValue(pipeline as AggregationStage[]);

    const inject = (stages: AggregationStage[]): void => {
      for (const stage of stages) {
        if (!stage || typeof stage !== "object") continue;

        const lookup = stage.$lookup;
        if (lookup && typeof lookup === "object" && !Array.isArray(lookup)) {
          const lookupRecord = lookup as Record<string, unknown>;
          if (Array.isArray(lookupRecord.pipeline)) {
            lookupRecord.pipeline.unshift({ $match: clonePipelineValue(tenantFilter) });
            inject(lookupRecord.pipeline as AggregationStage[]);
          } else {
            // Equality-form $lookup ({ from, localField, foreignField, as }):
            // MongoDB 5.0+ supports a concise sub-pipeline alongside equality
            // fields, ensuring joined documents are tenant/soft-delete scoped.
            lookupRecord.pipeline = [{ $match: clonePipelineValue(tenantFilter) }];
          }
        }

        const graphLookup = stage.$graphLookup;
        if (graphLookup && typeof graphLookup === "object" && !Array.isArray(graphLookup)) {
          const glRecord = graphLookup as Record<string, unknown>;
          const existingMatch = glRecord.restrictSearchWithMatch;
          const clonedTenant = clonePipelineValue(tenantFilter);
          if (existingMatch && typeof existingMatch === "object" && !Array.isArray(existingMatch)) {
            glRecord.restrictSearchWithMatch = { $and: [existingMatch, clonedTenant] };
          } else {
            glRecord.restrictSearchWithMatch = clonedTenant;
          }
        }

        const union = stage.$unionWith;
        if (typeof union === "string") {
          stage.$unionWith = {
            coll: union,
            pipeline: [{ $match: clonePipelineValue(tenantFilter) }],
          };
        } else if (union && typeof union === "object" && !Array.isArray(union)) {
          const unionRecord = union as { coll?: string; pipeline?: unknown };
          if (Array.isArray(unionRecord.pipeline)) {
            unionRecord.pipeline.unshift({ $match: clonePipelineValue(tenantFilter) });
            inject(unionRecord.pipeline as AggregationStage[]);
          } else {
            stage.$unionWith = {
              ...unionRecord,
              pipeline: [{ $match: clonePipelineValue(tenantFilter) }],
            };
          }
        }

        const facet = stage.$facet;
        if (facet && typeof facet === "object" && !Array.isArray(facet)) {
          for (const branch of Object.values(facet as Record<string, unknown>)) {
            if (Array.isArray(branch)) {
              branch.unshift({ $match: clonePipelineValue(tenantFilter) });
              inject(branch as AggregationStage[]);
            }
          }
        }
      }
    };

    inject(securePipeline);
    securePipeline.unshift({ $match: clonePipelineValue(tenantFilter) });
    this.coercePipelineDates(securePipeline);
    return sanitizeAggregationPipeline(securePipeline);
  }

  /** Resolves `allowDiskUse` (default true for MongoDB 8/9 memory-cap safety). */
  private resolveAllowDiskUse(options: BaseQueryOptions): boolean {
    const hint = (options as { allowDiskUse?: unknown }).allowDiskUse;
    if (typeof hint === "boolean") return hint;
    const mongoHint = (options.hints?.mongo as { allowDiskUse?: unknown } | undefined)
      ?.allowDiskUse;
    if (typeof mongoHint === "boolean") return mongoHint;
    const raw = process.env.MONGODB_ALLOW_DISK_USE;
    if (raw === undefined || raw.trim() === "") return true;
    const normalized = raw.trim().toLowerCase();
    if (["false", "0", "off", "no"].includes(normalized)) return false;
    if (["true", "1", "on", "yes"].includes(normalized)) return true;
    logger.warn(`[MongoDB] Invalid MONGODB_ALLOW_DISK_USE="${raw}" — defaulting to true.`);
    return true;
  }

  private async withNativeCollection<R>(
    op: string,
    isAvailable: () => boolean,
    rawFn: () => Promise<R>,
    fallbackFn: () => Promise<R>,
    shouldFallback?: (err: unknown) => boolean,
  ): Promise<R> {
    if (isAvailable()) {
      try {
        return await rawFn();
      } catch (rawErr) {
        if (shouldFallback && !shouldFallback(rawErr)) {
          throw rawErr;
        }
        logger.debug(`[MongoCrud] raw ${op} fell back to Mongoose model:`, rawErr);
      }
    }
    return fallbackFn();
  }

  private getUniqueFields(): Set<string> {
    if (this._uniqueFields !== null) return this._uniqueFields;
    const set = new Set<string>();
    try {
      const schemaPaths = this.model.schema?.paths;
      if (schemaPaths) {
        for (const [path, definition] of Object.entries(schemaPaths)) {
          if ((definition as unknown as SchemaPathLike)._userProvidedOptions?.unique) {
            set.add(path);
          }
        }
      }
      if (typeof this.model.schema?.indexes === "function") {
        const indexes = this.model.schema.indexes();
        for (const [indexFields, options] of indexes) {
          if ((options as { unique?: boolean } | undefined)?.unique) {
            Object.keys(indexFields).forEach((field) => set.add(field));
          }
        }
      }
    } catch (err) {
      logger.debug("[MongoCrud] Failed to inspect unique schema paths:", err);
    }
    this._uniqueFields = set;
    return set;
  }

  /**
   * Resolve MongoDB writeConcern: explicit per-query hint wins; falls back to
   * MONGO_WRITE_CONCERN / MONGODB_WRITE_CONCERN environment variable (e.g. 1, 0, "majority").
   * Always normalized to `{ w, j, wtimeout }` for Mongoose bulk options and raw driver paths.
   */
  private resolveWriteConcern(options?: BaseQueryOptions): NormalizedWriteConcern | undefined {
    const explicit = options?.hints?.mongo?.writeConcern;
    if (explicit !== undefined) return normalizeWriteConcern(explicit);
    const env = process.env.MONGO_WRITE_CONCERN || process.env.MONGODB_WRITE_CONCERN;
    if (!env || env.trim() === "") return undefined;
    const trimmed = env.trim();
    const num = Number(trimmed);
    return normalizeWriteConcern(Number.isFinite(num) ? num : trimmed);
  }

  /**
   * Builds native MongoDB driver command options (`writeConcern`) for raw
   * `this.model.collection.*` calls, handling both scalar (`1`, `"majority"`)
   * and object (`{ w, wtimeout, j }`) hints through the shared normalizer.
   */
  private rawWriteOptions(options?: BaseQueryOptions): RawWriteOptions {
    const writeConcern = this.resolveWriteConcern(options);
    return writeConcern ? { writeConcern } : {};
  }

  /**
   * 🛡️ ENTERPRISE `_id` CONTRACT — O(1) gate on every entry write (parity
   * with the SQL adapters): dynamic collection tables accept only UUIDv4 ids
   * (32-hex dash-less or 36-dashed); system tables (content_nodes, auth_*, …)
   * keep slug-friendly ids. Pre-compiled regex + cached system set.
   */
  private invalidEntryId(id: unknown): DatabaseResult<never> | null {
    if (id === undefined || id === null) return null;
    const name = this.model.modelName;
    if (isSystemTable(name) || (typeof name === "string" && name.startsWith("plugin_")))
      return null;
    if (typeof id !== "string" || !validateId(id)) {
      return {
        success: false,
        message: `Invalid _id format for "${this.model.modelName}": expected UUIDv4 (32 hex or 36 dashed chars)`,
        error: {
          code: "INVALID_ID_FORMAT",
          message: "_id must be a UUIDv4 string (32 hex or 36 dashed chars)",
        },
      };
    }
    return null;
  }

  /**
   * Content collections use generic strict:false schemas and store timestamps
   * as ISO strings (nowISODateString) — processDates' deep walk finds nothing
   * and is pure CPU. Detect once per model and bypass on hot paths.
   */
  protected mapDates<T2>(data: T2): T2 {
    if (this._skipDateWalk === null) {
      try {
        const schema = this.model.schema as unknown as
          | {
              paths?: Record<string, SchemaPathLike>;
              strict?: boolean;
              $isMongooseArray?: boolean;
            }
          | undefined;
        const paths = schema?.paths ?? {};
        const hasDatePaths = Object.values(paths).some(
          (p) => p?.instance === "Date" || p?.options?.type === Date,
        );
        const isGeneric =
          schema?.strict === false ||
          Object.keys(paths).length <= 5 ||
          Boolean(schema?.$isMongooseArray);
        this._skipDateWalk = !hasDatePaths && isGeneric;
      } catch (err) {
        logger.debug("[MongoCrud] Failed to inspect date schema paths:", err);
        this._skipDateWalk = false;
      }
    }
    if (this._skipDateWalk) return data;
    return processDates(data);
  }

  async findOne(
    query: QueryFilter<T>,
    options: FindOptions<T> = {},
  ): Promise<DatabaseResult<T | null>> {
    const startTime = performance.now();
    try {
      // 🚀 ULTRA FAST PATH: shared isIdLookupQuery (SQL + Mongo parity).
      // Multi-tenant: require tenantId on options or query. Single-tenant: allow bare _id.
      if (
        !options.includeDeleted &&
        !options.bypassSafeQuery &&
        this.model.collection?.name !== "auth_tokens" &&
        this.model.collection?.name !== "sessions"
      ) {
        const lookup = parseIdLookup(query);
        if (lookup) {
          const effectiveTenant = options.tenantId ?? lookup.tenantId;
          if (effectiveTenant || !isMultiTenantMode()) {
            const filter: Record<string, unknown> = { _id: lookup.id };
            if (effectiveTenant) filter.tenantId = effectiveTenant;

            const projection = options.fields?.length
              ? Object.fromEntries(options.fields.map((f) => [f, 1]))
              : undefined;
            const result = await this.model.collection.findOne(filter, { projection });
            const data =
              !result || (result as { isDeleted?: boolean }).isDeleted === true
                ? null
                : applyLookupStatus(this.mapDates(plainNativeDoc<T>(result)), lookup);
            if (options.skipMeta) return { success: true, data };
            return {
              success: true,
              data,
              meta: { executionTime: performance.now() - startTime },
            };
          }
        }
      }

      const secureQuery = this.mapQuery(
        safeQuery(query, options.tenantId as string, {
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );
      // Date -> ISO string for String-typed date columns (see coerceFilterDates).
      coerceFilterDates(this.model, secureQuery);

      const queryOptions = this.buildReadOptions(options);
      const projection = options.fields?.length
        ? Object.fromEntries(options.fields.map((f) => [f, 1]))
        : undefined;

      // 🚀 Driver Fast-Path: bypass Mongoose Query instantiation when native collection is available
      const result = await this.withNativeCollection<T | null>(
        "findOne",
        () =>
          typeof this.model.collection?.findOne === "function" &&
          this.model.collection.name !== "auth_tokens" &&
          this.model.collection.name !== "sessions",
        async () => {
          const rawDoc = await this.model.collection.findOne(secureQuery, {
            ...queryOptions,
            ...(projection ? { projection } : {}),
          });
          return rawDoc ? plainNativeDoc<T>(rawDoc) : null;
        },
        () =>
          this.model
            .findOne(
              secureQuery,
              options.fields?.join(" "),
              queryOptions as mongoose.QueryOptions<T>,
            )
            .lean<T>()
            .exec(),
      );

      const meta = { executionTime: performance.now() - startTime };
      if (!result) {
        return { success: true, data: null, meta };
      }
      return { success: true, data: this.mapDates(result), meta };
    } catch (error) {
      return {
        success: false,
        message: `Failed to find document in ${this.model.modelName}`,
        error: createDatabaseError(
          error,
          "FIND_ONE_ERROR",
          `Failed to find document in ${this.model.modelName}`,
        ),
      };
    }
  }

  /**
   * Direct-to-Wire point stream for MongoDB: builds the `{ success, data }` JSON
   * envelope in JS around a driver-level `collection.findOne` with a system-column
   * exclusion projection. MongoDB has no engine-side JSON to stream, so the gain
   * over `findOne` is avoiding Mongoose hydration — not `JSON.stringify`.
   */
  async findPointWireStream(
    _collection: string,
    id: DatabaseId,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<{ wireBody: string; etag: string } | null>> {
    try {
      // Fail closed on a missing tenant, exactly like `findOne`.
      const filter = this.mapQuery(
        safeQuery({ _id: id } as unknown as QueryFilter<T>, options.tenantId as string, {
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
        }),
      );
      this.coerceFilterDates(filter);
      // Wire Plane publication guarantee: express it in the query (see `requirePublished`).
      if (options.requirePublished === true) filter.status = { $in: PUBLISHED_STATUS_LIST };

      const rawDoc = await this.model.collection.findOne(filter, {
        projection: { _collection: 0, tenantId: 0, createdAt: 0, isDeleted: 0 },
      });
      if (!rawDoc) {
        // Definitive not-found — same signal as the SQL adapters' wire stream so
        // the read lane can skip its Domain-Plane re-query (see
        // handle-collection-read-lane.ts).
        return {
          success: false,
          message: "Entry not found",
          error: { code: "RECORD_NOT_FOUND", message: "Entry not found" },
        };
      }

      const doc = plainNativeDoc<Record<string, unknown>>(rawDoc);
      const updatedAt = doc.updatedAt ? toISOString(doc.updatedAt) : "";
      delete doc.updatedAt;
      const wireBody = serializeSuccessEnvelope(JSON.stringify(doc));
      const etag = `"${String(id)}-${updatedAt}"`;
      return { success: true, data: { wireBody, etag } };
    } catch (err: unknown) {
      const errMessage = (err as { message?: string } | null)?.message;
      const message =
        errMessage || `Failed to stream point wire payload from ${this.model.modelName}`;
      return {
        success: false,
        message,
        error: createDatabaseError(err, "FIND_POINT_WIRE_STREAM_FAILED", message),
      };
    }
  }

  async findByIds(ids: DatabaseId[], options: FindOptions<T> = {}): Promise<DatabaseResult<T[]>> {
    const startTime = performance.now();
    try {
      // Always route through safeQuery for tenant isolation enforcement.
      // No fast-path bypass — multi-tenant data leakage is non-negotiable.
      const secureQuery = this.mapQuery(
        safeQuery({ _id: { $in: ids } } as unknown as QueryFilter<T>, options.tenantId as string, {
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );
      this.coerceFilterDates(secureQuery);

      // 🚀 DRIVER FAST PATH: Batch lookup by _id directly via collection.find()
      if (
        !options.includeDeleted &&
        !options.bypassSafeQuery &&
        !options.hints?.mongo?.readConcern &&
        !options.hints?.mongo?.readPreference &&
        this.model.collection
      ) {
        const effectiveTenant = options.tenantId;
        if (effectiveTenant || !isMultiTenantMode()) {
          const filter: Record<string, unknown> = { _id: { $in: ids }, isDeleted: { $ne: true } };
          if (effectiveTenant) filter.tenantId = effectiveTenant;

          const projection = options.fields?.length
            ? Object.fromEntries(options.fields.map((f) => [f, 1]))
            : undefined;

          const cursor = this.model.collection.find(filter, { projection });
          const rawDocs = await cursor.toArray();
          const data = this.mapDates(rawDocs.map((doc) => plainNativeDoc<T>(doc)));
          return {
            success: true,
            data,
            meta: { executionTime: performance.now() - startTime },
          };
        }
      }

      const queryOptions = this.buildReadOptions(options);

      const results = await this.model
        .find(
          secureQuery,
          options.fields?.join(" ") || "",
          queryOptions as mongoose.QueryOptions<T>,
        )
        .lean<T[]>()
        .exec();
      return {
        success: true,
        data: this.mapDates(results),
        meta: { executionTime: performance.now() - startTime },
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to find documents in ${this.model.modelName}`,
        error: createDatabaseError(
          error,
          "FIND_BY_IDS_ERROR",
          `Failed to find documents in ${this.model.modelName}`,
        ),
      };
    }
  }

  async findMany(
    query: QueryFilter<T>,
    options: FindOptions<T> = {},
  ): Promise<DatabaseResult<T[]>> {
    const startTime = performance.now();
    try {
      // 🚀 ULTRA FAST PATH: pure {_id} / {_id,tenantId} → findOne lean (skips
      // safeQuery + mapQuery + cursor chain — same shape as SQL adapters).
      if (
        !options.includeDeleted &&
        !options.bypassSafeQuery &&
        !options.sort &&
        !options.offset &&
        this.model.collection?.name !== "auth_tokens" &&
        this.model.collection?.name !== "sessions"
      ) {
        const lookup = parseIdLookup(query);
        if (lookup) {
          const effectiveTenant = options.tenantId ?? lookup.tenantId;
          if (effectiveTenant || !isMultiTenantMode()) {
            const filter: Record<string, unknown> = { _id: lookup.id };
            if (effectiveTenant) filter.tenantId = effectiveTenant;

            const projection = options.fields?.length
              ? Object.fromEntries(options.fields.map((f) => [f, 1]))
              : undefined;
            const result = await this.model.collection.findOne(filter, { projection });
            const mapped =
              !result || (result as { isDeleted?: boolean }).isDeleted === true
                ? null
                : applyLookupStatus(this.mapDates(plainNativeDoc<T>(result)), lookup);
            const data = mapped ? [mapped] : [];
            if (options.skipMeta) return { success: true, data };
            return {
              success: true,
              data,
              meta: { executionTime: performance.now() - startTime },
            };
          }
        }
      }

      const secureQuery = this.mapQuery(
        safeQuery(query, options.tenantId as string, {
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );

      // Date -> ISO string for date columns stored as strings (see coerceFilterDates).
      coerceFilterDates(this.model, secureQuery);
      // Convert sort options if they exist
      const sort = options.sort;
      const queryOptions = this.buildReadOptions(options);

      // 🚀 Driver Fast-Path: bypass Mongoose Query instantiation when native collection is available
      const results = await this.withNativeCollection<T[]>(
        "find",
        () =>
          typeof this.model.collection?.find === "function" &&
          this.model.collection.name !== "auth_tokens" &&
          this.model.collection.name !== "sessions",
        async () => {
          const projection = options.fields?.length
            ? Object.fromEntries(options.fields.map((f) => [f, 1]))
            : undefined;
          let cursor = this.model.collection.find(secureQuery, {
            ...queryOptions,
            ...(projection ? { projection } : {}),
          });
          if (sort && Object.keys(sort).length > 0) {
            cursor = cursor.sort(sort);
          }
          if (options.offset && options.offset > 0) {
            cursor = cursor.skip(options.offset);
          }
          cursor = cursor.limit(options.limit || 1000);
          return (await cursor.toArray()) as unknown as T[];
        },
        () =>
          this.model
            .find(
              secureQuery,
              options.fields?.join(" ") || "",
              queryOptions as mongoose.QueryOptions<T>,
            )
            .sort(sort || {})
            .skip(options.offset ?? 0)
            .limit(options.limit || 1000)
            .lean<T[]>()
            .exec(),
      );
      return {
        success: true,
        data: this.mapDates(results),
        meta: { executionTime: performance.now() - startTime },
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to find documents in ${this.model.modelName}`,
        error: createDatabaseError(
          error,
          "FIND_MANY_ERROR",
          `Failed to find documents in ${this.model.modelName}`,
        ),
      };
    }
  }

  async streamMany(
    query: QueryFilter<T>,
    options: FindOptions<T> = {},
  ): Promise<DatabaseResult<AsyncIterable<T>>> {
    try {
      const secureQuery = this.mapQuery(
        safeQuery(query, options.tenantId as string, {
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );
      this.coerceFilterDates(secureQuery);

      const mapDates = (doc: unknown) => this.mapDates(doc) as T;
      const allowDiskUse = this.resolveAllowDiskUse(options);
      const batchSize = options.hints?.batchSize;
      const maxTimeMS = options.hints?.maxExecutionTime;
      const rawCollection = this.model.collection as
        | {
            find?: (
              filter: Record<string, unknown>,
              options?: Record<string, unknown>,
            ) => AsyncIterable<unknown>;
          }
        | undefined;

      let cursor: AsyncIterable<unknown>;
      if (rawCollection && typeof rawCollection.find === "function") {
        const projection = options.fields?.length
          ? Object.fromEntries(options.fields.map((field) => [field, 1]))
          : undefined;
        const sortSpec = options.sort ? toMongoSortSpec(options.sort) : undefined;
        cursor = rawCollection.find(secureQuery, {
          allowDiskUse,
          ...(projection ? { projection } : {}),
          ...(sortSpec && Object.keys(sortSpec).length > 0 ? { sort: sortSpec } : {}),
          ...(options.offset && options.offset > 0 ? { skip: options.offset } : {}),
          ...(typeof options.limit === "number" && options.limit > 0
            ? { limit: options.limit }
            : {}),
          ...(typeof batchSize === "number" && batchSize > 0 ? { batchSize } : {}),
          ...(typeof maxTimeMS === "number" && maxTimeMS > 0 ? { maxTimeMS } : {}),
        });
      } else {
        let streamQuery = this.model
          .find(secureQuery, options.fields?.join(" ") || "")
          .sort(options.sort || {})
          .skip(options.offset ?? 0)
          .lean();
        // No silent 1000-row cap — exports and scans must stream until exhausted
        // unless the caller passed an explicit limit.
        if (typeof options.limit === "number" && options.limit > 0) {
          streamQuery = streamQuery.limit(options.limit);
        }
        cursor = streamQuery.cursor() as unknown as AsyncIterable<unknown>;
      }

      const generator = async function* () {
        for await (const doc of cursor) {
          yield mapDates(doc);
        }
      };

      return { success: true, data: generator() as AsyncIterable<T> };
    } catch (error) {
      return {
        success: false,
        message: "Streaming failed",
        error: createDatabaseError(error, "STREAM_MANY_ERROR", "Streaming failed"),
      };
    }
  }

  async insert(data: EntityCreate<T>, options: BaseQueryOptions = {}): Promise<DatabaseResult<T>> {
    const startTime = performance.now();
    try {
      // Fix: removed includeDeleted: true from insert safeQuery (copy-paste error)
      const secureData = safeQuery(data as Record<string, unknown>, options.tenantId as string, {
        systemScope: options.systemScope,
        bypassSafeQuery: options.bypassSafeQuery,
      });

      const invalid = this.invalidEntryId(secureData._id);
      if (invalid) return invalid;

      const now = nowISODateString();
      const doc = {
        ...secureData,
        _id: (secureData._id as string) || generateId(),
        createdAt: now,
        updatedAt: now,
        isDeleted: false,
      } as unknown as T;

      const writeConcern = this.resolveWriteConcern(options);

      // 🚀 insertOne avoids Mongoose Document construction + full validation graph
      // (parity with SQL prepareValues + INSERT — validation stays at LocalCMS layer)
      const inserted = await this.withNativeCollection<T>(
        "insertOne",
        () => typeof this.model.collection?.insertOne === "function",
        async () => {
          // 🔬 Parity with the SQL engines' `db:ins:stmt` (see the PostgreSQL adapter): one
          // mark per driver statement, so N = Σ db:*:stmt ÷ ns:persist and per-statement
          // latency compare across all four adapters.
          const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:ins:stmt") : null;
          await this.model.collection.insertOne(
            doc as unknown as Parameters<typeof this.model.collection.insertOne>[0],
            this.rawWriteOptions(options),
          );
          mStmt?.();
          return options.skipReturning === true ? doc : this.mapDates(doc);
        },
        async () => {
          const mongooseDoc = new this.model(doc);
          const saveOptions: mongoose.SaveOptions = {};
          if (writeConcern?.w !== undefined) saveOptions.w = writeConcern.w;
          if (writeConcern?.wtimeout !== undefined) saveOptions.wtimeout = writeConcern.wtimeout;
          if (writeConcern?.j !== undefined) saveOptions.j = writeConcern.j;
          const result = await mongooseDoc.save(saveOptions);
          return this.mapDates(result.toObject() as T);
        },
        (insertErr) =>
          (insertErr as { code?: unknown } | null)?.code !== 11_000 &&
          Boolean(this.model.schema) &&
          Object.keys(this.model.schema.paths || {}).length > 2,
      );

      return {
        success: true,
        data: inserted,
        meta: { executionTime: performance.now() - startTime },
      };
    } catch (error) {
      if (error instanceof mongoose.mongo.MongoServerError && error.code === 11_000) {
        return {
          success: false,
          message: "Duplicate key error",
          error: createDatabaseError(error, "UNIQUE_CONSTRAINT_VIOLATION", "Duplicate key error"),
        };
      }
      return {
        success: false,
        message: "Insert failed",
        error: createDatabaseError(error, "INSERT_ERROR", "Insert failed"),
      };
    }
  }

  async insertMany(
    data: EntityCreate<T>[],
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T[]>> {
    const startTime = performance.now();
    try {
      if (data.length === 0) return { success: true, data: [] };

      for (const item of data) {
        const invalid = this.invalidEntryId((item as Record<string, unknown>)?._id);
        if (invalid) return invalid;
      }

      const now = nowISODateString();
      const ops = data.map((d) => {
        const secureData = safeQuery(d as Record<string, unknown>, options.tenantId as string, {
          systemScope: options.systemScope,
          bypassSafeQuery: options.bypassSafeQuery,
        });

        // Preserve an explicitly supplied timestamp: bulk imports (migration,
        // smart-importer) and the parity suite hand over createdAt/updatedAt and
        // every other adapter keeps them. Stamping `now` here made mongo diverge
        // from sqlite/mariadb/postgres and broke the media date-floor pushdown.
        const createdAt = (secureData.createdAt as string | undefined) ?? now;
        const updatedAt = (secureData.updatedAt as string | undefined) ?? createdAt;
        const doc = {
          ...secureData,
          _id: (secureData._id as string) || generateId(),
          createdAt,
          updatedAt,
          isDeleted: false,
        };
        return { insertOne: { document: doc } };
      });

      const result = await this.model.bulkWrite(
        ops as unknown as Parameters<Model<T>["bulkWrite"]>[0],
        this.buildBulkOptions(options),
      );

      // Extract the inserted documents from the ops for the result
      const insertedDocs = ops.map((op) => op.insertOne.document) as unknown as T[];

      return {
        success: true,
        data: insertedDocs,
        meta: {
          executionTime: performance.now() - startTime,
          recordsExamined: result.insertedCount,
        },
      };
    } catch (error) {
      return {
        success: false,
        message: "Insert many failed",
        error: createDatabaseError(error, "INSERT_MANY_ERROR", "Insert many failed"),
      };
    }
  }

  async update(
    id: DatabaseId,
    data: EntityUpdate<T>,
    options: BaseQueryOptions & { filter?: QueryFilter<T> } = {},
  ): Promise<DatabaseResult<T>> {
    // 🛡️ HARDENING: Prevent driver-level crashes if ID is accidentally undefined/null
    if (id === undefined || id === null) {
      return {
        success: false,
        message: `Update failed: ID is ${id}`,
        error: {
          code: "INVALID_ID",
          message: `Cannot update ${this.model.modelName} with ${id} ID`,
        },
      };
    }

    const invalid = this.invalidEntryId(id);
    if (invalid) return invalid;

    const startTime = performance.now();
    try {
      // 🚀 Fast-Path: Direct ID update when no tenant context / bypass is active.
      // `options.filter` (e.g. `{ status: "pending" }`) makes the update conditional —
      // atomic claim semantics: no row matched ⇒ no-op, callers treat it as "not claimed".
      const isDirect = !options.tenantId && !hasTenantBypass(options);
      const query: Record<string, unknown> = isDirect
        ? { _id: id, ...options.filter }
        : this.mapQuery(
            safeQuery(
              { _id: id, ...options.filter } as QueryFilter<T>,
              options.tenantId as string,
              {
                systemScope: options.systemScope,
                bypassSafeQuery: options.bypassSafeQuery,
              },
            ),
          );

      const now = nowISODateString();
      const updateData: Record<string, unknown> = { ...data, updatedAt: now };
      delete updateData._id;
      delete updateData.createdAt;
      if (!isDirect) {
        delete updateData.tenantId;
      }

      if (options.skipReturning === true) {
        return this.updateWithoutReadBack(query, updateData, String(id), startTime, options);
      }

      const result = await this.withNativeCollection<unknown>(
        "findOneAndUpdate",
        () => typeof this.model.collection?.findOneAndUpdate === "function",
        () =>
          this.model.collection.findOneAndUpdate(
            query,
            { $set: updateData },
            { returnDocument: "after", ...this.rawWriteOptions(options) },
          ),
        () =>
          this.model
            .findOneAndUpdate(query, { $set: updateData } as UpdateQuery<T>, {
              returnDocument: "after",
              lean: true,
              runValidators: false,
              cloneUpdate: false,
              strict: false,
            })
            .exec(),
      );

      if (!result) {
        return {
          success: false,
          message: "Not found",
          error: { code: "RECORD_NOT_FOUND", message: "Not found" },
        };
      }
      return {
        success: true,
        data: this.mapDates(result) as T,
        meta: { executionTime: performance.now() - startTime },
      };
    } catch (error) {
      return {
        success: false,
        message: "Update failed",
        error: createDatabaseError(error, "UPDATE_ERROR", "Update failed"),
      };
    }
  }

  /**
   * `skipReturning` update — the ADAPTER-PARITY twin of the SQL engines' no-read-back path.
   *
   * SQL (`SqlAdapterCore.executeUpdate`) runs the UPDATE without `RETURNING` and reconstructs
   * the row from the prepared values; MongoDB did a `findOneAndUpdate` and always read the
   * document back, so a caller that only wants a write ack (`Prefer: return=minimal`) paid a
   * full document read plus its serialization on this engine only.
   *
   * The synthesized row is the payload + `_id` (+ stamped `updatedAt`), i.e. exactly what
   * SQL returns — deliberately NOT the untouched stored fields (the caller asked not to read
   * them back). No affected-rows check, for the same reason as SQL: an unchanged `$set`
   * reports zero modified documents, which would false-positive "not found".
   */
  private async updateWithoutReadBack(
    query: Record<string, unknown>,
    updateData: Record<string, unknown>,
    id: string,
    startTime: number,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<T>> {
    const mStmt = PROFILE_WRITE_ENABLED ? profileMark("db:upd:stmt") : null;
    const rawOpts = this.rawWriteOptions(options);
    await this.withNativeCollection(
      "updateOne",
      () => typeof this.model.collection?.updateOne === "function",
      () => this.model.collection.updateOne(query, { $set: updateData }, rawOpts),
      () =>
        this.model
          .updateOne(query, { $set: updateData } as UpdateQuery<T>, {
            runValidators: false,
            cloneUpdate: false,
            strict: false,
            ...rawOpts,
          })
          .exec(),
    );
    mStmt?.();
    return {
      success: true,
      data: this.mapDates({ _id: id, ...updateData }) as T,
      meta: { executionTime: performance.now() - startTime },
    };
  }

  async updateMany(
    query: QueryFilter<T>,
    data: EntityUpdate<T>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    try {
      const secureQuery = this.mapQuery(
        safeQuery(query, options.tenantId as string, {
          systemScope: options.systemScope,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );
      coerceFilterDates(this.model, secureQuery);
      const updateOptions: Record<string, unknown> = { cloneUpdate: false, strict: false };
      // 🐛 PARITY: without `strict: false`, Mongoose drops every $set path that is not
      // in the model schema — dynamic fields were silently not written. SQL adapters
      // store them in the JSON `data` blob instead of discarding them.
      const writeConcern = this.resolveWriteConcern(options);
      if (writeConcern) {
        updateOptions.writeConcern = writeConcern;
      }
      const {
        _id,
        createdAt: __,
        ...d
      } = {
        ...data,
        updatedAt: nowISODateString(),
      } as Record<string, unknown>;
      // 🐛 PARITY: `insert()` writes via raw `collection.insertOne` (storing ISO string
      // `updatedAt`) and `update()` writes via `collection.findOneAndUpdate`. Calling
      // Mongoose `this.model.updateMany` cast `secureQuery.updatedAt` to a BSON `Date`
      // on `timestamps: true` schemas, causing CAS filters (`{ _id, currentState, updatedAt }`)
      // to match 0 documents against newly inserted rows. Mirror `insert`/`update` here.
      const updatePayload = { $set: d } as UpdateQuery<T>;
      const result: { modifiedCount?: number } = await this.withNativeCollection(
        "updateMany",
        () => typeof this.model.collection?.updateMany === "function",
        () =>
          this.model.collection.updateMany(secureQuery, { $set: d }, this.rawWriteOptions(options)),
        () => this.model.updateMany(secureQuery, updatePayload, updateOptions),
      );
      return { success: true, data: { modifiedCount: result.modifiedCount ?? 0 } };
    } catch (error) {
      return {
        success: false,
        message: "Update many failed",
        error: createDatabaseError(error, "UPDATE_MANY_ERROR", "Update many failed"),
      };
    }
  }

  async upsert(
    query: QueryFilter<T>,
    data: EntityCreate<T>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<T>> {
    try {
      const opts = options || {};
      const secureQuery = this.mapQuery(
        safeQuery(query, opts.tenantId as string, {
          systemScope: opts.systemScope,
          bypassSafeQuery: opts.bypassSafeQuery,
        }),
      );
      const now = nowISODateString();

      // Strip _id, tenantId, and createdAt from the $set payload (createdAt is insert-only)
      const updateData: Record<string, unknown> = {
        ...(data as Record<string, unknown>),
        updatedAt: now,
      };
      const dataId = updateData._id;
      const dataTenant = updateData.tenantId;
      delete updateData._id;
      delete updateData.tenantId;
      delete updateData.createdAt;

      const invalid = this.invalidEntryId(secureQuery._id ?? dataId);
      if (invalid) return invalid;

      // One round-trip: put _id on the filter (Mongo copies filter keys into
      // the inserted doc) so $setOnInsert never carries `_id` — Mongoose 9
      // pre-validation rejects `_id` in $setOnInsert even on the insert path.
      const filter: Record<string, unknown> = { ...secureQuery };
      if (filter._id == null) filter._id = dataId || generateId();

      const setOnInsert: Record<string, unknown> = {
        createdAt: now,
      };
      // Path conflict if the same key is in $set and $setOnInsert.
      if (updateData.isDeleted === undefined) setOnInsert.isDeleted = false;
      const tenantId = opts.tenantId || dataTenant;
      if (tenantId && filter.tenantId == null) setOnInsert.tenantId = tenantId;

      const findOptions: Record<string, unknown> = {
        upsert: true,
        returnDocument: "after",
        runValidators: false,
        cloneUpdate: false,
      };
      const writeConcern = this.resolveWriteConcern(options);
      if (writeConcern) {
        findOptions.writeConcern = writeConcern;
      }

      const updated = await this.withNativeCollection<unknown>(
        "upsert",
        () => typeof this.model.collection?.findOneAndUpdate === "function",
        () =>
          this.model.collection.findOneAndUpdate(
            filter,
            { $set: updateData, $setOnInsert: setOnInsert },
            { upsert: true, returnDocument: "after", ...this.rawWriteOptions(options) },
          ),
        () =>
          this.model
            .findOneAndUpdate(
              filter,
              { $set: updateData, $setOnInsert: setOnInsert } as UpdateQuery<T>,
              findOptions,
            )
            .lean()
            .exec(),
      );

      if (!updated) {
        return {
          success: false,
          message: "Upsert failed",
          error: { code: "UPSERT_ERROR", message: "Upsert returned no document" },
        };
      }
      return { success: true, data: this.mapDates(updated) as T };
    } catch (error) {
      return {
        success: false,
        message: "Upsert failed",
        error: createDatabaseError(error, "UPSERT_ERROR", "Upsert failed"),
      };
    }
  }

  async delete(
    id: DatabaseId,
    options: BaseQueryOptions & {
      permanent?: boolean;
      userId?: DatabaseId;
    } = {},
  ): Promise<DatabaseResult<void>> {
    // 🛡️ HARDENING: Prevent driver-level crashes if ID is accidentally undefined/null
    if (id === undefined || id === null) {
      return {
        success: false,
        message: `Delete failed: ID is ${id}`,
        error: {
          code: "INVALID_ID",
          message: `Cannot delete ${this.model.modelName} with ${id} ID`,
        },
      };
    }

    try {
      const { tenantId, permanent, userId } = options;
      const query = this.mapQuery(
        safeQuery({ _id: id } as QueryFilter<T>, tenantId as string, {
          includeDeleted: permanent,
          bypassSafeQuery: options.bypassSafeQuery,
          systemScope: options.systemScope,
        }),
      );

      const deleteOptions: Record<string, unknown> = {};
      const writeConcern = this.resolveWriteConcern(options);
      if (writeConcern) {
        deleteOptions.writeConcern = writeConcern;
      }

      if (permanent) {
        const delRes: { deletedCount?: number } = await this.withNativeCollection(
          "deleteOne",
          () => typeof this.model.collection?.deleteOne === "function",
          () => this.model.collection.deleteOne(query, this.rawWriteOptions(options)),
          () => this.model.deleteOne(query, deleteOptions),
        );
        if ((delRes.deletedCount ?? 0) === 0) {
          return {
            success: false,
            message: "Not found",
            error: { code: "RECORD_NOT_FOUND", message: "Not found" },
          };
        }
        return { success: true, data: undefined };
      }

      // Soft Delete with unique field mangling
      const doc = await this.withNativeCollection<Record<string, unknown> | null>(
        "delete.findOne",
        () => typeof this.model.collection?.findOne === "function",
        () => this.model.collection.findOne(query) as Promise<Record<string, unknown> | null>,
        () => this.model.findOne(query).lean<Record<string, unknown>>().exec(),
      );
      if (!doc) {
        return {
          success: false,
          message: "Not found",
          error: { code: "RECORD_NOT_FOUND", message: "Not found" },
        };
      }

      const now = nowISODateString();
      const updateData: Record<string, unknown> = {
        isDeleted: true,
        deletedAt: now,
        deletedBy: userId,
        updatedAt: now,
      };

      // Mangle unique fields to prevent collisions
      const timestamp = Date.now();
      const uniqueFields = this.getUniqueFields();

      for (const path of uniqueFields) {
        if (doc[path]) {
          updateData[path] = `${String(doc[path])}_DELETED_${timestamp}`;
        }
      }

      await this.withNativeCollection(
        "soft delete",
        () => typeof this.model.collection?.updateOne === "function",
        () =>
          this.model.collection.updateOne(
            query,
            { $set: updateData },
            this.rawWriteOptions(options),
          ),
        () =>
          // `strict: false` keeps the undeclared soft-delete audit pair — the
          // user-collection schema only declares the system fields, so strict
          // mode silently dropped `deletedAt`/`deletedBy` on this path.
          this.model.updateOne(query, { $set: updateData } as UpdateQuery<T>, {
            ...deleteOptions,
            strict: false,
          }),
      );
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        message: "Delete failed",
        error: createDatabaseError(error, "DELETE_ERROR", "Delete failed"),
      };
    }
  }

  async deleteMany(
    query: QueryFilter<T>,
    options: BaseQueryOptions & {
      permanent?: boolean;
      userId?: DatabaseId;
    } = {},
  ): Promise<DatabaseResult<{ deletedCount: number; matchedCount: number }>> {
    try {
      const { tenantId, permanent, userId } = options;
      const secureQuery = this.mapQuery(
        safeQuery(query, tenantId as string, {
          includeDeleted: permanent,
          bypassSafeQuery: options.bypassSafeQuery,
          systemScope: options.systemScope,
        }),
      );
      coerceFilterDates(this.model, secureQuery);

      if (!queryHasPredicate(secureQuery) && options.confirmWipe !== true) {
        return {
          success: false,
          message: UNFILTERED_DELETE_MESSAGE,
          error: createDatabaseError(
            new Error(UNFILTERED_DELETE_MESSAGE),
            "DELETE_MANY_REFUSED",
            UNFILTERED_DELETE_MESSAGE,
          ),
        };
      }

      const deleteOptions: Record<string, unknown> = {};
      const writeConcern = this.resolveWriteConcern(options);
      if (writeConcern) {
        deleteOptions.writeConcern = writeConcern;
      }

      if (permanent) {
        const res: { deletedCount?: number } = await this.withNativeCollection(
          "deleteMany",
          () => typeof this.model.collection?.deleteMany === "function",
          () => this.model.collection.deleteMany(secureQuery, this.rawWriteOptions(options)),
          () => this.model.deleteMany(secureQuery, deleteOptions),
        );
        const deletedCount = res.deletedCount ?? 0;
        return {
          success: true,
          data: {
            deletedCount,
            matchedCount: deletedCount,
          },
        };
      }

      const now = nowISODateString();
      const softDeletePayload = {
        isDeleted: true,
        deletedAt: now,
        deletedBy: userId,
        updatedAt: now,
      };
      // 🐛 PARITY: mirror `insert()`/`update()`/`updateMany()` by writing through
      // raw `collection.updateMany` so ISO-string filters are not cast to BSON Date
      // and undeclared soft-delete audit fields (`deletedAt`/`deletedBy`) are never
      // stripped by strict Mongoose schemas.
      const result: { modifiedCount?: number; matchedCount?: number } =
        await this.withNativeCollection(
          "soft deleteMany",
          () => typeof this.model.collection?.updateMany === "function",
          () =>
            this.model.collection.updateMany(
              secureQuery,
              { $set: softDeletePayload },
              this.rawWriteOptions(options),
            ),
          () =>
            this.model.updateMany(secureQuery, { $set: softDeletePayload } as UpdateQuery<T>, {
              ...deleteOptions,
              strict: false,
            }),
        );
      // Fix: deleteMany soft-delete correctly returns modifiedCount as deletedCount for interface consistency
      return {
        success: true,
        data: {
          deletedCount: result.modifiedCount ?? 0,
          matchedCount: result.matchedCount ?? 0,
        },
      };
    } catch (error) {
      return {
        success: false,
        message: "Delete many failed",
        error: createDatabaseError(error, "DELETE_MANY_ERROR", "Delete many failed"),
      };
    }
  }

  async restore(id: DatabaseId, options: BaseQueryOptions = {}): Promise<DatabaseResult<T>> {
    // 🛡️ HARDENING: Prevent driver-level crashes if ID is accidentally undefined/null
    if (id === undefined || id === null) {
      return {
        success: false,
        message: `Restore failed: ID is ${id}`,
        error: {
          code: "INVALID_ID",
          message: `Cannot restore ${this.model.modelName} with ${id} ID`,
        },
      };
    }

    try {
      const { tenantId } = options;
      const query = this.mapQuery(
        safeQuery({ _id: id, isDeleted: true } as QueryFilter<T>, tenantId as string, {
          includeDeleted: true,
          bypassSafeQuery: options.bypassSafeQuery,
          systemScope: options.systemScope,
        }),
      );

      // Fetch document to identify mangled unique fields
      const doc = await this.model.findOne(query).lean<Record<string, unknown>>().exec();
      if (!doc) {
        return {
          success: false,
          message: "Document not found or not deleted",
          error: { code: "RECORD_NOT_FOUND", message: "Document not found" },
        };
      }

      const now = nowISODateString();
      const updateData: Record<string, unknown> = {
        isDeleted: false,
        updatedAt: now,
      };

      // De-mangle unique fields
      const schemaPaths = this.model.schema.paths;
      const unsetFields: Record<string, string> = { deletedAt: "", deletedBy: "" };

      // Fix: restore de-mangling now uses a precise regex to avoid corrupting legitimate values
      const deMangleRegex = /_DELETED_\d+$/;

      for (const [path, definition] of Object.entries(schemaPaths)) {
        const isUnique =
          (definition as unknown as SchemaPathLike)._userProvidedOptions?.unique ||
          this.model.schema
            .indexes()
            .some(
              ([fields, opts]) =>
                Boolean((opts as { unique?: boolean } | undefined)?.unique) &&
                Boolean((fields as Record<string, unknown>)[path]),
            );

        if (isUnique && doc[path]) {
          const value = doc[path];
          if (typeof value === "string" && deMangleRegex.test(value)) {
            updateData[path] = value.replace(deMangleRegex, "");
          }
        }
      }

      const result = await this.model
        .findOneAndUpdate(query, { $set: updateData, $unset: unsetFields } as UpdateQuery<T>, {
          returnDocument: "after",
          lean: true,
          // Intentional: runValidators detects de-mangled unique-collisions
          // (restore fails safely when the unmangled slug is taken).
          runValidators: true,
          cloneUpdate: false,
        })
        .exec();

      if (!result) {
        return {
          success: false,
          message: "Failed to restore document (it may have been modified or deleted concurrently)",
          error: { code: "RESTORE_FAILED", message: "Atomic update failed" },
        };
      }

      return { success: true, data: processDates(result) as T };
    } catch (error) {
      const err = error as { code?: number; message?: string } | null;
      if (
        err?.code === 11000 ||
        err?.code === 11001 ||
        (err?.message && (err.message.includes("E11000") || err.message.includes("duplicate key")))
      ) {
        return {
          success: false,
          message: "Cannot restore: another document already has the same unique values",
          error: { code: "COLLISION", message: "Duplicate value detected" },
        };
      }
      return {
        success: false,
        message: "Restore failed",
        error: createDatabaseError(error, "RESTORE_ERROR", "Restore failed"),
      };
    }
  }

  async count(
    query: QueryFilter<T> = {},
    options: CountOptions = {},
  ): Promise<DatabaseResult<number>> {
    try {
      assertTenantContext(options, `${this.model.modelName}.count`);

      if (
        shouldUseEstimateCount(query, {
          mode: options.mode,
          tenantId: options.tenantId as string | null | undefined,
          includeDeleted: options.includeDeleted,
        }) &&
        typeof this.model.estimatedDocumentCount === "function"
      ) {
        const count = await this.model.estimatedDocumentCount();
        return { success: true, data: count };
      }

      const secureQuery = this.mapQuery(
        safeQuery(query, options.tenantId as string, {
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );
      this.coerceFilterDates(secureQuery);
      const count = await this.withNativeCollection(
        "countDocuments",
        () => typeof this.model.collection?.countDocuments === "function",
        () => this.model.collection.countDocuments(secureQuery),
        () => this.model.countDocuments(secureQuery),
      );
      return { success: true, data: count };
    } catch (error) {
      return {
        success: false,
        message: "Count failed",
        error: createDatabaseError(error, "COUNT_ERROR", "Count failed", options.silent),
      };
    }
  }

  async findPage(
    query: QueryFilter<T> = {},
    options: FindPageOptions<T> = {},
  ): Promise<DatabaseResult<FindPageResult<T>>> {
    const pageSize = options.limit && options.limit > 0 ? options.limit : DEFAULT_PAGE_SIZE;
    // Keyset-stable ordering: append the _id tiebreaker in the same direction
    // as the primary sort (matches mergeKeysetFilter's compound (field, _id)
    // cursor) — without it, rows sharing the sort value order arbitrarily and
    // page N+1 overlaps page N.
    const sortOpt = withIdTiebreaker(
      options.sort ?? defaultPageSortOption(),
    ) as FindOptions<T>["sort"];
    const resolvedSort = resolvePageSort(sortOpt);
    const cursor = decodePageCursor(options.cursor);
    const pageQuery = cursor
      ? (mergeKeysetFilter(query as Record<string, unknown>, cursor) as QueryFilter<T>)
      : query;

    const fetchOpts: FindOptions<T> = {
      ...options,
      sort: sortOpt,
      limit: pageSize + 1,
      offset: cursor ? 0 : options.offset,
    };

    const totalMode = options.total ?? "none";
    const canEstimate = shouldUseEstimateCount(query, {
      mode: totalMode === "none" ? "auto" : totalMode,
      tenantId: options.tenantId as string | null | undefined,
      includeDeleted: options.includeDeleted,
    });

    // 🚀 SINGLE-ROUNDTRIP $facet: when a count is requested and cannot come from
    // metadata stats, run the data slice + total in ONE aggregation pipeline
    // instead of two network round trips (find + countDocuments). `$facet`
    // evaluates the count over the same `$match`-filtered set the two-query
    // path counts (tenant/isDeleted/status conditions included) and applies
    // skip/limit inside the facet. Every other case keeps the proven two-query
    // path — keyset cursors (total must count the UNaugmented filter), metadata
    // estimates, projections/hints (findMany honors them, aggregate does not),
    // missing $facet support, or any pipeline error.
    if (
      totalMode !== "none" &&
      !canEstimate &&
      !cursor &&
      !options.fields?.length &&
      !options.hints &&
      typeof this.model.aggregate === "function"
    ) {
      try {
        const secureQuery = this.mapQuery(
          safeQuery(pageQuery, options.tenantId as string, {
            systemScope: options.systemScope,
            includeDeleted: options.includeDeleted,
            bypassSafeQuery: options.bypassSafeQuery,
          }),
        );
        this.coerceFilterDates(secureQuery);

        // Full multi-key sort — `_id` tiebreaker included — so tie groups order
        // exactly like the two-query path (mongoose consumes the same spec).
        // `$sort` lives inside the data branch so the total count does not sort.
        const mongoSort = toMongoSortSpec(sortOpt);

        const skipCount = options.offset && options.offset > 0 ? options.offset : 0;
        const dataBranch: Record<string, unknown>[] = [];
        if (Object.keys(mongoSort).length > 0) {
          dataBranch.push({ $sort: mongoSort });
        }
        dataBranch.push({ $skip: skipCount }, { $limit: pageSize + 1 });
        const pipeline: Record<string, unknown>[] = [
          { $match: secureQuery },
          {
            $facet: {
              data: dataBranch,
              total: [{ $count: "count" }],
            },
          },
        ];
        sanitizeAggregationPipeline(pipeline);

        const facetRes = (await this.model
          .aggregate(pipeline as unknown as mongoose.PipelineStage[])
          .allowDiskUse(this.resolveAllowDiskUse(options))
          .exec()) as Array<{ data?: unknown[]; total?: Array<{ count?: number }> }>;
        if (Array.isArray(facetRes) && facetRes.length > 0) {
          const rawDocs = facetRes[0].data || [];
          const totalDocs = facetRes[0].total?.[0]?.count ?? 0;
          const mappedDocs = rawDocs.map((doc) => this.mapDates(doc) as T);
          return {
            success: true,
            data: buildFindPageResult(
              mappedDocs,
              pageSize,
              { total: totalDocs, estimated: false },
              resolvedSort,
            ),
          };
        }
      } catch (err) {
        logger.debug("[MongoDB] $facet pipeline fallback to 2-step", err);
      }
    }

    const countPromise =
      totalMode !== "none"
        ? this.count(query, {
            tenantId: options.tenantId,
            systemScope: options.systemScope,
            includeDeleted: options.includeDeleted,
            bypassSafeQuery: options.bypassSafeQuery,
            skipMeta: true,
            mode: totalMode,
          })
        : null;

    const [rowsRes, countRes] = await Promise.all([
      this.findMany(pageQuery, fetchOpts),
      countPromise ?? Promise.resolve(null),
    ]);

    if (!rowsRes.success) {
      return {
        success: false,
        message: rowsRes.message,
        error: rowsRes.error,
      };
    }

    let totalMeta: { total: number; estimated: boolean } | undefined;
    if (countRes && countRes.success && typeof countRes.data === "number") {
      totalMeta = {
        total: countRes.data,
        estimated: shouldUseEstimateCount(query, {
          mode: totalMode === "none" ? "auto" : totalMode,
          tenantId: options.tenantId as string | null | undefined,
          includeDeleted: options.includeDeleted,
        }),
      };
    }

    return {
      success: true,
      data: buildFindPageResult(rowsRes.data ?? [], pageSize, totalMeta, resolvedSort),
    };
  }

  async exists(
    query: QueryFilter<T>,
    options: BaseQueryOptions & { includeDeleted?: boolean } = {},
  ): Promise<DatabaseResult<boolean>> {
    try {
      const secureQuery = this.mapQuery(
        safeQuery(query, options.tenantId as string, {
          systemScope: options.systemScope,
          includeDeleted: options.includeDeleted,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );
      this.coerceFilterDates(secureQuery);
      const doc = await this.model.findOne(secureQuery, { _id: 1 }).lean().exec();
      return { success: true, data: !!doc };
    } catch (error) {
      return {
        success: false,
        message: "Exists failed",
        error: createDatabaseError(error, "EXISTS_ERROR", "Exists failed"),
      };
    }
  }

  async aggregate<R = Record<string, unknown>>(
    pipeline: unknown[],
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<R[]>> {
    try {
      const filter = this.mapQuery(
        safeQuery({}, options.tenantId as string, {
          systemScope: options.systemScope,
          bypassSafeQuery: options.bypassSafeQuery,
        }),
      );
      this.coerceFilterDates(filter);

      // Deep-clone first (never mutate the caller's pipeline), then inject the
      // mandatory filter into the pipeline and nested $lookup/$unionWith/$facet
      // sub-pipelines, coerce dates and reject forbidden stages.
      const securePipeline = this.prepareAggregationPipeline(pipeline, filter);

      const result = (await this.model
        .aggregate(securePipeline as unknown as mongoose.PipelineStage[])
        .allowDiskUse(this.resolveAllowDiskUse(options))
        .exec()) as R[];
      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        message: "Aggregation failed",
        error: createDatabaseError(error, "AGGREGATION_ERROR", "Aggregation failed"),
      };
    }
  }

  async upsertMany(
    items: Array<{ query: QueryFilter<T>; data: EntityCreate<T> }>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<{ upsertedCount: number; modifiedCount: number }>> {
    try {
      if (items.length === 0)
        return { success: true, data: { upsertedCount: 0, modifiedCount: 0 } };

      for (const item of items) {
        const itemQuery = item.query as Record<string, unknown> | undefined;
        const itemData = item.data as Record<string, unknown> | undefined;
        const invalid = this.invalidEntryId(itemQuery?._id ?? itemData?._id);
        if (invalid) return invalid;
      }
      const now = nowISODateString();
      const ops = items.map((item) => {
        const itemData = item.data as Record<string, unknown>;
        const itemFilter = this.mapQuery(
          safeQuery(item.query, options.tenantId as string, {
            systemScope: options.systemScope,
            bypassSafeQuery: options.bypassSafeQuery,
          }),
        );
        this.coerceFilterDates(itemFilter);
        return {
          updateOne: {
            filter: itemFilter,

            update: {
              $set: (() => {
                // createdAt is insert-only — $setOnInsert below still stamps it.
                const d: Record<string, unknown> = {
                  ...itemData,
                  updatedAt: now,
                };
                delete d._id;
                delete d.tenantId;
                delete d.createdAt;
                return d;
              })(),
              $setOnInsert: {
                _id: itemData._id || generateId(),
                createdAt: now,
                tenantId: options.tenantId || itemData.tenantId,
                isDeleted: false,
              },
            },
            upsert: true,
          },
        };
      });
      const res = await this.model.bulkWrite(
        ops as unknown as Parameters<Model<T>["bulkWrite"]>[0],
        this.buildBulkOptions(options),
      );
      return {
        success: true,
        data: {
          upsertedCount: res.upsertedCount,
          modifiedCount: res.modifiedCount,
        },
      };
    } catch (error) {
      return {
        success: false,
        message: "Upsert many failed",
        error: createDatabaseError(error, "UPSERT_MANY_ERROR", "Upsert many failed"),
      };
    }
  }

  /**
   * Performs multiple different update operations in a single bulk request.
   */
  async bulkUpdate(
    updates: Array<{ query: QueryFilter<T>; data: EntityUpdate<T> }>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    const startTime = performance.now();
    try {
      if (updates.length === 0) return { success: true, data: { modifiedCount: 0 } };

      const now = nowISODateString();
      const ops = updates.map((update) => {
        const updateFilter = this.mapQuery(
          safeQuery(update.query, options.tenantId as string, {
            systemScope: options.systemScope,
            bypassSafeQuery: options.bypassSafeQuery,
          }),
        );
        this.coerceFilterDates(updateFilter);
        return {
          updateOne: {
            filter: updateFilter,
            update: {
              $set: (() => {
                // Never write _id / createdAt back through $set on a bulk update.
                const d: Record<string, unknown> = {
                  ...(update.data as Record<string, unknown>),
                  updatedAt: now,
                };
                delete d._id;
                delete d.createdAt;
                return d;
              })(),
            },
          },
        };
      });

      const result = await this.model.bulkWrite(
        ops as unknown as Parameters<Model<T>["bulkWrite"]>[0],
        this.buildBulkOptions(options),
      );

      return {
        success: true,
        data: { modifiedCount: result.modifiedCount },
        meta: { executionTime: performance.now() - startTime },
      };
    } catch (error) {
      return {
        success: false,
        message: "Bulk update failed",
        error: createDatabaseError(error, "BULK_UPDATE_ERROR", "Bulk update failed"),
      };
    }
  }

  /**
   * 🚀 ATOMIC INCREMENT: Uses MongoDB's native `$inc` operator for true concurrency safety.
   * Unlike read-modify-write, this single `findOneAndUpdate` call is guaranteed to be atomic
   * at the DB level, preventing lost-update races under 100+ concurrent requests.
   */
  async atomicIncrement(
    id: DatabaseId,
    field: string,
    amount: number,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<Record<string, unknown>>> {
    const startTime = performance.now();
    try {
      const filter: Record<string, unknown> = { _id: id };
      // `null` is a real scope (global rows), so only an absent tenantId means
      // "no context" — mirror the SQL `tenantId IS NULL` predicate.
      if (options.tenantId !== undefined) filter.tenantId = options.tenantId;

      if (options.skipReturning === true) {
        const written = await this.model
          .updateOne(
            filter,
            {
              $inc: { [field]: amount },
              $set: { updatedAt: nowISODateString() },
            } as unknown as UpdateQuery<T>,
            { strict: false },
          )
          .exec();
        if (!written?.matchedCount) {
          return {
            success: false,
            message: `Entry not found: ${String(id)}`,
            error: {
              code: "RECORD_NOT_FOUND",
              message: `Entry not found: ${String(id)}`,
            },
          };
        }
        return {
          success: true,
          data: { _id: id },
          meta: { executionTime: performance.now() - startTime },
        };
      }

      const result = await this.model
        .findOneAndUpdate(
          filter,
          {
            $inc: { [field]: amount },
            $set: { updatedAt: nowISODateString() },
          } as unknown as UpdateQuery<T>,
          { returnDocument: "after", lean: true, cloneUpdate: false },
        )
        .exec();

      if (!result) {
        return {
          success: false,
          message: `Entry not found: ${String(id)}`,
          error: {
            code: "RECORD_NOT_FOUND",
            message: `Entry not found: ${String(id)}`,
          },
        };
      }
      return {
        success: true,
        data: processDates(result) as unknown as Record<string, unknown>,
        meta: { executionTime: performance.now() - startTime },
      };
    } catch (error) {
      return {
        success: false,
        message: "Atomic increment failed",
        error: createDatabaseError(error, "ATOMIC_INCREMENT_ERROR", "Atomic increment failed"),
      };
    }
  }
}
