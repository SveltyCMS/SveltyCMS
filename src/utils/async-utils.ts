/**
 * @file src/utils/async-utils.ts
 * @description Small async coordination helpers shared by client-side code.
 *
 * Features:
 * - Bounded-concurrency mapping (at most `limit` tasks in flight)
 * - Input-order results regardless of completion order
 * - Per-item settlement so one rejection never sinks the rest of the batch
 */

export type SettledTaskResult<TItem> = { ok: true; value: TItem } | { ok: false; error: unknown };

/**
 * Map `items` through `mapper` with at most `limit` concurrent invocations.
 *
 * Results keep the input order; a rejected mapper call is captured as
 * `{ ok: false, error }` at that index instead of rejecting the whole batch.
 * This is the client-side sibling of the adapter/worker pools, kept generic so
 * bulk UI mutations can share it without touching those service-local loops.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R> | R,
): Promise<Array<SettledTaskResult<R>>> {
  const results = Array.from<SettledTaskResult<R>>({ length: items.length });
  if (items.length === 0) return results;

  const workerCount = Math.min(Math.max(1, Math.floor(limit) || 1), items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor++;
      try {
        results[index] = { ok: true, value: await mapper(items[index]!, index) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
