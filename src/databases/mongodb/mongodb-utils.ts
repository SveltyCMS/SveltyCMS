/**
 * @file src/databases/mongodb/mongodb-utils.ts
 * @description A comprehensive suite of shared utility functions for the MongoDB adapter.
 * This module provides robust, performant, and type-safe helpers for error handling,
 * data processing, performance monitoring, and intelligent caching.
 */

import type { DatabaseId } from "@src/content/types";
import { logger } from "@src/utils/logger";
import { CacheCategory } from "@src/databases/cache/types";
import { cacheMetrics } from "@src/databases/cache/cache-metrics";
import { cacheService } from "@src/databases/cache/cache-service";
import { buildCollectionCacheTags } from "@src/databases/core/collection-name";
import { generateUUID } from "@utils/native-utils";
import { normalizeCollectionTableName } from "../core/collection-name";
import type { DatabaseError, PaginatedResult, PaginationOptions } from "../db-interface";
import type { Model, Schema, Connection, Types } from "mongoose";
import mongoose from "mongoose";

export { validateId } from "../core/query-primitives";

/**
 * Type guard for Mongoose ObjectId.
 */
function isObjectId(value: unknown): value is Types.ObjectId {
  if (!value || typeof value !== "object") return false;
  if ((value as any)._bsontype === "ObjectId" && typeof (value as any).toHexString === "function") {
    const hexString = (value as Types.ObjectId).toHexString();
    return hexString.length === 24 && /^[0-9a-fA-F]{24}$/.test(hexString);
  }
  return false;
}

/**
 * Safely normalizes various ID formats into strings.
 */
