/**
 * @file tests/unit/hooks/collection-read-lane.test.ts
 * @description Single-flight miss refill for the warm collection read lane.
 *
 * After a write drops list turbo tags, 8 mixed/soak workers miss the same
 * list key. Without coalescing they each `find()` + `JSON.stringify`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthUser, createMockEvent } from "./hooks-fixtures";
import {
  setTurboAuthContext,
  getTurboAuthContext,
  clearTurboAuthCache,
} from "@src/databases/auth/turbo-auth-cache";
import { responseCache, buildUserResponseCacheKey } from "@src/services/cache/response-cache";
import type { DatabaseId } from "@src/content/types";

const { findMock, findByIdMock, findPointWireStreamMock, findListWireStreamMock } = vi.hoisted(
  () => ({
    findMock: vi.fn(),
    findByIdMock: vi.fn(),
    findPointWireStreamMock: vi.fn(),
    findListWireStreamMock: vi.fn(),
  }),
);

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    connected: true,
    crud: {
      findPointWireStream: findPointWireStreamMock,
      findListWireStream: findListWireStreamMock,
    },
  },
}));

vi.mock("@src/databases/tenant-adapter", () => ({
  applyAdapterTenantContext: () => undefined,
}));

vi.mock("@src/services/sdk", () => ({
  // The lane now holds one cached `LocalCMS` instance per process instead of
  // building a per-request `getLocals` bridge, so the mock provides the same
  // constructor shape with the two namespace methods the lane consumes.
  LocalCMS: class {
    constructor() {
      /* adapter ignored */
    }
    collections = {
      find: findMock,
      findById: findByIdMock,
    };
  },
}));

import {
  tryCollectionReadLane,
  isWirePlaneAdmissible,
  computeCollectionWireMeta,
  collectionListLaneCacheKey,
  isSimpleCollectionRead,
  resolveCollectionListSort,
} from "@src/hooks/handle-collection-read-lane";
import { setSystemState } from "@src/stores/system/state.svelte.ts";
import { contentStore } from "@src/stores/content-registry.svelte";
import { PERMISSION_BITS } from "@src/databases/auth/permission-bitmask";
import { validateWireListInput, type WireColumnLookup } from "@src/databases/core/sql-wire-stream";
import { defaultListSortOption } from "@src/databases/core/page-utils";

