/**
 * @file src/widgets/core/media-upload/media-cache.ts
 * @description Per-page cache + request coalescer for media documents.
 *
 * The Media widget and its read-only display pillar both hydrate assets from
 * the media API. An entry list renders one cell per row, so fetching per id
 * meant one `GET /api/media/:id` per row — a 25-row list cost 25 requests even
 * though the documents are small and shareable.
 *
 * Features:
 * - `mediaCache` keeps the mapped `MediaFile` DTO per id (unchanged contract).
 * - `loadMediaDocs()` collects every id requested within the same task and
 *   issues ONE `GET /api/media/batch-get?ids=…` per ≤100 uncached ids, so a list
 *   of N rows costs one request instead of N.
 * - `primeMediaCacheEntry()` / `invalidateMediaCacheEntry()` keep both layers
 *   consistent after a mutation or a fresh picker selection.
 *
 * Server contract: `GET /api/media/batch-get?ids=a,b,c` answers
 * `{ success, data: MediaDoc[] }`.
 */

import { FastLRU } from "@utils/native-utils";
import type { MediaFile } from "./types";

/** One media document as delivered by the API. */
export type MediaDoc = Record<string, unknown>;

/** Bounded per-page caches: a long-lived admin tab can mount thousands of
 * distinct media ids over time, so plain Maps retained every file forever. */
export const MEDIA_CACHE_MAX_ENTRIES = 500;
export const MEDIA_DOC_CACHE_MAX_ENTRIES = 1000;
export const MEDIA_CACHE_TTL_MS = 60_000;

/** Mapped DTO cache shared by the widget and the display pillar. */
export const mediaCache = new FastLRU<string, MediaFile>({
  max: MEDIA_CACHE_MAX_ENTRIES,
  ttl: MEDIA_CACHE_TTL_MS,
});

/** Raw documents, so both pillars keep their own field mapping. */
const docCache = new FastLRU<string, MediaDoc>({
  max: MEDIA_DOC_CACHE_MAX_ENTRIES,
  ttl: MEDIA_CACHE_TTL_MS,
});

/** Ids waiting for the coalesced request, with their resolvers. */
let pendingIds = new Set<string>();
let pendingWaiters = new Map<string, Array<(doc: MediaDoc | null) => void>>();
let flushScheduled = false;

/**
 * Per-id mutation clock. A batch response that started before an edit (or an
 * invalidation) must not write the pre-edit row back into `docCache` or hand
 * it to a caller that rendered after the mutation.
 */
const docGeneration = new FastLRU<string, number>({ max: MEDIA_DOC_CACHE_MAX_ENTRIES });
const pendingGeneration = new Map<string, number>();
let generationClock = 0;
let baselineGeneration = 0;

function currentGeneration(id: string): number {
  return Math.max(docGeneration.get(id) ?? 0, baselineGeneration);
}

function bumpGeneration(id: string): void {
  docGeneration.set(id, ++generationClock);
}

/**
 * Update both cache layers for one id after a mutation (editor save) or a fresh
 * picker selection. Without the raw-doc update, `loadMediaDocs()` could serve
 * the pre-edit size/URL/thumbnails back into `mediaCache` for the rest of the TTL.
 */
export function primeMediaCacheEntry(id: string, doc: MediaDoc, file: MediaFile): void {
  if (!id) return;
  bumpGeneration(id);
  docCache.set(id, doc);
  mediaCache.set(id, file);
}

/** Drop one id from both cache layers so the next read fetches the stored row. */
export function invalidateMediaCacheEntry(id: string): void {
  if (!id) return;
  bumpGeneration(id);
  mediaCache.delete(id);
  docCache.delete(id);
}

/** Server rejects more than this per request; stay below it. */
export const MEDIA_BATCH_LIMIT = 100;

/** Telemetry/test hook: how many HTTP requests the coalescer issued. */
export const mediaBatchStats = { requests: 0 };

/** Clear every layer — used by tests and after a media mutation. */
export function resetMediaCache(): void {
  mediaCache.clear();
  docCache.clear();
  docGeneration.clear();
  pendingGeneration.clear();
  pendingIds.clear();
  pendingWaiters.clear();
  flushScheduled = false;
  baselineGeneration = ++generationClock;
  mediaBatchStats.requests = 0;
}

