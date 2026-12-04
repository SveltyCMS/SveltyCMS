/**
 * @file src/utils/server/setup-state-memo.ts
 * @description
 * Dependency-free factory for the request-time setup-state memo.
 *
 * `isSetupComplete()` performs a synchronous filesystem probe with only a ~2s
 * internal TTL, so bursty traffic would still pay one probe per window. The
 * hooks-level memo widens that to 60s — but a plain TTL can mask an
 * out-of-band completion (CLI/background seeding) for the whole window and
 * keep the process on the minimal setup pipeline.
 *
 * The memo therefore stores the fast-check cache generation alongside the
 * value: `invalidateFastSetupCache()` (setup completion, reset, seeding) bumps
 * that counter, and a generation change forces a recompute even inside the
 * TTL. Setup/testing paths pass `bypass = true`, which always recomputes.
 *
 * ### Features:
 * - Injected clock (`now`) — deterministic tests without fake timers
 * - TTL cache keyed to a generation counter (invalidation cannot be masked)
 * - Explicit bypass that recomputes and re-stores the memo
 * - Zero imports, no runtime dependencies, safe to import from hooks at boot
 */

/** Stored memo entry: the observed value, its timestamp, and its generation. */
interface SetupStateMemoEntry {
  value: boolean;
  at: number;
  generation: number;
}

/** Reader handle returned by {@link createSetupStateMemo}. */
export interface SetupStateMemo {
  /**
   * Returns the setup state.
   *
   * @param bypass When `true`, always recomputes and re-stores the memo
   *   (used by `/setup`, `/api/setup`, and `/api/testing`).
   */
  read(bypass?: boolean): boolean;
}

/**
 * Creates a memoized reader around a synchronous setup-state probe.
 *
 * @param isComplete Probe invoked on a cache miss (e.g. `isSetupComplete`).
 * @param getGeneration Monotonic invalidation counter (e.g.
 *   `getFastSetupCacheGeneration`); a change invalidates the memo immediately.
 * @param ttlMs Time-to-live for a stored value.
 * @param now Clock; injectable so tests are deterministic.
 */
export function createSetupStateMemo(
  isComplete: () => boolean,
  getGeneration: () => number,
  ttlMs: number,
  now: () => number = Date.now,
): SetupStateMemo {
  let entry: SetupStateMemoEntry | null = null;

  const memo: SetupStateMemo = {
    read(bypass = false): boolean {
      // Capture the generation before probing: if `isComplete()` itself
      // invalidates the cache, the stored generation stays stale and the next
      // read recomputes instead of serving a value from the old generation.
      const generation = getGeneration();
      const at = now();

      if (!bypass && entry !== null && entry.generation === generation && at - entry.at < ttlMs) {
        return entry.value;
      }

      const value = isComplete();
      entry = { value, at, generation };
      return value;
    },
  };

  return memo;
}