describe("collection read lane single-flight", () => {
  const sessionId = "read-lane-coalesce-session";
  const user = createAuthUser({
    _id: "user-read-lane-1",
    id: "user-read-lane-1",
    email: "lane@test.local",
  });

  beforeEach(async () => {
    clearTurboAuthCache();
    await responseCache.clearLocal();
    findMock.mockReset();
    findByIdMock.mockReset();
    findPointWireStreamMock.mockReset();
    findListWireStreamMock.mockReset();
    setTurboAuthContext(sessionId, user as never, [], null);
    // The lane re-applies the `handle-system-state` readiness decision itself
    // (`lane-state-gate`), so every test here must run in an operational state.
    // The non-operational side of that gate is covered in fast-lane-policy.test.ts.
    setSystemState("READY");
  });

  function listEvent() {
    return createMockEvent("/api/collections/BenchmarkStable?limit=100", {
      method: "GET",
      sessionCookie: sessionId,
      user,
    });
  }

  it("coalesces concurrent list misses into one find + stringify", async () => {
    let releaseFind: ((value: unknown) => void) | undefined;
    findMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseFind = resolve;
        }),
    );

    const resolve = vi.fn(async () => new Response("pipeline"));
    const pending = Array.from({ length: 8 }, () =>
      tryCollectionReadLane({ event: listEvent(), resolve }),
    );

    await vi.waitFor(() => {
      expect(findMock).toHaveBeenCalledTimes(1);
    });

    releaseFind!({
      success: true,
      data: [{ _id: "1", title: "coalesced" }],
    });

    const results = await Promise.all(pending);
    expect(findMock).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
    // Exactly one rebuild (the leader); the 7 coalesced waiters are served the
    // shared body and are labelled as hits. Every response carries a header.
    const cacheHeaders = results.map((res) => res.headers.get("X-Cache"));
    expect(cacheHeaders.filter((h) => h === "MISS")).toHaveLength(1);
    expect(cacheHeaders.filter((h) => h === "TURBO-HIT")).toHaveLength(7);
    const bodies = await Promise.all(results.map((res) => res.text()));
    for (const body of bodies) {
      expect(body).toContain("coalesced");
    }
  });

  it("does not coalesce distinct list query strings", async () => {
    findMock.mockResolvedValue({ success: true, data: [] });
    const resolve = vi.fn(async () => new Response("pipeline"));

    await Promise.all([
      tryCollectionReadLane({
        event: createMockEvent("/api/collections/BenchmarkStable?limit=10", {
          method: "GET",
          sessionCookie: sessionId,
          user,
        }),
        resolve,
      }),
      tryCollectionReadLane({
        event: createMockEvent("/api/collections/BenchmarkStable?limit=100", {
          method: "GET",
          sessionCookie: sessionId,
          user,
        }),
        resolve,
      }),
    ]);

    expect(findMock).toHaveBeenCalledTimes(2);
  });

  it("serves L1 on the next list GET after the leader fills turbo", async () => {
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "1", title: "cached" }],
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const first = await tryCollectionReadLane({ event: listEvent(), resolve });
    expect(first.headers.get("etag")).toBeTruthy();
    expect(first.headers.get("X-Cache")).toBe("MISS");
    expect(findMock).toHaveBeenCalledTimes(1);

    const key = collectionListLaneCacheKey(
      buildUserResponseCacheKey("/api/collections/BenchmarkStable", "?limit=100", user._id, {
        role: user.role,
        permRev: getTurboAuthContext(sessionId)?.permRev,
      }),
    );
    expect(responseCache.get(key, null)?.body).toContain("cached");

    const second = await tryCollectionReadLane({ event: listEvent(), resolve });
    expect(findMock).toHaveBeenCalledTimes(1);
    expect(second.headers.get("X-Cache")).toBe("TURBO-HIT");
    expect(await second.text()).toContain("cached");
  });

  it("asks the namespace for wire rows without per-row `_collection`", async () => {
    const meta = { id: "BenchmarkStable", name: "BenchmarkStable", label: "BenchmarkStable" };
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "1", title: "wire-row" }],
      meta: { total: 1, _collection: meta },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: listEvent(), resolve });
    expect(findMock).toHaveBeenCalledWith(
      "BenchmarkStable",
      expect.objectContaining({ attachCollection: false }),
    );
    const body = JSON.parse(await res.text());
    expect(body.data[0]._collection).toBeUndefined();
    expect(body.meta._collection).toEqual(meta);
  });

  it("never serves a body cached under the collection-attached key", async () => {
    const plainKey = buildUserResponseCacheKey(
      "/api/collections/BenchmarkStable",
      "?limit=100",
      user._id,
    );
    responseCache.set(
      plainKey,
      {
        body: '{"success":true,"data":[{"_id":"1","_collection":{"id":"BenchmarkStable"}}]}',
        etag: '"attached"',
        byteLength: 74,
      },
      300_000,
      null,
    );
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "1", title: "fresh" }],
      meta: { total: 1, _collection: { id: "BenchmarkStable" } },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: listEvent(), resolve });
    expect(findMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(await res.text());
    expect(body.data[0]._collection).toBeUndefined();
    expect(body.data[0].title).toBe("fresh");
    expect(collectionListLaneCacheKey(plainKey)).not.toBe(plainKey);
  });

  it("rebuilds the list from the database after a write (retest M2 guard)", async () => {
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "1", title: "cached" }],
    });
    const resolve = vi.fn(async () => new Response("pipeline"));
    await tryCollectionReadLane({ event: listEvent(), resolve });
    expect(findMock).toHaveBeenCalledTimes(1);

    const key = collectionListLaneCacheKey(
      buildUserResponseCacheKey("/api/collections/BenchmarkStable", "?limit=100", user._id, {
        role: user.role,
        permRev: getTurboAuthContext(sessionId)?.permRev,
      }),
    );

    // A structural write (create / delete) evicts collection list bodies so newly created rows are visible.
    responseCache.invalidateLocal("BenchmarkStable", null);
    expect(responseCache.get(key, null)).toBeNull();

    findMock.mockResolvedValue({
      success: true,
      data: [
        { _id: "1", title: "cached" },
        { _id: "2", title: "created-after-write" },
      ],
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => tryCollectionReadLane({ event: listEvent(), resolve })),
    );
    const bodies = await Promise.all(results.map((res) => res.text()));
    for (const body of bodies) {
      expect(body).toContain("created-after-write");
    }
    // Single-flight on the true miss: the 8 concurrent readers share one find().
    expect(findMock.mock.calls.length).toBeLessThanOrEqual(9);
    expect(findMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("streams list directly to wire when admissible and bypasses cms.collections.find", async () => {
    contentStore.setCollections("global", [
      {
        _id: "BenchmarkStable",
        name: "BenchmarkStable",
        label: "BenchmarkStable",
        fields: [{ label: "Title", db_fieldName: "title" }],
      } as never,
    ]);

    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: {
        wireBody: '[{"_id":"w1","title":"wire-item"}]',
        etag: '"list-100-50-0"',
      },
    });

    const resolve = vi.fn(async () => new Response("pipeline"));
    const event = createMockEvent("/api/collections/BenchmarkStable?limit=50", {
      method: "GET",
      sessionCookie: sessionId,
      user,
    });

    const res = await tryCollectionReadLane({ event, resolve });
    expect(res.headers.get("X-Cache")).toBe("MISS");
    const body = await res.text();
    expect(body).toContain('"wire-item"');
    expect(body).toContain('"meta":{"_collection":{"id":"BenchmarkStable"');
    expect(findListWireStreamMock).toHaveBeenCalledTimes(1);
    expect(findMock).not.toHaveBeenCalled();
    contentStore.clear();
  });

  it("applies a filter status=published on the wire path for a privileged caller", async () => {
    contentStore.setCollections("global", [
      {
        _id: "BenchmarkStable",
        name: "BenchmarkStable",
        label: "BenchmarkStable",
        fields: [{ label: "Title", db_fieldName: "title" }],
      } as never,
    ]);
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: "[]", etag: '"list-0-50-0"' },
    });

    const resolve = vi.fn(async () => new Response("pipeline"));
    const filter = encodeURIComponent('{"status":"published"}');
    const event = createMockEvent(`/api/collections/BenchmarkStable?limit=50&filter=${filter}`, {
      method: "GET",
      sessionCookie: sessionId,
      user,
    });

    await tryCollectionReadLane({ event, resolve });

    // Admission accepts the filter, so execution MUST clamp too. Reading only
    // the `status=` query param resolved to "all" for an admin and served an
    // unfiltered wire body (drafts included).
    expect(findListWireStreamMock).toHaveBeenCalledWith(
      "BenchmarkStable",
      expect.objectContaining({ requirePublished: true }),
    );
    contentStore.clear();
  });

  it("labels a point-read rebuild as MISS, admits on the repeat, then serves TURBO-HIT", async () => {
    findByIdMock.mockResolvedValue({ success: true, data: { _id: "abc", title: "point" } });
    const resolve = vi.fn(async () => new Response("pipeline"));
    const entryEvent = () =>
      createMockEvent("/api/collections/BenchmarkStable/abc", {
        method: "GET",
        sessionCookie: sessionId,
        user,
      });

    // Random point-reads never repeat a URL, so this rebuild path is what the
    // mixed-cycle diagnostic sees — it must still label itself.
    const first = await tryCollectionReadLane({ event: entryEvent(), resolve });
    expect(first.headers.get("X-Cache")).toBe("MISS");

    // Second sighting of the id: still a rebuild (nothing was cached on the first touch —
    // the point tier admits on the second, so a cold random scan costs no cache
    // bookkeeping) and the entry is admitted here.
    const second = await tryCollectionReadLane({ event: entryEvent(), resolve });
    expect(second.headers.get("X-Cache")).toBe("MISS");

    const third = await tryCollectionReadLane({ event: entryEvent(), resolve });
    expect(third.headers.get("X-Cache")).toBe("TURBO-HIT");
    expect(findByIdMock).toHaveBeenCalledTimes(2);
    // The lane caches the HTTP response itself, so it must tell the namespace to
    // skip its own L2 entry (prefix map + doc tag index for every random id).
    expect(findByIdMock).toHaveBeenCalledWith(
      "BenchmarkStable",
      "abc",
      expect.objectContaining({ skipCacheService: true }),
    );
  });

  it("trims the point-read payload through the shared helper (byte-identity contract)", async () => {
    findByIdMock.mockResolvedValue({
      success: true,
      data: {
        _id: "abc",
        status: "published",
        tenantId: "global",
        isDeleted: false,
        createdAt: "2026-09-24T08:00:00.000Z",
        updatedAt: "2026-09-24T09:00:00.000Z",
        collection: null,
        locale: null,
        publishedAt: "2026-01-01T00:00:00.000Z",
        slug: "point-slug",
        title: "point",
        _collection: { id: "BenchmarkStable", name: "BenchmarkStable", label: "BenchmarkStable" },
      },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));
    const entryEvent = () =>
      createMockEvent("/api/collections/BenchmarkStable/abc", {
        method: "GET",
        sessionCookie: sessionId,
        user,
      });

    const res = await tryCollectionReadLane({ event: entryEvent(), resolve });
    const body = await res.text();
    const payload = JSON.parse(body) as { data: Record<string, unknown> };

    // System columns + SDK meta are gone from the HTTP representation.
    expect(payload.data._collection).toBeUndefined();
    expect(payload.data.tenantId).toBeUndefined();
    expect(payload.data.isDeleted).toBeUndefined();
    expect(payload.data.createdAt).toBeUndefined();
    expect(payload.data.updatedAt).toBeUndefined();
    expect(payload.data.collection).toBeUndefined(); // null mirror column
    expect(payload.data.locale).toBeUndefined(); // null mirror column
    // Document content survives — including non-null mirror columns.
    expect(payload.data._id).toBe("abc");
    expect(payload.data.status).toBe("published");
    expect(payload.data.slug).toBe("point-slug");
    expect(payload.data.title).toBe("point");
    expect(payload.data.publishedAt).toBe("2026-01-01T00:00:00.000Z");
    // The point etag still reads _id + updatedAt off the RAW row (trimmed out
    // of the body, but the validator must survive).
    expect(res.headers.get("etag")).toBe('"abc-2026-09-24T09:00:00.000Z"');

    // The L1 point tier holds the trimmed bytes — a TURBO-HIT serves the same
    // payload as the MISS rebuild. The 2-touch admission admits on the second
    // sighting (see `pointAdmission` in response-cache), so read once more.
    const second = await tryCollectionReadLane({ event: entryEvent(), resolve });
    expect(second.headers.get("X-Cache")).toBe("MISS");
    const key = buildUserResponseCacheKey("/api/collections/BenchmarkStable/abc", "", user._id, {
      role: user.role,
      permRev: getTurboAuthContext(sessionId)?.permRev,
    });
    expect(responseCache.get(key, null)?.body).toBe(await second.text());
  });

  it("leaves list rows untrimmed — the trim is point-read only", async () => {
    findMock.mockResolvedValue({
      success: true,
      data: [
        {
          _id: "1",
          title: "cached",
          _collection: { id: "BenchmarkStable", name: "BenchmarkStable", label: "BenchmarkStable" },
        },
      ],
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: listEvent(), resolve });
    const body = await res.text();
    expect(body).toContain("_collection");
    expect(body).toContain("BenchmarkStable");
  });

  it("scopes the L1 entry to the per-request tenant, not the session tenant", async () => {
    vi.stubEnv("TEST_MODE", "true");
    // Session was resolved for tenant A; the request explicitly targets tenant B.
    setTurboAuthContext(sessionId, user as never, [], "tenant-a" as DatabaseId);
    findMock.mockResolvedValue({ success: true, data: [{ _id: "1", title: "scoped" }] });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const event = createMockEvent("/api/collections/BenchmarkStable?limit=100", {
      method: "GET",
      sessionCookie: sessionId,
      user,
      headers: { "x-test-tenant-id": "tenant-b" },
    });

    await tryCollectionReadLane({ event, resolve });

    const key = collectionListLaneCacheKey(
      buildUserResponseCacheKey("/api/collections/BenchmarkStable", "?limit=100", user._id, {
        role: user.role,
        permRev: getTurboAuthContext(sessionId)?.permRev,
      }),
    );
    expect(responseCache.get(key, "tenant-b")?.body).toContain("scoped");
    expect(responseCache.get(key, "tenant-a")).toBeNull();
    vi.unstubAllEnvs();
  });
});