export function normalizeId(id: unknown, depth = 0): string | null {
  if (depth > 2 || id === null || id === undefined) return null;
  if (typeof id === "string") {
    const trimmed = id.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (isObjectId(id)) return (id as Types.ObjectId).toHexString();
  if (typeof id === "number" || typeof id === "bigint") return String(id);
  if (typeof id === "object" && id !== null) {
    const candidate = id as Record<string, unknown> & {
      valueOf?: () => unknown;
      toString?: () => string;
    };
    if (candidate._id !== undefined && candidate._id !== id) {
      const nested = normalizeId(candidate._id, depth + 1);
      if (nested) return nested;
    }
    if (candidate.id !== undefined && candidate.id !== id) {
      const nested = normalizeId(candidate.id, depth + 1);
      if (nested) return nested;
    }
    if (typeof candidate.valueOf === "function") {
      const val = candidate.valueOf();
      if (val !== null && val !== undefined && val !== id) {
        const nested = normalizeId(val, depth + 1);
        if (nested) return nested;
      }
    }
    if (typeof candidate.toString === "function") {
      const asString = candidate.toString();
      if (asString && asString !== "[object Object]" && asString.trim().length > 0) {
        return asString;
      }
    }
  }
  return null;
}

// ===================================================================================
// Error Handling
// ===================================================================================

/**
 * Creates a structured DatabaseError with consistent, detailed logging.
 * @param error The original error caught.
 * @param code A unique code for the error type (e.g., 'FETCH_FAILED').
 * @param message A human-readable message describing the error.
 * @returns A standardized DatabaseError object.
 */
export function createDatabaseError(
  error: unknown,
  code: string,
  message: string,
  silent = false,
): DatabaseError {
  let details = (error as any)?.message || String(error);
  const stack = (error as any)?.stack;
  const originalCode = (error as any)?.code;

  // Detect MongoDB Case Sensitivity Conflict
  if (details.includes("already exists with different case")) {
    details = `MongoDB Case Sensitivity Conflict: ${details}. ACTION REQUIRED: Please check your database name in Step 1 of the Setup. It must EXACTLY match the existing database case on your server (e.g., SveltyCMS vs sveltycms). Alternatively, delete the conflicting database from your MongoDB server.`;
  }

  // Log with structured context for better diagnostics, unless silent is requested.
  if (!silent) {
    logger.error(`[${code}] ${message}`, { details, stack, originalCode });
  }

  return { code, message, details, stack, originalCode };
}

// ===================================================================================
// ID & Naming Conventions
// ===================================================================================

/**
 * Generates a compact, dash-less RFC 9562 UUIDv7 (time-ordered) for database identifiers.
 */
export function generateId(): DatabaseId {
  return generateUUID().replace(/-/g, "") as DatabaseId;
}

/**
 * Spellings the SDK uses for the media store, mapped to the model name MongoDB
 * actually registers (`media`, bound to the physical `system_media` collection —
 * `media.ts`). They mirror the SQL aliases in `core/drizzle-sql-helpers.ts`
 * (`media`/`media_items` → `mediaItems`).
 *
 * Without this map the generic `collection_` prefix path produced
 * `collection_media` / `collection_mediaitems`: `_getRepo` then built a model on
 * a collection that does not exist, so reads answered "not found" for rows that
 * were present — e.g. the API's DELETE pre-flight probe (`handlers/media.ts`
 * → `cms.media.findById` → `crud.findOne("media", …)`) returned 404, and the
 * media service's own `crud.update("media_items", …)` failed with
 * `RECORD_NOT_FOUND`. SQL engines never hit it because `SQL_TABLE_ALIASES`
 * collapses both spellings onto the real table.
 *
 * `media_folders` is deliberately absent: it is registered under exactly that
 * name (`media-module.ts`) and already resolves through the `media_` pass-through.
 *
 * The remaining aliases mirror SQL's `SQL_TABLE_ALIASES`: the generic `crud.*`
 * layer addresses these system stores by their logical/table name, which on SQL
 * collapses onto the real table but on MongoDB must resolve to the registered
 * model (whose physical collection differs: `content_drafts`, `auth_roles`,
 * `system_content_structure`, `Tenant`, `WebsiteToken`, …). Without the alias
 * `_getRepo` prefixed the name (`collection_content_drafts`,
 * `collection_roles`, `collection_content_nodes`), built a phantom empty
 * collection, and every generic CRUD read answered "not found" for rows the
 * domain module had written.
 */
const MODEL_NAME_ALIASES: Record<string, string> = {
  media: "media",
  MediaItem: "media",
  mediaItems: "media",
  media_items: "media",
  // Auth stores (registered under `auth_*`)
  users: "auth_users",
  authUsers: "auth_users",
  system_users: "auth_users",
  sessions: "auth_sessions",
  authSessions: "auth_sessions",
  tokens: "auth_tokens",
  authTokens: "auth_tokens",
  api_keys: "auth_api_keys",
  authApiKeys: "auth_api_keys",
  roles: "auth_roles",
  system_roles: "auth_roles",
  // Content stores (`content_drafts`, `content_revisions`, `content_relations`,
  // nodes are persisted in the discriminator-backed `system_content_structure`)
  content_nodes: "system_content_structure",
  contentNodes: "system_content_structure",
  systemContentStructure: "system_content_structure",
  content_drafts: "content_drafts",
  contentDrafts: "content_drafts",
  content_revisions: "content_revisions",
  contentRevisions: "content_revisions",
  content_relations: "content_relations",
  contentRelations: "content_relations",
  // System stores
  themes: "system_theme",
  system_themes: "system_theme",
  widgets: "system_widgets",
  tenants: "Tenant",
  system_tenants: "Tenant",
  website_tokens: "WebsiteToken",
  websiteTokens: "WebsiteToken",
};

/**
 * Normalizes collection names to the canonical physical model/table name.
 * - SDK spellings that differ from the model name are aliased first
 *   (`MODEL_NAME_ALIASES`).
 * - System-prefixed names (`media_`, `auth_`, `system_`, `svelty_`, `plugin_`)
 *   pass through unchanged.
 * - All other names (raw collection ids OR already-prefixed names) are
 *   normalized via `normalizeCollectionTableName`: exactly one `collection_`
 *   prefix and hyphens stripped (e.g. "blog-posts" → "collection_blogposts").
 *
 * Idempotent by design. For hyphen-free ids the output is byte-identical to the
 * legacy prefix-only behavior.
 */
export function normalizeCollectionName(collection: string): string {
  const alias = MODEL_NAME_ALIASES[collection];
  if (alias) return alias;
  if (
    collection.startsWith("media_") ||
    collection.startsWith("auth_") ||
    collection.startsWith("system_") ||
    collection.startsWith("svelty_") ||
    collection.startsWith("plugin_")
  ) {
    return collection;
  }
  return normalizeCollectionTableName(collection);
}

// ===================================================================================
// Data Processing & Transformation
// ===================================================================================

/**
 * Checks if a value is a Date-like object (i.e., has a .toISOString method).
 */
function isDateLike(val: unknown): val is { toISOString: () => string } {
  // Using `!!val` handles null/undefined, and checking for the function is more robust
  // than `instanceof Date` as it supports date-like objects from other libraries.
  // We also ensure val is an object to avoid runtime errors on primitives.
  return (
    !!val &&
    typeof val === "object" &&
    typeof (val as { toISOString?: unknown }).toISOString === "function"
  );
}

/**
 * Recursively traverses an object or array and converts all Date-like values into ISO 8601 strings.
 * This is essential for ensuring consistent date serialization to and from the database.
 * @param data The data structure (object, array, primitive) to process.
 * @returns A deep copy of the data with all dates converted to strings.
 */
function isObjectIdLike(val: unknown): val is { toHexString: () => string } {
  if (!val || typeof val !== "object") {
    return false;
  }

  const candidate = val as { toHexString?: unknown; _bsontype?: unknown };
  const hasToHexString = typeof candidate.toHexString === "function";
  const bsonType = typeof candidate._bsontype === "string" ? candidate._bsontype : undefined;

  return hasToHexString && (!bsonType || bsonType === "ObjectId" || bsonType === "ObjectID");
}

export function processDates<T>(data: T): T {
  if (!data || typeof data !== "object") {
    return data;
  }

  // Fast path for Date instances
  if (data instanceof Date) {
    return data.toISOString() as unknown as T;
  }

  // Handle Duck-typed Dates (cross-realm / cross-chunk Date objects)
  if (isDateLike(data)) {
    const realDate = new Date((data as any).getTime());
    return realDate.toISOString() as unknown as T;
  }

  // Handle ObjectIDs
  if (isObjectIdLike(data)) {
    return data.toHexString() as unknown as T;
  }

  // Handle Arrays
  if (Array.isArray(data)) {
    let hasChanges = false;
    const result = data.map((item) => {
      const processed = processDates(item);
      if (processed !== item) hasChanges = true;
      return processed;
    });
    return (hasChanges ? result : data) as unknown as T;
  }

  // Handle Objects
  let result: any = null;
  let hasChanges = false;

  const obj = data as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;

    const val = obj[key];
    // Primitive fast-path (strings, numbers, booleans, null, undefined)
    if (val === null || val === undefined || typeof val !== "object") {
      continue;
    }

    const processed = processDates(val);
    if (processed !== val) {
      if (!hasChanges) {
        result = { ...data };
        hasChanges = true;
      }
      result[key] = processed;
    }
  }

  return hasChanges ? result : data;
}

