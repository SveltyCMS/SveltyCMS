/**
 * @file src/utils/media/media-references.server.ts
 * @description In-memory reverse index and usage query service for media assets.
 *
 * Features:
 * - O(1) media reference lookup across published and draft collections
 * - Parallel collection scanning with canonical physical table resolution
 * - Fast batch published ID collection for media gallery badges
 * - Legacy reference enrichment for backwards compatibility
 */

import { logger } from "@src/utils/logger";
import { collectionTableName } from "@src/databases/core/collection-name";
import type { DatabaseId, IDBAdapter, MediaItem as DbMediaItem } from "@src/databases/db-interface";
import type { MediaReferenceIndex, MediaReference } from "./media-reference-index";
import { mediaReferenceLookupKeys } from "./media-reference-index";
import { lazyModule } from "@utils/lazy-module";

const loadEngineServerModule = /* @__PURE__ */ lazyModule(
  () => import("@src/content/engine.server"),
);

export interface ReferenceIndexTenantState {
  referenceIndex: MediaReferenceIndex;
  entryStatusMap: Map<string, string>;
  entryNameMap: Map<string, string>;
  rebuildInflight: Promise<void> | null;
}

export interface ReferencesContext {
  db: IDBAdapter;
  getTenantState(tenantId?: DatabaseId | null): ReferenceIndexTenantState;
}

/** Enrich index references with legacy fields for backward compatibility. */
function enrichReferences(
  refs: MediaReference[],
  entryNameMap: Map<string, string>,
): MediaReference[] {
  for (const ref of refs) {
    ref.fieldName = ref.fieldPath.split(".")[0] || ref.fieldPath;
    ref.entryName = entryNameMap.get(ref.entryId) || ref.entryId;
  }
  return refs;
}

/**
 * Rebuilds the in-memory reference index by scanning all collection entries in parallel.
 */
async function executeRebuildReferenceIndex(
  db: IDBAdapter,
  tenantId: DatabaseId | null | undefined,
  state: {
    referenceIndex: MediaReferenceIndex;
    entryStatusMap: Map<string, string>;
    entryNameMap: Map<string, string>;
  },
): Promise<void> {
  const { scanCompiledCollections } = await loadEngineServerModule();
  const schemas = await scanCompiledCollections();
  const allEntries: Array<{
    collectionId: string;
    collectionName: string;
    entryId: string;
    data: Record<string, unknown>;
    status?: string;
  }> = [];

  await Promise.all(
    schemas.map(async (schema) => {
      const collectionName = collectionTableName(schema._id as string);
      const collectionLabel = schema.name || schema._id || "";
      try {
        const res = await db.crud.findMany(collectionName, {}, { tenantId: tenantId });
        if (res.success && Array.isArray(res.data)) {
          for (const entry of res.data) {
            const entryAny = entry as unknown as Record<string, unknown>;
            const entryId = entryAny._id?.toString() ?? "";
            allEntries.push({
              collectionId: schema._id ?? "",
              collectionName: collectionLabel,
              entryId,
              data: entryAny,
              status: entryAny.status as string | undefined,
            });
            const entryName =
              entryAny.name || entryAny.title || entryAny.slug || entryAny._id || entryId;
            state.entryNameMap.set(entryId, String(entryName));
            if (entryAny.status) {
              state.entryStatusMap.set(entryId, entryAny.status as string);
            }
          }
        }
      } catch (err) {
        logger.error(`[MediaService] Error scanning ${collectionName} for references:`, err);
      }
    }),
  );

  state.referenceIndex.rebuild(allEntries);
  state.referenceIndex.markBuilt();
}

async function ensureReferenceIndex(
  ctx: ReferencesContext,
  tenantId?: DatabaseId | null,
): Promise<ReferenceIndexTenantState> {
  const state = ctx.getTenantState(tenantId);
  if (state.referenceIndex.isBuilt()) return state;
  if (!state.rebuildInflight) {
    state.rebuildInflight = executeRebuildReferenceIndex(ctx.db, tenantId, state).finally(() => {
      state.rebuildInflight = null;
    });
  }
  await state.rebuildInflight;
  return state;
}

/**
 * A media row is referenced by its id (normal media fields) and, inside rich
 * text, by its file URL / hash / storage path. Resolve all aliases so one usage
 * query cannot miss an HTML embed.
 */
