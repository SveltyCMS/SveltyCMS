/**
 * @file tests/unit/hooks/handle-api-requests-deep.test.ts
 * @description Deep behavioral unit tests for handleApiRequests middleware.
 *
 * Features:
 * - Endpoint extraction (`/api/local/*`, short invalid paths, `/api/user/logout` RBAC bypass, default guest role)
 * - GET caching lifecycle: miss, `?refresh=true`, `?nocache=true` / `?bypassCache=true`, stashed `apiBody`/`apiData`/`__apiData`, ETag generation & 304 Not Modified
 * - Background pre-compression IIFE: `<= 1 KiB` skip, list/search pre-compression, point-read compression skip, L1 turbo write deduplication (`__dispatcherTurboWrite` + `?tenantId=`)
 * - Request coalescing (stampede prevention): concurrent identical GETs share leader entry; non-cacheable leader falls through cleanly
 * - Field-level write guard on guarded collections for non-admins vs admin/system bypass and invalid JSON handling
 * - Mutation invalidation: point writes (`PATCH`/`PUT`), bulk/list/delete writes, `/api/local/` prefix, non-collection endpoints, GraphQL read vs mutation, `/warm-cache` skip, and debounced `schedulePatternClear` batching
 * - Error boundary handling via `handleApiError` + metrics tracking
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const mocks = vi.hoisted(() => ({
  cacheGet: vi.fn(),
  cacheGetSync: vi.fn(),
  cacheSet: vi.fn(),
  cacheDelete: vi.fn(),
  cacheClearByPattern: vi.fn(),
  getCollectionEpoch: vi.fn(() => 0),
  bumpCollectionEpoch: vi.fn(() => 1),
  responseCacheSet: vi.fn(),
  responseCacheInvalidateLocal: vi.fn(),
  responseCacheInvalidateCollection: vi.fn(),
  tryCollectionNotModified: vi.fn(),
  buildCompressionVariants: vi.fn(),
  getCollectionFields: vi.fn(),
  hasGuardedFields: vi.fn(),
  assertWriteAllowed: vi.fn(),
  incrementApiRequests: vi.fn(),
  incrementApiErrors: vi.fn(),
  recordApiCacheHit: vi.fn(),
  recordApiCacheMiss: vi.fn(),
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  API_CACHE_TTL_S: 300,
  cacheService: {
    get: mocks.cacheGet,
    getSync: mocks.cacheGetSync,
    set: mocks.cacheSet,
    delete: mocks.cacheDelete,
    clearByPattern: mocks.cacheClearByPattern,
    getCollectionEpoch: mocks.getCollectionEpoch,
    bumpCollectionEpoch: mocks.bumpCollectionEpoch,
  },
}));

vi.mock("@src/services/cache/response-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/cache/response-cache")>();
  return {
    ...actual,
    responseCache: {
      ...actual.responseCache,
      set: mocks.responseCacheSet,
      invalidateLocal: mocks.responseCacheInvalidateLocal,
      invalidateCollection: mocks.responseCacheInvalidateCollection,
    },
  };
});

vi.mock("@src/services/cache/collection-etag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/cache/collection-etag")>();
  return {
    ...actual,
    tryCollectionNotModified: mocks.tryCollectionNotModified,
  };
});

vi.mock("@src/hooks/response-compression-stash", () => ({
  buildCompressionVariants: mocks.buildCompressionVariants,
}));

vi.mock("@src/services/security/field-permission-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@src/services/security/field-permission-service")>();
  return {
    ...actual,
    getCollectionFields: mocks.getCollectionFields,
    hasGuardedFields: mocks.hasGuardedFields,
    assertWriteAllowed: mocks.assertWriteAllowed,
  };
});

vi.mock("@src/services/observability/metrics-service", () => ({
  metricsService: {
    incrementApiRequests: mocks.incrementApiRequests,
    incrementApiErrors: mocks.incrementApiErrors,
    recordApiCacheHit: mocks.recordApiCacheHit,
    recordApiCacheMiss: mocks.recordApiCacheMiss,
  },
}));

import { handleApiRequests } from "@src/hooks/handle-api-requests";
import { generateContentEtag } from "@src/services/cache/response-cache";
import { AppError } from "@utils/error-handling";
import { logger } from "@utils/logger";

interface ApiEventOptions {
  method?: string;
  user?: Record<string, unknown> | null;
  tenantId?: string | null;
  headers?: Record<string, string>;
  body?: string;
  localsExtra?: Record<string, unknown>;
}

const ADMIN_USER = { _id: "admin-1", role: "admin", isAdmin: true };
const EDITOR_USER = { _id: "editor-1", role: "editor", isAdmin: false };

function createApiEvent(pathAndQuery: string, options: ApiEventOptions = {}): RequestEvent {
  const url = new URL(pathAndQuery, "http://localhost");
  const method = options.method ?? "GET";
  const headers = new Headers(options.headers);
  const requestInit: RequestInit = { method, headers };
  if (options.body !== undefined && method !== "GET" && method !== "HEAD") {
    requestInit.body = options.body;
  }

  return {
    url,
    request: new Request(url.toString(), requestInit),
    cookies: {
      get: vi.fn(() => null),
      set: vi.fn(),
      delete: vi.fn(),
    },
    locals: {
      user: options.user === undefined ? ADMIN_USER : options.user,
      tenantId: options.tenantId === undefined ? "tenant-a" : options.tenantId,
      ...options.localsExtra,
    },
    params: {},
    route: { id: url.pathname },
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent;
}

async function flushMicrotasks(): Promise<void> {
  // Drain the hook's fire-and-forget background cache write; every await in
  // that chain is a resolved mock promise in these tests.
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("handleApiRequests — endpoint parsing & RBAC edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(undefined);
    mocks.cacheDelete.mockResolvedValue(true);
    mocks.cacheClearByPattern.mockResolvedValue(undefined);
    mocks.getCollectionEpoch.mockReturnValue(0);
    mocks.bumpCollectionEpoch.mockReturnValue(1);
    mocks.responseCacheInvalidateCollection.mockResolvedValue(undefined);
    mocks.tryCollectionNotModified.mockReturnValue(null);
    mocks.buildCompressionVariants.mockResolvedValue({});
    mocks.getCollectionFields.mockResolvedValue([]);
    mocks.hasGuardedFields.mockReturnValue(false);
    mocks.assertWriteAllowed.mockResolvedValue(undefined);
    vi.useFakeTimers();
  });

  afterEach(async () => {
    // Flush the 50ms pattern-clear debounce armed by the logout mutation test.
    await vi.advanceTimersByTimeAsync(55);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("extracts endpoint from /api/local/<endpoint> and /api/local/<endpoint>/<subpath>", async () => {
    const eventWithSub = createApiEvent("/api/local/collections/posts", { user: EDITOR_USER });
    const res1 = await handleApiRequests({
      event: eventWithSub,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(res1.status).toBe(200);

    // Editor cannot access /api/local/settings (admin-only, no trailing slash)
    const eventNoSub = createApiEvent("/api/local/settings", { user: EDITOR_USER });
    const res2 = await handleApiRequests({
      event: eventNoSub,
      resolve: vi.fn(),
    });
    expect(res2.status).toBe(403);
    expect(await res2.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  it("returns 400 INVALID_PATH for bare /api/ path (length < 6)", async () => {
    const event = createApiEvent("/api/", { user: ADMIN_USER });
    const res = await handleApiRequests({ event, resolve: vi.fn() });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_PATH" });
  });

  it("allows /api/user/logout for any authenticated user without checking api:user permission", async () => {
    const event = createApiEvent("/api/user/logout", {
      method: "POST",
      user: { _id: "guest-1", role: "viewer" },
    });
    const resolve = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    const res = await handleApiRequests({ event, resolve });
    expect(res.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("defaults missing user.role to guest and denies protected endpoints with 403", async () => {
    const event = createApiEvent("/api/collections/posts", {
      user: { _id: "roleless-1" },
    });
    const res = await handleApiRequests({ event, resolve: vi.fn() });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("Role guest denied"),
    });
  });
});

describe("handleApiRequests — GET caching, nocache, refresh, ETag 304, and background compression", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(undefined);
    mocks.cacheDelete.mockResolvedValue(true);
    mocks.cacheClearByPattern.mockResolvedValue(undefined);
    mocks.getCollectionEpoch.mockReturnValue(2);
    mocks.tryCollectionNotModified.mockReturnValue(null);
    mocks.buildCompressionVariants.mockResolvedValue({ gzip: Buffer.from("gz-bytes") });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles ?nocache=true without if-none-match by warming L1 from stashed apiBody and returning X-Cache: NOCACHE", async () => {
    const body = JSON.stringify({ items: [1, 2, 3] });
    const event = createApiEvent("/api/collections/posts?nocache=true", {
      localsExtra: { apiBody: body },
    });
    const res = await handleApiRequests({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache")).toBe("NOCACHE");
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
    expect(mocks.cacheGet).not.toHaveBeenCalled();
    expect(mocks.responseCacheSet).toHaveBeenCalledWith(
      expect.stringContaining("/api/collections/posts?nocache=true"),
      { body, etag: generateContentEtag(body) },
      300_000,
      "tenant-a",
    );
    await flushMicrotasks();
    expect(mocks.cacheSet).not.toHaveBeenCalled();
  });

  it("handles ?bypassCache=true with matching If-None-Match by returning 304 Not Modified", async () => {
    const body = JSON.stringify({ ok: true, items: ["a"] });
    const etag = generateContentEtag(body);
    const event = createApiEvent("/api/collections/posts?bypassCache=true", {
      headers: { "if-none-match": etag },
      localsExtra: { apiData: { ok: true, items: ["a"] } },
    });
    const res = await handleApiRequests({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    });

    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(etag);
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
    expect(await res.text()).toBe("");
  });

  it("handles ?refresh=true by bypassing cache reads, setting X-Cache: REFRESH, and pre-compressing >1 KiB list bodies", async () => {
    const largeData = {
      items: Array.from({ length: 40 }, (_, i) => ({ id: i, title: `Post ${i}` })),
    };
    const largeBody = JSON.stringify(largeData);
    expect(Buffer.byteLength(largeBody, "utf8")).toBeGreaterThan(1024);

    const event = createApiEvent("/api/collections/posts/list?refresh=true", {
      headers: { "accept-encoding": "gzip" },
    });
    const res = await handleApiRequests({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(largeBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache")).toBe("REFRESH");
    expect(res.headers.get("etag")).toBe(generateContentEtag(largeBody));
    expect(mocks.cacheGet).not.toHaveBeenCalled();
    expect(mocks.recordApiCacheMiss).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(mocks.buildCompressionVariants).toHaveBeenCalledWith(
      largeBody,
      Buffer.byteLength(largeBody, "utf8"),
      undefined,
      ["gzip"],
    );
    // L1 updated with compressed variants + L2 written with collection & gen
    expect(mocks.responseCacheSet).toHaveBeenCalledWith(
      expect.stringContaining("/api/collections/posts/list"),
      expect.objectContaining({
        body: largeBody,
        compressed: { gzip: Buffer.from("gz-bytes") },
      }),
      300_000,
      "tenant-a",
    );
    expect(mocks.cacheSet).toHaveBeenCalledWith(
      expect.stringContaining("/api/collections/posts/list"),
      expect.objectContaining({
        collection: "posts",
        gen: 2,
        body: largeBody,
        compressed: { gzip: Buffer.from("gz-bytes") },
      }),
      300,
      "tenant-a",
    );
  });

  it("skips compression for point-reads (/api/collections/<col>/<id>) and skips duplicate L1 write when __dispatcherTurboWrite is true", async () => {
    const largeBody = JSON.stringify({ _id: "doc-99", body: "x".repeat(1500) });
    const event = createApiEvent("/api/collections/posts/doc-99", {
      localsExtra: {
        __dispatcherTurboWrite: true,
        __apiData: { _id: "doc-99", body: "x".repeat(1500) },
      },
    });

    const res = await handleApiRequests({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(largeBody, {
          status: 200,
          headers: { "content-type": "application/json", etag: '"upstream-etag"' },
        }),
      ),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"upstream-etag"');
    expect(res.headers.get("X-Cache")).toBe("MISS");
    // Skipped duplicate initial L1 write because __dispatcherTurboWrite === true without ?tenantId=
    expect(mocks.responseCacheSet).not.toHaveBeenCalled();

    await flushMicrotasks();
    expect(mocks.buildCompressionVariants).not.toHaveBeenCalled();
    expect(mocks.cacheSet).toHaveBeenCalledWith(
      expect.stringContaining("/api/collections/posts/doc-99"),
      expect.objectContaining({
        collection: "posts",
        gen: 2,
        compressed: undefined,
      }),
      300,
      "tenant-a",
    );
  });

  it("writes L1 even with __dispatcherTurboWrite when ?tenantId= override is present", async () => {
    const body = JSON.stringify({ ok: true });
    const event = createApiEvent("/api/collections/posts?tenantId=tenant-b", {
      localsExtra: { __dispatcherTurboWrite: true, apiData: JSON.stringify({ ok: true }) },
    });

    const res = await handleApiRequests({
      event,
      resolve: vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    });

    expect(res.status).toBe(200);
    expect(mocks.responseCacheSet).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    // <= 1 KiB body skips background compression and L2 write
    expect(mocks.cacheSet).not.toHaveBeenCalled();
  });

  it("handles invalid JSON body gracefully and logs background compression errors without crashing", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    // Invalid JSON with application/json content-type
    const badJsonEvent = createApiEvent("/api/collections/posts");
    const badJsonRes = await handleApiRequests({
      event: badJsonEvent,
      resolve: vi.fn().mockResolvedValue(
        new Response("not-valid-json{", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    });
    expect(badJsonRes.status).toBe(200);
    expect(badJsonRes.headers.get("X-Cache")).toBe("MISS");
    expect(mocks.responseCacheSet).not.toHaveBeenCalled();

    // Background compression failure is caught and logged
    mocks.buildCompressionVariants.mockRejectedValueOnce(new Error("zstd exploded"));
    const largeBody = JSON.stringify({ items: "z".repeat(1500) });
    const bgFailEvent = createApiEvent("/api/collections/posts/search", {
      headers: { "accept-encoding": "gzip" },
    });
    const bgFailRes = await handleApiRequests({
      event: bgFailEvent,
      resolve: vi.fn().mockResolvedValue(
        new Response(largeBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    });
    expect(bgFailRes.status).toBe(200);
    await flushMicrotasks();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Background cache compression failed: zstd exploded"),
    );
  });

  it("swallows stale cache deletion errors and serves non-ok or non-JSON responses unmodified", async () => {
    mocks.getCollectionEpoch.mockReturnValue(5);
    mocks.cacheGet.mockResolvedValueOnce({
      data: { old: true },
      body: '{"old":true}',
      headers: { "content-type": "application/json" },
      collection: "posts",
      gen: 1,
    });
    mocks.cacheDelete.mockRejectedValueOnce(new Error("delete failed"));

    const staleEvent = createApiEvent("/api/collections/posts");
    const res = await handleApiRequests({
      event: staleEvent,
      resolve: vi.fn().mockResolvedValue(new Response("plain text", { status: 200 })),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("plain text");

    // Non-ok response returned untouched without recording cache miss
    mocks.recordApiCacheMiss.mockClear();
    const errRes = await handleApiRequests({
      event: createApiEvent("/api/collections/posts"),
      resolve: vi.fn().mockResolvedValue(new Response("not found", { status: 404 })),
    });
    expect(errRes.status).toBe(404);
    expect(mocks.recordApiCacheMiss).not.toHaveBeenCalled();
  });

  it("ignores staleness fence when cached entry belongs to a different collection", async () => {
    mocks.getCollectionEpoch.mockReturnValue(99);
    mocks.cacheGet.mockResolvedValueOnce({
      data: { ok: true },
      body: '{"ok":true}',
      headers: { "content-type": "application/json" },
      collection: "other-collection",
      gen: 1,
    });

    const event = createApiEvent("/api/collections/posts");
    const resolve = vi.fn();
    const res = await handleApiRequests({ event, resolve });
    expect(res.headers.get("X-Cache")).toBe("HIT");
    expect(resolve).not.toHaveBeenCalled();
    expect((event.locals as unknown as Record<string, unknown>).apiData).toEqual({ ok: true });
    expect((event.locals as unknown as Record<string, unknown>).apiBody).toBe('{"ok":true}');
  });
});

describe("handleApiRequests — request coalescing (stampede prevention)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(undefined);
    mocks.tryCollectionNotModified.mockReturnValue(null);
    mocks.buildCompressionVariants.mockResolvedValue({});
  });

  it("coalesces concurrent identical GETs so resolve runs once and waiters receive independent HIT responses", async () => {
    let releaseLeader!: (res: Response) => void;
    const leaderGate = new Promise<Response>((r) => {
      releaseLeader = r;
    });
    const resolve = vi.fn().mockImplementation(() => leaderGate);

    const eventA = createApiEvent("/api/collections/coalesced");
    const eventB = createApiEvent("/api/collections/coalesced");

    const pA = handleApiRequests({ event: eventA, resolve });
    // Let leader enter resolve() and register inflightApiGets entry
    await Promise.resolve();
    const pB = handleApiRequests({ event: eventB, resolve });

    const payload = JSON.stringify({ items: ["shared-1", "shared-2"] });
    releaseLeader(
      new Response(payload, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resA.status).toBe(200);
    expect(resA.headers.get("X-Cache")).toBe("MISS");
    expect(resB.status).toBe(200);
    expect(resB.headers.get("X-Cache")).toBe("HIT");
    expect(await resA.text()).toBe(payload);
    expect(await resB.text()).toBe(payload);
    expect(mocks.recordApiCacheHit).toHaveBeenCalledTimes(1);
    expect((eventB.locals as unknown as Record<string, unknown>).apiBody).toBe(payload);
  });

  it("lets coalescing waiters resolve independently when leader produces a non-cacheable response", async () => {
    let releaseLeader!: (res: Response) => void;
    const leaderGate = new Promise<Response>((r) => {
      releaseLeader = r;
    });
    const resolve = vi
      .fn()
      .mockImplementationOnce(() => leaderGate)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ retry: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const eventA = createApiEvent("/api/collections/non-cacheable");
    const eventB = createApiEvent("/api/collections/non-cacheable");

    const pA = handleApiRequests({ event: eventA, resolve });
    await Promise.resolve();
    const pB = handleApiRequests({ event: eventB, resolve });

    // Leader fails with 500 → releases null to waiter
    releaseLeader(new Response("upstream error", { status: 500 }));

    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resA.status).toBe(500);
    expect(resB.status).toBe(200);
    expect(await resB.json()).toEqual({ retry: true });
  });
});

let pendingDebounce = false;

describe("handleApiRequests — field-level write guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCollectionFields.mockResolvedValue([]);
    mocks.hasGuardedFields.mockReturnValue(false);
    mocks.assertWriteAllowed.mockResolvedValue(undefined);
    mocks.responseCacheInvalidateCollection.mockResolvedValue(undefined);
    mocks.cacheClearByPattern.mockResolvedValue(undefined);
    vi.useFakeTimers();
  });

  afterEach(async () => {
    // Flush the 50ms pattern-clear debounce these mutation tests arm while fake
    // timers are active so no real timer waits and module state stays clean.
    await vi.advanceTimersByTimeAsync(55);
    if (pendingDebounce) {
      expect(mocks.cacheClearByPattern).toHaveBeenCalled();
      pendingDebounce = false;
    }
    vi.useRealTimers();
  });

  it("enforces field-level write guard for non-admin creates on guarded collections and returns 403 on violation", async () => {
    const guardedFields = [{ label: "secret", writeRoles: ["admin"] }];
    mocks.getCollectionFields.mockResolvedValueOnce(guardedFields);
    mocks.hasGuardedFields.mockReturnValueOnce(true);
    mocks.assertWriteAllowed.mockRejectedValueOnce(
      new AppError("Field secret is restricted", 403, "FIELD_FORBIDDEN"),
    );

    const event = createApiEvent("/api/collections/posts/doc-1", {
      method: "POST",
      user: EDITOR_USER,
      body: JSON.stringify({ secret: "hack" }),
      headers: { "content-type": "application/json" },
    });
    const resolve = vi.fn();
    const res = await handleApiRequests({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FIELD_FORBIDDEN" });
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.incrementApiErrors).toHaveBeenCalledTimes(1);
    expect((event.locals as unknown as Record<string, unknown>).__parsedJsonBody).toEqual({
      secret: "hack",
    });
    expect(mocks.assertWriteAllowed).toHaveBeenCalledWith(
      guardedFields,
      { secret: "hack" },
      EDITOR_USER,
      { collectionName: "posts", entryId: "doc-1", tenantId: "tenant-a" },
    );
  });

  it("defers PATCH field enforcement to the SDK so an unchanged restricted field does not 403", async () => {
    const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const res = await handleApiRequests({
      event: createApiEvent("/api/collections/posts/doc-1", {
        method: "PATCH",
        user: EDITOR_USER,
        body: JSON.stringify({ secret: "unchanged" }),
        headers: { "content-type": "application/json" },
      }),
      resolve,
    });

    expect(res.status).toBe(200);
    expect(mocks.assertWriteAllowed).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalled();
    pendingDebounce = true;
  });

  it("handles invalid JSON body on guarded collection without crashing and skips guard for admin/system", async () => {
    const guardedFields = [{ label: "secret", writeRoles: ["admin"] }];
    mocks.getCollectionFields.mockResolvedValueOnce(guardedFields);
    mocks.hasGuardedFields.mockReturnValueOnce(true);

    const badBodyEvent = createApiEvent("/api/collections/posts/doc-1", {
      method: "POST",
      user: EDITOR_USER,
      body: "{bad-json",
    });
    const res = await handleApiRequests({
      event: badBodyEvent,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(res.status).toBe(200);
    expect(mocks.assertWriteAllowed).not.toHaveBeenCalled();

    // Admin skips field guard entirely
    mocks.getCollectionFields.mockClear();
    await handleApiRequests({
      event: createApiEvent("/api/collections/posts/doc-1", {
        method: "PATCH",
        user: ADMIN_USER,
        body: JSON.stringify({ secret: "ok" }),
      }),
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(mocks.getCollectionFields).not.toHaveBeenCalled();
    pendingDebounce = true;
  });
});

describe("handleApiRequests — mutation invalidation and debounced schedulePatternClear", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.getCollectionFields.mockResolvedValue([]);
    mocks.hasGuardedFields.mockReturnValue(false);
    mocks.responseCacheInvalidateCollection.mockResolvedValue(undefined);
    mocks.cacheClearByPattern.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("performs surgical L1 invalidation and schedules point-scoped L2 pattern clear for PATCH/PUT point writes", async () => {
    const event = createApiEvent("/api/collections/posts/entry-42", {
      method: "PATCH",
      tenantId: "tenant-a",
    });
    const res = await handleApiRequests({
      event,
      resolve: vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    });
    expect(res.status).toBe(200);
    expect(mocks.bumpCollectionEpoch).toHaveBeenCalledWith("posts", "tenant-a");
    expect(mocks.responseCacheInvalidateLocal).toHaveBeenCalledWith("posts", "tenant-a", {
      entryIds: ["entry-42"],
    });

    // Local point write queues into the SAME 50ms debounce batch
    const localEvent = createApiEvent("/api/local/collections/posts/entry-77", {
      method: "PUT",
      tenantId: null,
    });
    await handleApiRequests({
      event: localEvent,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });

    expect(mocks.cacheClearByPattern).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(55);

    expect(mocks.cacheClearByPattern).toHaveBeenCalledWith(
      "/api/collections/posts/entry-42*",
      "tenant-a",
    );
    expect(mocks.cacheClearByPattern).toHaveBeenCalledWith(
      "/api/local/collections/posts/entry-77*",
      undefined,
    );
  });

  it("performs collection-wide L1 + L2 invalidation for POST, DELETE, and bulk PATCH writes", async () => {
    const bulkEvent = createApiEvent("/api/collections/posts/bulk", {
      method: "PATCH",
      tenantId: "tenant-b",
    });
    await handleApiRequests({
      event: bulkEvent,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(mocks.responseCacheInvalidateLocal).toHaveBeenCalledWith("posts", "tenant-b", undefined);

    const deleteEvent = createApiEvent("/api/collections/articles/entry-9", {
      method: "DELETE",
      tenantId: "tenant-b",
    });
    await handleApiRequests({
      event: deleteEvent,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(mocks.responseCacheInvalidateLocal).toHaveBeenCalledWith(
      "articles",
      "tenant-b",
      undefined,
    );

    mocks.cacheClearByPattern.mockRejectedValueOnce(new Error("redis scan timeout"));
    await vi.advanceTimersByTimeAsync(55);
    expect(mocks.cacheClearByPattern).toHaveBeenCalledWith("/api/collections/posts*", "tenant-b");
    expect(mocks.cacheClearByPattern).toHaveBeenCalledWith(
      "/api/collections/articles*",
      "tenant-b",
    );
  });

  it("invalidates non-collection endpoints, skips GraphQL read queries, invalidates GraphQL mutations, and skips /warm-cache", async () => {
    // Non-collection mutation (/api/media/upload)
    mocks.responseCacheInvalidateCollection.mockRejectedValueOnce(new Error("l2 offline"));
    const mediaEvent = createApiEvent("/api/media/upload", {
      method: "POST",
      user: ADMIN_USER,
      tenantId: "tenant-c",
    });
    await handleApiRequests({
      event: mediaEvent,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(mocks.responseCacheInvalidateCollection).toHaveBeenCalledWith("media", "tenant-c", {
      debounceL2Ms: 75,
    });

    // GraphQL read query POST → NO invalidation
    mocks.responseCacheInvalidateCollection.mockClear();
    const gqlReadEvent = createApiEvent("/api/graphql", {
      method: "POST",
      localsExtra: { __graphqlParsedBody: { query: "query { posts { id } }" } },
    });
    await handleApiRequests({
      event: gqlReadEvent,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(mocks.responseCacheInvalidateCollection).not.toHaveBeenCalled();

    // GraphQL mutation POST → DOES invalidate
    const gqlMutEvent = createApiEvent("/api/graphql", {
      method: "POST",
      localsExtra: { __graphqlParsedBody: { query: "mutation { createPost { id } }" } },
    });
    await handleApiRequests({
      event: gqlMutEvent,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(mocks.responseCacheInvalidateCollection).toHaveBeenCalledWith("graphql", "tenant-a", {
      debounceL2Ms: 75,
    });

    // /warm-cache suffix → NO invalidation
    mocks.responseCacheInvalidateCollection.mockClear();
    await handleApiRequests({
      event: createApiEvent("/api/system/warm-cache", { method: "POST" }),
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });
    expect(mocks.responseCacheInvalidateCollection).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(55);
    expect(mocks.cacheClearByPattern).toHaveBeenCalledWith("/api/media*", "tenant-c");
    expect(mocks.cacheClearByPattern).toHaveBeenCalledWith("/api/graphql*", "tenant-a");
  });

  it("logs cache invalidation exceptions and still returns the successful mutation response", async () => {
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    mocks.bumpCollectionEpoch.mockImplementationOnce(() => {
      throw new Error("epoch storage broken");
    });

    const res = await handleApiRequests({
      event: createApiEvent("/api/collections/posts", { method: "POST" }),
      resolve: vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ id: "1" }), { status: 201 })),
    });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "1" });
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Cache invalidation failed: epoch storage broken"),
    );
  });

  it("catches unexpected resolve() errors via handleApiError and increments API error metrics", async () => {
    const res = await handleApiRequests({
      event: createApiEvent("/api/collections/posts", { method: "GET" }),
      resolve: vi.fn().mockRejectedValue(new Error("database crashed")),
    });

    expect(res.status).toBe(500);
    expect(mocks.incrementApiErrors).toHaveBeenCalledTimes(1);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.success).toBe(false);
  });
});

describe("handleApiRequests — one evaluation per per-request concern", () => {
  const REVIEWER_ROLE = {
    _id: "reviewer",
    name: "Reviewer",
    permissions: ["collections:read", "api:collections"],
    isAdmin: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheGetSync.mockReturnValue(null);
    mocks.cacheSet.mockResolvedValue(undefined);
    mocks.cacheDelete.mockResolvedValue(true);
    mocks.tryCollectionNotModified.mockReturnValue(null);
    mocks.buildCompressionVariants.mockResolvedValue({ gzip: Buffer.from("gz") });
    mocks.getCollectionFields.mockResolvedValue([]);
    mocks.hasGuardedFields.mockReturnValue(false);
    mocks.getCollectionEpoch.mockReturnValue(0);
  });

  // ── Item 1: exactly the encoding the caller negotiated ────────────────────
  it("builds only the negotiated compression variant", async () => {
    const body = JSON.stringify({
      items: Array.from({ length: 40 }, (_, i) => ({ id: i, title: `Post ${i}` })),
    });
    const size = Buffer.byteLength(body, "utf8");
    expect(size).toBeGreaterThan(1024);

    const run = async (acceptEncoding?: string) => {
      mocks.buildCompressionVariants.mockClear();
      const event = createApiEvent("/api/collections/posts/list?refresh=true", {
        headers: acceptEncoding ? { "accept-encoding": acceptEncoding } : {},
      });
      await handleApiRequests({
        event,
        resolve: vi.fn().mockResolvedValue(
          new Response(body, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      });
      await flushMicrotasks();
      return mocks.buildCompressionVariants;
    };

    expect(await run("gzip")).toHaveBeenCalledWith(body, size, undefined, ["gzip"]);
    expect(await run("br")).toHaveBeenCalledWith(body, size, undefined, ["br"]);
    // Identity clients negotiate nothing — no compressor runs at all.
    expect(await run()).not.toHaveBeenCalled();
  });

  // ── Item 2: L1 sync probe first, async read-through only on a miss ────────
  it("serves an L1 hit from getSync without awaiting cacheService.get", async () => {
    mocks.cacheGetSync.mockReturnValueOnce({
      data: { ok: true },
      body: '{"ok":true}',
      headers: { "content-type": "application/json" },
    });
    const resolve = vi.fn();
    const res = await handleApiRequests({
      event: createApiEvent("/api/collections/posts"),
      resolve,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache")).toBe("HIT");
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.cacheGet).not.toHaveBeenCalled();
  });

  it("awaits the async read-through when the sync probe misses", async () => {
    mocks.cacheGetSync.mockReturnValueOnce(null);
    mocks.cacheGet.mockResolvedValueOnce({
      data: { ok: true },
      body: '{"ok":true}',
      headers: { "content-type": "application/json" },
    });
    const resolve = vi.fn();
    const res = await handleApiRequests({
      event: createApiEvent("/api/collections/posts"),
      resolve,
    });

    expect(res.headers.get("X-Cache")).toBe("HIT");
    expect(mocks.cacheGet).toHaveBeenCalledWith(
      expect.stringContaining("/api/collections/posts"),
      "tenant-a",
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  // ── Item 3: the dispatcher's gate is evaluated once, in the hook ──────────
  it("records the endpoint decision for the dispatcher when the gate passes", async () => {
    const event = createApiEvent("/api/collections/posts", {
      localsExtra: {
        roles: [{ _id: "admin", name: "Admin", permissions: ["collections:write"], isAdmin: true }],
      },
    });
    const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const res = await handleApiRequests({ event, resolve });

    expect(res.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(
      (event.locals as unknown as { __endpointAuthorized?: boolean }).__endpointAuthorized,
    ).toBe(true);
  });

  it("leaves unmapped legacy namespaces to the dispatcher's own fail-closed gate", async () => {
    // `/api/local/*` is a legacy alias: the hook's coarse gate resolves it to
    // `collections`, but the dispatcher's map has no `local` namespace and must
    // keep denying it. The hook must therefore not pre-authorize the request.
    const event = createApiEvent("/api/local/collections/posts", {
      localsExtra: {
        roles: [{ _id: "admin", name: "Admin", permissions: [], isAdmin: true }],
      },
    });
    const res = await handleApiRequests({
      event,
      resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
    });

    expect(res.status).toBe(200);
    expect(
      (event.locals as unknown as { __endpointAuthorized?: boolean }).__endpointAuthorized,
    ).toBeUndefined();
  });

  it("applies the dispatcher's granular gate: a reviewer may not write collections", async () => {
    // `api:collections` lets the reviewer past the coarse role gate; only
    // `collections:write` (the dispatcher's gate) stops the write. Skipping
    // that gate instead of evaluating it here would be a privilege escalation.
    const event = createApiEvent("/api/collections/posts", {
      method: "POST",
      user: { _id: "rev-1", role: "reviewer", isAdmin: false },
      localsExtra: { roles: [REVIEWER_ROLE] },
    });
    const resolve = vi.fn();
    const res = await handleApiRequests({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
    expect(resolve).not.toHaveBeenCalled();
    expect(
      (event.locals as unknown as { __endpointAuthorized?: boolean }).__endpointAuthorized,
    ).toBeUndefined();
  });

  it("defers JSON.parse on GET responses: zero calls for nocache/anonymous, exactly once when cached", async () => {
    const payload = JSON.stringify({ items: ["a".repeat(1200)] });
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      // 1. nocache=true -> must not parse responseBody
      const nocacheEvent = createApiEvent("/api/collections/posts?nocache=true");
      const nocacheRes = await handleApiRequests({
        event: nocacheEvent,
        resolve: vi.fn().mockResolvedValue(
          new Response(payload, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      });
      expect(nocacheRes.status).toBe(200);
      expect(nocacheRes.headers.get("X-Cache")).toBe("NOCACHE");
      expect(parseSpy).not.toHaveBeenCalled();

      // 2. anonymous public GET + principal without _id -> must not parse responseBody
      const anonEvent = createApiEvent("/api/system/health", { user: null });
      const anonRes = await handleApiRequests({
        event: anonEvent,
        resolve: vi.fn().mockResolvedValue(
          new Response(payload, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      });
      expect(anonRes.status).toBe(200);
      expect(parseSpy).not.toHaveBeenCalled();

      const idlessEvent = createApiEvent("/api/collections/posts", {
        user: { role: "admin", isAdmin: true },
      });
      const idlessRes = await handleApiRequests({
        event: idlessEvent,
        resolve: vi.fn().mockResolvedValue(
          new Response(payload, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      });
      expect(idlessRes.status).toBe(200);
      expect(parseSpy).not.toHaveBeenCalled();

      // 3. cacheable authenticated GET (>1 KiB so background L2 cacheEntry also reads getResponseData()) -> parsed once
      const cachedEvent = createApiEvent("/api/collections/posts/list");
      const cachedRes = await handleApiRequests({
        event: cachedEvent,
        resolve: vi.fn().mockResolvedValue(
          new Response(payload, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      });
      expect(cachedRes.status).toBe(200);
      expect(cachedRes.headers.get("X-Cache")).toBe("MISS");
      await flushMicrotasks();
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });
});