/**
 * 🚀 Specialized session mapper for MongoDB.
 */
export function convertMongoSessionToISO<T extends Record<string, any>>(session: T): T {
  if (!session) return session;
  const res = { ...session } as any;
  if (res.expires instanceof Date) res.expires = res.expires.toISOString();
  if (res.mfaVerifiedAt instanceof Date) res.mfaVerifiedAt = res.mfaVerifiedAt.toISOString();
  if (res.createdAt instanceof Date) res.createdAt = res.createdAt.toISOString();
  if (res.updatedAt instanceof Date) res.updatedAt = res.updatedAt.toISOString();
  if (res._id && typeof res._id !== "string") res._id = res._id.toString();
  return res;
}

/**
 * 🚀 Specialized user mapper for MongoDB.
 */
export function convertMongoUserToISO<T extends Record<string, any>>(user: T): T {
  if (!user) return user;
  const res = { ...user } as any;
  if (res.lastActiveAt instanceof Date) res.lastActiveAt = res.lastActiveAt.toISOString();
  if (res.expiresAt instanceof Date) res.expiresAt = res.expiresAt.toISOString();
  if (res.resetRequestedAt instanceof Date)
    res.resetRequestedAt = res.resetRequestedAt.toISOString();
  if (res.lockoutUntil instanceof Date) res.lockoutUntil = res.lockoutUntil.toISOString();
  if (res.last2FAVerification instanceof Date)
    res.last2FAVerification = res.last2FAVerification.toISOString();
  if (res.createdAt instanceof Date) res.createdAt = res.createdAt.toISOString();
  if (res.updatedAt instanceof Date) res.updatedAt = res.updatedAt.toISOString();
  if (res._id && typeof res._id !== "string") res._id = res._id.toString();
  return res;
}