async function resolveReferenceKeys(
  ctx: ReferencesContext,
  mediaId: string,
  tenantId?: DatabaseId | null,
): Promise<string[]> {
  const keys = new Set<string>([mediaId]);
  try {
    const res = await ctx.db.crud.findOne<DbMediaItem>(
      "media",
      { _id: mediaId } as never,
      { tenantId } as never,
    );
    if (res.success && res.data) {
      for (const key of mediaReferenceLookupKeys(res.data)) keys.add(key);
    }
  } catch (err) {
    logger.debug(`[MediaService] Reference alias lookup failed for ${mediaId}`, err);
  }
  return [...keys];
}

/** Batch form of {@link resolveReferenceKeys} for a gallery page of ids. */
async function resolveReferenceKeysBatch(
  ctx: ReferencesContext,
  mediaIds: string[],
  tenantId?: DatabaseId | null,
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for (const id of mediaIds) map.set(id, [id]);
  try {
    const res = await ctx.db.crud.findMany<DbMediaItem>(
      "media",
      { _id: { $in: mediaIds } } as never,
      { tenantId } as never,
    );
    if (res.success && Array.isArray(res.data)) {
      for (const row of res.data) {
        const id = String((row as { _id?: unknown })._id ?? "");
        const current = map.get(id);
        if (!current) continue;
        const keys = new Set(current);
        for (const key of mediaReferenceLookupKeys(row)) keys.add(key);
        map.set(id, [...keys]);
      }
    }
  } catch (err) {
    logger.debug("[MediaService] Batch reference alias lookup failed", err);
  }
  return map;
}

export async function executeGetMediaReferences(
  ctx: ReferencesContext,
  mediaId: string,
  tenantId?: DatabaseId | null,
): Promise<MediaReference[]> {
  try {
    const state = await ensureReferenceIndex(ctx, tenantId);
    const keys = await resolveReferenceKeys(ctx, mediaId, tenantId);
    return enrichReferences(state.referenceIndex.getReferencesByKeys(keys), state.entryNameMap);
  } catch (err) {
    logger.error(`[MediaService] Error scanning usage references:`, err);
    return [];
  }
}

export async function executeGetPublishedReferencedIds(
  ctx: ReferencesContext,
  mediaIds: string[],
  tenantId?: DatabaseId | null,
): Promise<string[]> {
  if (mediaIds.length === 0) return [];
  try {
    const state = await ensureReferenceIndex(ctx, tenantId);
    const keyMap = await resolveReferenceKeysBatch(ctx, mediaIds, tenantId);
    const published: string[] = [];
    for (const [id, keys] of keyMap) {
      const refs = state.referenceIndex.getReferencesByKeys(keys);
      if (refs.some((ref) => state.entryStatusMap.get(ref.entryId) === "publish")) {
        published.push(id);
      }
    }
    return published;
  } catch (err) {
    logger.error(`[MediaService] Error collecting published media ids:`, err);
    return [];
  }
}

export async function executeIsReferencedByPublishedContent(
  ctx: ReferencesContext,
  mediaId: string,
  tenantId?: DatabaseId | null,
): Promise<{ referenced: boolean; references: MediaReference[] }> {
  try {
    const references = await executeGetPublishedReferences(ctx, mediaId, tenantId);
    return {
      referenced: references.length > 0,
      references,
    };
  } catch (err) {
    logger.error(`[MediaService] Error checking published references:`, err);
    return { referenced: false, references: [] };
  }
}

export async function executeGetPublishedReferences(
  ctx: ReferencesContext,
  mediaId: string,
  tenantId?: DatabaseId | null,
): Promise<MediaReference[]> {
  try {
    const state = await ensureReferenceIndex(ctx, tenantId);
    const keys = await resolveReferenceKeys(ctx, mediaId, tenantId);
    const allRefs = state.referenceIndex.getReferencesByKeys(keys);
    return enrichReferences(
      allRefs.filter((ref) => state.entryStatusMap.get(ref.entryId) === "publish"),
      state.entryNameMap,
    );
  } catch (err) {
    logger.error(`[MediaService] Error scanning published references:`, err);
    return [];
  }
}
