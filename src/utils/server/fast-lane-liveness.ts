/**
 * @file src/utils/server/fast-lane-liveness.ts
 * @description Runtime liveness probe for the opt-in fast lanes.
 *
 * The lanes need two runtime halves that no unit test can prove in place:
 * the app publishes a dispatcher on `globalThis` at boot, and the post-build
 * adapter patch must intercept a request before SvelteKit's handler runs.
 * A missed regex patch currently only produces a build warning — the server
 * then serves every request through the full pipeline at a silent perf cost.
 * This module turns that into an operational signal on `/health`.
 *
 * Features:
 * - shared `globalThis` keys, imported by the entry patch, the registrar and health
 * - `registry`: the app published a dispatcher (false when `SVELTY_FAST_LANE=0`)
 * - `entry`: the patched adapter entry intercepted at least one request
 * - `active`: both halves present — a lane can actually answer
 * - neutral module: health responders do not pull the lane implementations
 */

/** `globalThis` key the app publishes the dispatcher on; read by the server entry. */
export const FAST_LANE_REGISTRY = "__SVELTY_FAST_LANES__";

/**
 * Set by the patched adapter entry on its first intercepted request
 * (`vite.config.ts` → `postBuildPlugin`). A missed patch leaves it unset, so a
 * successful `GET /health` with `entry: false` proves the build patch drifted.
 */
export const FAST_LANE_ENTRY_MARKER = "__SVELTY_FAST_LANE_ENTRY__";

export interface FastLaneLiveness {
  /** The app published `globalThis[FAST_LANE_REGISTRY]` (boot-time, env-gated). */
  readonly registry: boolean;
  /** The built adapter entry served a request through the patched listener. */
  readonly entry: boolean;
  /** Both halves present — the fast transport is live. */
  readonly active: boolean;
}

/** Cheap, allocation-light probe — safe to call on every health request. */
export function getFastLaneLiveness(): FastLaneLiveness {
  const host = globalThis as typeof globalThis & Record<string, unknown>;
  const registry = typeof host[FAST_LANE_REGISTRY] === "function";
  const entry = host[FAST_LANE_ENTRY_MARKER] === true;
  return { registry, entry, active: registry && entry };
}
