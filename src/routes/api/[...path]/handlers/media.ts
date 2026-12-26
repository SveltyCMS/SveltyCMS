/**
 * @file src/routes/api/[...path]/handlers/media.ts
 * @description High-performance, stream-isolated Enterprise Media Management API endpoint routing.
 *
 * Features:
 * - Media list, point-read, batch-get, existence check, and advanced search
 * - Multipart, streaming, TUS resumable, and direct-to-storage uploads
 * - Asset manipulation, batch processing, transcoding, and version history
 * - Expiring/password-protected share links and bulk TAR.GZ downloads
 * - Publish-state mutation gate and storage analytics aggregations
 */

import { logger } from "@utils/logger";
import { nowISODateString } from "@utils/date";
import { clampPageSize } from "@utils/api-params";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { AppError, raise, rethrow } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type {
  DatabaseId,
  DatabaseResult,
  MediaItem as DbMediaItem,
  QueryFilter,
} from "@src/databases/db-interface";
import { successResponse, rawResponse } from "./base";
import { hasMediaPermission } from "./media-permissions";
import { handleMediaTranscode } from "./media-transcode";
import { getPrivateEnv } from "@src/databases/db";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { safeContentDispositionFilename } from "@utils/security/constants";
import { RateLimiter } from "@utils/rate-limit/rate-limiter";

import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import {
  createLink,
  matchesShareToken,
  validateLink,
  resolveMediaPathUnderRoot,
  type ShareLink,
} from "@src/utils/media/sharing";
import { redactShareLinksMetadata } from "@src/utils/media/share-link-public";
import { hashSharePassword, verifySharePassword } from "@src/utils/media/share-link-hash.server";
import { createVersion } from "@src/utils/media/media-storage.server";
import { resolveMimeTypeFromPath } from "@src/utils/media/slim-sniffer.server";
import { sanitizeMediaUpdatePayload, type FilterOptions } from "@utils/media/media-service.server";
import type { MediaItem } from "@utils/media/media-models";
import { resolveMediaConcurrency } from "@utils/media/media-concurrency";
import { resolveConfiguredMediaFolder } from "@utils/media/storage-adapters";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { cacheService } from "@src/databases/cache/cache-service";

// ─── Types & Helpers ──────────────────────────────────────────────────────

import { type MediaActor } from "./media/shared";

interface MediaPublishedReference {
  collectionId?: string;
  collectionName: string;
  entryId?: string;
  entryName: string;
  fieldName: string;
  status?: string;
}

interface MediaUploadItemResult {
  fileName: string;
  success: boolean;
  data?: MediaItem;
  message?: string;
  code?: string;
}

