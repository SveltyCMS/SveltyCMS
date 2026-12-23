/**
 * @file tests/unit/rate-limit/memory-store-prune.test.ts
 * @description Bounded-map eviction and idle-bucket cleanup for the local
 * in-memory rate-limit store (MAX_BUCKETS and the 10-minute idle window).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRateLimitStore } from "@utils/rate-limit/memory-store";
import type { TokenBucketConfig } from "@utils/rate-limit/token-bucket";

const CFG: TokenBucketConfig = { capacity: 5, refillPerSecond: 1 };
const CLEANUP_KEY = Symbol.for("svelty.ratelimit.memory.cleanup");
const MAX_BUCKETS = 10_000;

type GlobalWithTimer = Record<symbol, ReturnType<typeof setInterval> | undefined>;

function cleanupTimer(): GlobalWithTimer {
  return globalThis as unknown as GlobalWithTimer;
}

describe("MemoryRateLimitStore — eviction and cleanup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const timer = cleanupTimer()[CLEANUP_KEY];
    if (timer) {
      clearInterval(timer);
      cleanupTimer()[CLEANUP_KEY] = undefined;
    }
  });

  afterEach(() => {
    const timer = cleanupTimer()[CLEANUP_KEY];
    if (timer) {
      clearInterval(timer);
      cleanupTimer()[CLEANUP_KEY] = undefined;
    }
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("evicts the oldest bucket when MAX_BUCKETS is reached", () => {
    const store = new MemoryRateLimitStore();
    const seed: Record<string, { tokens: number; lastRefillMs: number }> = {};
    for (let i = 0; i < MAX_BUCKETS; i++) {
      seed[`k${i}`] = { tokens: 5, lastRefillMs: 1_000_000 };
    }
    store.restore(seed);
    expect(store.size()).toBe(MAX_BUCKETS);

    store.checkAndConsume("new-key", CFG, 1, false, 1_000_000);

    expect(store.size()).toBe(MAX_BUCKETS);
    expect(store.dump()["k0"]).toBeUndefined();
    expect(store.dump()["new-key"]).toBeDefined();
  });

  it("prunes idle buckets once the cleanup timer fires past the idle window", () => {
    const store = new MemoryRateLimitStore();
    store.checkAndConsume("idle", CFG, 1, false, 1_000_000);
    expect(store.size()).toBe(1);

    // 11 minutes later the idle entry exceeds IDLE_EVICT_MS (10 min).
    vi.advanceTimersByTime(11 * 60_000);

    expect(store.size()).toBe(0);
  });

  it("keeps recently active buckets when cleanup runs with nothing to evict", () => {
    const store = new MemoryRateLimitStore();
    store.checkAndConsume("active", CFG, 1, false, 1_000_000);

    vi.advanceTimersByTime(60_000);

    expect(store.size()).toBe(1);
  });
});