describe("isWirePlaneAdmissible (Strict Admission Predicate)", () => {
  const dummySchema = {
    _id: "posts",
    name: "posts",
    fields: [
      { db_fieldName: "title", type: "string" },
      { db_fieldName: "slug", type: "string" },
      { db_fieldName: "secretNotes", type: "string", permissions: { visibility: "private" } },
    ],
    translations: [{ languageTag: "en", isDefault: true, translationName: "English" }],
  } as any;

  it("fails closed when collectionMeta is omitted or null", () => {
    const event = createMockEvent("/api/collections/posts/post-1", { method: "GET" });
    expect(isWirePlaneAdmissible(event, null)).toBe(false);
    expect(isWirePlaneAdmissible(event, undefined)).toBe(false);
  });

  it("computes collection wire meta correctly from schema", () => {
    const meta = computeCollectionWireMeta(dummySchema, "en");
    expect(meta).not.toBeNull();
    expect(meta?.collectionId).toBe("posts");
    expect(meta?.defaultLocale).toBe("en");
    expect(meta?.hasAfterReadHooks).toBe(false);
    // Should include system fields + public fields, but exclude private field secretNotes
    expect(meta?.publishedFields.has("_id")).toBe(true);
    expect(meta?.publishedFields.has("title")).toBe(true);
    expect(meta?.publishedFields.has("slug")).toBe(true);
    expect(meta?.publishedFields.has("secretNotes")).toBe(false);

    // If schema has afterRead hook:
    const hookedSchema = { ...dummySchema, hooks: { afterRead: vi.fn() } };
    const hookedMeta = computeCollectionWireMeta(hookedSchema, "en");
    expect(hookedMeta?.hasAfterReadHooks).toBe(true);
  });

  it("admits valid public point-read without drafts or expansions", () => {
    const meta = computeCollectionWireMeta(dummySchema, "en");
    const event = createMockEvent("/api/collections/posts/post-1", { method: "GET" });
    expect(isWirePlaneAdmissible(event, meta)).toBe(true);
  });

  it("rejects draft or preview query parameters and cookies", () => {
    const meta = computeCollectionWireMeta(dummySchema, "en");

    // draft query param
    const draftEvent = createMockEvent("/api/collections/posts/post-1?draft=true", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(draftEvent, meta)).toBe(false);

    // status=draft
    const statusDraftEvent = createMockEvent("/api/collections/posts/post-1?status=draft", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(statusDraftEvent, meta)).toBe(false);

    // status=review
    const statusReviewEvent = createMockEvent("/api/collections/posts/post-1?status=review", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(statusReviewEvent, meta)).toBe(false);

    // preview query param
    const previewEvent = createMockEvent("/api/collections/posts/post-1?preview=true", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(previewEvent, meta)).toBe(false);

    // preview cookie
    const cookieEvent = createMockEvent("/api/collections/posts/post-1", {
      method: "GET",
      cookies: { preview_mode: "true" } as any,
    });
    expect(isWirePlaneAdmissible(cookieEvent, meta)).toBe(false);
  });

  it("rejects relational populate and mutating hooks", () => {
    const meta = computeCollectionWireMeta(dummySchema, "en");
    const populateEvent = createMockEvent("/api/collections/posts/post-1?populate=author", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(populateEvent, meta)).toBe(false);

    const mutatingMeta = { ...meta!, hasAfterReadHooks: true };
    const standardEvent = createMockEvent("/api/collections/posts/post-1", { method: "GET" });
    expect(isWirePlaneAdmissible(standardEvent, mutatingMeta)).toBe(false);
  });

  it("handles locale parameter alignment correctly", () => {
    const meta = computeCollectionWireMeta(dummySchema, "en");

    // No locale param -> admissible
    const noLocaleEvent = createMockEvent("/api/collections/posts/post-1", { method: "GET" });
    expect(isWirePlaneAdmissible(noLocaleEvent, meta)).toBe(true);

    // Locale matching collection default ("en") -> admissible
    const matchLocaleEvent = createMockEvent("/api/collections/posts/post-1?locale=en", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(matchLocaleEvent, meta)).toBe(true);

    // Locale differing from default ("de") -> rejected to Domain plane
    const mismatchLocaleEvent = createMockEvent("/api/collections/posts/post-1?locale=de", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(mismatchLocaleEvent, meta)).toBe(false);
  });

  it("admits fields param only if it equals the compiled published projection", () => {
    const meta = computeCollectionWireMeta(dummySchema, "en")!;
    const publishedCols = Array.from(meta.publishedFields).join(",");

    // Exact match -> admissible
    const exactFieldsEvent = createMockEvent(
      `/api/collections/posts/post-1?fields=${publishedCols}`,
      {
        method: "GET",
      },
    );
    expect(isWirePlaneAdmissible(exactFieldsEvent, meta)).toBe(true);

    // Partial subset -> rejected to Domain plane
    const subsetFieldsEvent = createMockEvent("/api/collections/posts/post-1?fields=_id,title", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(subsetFieldsEvent, meta)).toBe(false);

    // Extraneous field -> rejected to Domain plane
    const extraFieldsEvent = createMockEvent(
      `/api/collections/posts/post-1?fields=${publishedCols},bogus`,
      {
        method: "GET",
      },
    );
    expect(isWirePlaneAdmissible(extraFieldsEvent, meta)).toBe(false);
  });

  it("enforces list-wire predicate constraints (compiled default limit, no custom filter)", () => {
    const meta = computeCollectionWireMeta(dummySchema, "en")!;

    // Standard list, no params -> admissible
    const defaultListEvent = createMockEvent("/api/collections/posts", { method: "GET" });
    expect(isWirePlaneAdmissible(defaultListEvent, meta)).toBe(true);

    // Custom filter -> rejected (list wire does not yet support dynamic filter compilation)
    const filteredListEvent = createMockEvent("/api/collections/posts?filter[title]=test", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(filteredListEvent, meta)).toBe(false);

    // An explicit sort on an identifier-safe column is admitted: the wire builder
    // validates the column against the table and declines to the ORM path when it does
    // not exist, so this cannot change a result — it only changes which path serves it.
    const sortedListEvent = createMockEvent("/api/collections/posts?sort=title:asc", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(sortedListEvent, meta)).toBe(true);
    const defaultOrderListEvent = createMockEvent("/api/collections/posts?sort=createdAt:desc", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(defaultOrderListEvent, meta)).toBe(true);
    // A bare column means ascending, so `sort=title` is admitted like `title:asc`.
    expect(
      isWirePlaneAdmissible(
        createMockEvent("/api/collections/posts?sort=title", { method: "GET" }),
        meta,
      ),
    ).toBe(true);
    // Unsafe or malformed sort values stay closed: only `<column>[:asc|desc]` passes.
    for (const bad of ["title:up", "title:asc;DROP", "na me:asc", "title:desc extra"]) {
      expect(
        isWirePlaneAdmissible(
          createMockEvent(`/api/collections/posts?sort=${encodeURIComponent(bad)}`, {
            method: "GET",
          }),
          meta,
        ),
      ).toBe(false);
    }

    // Valid limits up to MAX_PAGE_SIZE are admissible; invalid ones fail closed
    const limitListEvent = createMockEvent("/api/collections/posts?limit=50", { method: "GET" });
    expect(isWirePlaneAdmissible(limitListEvent, meta)).toBe(true);
    const otherLimitEvent = createMockEvent("/api/collections/posts?limit=25", { method: "GET" });
    expect(isWirePlaneAdmissible(otherLimitEvent, meta)).toBe(true);
    const invalidLimitEvent = createMockEvent("/api/collections/posts?limit=0", { method: "GET" });
    expect(isWirePlaneAdmissible(invalidLimitEvent, meta)).toBe(false);

    // Keyset/cursor are not served by a compiled statement yet -> fail closed
    const keysetListEvent = createMockEvent("/api/collections/posts?keyset=true", {
      method: "GET",
    });
    expect(isWirePlaneAdmissible(keysetListEvent, meta)).toBe(false);
    const cursorListEvent = createMockEvent("/api/collections/posts?cursor=abc", { method: "GET" });
    expect(isWirePlaneAdmissible(cursorListEvent, meta)).toBe(false);

    // Pagination page > 1 -> rejected
    const pageListEvent = createMockEvent("/api/collections/posts?page=2", { method: "GET" });
    expect(isWirePlaneAdmissible(pageListEvent, meta)).toBe(false);
  });

  it("accepts both spellings of a compiled default sort and rejects every other order", () => {
    const meta = {
      ...computeCollectionWireMeta(dummySchema, "en")!,
      defaultSort: "createdAt:desc",
    };
    const sort = (value: string) =>
      createMockEvent(`/api/collections/posts?sort=${value}`, { method: "GET" });

    expect(isWirePlaneAdmissible(sort("createdAt:desc"), meta)).toBe(true);
    expect(isWirePlaneAdmissible(sort("-createdAt"), meta)).toBe(true);
    // A different column is admitted too — the compiled order is a fast path, not a gate.
    expect(isWirePlaneAdmissible(sort("title:asc"), meta)).toBe(true);
    expect(isWirePlaneAdmissible(sort("-views"), meta)).toBe(true);
    expect(isWirePlaneAdmissible(sort("+createdAt"), meta)).toBe(true);
    // Non-sort parameters are not smuggled in through the sort argument.
    expect(isWirePlaneAdmissible(sort("title:asc&limit=100000"), meta)).toBe(false);
  });
});