interface MediaManipulateBody {
  mediaId?: string;
  id?: string;
  manipulations?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ShareableMediaItem {
  _id?: DatabaseId;
  path: string;
  filename: string;
  mimeType?: string;
  metadata?: {
    sharedLinks?: StoredShareLink[];
    [key: string]: unknown;
  };
}

function actorIdOf(user: MediaActor): string {
  return user?._id ? String(user._id) : "system";
}

function extractErrorMessage(err: unknown): string | undefined {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return undefined;
}

/** TTL for the short-lived media list projection cache (`cacheService.set` takes seconds). */
const MEDIA_LIST_CACHE_TTL_S = 5;
const MEDIA_LIST_CACHE_PREFIX = "media:list:";

/** One tenant key for both the projection key and its invalidation scope. */
function mediaListTenantKey(tenantId?: DatabaseId | null): string {
  return tenantId ? String(tenantId) : "default";
}

/**
 * Drop cached media list projections for a tenant.
 *
 * Must run before a mutation response is returned: a picker reopened right
 * after an in-place edit would otherwise replay the pre-edit size/URL from
 * `handleMediaList`'s cache.
 */
async function invalidateMediaListCache(tenantId?: DatabaseId | null): Promise<void> {
  const tenantKey = mediaListTenantKey(tenantId);
  try {
    await cacheService.clearByPattern(MEDIA_LIST_CACHE_PREFIX, tenantKey);
  } catch (err) {
    logger.debug("[Media] Failed to invalidate media list cache", {
      tenantId: tenantKey,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function isFileLike(value: unknown): value is File {
  return (
    value != null &&
    typeof value === "object" &&
    "arrayBuffer" in value &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function" &&
    "name" in value
  );
}

/**
 * Record one media mutation on the audit chain.
 *
 * Best-effort: the file operation already succeeded, so a broken audit sink is
 * logged loudly instead of turning a completed upload/delete into a 500.
 */
async function recordMediaAudit(
  event: RequestEvent,
  tenantId: DatabaseId,
  eventType: AuditEventType,
  action: string,
  mediaId: string | null,
  details: Record<string, unknown> = {},
): Promise<void> {
  const actor = event.locals.user as { _id?: DatabaseId; email?: string; role?: string } | null;
  try {
    await auditLogService.log(
      action,
      {
        id: actor?._id ?? null,
        email: actor?.email ?? "unknown",
        role: actor?.role,
        ip: event.getClientAddress?.(),
      },
      { type: "media", id: (mediaId as DatabaseId | null) ?? null },
      eventType,
      "medium",
      details,
      tenantId,
    );
  } catch (err) {
    logger.error("[Media] Failed to write audit event", {
      eventType,
      mediaId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 🛡️ PUBLISH-STATE GATE: Prevents mutation of media assets referenced by published content.
 * Queries the MediaService to check if this media ID is referenced in any published entry.
 * Throws AppError(409) with details if the media is currently in use by published content.
 */
async function checkMediaNotReferencedByPublishedContent(
  cms: LocalCMS,
  mediaId: string,
  tenantId: DatabaseId,
): Promise<void> {
  // Fast path: if no mediaId, skip check (let downstream handler error with 400)
  if (!mediaId) return;

  let publishedRefs: MediaPublishedReference[] = [];

  // Use getPublishedReferences if available on the SDK namespace
  if (typeof cms.media.getPublishedReferences === "function") {
    publishedRefs = await cms.media.getPublishedReferences(mediaId, {
      tenantId,
    });
  } else {
    // Fallback: use standard references and filter for published status
    const result = await cms.media.references(mediaId, { tenantId });
    if (result.success && Array.isArray(result.data)) {
      publishedRefs = (result.data as MediaPublishedReference[]).filter(
        (r) => r.status === "publish",
      );
    }
  }

  if (publishedRefs.length > 0) {
    const detailSummary = publishedRefs
      .slice(0, 3)
      .map((r) => `"${r.entryName}" in "${r.collectionName}" (${r.fieldName})`)
      .join(", ");
    const remainder = publishedRefs.length > 3 ? ` and ${publishedRefs.length - 3} more` : "";
    throw new AppError(
      `Cannot modify asset: referenced by published content - ${detailSummary}${remainder}`,
      409,
      "MEDIA_REFERENCED_BY_PUBLISHED_CONTENT",
    );
  }
}

// ─── Main Dispatcher ─────────────────────────────────────────────────────────

export async function handleMediaRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, url, locals } = event;
  const { user } = locals;
  const method = segments[1];

  // Public share endpoints are token-gated and may run without tenant locals.
  // All other media operations fail closed when multi-tenant is on and the request
  // carries no tenant: a system admin who needs another tenant uses the explicit
  // `?tenantId=` super-admin override in the dispatcher, never an implicit bypass —
  // an unscoped admin request would otherwise reach the handlers with tenantId
  // null and crash there (500) instead of being rejected (400 TENANT_REQUIRED).
  const isSharePath = method === "share";
  if (!isSharePath && isMultiTenantEnabled() && !tenantId) {
    throw new AppError("Tenant ID required", 400, "TENANT_REQUIRED");
  }

  try {
    // Resumable uploads use PUT-style verbs that are not part of the generic
    // media CRUD switch. Ownership + token checks live in the TUS handler.
    if (method === "tus" && request.method !== "POST") {
      const tusRes = await handleMediaTus(event, cms, tenantId, user, segments);
      // Only a finalizing PATCH creates a media row (signalled by X-Media-Id);
      // intermediate chunk uploads must not pay a list-cache sweep.
      if (request.method === "PATCH" && tusRes.ok && tusRes.headers.has("X-Media-Id")) {
        await invalidateMediaListCache(tenantId);
      }
      return tusRes;
    }

    let response: Response;
    switch (request.method) {
      case "GET":
        response = await handleGetRoutes(event, cms, tenantId, user, method, url, segments);
        break;
      case "HEAD":
        throw new AppError(
          "HEAD is only supported for resumable uploads",
          405,
          "METHOD_NOT_ALLOWED",
        );
      case "OPTIONS":
        return new Response(null, { status: 204 });
      case "POST":
        response = await handlePostRoutes(event, cms, tenantId, user, method, segments);
        break;
      case "PATCH":
        if (method === "share") {
          response = await handleMediaShareExtend(event, cms, tenantId, user, segments);
        } else if (!method) {
          response = successResponse(event, null);
        } else {
          // The SDK answers with the STORED record (`data`), not `void`: the details
          // modal adopts this payload, and an envelope-only body used to blank it.
          response = rawResponse(
            event,
            redactMediaPayload(
              await cms.media.update(method, sanitizeMediaUpdatePayload(await request.json()), {
                tenantId,
              }),
            ),
          );
        }
        break;
      case "DELETE":
        response = await handleDeleteRoutes(event, cms, tenantId, user, method, segments);
        break;
      default:
        throw new AppError(`HTTP method ${request.method} not allowed`, 405, "METHOD_NOT_ALLOWED");
    }

    const isNonMutatingPost =
      request.method === "POST" &&
      (method === "upload-instructions" || method === "bulk-download" || method === "tus");
    if (response.ok && request.method !== "GET" && !isNonMutatingPost) {
      await invalidateMediaListCache(tenantId);
    }
    return response;
  } catch (err: unknown) {
    rethrow(err);
    // Expected client/auth errors should not spam stderr as "MediaRoute Error"
    if (err instanceof AppError) throw err;
    logger.error(`[MediaRoute Error] ${segments.join("/")}:`, err);
    throw new AppError(extractErrorMessage(err) || "Media route handler transaction failed", 500);
  }
}

// ─── HTTP Method Routers (O(1) Map Dispatch) ─────────────────────────────────

type MediaGetHandler = (
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  url: URL,
  segments: string[],
) => Promise<Response>;

const MEDIA_GET_MAP = new Map<string, MediaGetHandler>([
  ["exists", (event, cms, tenantId) => handleMediaExists(event, cms, tenantId)],
  [
    "references",
    (event, cms, tenantId, _url, segments) => handleMediaReferences(event, cms, tenantId, segments),
  ],
  ["share", (event, cms, tenantId) => handleMediaShareDownload(event, cms, tenantId)],
  ["analytics", (event, cms, tenantId) => handleMediaAnalytics(event, cms, tenantId)],
  ["bulk-download", (event, cms, tenantId) => handleMediaBulkDownload(event, cms, tenantId)],
  ["batch-get", (event, cms, tenantId, url) => handleMediaBatchGet(event, cms, tenantId, url)],
  ["search", (event, cms, tenantId, url) => handleMediaSearch(event, cms, tenantId, url)],
  ["list", (event, cms, tenantId, url) => handleMediaList(event, cms, tenantId, url)],
]);

type MediaPostHandler = (
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  segments: string[],
) => Promise<Response>;

const MEDIA_POST_MAP = new Map<string, MediaPostHandler>([
  ["upload", (event, cms, tenantId, user) => handleMediaUpload(event, cms, tenantId, user)],
  ["process", (event, cms, tenantId, user) => handleMediaProcess(event, cms, tenantId, user)],
  [
    "batch-process",
    (event, cms, tenantId, user) => handleMediaBatchProcess(event, cms, tenantId, user),
  ],
  ["transcode", (event, cms, tenantId, user) => handleMediaTranscode(event, cms, tenantId, user)],
  ["remote", (event, cms, tenantId, user) => handleMediaRemote(event, cms, tenantId, user)],
  ["trash", (event, cms, tenantId) => handleMediaPostDelete(event, cms, tenantId)],
  ["delete", (event, cms, tenantId) => handleMediaPostDelete(event, cms, tenantId)],
  [
    "manipulate",
    (event, cms, tenantId, user, segments) =>
      handleMediaManipulate(event, cms, tenantId, user, segments),
  ],
  [
    "edit",
    (event, cms, tenantId, user, segments) =>
      handleMediaManipulate(event, cms, tenantId, user, segments),
  ],
  ["bulk-download", (event, cms, tenantId) => handleMediaBulkDownload(event, cms, tenantId)],
  [
    "share",
    (event, cms, tenantId, user, segments) =>
      handleMediaShareCreate(event, cms, tenantId, user, segments),
  ],
  ["stream", (event, cms, tenantId, user) => handleMediaStreamUpload(event, cms, tenantId, user)],
  ["move", (event, cms, tenantId, user) => handleMediaMove(event, cms, tenantId, user)],
  ["tus", (event, _cms, tenantId, user) => handleMediaTusCreate(event, tenantId, user)],
  [
    "upload-instructions",
    (event, _cms, tenantId, user) => handleMediaUploadInstructions(event, tenantId, user),
  ],
  ["cleanup", (event, cms, tenantId, user) => handleMediaCleanup(event, cms, tenantId, user)],
  [
    "sync-status",
    (event, cms, tenantId, user) => handleMediaSyncStatus(event, cms, tenantId, user),
  ],
  [
    "version",
    (event, cms, tenantId, user, segments) => {
      if (segments[3] === "restore") {
        return handleMediaVersionRestore(event, cms, tenantId, user, segments);
      }
      if (segments[3] === "upload") {
        return handleMediaVersionUpload(event, cms, tenantId, user, segments);
      }
      return handleMediaVersionCreate(event, cms, tenantId, user, segments);
    },
  ],
]);

async function handleGetRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  _user: MediaActor,
  method: string | undefined,
  url: URL,
  segments: string[],
) {
  if (!method) {
    return handleMediaList(event, cms, tenantId, url);
  }

  const handler = MEDIA_GET_MAP.get(method);
  if (handler) {
    return handler(event, cms, tenantId, url, segments);
  }

  if (method === "version" && segments[2]) {
    if (segments[3] === "list") return handleMediaVersionList(event, cms, tenantId, segments);
    if (segments[3] === "compare") return handleMediaVersionCompare(event, cms, tenantId, segments);
  }

  return successResponse(
    event,
    redactMediaPayload(
      await cms.media.findById(method, {
        tenantId,
        prefix: url.searchParams.get("prefix") || undefined,
      }),
    ),
  );
}

async function handlePostRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  method: string | undefined,
  segments: string[],
) {
  if (!method) return handleMediaUpload(event, cms, tenantId, user);
  const handler = MEDIA_POST_MAP.get(method);
  if (handler) return handler(event, cms, tenantId, user, segments);
  if (method === "direct-upload" && segments[2] === "complete") {
    return handleMediaDirectUploadComplete(event, cms, tenantId, user);
  }
  throw new AppError(`Unknown POST target operation: ${method}`, 404);
}

async function handleDeleteRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  method: string | undefined,
  segments: string[],
) {
  // Every DELETE on the media namespace destroys or deactivates something: the
  // asset row (`:id`, `delete`, `trash`) or a share link. The dispatcher maps
  // DELETE -> media:delete, but the handler is the last line of defence for
  // direct/embedded callers and for targets added later, so require the catalog
  // capability once, here, before dispatch.
  if (!hasMediaPermission(event, user, "media:delete")) {
    raise(403, "Insufficient access for asset deletion", "FORBIDDEN");
  }
  if (method === "share") return handleMediaShareRevoke(event, cms, tenantId, user, segments);
  if (method === "delete" || method === "trash") return handleMediaPostDelete(event, cms, tenantId);
  if (method) {
    // Fast 404 before expensive published-reference scan (integration OOM root cause)
    const existing = await cms.media.findById(method, { tenantId });
    if (!existing.success || !existing.data) {
      throw new AppError("Media not found", 404, "NOT_FOUND");
    }
    // 🛡️ PUBLISH-STATE GATE: Block deletion of assets referenced by published content
    await checkMediaNotReferencedByPublishedContent(cms, method, tenantId);
    const deleted = await cms.media.delete(method, { tenantId });
    if (!deleted.success) {
      throw new AppError(deleted.message || "Failed to delete media", 400, "DELETE_FAILED");
    }
    await recordMediaAudit(event, tenantId, AuditEventType.MEDIA_DELETED, "Media deleted", method);
    return successResponse(event, { deleted: true, id: method });
  }
  return successResponse(event, null);
}

// ─── Route Implementations ──────────────────────────────────────────────────

/**
 * GET /api/media/batch-get?ids=a,b,c — hydrate many media documents in one call.
 *
 * The media widget's display pillar renders one cell per list row; fetching each
 * asset separately cost one `/api/media/:id` request per row (a 25-row list = 25
 * requests). One request answers the whole page. Accepts repeated `ids=` params
 * as well as a comma list, and is capped like the other batch endpoints so an
 * unbounded id list cannot become a query-amplification vector.
 */
export const MAX_BATCH_GET_IDS = 100;

export async function handleMediaBatchGet(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  url: URL,
) {
  const ids = [
    ...new Set(
      url.searchParams
        .getAll("ids")
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];

  if (ids.length === 0) throw new AppError("ids[] is required", 400, "INVALID_BATCH_IDS");
  if (ids.length > MAX_BATCH_GET_IDS) {
    throw new AppError(
      `Batch size exceeds maximum limit of ${MAX_BATCH_GET_IDS}`,
      400,
      "INVALID_BATCH_SIZE",
    );
  }

  const result = await cms.media.findManyByIds(ids, { tenantId });
  if (!result.success) {
    throw new AppError(result.message || "Failed to load media documents", 500);
  }

  return successResponse(event, redactMediaPayload(result.data ?? []));
}

export async function handleMediaExists(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const urlParam = event.url.searchParams.get("url");
  if (!urlParam) throw new AppError("URL parameter required", 400);
  return rawResponse(event, {
    exists: await cms.media.exists(urlParam, tenantId),
  });
}

export async function handleMediaList(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  url: URL,
) {
  const tenantKey = mediaListTenantKey(tenantId);
  const cacheKey = `media:list:${tenantKey}:${url.search}`;
  const bypassCache =
    url.searchParams.get("bypassCache") === "true" ||
    url.searchParams.get("nocache") === "true" ||
    url.searchParams.get("refresh") === "true";
  if (!bypassCache) {
    const cached = cacheService.getSync<DatabaseResult<unknown>>(cacheKey, tenantKey);
    if (cached) return rawResponse(event, redactMediaPayload(cached));
  }

  const fetchList = () =>
    cms.media.find({
      tenantId,
      bypassCache,
      limit: clampPageSize(url.searchParams.get("limit"), 100),
      folderId: url.searchParams.get("folderId") || undefined,
      recursive: url.searchParams.get("recursive") === "true",
      prefix: url.searchParams.get("prefix") || undefined,
      sortField: url.searchParams.get("sort") || undefined,
      sortDirection: url.searchParams.get("dir") === "asc" ? "asc" : "desc",
    });

  const res = bypassCache
    ? await fetchList()
    : await cacheService.coalesceQuery(cacheKey, fetchList);
  // Cache the redacted projection: a cached row must never carry the token back
  // out on a later request, and the raw token has no read-side use anyway.
  const redacted = res ? redactMediaPayload(res) : res;
  // `DatabaseModule.wrap()` returns pooled envelopes that the next wrap() call
  // reuses; taking a shallow snapshot before awaiting/caching keeps this request's
  // `data` pointer intact when a concurrent DB call recycles the pool slot.
  const snapshot = redacted ? { ...redacted } : redacted;
  if (!bypassCache && snapshot && snapshot.success) {
    // Await the write: an un-awaited set can land after a mutation's
    // `clearByPattern("media:list:")` and resurrect the pre-edit projection.
    await cacheService.set(cacheKey, snapshot, MEDIA_LIST_CACHE_TTL_S, tenantKey);
  }
  return rawResponse(event, snapshot);
}

/**
 * Move media assets into a virtual folder (or media root).
 * POST /api/media/move
 * Body: { fileIds: string[], targetFolderId?: string | null }
 *
 * Virtual move only — updates folderId; does not relocate storage blobs.
 */
export async function handleMediaMove(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for media move", 403, "FORBIDDEN");
  }

  let body: { fileIds?: unknown; targetFolderId?: unknown };
  try {
    body = await event.request.json();
  } catch {
    throw new AppError("Invalid JSON body", 400);
  }

  const rawIds = body?.fileIds;
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new AppError("fileIds must be a non-empty array", 400);
  }

  const fileIds = [
    ...new Set(rawIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)),
  ];
  if (fileIds.length === 0) {
    throw new AppError("fileIds must contain valid media IDs", 400);
  }

  // null / undefined / "" / "root" / "global" → media root (folderId = null)
  const rawTarget = body?.targetFolderId;
  let targetFolderId: string | null = null;
  if (typeof rawTarget === "string" && rawTarget.trim()) {
    const t = rawTarget.trim();
    if (t !== "root" && t !== "global") {
      targetFolderId = t;
    }
  }

  const result = await cms.media.move(fileIds, targetFolderId, { tenantId });
  if (!result.success) {
    throw (
      result.error ||
      new AppError(result.message || "Failed to move media", 500, "MEDIA_MOVE_FAILED")
    );
  }

  return successResponse(event, {
    movedCount: result.data?.movedCount ?? fileIds.length,
    fileIds,
    targetFolderId,
  });
}

export async function handleMediaReferences(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const mediaId = segments[2];
  if (!mediaId) throw new AppError("Media ID is required", 400);
  const result = await cms.media.references(mediaId, { tenantId });
  if (!result.success)
    throw result.error || new AppError(result.message || "Failed to scan references", 500);
  return successResponse(event, result.data);
}

export async function handleMediaUpload(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  parsedFormData?: FormData,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for asset upload", 403, "FORBIDDEN");
  }

  const contentType = event.request.headers.get("content-type");
  if (!contentType?.includes("multipart/form-data")) {
    throw new AppError("Invalid payload wrapper context structure", 400);
  }

  const formData = parsedFormData ?? (await event.request.formData());
  const files = formData.getAll("files") as File[];
  const singleFile = formData.get("file");

  if (isFileLike(singleFile) && files.length === 0) files.push(singleFile);
  if (files.length === 0)
    throw new AppError("No valid file arrays found inside submission bundle", 400);

  const concurrency = resolveMediaConcurrency(getPrivateEnv()?.CONCURRENT_UPLOAD_SIZE, 2);
  const results: Array<MediaUploadItemResult | undefined> = Array.from({ length: files.length });
  let nextIndex = 0;

  async function uploadWorker() {
    while (nextIndex < files.length) {
      const currentIndex = nextIndex++;
      const file = files[currentIndex];
      if (!isFileLike(file)) continue;

      try {
        const res = await cms.media.upload(file, {
          userId: actorIdOf(user),
          tenantId,
        });
        results[currentIndex] = res.success
          ? { fileName: file.name, success: true, data: res.data }
          : { fileName: file.name, success: false, message: res.message };
      } catch (err: unknown) {
        // Preserve error code from AppError / Node.js filesystem errors
        const code =
          err instanceof AppError
            ? err.code
            : (err as NodeJS.ErrnoException | null)?.code || undefined;
        results[currentIndex] = {
          fileName: file.name,
          success: false,
          message: extractErrorMessage(err),
          ...(code ? { code } : {}),
        };
      }
    }
  }

  // Launch N workers — each pulls the next file as it finishes (no chunk blocking)
  const workers = Array.from({ length: Math.min(concurrency, files.length) }, uploadWorker);
  await Promise.all(workers);

  const auditWrites: Promise<void>[] = [];
  for (const entry of results) {
    if (!entry || entry.success !== true) continue;
    const uploadedId = entry.data?._id ?? (entry.data as { id?: unknown } | undefined)?.id ?? null;
    auditWrites.push(
      recordMediaAudit(
        event,
        tenantId,
        AuditEventType.MEDIA_UPLOADED,
        "Media uploaded",
        uploadedId ? String(uploadedId) : null,
        { fileName: entry.fileName },
      ),
    );
  }
  if (auditWrites.length > 0) {
    await Promise.all(auditWrites);
  }

  return successResponse(event, results.filter(Boolean));
}

export async function handleMediaProcess(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  const formData = await event.request.formData();
  const processType = formData.get("processType") as string;
  if (!processType) throw new AppError("Processing verification routing identifier expected", 400);

  if (
    ["metadata", "batch"].includes(processType) &&
    !hasMediaPermission(event, user, "media:write")
  ) {
    throw new AppError("Insufficient permissions for execution parameters", 403, "FORBIDDEN");
  }

  switch (processType) {
    case "metadata": {
      const file = formData.get("file");
      if (!isFileLike(file)) throw new AppError("Target asset source binary required", 400);
      return successResponse(event, await cms.media.getMetadata(file));
    }
    case "save":
      return handleMediaUpload(event, cms, tenantId, user, formData);
    case "delete": {
      if (!hasMediaPermission(event, user, "media:delete")) {
        throw new AppError("Insufficient permissions for target deletion", 403, "FORBIDDEN");
      }
      const mediaId = formData.get("mediaId") as string;
      if (!mediaId) throw new AppError("Identifier expected", 400);
      const deleteResult = await cms.media.delete(mediaId, { tenantId });
      if (deleteResult.success) {
        await recordMediaAudit(
          event,
          tenantId,
          AuditEventType.MEDIA_DELETED,
          "Media deleted",
          mediaId,
        );
      }
      return successResponse(event, null);
    }
    case "batch": {
      const mediaIdsRaw = formData.get("mediaIds") as string;
      const optionsRaw = formData.get("options") as string;
      if (!mediaIdsRaw) throw new AppError("Batch array target collection expected", 400);

      let parsedIds: unknown;
      try {
        parsedIds = JSON.parse(mediaIdsRaw);
      } catch (err) {
        rethrow(err);
        raise(400, "mediaIds must be a JSON array of media IDs", "INVALID_BATCH_IDS");
      }
      if (!Array.isArray(parsedIds)) {
        raise(400, "mediaIds must be a JSON array of media IDs", "INVALID_BATCH_IDS");
      }

      // Ceiling checked BEFORE any per-item work: each id feeds a serial
      // manipulateMedia() loop downstream, so an unbounded list is a
      // payload-exhaustion DoS. Mirrors MAX_BULK_DOWNLOAD_IDS below and
      // MAX_BATCH_SIZE / MAX_USER_BATCH_SIZE in the token + user handlers.
      const MAX_BATCH_PROCESS_IDS = 100;
      if (parsedIds.length > MAX_BATCH_PROCESS_IDS) {
        raise(
          400,
          `Batch size exceeds maximum limit of ${MAX_BATCH_PROCESS_IDS}`,
          "INVALID_BATCH_SIZE",
        );
      }

      return successResponse(
        event,
        await cms.media.batchProcess(parsedIds.map(String), {
          ...(optionsRaw ? (JSON.parse(optionsRaw) as Record<string, unknown>) : {}),
          userId: actorIdOf(user),
          tenantId,
        }),
      );
    }
    default:
      throw new AppError(`Process key configuration matching '${processType}' unrecognized`, 404);
  }
}

export async function handleMediaRemote(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for remote media ingestion", 403, "FORBIDDEN");
  }
  const body = (await event.request.json().catch(() => ({}))) as {
    url?: unknown;
    access?: unknown;
  };
  const remoteUrl = typeof body.url === "string" ? body.url : "";
  const access = body.access === "private" ? "private" : "public";
  if (!remoteUrl) throw new AppError("Remote tracking ingestion URL target required", 400);
  const result = await cms.media.remote(remoteUrl, {
    userId: actorIdOf(user),
    access,
    tenantId,
  });
  if (!result.success)
    throw result.error || new AppError(result.message || "Remote stream ingestion failed", 500);
  return successResponse(event, result.data);
}

