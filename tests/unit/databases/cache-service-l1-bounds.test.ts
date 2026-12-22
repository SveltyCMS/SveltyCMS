/**
 * @file tests/unit/databases/cache-service-l1-bounds.test.ts
 * @description Pins the L1 memory bounds of the shared CacheService:
 * budget derivation, real structured-object sizing, no orphan prefix/tag
 * indexes when FastLRU rejects an oversized value, synchronous `trimLocal`,
 * and destroy cleanup of timers/maps. Also pins the memory-governor trim hooks.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FastLRU } from "@utils/native-utils";
import { getHardwareProfile } from "@utils/hardware-profile";
import { CacheService } from "@src/databases/cache/cache-service";

interface CacheServiceInternals {
  l1: FastLRU<string, unknown>;
  prefixMap: Map<string, Set<string>>;
  tagMap: Map<string, Set<string>>;
  keyToTags: Map<string, Set<string>>;
  collectionEpochs: Map<string, number>;
  negative: { rotationTimer: ReturnType<typeof setInterval> | null };
}

const internals = (service: CacheService): CacheServiceInternals =>
  service as unknown as CacheServiceInternals;

const ENV_KEYS = [
  "CACHE_L1_MAX_BYTES",
  "CACHE_L1_MAX_ENTRY_BYTES",
  "CACHE_L1_MAX_ENTRIES",
  "SVELTY_L1_MAX_MB",
] as const;

const savedEnv = new Map<string, string | undefined>();
const created: CacheService[] = [];

function createService(): CacheService {
  const service = new CacheService();
  created.push(service);
  return service;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const service of created.splice(0)) {
    await service.destroy().catch(() => {});
  }
  for (const key of ENV_KEYS) {
    const previous = savedEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  savedEnv.clear();
  vi.useRealTimers();
});

describe("CacheService L1 memory bounds", () => {
  it("derives the byte budget from the hardware profile or env overrides", () => {
    const profileExpected = getHardwareProfile().l1CacheMb * 1024 * 1024;
    const fromProfile = createService();
    expect(internals(fromProfile).l1.maxSize).toBe(profileExpected);

    process.env.SVELTY_L1_MAX_MB = "2";
    const fromMb = createService();
    expect(internals(fromMb).l1.maxSize).toBe(2 * 1024 * 1024);

    process.env.CACHE_L1_MAX_BYTES = "4096";
    const fromBytes = createService();
    expect(internals(fromBytes).l1.maxSize).toBe(4096);
  });

  it("charges structured objects their real estimated size instead of 512 bytes", async () => {
    const service = createService();
    await service.set("small", { body: "x".repeat(32) }, 60, "t");
    const smallSize = internals(service).l1.calculatedSize;

    const bigValue = {
      rows: Array.from({ length: 200 }, (_, i) => ({
        id: i,
        text: "y".repeat(100),
      })),
    };
    await service.set("big", bigValue, 60, "t");
    const bigSize = internals(service).l1.calculatedSize - smallSize;

    // Old sizing charged a flat 512 bytes for any structured object; the real
    // content is > 40 KB of UTF-16 string data alone.
    expect(bigSize).toBeGreaterThan(200 * 100 * 2);
    expect(bigSize).toBeLessThan(1024 * 1024);
  });

  it("does not retain prefix/tag indexes when an oversized entry is rejected", async () => {
    process.env.CACHE_L1_MAX_BYTES = "2048";
    const service = createService();
    const view = internals(service);

    await service.set("too-big", { body: "x".repeat(4000) }, 60, "t1", undefined, ["tag:big"]);
    expect(view.l1.size).toBe(0);
    expect(view.prefixMap.size).toBe(0);
    expect(view.tagMap.size).toBe(0);
    expect(view.keyToTags.size).toBe(0);

    service.setSync("too-big-sync", { body: "y".repeat(4000) }, 60, "t1", undefined, ["tag:sync"]);
    expect(view.l1.size).toBe(0);
    expect(view.prefixMap.size).toBe(0);
    expect(view.tagMap.size).toBe(0);
    expect(view.keyToTags.size).toBe(0);

    await service.set("fits", { body: "ok" }, 60, "t1", undefined, ["tag:ok"]);
    expect(view.l1.has("tenant:t1:fits")).toBe(true);
    expect(view.prefixMap.size).toBe(1);
    expect(view.tagMap.size).toBeGreaterThan(0);
  });

  it("trimLocal is synchronous, purges TTL-expired entries, and is idempotent", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const service = createService();
    const view = internals(service);

    service.setSync("expiring", "short-lived", 1, "t");
    service.setSync("long-lived", "stays", 3600, "t");
    expect(view.l1.size).toBe(2);

    vi.advanceTimersByTime(2000);
    service.trimLocal();
    expect(view.l1.size).toBe(1);
    expect(view.l1.has("tenant:t:expiring")).toBe(false);
    expect(view.l1.has("tenant:t:long-lived")).toBe(true);

    // Safe on an empty cache as well.
    view.l1.clear();
    expect(() => service.trimLocal()).not.toThrow();
    expect(view.l1.size).toBe(0);
  });

  it("destroy clears collection epochs and stops the negative-cache rotation timer", async () => {
    const service = createService();
    const view = internals(service);
    service.bumpCollectionEpoch("posts", "t1");
    expect(view.collectionEpochs.size).toBe(1);
    expect(view.negative.rotationTimer).not.toBeNull();

    await service.destroy();

    expect(view.collectionEpochs.size).toBe(0);
    expect(view.negative.rotationTimer).toBeNull();
    expect(view.l1.size).toBe(0);
  });
});