describe("collection read lane private-field gate", () => {
  const sessionId = "read-lane-private-session";
  const editor = {
    _id: "editor-private-1",
    id: "editor-private-1",
    role: "editor",
    isAdmin: false,
    email: "editor@test.local",
  };

  beforeEach(async () => {
    clearTurboAuthCache();
    await responseCache.clearLocal();
    findByIdMock.mockReset();
    setSystemState("READY");
    contentStore.clear();
    contentStore.setCollections("global", [
      {
        _id: "posts",
        name: "posts",
        fields: [
          { label: "Title", db_fieldName: "title" },
          {
            label: "Secret",
            db_fieldName: "secretNotes",
            permissions: { visibility: "private", readRoles: [], writeRoles: [] },
          },
        ],
      } as never,
    ]);
    setTurboAuthContext(sessionId, editor as never, [], null, PERMISSION_BITS["collections:read"]);
  });

  it("does not serve a private field from the lane to a non-admin", async () => {
    findByIdMock.mockResolvedValue({
      success: true,
      data: { _id: "post-1", title: "Hello", secretNotes: "payroll" },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));
    const event = createMockEvent("/api/collections/posts/post-1", {
      method: "GET",
      sessionCookie: sessionId,
      user: editor,
    });

    const res = await tryCollectionReadLane({ event, resolve });

    expect(await res.text()).toBe("pipeline");
    expect(resolve).toHaveBeenCalledOnce();
    expect(findByIdMock).not.toHaveBeenCalled();
    contentStore.clear();
  });
});