export async function handleMediaPostDelete(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  const body = (await event.request.json().catch(() => ({}))) as {
    id?: unknown;
    url?: unknown;
  };
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const legacyUrl = typeof body.url === "string" ? body.url.trim() : "";
  if (!id && !legacyUrl) throw new AppError("Target asset identification criteria expected", 400);
  if (!event.locals.user) throw new AppError("Authentication required", 401, "UNAUTHORIZED");

  if (!hasMediaPermission(event, event.locals.user, "media:delete")) {
    throw new AppError("Insufficient permissions for deletion execution block", 403, "FORBIDDEN");
  }

  let targetId = id;
  if (!targetId && legacyUrl) {
    const filter = (
      cms.db.type === "mongodb" ? { url: legacyUrl } : { path: legacyUrl }
    ) as QueryFilter<DbMediaItem>;
    const res = await cms.db.crud.findOne<DbMediaItem>("media", filter, { tenantId });
    if (!res.success || !res.data) throw new AppError("Target reference missing or scrubbed", 404);
    targetId = String(res.data._id);
  }

  // 🛡️ PUBLISH-STATE GATE: Block deletion of assets referenced by published content
  await checkMediaNotReferencedByPublishedContent(cms, targetId || id, tenantId);

  const result = await cms.media.delete(targetId, { tenantId });
  if (!result.success) throw result.error || new AppError(result.message || "Deletion failed", 500);
  await recordMediaAudit(event, tenantId, AuditEventType.MEDIA_DELETED, "Media deleted", targetId);
  return successResponse(event, { success: true });
}