// ===================================================================================
// Performance & Batching
// ===================================================================================

/**
 * A simple Least Recently Used (LRU) Cache to prevent memory leaks in long-running processes.
 */
class LRUCache<K, V> {
  private readonly capacity: number;
  private readonly cache: Map<K, V>;

  constructor(capacity = 500) {
    this.capacity = capacity;
    this.cache = new Map<K, V>();
  }

  get(key: K): V | undefined {
    if (!this.cache.has(key)) {
      return undefined;
    }
    // Move to end to mark as recently used
    const value = this.cache.get(key);
    if (value === undefined) {
      return undefined;
    }
    this.cache.delete(key);
    this.cache.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.capacity) {
      // Evict the least recently used item
      const firstKey = this.cache.keys().next().value as K | undefined;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, value);
  }
}

const pathNormalizationCache = new LRUCache<string, string>(1000);

/**
 * Normalizes file paths for cross-platform compatibility (e.g., converting '\\' to '/').
 * Uses an LRU cache for high-performance repeated operations.
 */
export const normalizePath = (path: string): string => {
  const cached = pathNormalizationCache.get(path);
  if (cached) {
    return cached;
  }

  const normalized = path.replace(/\\/g, "/").replace(/\/+/g, "/");
  pathNormalizationCache.set(path, normalized);

  return normalized;
};

/**
 * Creates an in-memory paginated result from an array of items.
 * @param items The full array of items to paginate
 * @param options Pagination options (page, pageSize)
 */