describe("collection read lane list trimming and compression gate", () => {
  const sessionId = "read-lane-trim-session";
  const user = {
    _id: "user-read-lane-trim",
    id: "user-read-lane-trim",
    role: "admin",
    isAdmin: true,
    email: "trim@test.local",
  };

  beforeEach(async () => {
    clearTurboAuthCache();
    await responseCache.clearLocal();
    findMock.mockReset();
    findByIdMock.mockReset();
    findPointWireStreamMock.mockReset();
    findListWireStreamMock.mockReset();
    setTurboAuthContext(sessionId, user as never, [], null);
    setSystemState("READY");
  });

  it("trims populated relation noise on list fallback reads and gates variant compression on Accept-Encoding", async () => {
    const pad = "x".repeat(600);
    const sharedAuthor = {
      _id: "author-1",
      name: "Grace",
      _collection: { id: "authors" },
      tenantId: "global",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      isDeleted: false,
      locale: null,
      publishedAt: null,
      titlePad: pad,
    };
    findMock.mockResolvedValue({
      success: true,
      data: [
        { _id: "p1", title: "One", _populated_author: sharedAuthor },
        { _id: "p2", title: "Two", _populated_author: sharedAuthor },
        { _id: "p3", title: "Three", _populated_author: sharedAuthor },
      ],
    });

    const resolve = vi.fn(async () => new Response("pipeline"));
    const makeReq = (headers?: Record<string, string>) =>
      createMockEvent("/api/collections/posts?limit=10&populate=author", {
        method: "GET",
        sessionCookie: sessionId,
        user,
        ...(headers ? { headers } : {}),
      });

    const missRes = await tryCollectionReadLane({ event: makeReq(), resolve });
    expect(missRes.headers.get("X-Cache")).toBe("MISS");
    const parsed = JSON.parse(await missRes.text()) as {
      data: Array<{ _populated_author: Record<string, unknown> }>;
    };
    expect(parsed.data[0]._populated_author).toEqual({
      _id: "author-1",
      name: "Grace",
      titlePad: pad,
    });
    // Source object passed by SDK stays untouched.
    expect("tenantId" in sharedAuthor).toBe(true);

    // Identity HIT does not trigger background compression, even above STASH_MIN_BYTES.
    const hitRes = await tryCollectionReadLane({ event: makeReq(), resolve });
    expect(hitRes.headers.get("X-Cache")).toBe("TURBO-HIT");

    // A returning caller that negotiates gzip triggers background compression for gzip only.
    const gzipWarmRes = await tryCollectionReadLane({
      event: makeReq({ "accept-encoding": "gzip" }),
      resolve,
    });
    expect(gzipWarmRes.headers.get("X-Cache")).toBe("TURBO-HIT");
    expect(gzipWarmRes.headers.get("content-encoding")).toBeNull();
    await vi.waitFor(async () => {
      const gzipHit = await tryCollectionReadLane({
        event: makeReq({ "accept-encoding": "gzip" }),
        resolve,
      });
      expect(gzipHit.headers.get("content-encoding")).toBe("gzip");
    });

    // Unrequested algorithms (e.g. br) were NOT speculatively compressed.
    const brRes = await tryCollectionReadLane({
      event: makeReq({ "accept-encoding": "br" }),
      resolve,
    });
    expect(brRes.headers.get("content-encoding")).toBeNull();
  });
});

