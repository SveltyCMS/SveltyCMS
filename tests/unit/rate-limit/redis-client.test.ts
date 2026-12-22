/**
 * @file tests/unit/rate-limit/redis-client.test.ts
 * @description Connection detector: connection failure marks the store unavailable.
 *
 * The node-redis driver is mocked so the suite never performs a real TCP
 * connect; the mock rejects with ECONNREFUSED to exercise the same failure
 * path as an unreachable endpoint, keeping the unavailable state and fallback
 * trigger deterministic and fast.
 *
 * Features:
 * - ECONNREFUSED from the driver leaves status unavailable / isAvailable false
 * - checkAndConsume rejects with "Redis unavailable" (in-memory fallback trigger)
 * - close() clears state without throwing
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const redisDriver = vi.hoisted(() => {
  const on = vi.fn();
  const connect = vi.fn();
  const ping = vi.fn();
  const disconnect = vi.fn(async () => {});
  const client = { on, connect, ping, disconnect };
  const createClient = vi.fn((_config?: unknown) => client);
  return { client, createClient, on, connect, ping, disconnect };
});

vi.mock("redis", () => ({
  createClient: redisDriver.createClient,
}));

import { RedisRateLimitStore } from "@utils/rate-limit/redis-client";

describe("RedisRateLimitStore (Connection-Detector)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisDriver.connect.mockRejectedValue(
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }),
    );
  });

  it("markiert den Store als unavailable, wenn Redis nicht erreichbar ist", async () => {
    const store = new RedisRateLimitStore({
      url: "redis://127.0.0.1:1",
      connectTimeoutMs: 25,
      pingIntervalMs: 90_000,
    });
    expect(store.getStatus()).toBe("unavailable");
    await expect(store.connect()).rejects.toThrow(/ECONNREFUSED/);
    expect(redisDriver.createClient).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "redis://127.0.0.1:1",
        socket: expect.objectContaining({ connectTimeout: 25 }),
      }),
    );
    expect(store.getStatus()).toBe("unavailable");
    expect(store.isAvailable()).toBe(false);
    await store.close();
    expect(store.getStatus()).toBe("unavailable");
    expect(store.isAvailable()).toBe(false);
  });

  it("wirft bei checkAndConsume, wenn Redis nicht verfuegbar ist (Fallback-Anstoss)", async () => {
    const store = new RedisRateLimitStore({ url: "redis://127.0.0.1:1", connectTimeoutMs: 25 });
    await expect(
      store.checkAndConsume("rl:test", { capacity: 10, refillPerSecond: 1 }, 1),
    ).rejects.toThrow(/Redis unavailable/);
    expect(store.isAvailable()).toBe(false);
    await store.close();
  });
});
