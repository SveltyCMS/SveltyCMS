/**
 * @file src/services/sdk/namespaces/media-namespace.ts
 * @description Media namespace for LocalCMS SDK.
 *
 * Features:
 * - Tenant-isolated media queries and mutations
 * - Request-level FastLRU deduplication
 * - Standardized SDK error envelopes via safeCall
 */
import { withSystemScope } from "@src/databases/system-tenant-scope";

import { MediaService } from "@utils/media/media-service.server";
import {
  cleanupMediaVersions,
  syncMediaProcessingStatus,
  type MediaCleanupOptions,
  type MediaCleanupResult,
  type MediaStatusSyncOptions,
  type MediaStatusSyncResult,
} from "@utils/media/media-lifecycle.server";
import { AppError, raise } from "@utils/error-handling";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { FastLRU } from "@utils/native-utils";
import type {
  BaseEntity,
  DatabaseId,
  IDBAdapter,
  DatabaseResult,
  SystemVirtualFolder,
} from "@src/databases/db-interface";
import type { MediaItem } from "@utils/media/media-models";
import { safeCall } from "../safe-call";

function isFileLike(value: unknown): value is File {
  return (
    value != null &&
    typeof value === "object" &&
    "arrayBuffer" in value &&
    typeof (value as any).arrayBuffer === "function" &&
    "name" in value
  );
}

// ─── Types ────────────────────────────────────────────────────────────────────

type MediaAccess = "public" | "private";

const MEDIA_SORT_FIELDS = new Set(["size", "filename", "updatedAt", "createdAt", "mimeType"]);

/** Allow-listed media sort. Anything else stays on `updatedAt` (no new index). */
export function allowMediaSortField(
  field: unknown,
): "size" | "filename" | "updatedAt" | "createdAt" | "mimeType" {
  if (typeof field === "string" && MEDIA_SORT_FIELDS.has(field)) {
    return field as "size" | "filename" | "updatedAt" | "createdAt" | "mimeType";
  }
  return "updatedAt";
}

export function allowMediaSortDirection(direction: unknown): "asc" | "desc" {
  return direction === "asc" ? "asc" : "desc";
}

interface FindOptions {
  tenantId?: DatabaseId | null;
  limit?: number;
  folderId?: string;
  recursive?: boolean;
  prefix?: string;
  sortField?: string;
  sortDirection?: "asc" | "desc";
  /** Skip the SDK read cache — used by the media picker right after edits. */
  bypassCache?: boolean;
}

interface FindByIdOptions {
  tenantId?: DatabaseId | null;
  prefix?: string;
}

interface TenantOptions {
  tenantId?: DatabaseId | null;
}

interface UploadOptions extends TenantOptions {
  userId: string;
  access?: MediaAccess;
  watermarkOptions?: any;
  folder?: string;
  skipResizing?: boolean;
}

interface RemoteOptions extends TenantOptions {
  userId: string;
  access?: MediaAccess;
}

interface ManipulateOptions extends TenantOptions {
  userId: string;
}

interface BatchProcessOptions extends TenantOptions {
  userId: string;
  [key: string]: any;
}

// ─── MediaNamespace ───────────────────────────────────────────────────────────

/**
 * Media Namespace
 */
export class MediaNamespace {
  private mediaService: MediaService;

  // Mirror the pattern used in CollectionsNamespace: static LRU for request-level dedup
  private static _requestCache = new FastLRU<string, any>({
    max: 500,
    ttl: 60_000,
  });

  constructor(private _dbAdapter: IDBAdapter) {
    this.mediaService = new MediaService(_dbAdapter);
  }

  /**
   * Drop every cached media read for this tenant.
   *
   * Folder listings embed the stored rows (size, URL, thumbnails, sort keys), so
   * a per-asset write must evict list keys as well as the point record —
   * otherwise the picker keeps serving the pre-edit asset for the 60s LRU TTL.
   */
  private invalidateCache(tenantId?: DatabaseId | null) {
    const prefix = `${tenantId ?? "global"}:media:`;
    for (const key of MediaNamespace._requestCache.keys()) {
      if (key.startsWith(prefix)) MediaNamespace._requestCache.delete(key);
    }
  }

  // ── Queries ────────────────────────────────────────────────────────────────

