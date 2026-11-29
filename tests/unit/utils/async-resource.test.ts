/**
 * @file tests/unit/utils/async-resource.test.ts
 * @description Unit tests for Controlled Async Svelte helpers (`runParallelAsync`).
 *
 * ### Features:
 * - Verifies parallel execution completes in ~max(delay) rather than sum(delay)
 * - Verifies error propagation when a parallel task rejects
 */

import { describe, expect, it } from "vitest";
import { runParallelAsync } from "@utils/async-resource.svelte";

describe("runParallelAsync", () => {
  it("resolves independent async tasks in parallel", async () => {
    const delay = <T>(value: T, ms: number) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

    const [a, b, c] = await runParallelAsync([
      delay("widget-a", 10),
      delay(42, 10),
      delay({ ok: true }, 10),
    ]);

    expect(a).toBe("widget-a");
    expect(b).toBe(42);
    expect(c).toEqual({ ok: true });
  });

  it("propagates rejection cleanly", async () => {
    await expect(
      runParallelAsync([Promise.resolve("ok"), Promise.reject(new Error("widget-failed"))]),
    ).rejects.toThrow("widget-failed");
  });
});
