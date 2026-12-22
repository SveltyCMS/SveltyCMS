/**
 * @file tests/unit/hooks/api-requests.test.ts
 * @description Tests for handleApiRequests middleware.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleApiRequests, serveCachedEntry } from "@src/hooks/handle-api-requests";
import type { RequestEvent } from "@sveltejs/kit";

// Mock dependencies
vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    auth: { validateSession: vi.fn() },
    collection: { getModel: vi.fn() },
  },
  getDb: vi.fn().mockReturnValue({
    auth: { validateSession: vi.fn() },
    collection: { getModel: vi.fn() },
  }),
  isDbConnected: vi.fn().mockReturnValue(true),
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("$app/environment", () => ({
  browser: false,
  dev: true,
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: vi.fn(),
    getSync: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    clearByPattern: vi.fn(),
    clearByTags: vi.fn(),
    getCollectionEpoch: vi.fn(() => 0),
    bumpCollectionEpoch: vi.fn(() => 1),
  },
  getSessionCacheTTL: vi.fn(() => 3600),
  getUserPermCacheTTL: vi.fn(() => 60),
  getApiCacheTTL: vi.fn(() => 300),
}));

const etagMocks = vi.hoisted(() => ({
  tryCollectionNotModified: vi.fn(),
}));

vi.mock("@src/services/cache/collection-etag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/cache/collection-etag")>();
  return {
    ...actual,
    tryCollectionNotModified: etagMocks.tryCollectionNotModified,
  };
});

import { cacheService } from "@src/databases/cache/cache-service";
import { responseCache } from "@src/services/cache/response-cache";
import { createMockEvent } from "./test-utils";

beforeEach(() => {
  etagMocks.tryCollectionNotModified.mockReset().mockReturnValue(null);
  vi.mocked(cacheService.get).mockReset();
  vi.mocked(cacheService.set).mockReset();
  vi.mocked(cacheService.delete).mockReset();
  vi.mocked(cacheService.clearByPattern).mockReset();
  vi.mocked(cacheService.getCollectionEpoch).mockReset().mockReturnValue(0);
  vi.mocked(cacheService.bumpCollectionEpoch).mockReset().mockReturnValue(1);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("API Requests Hook Unit Tests", () => {
  it("should pass through non-api routes", async () => {
    const event = createMockEvent("/admin");
    const resolve = vi.fn().mockResolvedValue(new Response("ok"));

    const response = await handleApiRequests({ event, resolve } as any);
    expect(resolve).toHaveBeenCalled();
    const text = await response.text();
    expect(text).toBe("ok");
  });

  it("passes through public API routes (health)", async () => {
    const event = createMockEvent("/api/system/health");
    const resolve = vi.fn().mockResolvedValue(new Response("healthy"));

    const response = await handleApiRequests({ event, resolve } as any);
    expect(resolve).toHaveBeenCalled();
    const text = await response.text();
    expect(text).toBe("healthy");
  });

  it("passes through login API routes", async () => {
    const event = createMockEvent("/api/auth/login", { method: "POST" });
    const resolve = vi.fn().mockResolvedValue(new Response("logged in"));

    const response = await handleApiRequests({ event, resolve } as any);
    expect(resolve).toHaveBeenCalled();
    const text = await response.text();
    expect(text).toBe("logged in");
  });

  it("passes through public setup routes", async () => {
    const event = createMockEvent("/api/setup", { method: "POST" });
    const resolve = vi.fn().mockResolvedValue(new Response("setup"));

    const response = await handleApiRequests({ event, resolve } as any);
    expect(resolve).toHaveBeenCalled();
    const text = await response.text();
    expect(text).toBe("setup");
  });
});

describe("serveCachedEntry content-length (compression size-gate contract)", () => {
  /**
   * 🚀 Regression guard: `handleCompression` size-gates on `content-length`.
   * The cached entry carries the ORIGINAL body's length, so the served response
   * must declare the length of the body it actually sends — dropping the header
   * instead (the previous behaviour) made every cache hit "unknown size", which
   * skips the <1 KiB skip-gate AND the buffered sync tier and lands the response
   * in the streaming tier: a fresh zlib/zstd transform per request.
   */
  const request = () => new Request("http://localhost/api/system/version");

  it("declares the byte length of the re-serialized body, not the cached value", async () => {
    const cached = {
      data: { success: true, data: { version: "1.0.0" } },
      headers: { "content-type": "application/json", "content-length": "99999" },
    };
    const res = serveCachedEntry(cached, request());
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(body, "utf8")));
    expect(res.headers.get("content-length")).not.toBe("99999");
  });

  it("keeps content-length out of the 304 branch (no body is sent)", () => {
    const res = serveCachedEntry(
      { headers: { etag: '"abc"' } },
      new Request("http://localhost/api/system/version", {
        headers: { "if-none-match": '"abc"' },
      }),
    );
    expect(res.status).toBe(304);
    expect(res.headers.get("content-length")).toBeNull();
  });
});

