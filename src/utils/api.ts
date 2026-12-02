/**
 * @file src/utils/api.ts
 * @description Collection client for RESTful collection endpoints: entries,
 * drafts, revisions and cached list reads. The HTTP transport itself (envelope,
 * CSRF, list normalisation) lives in `@utils/http-client`, so consumers that
 * only need HTTP do not depend on this module.
 *
 * ### Features:
 * - Entry CRUD, status, batch and clone actions
 * - Draft/live separation wrappers (`content_drafts`)
 * - Revision history reads
 * - Cached collection list reads with LRU eviction
 */

import type { ISODateString } from "@src/content/types";
import { publicEnv } from "@src/stores/global-settings.svelte.ts";
import { logger } from "@utils/logger";

import { fetchApi, type ApiResponse } from "./http-client";

// --- Type Definitions ---

/**
 * One row of `/api/collections/:collectionId/:entryId/revisions`.
 *
 * Mirrors the persisted `content_revisions` shape returned by the SDK
 * (`authorId` / `createdAt`). The legacy `revision_by` / `revision_at` names
 * never existed on the wire; the history tab reads them only as a fallback.
 */
export interface RevisionMeta {
  _id: string;
  contentId: string;
  version: number;
  commitMessage?: string | null;
  authorId: string;
  tenantId?: string | null;
  createdAt: ISODateString;
  updatedAt: ISODateString;
  data: Record<string, unknown>;
}

export interface Collection {
  _id: string;
  fields: Record<string, unknown>[];
  name: string;
}

interface GetDataResponse {
  items: Record<string, unknown>[];
  page?: number;
  pageSize?: number;
  total: number;
  totalPages: number;
}

// --- Entry Action Functions ---

