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
  const keys = vi.fn(async () => [] as string[]);
  const del = vi.fn(async (_keys: string[] | string) => 1);
  const sendCommand = vi.fn(async (_args: unknown[]): Promise<unknown[]> => [1, 8, 0]);
  const client = { on, connect, ping, disconnect, keys, del, sendCommand };
  const createClient = vi.fn((_config?: unknown) => client);
  return { client, createClient, on, connect, ping, disconnect, keys, del, sendCommand };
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

describe("RedisRateLimitStore (connected path)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisDriver.connect.mockResolvedValue(undefined);
    redisDriver.ping.mockResolvedValue("PONG");
    redisDriver.keys.mockResolvedValue([]);
    redisDriver.del.mockResolvedValue(1);
    redisDriver.sendCommand.mockResolvedValue([1, 8.5, 0]);
    redisDriver.disconnect.mockResolvedValue(undefined);
    redisDriver.createClient.mockReturnValue(redisDriver.client);
  });

  it("becomes available after connect + ping and shares the in-flight promise", async () => {
    const store = new RedisRateLimitStore({
      url: "redis://user:pass@redis:6379",
      pingIntervalMs: 60_000,
    });

    const first = store.connect();
    const second = store.connect();
    expect(second).toBe(first);
    await first;

    expect(store.getStatus()).toBe("available");
    expect(store.isAvailable()).toBe(true);

    await store.connect();
    expect(redisDriver.createClient).toHaveBeenCalledTimes(1);

    await store.close();
    expect(store.getStatus()).toBe("unavailable");
    expect(store.isAvailable()).toBe(false);
    expect(redisDriver.disconnect).toHaveBeenCalled();
  });

  it("sends the atomic bucket command and parses allowed and denied replies", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost" });
    await store.connect();
    try {
      redisDriver.sendCommand.mockResolvedValueOnce([1, "8.5", "0"]);
      const allowed = await store.checkAndConsume(
        "rl:api:global:1",
        { capacity: 10, refillPerSecond: 2 },
        1,
      );
      expect(allowed).toEqual({ allowed: true, tokens: 8.5, retryAfterSeconds: 0 });

      const args = redisDriver.sendCommand.mock.calls[0]![0] as string[];
      expect(args[0]).toBe("EVAL");
      expect(args[3]).toBe("rl:api:global:1");
      expect(args[4]).toBe("10");
      expect(args[5]).toBe("2");
      expect(args[7]).toBe("1");
      expect(args[8]).toBe("0");
      expect(args[9]).toBe("0");

      redisDriver.sendCommand.mockResolvedValueOnce([0, 0, 12]);
      const denied = await store.checkAndConsume(
        "rl:api:global:1",
        { capacity: 10, refillPerSecond: 2, windowMs: 60_000 },
        2,
        true,
      );
      expect(denied).toEqual({ allowed: false, tokens: 0, retryAfterSeconds: 12 });

      const deniedArgs = redisDriver.sendCommand.mock.calls[1]![0] as string[];
      expect(deniedArgs[7]).toBe("2");
      expect(deniedArgs[8]).toBe("1");
      expect(deniedArgs[9]).toBe("60000");
    } finally {
      await store.close();
    }
  });

  it("marks the store unavailable when the driver emits an error event", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost" });
    await store.connect();
    const errorHandler = redisDriver.on.mock.calls.find(([event]) => event === "error")?.[1] as
      | ((error: Error) => void)
      | undefined;
    expect(errorHandler).toBeTypeOf("function");

    errorHandler!(new Error("socket closed"));

    expect(store.getStatus()).toBe("unavailable");
    expect(store.isAvailable()).toBe(false);
    expect(redisDriver.disconnect).toHaveBeenCalled();
  });

  it("marks the store unavailable when a command fails mid-flight", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost" });
    await store.connect();
    redisDriver.sendCommand.mockRejectedValueOnce(new Error("connection lost"));

    await expect(store.checkAndConsume("k", { capacity: 1, refillPerSecond: 1 })).rejects.toThrow(
      "connection lost",
    );

    expect(store.getStatus()).toBe("unavailable");
    expect(redisDriver.disconnect).toHaveBeenCalled();
    await expect(store.checkAndConsume("k", { capacity: 1, refillPerSecond: 1 })).rejects.toThrow(
      /Redis unavailable/,
    );
  });

  it("resets matching buckets and tolerates failures", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost" });

    await store.resetBuckets();
    expect(redisDriver.keys).not.toHaveBeenCalled();

    await store.connect();
    try {
      redisDriver.keys.mockResolvedValueOnce(["rl:a", "rl:b"]);
      await store.resetBuckets("rl:");
      expect(redisDriver.keys).toHaveBeenCalledWith("rl:*");
      expect(redisDriver.del).toHaveBeenCalledWith(["rl:a", "rl:b"]);

      redisDriver.del.mockClear();
      redisDriver.keys.mockResolvedValueOnce([]);
      await store.resetBuckets();
      expect(redisDriver.del).not.toHaveBeenCalled();

      redisDriver.keys.mockRejectedValueOnce(new Error("redis down"));
      await expect(store.resetBuckets()).resolves.toBeUndefined();
    } finally {
      await store.close();
    }
  });
});

describe("RedisRateLimitStore (ping health)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    redisDriver.connect.mockResolvedValue(undefined);
    redisDriver.ping.mockResolvedValue("PONG");
    redisDriver.disconnect.mockResolvedValue(undefined);
    redisDriver.createClient.mockReturnValue(redisDriver.client);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps availability when a scheduled ping replies PONG", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost", pingIntervalMs: 1_000 });
    await store.connect();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(store.getStatus()).toBe("available");
    await store.close();
  });

  it("drops availability when a scheduled ping fails", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost", pingIntervalMs: 1_000 });
    await store.connect();
    redisDriver.ping.mockRejectedValueOnce(new Error("ping lost"));

    await vi.advanceTimersByTimeAsync(1_000);

    expect(store.getStatus()).toBe("unavailable");
    expect(store.isAvailable()).toBe(false);
  });

  it("rejects an unexpected ping reply", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost", pingIntervalMs: 1_000 });
    await store.connect();
    redisDriver.ping.mockResolvedValueOnce("NOPE");

    await vi.advanceTimersByTimeAsync(1_000);

    expect(store.getStatus()).toBe("unavailable");
  });

  it("times out a hung ping after two seconds", async () => {
    const store = new RedisRateLimitStore({ url: "redis://localhost", pingIntervalMs: 1_000 });
    await store.connect();
    redisDriver.ping.mockReturnValueOnce(new Promise(() => {}));

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(store.getStatus()).toBe("unavailable");
  });
});