describe("serveCachedEntry conditional and compression branches", () => {
  const req = (headers: Record<string, string>) =>
    new Request("http://localhost/api/x", { headers });

  it("matches a comma-separated if-none-match list for a 304", () => {
    const res = serveCachedEntry(
      { headers: { etag: '"abc"' } },
      req({ "if-none-match": '"def", "abc"' }),
    );
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe('"abc"');
  });

  it("reads an ETag header key case-insensitively", () => {
    const res = serveCachedEntry({ headers: { ETag: '"abc"' } }, req({ "if-none-match": '"abc"' }));
    expect(res.status).toBe(304);
  });

  it("serves a smaller pre-compressed variant", async () => {
    const cached = {
      body: "x".repeat(100),
      compressed: { gzip: "tiny" },
      headers: { "content-type": "application/json" },
    };
    const res = serveCachedEntry(cached, req({ "accept-encoding": "gzip" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("x-cache")).toBe("HIT");
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe("tiny");
  });

  it("refuses a compressed variant that is larger than the original", async () => {
    const cached = {
      body: "abcd",
      compressed: { gzip: "this-is-much-larger-than-four-bytes" },
      headers: { "content-type": "application/json" },
    };
    const res = serveCachedEntry(cached, req({ "accept-encoding": "gzip" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toBe("abcd");
  });

  it("uses the buffer length as the original size for negotiation", () => {
    const cached = {
      buffer: Buffer.alloc(100),
      compressed: { gzip: "tiny" },
      headers: { "content-type": "application/json" },
    };
    const res = serveCachedEntry(cached, req({ "accept-encoding": "gzip" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("x-original-size")).toBe("100");
  });

  it("serves a pre-compressed entry even when originalSize is 0", () => {
    const res = serveCachedEntry(
      {
        compressed: { gzip: Buffer.from("gz-only") },
        headers: { "content-type": "application/json" },
      },
      new Request("http://localhost/api/system/info", {
        headers: { "accept-encoding": "gzip" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("X-Cache")).toBe("HIT");
  });

  it("omits content-length for a bodyless entry", () => {
    const res = serveCachedEntry(
      { data: undefined, headers: { "content-type": "application/json" } },
      req({}),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeNull();
  });
});

describe("handleApiRequests middleware paths", () => {
  const admin = { _id: "u-admin", role: "admin", isAdmin: true };

  it("short-circuits when locals.__testBypass is set", async () => {
    const event = createMockEvent("/api/collections/Articles", { method: "GET", user: admin });
    (event.locals as unknown as Record<string, unknown>).__testBypass = true;
    const resolve = vi.fn().mockResolvedValue(new Response("bypassed"));
    const res = await handleApiRequests({ event, resolve });
    expect(resolve).toHaveBeenCalledWith(event);
    expect(await res.text()).toBe("bypassed");
  });

  it("returns 401 when no user is authenticated", async () => {
    const event = createMockEvent("/api/collections/Articles", { method: "GET" });
    const res = await handleApiRequests({ event, resolve: vi.fn() });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("returns 400 for an invalid api path", async () => {
    const event = createMockEvent("/api//", { method: "GET", user: admin });
    const res = await handleApiRequests({ event, resolve: vi.fn() });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_PATH" });
  });

  it("returns 403 when the role lacks endpoint permission", async () => {
    const event = createMockEvent("/api/collections/Articles", {
      method: "GET",
      user: { _id: "u-viewer", role: "viewer" },
    });
    const res = await handleApiRequests({ event, resolve: vi.fn() });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  it("admits an anonymous published collection read", async () => {
    const event = createMockEvent("/api/collections/pages?limit=3", {
      method: "GET",
      user: { _id: "anon-1", role: "guest", isAnonymous: true },
    });
    const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const res = await handleApiRequests({ event, resolve });
    expect(res.status).toBe(200);
    expect(resolve).toHaveBeenCalledWith(event);
  });

  it("still denies anonymous writes", async () => {
    const event = createMockEvent("/api/collections/pages", {
      method: "POST",
      user: { _id: "anon-1", role: "guest", isAnonymous: true },
    });
    const res = await handleApiRequests({ event, resolve: vi.fn() });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("still denies anonymous draft/preview collection reads", async () => {
    for (const pathname of [
      "/api/collections/pages?limit=3&publicationFilter=all",
      "/api/collections/pages?limit=3&draft=true",
      "/api/collections/pages?limit=3&status=draft",
      "/api/collections/pages?limit=3&asOf=2026-01-01",
      "/api/collections/pages/entry-1/revisions",
      "/api/collections/pages/export",
    ]) {
      const event = createMockEvent(pathname, {
        method: "GET",
        user: { _id: "anon-1", role: "guest", isAnonymous: true },
      });
      const resolve = vi.fn();
      const res = await handleApiRequests({ event, resolve });
      expect(res.status, pathname).toBe(401);
      expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
      expect(resolve, pathname).not.toHaveBeenCalled();
    }
  });

  it("admits an anonymous GraphQL read operation but not mutations or unpublished scopes", async () => {
    const readEvent = createMockEvent("/api/graphql", {
      method: "GET",
      user: { _id: "anon-1", role: "guest", isAnonymous: true },
    });
    readEvent.url.searchParams.set("query", "query { pages { id } }");
    const readResolve = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const readRes = await handleApiRequests({ event: readEvent, resolve: readResolve });
    expect(readRes.status).toBe(200);
    expect(readResolve).toHaveBeenCalledWith(readEvent);

    for (const query of ['mutation { pages { delete(id: "1") } }', ""]) {
      const event = createMockEvent("/api/graphql", {
        method: "POST",
        user: { _id: "anon-1", role: "guest", isAnonymous: true },
      });
      event.locals.__graphqlParsedBody = { query };
      const res = await handleApiRequests({ event, resolve: vi.fn() });
      expect(res.status, query).toBe(401);
      expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
    }

    const draftEvent = createMockEvent("/api/graphql", {
      method: "POST",
      user: { _id: "anon-1", role: "guest", isAnonymous: true },
      headers: { "x-publication-filter": "draft" },
    });
    draftEvent.locals.__graphqlParsedBody = {
      query: "query { pages { id } }",
    };
    const draftRes = await handleApiRequests({ event: draftEvent, resolve: vi.fn() });
    expect(draftRes.status).toBe(401);
  });

  it("classifies anonymous GraphQL by the selected operation and rejects write-bearing documents", async () => {
    const anon = { _id: "anon-1", role: "guest", isAnonymous: true };
    const multiOperation = `
      query ReadPages { pages { id } }
      mutation DeletePage { deletePage(id: "1") }
    `;

    // operationName selects the mutation: write → 401.
    const mutationEvent = createMockEvent("/api/graphql", { method: "POST", user: anon });
    mutationEvent.locals.__graphqlParsedBody = {
      query: multiOperation,
      operationName: "DeletePage",
    };
    const mutationRes = await handleApiRequests({ event: mutationEvent, resolve: vi.fn() });
    expect(mutationRes.status).toBe(401);
    expect(await mutationRes.json()).toMatchObject({ code: "UNAUTHORIZED" });

    // Even when operationName selects the query, anonymous callers may not send a
    // document that defines a mutation or subscription anywhere.
    const mixedEvent = createMockEvent("/api/graphql", { method: "POST", user: anon });
    mixedEvent.locals.__graphqlParsedBody = {
      query: multiOperation,
      operationName: "ReadPages",
    };
    const mixedRes = await handleApiRequests({ event: mixedEvent, resolve: vi.fn() });
    expect(mixedRes.status).toBe(401);

    // Multiple operations without operationName are ambiguous and fail closed.
    const ambiguousEvent = createMockEvent("/api/graphql", { method: "POST", user: anon });
    ambiguousEvent.locals.__graphqlParsedBody = { query: multiOperation };
    const ambiguousRes = await handleApiRequests({ event: ambiguousEvent, resolve: vi.fn() });
    expect(ambiguousRes.status).toBe(401);

    // A single query operation selected by operationName is admitted.
    const queryEvent = createMockEvent("/api/graphql", { method: "POST", user: anon });
    queryEvent.locals.__graphqlParsedBody = {
      query: "query ReadPages { pages { id } }",
      operationName: "ReadPages",
    };
    const queryResolve = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const queryRes = await handleApiRequests({ event: queryEvent, resolve: queryResolve });
    expect(queryRes.status).toBe(200);
    expect(queryResolve).toHaveBeenCalledWith(queryEvent);
  });

  it("rejects unknown query parameters on anonymous collection reads", async () => {
    const anon = { _id: "anon-1", role: "guest", isAnonymous: true };
    for (const search of ["raw=true", "includeFields=true", "refresh=true", "permanent=true"]) {
      const event = createMockEvent(`/api/collections/pages?${search}`, {
        method: "GET",
        user: anon,
      });
      const resolve = vi.fn();
      const res = await handleApiRequests({ event, resolve });
      expect(res.status, search).toBe(401);
      expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
      expect(resolve, search).not.toHaveBeenCalled();
    }

    const allowedEvent = createMockEvent(
      "/api/collections/pages?limit=10&page=2&sortField=title&sortDirection=asc&locale=de&filter[published]=true",
      { method: "GET", user: anon },
    );
    const allowedResolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const allowedRes = await handleApiRequests({ event: allowedEvent, resolve: allowedResolve });
    expect(allowedRes.status).toBe(200);
    expect(allowedResolve).toHaveBeenCalledWith(allowedEvent);
  });

  it("serves a cached GET response without resolving", async () => {
    const event = createMockEvent("/api/collections/Articles", { method: "GET", user: admin });
    vi.mocked(cacheService.get).mockResolvedValue({
      data: { items: [] },
      body: '{"success":true,"data":{"items":[]}}',
      headers: { "content-type": "application/json" },
    } as never);
    const resolve = vi.fn();
    const res = await handleApiRequests({ event, resolve });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-cache")).toBe("HIT");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("keeps a cached GET whose collection generation is still current", async () => {
    const event = createMockEvent("/api/collections/Articles", { method: "GET", user: admin });
    vi.mocked(cacheService.getCollectionEpoch).mockReturnValue(3);
    vi.mocked(cacheService.get).mockResolvedValue({
      data: { items: [] },
      body: '{"success":true,"data":{"items":[]}}',
      headers: { "content-type": "application/json" },
      collection: "Articles",
      gen: 3,
    } as never);
    const resolve = vi.fn();
    const res = await handleApiRequests({ event, resolve });
    expect(res.headers.get("x-cache")).toBe("HIT");
    expect(resolve).not.toHaveBeenCalled();
    expect(cacheService.delete).not.toHaveBeenCalled();
  });

  it("treats a cached GET from a superseded collection generation as a miss (50 ms flush race)", async () => {
    // A list GET that wins the debounced `schedulePatternClear` race used to
    // serve the pre-write body. The entry's write-time epoch is compared with
    // the live one BEFORE the flusher runs, and the stale L1 copy is deleted
    // synchronously so the dispatcher's getSync probe cannot serve it either.
    const event = createMockEvent("/api/collections/Articles", { method: "GET", user: admin });
    vi.mocked(cacheService.getCollectionEpoch).mockReturnValue(4);
    vi.mocked(cacheService.get).mockResolvedValue({
      data: { items: ["pre-write"] },
      body: '{"success":true,"data":{"items":["pre-write"]}}',
      headers: { "content-type": "application/json" },
      collection: "Articles",
      gen: 3,
    } as never);
    const resolve = vi.fn().mockResolvedValue(new Response("fresh", { status: 200 }));

    const res = await handleApiRequests({ event, resolve });

    expect(resolve).toHaveBeenCalledWith(event);
    expect(res.headers.get("x-cache")).not.toBe("HIT");
    expect(cacheService.delete).toHaveBeenCalledWith(
      expect.stringContaining("/api/collections/Articles"),
      event.locals.tenantId,
    );
  });

  it("falls through to resolve when the cache read fails", async () => {
    const event = createMockEvent("/api/collections/Articles", { method: "GET", user: admin });
    vi.mocked(cacheService.get).mockRejectedValue(new Error("redis down"));
    const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const res = await handleApiRequests({ event, resolve });
    expect(resolve).toHaveBeenCalledWith(event);
    expect(res.status).toBe(200);
  });

  it("labels a graphql GET as a cache bypass", async () => {
    const event = createMockEvent("/api/graphql", { method: "GET", user: admin });
    const resolve = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await handleApiRequests({ event, resolve });
    expect(res.headers.get("x-cache")).toBe("BYPASS");
  });

  it("returns a collection-level 304 without resolving", async () => {
    const event = createMockEvent("/api/collections/Articles", { method: "GET", user: admin });
    etagMocks.tryCollectionNotModified.mockReturnValue(
      new Response(null, { status: 304, headers: { "x-cache": "COL-304" } }),
    );
    const resolve = vi.fn();
    const res = await handleApiRequests({ event, resolve });
    expect(res.status).toBe(304);
    expect(res.headers.get("x-cache")).toBe("COL-304");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("allows reviewer self-profile writes while denying reviewer user-directory writes and anonymous callers", async () => {
    const reviewer = { _id: "u-rev", role: "reviewer" };
    const resolve = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const selfSave = createMockEvent("/api/user/update-user-attributes", {
      method: "PUT",
      user: reviewer,
    });
    const saveRes = await handleApiRequests({ event: selfSave, resolve });
    expect(saveRes.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);

    const dirCreate = createMockEvent("/api/user/create-user", {
      method: "POST",
      user: reviewer,
    });
    const createRes = await handleApiRequests({ event: dirCreate, resolve });
    expect(createRes.status).toBe(403);

    const anonSave = createMockEvent("/api/user/update-user-attributes", {
      method: "PUT",
      user: { _id: "anon-1", role: "guest", isAnonymous: true },
    });
    const anonRes = await handleApiRequests({ event: anonSave, resolve });
    expect(anonRes.status).toBe(401);
  });

  it("does not warm responseCache for GET /api/workflows?entryId=... (dynamic workflow state)", async () => {
    const setSpy = vi.spyOn(responseCache, "set");
    const event = createMockEvent("/api/workflows?entryId=entry-1", {
      method: "GET",
      user: admin,
    });
    const body = JSON.stringify({ state: "draft", transitions: ["review"] });
    const resolve = vi.fn().mockImplementation(async (ev: RequestEvent) => {
      ev.locals.apiBody = body;
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await handleApiRequests({ event, resolve });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-cache")).toBe("NOCACHE");
    expect(setSpy).not.toHaveBeenCalled();
    setSpy.mockRestore();
  });

  it("declares getPipeline and pipeline caches before overallState.subscribe in hooks.server.ts (no boot TDZ)", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(process.cwd(), "src", "hooks.server.ts"), "utf8");
    const subscribeIdx = src.indexOf("const unsubscribe = overallState.subscribe(");
    const cacheDeclIdx = src.indexOf("let cachedPipelineReady");
    const getPipelineDeclIdx = src.indexOf("async function getPipeline");

    expect(subscribeIdx).toBeGreaterThan(-1);
    expect(cacheDeclIdx).toBeGreaterThan(-1);
    expect(getPipelineDeclIdx).toBeGreaterThan(-1);
    expect(cacheDeclIdx).toBeLessThan(subscribeIdx);
    expect(getPipelineDeclIdx).toBeLessThan(subscribeIdx);
  });
});