export function createEntry(
  collectionId: string,
  payload: Record<string, unknown>,
): Promise<ApiResponse<unknown>> {
  return fetchApi(`/api/collections/${collectionId}`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

/** A row version as the read path publishes it (`updatedAt`, ISO or epoch). */
export type EntryVersionToken = string | number | Date;

export interface UpdateEntryOptions {
  /**
   * Version the caller loaded. When set, the PATCH is conditional: the server
   * answers `409 VERSION_CONFLICT` (with `details.currentVersion`) instead of
   * overwriting a row that changed since it was read.
   *
   * Omit it and the write stays last-write-wins — the REST behaviour for
   * callers (SDK, CLI, integrations) that do not track versions.
   */
  expectedVersion?: EntryVersionToken;
}

/**
 * `If-Match` form of a version token: quoted, mirroring the `ETag` the read
 * path emits. `null`/empty means "no precondition", so the header is omitted
 * rather than sent as a wildcard (`*` would disable the check entirely).
 */
export function ifMatchHeaderValue(
  version: EntryVersionToken | null | undefined,
): string | undefined {
  if (version === null || version === undefined) return undefined;
  const raw = version instanceof Date ? version.toISOString() : String(version);
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*") return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  return `"${trimmed}"`;
}

export function updateEntry(
  collectionId: string,
  entryId: string,
  payload: Record<string, unknown>,
  options: UpdateEntryOptions = {},
): Promise<ApiResponse<unknown>> {
  const ifMatch = ifMatchHeaderValue(options.expectedVersion);
  return fetchApi(`/api/collections/${collectionId}/${entryId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
    ...(ifMatch ? { headers: { "If-Match": ifMatch } } : {}),
  });
}

/**
 * Point read: the stored document for one entry, every locale and payload
 * intact. This is what the editor must start from — a list row is a
 * one-language display projection (see `@utils/entry-values`).
 */
export function getEntry(
  collectionId: string,
  entryId: string,
): Promise<ApiResponse<Record<string, unknown>>> {
  // `publicationFilter=all` mirrors what the list already showed this caller
  // (the row was visible); the server still clamps the request by role, so a
  // user without draft access cannot read a draft through this path.
  return fetchApi(
    `/api/collections/${collectionId}/${encodeURIComponent(entryId)}?publicationFilter=all`,
    { method: "GET" },
  );
}

// --- Draft / live separation (`content_drafts`) ---

/**
 * One draft row as the API returns it (`/api/collections/:collectionId/drafts`).
 *
 * `data` is the editor snapshot the autosave sink wrote. For an entry that does
 * not exist yet the row carries `data.__draft.kind = "new"` and `contentId` is
 * the draft's own id — the live entry id is created only by Save.
 */
export interface DraftRecord {
  _id: string;
  contentId: string;
  collectionId: string;
  authorId: string;
  data: Record<string, unknown>;
  version: number;
  status: "draft" | "review" | "archived";
  createdAt: ISODateString;
  updatedAt: ISODateString;
}

/** Body of `POST /api/collections/:collectionId/drafts` (upsert). */
export interface DraftSavePayload {
  /** Live entry the draft belongs to; omitted for a not-yet-created entry. */
  entryId?: string;
  data: Record<string, unknown>;
}

/**
 * Latest draft of the current author — for `entryId`, or the author's latest
 * draft in the collection when no entry is named (new-entry form).
 */
export function getDraft(
  collectionId: string,
  entryId?: string,
): Promise<ApiResponse<DraftRecord | null>> {
  const query = entryId ? `?entryId=${encodeURIComponent(entryId)}` : "";
  return fetchApi(`/api/collections/${collectionId}/drafts${query}`, { method: "GET" });
}

/** Upserts the current author's draft for an entry (or for a new entry). */
export function saveDraft(
  collectionId: string,
  payload: DraftSavePayload,
): Promise<ApiResponse<DraftRecord>> {
  return fetchApi(`/api/collections/${collectionId}/drafts`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

/** Discards exactly one draft row. */
export function discardDraft(collectionId: string, draftId: string): Promise<ApiResponse<unknown>> {
  return fetchApi(`/api/collections/${collectionId}/drafts/${encodeURIComponent(draftId)}`, {
    method: "DELETE",
  });
}

/** Discards every draft belonging to one entry. */
export function discardDraftsForEntry(
  collectionId: string,
  entryId: string,
): Promise<ApiResponse<unknown>> {
  return fetchApi(`/api/collections/${collectionId}/${encodeURIComponent(entryId)}/drafts`, {
    method: "DELETE",
  });
}

export function batchUpdateEntries(
  collectionId: string,
  payload: Record<string, unknown>,
): Promise<ApiResponse<unknown>> {
  const { ids, status, data, fields, ...otherFields } = payload;
  if (status && ids && Array.isArray(ids)) {
    return fetchApi(`/api/collections/${collectionId}/batch`, {
      method: "POST",
      body: JSON.stringify({ action: "status", entryIds: ids, status, ...otherFields }),
    });
  }
  if (ids && Array.isArray(ids)) {
    const updateData = (data || fields || otherFields) as Record<string, unknown>;
    return fetchApi(`/api/collections/${collectionId}/batch`, {
      method: "POST",
      body: JSON.stringify({ action: "update", entryIds: ids, data: updateData }),
    });
  }
  return Promise.resolve({
    success: false,
    message: "Invalid batch update payload: entryIds required",
    code: "BAD_REQUEST",
  });
}

export function updateEntryStatus(
  collectionId: string,
  entryId: string,
  status: string,
): Promise<ApiResponse<unknown>> {
  return fetchApi(`/api/collections/${collectionId}/${entryId}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

/**
 * Deletes one entry.
 * `permanent: false` (default) soft-deletes it into the Trash; `permanent: true` is final.
 */
export function deleteEntry(
  collectionId: string,
  entryId: string,
  options: { permanent?: boolean } = {},
): Promise<ApiResponse<unknown>> {
  const query = options.permanent ? "?permanent=true" : "";
  return fetchApi(`/api/collections/${collectionId}/${entryId}${query}`, {
    method: "DELETE",
  });
}

/**
 * Deletes a selection with ONE request.
 * `permanent: false` (default) moves every row to the Trash; `permanent: true` is final.
 */
export function batchDeleteEntries(
  collectionId: string,
  entryIds: string[],
  options: { permanent?: boolean } = {},
): Promise<ApiResponse<unknown>> {
  return fetchApi(`/api/collections/${collectionId}/batch`, {
    method: "POST",
    body: JSON.stringify({
      action: "delete",
      entryIds,
      permanent: options.permanent === true,
    }),
  });
}

export function createClones(
  collectionId: string,
  entries: Record<string, unknown>[],
): Promise<ApiResponse<unknown>> {
  return fetchApi(`/api/collections/${collectionId}/batch-clone`, {
    method: "POST",
    body: JSON.stringify({ entries }),
  });
}

// --- Revision Functions ---

export async function getRevisions(
  collectionId: string,
  entryId: string,
  options: {
    page?: number;
    limit?: number;
    revisionId?: string;
    compareWith?: string;
    metaOnly?: boolean;
  } = {},
): Promise<ApiResponse<RevisionMeta[]>> {
  const endpoint = `/api/collections/${collectionId}/${entryId}/revisions`;
  const searchParams = new URLSearchParams(options as Record<string, string>).toString();
  const url = `${endpoint}?${searchParams}`;

  return fetchApi(url, { method: "GET" });
}

// --- Data & Cache Functions ---

const CACHE_TTL_MS = 30 * 1000; // 30 seconds
const MAX_CACHE_ENTRIES = 500; // 🛡️ DoS guard: prevents unbounded memory growth from unique filter strings

interface CacheEntry {
  data: GetDataResponse;
  timestamp: number;
  ttl: number;
}
const dataCache = new Map<string, CacheEntry>();

/**
 * Inserts a cache entry with LRU eviction.
 * When the cache exceeds MAX_CACHE_ENTRIES, the oldest entry (first inserted) is evicted.
 * Map preserves insertion order, so `keys().next()` returns the oldest key.
 */
function setCacheEntry(key: string, entry: CacheEntry): void {
  if (dataCache.size >= MAX_CACHE_ENTRIES && !dataCache.has(key)) {
    // Evict the oldest entry (Map iteration order = insertion order)
    const oldestKey = dataCache.keys().next().value;
    if (oldestKey !== undefined) dataCache.delete(oldestKey);
  }
  dataCache.set(key, entry);
}

function generateCacheKey(query: Record<string, unknown>): string {
  const col = (query.collectionId as string)?.trim().toLowerCase() ?? "";
  const page = query.page || 1;
  const size = query.pageSize || query.limit || 25;
  const lang = query.contentLanguage || publicEnv.DEFAULT_CONTENT_LANGUAGE;
  const rawFilter = query.filter || "{}";
  const filter = typeof rawFilter === "string" ? rawFilter : JSON.stringify(rawFilter);
  const sortF = query.sortField || "createdAt";
  const sortD = query.sortDirection || "desc";
  const langC = query._langChange || 0;
  return `{"_langChange":${langC},"collectionId":"${col}","contentLanguage":"${lang}","filter":${filter.startsWith("{") ? filter : JSON.stringify(filter)},"page":${page},"pageSize":${size},"sortDirection":"${sortD}","sortField":"${sortF}"}`;
}

function isCacheValid(cacheEntry: CacheEntry): boolean {
  return Date.now() - cacheEntry.timestamp < cacheEntry.ttl;
}

export function invalidateCollectionCache(collectionId: string): void {
  const normalizedCollectionId = collectionId.trim().toLowerCase();
  for (const [key] of dataCache.entries()) {
    if (key.includes(`"collectionId":"${normalizedCollectionId}"`)) {
      dataCache.delete(key);
    }
  }
  logger.debug(`[Cache] Invalidated for collection ${collectionId}`);
}

/**
 * Enhanced getData function using unified error handling and caching.
 */
export async function getData(query: {
  collectionId: string;
  page?: number;
  pageSize?: number;
  limit?: number; // Backward compatibility
  contentLanguage?: string;
  filter?: string;
  sortField?: string;
  sortDirection?: "asc" | "desc";
  sort?: string; // Backward compatibility
  _langChange?: number;
}): Promise<ApiResponse<GetDataResponse>> {
  const cacheKey = generateCacheKey(query);
  const cached = dataCache.get(cacheKey);

  if (cached && isCacheValid(cached)) {
    logger.debug(`[Cache] HIT for ${cacheKey}`);
    return { success: true, data: cached.data };
  }
  logger.debug(`[Cache] MISS for ${cacheKey}`);

  const { collectionId, ...params } = query;
  const searchParams = new URLSearchParams(params as Record<string, string>).toString();
  const endpoint = `/api/collections/${collectionId}?${searchParams}`;

  const result = await fetchApi<GetDataResponse>(endpoint, { method: "GET" });

  // Cache successful responses
  if (result.success && result.data) {
    // Validation safety check
    if (!(result.data.items && Array.isArray(result.data.items))) {
      logger.error(`[getData] Invalid response format from ${endpoint}`, result.data);
      return {
        success: false,
        message: "Invalid response format from server",
        code: "INVALID_RESPONSE",
      };
    }

    setCacheEntry(cacheKey, {
      data: result.data,
      timestamp: Date.now(),
      ttl: CACHE_TTL_MS,
    });
    logger.debug(`[getData] Cached successfully. Items: ${result.data.items.length}`);
  }

  return result;
}

export async function getCollections(
  options: { includeFields?: boolean; includeStats?: boolean } = {},
): Promise<ApiResponse<Collection[]>> {
  const params = new URLSearchParams(options as Record<string, string>);
  const endpoint = `/api/collections?${params.toString()}`;
  return fetchApi(endpoint, { method: "GET" });
}