export function createPagination<T>(items: T[], options: PaginationOptions): PaginatedResult<T> {
  const page = options.page || 1;
  const pageSize = options.pageSize || 10;
  const total = items.length;
  const totalPages = Math.ceil(total / pageSize);
  const startIndex = (page - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, total);

  return {
    items: items.slice(startIndex, endIndex),
    page,
    pageSize,
    total,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
}

/**
 * Safely retrieves or creates a Mongoose model on a specific connection.
 * This prevents common multi-connection race conditions where models are
 * incorrectly registered on the global 'mongoose' registry instead of an isolated one.
 *
 * @param connection - The Mongoose connection (or global mongoose object)
 * @param modelName - The unique name of the model
 * @param schema - The Mongoose schema to use if the model doesn't exist
 * @returns The Mongoose model instance
 */
export function getOrCreateModel<T>(
  connection: Connection | typeof mongoose,
  modelName: string,
  schema: Schema<T>,
): Model<T> {
  // Check the connection's own model registry first.
  if (connection.models && connection.models[modelName]) {
    return connection.models[modelName] as Model<T>;
  }

  // Fallback: Create it on the specific connection.
  return (connection as any).model(modelName, schema);
}

// --- Merged from mongodb-cache-utils.ts ---

// Re-export for convenience
export { CacheCategory };

//Options for cache operations
export interface CacheWrapperOptions {
  category: CacheCategory;
  forceRefresh?: boolean; // Bypass cache and force DB query
  tenantId?: string | null;
  ttl?: number; // Override default TTL (uses category-based TTL from settings if not provided)
}

/**
 * Wraps a database query with intelligent caching logic
 *
 * Features:
 * - Automatic cache hit/miss tracking
 * - Multi-tenant isolation via CacheService
 * - Category-based TTL from database settings (dynamically configurable)
 * - Resilient fallback on cache failure
 * - Performance monitoring
 *
 * @param cacheKey Unique key for this query
 * @param queryFn Function that executes the actual database query
 * @param options Caching options (category, tenantId, ttl)
 * @returns Query result (from cache or fresh from DB)
 *
 * @example
 * ```typescript
 * const widgets = await withCache(
 *   'widgets:active',
 *   () => this.widgetRepo.findMany({ isActive: true }),
 *   { category: CacheCategory.WIDGET, tenantId: 'acme_corp' }
 * );
 * ```
 */
export async function withCache<T>(
  cacheKey: string,
  queryFn: () => Promise<T>,
  options: CacheWrapperOptions,
): Promise<T> {
  const startTime = performance.now();
  const { category, tenantId, ttl, forceRefresh = false } = options;
  const isBootstrapping = cacheService.isBootstrapping();

  try {
    // Force refresh bypasses cache
    if (forceRefresh) {
      if (!isBootstrapping) {
        logger.debug(`Cache FORCE REFRESH: ${cacheKey}`, {
          category,
          tenantId,
        });
      }
      const result = await queryFn();

      // Update cache with fresh data
      await cacheService.set(cacheKey, result, ttl ?? 0, tenantId, category);

      if (!isBootstrapping) {
        cacheMetrics.recordSet(cacheKey, category, ttl || 0, tenantId);
      }

      return result;
    }

    // Try to get from cache first
    const cached = await cacheService.get<T>(cacheKey, tenantId, category);

    if (cached !== null && cached !== undefined) {
      // Cache HIT
      if (!isBootstrapping) {
        const responseTime = performance.now() - startTime;
        cacheMetrics.recordHit(cacheKey, category, tenantId, responseTime);
        logger.debug(`Cache HIT: ${cacheKey}`, {
          category,
          tenantId,
          responseTime: `${responseTime.toFixed(2)}ms`,
        });
      }
      return cached as T;
    }

    // Cache MISS - execute query
    const result = await queryFn();

    if (!isBootstrapping) {
      const missTime = performance.now() - startTime;
      cacheMetrics.recordMiss(cacheKey, category, tenantId, missTime);
      logger.debug(`Cache MISS: ${cacheKey}`, {
        category,
        tenantId,
        responseTime: `${missTime.toFixed(2)}ms`,
      });
    }

    // Store in cache
    await cacheService.set(cacheKey, result, ttl ?? 0, tenantId, category);

    if (!isBootstrapping) {
      cacheMetrics.recordSet(cacheKey, category, ttl || 0, tenantId);
    }

    return result;
  } catch (error: any) {
    logger.warn(`Cache wrapper error for ${cacheKey}, falling back to direct query:`, {
      error: error.message,
      category,
      tenantId,
    });
    return queryFn();
  }
}

/**
 * Invalidates cache for a specific collection using tag-based O(1) invalidation
 */
export async function invalidateCollectionCache(
  collection: string,
  tenantId?: string | null,
): Promise<void> {
  if (cacheService.isBootstrapping()) {
    return;
  }

  try {
    const tid = tenantId || "default";
    const tags = buildCollectionCacheTags(collection);
    await cacheService.clearByTags(tags, tid);
    cacheMetrics.recordClear(tags.join(","), CacheCategory.CONTENT, tid);
    logger.debug(`Cache invalidated for collection: ${collection} via tags`, {
      tenantId: tid,
      tags,
    });
  } catch (error) {
    logger.warn(`Failed to invalidate cache for collection ${collection}:`, error);
  }
}

/**
 * Invalidates cache by category
 */
export async function invalidateCategoryCache(
  category: CacheCategory,
  tenantId?: string | null,
): Promise<void> {
  if (cacheService.isBootstrapping()) {
    return;
  }

  try {
    const tenantScope = tenantId ?? "*";
    const patterns = [`${category}:*`, `*:${category}:*`];

    for (const pattern of patterns) {
      await cacheService.clearByPattern(pattern, tenantScope);
      cacheMetrics.recordClear(pattern, category, tenantId);
    }

    logger.debug(`Cache invalidated for category: ${category}`, {
      tenantId: tenantId ?? "all-tenants",
    });
  } catch (error) {
    logger.warn(`Failed to invalidate cache for category ${category}:`, error);
  }
}
