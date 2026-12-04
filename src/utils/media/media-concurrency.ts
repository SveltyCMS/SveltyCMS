/**
 * @file src/utils/media/media-concurrency.ts
 * @description Bounded media worker concurrency shared by upload and batch handlers.
 *
 * Features:
 * - Caps configured concurrency at a hard ceiling
 * - Falls back safely for missing/invalid configuration
 * - Pure, dependency-free (safe for server and client graphs)
 */

/**
 * Hard ceiling for parallel media jobs.
 *
 * Each Sharp job holds the decoded input plus its output buffer (and libvips
 * threads) in memory, so an unbounded `CONCURRENT_UPLOAD_SIZE` (e.g. a typo of
 * 1000) would launch that many jobs at once and exhaust the heap. Eight jobs
 * keeps peak RSS bounded while still saturating a typical worker pool.
 */
export const MAX_MEDIA_CONCURRENCY = 8;

/**
 * Resolve the effective worker count from the stored/configured value.
 *
 * Semantics: finite positive numbers are floored, then clamped to
 * `[1, MAX_MEDIA_CONCURRENCY]`; anything else (undefined, NaN, zero, negative,
 * Infinity, non-numeric strings) falls back to the caller's default.
 */
export function resolveMediaConcurrency(configured: unknown, fallback: number): number {
  const parsed =
    typeof configured === "number" || typeof configured === "string"
      ? Number(configured)
      : Number.NaN;
  // `Math.floor` of a sub-1 value is 0, which is falsy — use the fallback so a
  // fractional env value never spawns zero workers.
  const requested =
    Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) || fallback : fallback;
  return Math.max(1, Math.min(requested, MAX_MEDIA_CONCURRENCY));
}
