/**
 * @file tests/integration/rate-limit-redis.test.ts
 * @description Integration contract for the Redis-backed rate-limit store (USE_REDIS=true).
 *
 * The default integration run keeps USE_REDIS=false and skips this suite. The
 * dedicated Redis lane sets USE_REDIS=true (plus REDIS_URL or TEST_REDIS_URL)
 * so the real node-redis token-bucket path executes against a live Redis.
 * When USE_REDIS=true but Redis is unreachable, setup fails loudly instead of
 * passing through the in-memory fallback.
 *
 * ### Features:
 * - resolves the endpoint from USE_REDIS / REDIS_URL / TEST_REDIS_URL / REDIS_HOST / REDIS_PORT
 * - asserts rateLimit() decisions report scope "redis" and denied requests
 * - asserts the Redis hash bucket + 30-minute PEXPIRE are written
 * - asserts a second store instance observes the shared bucket (not process-local memory)
 * - cleans up the unique test key after the suite
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { RedisClientType } from "redis";
import {
  initRateLimiter,
  isRedisRateLimitActive,
  rateLimit,
  redisStore,
  resetRateLimitStores,
} from "@utils/rate-limit";
import { RedisRateLimitStore } from "@utils/rate-limit/redis-client";
import { stopPressureMonitor } from "@utils/rate-limit/system-pressure";
import { resolveIntegrationRedisConfig } from "../../scripts/runs/integration-harness.ts";

const USE_REDIS = process.env.USE_REDIS === "true";

/**
 * Dedicated lane sets USE_REDIS=true. Default integration runs keep it false
 * and skip; an enabled-but-unreachable Redis fails in beforeAll below.
 */
describe.skipIf(!USE_REDIS)("rate-limit Redis store contract (USE_REDIS=true)", () => {
  const redisConfig = resolveIntegrationRedisConfig(process.env);
  const namespace = `integration-redis-${randomUUID()}`;
  const bucketKey = `rl:${namespace}:global:1`;
  let client: RedisClientType | null = null;
  let secondaryStore: RedisRateLimitStore | null = null;

  beforeAll(async () => {
    if (!USE_REDIS) return;

    // The rate-limit store reads REDIS_URL directly — keep it aligned with the
    // resolved endpoint even when a caller only exported TEST_REDIS_URL.
    if (!process.env.REDIS_URL) {
      process.env.REDIS_URL = redisConfig.url;
    }

    const { createClient } = await import("redis");
    const probe = createClient({
      url: redisConfig.url,
      socket: { connectTimeout: 2_000, reconnectStrategy: false },
    } as unknown as Parameters<typeof createClient>[0]);
    probe.on("error", () => {});
    try {
      await probe.connect();
      await probe.ping();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `USE_REDIS=true but Redis is unreachable at ${redisConfig.host}:${redisConfig.port}: ${reason}`,
      );
    }
    client = probe as unknown as RedisClientType;

    await initRateLimiter();
    if (!isRedisRateLimitActive()) {
      throw new Error(
        "USE_REDIS=true but the rate-limit Redis store is unavailable; refusing to pass via the in-memory fallback.",
      );
    }
  });

  afterAll(async () => {
    if (!USE_REDIS) return;
    try {
      if (secondaryStore) await secondaryStore.close();
      if (client) {
        await client.del(bucketKey);
        if (client.isOpen) await client.disconnect();
      }
      await redisStore.close();
      resetRateLimitStores();
      stopPressureMonitor();
    } catch (err) {
      console.debug("[rate-limit-redis] cleanup warning:", err);
    }
  });

  it("consumes the token bucket in Redis and persists the key with a TTL", async () => {
    expect(client).not.toBeNull();
    // Admin tier is exempt from pressure scaling (10x multiplier) → capacity 10.
    const base = { capacity: 1, refillPerSecond: 0, maxRequests: 1, windowMs: 60_000 };
    const options = {
      context: { role: "admin", isAdmin: true },
      namespace,
      base,
      cost: 1,
      record: false,
    };

    for (let i = 0; i < 10; i++) {
      const decision = await rateLimit(options);
      expect(decision.allowed).toBe(true);
      expect(decision.scope).toBe("redis");
      expect(decision.degraded).toBe(false);
    }

    const denied = await rateLimit(options);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe("redis");
    expect(denied.retryAfterSeconds).toBeGreaterThan(0);

    const redis = client as RedisClientType;
    expect(await redis.exists(bucketKey)).toBe(1);
    const hash = await redis.hGetAll(bucketKey);
    expect(Number(hash.tokens)).toBeLessThan(1);
    expect(Number.isFinite(Number(hash.last))).toBe(true);
    const ttlMs = await redis.pTTL(bucketKey);
    expect(ttlMs).toBeGreaterThan(0);
    expect(ttlMs).toBeLessThanOrEqual(1_800_000);
  });

  it("shares bucket state across independent store instances (not process-local memory)", async () => {
    const fresh = new RedisRateLimitStore({
      url: redisConfig.url,
      connectTimeoutMs: 5_000,
      pingIntervalMs: 60_000,
    });
    secondaryStore = fresh;
    await fresh.connect();
    expect(fresh.isAvailable()).toBe(true);

    const decision = await fresh.checkAndConsume(
      bucketKey,
      { capacity: 10, refillPerSecond: 0.001 },
      1,
    );
    expect(decision.allowed).toBe(false);
    expect(decision.tokens).toBeLessThan(1);
  });
});