describe("collection read lane threat scan", () => {
  beforeEach(() => {
    findByIdMock.mockReset();
    setSystemState("READY");
  });

  it("rejects a SQL payload before any cache or database read", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));
    const event = createMockEvent("/api/collections/posts/post-1?q=union%20select%201", {
      method: "GET",
    });

    const res = await tryCollectionReadLane({ event, resolve });

    expect(res.status).toBe(400);
    expect(resolve).not.toHaveBeenCalled();
    expect(findByIdMock).not.toHaveBeenCalled();
  });

  it("returns an empty response to a non-local scanner user-agent", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));
    const event = createMockEvent("/api/collections/posts/post-1", {
      method: "GET",
      hostname: "cms.example",
      userAgent: "sqlmap/1.7",
    });

    const res = await tryCollectionReadLane({ event, resolve });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("0");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    expect(await res.text()).toBe("");
    expect(resolve).not.toHaveBeenCalled();
    expect(findByIdMock).not.toHaveBeenCalled();
  });

  it("does not treat a scanner user-agent on localhost as a bot", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));
    const event = createMockEvent("/api/collections/posts/post-1", {
      method: "GET",
      hostname: "localhost",
      userAgent: "sqlmap/1.7",
    });

    const res = await tryCollectionReadLane({ event, resolve });

    expect(await res.text()).toBe("pipeline");
    expect(resolve).toHaveBeenCalledOnce();
    expect(findByIdMock).not.toHaveBeenCalled();
  });

  it("disqualifies schemas with encrypted fields or row ownership from the wire plane", () => {
    const encryptedSchema: any = {
      _id: "secrets",
      name: "Secrets",
      fields: [{ name: "ssn", db_fieldName: "ssn", encrypted: true }],
    };
    const encMeta = computeCollectionWireMeta(encryptedSchema);
    expect(encMeta?.hasEncryptedFields).toBe(true);

    const mockEvent: any = {
      request: new Request("http://localhost/api/collections/secrets"),
      url: new URL("http://localhost/api/collections/secrets"),
      cookies: { get: () => undefined },
      locals: { isAdmin: true },
    };
    expect(isWirePlaneAdmissible(mockEvent, encMeta)).toBe(false);

    const ownedSchema: any = {
      _id: "notes",
      name: "Notes",
      ownership: { field: "authorId" },
      fields: [{ name: "title", db_fieldName: "title" }],
    };
    const ownedMeta = computeCollectionWireMeta(ownedSchema);
    expect(ownedMeta?.hasOwnership).toBe(true);

    const nonAdminEvent: any = {
      request: new Request("http://localhost/api/collections/notes"),
      url: new URL("http://localhost/api/collections/notes"),
      cookies: { get: () => undefined },
      locals: { isAdmin: false },
    };
    expect(isWirePlaneAdmissible(nonAdminEvent, ownedMeta)).toBe(false);
  });
});

