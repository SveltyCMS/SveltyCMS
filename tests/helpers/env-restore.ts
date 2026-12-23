/**
 * @file tests/helpers/env-restore.ts
 * @description Shared `process.env` mutation guard for unit tests.
 *
 * Features:
 * - `withEnv(vars, fn)` sets a batch of env vars, runs the callback, then restores
 *   the exact previous state in a `finally` (survives thrown assertions).
 * - Deleted vars are removed again (previous value was `undefined`); present vars
 *   are restored to their exact previous string value.
 * - Sync and async callbacks are both supported.
 */

type EnvPatch = Record<string, string | undefined>;

/**
 * Run `fn` with the given env vars applied, restoring the prior state afterwards.
 *
 * The snapshot is taken per key before any mutation so interleaved patches never
 * clobber a value a sibling test still owns. Use `undefined` to delete a key for
 * the duration of the callback.
 */
export async function withEnv(vars: EnvPatch, fn: () => Promise<void> | void): Promise<void> {
  const snapshot = Object.entries(vars).map(([key, next]) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(process.env, key),
    previous: process.env[key],
    next,
  }));

  for (const { key, next } of snapshot) {
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }

  try {
    await fn();
  } finally {
    for (const { key, had, previous } of snapshot) {
      if (had) process.env[key] = previous as string;
      else delete process.env[key];
    }
  }
}
