/**
 * @file src/routes/api/[...path]/handlers/media/admin.ts
 * @description Administrative media endpoints: bulk download, cleanup, sync status, analytics, and versions.
 *
 * Features:
 * - Bulk TAR.GZ archive downloads
 * - Orphaned/temp media cleanup and filesystem sync status
 * - Storage analytics aggregations and version list/compare
 */

import fs from "node:fs";
import os from "node:os";
import { logger } from "@utils/logger";
import { dateToISODateString, isoDateStringToDate, nowISODateString } from "@utils/date";
import { AppError } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type {
  DatabaseId,
  MediaItem as DbMediaItem,
  QueryFilter,
} from "@src/databases/db-interface";
import { successResponse } from "../base";
import { hasMediaPermission } from "../media-permissions";
import { createBulkArchive, streamArchive, cleanupArchive } from "@src/utils/media/sharing";
import {
  breakdownFromAggregates,
  insights,
  mediaBreakdownPipeline,
  mediaMonthlyPipeline,
  mediaTotalPipeline,
  quota,
  trendsFromMonthly,
  MEDIA_ANALYTICS_COLLECTION,
  MEDIA_ANALYTICS_FOLDER_LIMIT,
  MEDIA_ANALYTICS_INSIGHT_SAMPLE_LIMIT,
  MEDIA_ANALYTICS_LARGE_FILE_BYTES,
  MEDIA_ANALYTICS_TOP_TYPES,
  MEDIA_ANALYTICS_USER_LIMIT,
  type MediaGroupRow,
  type MediaInsightRow,
  type MediaMonthRow,
  type MediaTotalRow,
} from "@src/utils/media/storage-analytics";
import { formatBytes } from "@utils/file";
import { compareMediaVersions, getVersionStats } from "@src/utils/media/media-storage.server";
import type { StoredMedia } from "@utils/media/media-models";
import { type MediaActor, type VersionedMediaRecord } from "./shared";

