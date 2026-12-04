/**
 * @file tests/unit/hooks/setup-state-memo.test.ts
 * @description The hooks-level setup-state memo must never mask an out-of-band
 * completion behind its 60s TTL.
 *
 * WHY: `invalidateFastSetupCache()` bumps a generation counter when setup
 * completes (wizard, reset, seeding). The memo compares that generation on
 * every read, so a stale `false` cannot keep the process on the minimal setup
 * pipeline until the TTL expires. The factory takes an injected clock so the
 * TTL behaviour is tested deterministically, without fake timers.
 *
 * ### Features:
 * - TTL hit serves the cached value without probing again
 * - TTL expiry recomputes and observes a false -> true transition
 * - bypass always recomputes and refreshes the stored value/TTL
 * - a generation bump invalidates immediately, even inside the TTL
 * - a generation-forced recompute starts a fresh TTL window
 */

import { describe, expect, it, vi } from "vitest";
import { createSetupStateMemo } from "@utils/server/setup-state-memo";

const TTL_MS = 60_000;

/** Deterministic harness: controllable clock, probe result, and generation. */
function createHarness(initialComplete: boolean, ttlMs = TTL_MS) {
  let clock = 10_000;
  let complete = initialComplete;
  let generation = 0;

  const isComplete = vi.fn(() => complete);
  const getGeneration = vi.fn(() => generation);
  const memo = createSetupStateMemo(isComplete, getGeneration, ttlMs, () => clock);

  return {
    memo,
    isComplete,
    getGeneration,
    advance(ms: number) {
      clock += ms;
    },
    setComplete(value: boolean) {
      complete = value;
    },
    bumpGeneration() {
      generation += 1;
    },
  };
}

describe("createSetupStateMemo", () => {
  it("serves the cached value while the TTL is unexpired", () => {
    const harness = createHarness(false);

    expect(harness.memo.read()).toBe(false);
    harness.setComplete(true); // the source changed, but the memo is still fresh
    harness.advance(TTL_MS - 1);

    expect(harness.memo.read()).toBe(false);
    expect(harness.isComplete).toHaveBeenCalledTimes(1);
  });

  it("recomputes once the TTL expires and observes false -> true", () => {
    const harness = createHarness(false);

    expect(harness.memo.read()).toBe(false);

    harness.advance(TTL_MS - 1);
    expect(harness.memo.read()).toBe(false);
    expect(harness.isComplete).toHaveBeenCalledTimes(1);

    harness.setComplete(true);
    harness.advance(1); // exactly at the TTL boundary
    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });

  it("bypass always recomputes and refreshes the stored value", () => {
    const harness = createHarness(false);

    expect(harness.memo.read()).toBe(false);
    harness.setComplete(true);
    harness.advance(1_000);

    expect(harness.memo.read(true)).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);

    // The bypassed read re-stored the memo, so a normal read hits it again.
    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });

  it("recomputes immediately when the generation changes inside the TTL", () => {
    const harness = createHarness(false);

    expect(harness.memo.read()).toBe(false);
    harness.advance(1_000);
    harness.setComplete(true);
    harness.bumpGeneration();

    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });

  it("restarts the TTL window when a generation bump forces a recompute", () => {
    const harness = createHarness(false);

    expect(harness.memo.read()).toBe(false); // t = 0

    harness.advance(10_000);
    harness.bumpGeneration();
    harness.setComplete(true);
    expect(harness.memo.read()).toBe(true); // t = 10_000, fresh TTL window
    expect(harness.isComplete).toHaveBeenCalledTimes(2);

    harness.advance(TTL_MS - 1);
    expect(harness.memo.read()).toBe(true); // still inside the refreshed TTL
    expect(harness.isComplete).toHaveBeenCalledTimes(2);

    harness.advance(1);
    expect(harness.memo.read()).toBe(true); // now expired, probes again
    expect(harness.isComplete).toHaveBeenCalledTimes(3);
  });

  it("records the generation on a bypassed read", () => {
    const harness = createHarness(false);

    expect(harness.memo.read(true)).toBe(false);
    harness.advance(1_000);
    harness.bumpGeneration();
    harness.setComplete(true);

    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });
});