export async function handleMediaManipulate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  segments: string[],
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient structural operational context authority", 403, "FORBIDDEN");
  }

  const contentType = event.request.headers.get("content-type") || "";
  let id: string | undefined = segments[2];
  let body: MediaManipulateBody = {};

  if (contentType.includes("application/json")) {
    body = (await event.request.json().catch(() => ({}))) as MediaManipulateBody;
  } else if (contentType.includes("multipart/form-data")) {
    const formData = await event.request.formData();
    for (const [key, value] of formData.entries()) {
      try {
        body[key] = typeof value === "string" ? JSON.parse(value) : value;
      } catch {
        body[key] = value;
      }
    }
  }

  id =
    id ||
    (typeof body.mediaId === "string" ? body.mediaId : undefined) ||
    (typeof body.id === "string" ? body.id : undefined);
  if (!id) throw new AppError("Asset entity matrix identification value missing", 400);

  if (
    !body.manipulations ||
    typeof body.manipulations !== "object" ||
    Object.keys(body.manipulations).length === 0
  ) {
    throw new AppError("Manipulation instruction set is required", 400);
  }

  // 🛡️ PUBLISH-STATE GATE: Block manipulation of assets referenced by published content
  await checkMediaNotReferencedByPublishedContent(cms, id, tenantId);

  const result = await cms.media.manipulate(id, body.manipulations, {
    userId: actorIdOf(user),
    tenantId,
  });
  if (!result.success) {
    if (result.error instanceof AppError) throw result.error;
    if (result.message === "Media not found") {
      throw new AppError("Media not found", 404, "MEDIA_NOT_FOUND");
    }
    throw new AppError(result.message || "Manipulation conversion framework fault", 500);
  }
  return successResponse(event, result.data);
}

