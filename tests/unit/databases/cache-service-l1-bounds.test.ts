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
import { CacheCategory } from "@src/databases/cache/types";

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

    // Non-finite overrides must fall back to the profile, never become Infinity.
    delete process.env.SVELTY_L1_MAX_MB;
    process.env.CACHE_L1_MAX_BYTES = "Infinity";
    const fromInfinite = createService();
    expect(internals(fromInfinite).l1.maxSize).toBe(profileExpected);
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

describe("CacheService L1 size estimator, trim, and cleanup", () => {
  it("sizes functions, symbols, buffers, dates, collections, and hostile objects safely", () => {
    process.env.CACHE_L1_MAX_BYTES = "1000000000";
    process.env.CACHE_L1_MAX_ENTRY_BYTES = "1000000000";
    const service = createService();
    const view = internals(service);

    const cyclic: Record<string, unknown> = { name: "cycle" };
    cyclic.self = cyclic;
    const throwingGetter: Record<string, unknown> = {};
    Object.defineProperty(throwingGetter, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter boom");
      },
    });
    const throwingKeys = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("keys boom");
        },
      },
    );
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();

    service.setSync("fn", (() => {}) as never, 60, "t");
    service.setSync("sym", Symbol("s") as never, 60, "t");
    service.setSync(
      "nested",
      {
        fn: () => {},
        sym: Symbol("n"),
        buf: new ArrayBuffer(16),
        view: new Uint8Array([1, 2, 3]),
        date: new Date(),
        list: [1, 2, 3],
        map: new Map<string, unknown>([
          ["a", 1],
          ["b", { c: 2 }],
        ]),
        set: new Set([1, { a: 1 }]),
        cyclic,
      },
      60,
      "t",
    );
    service.setSync("getter", throwingGetter, 60, "t");
    service.setSync("keys", throwingKeys, 60, "t");
    expect(() => service.setSync("revoked", revoked as never, 60, "t")).not.toThrow();
    expect(view.l1.size).toBeGreaterThan(0);
  });

  it("counts body buffers and compressed variants in the entry size estimate", () => {
    process.env.CACHE_L1_MAX_BYTES = "1000000000";
    process.env.CACHE_L1_MAX_ENTRY_BYTES = "1000000000";
    const service = createService();
    const view = internals(service);

    service.setSync("plain", { body: "payload" }, 60, "t");
    const plainSize = view.l1.calculatedSize;

    service.setSync(
      "buffered",
      {
        body: "payload",
        buffer: new Uint8Array(64),
        compressed: { br: new Uint8Array(32), gzip: new Uint8Array(16), skip: "not-bytes" },
      },
      60,
      "t",
    );

    // Body string (~615 B) + buffer (64) + compressed variants (32 + 16) + key delta.
    expect(view.l1.calculatedSize - plainSize).toBeGreaterThan(64 + 32 + 16);
  });

  it("rejects an entry whose walk exceeds the node budget", () => {
    process.env.CACHE_L1_MAX_BYTES = "1000000000";
    process.env.CACHE_L1_MAX_ENTRY_BYTES = "1000000000";
    const service = createService();
    const view = internals(service);

    service.setSync(
      "huge",
      Array.from({ length: 250_002 }, () => 1),
      60,
      "t",
    );

    expect(view.l1.has("tenant:t:huge")).toBe(false);
  });

  it("caps oversized arrays, maps, sets, objects, and long property names", () => {
    process.env.CACHE_L1_MAX_BYTES = "200";
    process.env.CACHE_L1_MAX_ENTRY_BYTES = "200";
    const service = createService();
    const view = internals(service);

    service.setSync(
      "bigarr",
      Array.from({ length: 30 }, () => 1),
      60,
      "t",
    );
    service.setSync(
      "bigmap",
      new Map(Array.from({ length: 30 }, (_, i) => [String(i), i])),
      60,
      "t",
    );
    service.setSync("bigset", new Set(Array.from({ length: 30 }, (_, i) => i)), 60, "t");
    service.setSync(
      "bigobj",
      Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i])),
      60,
      "t",
    );
    service.setSync("longkey", { ["x".repeat(100)]: 1 }, 60, "t");
    service.setSync("pop", { a: 1, b: 2, c: "x".repeat(500) }, 60, "t");

    expect(view.l1.size).toBe(0);
  });

  it("evicts LRU entries when trimLocal is called above the byte budget", () => {
    const service = createService();
    const view = internals(service);
    for (let i = 0; i < 3; i++) service.setSync(`trim-${i}`, "value", 3600, "t");
    expect(view.l1.size).toBe(3);

    (view.l1 as unknown as { _maxSize: number })._maxSize = 1;
    service.trimLocal();

    expect(view.l1.size).toBe(0);
  });

  it("registers tags for a synchronously stored value", () => {
    const service = createService();
    const view = internals(service);

    service.setSync("sync-tagged", "ok", 60, "t1", undefined, ["tag:sync"]);

    expect(view.l1.has("tenant:t1:sync-tagged")).toBe(true);
    expect(view.keyToTags.size).toBeGreaterThan(0);
  });

  it("writes L2 increments back into L1 with the namespace index", async () => {
    const service = createService();
    const view = internals(service);
    const l2 = {
      isOpen: true,
      incrBy: vi.fn().mockResolvedValue(7),
      subscribe: vi.fn().mockResolvedValue(undefined),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    await service.connectL2ForTest(l2 as never);

    await expect(service.increment("counter", 1, "t1")).resolves.toBe(7);

    expect(view.l1.has("tenant:t1:counter")).toBe(true);
    expect(view.prefixMap.size).toBeGreaterThan(0);
    await service.destroy();
    expect(l2.destroy).toHaveBeenCalled();
  });

  it("refreshes stale SWR entries in the background and keeps their tags", async () => {
    const service = createService();
    const view = internals(service);
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const firstFetch = vi.fn(async () => "fresh-1");
      await service.getOrSetSWR("swr", firstFetch, 100, 60_000, "t1", CacheCategory.COLLECTION, [
        "tag:swr",
      ]);
      now += 500;
      const secondFetch = vi.fn(async () => "fresh-2");
      const value = await service.getOrSetSWR(
        "swr",
        secondFetch,
        100,
        60_000,
        "t1",
        CacheCategory.COLLECTION,
        ["tag:swr"],
      );
      expect(value).toBe("fresh-1");
      await vi.waitFor(() => expect(secondFetch).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => {
        const entry = view.l1.get(service.generateKey("swr", "t1")) as
          | { value?: string }
          | undefined;
        expect(entry?.value).toBe("fresh-2");
      });
      expect(view.keyToTags.size).toBeGreaterThan(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("clears pending L2 tag-clear timers during cleanup and destroy", async () => {
    const seedPending = (service: CacheService) => {
      const view = service as unknown as {
        pendingL2TagClears: Map<
          string,
          { tenantId: string | null; tags: Set<string>; timer: ReturnType<typeof setTimeout> }
        >;
      };
      const timer = setTimeout(() => {}, 60_000);
      timer.unref?.();
      view.pendingL2TagClears.set("tenant:t1", { tenantId: "t1", tags: new Set(), timer });
    };

    const cleaned = createService();
    seedPending(cleaned);
    await cleaned.cleanup();
    expect(
      (cleaned as unknown as { pendingL2TagClears: Map<string, unknown> }).pendingL2TagClears.size,
    ).toBe(0);

    const destroyed = createService();
    seedPending(destroyed);
    await destroyed.destroy();
    expect(
      (destroyed as unknown as { pendingL2TagClears: Map<string, unknown> }).pendingL2TagClears
        .size,
    ).toBe(0);
  });

  it("schedules the heap snapshot escape hatch from env and clears it on destroy", async () => {
    const prevPath = process.env.HEAP_SNAPSHOT_PATH;
    const prevAfter = process.env.HEAP_SNAPSHOT_AFTER_MS;
    process.env.HEAP_SNAPSHOT_PATH = "config/test-database/heap-snapshot-test.heapsnapshot";
    process.env.HEAP_SNAPSHOT_AFTER_MS = "60000";
    try {
      const service = createService();
      const view = service as unknown as {
        heapSnapshotTimer: ReturnType<typeof setTimeout> | null;
      };
      expect(view.heapSnapshotTimer).not.toBeNull();

      await service.destroy();

      expect(view.heapSnapshotTimer).toBeNull();
    } finally {
      if (prevPath === undefined) delete process.env.HEAP_SNAPSHOT_PATH;
      else process.env.HEAP_SNAPSHOT_PATH = prevPath;
      if (prevAfter === undefined) delete process.env.HEAP_SNAPSHOT_AFTER_MS;
      else process.env.HEAP_SNAPSHOT_AFTER_MS = prevAfter;
    }
  });
});
