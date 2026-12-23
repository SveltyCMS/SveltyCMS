/**
 * @file tests/unit/rate-limit/index-config.test.ts
 * @description Env-derived rate-limit configuration, per-request cost options,
 * and idempotent init with a failing Redis connection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  connectCalls: 0,
  rejectConnect: true,
}));

vi.mock("@utils/rate-limit/redis-client", () => ({
  RedisRateLimitStore: class FakeRedisStore {
    isAvailable() {
      return false;
    }
    async connect() {
      fake.connectCalls += 1;
      if (fake.rejectConnect) throw new Error("redis down (test)");
    }
    async close() {}
    async checkAndConsume(): Promise<never> {
      throw new Error("Redis unavailable");
    }
    async resetBuckets() {}
  },
}));

import {
  DEFAULT_BASE_RATE_LIMIT_CONFIG,
  initRateLimiter,
  loadBaseRateLimitConfig,
  loadRedisPingMs,
  memoryStore,
  rateLimit,
  resetRateLimitStores,
} from "@utils/rate-limit";
import { stopPressureMonitor } from "@utils/rate-limit/system-pressure";

const ENV_KEYS = [
  "RATE_LIMIT_CAPACITY",
  "RATE_LIMIT_MAX_REQUESTS",
  "RATE_LIMIT_WINDOW_MS",
  "RATE_LIMIT_REFILL_PER_SEC",
  "RATE_LIMIT_REDIS_PING_MS",
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  stopPressureMonitor();
});

describe("loadBaseRateLimitConfig", () => {
  it("uses defaults when no environment is set", () => {
    expect(loadBaseRateLimitConfig()).toEqual({
      capacity: 100,
      refillPerSecond: 100 / 60,
      maxRequests: 100,
      windowMs: 60_000,
    });
    expect(DEFAULT_BASE_RATE_LIMIT_CONFIG.capacity).toBeGreaterThan(0);
    expect(loadRedisPingMs()).toBe(30_000);
  });

  it("reads capacity and window and derives the refill rate", () => {
    process.env.RATE_LIMIT_CAPACITY = "60";
    process.env.RATE_LIMIT_WINDOW_MS = "30000";

    expect(loadBaseRateLimitConfig()).toEqual({
      capacity: 60,
      refillPerSecond: 2,
      maxRequests: 60,
      windowMs: 30_000,
    });
  });

  it("falls back from RATE_LIMIT_CAPACITY to RATE_LIMIT_MAX_REQUESTS", () => {
    process.env.RATE_LIMIT_MAX_REQUESTS = "40";
    expect(loadBaseRateLimitConfig().capacity).toBe(40);

    process.env.RATE_LIMIT_MAX_REQUESTS = "0";
    expect(loadBaseRateLimitConfig().capacity).toBe(100);
  });

  it("honors an explicit refill rate and ping interval", () => {
    process.env.RATE_LIMIT_CAPACITY = "100";
    process.env.RATE_LIMIT_REFILL_PER_SEC = "5";
    process.env.RATE_LIMIT_REDIS_PING_MS = "15000";

    expect(loadBaseRateLimitConfig().refillPerSecond).toBe(5);
    expect(loadRedisPingMs()).toBe(15_000);
  });

  it("ignores non-positive or non-numeric environment values", () => {
    process.env.RATE_LIMIT_CAPACITY = "-5";
    process.env.RATE_LIMIT_WINDOW_MS = "not-a-number";
    process.env.RATE_LIMIT_REFILL_PER_SEC = "0";
    process.env.RATE_LIMIT_REDIS_PING_MS = "-1";

    const cfg = loadBaseRateLimitConfig();

    expect(cfg.capacity).toBe(100);
    expect(cfg.windowMs).toBe(60_000);
    expect(cfg.refillPerSecond).toBeCloseTo(100 / 60, 10);
    expect(loadRedisPingMs()).toBe(30_000);
  });
});

describe("initRateLimiter", () => {
  it("is idempotent and swallows a Redis connection failure", async () => {
    fake.connectCalls = 0;
    const first = initRateLimiter();
    const second = initRateLimiter();

    expect(second).toBe(first);
    await expect(first).resolves.toBeUndefined();
    expect(fake.connectCalls).toBe(1);

    const decision = await rateLimit({
      context: { tenantId: "global" },
      namespace: "init-fallback",
    });
    expect(decision.scope).toBe("memory");
    expect(decision.degraded).toBe(true);

    await resetRateLimitStores();
    expect(memoryStore.size()).toBe(0);
  });
});

describe("rateLimit request options", () => {
  const BASE = { capacity: 100, refillPerSecond: 0, maxRequests: 100, windowMs: 60_000 };

  it("derives cost from the pathname and lets an explicit cost win", async () => {
    await resetRateLimitStores();

    const derived = await rateLimit({
      context: { tenantId: "global" },
      base: BASE,
      namespace: "cost-derived",
      pathname: "/api/ai/chat",
    });
    expect(derived.remaining).toBe(90);

    const explicit = await rateLimit({
      context: { tenantId: "global" },
      base: BASE,
      namespace: "cost-explicit",
      pathname: "/api/ai/chat",
      cost: 3,
    });
    expect(explicit.remaining).toBe(97);
  });

  it("skips the histogram record when record is false", async () => {
    await resetRateLimitStores();

    const decision = await rateLimit({
      context: {},
      base: BASE,
      namespace: "record-disabled",
      record: false,
      cost: 1,
    });

    expect(decision.allowed).toBe(true);
    expect(decision.remaining).toBe(99);
  });
});