  async find(options: FindOptions = {}): Promise<DatabaseResult<any>> {
    const {
      tenantId,
      limit = 100,
      folderId,
      recursive = false,
      prefix,
      bypassCache = false,
    } = options;
    const sortField = allowMediaSortField(options.sortField);
    const sortDirection = allowMediaSortDirection(options.sortDirection);

    // Mirror collections-namespace: fail closed when multi-tenant and no tenant scope
    if (isMultiTenantEnabled() && !tenantId) {
      throw new AppError("Tenant ID required", 400, "TENANT_MISSING");
    }

    const cacheKey = `${tenantId ?? "global"}:media:folder:${folderId ?? "root"}:${limit}:${recursive}:${sortField}:${sortDirection}:${prefix ?? ""}`;
    if (!bypassCache && MediaNamespace._requestCache.has(cacheKey)) {
      return MediaNamespace._requestCache.get(cacheKey);
    }

    // A recursive root listing (`recursive=true`, no `folderId`) must surface
    // every tenant asset. `getByFolder` only honors `recursive` on the MongoDB
    // adapter — the relational adapters collapse it to "root folder only", which
    // left the media picker empty whenever assets live in a subfolder. Query the
    // CRUD layer folder-agnostically and rebuild the paginated shape instead.
    if (recursive && !folderId) {
      const result = await this.findAcrossFolders(
        tenantId,
        limit,
        sortField,
        sortDirection,
        prefix,
      );
      if (!bypassCache) MediaNamespace._requestCache.set(cacheKey, result);
      return result;
    }

    const getByFolder = this._dbAdapter?.media?.files?.getByFolder;
    if (typeof getByFolder !== "function") {
      throw new AppError(
        "Media adapter is not available (media.files.getByFolder missing)",
        503,
        "MEDIA_ADAPTER_UNAVAILABLE",
      );
    }

    const result = await getByFolder(folderId as DatabaseId, {
      pageSize: limit,
      page: 1,
      sortField,
      sortDirection,
      recursive,
      tenantId: tenantId as DatabaseId,
    });

    if (result.success && result.data?.items) {
      result.data.items = result.data.items.map(
        (item: any) => this.mediaService.enrichMediaWithUrl(item, prefix) as any,
      );
      // `getByFolder` returns a pooled `DatabaseModule.wrap()` envelope that the
      // next wrap() call recycles; snapshot it before the request cache retains
      // the reference across the await window (same class as the media-list cache fix).
      if (!bypassCache) MediaNamespace._requestCache.set(cacheKey, { ...result });
    }

    return result;
  }