/** Preset → Sharp filter mapping for batch processing. Values are percentages. */
const BATCH_FILTER_PRESETS: Record<string, FilterOptions> = {
  vivid: { saturation: 25, contrast: 10 },
  bw: { grayscale: 100 },
  sepia: { sepia: 80 },
  dramatic: { contrast: 30, saturation: 15, brightness: -5 },
};

const BATCH_MAX_ASSETS = 100;
const BATCH_MAX_WIDTH = 4096;
const BATCH_MIN_WIDTH = 32;

/**
 * Batch image transformation (`POST /api/media/batch-process`).
 *
 * Applies the same `MediaService.manipulateMedia` pipeline used by the editor to
 * every selected image. Each asset is gated by the publish-state check, so a
 * batch cannot silently rewrite media referenced by published content; failures
 * are reported per id instead of aborting the whole batch.
 */
export async function handleMediaBatchProcess(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: unknown,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for batch media processing", 403, "FORBIDDEN");
  }

  const body = await event.request.json().catch(() => ({}) as Record<string, unknown>);
  const ids = Array.isArray(body.ids)
    ? (body.ids as unknown[]).filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  if (ids.length === 0) throw new AppError("Select at least one asset", 400, "BAD_REQUEST");
  if (ids.length > BATCH_MAX_ASSETS) {
    throw new AppError(`Batch limit is ${BATCH_MAX_ASSETS} assets`, 400, "BAD_REQUEST");
  }

  const operation = String(body.operation ?? "");
  const params =
    body.params && typeof body.params === "object" ? (body.params as Record<string, unknown>) : {};

  let manipulations: Record<string, unknown>;
  if (operation === "filter") {
    const preset = String(params.filterPreset ?? "vivid");
    const filters = BATCH_FILTER_PRESETS[preset];
    if (!filters) throw new AppError(`Unknown filter preset: ${preset}`, 400, "BAD_REQUEST");
    manipulations = { filters };
  } else if (operation === "resize") {
    const width = Number(params.width);
    if (!Number.isInteger(width) || width < BATCH_MIN_WIDTH || width > BATCH_MAX_WIDTH) {
      throw new AppError(
        `Resize width must be between ${BATCH_MIN_WIDTH} and ${BATCH_MAX_WIDTH} px`,
        400,
        "BAD_REQUEST",
      );
    }
    manipulations = { resize: { width } };
  } else if (operation === "watermark") {
    const text = typeof params.text === "string" ? params.text.trim().slice(0, 120) : "";
    if (!text) throw new AppError("Watermark text is required", 400, "BAD_REQUEST");
    manipulations = {
      watermarks: [
        { type: "text", text, x: 24, y: 24, fontSize: 32, opacity: 0.8, color: "#ffffff" },
      ],
    };
  } else {
    throw new AppError(`Unsupported batch operation: ${operation}`, 400, "BAD_REQUEST");
  }

  const results: Array<{ id: string; success: boolean; error?: string }> = Array.from({
    length: ids.length,
  });
  const actorId =
    user && typeof user === "object" && "_id" in user
      ? String((user as { _id: unknown })._id)
      : "system";
  const concurrency = Math.min(
    resolveMediaConcurrency(getPrivateEnv()?.CONCURRENT_UPLOAD_SIZE, 4),
    ids.length,
  );
  // Full failure details stay in the server log; production responses only get
  // a generic message so paths/engine internals are not leaked to the client.
  const exposeBatchErrorDetails = process.env.NODE_ENV !== "production";
  let nextIndex = 0;

  async function batchWorker(): Promise<void> {
    while (nextIndex < ids.length) {
      const currentIndex = nextIndex++;
      const id = ids[currentIndex];
      try {
        await checkMediaNotReferencedByPublishedContent(cms, id, tenantId);
        const result = await cms.media.manipulate(
          id,
          { ...manipulations, saveBehavior: "overwrite" },
          { userId: actorId, tenantId },
        );
        if (result.success) {
          results[currentIndex] = { id, success: true };
        } else {
          const detail = result.message || "Processing failed";
          logger.warn(`[MediaBatchProcess] Asset ${id} failed`, detail);
          results[currentIndex] = {
            id,
            success: false,
            error: exposeBatchErrorDetails ? detail : "Processing failed",
          };
        }
      } catch (err) {
        logger.error(`[MediaBatchProcess] Asset ${id} failed`, err);
        const detail = err instanceof Error ? err.message : String(err);
        results[currentIndex] = {
          id,
          success: false,
          error: exposeBatchErrorDetails ? detail : "Processing failed",
        };
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, batchWorker));

  const processed = results.filter((entry) => entry.success).length;
  const failed = results.length - processed;
  return successResponse(event, { processed, failed, results });
}