function unwrapDoc(payload: unknown): MediaDoc | null {
  // The API answers `{ success, data }`; reading fields off the envelope
  // produced `undefined` for every field and a broken preview.
  const found =
    payload && typeof payload === "object" && "data" in (payload as Record<string, unknown>)
      ? (payload as { data?: unknown }).data
      : payload;
  return found && typeof found === "object" ? (found as MediaDoc) : null;
}

async function flushPending(): Promise<void> {
  flushScheduled = false;
  const batch = [...pendingIds];
  const batchGenerations = new Map<string, number>();
  for (const id of batch) {
    batchGenerations.set(id, pendingGeneration.get(id) ?? currentGeneration(id));
  }
  pendingIds = new Set();
  const waiters = pendingWaiters;
  pendingWaiters = new Map();

  const settle = (id: string, doc: MediaDoc | null) => {
    const expected = batchGenerations.get(id);
    if (pendingGeneration.get(id) === expected) pendingGeneration.delete(id);
    const fresh = expected === currentGeneration(id);
    if (fresh && doc) docCache.set(id, doc);
    const resolved = fresh ? doc : (docCache.get(id) ?? null);
    for (const resolve of waiters.get(id) ?? []) resolve(resolved);
  };

  if (batch.length === 0) return;

  // One request per ≤limit chunk; a normal page (≤100 distinct ids) is one request.
  for (let start = 0; start < batch.length; start += MEDIA_BATCH_LIMIT) {
    const chunk = batch.slice(start, start + MEDIA_BATCH_LIMIT);
    try {
      mediaBatchStats.requests++;
      const response = await fetch(
        `/api/media/batch-get?ids=${encodeURIComponent(chunk.join(","))}`,
      );
      if (!response.ok) {
        for (const id of chunk) settle(id, null);
        continue;
      }
      const payload = (await response.json()) as unknown;
      const items = Array.isArray(payload)
        ? payload
        : Array.isArray((payload as { data?: unknown })?.data)
          ? ((payload as { data: unknown[] }).data as unknown[])
          : [];
      const byId = new Map<string, MediaDoc>();
      for (const item of items) {
        const doc = unwrapDoc(item);
        const id = doc ? String(doc._id ?? "") : "";
        if (doc && id) byId.set(id, doc);
      }
      for (const id of chunk) settle(id, byId.get(id) ?? null);
    } catch {
      for (const id of chunk) settle(id, null);
    }
  }
}

/**
 * Resolve media documents by id, coalescing every id requested in the same task
 * into one HTTP request. Cached ids never cause a request.
 */
/**
 * Values the list renders as "no media". They are DISPLAY placeholders, not ids, and
 * must never become a request: an entry list with 10 empty cells would otherwise ask
 * the server for `/api/media/-` ten times.
 */
const MEDIA_PLACEHOLDERS = new Set(["", "-", "\u2013", "\u2014"]);

function isMediaId(value: unknown): value is string {
  return typeof value === "string" && !MEDIA_PLACEHOLDERS.has(value.trim());
}

export function loadMediaDocs(ids: readonly string[]): Promise<Map<string, MediaDoc>> {
  const wanted = [...new Set(ids.filter(isMediaId))];
  const resolved = new Map<string, MediaDoc>();
  const misses: string[] = [];

  for (const id of wanted) {
    const cached = docCache.get(id);
    if (cached) resolved.set(id, cached);
    else misses.push(id);
  }

  if (misses.length === 0) return Promise.resolve(resolved);

  const waits = misses.map(
    (id) =>
      new Promise<MediaDoc | null>((resolve) => {
        pendingIds.add(id);
        const generation = currentGeneration(id);
        if (pendingGeneration.get(id) !== generation) {
          pendingGeneration.set(id, generation);
        }
        const list = pendingWaiters.get(id);
        if (list) list.push(resolve);
        else pendingWaiters.set(id, [resolve]);
      }),
  );

  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(() => void flushPending());
  }

  return Promise.all(waits).then((docs) => {
    misses.forEach((id, index) => {
      const doc = docs[index];
      if (doc) resolved.set(id, doc);
    });
    return resolved;
  });
}
