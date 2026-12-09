/**
 * @file src/routes/api/[...path]/handlers/media/search.ts
 * @description Media search endpoint with DB pushdown and in-memory fallback.
 *
 * Features:
 * - Bounded scan limits and query-filter pushdown
 * - Advanced search fallback for complex criteria
 */

import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type {
  DatabaseId,
  MediaItem as DbMediaItem,
  QueryFilter,
} from "@src/databases/db-interface";
import { successResponse } from "../base";
import { advancedSearch, type SearchCriteria } from "@utils/media/advanced-search";
import { criteriaToQueryFilter } from "@utils/media/media-query-filters";
import { MediaService } from "@utils/media/media-service.server";
import { redactShareLinksMetadata } from "@src/utils/media/share-link-public";
import type { MediaItem } from "@utils/media/media-models";

const redactMediaPayload = <T>(p: T): T => redactShareLinksMetadata(p as never) as unknown as T;

export const MEDIA_SEARCH_SCAN_LIMIT = 5_000;
export const MEDIA_SEARCH_MAX_SCAN_LIMIT = 10_000;

/**
 * Resolve the scan window from `?limit=`. Values are clamped to
 * {@link MEDIA_SEARCH_MAX_SCAN_LIMIT}; an absent or invalid value keeps the
 * default.
 */
export function resolveMediaSearchScanLimit(raw: string | null): number {
  if (!raw) return MEDIA_SEARCH_SCAN_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return MEDIA_SEARCH_SCAN_LIMIT;
  return Math.min(Math.floor(parsed), MEDIA_SEARCH_MAX_SCAN_LIMIT);
}

export async function handleMediaSearch(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  url: URL,
) {
  // Collect search criteria from query params
  const criteria: SearchCriteria = {};

  const filename = url.searchParams.get("filename");
  if (filename) criteria.filename = filename;

  const type = url.searchParams.get("type");
  if (type)
    criteria.fileTypes = type
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

  const tags = url.searchParams.get("tags");
  if (tags)
    criteria.tags = tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

  const camera = url.searchParams.get("camera");
  if (camera) criteria.camera = camera;

  const dominantColor = url.searchParams.get("dominantColor");
  if (dominantColor) criteria.dominantColor = dominantColor;

  const minWidth = url.searchParams.get("minWidth");
  if (minWidth) criteria.minWidth = Number(minWidth);

  const maxWidth = url.searchParams.get("maxWidth");
  if (maxWidth) criteria.maxWidth = Number(maxWidth);

  const minHeight = url.searchParams.get("minHeight");
  if (minHeight) criteria.minHeight = Number(minHeight);

  const maxHeight = url.searchParams.get("maxHeight");
  if (maxHeight) criteria.maxHeight = Number(maxHeight);

  const minSize = url.searchParams.get("minSize");
  if (minSize) criteria.minSize = Number(minSize);

  const maxSize = url.searchParams.get("maxSize");
  if (maxSize) criteria.maxSize = Number(maxSize);

  const uploadedAfter = url.searchParams.get("uploadedAfter");
  if (uploadedAfter) criteria.uploadedAfter = new Date(uploadedAfter);

  const uploadedBefore = url.searchParams.get("uploadedBefore");
  if (uploadedBefore) criteria.uploadedBefore = new Date(uploadedBefore);

  const aspectRatio = url.searchParams.get("aspectRatio");
  if (aspectRatio === "landscape" || aspectRatio === "portrait" || aspectRatio === "square") {
    criteria.aspectRatio = aspectRatio;
  }

  // Pushdown map — the database filter below is only a SUPERSET; the rows are
  // still run through `advancedSearch()`, which is the final authority.
  //
  // PUSHED (physical columns every adapter addresses identically):
  //   filename                → `$contains` (case-insensitive substring)
  //   fileTypes               → `mimeType` `$in`
  //   minSize / maxSize       → `size` range
  //   uploadedAfter/Before    → `createdAt` range
  //   hashMatch               → `hash` equality
  //
  // POST-FILTERED in memory (no portable predicate):
  //   minWidth/maxWidth/minHeight/maxHeight/aspectRatio — pixel bounds live in
  //     the `metadata` JSON blob, which `crud.findMany` cannot address on a
  //     table without a `data` column; a Mongo-only push would also drop the
  //     non-image rows the in-memory pass keeps.
  //   tags — AND-membership across an array (`$all` has no portable SQL form).
  //   camera/location/hasEXIF — EXIF values are composed/derived here, not a
  //     stored field.
  //   dominantColor — nested-metadata substring.
  //   showDuplicatesOnly — needs a hash census over the whole library, not over
  //     the already-narrowed candidate set.
  //
  // `criteriaToQueryFilter` omits every member of
  // `MEDIA_SEARCH_IN_MEMORY_CRITERIA`; the unit test pins that it never silently
  // emits a predicate it cannot map.
  const queryFilter = criteriaToQueryFilter(criteria);
  const scanLimit = resolveMediaSearchScanLimit(url.searchParams.get("limit"));

  // Tenant scope travels in the filter and in the options: SQL adapters append
  // `tenantId = ?` from the options, MongoDB's `safeQuery` reads it from there.
  const listRes = await cms.db.crud.findMany<DbMediaItem>(
    "media",
    { ...queryFilter, tenantId } as unknown as QueryFilter<DbMediaItem>,
    { limit: scanLimit, sort: { createdAt: "desc", _id: "desc" }, tenantId },
  );

  if (!listRes.success) {
    logger.warn(`[MediaSearch] media query failed: ${listRes.message}`);
  }
  const rows: DbMediaItem[] = listRes.success ? (listRes.data ?? []) : [];

  // Filter raw DB rows FIRST, then enrich only the matched result set with URLs/thumbnails
  // (avoids allocating URL/variant arrays for up to 10,000 discarded rows).
  const result = advancedSearch(rows as unknown as MediaItem[], criteria);
  let enrichedFiles = result.files;
  if (result.files.length > 0) {
    type EnrichableRow = Parameters<MediaService["enrichMediaWithUrl"]>[0];
    const mediaService = new MediaService(cms.db);
    enrichedFiles = result.files.map(
      (row) =>
        mediaService.enrichMediaWithUrl(row as unknown as EnrichableRow) as unknown as MediaItem,
    );
  }

  return successResponse(event, {
    files: redactMediaPayload(enrichedFiles),
    total: result.total,
    matched: result.matched,
  });
}

// ─── Streaming Upload ────────────────────────────────────────────────────────