export async function handleMediaVersionCreate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  segments: string[],
) {
  const mediaId = segments[2];
  if (!mediaId) throw new AppError("Media reference target identifier required", 400);

  const formData = await event.request.formData();
  const file = formData.get("file");
  if (!isFileLike(file))
    throw new AppError("Target payload matrix type must match binary File structure", 400);
  const reason = (formData.get("reason") as string) || undefined;

  // 🛡️ PUBLISH-STATE GATE + file read + existing version count run concurrently.
  const [, arrayBuffer, existing] = await Promise.all([
    checkMediaNotReferencedByPublishedContent(cms, mediaId, tenantId),
    file.arrayBuffer(),
    cms.media.findById(mediaId, { tenantId }),
  ]);

  // Hash the file content for version identity tracking
  const buffer = Buffer.from(arrayBuffer);
  const hash = crypto.createHash("sha256").update(buffer).digest("hex");

  // Count existing versions to determine next version number
  const existingMeta =
    existing.success && existing.data
      ? (existing.data.metadata as { versions?: unknown[] } | undefined)
      : undefined;
  const versions = Array.isArray(existingMeta?.versions) ? existingMeta.versions : [];

  // Upload the new version via CMS adapter
  const actorId = actorIdOf(user);
  const result = await cms.media.uploadVersion(mediaId, file, {
    userId: actorId,
    tenantId,
  });
  if (!result.success)
    throw result.error || new AppError(result.message || "Version creation transaction fault", 500);

  // Build structured version metadata using createVersion utility
  const version = createVersion(
    mediaId as DatabaseId,
    actorId as DatabaseId,
    "update",
    hash,
    file.size,
    [{ field: "content", type: "modify" }],
    { path: file.name, reason, nextVersionNumber: versions.length + 1 },
  );

  return successResponse(event, { version, media: result.data });
}

export async function handleMediaVersionUpload(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  segments: string[],
) {
  const mediaId = segments[2];
  if (!mediaId) throw new AppError("Media reference target identifier required", 400);
  const formData = await event.request.formData();
  const file = formData.get("file");
  if (!isFileLike(file))
    throw new AppError("Target payload matrix type must match binary File structure", 400);
  // 🛡️ PUBLISH-STATE GATE: Block version upload for assets referenced by published content
  await checkMediaNotReferencedByPublishedContent(cms, mediaId, tenantId);
  const result = await cms.media.uploadVersion(mediaId, file, {
    userId: actorIdOf(user),
    tenantId,
  });
  if (!result.success)
    throw (
      result.error || new AppError(result.message || "Pipeline variation write tracking fault", 500)
    );
  return successResponse(event, result.data);
}

export async function handleMediaVersionRestore(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  segments: string[],
) {
  const mediaId = segments[2];
  if (!mediaId) throw new AppError("Media reference target identifier required", 400);
  const { versionNumber } = (await event.request.json().catch(() => ({}))) as {
    versionNumber?: unknown;
  };
  if (!versionNumber) throw new AppError("Target variation index integer required", 400);
  // 🛡️ PUBLISH-STATE GATE: Block version restore for assets referenced by published content
  await checkMediaNotReferencedByPublishedContent(cms, mediaId, tenantId);
  const result = await cms.media.restoreVersion(mediaId, Number(versionNumber), {
    userId: actorIdOf(user),
    tenantId,
  });
  if (!result.success)
    throw (
      result.error ||
      new AppError(result.message || "Pipeline revision activation transaction fault", 500)
    );
  return successResponse(event, result.data);
}

/**
 * A share entry as persisted under `media.metadata.sharedLinks`.
 *
 * `tokenHash` is the only capability form: the SHA-256 digest of the raw token.
 * The raw token is returned once at creation and never stored, so there is no
 * second token field to read.
 */
interface StoredShareLink {
  active?: boolean;
  createdAt?: string;
  downloadCount?: number;
  expiresAt?: string | null;
  passwordHash?: string;
  tokenHash?: string;
}

/** Stable secret identity of a stored link, for read-back verification. */
function shareLinkKey(link: StoredShareLink): string | undefined {
  return link.tokenHash;
}

/**
 * Removes share-link capabilities from a media payload before it leaves the
 * API. The raw token is returned exactly once, at creation; list/get responses
 * expose only non-secret metadata (`active`, `expiresAt`, `downloadCount`, …).
 */
function redactMediaPayload<T>(payload: T): T {
  if (Array.isArray(payload)) {
    return payload.map((item) => redactMediaPayload(item)) as T;
  }
  if (!payload || typeof payload !== "object") return payload;
  const record = payload as Record<string, unknown>;
  // `DatabaseResult` envelopes carry the row(s) under `data`.
  const redactedData =
    record.data && typeof record.data === "object" ? redactMediaPayload(record.data) : record.data;
  const metadata = record.metadata;
  const redactedMetadata =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? redactShareLinksMetadata(metadata as Record<string, unknown>)
      : metadata;
  if (redactedData === record.data && redactedMetadata === metadata) return payload;
  return { ...record, data: redactedData, metadata: redactedMetadata } as T;
}

