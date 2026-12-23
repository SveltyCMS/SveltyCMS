/**
 * @file tests/unit/api/media-list-cache.test.ts
 * @description Regression pins for the `/api/media` list projection cache.
 *
 * The picker opens with `GET /api/media?limit=100&recursive=true`. After an
 * in-place edit (crop) the list must reflect the new size/URL immediately:
 * - TTL is passed to `cacheService.set` in seconds (not milliseconds)
 * - `bypassCache=true` skips both read and write of the projection cache
 * - successful media mutations evict the tenant's `media:list:` entries
 *
 * Features:
 * - TTL unit pin (5 seconds)
 * - bypass read/write skip
 * - mutation-triggered invalidation
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId } from "@src/databases/db-interface";

const cacheServiceMock = vi.hoisted(() => ({
  getSync: vi.fn(),
  set: vi.fn(),
  coalesceQuery: vi.fn(),
  clearByPattern: vi.fn(),
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: cacheServiceMock,
}));

import { handleMediaList, handleMediaRoutes } from "@src/routes/api/[...path]/handlers/media";

const TENANT = "tenant-media-cache" as DatabaseId;
const ADMIN_USER = {
  _id: "admin-1",
  email: "admin@example.com",
  role: "admin",
  isAdmin: true,
  permissions: ["media:read", "media:write", "media:delete"],
};

function requestEvent(pathname: string, method = "GET", body?: unknown): Record<string, unknown> {
  const headers = new Headers();
  if (body !== undefined) headers.set("content-type", "application/json");
  return {
    request: {
      method,
      headers,
      json: async () => body,
      formData: async () => new FormData(),
    },
    url: new URL(pathname, "http://localhost"),
    locals: { user: ADMIN_USER, isAdmin: true, roles: [], tenantId: TENANT },
    params: { path: pathname.replace(/^\/api\//, "") },
  };
}

beforeEach(() => {
  cacheServiceMock.getSync.mockReset().mockReturnValue(null);
  cacheServiceMock.set.mockReset().mockResolvedValue(undefined);
  cacheServiceMock.coalesceQuery
    .mockReset()
    .mockImplementation(async (_key: string, fetchList: () => Promise<unknown>) => fetchList());
  cacheServiceMock.clearByPattern.mockReset().mockResolvedValue(undefined);
});

describe("handleMediaList projection cache", () => {
  it("caches the list for 5 seconds, not 5000", async () => {
    const cms = {
      media: {
        find: vi.fn(async () => ({ success: true, data: { items: [], total: 0 } })),
      },
    } as unknown as Parameters<typeof handleMediaList>[1];
    const event = requestEvent("/api/media?limit=100&recursive=true");

    await handleMediaList(event as never, cms, TENANT, (event as unknown as { url: URL }).url);

    expect(cacheServiceMock.set).toHaveBeenCalledWith(
      `media:list:${TENANT}:?limit=100&recursive=true`,
      expect.objectContaining({ success: true }),
      5,
      TENANT,
    );
  });

  it("serves a cached list projection without querying the SDK", async () => {
    cacheServiceMock.getSync.mockReturnValueOnce({
      success: true,
      data: { items: [{ _id: "media-cached" }], total: 1 },
    });
    const find = vi.fn();
    const cms = { media: { find } } as unknown as Parameters<typeof handleMediaList>[1];
    const event = requestEvent("/api/media?limit=10");

    const response = await handleMediaList(
      event as never,
      cms,
      TENANT,
      (event as unknown as { url: URL }).url,
    );

    expect(response.status).toBe(200);
    expect(find).not.toHaveBeenCalled();
    expect(cacheServiceMock.set).not.toHaveBeenCalled();
  });

  it("skips the projection cache read and write when bypassCache=true", async () => {
    const find = vi.fn(async () => ({ success: true, data: { items: [], total: 0 } }));
    const cms = { media: { find } } as unknown as Parameters<typeof handleMediaList>[1];
    const event = requestEvent("/api/media?limit=100&recursive=true&bypassCache=true");

    await handleMediaList(event as never, cms, TENANT, (event as unknown as { url: URL }).url);

    expect(cacheServiceMock.getSync).not.toHaveBeenCalled();
    expect(cacheServiceMock.coalesceQuery).not.toHaveBeenCalled();
    expect(cacheServiceMock.set).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ bypassCache: true }));
  });

  it("snapshots the pooled result before awaiting the cache write", async () => {
    // Adapter.wrap() envelopes are pooled: a concurrent DB call recycles the
    // same object while this handler awaits cacheService.set().
    const pooled = {
      success: true as const,
      data: { items: [{ _id: "media-1" }], total: 1 },
      meta: { executionTime: 0 },
    };
    cacheServiceMock.set.mockImplementationOnce(async () => {
      (pooled as { data?: unknown }).data = undefined;
    });
    const cms = {
      media: { find: vi.fn(async () => pooled) },
    } as unknown as Parameters<typeof handleMediaList>[1];
    const event = requestEvent("/api/media?limit=10");

    const response = await handleMediaList(
      event as never,
      cms,
      TENANT,
      (event as unknown as { url: URL }).url,
    );

    expect(cacheServiceMock.set).toHaveBeenCalledTimes(1);
    expect(cacheServiceMock.set.mock.calls[0]?.[1]).not.toBe(pooled);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      data: { items: [{ _id: "media-1" }], total: 1 },
    });
  });
});

describe("handleMediaRoutes list-cache invalidation", () => {
  it("clears media:list: for the tenant after a successful manipulate", async () => {
    const cms = {
      media: {
        getPublishedReferences: vi.fn(async () => []),
        manipulate: vi.fn(async () => ({
          success: true,
          data: { _id: "media-1", hash: "cropped-hash", size: 605_184 },
        })),
      },
    } as unknown as Parameters<typeof handleMediaRoutes>[1];
    const event = requestEvent("/api/media/manipulate/media-1", "POST", {
      manipulations: { resize: { width: 800 }, saveBehavior: "overwrite" },
    });

    const response = await handleMediaRoutes(event as never, cms, TENANT, [
      "media",
      "manipulate",
      "media-1",
    ]);

    expect(response.status).toBe(200);
    expect(cacheServiceMock.clearByPattern).toHaveBeenCalledWith("media:list:", TENANT);
  });

  it("still returns the mutation response when cache invalidation rejects", async () => {
    cacheServiceMock.clearByPattern.mockRejectedValueOnce(new Error("redis down"));
    const cms = {
      media: {
        getPublishedReferences: vi.fn(async () => []),
        manipulate: vi.fn(async () => ({
          success: true,
          data: { _id: "media-2", hash: "cropped-hash-2", size: 123 },
        })),
      },
    } as unknown as Parameters<typeof handleMediaRoutes>[1];
    const event = requestEvent("/api/media/manipulate/media-2", "POST", {
      manipulations: { resize: { width: 800 }, saveBehavior: "overwrite" },
    });

    const response = await handleMediaRoutes(event as never, cms, TENANT, [
      "media",
      "manipulate",
      "media-2",
    ]);

    expect(response.status).toBe(200);
  });

  it("does not clear media:list: on a GET list request", async () => {
    const cms = {
      media: {
        find: vi.fn(async () => ({ success: true, data: { items: [], total: 0 } })),
      },
    } as unknown as Parameters<typeof handleMediaRoutes>[1];
    const event = requestEvent("/api/media?limit=100&recursive=true");

    const response = await handleMediaRoutes(event as never, cms, TENANT, ["media"]);

    expect(response.status).toBe(200);
    expect(cacheServiceMock.clearByPattern).not.toHaveBeenCalled();
  });
});