  /**
   * Folder-agnostic listing used when a caller asks for a recursive root listing.
   *
   * Mirrors `getByFolder`'s paginated `{ items, total }` contract and its sort
   * semantics without depending on an adapter-level `recursive` implementation
   * (only the MongoDB adapter applies it; the relational adapters ignore it).
   */
  private async findAcrossFolders(
    tenantId: DatabaseId | null | undefined,
    limit: number,
    sortField: "size" | "filename" | "updatedAt" | "createdAt" | "mimeType",
    sortDirection: "asc" | "desc",
    prefix?: string,
  ): Promise<
    DatabaseResult<{
      items: MediaItem[];
      total: number;
      page: number;
      pageSize: number;
      hasNextPage: boolean;
      hasPreviousPage: boolean;
    }>
  > {
    const crud = this._dbAdapter?.crud;
    if (typeof crud?.findMany !== "function") {
      throw new AppError(
        "Media adapter is not available (crud.findMany missing)",
        503,
        "MEDIA_ADAPTER_UNAVAILABLE",
      );
    }

    // Fetch `limit + 1` rows so `hasNextPage` needs no second COUNT query.
    const res = await crud.findMany<MediaItem>(
      "media",
      {},
      {
        tenantId: tenantId as DatabaseId,
        limit: limit + 1,
      },
    );

    if (!res.success || !Array.isArray(res.data)) {
      return res as unknown as DatabaseResult<{
        items: MediaItem[];
        total: number;
        page: number;
        pageSize: number;
        hasNextPage: boolean;
        hasPreviousPage: boolean;
      }>;
    }

    const rows = res.data as unknown as Array<Record<string, unknown>>;
    const direction = sortDirection === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const av = a[sortField];
      const bv = b[sortField];
      if (av === bv) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv));
      return cmp * direction;
    });

    const hasNextPage = rows.length > limit;
    const pageRows = hasNextPage ? rows.slice(0, limit) : rows;
    const items = pageRows.map(
      (row) =>
        this.mediaService.enrichMediaWithUrl(
          row as unknown as Record<string, unknown>,
          prefix,
        ) as unknown as MediaItem,
    );

    return {
      success: true,
      data: {
        items,
        total: items.length,
        page: 1,
        pageSize: limit,
        hasNextPage,
        hasPreviousPage: false,
      },
    };
  }

  /**
   * Look up a media record by ID under the branded `bootstrap` system scope for
   * anonymous, capability-token-authorized share links. Callers MUST verify the
   * share token and enforce cross-tenant isolation on the returned record.
   */
  async findSharedById<T extends BaseEntity = MediaItem>(
    fileId: string,
  ): Promise<DatabaseResult<T | null>> {
    if (!fileId) raise(400, "File ID is required");
    return this._dbAdapter.crud.findOne<T>(
      "media",
      { _id: fileId as DatabaseId } as Partial<T>,
      withSystemScope("bootstrap"),
    );
  }

  /**
   * List all virtual folders for the given tenant scope.
   */
  async getVirtualFolders(
    options: TenantOptions = {},
  ): Promise<DatabaseResult<SystemVirtualFolder[]>> {
    const { tenantId } = options;
    return this._dbAdapter.system.virtualFolder.getAll({
      tenantId: (tenantId ?? null) as DatabaseId | null,
    });
  }

  async findById(
    fileId: string,
    options: FindByIdOptions = {},
  ): Promise<DatabaseResult<MediaItem | null>> {
    if (!fileId) raise(400, "File ID is required");

    const { tenantId, prefix } = options;
    if (isMultiTenantEnabled() && !tenantId) {
      throw new AppError("Tenant ID required", 400, "TENANT_MISSING");
    }
    const cacheKey = `${tenantId ?? "global"}:media:${fileId}`;

    if (MediaNamespace._requestCache.has(cacheKey)) {
      return MediaNamespace._requestCache.get(cacheKey);
    }

    // Use crud.findOne as getById might be missing from some adapters
    const result = await this._dbAdapter.crud.findOne<MediaItem>(
      "media",
      { _id: fileId as DatabaseId },
      { tenantId: tenantId as DatabaseId },
    );

    if (result.success && result.data) {
      result.data = this.mediaService.enrichMediaWithUrl(result.data as any, prefix) as any;
      // `crud.findOne` returns a pooled wrap() envelope; snapshot before caching so
      // the request cache never retains a ring-buffer slot that a later query recycles.
      MediaNamespace._requestCache.set(cacheKey, { ...result });
    }

    return result;
  }

  /**
   * Hydrate many media documents by id in ONE query.
   *
   * The Media widget's display pillar renders one cell per list row; going
   * through `findById` per cell cost one request (and one point read) per row.
   * Documents already in the per-request cache are served from there, the rest
   * come from a single `findMany` — enriched exactly like `findById` so callers
   * cannot tell the two apart.
   */
  async findManyByIds(
    fileIds: readonly string[],
    options: FindByIdOptions = {},
  ): Promise<DatabaseResult<MediaItem[]>> {
    const { tenantId, prefix } = options;
    if (isMultiTenantEnabled() && !tenantId) {
      throw new AppError("Tenant ID required", 400, "TENANT_MISSING");
    }

    const ids = [...new Set(fileIds.filter((id): id is string => Boolean(id)))];
    const items: MediaItem[] = [];
    const missing: string[] = [];

    for (const id of ids) {
      const cached = MediaNamespace._requestCache.get(`${tenantId ?? "global"}:media:${id}`);
      const cachedItem = cached?.success ? (cached.data as MediaItem | null) : null;
      if (cachedItem) items.push(cachedItem);
      else missing.push(id);
    }

    if (missing.length === 0) return { success: true, data: items };

    const result = await this._dbAdapter.crud.findMany<MediaItem>(
      "media",
      { _id: { $in: missing as any } },
      { tenantId: tenantId as DatabaseId },
    );

    if (!result.success || !Array.isArray(result.data))
      return result as DatabaseResult<MediaItem[]>;

    for (const item of result.data) {
      const enriched = this.mediaService.enrichMediaWithUrl(
        item as any,
        prefix,
      ) as unknown as MediaItem;
      items.push(enriched);
      MediaNamespace._requestCache.set(`${tenantId ?? "global"}:media:${enriched._id}`, {
        success: true,
        data: enriched,
      });
    }

    return { success: true, data: items };
  }

  async exists(url: string, tenantId?: DatabaseId | null): Promise<boolean> {
    if (!url) return false;
    // 🚀 AGNOSTIC FIX: Handle both 'url' (Mongo) and 'path' (SQL) field names
    const isRelational = this._dbAdapter.type !== "mongodb";
    const filter: any = isRelational ? { path: url } : { url };

    const result = await this._dbAdapter.crud.findMany("media", filter, {
      tenantId: tenantId as DatabaseId,
      limit: 1,
    });
    return result.success && Array.isArray(result.data) && result.data.length > 0;
  }

  async getMetadata(file: File) {
    if (!isFileLike(file)) throw new AppError("Valid file is required", 400);
    const { mediaProcessingService } = await import("@src/utils/media/media-processing.server");
    const buffer = Buffer.from(await file.arrayBuffer());
    return mediaProcessingService.getMetadata(buffer);
  }

  // ── Mutations ──────────────────────────────────────────────────────────────

  async upload(file: File, options: UploadOptions): Promise<DatabaseResult<MediaItem>> {
    const {
      userId,
      access = "public",
      tenantId,
      watermarkOptions,
      folder = "global",
      skipResizing = false,
    } = options;

    return safeCall(async () => {
      if (!userId) throw new AppError("User ID is required for upload", 400);
      if (!isFileLike(file)) throw new AppError("A valid File object is required", 400);

      const result = await this.mediaService.saveMedia(
        file,
        userId,
        access,
        tenantId as any as DatabaseId,
        folder,
        watermarkOptions,
        null,
        skipResizing,
      );

      this.invalidateCache(tenantId);
      return result;
    });
  }

  async remote(url: string, options: RemoteOptions): Promise<DatabaseResult<MediaItem>> {
    const { userId, access = "public", tenantId } = options;
    return safeCall(async () => {
      if (!url) throw new AppError("URL is required", 400);
      if (!userId) throw new AppError("User ID is required", 400);

      const result = await this.mediaService.saveRemoteMedia(
        url,
        userId,
        access,
        tenantId as DatabaseId,
      );

      this.invalidateCache(tenantId);
      return result;
    });
  }

  /**
   * Persist a media patch and return the stored record.
   *
   * The record (not `void`) is the contract: `PATCH /api/media/:id` serialises
   * this envelope straight to the client, and a body that only carried
   * `{ success: true }` was adopted by the details modal as the media record —
   * blanking every field it renders.
   */
  async update(
    mediaId: string,
    data: any,
    options: TenantOptions = {},
  ): Promise<DatabaseResult<MediaItem | null>> {
    return safeCall(async () => {
      if (!mediaId) throw new AppError("Media ID is required", 400);

      await this.mediaService.updateMedia(mediaId, data, options.tenantId as DatabaseId);

      this.invalidateCache(options.tenantId);
      const updated = await this.findById(mediaId, { tenantId: options.tenantId });
      return updated.success ? (updated.data ?? null) : null;
    });
  }

  /**
   * Patch only the metadata keys the caller owns (share links, processing
   * state, transcoder output). Unlike {@link update}, concurrent writers cannot
   * drop each other's keys because the stored blob is never replaced wholesale.
   */
  async patchMetadata(
    mediaId: string,
    patch: Record<string, unknown>,
    options: TenantOptions = {},
  ): Promise<DatabaseResult<void>> {
    return safeCall(async () => {
      await this.mediaService.patchMetadata(mediaId, patch, options.tenantId as DatabaseId);
      this.invalidateCache(options.tenantId);
    });
  }

  async delete(fileId: string, options: TenantOptions = {}): Promise<DatabaseResult<void>> {
    return safeCall(async () => {
      if (!fileId) raise(400, "File ID is required");

      await this.mediaService.deleteMedia(fileId, options.tenantId as DatabaseId);

      this.invalidateCache(options.tenantId);
    });
  }

  /**
   * Move one or more media assets into a virtual folder (or root when targetFolderId is null/undefined).
   * Updates folderId only — physical storage paths are unchanged.
   */
  async move(
    fileIds: string[],
    targetFolderId?: string | null,
    options: TenantOptions = {},
  ): Promise<DatabaseResult<{ movedCount: number }>> {
    return safeCall(async () => {
      // Dedup in one pass — `filter` + `Set` + spread built two throwaway arrays.
      const ids: string[] = [];
      const seen = new Set<string>();
      for (const id of fileIds ?? []) {
        if (id && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
      if (ids.length === 0) throw new AppError("At least one media ID is required", 400);

      const { tenantId } = options;
      // Root destination: null clears folderId (virtual root)
      const result = await this._dbAdapter.media.files.move(
        ids as DatabaseId[],
        (targetFolderId || null) as DatabaseId,
        tenantId != null ? { tenantId: tenantId as DatabaseId } : withSystemScope("bootstrap"),
      );

      // `invalidateCache(tenantId)` already drops every key under the tenant
      // prefix — the folder-scoped sweep below it was a redundant O(n) pass.
      if (result.success) this.invalidateCache(tenantId);

      return result;
    });
  }

  async manipulate(
    id: string,
    manipulations: any,
    options: ManipulateOptions,
  ): Promise<DatabaseResult<MediaItem>> {
    const { userId, tenantId } = options;
    return safeCall(async () => {
      if (!id) throw new AppError("Media ID is required", 400);
      if (!userId) throw new AppError("User ID is required", 400);

      const result = await this.mediaService.manipulateMedia(
        id,
        manipulations,
        userId,
        tenantId as DatabaseId,
      );
      // In-place edits rewrite size/URL/thumbnails — every cached list and point
      // read for this tenant is now stale.
      this.invalidateCache(tenantId);
      return result;
    });
  }

  async batchProcess(
    ids: string[],
    options: BatchProcessOptions,
  ): Promise<DatabaseResult<MediaItem[]>> {
    const { userId, tenantId, ...config } = options;
    return safeCall(async () => {
      const result = await this.mediaService.batchProcessImages(
        ids,
        config,
        userId,
        tenantId as DatabaseId,
      );
      this.invalidateCache(tenantId);
      return result;
    });
  }

  async references(mediaId: string, options: TenantOptions = {}): Promise<DatabaseResult<any[]>> {
    return safeCall(async () => {
      if (!mediaId) throw new AppError("Media ID is required", 400);
      const refs = await this.mediaService.getMediaReferences(
        mediaId,
        options.tenantId as DatabaseId,
      );
      return refs.map((r) => ({
        ...r,
        entryName: r.entryName ?? r.entryId,
        fieldName: r.fieldName ?? r.fieldPath,
      }));
    });
  }

  /**
   * Returns all published collection entries that reference a specific mediaId.
   * Filters entries to only those with status "publish".
   */
  async getPublishedReferences(
    mediaId: string,
    options: TenantOptions = {},
  ): Promise<
    {
      collectionId: string;
      collectionName: string;
      entryId: string;
      entryName: string;
      fieldName: string;
    }[]
  > {
    if (!mediaId) throw new AppError("Media ID is required", 400);
    const refs = await this.mediaService.getPublishedReferences(
      mediaId,
      options.tenantId as DatabaseId,
    );
    return refs.map((r) => ({
      ...r,
      entryName: r.entryName ?? r.entryId,
      fieldName: r.fieldName ?? r.fieldPath,
    }));
  }

  async uploadVersion(
    mediaId: string,
    file: File,
    options: { userId: string; tenantId?: DatabaseId | null },
  ): Promise<DatabaseResult<MediaItem>> {
    const { userId, tenantId } = options;
    return safeCall(async () => {
      if (!mediaId) throw new AppError("Media ID is required", 400);
      if (!userId) throw new AppError("User ID is required", 400);
      if (!isFileLike(file)) throw new AppError("Valid file is required", 400);

      const result = await this.mediaService.uploadNewVersion(
        mediaId,
        file,
        userId,
        tenantId as DatabaseId,
      );
      this.invalidateCache(tenantId);
      return result;
    });
  }

  async restoreVersion(
    mediaId: string,
    versionNumber: number,
    options: { userId: string; tenantId?: DatabaseId | null },
  ): Promise<DatabaseResult<MediaItem>> {
    const { userId, tenantId } = options;
    return safeCall(async () => {
      if (!mediaId) throw new AppError("Media ID is required", 400);
      if (!versionNumber) throw new AppError("Version number is required", 400);
      if (!userId) throw new AppError("User ID is required", 400);

      const result = await this.mediaService.restoreVersion(
        mediaId,
        versionNumber,
        userId,
        tenantId as DatabaseId,
      );
      this.invalidateCache(tenantId);
      return result;
    });
  }

  /**
   * Release derivatives/version blobs that no media record references any more.
   * Runs without the job queue so it still works when `DISABLE_JOBS` is set or a
   * background job is stuck.
   */
  async cleanup(options: MediaCleanupOptions = {}): Promise<DatabaseResult<MediaCleanupResult>> {
    return safeCall(async () => {
      const data = await cleanupMediaVersions(this._dbAdapter, options);
      if (!options.dryRun) this.invalidateCache(options.tenantId);
      return data;
    });
  }

  /**
   * Reconcile persisted `processingStatus` values with the derivatives that
   * actually exist; optionally re-queue missing variant generation.
   */
  async syncStatus(
    options: MediaStatusSyncOptions = {},
  ): Promise<DatabaseResult<MediaStatusSyncResult>> {
    return safeCall(async () => {
      const data = await syncMediaProcessingStatus(this._dbAdapter, options);
      if (options.persist !== false || options.requeue) this.invalidateCache(options.tenantId);
      return data;
    });
  }
}