/** `null` = the row exists but carries no `sharedLinks` array yet. */
function readStoredLinks(
  media: { metadata?: unknown } | null | undefined,
): StoredShareLink[] | null {
  const metadata = media?.metadata as { sharedLinks?: unknown } | undefined;
  return Array.isArray(metadata?.sharedLinks) ? (metadata.sharedLinks as StoredShareLink[]) : null;
}

/**
 * Patch `metadata.sharedLinks` without replacing the rest of the metadata blob.
 *
 * Whole-blob writes raced the variant pipeline: the upload job snapshots
 * `metadata` when it starts and writes it back when Sharp finishes, so a link
 * created in that window was silently dropped and the client received a token
 * for a link that did not exist. The patch path only touches this one key, and
 * a failed write is raised instead of being swallowed by the SDK result.
 */
async function patchSharedLinks(
  cms: LocalCMS,
  mediaId: string,
  tenantId: DatabaseId,
  mutate: (links: StoredShareLink[]) => StoredShareLink[],
): Promise<StoredShareLink[]> {
  const mediaRes = await cms.media.findById(mediaId, { tenantId });
  if (!mediaRes.success || !mediaRes.data) throw new AppError("Media item not found", 404);

  const next = mutate(readStoredLinks(mediaRes.data) ?? []);
  const persisted = await cms.media.patchMetadata(mediaId, { sharedLinks: next }, { tenantId });
  if (!persisted.success) {
    throw new AppError(
      `Share link could not be persisted: ${persisted.message || "unknown error"}`,
      500,
      "SHARE_LINK_PERSIST_FAILED",
    );
  }

  // A relational `updateMetadata` whose row filter matches nothing still
  // reports success, and a swallowed result once handed clients a token for a
  // link that did not exist. Read back and refuse to answer 200 in that case.
  const verify = await cms.media.findById(mediaId, { tenantId });
  const stored = verify.success ? readStoredLinks(verify.data) : null;
  const storedKeys = stored
    ? new Set(
        stored
          .map((candidate) => shareLinkKey(candidate))
          .filter((key): key is string => typeof key === "string"),
      )
    : null;
  const expectedKeys = next
    .map((link) => shareLinkKey(link))
    .filter((key): key is string => typeof key === "string");
  const confirmed =
    stored !== null &&
    storedKeys !== null &&
    stored.length === next.length &&
    expectedKeys.length === next.length &&
    expectedKeys.every((key) => storedKeys.has(key));
  if (!confirmed) {
    logger.error("[Share] Link patch not visible after write", {
      mediaId,
      expected: next.length,
      stored: stored?.length ?? null,
    });
    throw new AppError("Share link could not be persisted", 500, "SHARE_LINK_PERSIST_FAILED");
  }
  return next;
}

export async function handleMediaShareCreate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  segments: string[],
) {
  const mediaId = segments[2];
  if (!mediaId)
    throw new AppError("Media record targeted tracking location identifier required", 400);

  // 🛡️ Share links expose the asset to anonymous download — creating one is a
  // write-class action and must not ride on the read-only dispatcher gate.
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for share-link creation", 403, "FORBIDDEN");
  }

  const { expiryHours, password } = (await event.request.json().catch(() => ({}))) as {
    expiryHours?: unknown;
    password?: unknown;
  };
  const link = createLink(mediaId as DatabaseId, String(user?._id ?? "system") as DatabaseId, {
    hours: expiryHours ? Number(expiryHours) : 24,
    passwordHash: password ? await hashSharePassword(String(password)) : undefined,
  });

  await patchSharedLinks(cms, mediaId, tenantId, (links) => [
    ...links,
    {
      // Capability handling: persist only the digest. `link.tokenHash` is the
      // SHA-256 hash produced by `createLink`; the raw token is returned to
      // the caller below and is never stored.
      tokenHash: link.tokenHash,
      expiresAt: link.expiresAt,
      passwordHash: link.passwordHash,
      downloadCount: 0,
      createdAt: link.createdAt,
      active: true,
    },
  ]);

  return successResponse(event, {
    token: link.rawToken,
    expiresAt: link.expiresAt,
  });
}

/** Revoke a share link (soft-deactivate) — DELETE /api/media/share/{mediaId}/{token} */
export async function handleMediaShareRevoke(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  _user: MediaActor,
  segments: string[],
) {
  const mediaId = segments[2];
  const token = segments[3];
  if (!mediaId || !token) throw new AppError("Media identifier and share token required", 400);

  // `revoke()` is an immutable helper (returns a new link) — the previous
  // call discarded its return value, so revoking was a silent no-op.
  await patchSharedLinks(cms, mediaId, tenantId, (links) => {
    const idx = links.findIndex((l) => matchesShareToken(l, token));
    if (idx === -1) throw new AppError("Share link not found", 404);
    const next = [...links];
    next[idx] = { ...links[idx], active: false };
    return next;
  });

  return successResponse(event, { success: true });
}

/** Extend a share link expiry — PATCH /api/media/share/{mediaId}/{token} */
export async function handleMediaShareExtend(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  _user: MediaActor,
  segments: string[],
) {
  const mediaId = segments[2];
  const token = segments[3];
  if (!mediaId || !token) throw new AppError("Media identifier and share token required", 400);

  const { expiryHours } = (await event.request.json().catch(() => ({}))) as {
    expiryHours?: unknown;
  };
  const hours = expiryHours ? Number(expiryHours) : 24;
  if (hours <= 0 || !Number.isFinite(hours))
    throw new AppError("Expiry hours must be a positive number", 400);

  // `extend()` is immutable too — read the patched array back instead of the
  // stale `links[idx]` the helper never mutated.
  const links = await patchSharedLinks(cms, mediaId, tenantId, (current) => {
    const idx = current.findIndex((l) => matchesShareToken(l, token));
    if (idx === -1) throw new AppError("Share link not found", 404);
    const expiresAt = new Date(current[idx].expiresAt ?? Date.now());
    expiresAt.setHours(expiresAt.getHours() + hours);
    const next = [...current];
    next[idx] = { ...current[idx], expiresAt: expiresAt.toISOString() };
    return next;
  });

  return successResponse(event, {
    expiresAt: links.find((link) => matchesShareToken(link, token))?.expiresAt,
  });
}

const sharePasswordLimiter = new RateLimiter({
  IP: [15, "m"],
  IPUA: [15, "m"],
});