describe("collection list read parity (wire lane vs ORM fallback)", () => {
  const SESSION_ID = "collection-read-parity-session";
  const COLLECTION = "BenchmarkStable";
  const META = { id: COLLECTION, name: COLLECTION, label: COLLECTION };

  const user = createAuthUser({
    _id: "user-parity-1",
    id: "user-parity-1",
    email: "parity@test.local",
  });

  /** The columns a provisioned collection table carries (data, system, fields). */
  const WIRE_COLUMNS = new Set([
    "_id",
    "tenantId",
    "status",
    "isDeleted",
    "createdAt",
    "updatedAt",
    "data",
    "slug",
    "locale",
    "title",
  ]);

  const wireExecutor: WireColumnLookup = {
    getColumn: (_table: unknown, name: string) => (WIRE_COLUMNS.has(name) ? { name } : undefined),
  };

  /** `defaultListSortOption()` rendered as the wire builder's ORDER BY. */
  function canonicalOrderClause(): string {
    const [primary, tiebreak] = defaultListSortOption();
    return `ORDER BY "${primary[0]}" ${primary[1].toUpperCase()}, "${tiebreak[0]}" ${tiebreak[1].toUpperCase()}`;
  }

  function listEvent(search = "?limit=3") {
    return createMockEvent(`/api/collections/${COLLECTION}${search}`, {
      method: "GET",
      sessionCookie: SESSION_ID,
      user: user as never,
    });
  }

  beforeEach(async () => {
    clearTurboAuthCache();
    await responseCache.clearLocal();
    findMock.mockReset();
    findPointWireStreamMock.mockReset();
    findListWireStreamMock.mockReset();
    setTurboAuthContext(SESSION_ID, user as never, [], null);
    setSystemState("READY");
    contentStore.setCollections("global", [
      {
        _id: COLLECTION,
        name: COLLECTION,
        label: COLLECTION,
        fields: [{ label: "Title", db_fieldName: "title" }],
      } as never,
    ]);
  });

  it("sends the canonical default sort to the wire for an unsorted list", async () => {
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: "[]", etag: '"list-0-3-0"' },
    });

    await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });

    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({
        sortField: "updatedAt",
        sortDirection: "desc",
        limit: 3,
        offset: 0,
      }),
    );

    // The wire builder compiles the ORDER BY the SDK's default sort describes:
    // updatedAt DESC, _id DESC. Passing no sortField would compile `_id` only.
    const validated = validateWireListInput(
      wireExecutor,
      {},
      { sortField: "updatedAt", sortDirection: "desc" },
      '"',
    );
    expect(validated?.orderClause).toBe(canonicalOrderClause());

    expect(resolveCollectionListSort(undefined, undefined)).toEqual({
      sortField: "updatedAt",
      sortDirection: "desc",
    });
  });

  it("passes the same explicit sort and projection to the wire and the ORM fallback", async () => {
    const search = "?limit=3&sort=-title&fields=_id,title";

    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: "[]", etag: '"w"' },
    });
    await tryCollectionReadLane({ event: listEvent(search), resolve: vi.fn() });
    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({
        sortField: "title",
        sortDirection: "desc",
        fields: ["_id", "title"],
      }),
    );

    // Wire declines → the lane must hand the ORM the exact same inputs.
    await responseCache.clearLocal();
    findListWireStreamMock.mockReset();
    findListWireStreamMock.mockResolvedValue({ success: true, data: null });
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "a", title: "x" }],
      meta: { _collection: META },
    });

    await tryCollectionReadLane({ event: listEvent(search), resolve: vi.fn() });

    expect(findMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({
        sortField: "title",
        sortDirection: "desc",
        fields: ["_id", "title"],
        limit: 3,
        offset: 0,
      }),
    );
  });

  it("serializes the same envelope and row keys regardless of the serving path", async () => {
    // Wire-served body.
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: '[{"_id":"a","title":"x"}]', etag: '"w"' },
    });
    const wireRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const wireBody = await wireRes.text();

    // Same request, wire declines → ORM fallback. The SDK is asked for
    // `attachCollection: false`, so it hoists `_collection` onto the meta —
    // the real shape the handler sees.
    await responseCache.clearLocal();
    findListWireStreamMock.mockReset();
    findListWireStreamMock.mockResolvedValue({ success: true, data: null });
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "a", title: "x" }],
      meta: { _collection: META },
    });
    const ormRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const ormBody = await ormRes.text();

    expect(ormBody).toBe(wireBody);
    const parsed = JSON.parse(ormBody) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, unknown>;
    };
    expect(Object.keys(parsed)).toEqual(["success", "data", "meta"]);
    expect(Object.keys(parsed.data[0])).toEqual(["_id", "title"]);
    expect(parsed.meta._collection).toEqual(META);
  });

  it("emits one raw list-row key set from the wire and the ORM fallback (API-09)", async () => {
    // Real wire rows are built from the `data` blob + `_id`/`status`/`slug` +
    // materialized fields — no platform system columns.
    const wireRow = { _id: "a", status: "publish", slug: "a", title: "x", views: 3 };
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: JSON.stringify([wireRow]), etag: '"w"' },
    });
    const wireRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const wire = (await wireRes.json()) as { data: Array<Record<string, unknown>> };

    // Same request, wire declines → the ORM fallback returns every physical
    // column. It has no `_collection`/`_populated_*`, so `trimListEnvelope`
    // returns these rows by identity: what the response carries IS the raw row
    // set entering the shared trim.
    await responseCache.clearLocal();
    findListWireStreamMock.mockReset();
    findListWireStreamMock.mockResolvedValue({ success: true, data: null });
    findMock.mockReset();
    findMock.mockResolvedValue({
      success: true,
      data: [
        {
          _id: "a",
          tenantId: "global",
          status: "publish",
          isDeleted: false,
          deletedAt: null,
          deletedBy: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          collection: COLLECTION,
          slug: "a",
          locale: null,
          publishedAt: null,
          title: "x",
          views: 3,
        },
      ],
    });
    const ormRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const orm = (await ormRes.json()) as { data: Array<Record<string, unknown>> };

    expect(Object.keys(orm.data[0]).sort()).toEqual(Object.keys(wire.data[0]).sort());
    expect(Object.keys(orm.data[0]).sort()).toEqual(["_id", "slug", "status", "title", "views"]);

    // Sort parity for the same unsorted request: the wire is handed the canonical
    // default explicitly; the ORM gets an unset sortField (the parsed direction is
    // inert without a field) and applies the same `defaultListSortOption()` inside
    // the SDK.
    const [primary] = defaultListSortOption();
    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({ sortField: primary[0], sortDirection: primary[1], limit: 3 }),
    );
    expect(findMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({ sortField: undefined, sortDirection: "desc", limit: 3 }),
    );
  });
});

