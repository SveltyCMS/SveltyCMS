/**
 * @file tests/unit/services/security/state-store.test.ts
 * @description Unit tests for the persistent security store key counting helper.
 *
 * `countSecurityEntries` scans Redis when connected (for cross-instance accuracy)
 * and falls back to the in-memory L1 cache otherwise, capping at 1000 entries.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const cacheServiceMock = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
  getSync: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
  l1: undefined as Map<string, unknown> | undefined,
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: cacheServiceMock,
  default: cacheServiceMock,
}));

import { countSecurityEntries } from "@src/services/security/state-store";

describe("countSecurityEntries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cacheServiceMock.l1 = undefined;
    cacheServiceMock.getRedisClient.mockReturnValue(null);
  });

  it("counts keys from a connected Redis client via scanIterator", async () => {
    async function* scan(): AsyncGenerator<string> {
      yield "svelty:sec:block:1.2.3.4";
      yield "svelty:sec:block:5.6.7.8";
      yield "svelty:sec:block:9.9.9.9";
    }
    cacheServiceMock.getRedisClient.mockReturnValue({ isOpen: true, scanIterator: scan });

    await expect(countSecurityEntries("block")).resolves.toBe(3);
    expect(cacheServiceMock.getRedisClient).toHaveBeenCalled();
  });

  it("caps the Redis scan at 1000 entries", async () => {
    async function* scan(): AsyncGenerator<string> {
      for (let i = 0; i < 2000; i++) yield `svelty:sec:throttle:${i}`;
    }
    cacheServiceMock.getRedisClient.mockReturnValue({ isOpen: true, scanIterator: scan });

    await expect(countSecurityEntries("throttle")).resolves.toBe(1000);
  });

  it("returns 0 for a Redis client without scanIterator", async () => {
    cacheServiceMock.getRedisClient.mockReturnValue({ isOpen: true });

    await expect(countSecurityEntries("block")).resolves.toBe(0);
  });

  it("returns 0 when the Redis scan throws", async () => {
    async function* scan(): AsyncGenerator<string> {
      yield "svelty:sec:block:1.2.3.4";
      throw new Error("redis down");
    }
    cacheServiceMock.getRedisClient.mockReturnValue({ isOpen: true, scanIterator: scan });

    await expect(countSecurityEntries("block")).resolves.toBe(0);
  });

  it("counts matching L1 keys when Redis is unavailable", async () => {
    const l1 = new Map<string, unknown>([
      ["svelty:sec:block:1.2.3.4", "reason-a"],
      ["svelty:sec:block:5.6.7.8", "reason-b"],
      ["svelty:sec:throttle:9.9.9.9", "{}"],
      ["unrelated:key", "x"],
    ]);
    cacheServiceMock.l1 = l1;

    await expect(countSecurityEntries("block")).resolves.toBe(2);
    await expect(countSecurityEntries("throttle")).resolves.toBe(1);
  });

  it("returns 0 when there is no Redis client and no L1 cache", async () => {
    await expect(countSecurityEntries("block")).resolves.toBe(0);
  });
});