export async function handleMediaShareDownload(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  const id = event.url.searchParams.get("id");
  const token = event.url.searchParams.get("token");
  let password =
    event.request.headers.get("x-share-password") || event.url.searchParams.get("password") || "";
  if (!password && event.request.method === "POST") {
    const body = await event.request.json().catch(() => null);
    if (body && typeof (body as { password?: unknown }).password === "string") {
      password = (body as { password: string }).password;
    }
  }
  if (!id || !token)
    throw new AppError("Resource context matrix validation tracking values expected", 400);

  const mediaRes = await cms.media.findById(id, { tenantId });
  if (!mediaRes.success || !mediaRes.data)
    throw new AppError("Media document record unavailable", 404);

  const item = mediaRes.data as unknown as ShareableMediaItem;
  const link = (item.metadata?.sharedLinks || []).find((l: StoredShareLink) =>
    matchesShareToken(l, token),
  );
  if (!link)
    throw new AppError("Target delivery link registration mismatch or signature expired", 404);

  const shareLink: ShareLink = {
    _id: id as DatabaseId,
    tokenHash: link.tokenHash ?? "",
    active: link.active !== false,
    expiresAt: link.expiresAt as ShareLink["expiresAt"],
    downloadCount: link.downloadCount || 0,
    fileId: id as DatabaseId,
    createdBy: "system" as DatabaseId,
    createdAt: (link.createdAt || nowISODateString()) as ShareLink["createdAt"],
    passwordHash: link.passwordHash,
    logs: [],
  };

  // Validate the non-password gates first. Passing the full shareLink here
  // made validateLink return `password_required` for every password link, so
  // the timing-safe HMAC check below was unreachable. The password itself is
  // verified separately against the stored hash.
  const validation = validateLink({ ...shareLink, passwordHash: undefined });
  if (!validation.ok) {
    throw new AppError(
      `Shared resource validation flag failure: ${validation.reason}`,
      validation.reason === "expired" ? 410 : 404,
    );
  }

  // 🛡️ Timing-safe HMAC verification (every link stores hashSharePassword;
  // the pre-HMAC plain-SHA-256 scheme was removed in 2026-08).
  if (shareLink.passwordHash) {
    if (await sharePasswordLimiter.isLimited(event)) {
      raise(429, "Too many share password attempts. Please try again later.", "RATE_LIMITED");
    }
    if (!(await verifySharePassword(password, shareLink.passwordHash))) {
      return successResponse(event, { passwordRequired: true });
    }
  }

  const storageType = getPublicSettingSync("MEDIA_STORAGE_TYPE") || "local";
  const mediaFolder = resolveConfiguredMediaFolder() || "mediaFolder";
  const cloudUrl =
    getPublicSettingSync("MEDIA_CLOUD_PUBLIC_URL") || getPublicSettingSync("MEDIASERVER_URL");

  // Bump the counter through a partial patch: the whole-blob write also
  // rewrote every other metadata key from this request's snapshot.
  const downloadLinks = (item.metadata?.sharedLinks || []).map((candidate: StoredShareLink) =>
    matchesShareToken(candidate, token)
      ? { ...candidate, downloadCount: (candidate.downloadCount || 0) + 1 }
      : candidate,
  );

  if (storageType !== "local" && cloudUrl) {
    const counted = await cms.media.patchMetadata(id, { sharedLinks: downloadLinks }, { tenantId });
    if (!counted.success) {
      // A failed counter must not deny the download the visitor already paid for.
      logger.warn("[Share] Download counter update failed", {
        mediaId: id,
        error: counted.message,
      });
    }
    const base = cloudUrl.replace(/\/+$/, "");
    const folder = mediaFolder.replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
    return new Response(null, {
      status: 302,
      headers: {
        Location: folder ? `${base}/${folder}/${item.path}` : `${base}/${item.path}`,
        "Cache-Control": "private, no-store",
      },
    });
  }

  // `path.resolve` (not `join`) so an absolute harness `MEDIA_FOLDER`
  // (`/home/runner/.../tests/integration/.media`, E2E) resolves instead of being
  // appended to cwd. Do NOT strip a leading slash here — that re-rooted the
  // absolute Linux harness path under cwd and 404'd every share download.
  const fullPath = resolveMediaPathUnderRoot(mediaFolder, item.path);

  // 🛡️ Defense-in-depth: mirror the LocalStorageAdapter guard. item.path is
  // normally written only via buildOriginalRelPath (which the upload path
  // constrains), but legacy rows / direct DB edits must not turn this
  // download endpoint into a file-read primitive outside the media root.
  const mediaRootFull = resolveMediaPathUnderRoot(mediaFolder) + path.sep;
  if (!path.resolve(fullPath).startsWith(mediaRootFull)) {
    throw new AppError("Invalid media path", 400, "BAD_REQUEST");
  }

  try {
    const storedMime = typeof item.mimeType === "string" ? item.mimeType : undefined;
    const extraNames = typeof item.filename === "string" ? [item.filename] : undefined;
    const [counted, stats, mimeType] = await Promise.all([
      cms.media.patchMetadata(id, { sharedLinks: downloadLinks }, { tenantId }),
      fsp.stat(fullPath),
      resolveMimeTypeFromPath(fullPath, storedMime, extraNames),
    ]);
    if (!counted.success) {
      // A failed counter must not deny the download the visitor already paid for.
      logger.warn("[Share] Download counter update failed", {
        mediaId: id,
        error: counted.message,
      });
    }

    // Explicit web-stream conversion + abort teardown: a raw Node stream passed to
    // Response can leak the fd / surface uncaught fs errors when the client aborts.
    const fileStream = fs.createReadStream(fullPath);
    event.request.signal.addEventListener("abort", () => fileStream.destroy(), { once: true });
    const webStream = Readable.toWeb(fileStream);

    const safeDownloadName = safeContentDispositionFilename(item.filename);

    return new Response(webStream as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Content-Length": stats.size.toString(),
        "Content-Disposition": `attachment; filename="${safeDownloadName}"`,
        // Capability URL: never cache. Expiry/revocation and the password gate
        // are checked at origin only, so a shared cache would keep serving a
        // revoked share (and bypass the password) after it is disabled.
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    throw new AppError(
      "Asset binary block matching tracking entity physically missing from storage layout",
      404,
    );
  }
}

import {
  handleMediaBulkDownload,
  handleMediaCleanup,
  handleMediaSyncStatus,
  handleMediaAnalytics,
  handleMediaVersionList,
  handleMediaVersionCompare,
} from "./media/admin";
import {
  MEDIA_SEARCH_SCAN_LIMIT,
  MEDIA_SEARCH_MAX_SCAN_LIMIT,
  resolveMediaSearchScanLimit,
  handleMediaSearch,
} from "./media/search";
import {
  handleMediaStreamUpload,
  handleMediaTusCreate,
  handleMediaTus,
  handleMediaUploadInstructions,
  handleMediaDirectUploadComplete,
} from "./media/upload";

export {
  handleMediaBulkDownload,
  handleMediaCleanup,
  handleMediaSyncStatus,
  handleMediaAnalytics,
  handleMediaVersionList,
  handleMediaVersionCompare,
  MEDIA_SEARCH_SCAN_LIMIT,
  MEDIA_SEARCH_MAX_SCAN_LIMIT,
  resolveMediaSearchScanLimit,
  handleMediaSearch,
  handleMediaStreamUpload,
  handleMediaTusCreate,
  handleMediaTus,
  handleMediaUploadInstructions,
  handleMediaDirectUploadComplete,
};