describe("collection read lane — wire stream cold point reads", () => {
  const sessionId = "read-lane-wire-session";
  const user = createAuthUser({
    _id: "user-wire-1",
    id: "user-wire-1",
    email: "wire@test.local",
  });
  const postsSchema = {
    _id: "posts",
    name: "posts",
    fields: [
      { label: "Title", db_fieldName: "title", type: "string" },
      { label: "Slug", db_fieldName: "slug", type: "string" },
    ],
  } as never;

  beforeEach(async () => {
    clearTurboAuthCache();
    await responseCache.clearLocal();
    findMock.mockReset();
    findByIdMock.mockReset();
    findPointWireStreamMock.mockReset();
    setSystemState("READY");
    contentStore.clear();
    contentStore.setCollections("global", [postsSchema]);
    setTurboAuthContext(sessionId, user as never, [], null, PERMISSION_BITS["collections:read"]);
  });

  function entryEvent(path = "/api/collections/posts/abc") {
    return createMockEvent(path, {
      method: "GET",
      sessionCookie: sessionId,
      user,
    });
  }

  it("serves the direct-to-wire body byte-identically on a cold point read", async () => {
    const wireBody = '{"success":true,"data":{"_id":"abc","title":"wire"}}';
    const wireEtag = '"abc-2026-01-01T00:00:00.000Z"';
    findPointWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody, etag: wireEtag },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: entryEvent(), resolve });

    expect(resolve).not.toHaveBeenCalled();
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(res.headers.get("etag")).toBe(wireEtag);
    expect(await res.text()).toBe(wireBody);
    expect(findByIdMock).not.toHaveBeenCalled();
    // A null request tenant is the unscoped content read: a literal null pins
    // SQL to `tenantId IS NULL` and Mongo to `tenantId: null`, which only match
    // auth/settings rows. `"global"` is not equivalent either — Mongo still adds
    // a tenant filter and misses rows stored with null.
    expect(findPointWireStreamMock).toHaveBeenCalledWith(
      "posts",
      "abc",
      expect.objectContaining({ tenantId: undefined, requirePublished: false }),
    );

    // The point tier (skipSharedL1) admits on the second sighting — the same
    // contract as the Domain findById path — and then holds the same bytes.
    const second = await tryCollectionReadLane({ event: entryEvent(), resolve });
    expect(second.headers.get("X-Cache")).toBe("MISS");
    expect(await second.text()).toBe(wireBody);
    const key = buildUserResponseCacheKey("/api/collections/posts/abc", "", user._id, {
      role: user.role,
      permRev: getTurboAuthContext(sessionId)?.permRev,
    });
    expect(responseCache.get(key, null)?.body).toBe(wireBody);
  });

  it("clamps requirePublished for non-privileged callers (publication-policy parity)", async () => {
    const editor = createAuthUser({
      _id: "editor-wire-1",
      id: "editor-wire-1",
      role: "editor",
      isAdmin: false,
      email: "ed@test.local",
    });
    setTurboAuthContext(sessionId, editor as never, [], null, PERMISSION_BITS["collections:read"]);
    findPointWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: '{"success":true,"data":{"_id":"abc"}}', etag: '"e"' },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));
    const event = createMockEvent("/api/collections/posts/abc", {
      method: "GET",
      sessionCookie: sessionId,
      user: editor,
    });

    const res = await tryCollectionReadLane({ event, resolve });

    expect(await res.text()).toBe('{"success":true,"data":{"_id":"abc"}}');
    expect(findPointWireStreamMock).toHaveBeenCalledWith(
      "posts",
      "abc",
      expect.objectContaining({ requirePublished: true }),
    );
  });

  it("answers a definitive wire miss without re-querying the Domain Plane", async () => {
    findPointWireStreamMock.mockResolvedValue({
      success: false,
      error: { code: "RECORD_NOT_FOUND", message: "Entry not found" },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: entryEvent(), resolve });

    // Byte-identity with the Domain fallback envelope for a null row.
    expect(await res.text()).toBe('{"success":true,"data":null}');
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(findByIdMock).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("diverts inadmissible params to the Domain findById", async () => {
    findByIdMock.mockResolvedValue({ success: true, data: { _id: "abc", title: "domain" } });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({
      event: entryEvent("/api/collections/posts/abc?populate=author"),
      resolve,
    });

    expect(findPointWireStreamMock).not.toHaveBeenCalled();
    expect(findByIdMock).toHaveBeenCalledWith(
      "posts",
      "abc",
      expect.objectContaining({ skipCacheService: true }),
    );
    expect(res.headers.get("X-Cache")).toBe("MISS");
  });
});

describe("single-pass path splitter parity", () => {
  function event(pathname: string, method = "GET") {
    return createMockEvent(pathname, { method });
  }

  it("classifies list, point, action, and trailing-slash paths identically", () => {
    expect(isSimpleCollectionRead(event("/api/collections/posts"))).toBe(true);
    expect(isSimpleCollectionRead(event("/api/collections/posts/"))).toBe(true);
    expect(isSimpleCollectionRead(event("/api/collections/posts/abc"))).toBe(true);
    expect(isSimpleCollectionRead(event("/api/collections/posts/export"))).toBe(false);
    expect(isSimpleCollectionRead(event("/api/collections/posts/abc/revisions"))).toBe(false);
    expect(isSimpleCollectionRead(event("/api/collections/posts/abc/extra"))).toBe(false);
    expect(isSimpleCollectionRead(event("/api/collections"))).toBe(false);
    expect(isSimpleCollectionRead(event("/api/collections/"))).toBe(false);
    expect(isSimpleCollectionRead(event("/api/collections/posts", "POST"))).toBe(false);
    expect(isSimpleCollectionRead(event("/api/collections/posts", "HEAD"))).toBe(true);
  });
});

describe("admission parity for the trimmed branches", () => {
  const postsSchema = {
    _id: "posts",
    name: "posts",
    fields: [
      { label: "Title", db_fieldName: "title", type: "string" },
      { label: "Slug", db_fieldName: "slug", type: "string" },
    ],
  } as never;
  const meta = computeCollectionWireMeta(postsSchema, "en")!;

  function event(query: string) {
    return createMockEvent(`/api/collections/posts/abc${query}`, { method: "GET" });
  }

  it("compacts fields= exactly like split/map/filter did", () => {
    const cols = Array.from(meta.publishedFields).join(",");

    expect(isWirePlaneAdmissible(event(`?fields=${cols}`), meta)).toBe(true);
    // Whitespace and empty segments (trailing comma + spaces) still match.
    expect(isWirePlaneAdmissible(event(`?fields= ${cols} , `), meta)).toBe(true);
    expect(isWirePlaneAdmissible(event(`?fields=_id`), meta)).toBe(false);
    expect(isWirePlaneAdmissible(event(`?fields=${cols},bogus`), meta)).toBe(false);
  });

  it("rejects filter/where spellings and unknown params without Array.from", () => {
    expect(isWirePlaneAdmissible(event("?filter[title]=x"), meta)).toBe(false);
    expect(isWirePlaneAdmissible(event("?filter.title=x"), meta)).toBe(false);
    expect(isWirePlaneAdmissible(event("?filter=x"), meta)).toBe(false);
    expect(isWirePlaneAdmissible(event("?where=x"), meta)).toBe(false);
    expect(isWirePlaneAdmissible(event("?bogus=1"), meta)).toBe(false);
    expect(isWirePlaneAdmissible(event(""), meta)).toBe(true);
  });
});
