/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/async-utils.test.ts
 * @description Behavioural tests for the bounded-concurrency map helper.
 *
 * ### Features:
 * - results keep input order when tasks finish out of order
 * - never more than `limit` mapper calls in flight
 * - a rejected item is captured without sinking the rest of the batch
 * - empty input resolves without invoking the mapper
 */

import { describe, expect, it, vi } from "vitest";
import { mapWithConcurrency } from "@utils/async-utils";

describe("mapWithConcurrency", () => {
  it("keeps input order when tasks finish out of order", async () => {
    const results = await mapWithConcurrency([1, 2, 3, 4], 2, async (value) => {
      await new Promise((resolve) => setTimeout(resolve, (5 - value) * 4));
      return value * 10;
    });

    expect(results.map((result) => (result.ok ? result.value : null))).toEqual([10, 20, 30, 40]);
  });

  it("never runs more than the requested number of mappers at once", async () => {
    let active = 0;
    let maxActive = 0;
    const gates: Array<() => void> = [];

    const run = mapWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 3, async (value) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => gates.push(resolve));
      active -= 1;
      return value;
    });

    // Workers call the mapper synchronously before their first await.
    expect(gates.length).toBe(3);
    expect(maxActive).toBe(3);

    while (gates.length > 0) {
      gates.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const results = await run;
    expect(maxActive).toBe(3);
    expect(results).toHaveLength(10);
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it("isolates a rejected mapper call without losing the other results", async () => {
    const results = await mapWithConcurrency([1, 2, 3], 2, async (value) => {
      if (value === 2) throw new Error("boom");
      return value;
    });

    expect(results[0]).toEqual({ ok: true, value: 1 });
    expect(results[1]).toEqual({ ok: false, error: expect.any(Error) });
    expect(results[2]).toEqual({ ok: true, value: 3 });
  });

  it("returns an empty array without invoking the mapper for empty input", async () => {
    const mapper = vi.fn();
    const results = await mapWithConcurrency([], 3, mapper);

    expect(results).toEqual([]);
    expect(mapper).not.toHaveBeenCalled();
  });
});
