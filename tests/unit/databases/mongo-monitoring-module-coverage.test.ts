/**
 * @file tests/unit/databases/mongo-monitoring-module-coverage.test.ts
 * @description Unit coverage for the MongoDB monitoring module: cache wrapper
 * delegation, tenant unwrapping from bare ids/options bags, and performance
 * metric collection with and without a live connection.
 *
 * Features:
 * - covers cache get/set/delete/clear/invalidate/version wrappers
 * - covers unwrapTenantId for options objects, bare ids, null and undefined
 * - covers performance.getMetrics with serverStatus and no connection
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId } from "@src/databases/db-interface";
import type { CacheCategory } from "@src/databases/cache/types";
import { MongoMonitoringModule } from "@src/databases/mongodb/monitoring-module";

const cacheMocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
  clearByTags: vi.fn(),
  invalidateAll: vi.fn(),
  invalidateCollection: vi.fn(),
  invalidateByCategory: vi.fn(),
  getGlobalVersion: vi.fn(),
  incrementGlobalVersion: vi.fn(),
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: cacheMocks,
}));

function makeMonitoring(): MongoMonitoringModule {
  return new MongoMonitoringModule({} as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("MongoMonitoringModule cache wrappers", () => {
  it("get returns null on a cache miss and the cached value on a hit", async () => {
    const monitoring = makeMonitoring();
    cacheMocks.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ count: 3 });

    const miss = await monitoring.cache.get<{ count: number }>("key");
    expect(cacheMocks.get).toHaveBeenNthCalledWith(1, "key");
    expect(miss).toEqual({ success: true, data: null });

    const hit = await monitoring.cache.get<{ count: number }>("key");
    expect(cacheMocks.get).toHaveBeenNthCalledWith(2, "key");
    expect(hit).toEqual({ success: true, data: { count: 3 } });
  });

  it("set forwards ttl, category and tags to cacheService", async () => {
    const monitoring = makeMonitoring();
    cacheMocks.set.mockResolvedValue(undefined);

    const withOptions = await monitoring.cache.set(
      "key",
      { count: 1 },
      {
        ttl: 30,
        category: "theme" as CacheCategory,
        tags: ["theme", "tenant"],
      },
    );
    expect(cacheMocks.set).toHaveBeenNthCalledWith(1, "key", { count: 1 }, 30, undefined, "theme", [
      "theme",
      "tenant",
    ]);
    expect(withOptions).toEqual({ success: true, data: undefined });

    const withoutOptions = await monitoring.cache.set("key-2", "value");
    expect(cacheMocks.set).toHaveBeenNthCalledWith(
      2,
      "key-2",
      "value",
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(withoutOptions).toEqual({ success: true, data: undefined });
  });

  it("delete and clear delegate to the matching cacheService methods", async () => {
    const monitoring = makeMonitoring();
    cacheMocks.delete.mockResolvedValue(true);
    cacheMocks.clearByTags.mockResolvedValue(undefined);
    cacheMocks.invalidateAll.mockResolvedValue(undefined);

    await expect(monitoring.cache.delete("key")).resolves.toEqual({
      success: true,
      data: undefined,
    });
    expect(cacheMocks.delete).toHaveBeenCalledWith("key");

    await expect(monitoring.cache.clear(["tag-a"])).resolves.toEqual({
      success: true,
      data: undefined,
    });
    expect(cacheMocks.clearByTags).toHaveBeenCalledWith(["tag-a"]);
    expect(cacheMocks.invalidateAll).not.toHaveBeenCalled();

    await expect(monitoring.cache.clear()).resolves.toEqual({
      success: true,
      data: undefined,
    });
    expect(cacheMocks.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it("invalidateCollection and invalidateCategory unwrap tenant ids from options or bare ids", async () => {
    const monitoring = makeMonitoring();
    cacheMocks.invalidateCollection.mockResolvedValue(undefined);
    cacheMocks.invalidateByCategory.mockResolvedValue(undefined);

    await expect(
      monitoring.cache.invalidateCollection("posts", { tenantId: "tenant-a" as DatabaseId }),
    ).resolves.toEqual({ success: true, data: undefined });
    expect(cacheMocks.invalidateCollection).toHaveBeenNthCalledWith(1, "posts", "tenant-a");

    await monitoring.cache.invalidateCollection("posts", "tenant-b" as DatabaseId);
    expect(cacheMocks.invalidateCollection).toHaveBeenNthCalledWith(2, "posts", "tenant-b");

    await monitoring.cache.invalidateCollection("posts", null);
    expect(cacheMocks.invalidateCollection).toHaveBeenNthCalledWith(3, "posts", undefined);

    await monitoring.cache.invalidateCategory("theme", { tenantId: "tenant-c" as DatabaseId });
    expect(cacheMocks.invalidateByCategory).toHaveBeenCalledWith("theme", "tenant-c");
  });

  it("getVersion and incrementVersion unwrap tenant options and default to undefined", async () => {
    const monitoring = makeMonitoring();
    cacheMocks.getGlobalVersion.mockResolvedValueOnce(4).mockResolvedValueOnce(1);
    cacheMocks.incrementGlobalVersion.mockResolvedValue(5);

    await expect(
      monitoring.cache.getVersion({ tenantId: "tenant-v" as DatabaseId }),
    ).resolves.toEqual({ success: true, data: 4 });
    expect(cacheMocks.getGlobalVersion).toHaveBeenNthCalledWith(1, "tenant-v");

    await expect(monitoring.cache.getVersion()).resolves.toEqual({ success: true, data: 1 });
    expect(cacheMocks.getGlobalVersion).toHaveBeenNthCalledWith(2, undefined);

    await expect(
      monitoring.cache.incrementVersion({ tenantId: "tenant-v" as DatabaseId }),
    ).resolves.toEqual({ success: true, data: 5 });
    expect(cacheMocks.incrementGlobalVersion).toHaveBeenCalledWith("tenant-v");
  });
});

describe("MongoMonitoringModule performance", () => {
  it("maps serverStatus fields into performance metrics when a connection exists", async () => {
    const serverStatus = vi.fn().mockResolvedValue({
      opLatencies: { reads: { latency: 12 } },
      connections: { current: 5 },
      opcounters: { query: 42 },
    });
    const adapter = {
      connection: { db: { admin: () => ({ serverStatus }) } },
    };
    const monitoring = new MongoMonitoringModule(adapter as never);

    const result = await monitoring.performance.getMetrics();

    expect(serverStatus).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      success: true,
      data: {
        averageQueryTime: 12,
        cacheHitRate: 0,
        connectionPoolUsage: 5,
        queryCount: 42,
        slowQueries: [],
      },
    });
  });

  it("returns zeroed metrics without a connection or serverStatus fields", async () => {
    const disconnected = makeMonitoring();
    await expect(disconnected.performance.getMetrics()).resolves.toEqual({
      success: true,
      data: {
        averageQueryTime: 0,
        cacheHitRate: 0,
        connectionPoolUsage: 0,
        queryCount: 0,
        slowQueries: [],
      },
    });

    const emptyStatus = vi.fn().mockResolvedValue({});
    const adapter = {
      connection: { db: { admin: () => ({ serverStatus: emptyStatus }) } },
    };
    const connected = new MongoMonitoringModule(adapter as never);
    await expect(connected.performance.getMetrics()).resolves.toEqual({
      success: true,
      data: {
        averageQueryTime: 0,
        cacheHitRate: 0,
        connectionPoolUsage: 0,
        queryCount: 0,
        slowQueries: [],
      },
    });
  });

  it("resolves the remaining performance helper promises", async () => {
    const monitoring = makeMonitoring();

    await expect(monitoring.performance.clearMetrics()).resolves.toEqual({
      success: true,
      data: undefined,
    });
    await expect(monitoring.performance.enableProfiling(true)).resolves.toEqual({
      success: true,
      data: undefined,
    });
    await expect(monitoring.performance.getSlowQueries(10)).resolves.toEqual({
      success: true,
      data: [],
    });
  });
});