export async function handleMediaBulkDownload(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  const ids = event.url.searchParams.getAll("id");
  if (!ids.length) throw new AppError("Target selection download collection list empty", 400);
  const MAX_BULK_DOWNLOAD_IDS = 100;
  if (ids.length > MAX_BULK_DOWNLOAD_IDS) {
    throw new AppError(
      `Maximum ${MAX_BULK_DOWNLOAD_IDS} files allowed per download request`,
      400,
      "INVALID_BATCH_SIZE",
    );
  }

  const files: StoredMedia[] = [];
  if (cms.db.crud.findMany) {
    const bulkRes = await cms.db.crud.findMany<DbMediaItem>(
      "media",
      { _id: { $in: ids as DatabaseId[] } } as QueryFilter<DbMediaItem>,
      { tenantId },
    );
    if (bulkRes.success && Array.isArray(bulkRes.data))
      files.push(...(bulkRes.data as unknown as StoredMedia[]));
  } else {
    const lookedUp = await Promise.all(ids.map((id) => cms.media.findById(id, { tenantId })));
    for (const res of lookedUp) {
      if (res.success && res.data) files.push(res.data as unknown as StoredMedia);
    }
  }

  if (!files.length)
    throw new AppError("No matching assets cleared validation parsing step counters", 404);

  const archive = await createBulkArchive(files, os.tmpdir());
  const headers: Record<string, string> = {};
  streamArchive(archive.path, archive.filename, (k, v) => {
    headers[k] = v;
  });
  if (archive.skipped > 0) {
    headers["X-Bulk-Skipped-Count"] = String(archive.skipped);
  }

  const nodeStream = fs.createReadStream(archive.path);

  const stream = new ReadableStream({
    start(ctrl) {
      nodeStream.on("data", (chunk) => ctrl.enqueue(chunk));
      nodeStream.on("end", () => {
        ctrl.close();
        cleanupArchive(archive.path).catch(() => {});
      });
      nodeStream.on("error", (err) => {
        ctrl.error(err);
        cleanupArchive(archive.path).catch(() => {});
      });
    },
    cancel() {
      nodeStream.destroy();
      cleanupArchive(archive.path).catch(() => {});
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...headers,
      "Content-Length": String(archive.size),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * POST /api/media/cleanup — prune old versions and release unreferenced blobs.
 * Deliberately not queued: runs even when `DISABLE_JOBS` is set or a job is stuck.
 */
export async function handleMediaCleanup(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  if (!hasMediaPermission(event, user, "media:delete")) {
    throw new AppError("Insufficient permissions for media cleanup", 403, "FORBIDDEN");
  }

  const body = (await event.request.json().catch(() => ({}))) as {
    dryRun?: unknown;
    keepVersions?: unknown;
    mediaId?: unknown;
  };

  const keepVersions =
    typeof body.keepVersions === "number" && Number.isFinite(body.keepVersions)
      ? Math.min(Math.max(0, Math.floor(body.keepVersions)), 1_000)
      : undefined;
  const mediaId =
    typeof body.mediaId === "string" && body.mediaId.trim() ? body.mediaId.trim() : undefined;

  const result = await cms.media.cleanup({
    tenantId,
    keepVersions,
    mediaId,
    dryRun: body.dryRun === true,
  });
  if (!result.success) {
    throw result.error || new AppError(result.message || "Media cleanup failed", 500);
  }
  return successResponse(event, result.data);
}

/**
 * POST /api/media/sync-status — reconcile processingStatus with derivative
 * evidence and optionally re-queue missing variant generation.
 */
export async function handleMediaSyncStatus(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for media status sync", 403, "FORBIDDEN");
  }

  const body = (await event.request.json().catch(() => ({}))) as {
    mediaId?: unknown;
    persist?: unknown;
    requeue?: unknown;
  };
  const mediaId =
    typeof body.mediaId === "string" && body.mediaId.trim() ? body.mediaId.trim() : undefined;

  const result = await cms.media.syncStatus({
    tenantId,
    mediaId,
    persist: body.persist !== false,
    requeue: body.requeue === true,
  });
  if (!result.success) {
    throw result.error || new AppError(result.message || "Media status sync failed", 500);
  }
  return successResponse(event, result.data);
}

/**
 * Run one analytics aggregation, degrading to an empty result when the engine
 * refuses the pipeline or the driver throws. A dashboard read must never turn
 * into a 500 because one breakdown is unavailable.
 */
async function aggregateMedia<T>(
  cms: LocalCMS,
  pipeline: Record<string, unknown>[],
  tenantId: DatabaseId,
  label: string,
): Promise<T[]> {
  try {
    const result = await cms.db.crud.aggregate<T>(MEDIA_ANALYTICS_COLLECTION, pipeline, {
      tenantId,
    });
    if (!result.success) {
      logger.warn(
        `[media:analytics] ${label} aggregation failed (${result.error?.code ?? "ERROR"}): ${
          result.message ?? "unknown error"
        }`,
      );
      return [];
    }
    return result.data ?? [];
  } catch (error) {
    logger.warn(
      `[media:analytics] ${label} aggregation threw: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
}

/**
 * Bounded row sample for `insights()`.
 *
 * The insight cards carry `action.data` = matching asset ids, which the supported
 * `$group` subset cannot return as a list. Two condition-targeted queries keep
 * both cards present regardless of library size (a newest-first page would drop
 * "Old Files" once the tenant has more than one page of recent uploads); each is
 * capped at `MEDIA_ANALYTICS_INSIGHT_SAMPLE_LIMIT`.
 */
async function loadInsightSample(cms: LocalCMS, tenantId: DatabaseId): Promise<MediaInsightRow[]> {
  const now = nowISODateString();
  const cutoff = isoDateStringToDate(now);
  cutoff.setFullYear(cutoff.getFullYear() - 1);
  const yearAgo = dateToISODateString(cutoff);

  try {
    const [largeRes, oldRes] = await Promise.all([
      cms.db.crud.findMany<DbMediaItem>(
        MEDIA_ANALYTICS_COLLECTION,
        { size: { $gt: MEDIA_ANALYTICS_LARGE_FILE_BYTES } },
        { tenantId, limit: MEDIA_ANALYTICS_INSIGHT_SAMPLE_LIMIT },
      ),
      cms.db.crud.findMany<DbMediaItem>(
        MEDIA_ANALYTICS_COLLECTION,
        { createdAt: { $lt: yearAgo } },
        { tenantId, limit: MEDIA_ANALYTICS_INSIGHT_SAMPLE_LIMIT },
      ),
    ]);

    if (!largeRes.success) {
      logger.warn(
        `[media:analytics] large-file sample failed: ${largeRes.message ?? "unknown error"}`,
      );
    }
    if (!oldRes.success) {
      logger.warn(`[media:analytics] old-file sample failed: ${oldRes.message ?? "unknown error"}`);
    }

    // A file can match both conditions; dedupe by id so neither insight
    // double-counts it.
    const merged = new Map<string, MediaInsightRow>();
    for (const row of largeRes.success ? (largeRes.data ?? []) : []) {
      merged.set(String(row._id), row);
    }
    for (const row of oldRes.success ? (oldRes.data ?? []) : []) {
      merged.set(String(row._id), row);
    }
    return [...merged.values()];
  } catch (error) {
    logger.warn(
      `[media:analytics] insight sample unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
}

export async function handleMediaAnalytics(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  // Breakdowns are grouped in the database — one row per group key instead of the
  // previous 2,000-document sample. Tenant scope travels in the pipeline and in
  // the adapter options; the adapter clamps soft-deleted rows (Mongo) / skips the
  // clamp for tables without an `isDeleted` column (media on SQL).
  const [totalRows, typeRows, folderRows, userRows, monthRows, insightRows] = await Promise.all([
    aggregateMedia<MediaTotalRow>(cms, mediaTotalPipeline(tenantId), tenantId, "total"),
    aggregateMedia<MediaGroupRow>(
      cms,
      mediaBreakdownPipeline(tenantId, "mimeType"),
      tenantId,
      "byType",
    ),
    aggregateMedia<MediaGroupRow>(
      cms,
      mediaBreakdownPipeline(tenantId, "folderId", MEDIA_ANALYTICS_FOLDER_LIMIT),
      tenantId,
      "byFolder",
    ),
    aggregateMedia<MediaGroupRow>(
      cms,
      mediaBreakdownPipeline(tenantId, "createdBy", MEDIA_ANALYTICS_USER_LIMIT),
      tenantId,
      "byUser",
    ),
    aggregateMedia<MediaMonthRow>(cms, mediaMonthlyPipeline(tenantId), tenantId, "byMonth"),
    loadInsightSample(cms, tenantId),
  ]);

  const breakdown = breakdownFromAggregates({
    total: totalRows[0],
    typeRows,
    folderRows,
    userRows,
    monthRows,
  });

  const topTypes = Object.entries(breakdown.byType)
    .sort(([, a], [, b]) => b.size - a.size)
    .slice(0, MEDIA_ANALYTICS_TOP_TYPES)
    .map(([type, counters]) => ({ type, ...counters }));

  return successResponse(event, {
    total: {
      ...breakdown.total,
      formattedSize: formatBytes(breakdown.total.size),
    },
    byType: topTypes,
    insights: insights(insightRows, breakdown),
    trends: trendsFromMonthly(monthRows),
    quota: quota(breakdown.total.size, 10 * 1024 * 1024 * 1024),
  });
}

export async function handleMediaVersionList(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const mediaId = segments[2];
  if (!mediaId) throw new AppError("Target asset identification context criteria expected", 400);
  const res = await cms.media.findById(mediaId, { tenantId });
  if (!res.success || !res.data) throw new AppError("Media item asset records unindexed", 404);
  const item = res.data as unknown as VersionedMediaRecord;
  const versions = item.versions || [];
  return successResponse(event, {
    versions,
    stats: getVersionStats(versions),
  });
}

export async function handleMediaVersionCompare(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const mediaId = segments[2];
  const fromV = event.url.searchParams.get("from");
  const toV = event.url.searchParams.get("to");
  if (!mediaId || !fromV || !toV)
    throw new AppError("Required evaluation variant baseline sequence pointers missing", 400);

  const res = await cms.media.findById(mediaId, { tenantId });
  if (!res.success || !res.data) throw new AppError("Media context target unindexed", 404);

  const versions = (res.data as unknown as VersionedMediaRecord).versions || [];
  const from = versions.find((v) => v.version === Number(fromV));
  const to = versions.find((v) => v.version === Number(toV));
  if (!from || !to)
    throw new AppError("Target operational reference validation index point split missing", 404);

  return successResponse(event, compareMediaVersions(from, to));
}

// ─── Advanced Search ─────────────────────────────────────────────────────────

/**
 * Default and maximum rows read for the in-memory post-filter.
 *
 * Criteria without a portable database predicate (tags, EXIF, pixel bounds,
 * duplicates) are still evaluated over this window in `advancedSearch()`, so the
 * cap also bounds how much of the library they can see. The maximum preserves
 * the previous 10k ceiling; `?limit=` may raise the default but never above it.
 */
