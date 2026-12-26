/**
 * @file tests/unit/hooks/collection-read-lane-anonymous.test.ts
 * @description Anonymous admission (F1), turbo cache parity (F2) and public
 * cache policy (F3) for the warm collection read lane.
 *
 * The lane used to require a warm turbo-auth session, so a cookie-less GET
 * always took the full pipeline. These tests pin the narrow anonymous branch
 * that serves a published, wire-admissible read, the shared `anon:` cache key
 * the dispatcher writes, and the public Cache-Control it must carry.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockEvent } from "./hooks-fixtures";
import type { RequestEvent } from "@sveltejs/kit";
import { setTurboAuthContext, clearTurboAuthCache } from "@src/databases/auth/turbo-auth-cache";
import { responseCache, buildUserResponseCacheKey } from "@src/services/cache/response-cache";
import { getRoleBitsetVersion } from "@src/databases/auth/permission-bitmask";
import {
  PUBLIC_READ_CACHE_CONTROL,
  PRIVATE_READ_CACHE_CONTROL,
} from "@src/services/cache/collection-read-cache-policy";
import { contentStore } from "@src/stores/content-registry.svelte";
import { setSystemState } from "@src/stores/system/state.svelte.ts";

const { findMock, findByIdMock, findPointWireStreamMock, findListWireStreamMock } = vi.hoisted(
  () => ({
    findMock: vi.fn(),
    findByIdMock: vi.fn(),
    findPointWireStreamMock: vi.fn(),
    findListWireStreamMock: vi.fn(),
  }),
);

const settingsState = vi.hoisted(() => ({ publicReadsEnabled: true }));

vi.mock("@src/services/core/settings-service", () => ({
  getPublicSettingSync: (key: string) =>
    key === "PUBLIC_COLLECTION_READS" ? settingsState.publicReadsEnabled : undefined,
  // The lane consults the field-permission and access-rule services, which read
  // their policy from a private setting. "No policy" (undefined) keeps every
  // collection FLAC-exempt, which is what these anonymous-read tests assume.
  getPrivateSettingSync: () => undefined,
}));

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
  LocalCMS: class {
    constructor() {
      /* adapter ignored */
    }
    collections = { find: findMock, findById: findByIdMock };
  },
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
}));

import {
  tryCollectionReadLane,
  collectionListLaneCacheKey,
  isSimpleCollectionRead,
} from "@src/hooks/handle-collection-read-lane";

const COLLECTION = "Articles";
const LIST_PATH = `/api/collections/${COLLECTION}?limit=50`;
const LIST_SEARCH = "?limit=50";
const POINT_PATH = `/api/collections/${COLLECTION}/p1`;

function schema() {
  return {
    _id: COLLECTION,
    name: COLLECTION,
    label: COLLECTION,
    fields: [{ label: "Title", db_fieldName: "title" }],
    translations: [{ languageTag: "en", isDefault: true, translationName: "English" }],
  };
}

/** Cookie-less event with no tenant bound (single-tenant unscoped read). */
function anonEvent(path: string, headers: Record<string, string> = {}): RequestEvent {
  const event = createMockEvent(path, {
    method: "GET",
    user: null,
    sessionCookie: null,
    headers,
  });
  (event.locals as { tenantId?: string | null }).tenantId = null;
  return event;
}

function sessionListEvent(sessionId: string, user: { _id: string }) {
  return createMockEvent(LIST_PATH, {
    method: "GET",
    sessionCookie: sessionId,
    user,
  });
}

describe("collection read lane — anonymous admission (F1/F2/F3)", () => {
  const sessionId = "read-lane-anon-session";
  const user = {
    _id: "user-read-lane-admin",
    id: "user-read-lane-admin",
    role: "admin",
    isAdmin: true,
    email: "lane-admin@test.local",
  };

  beforeEach(async () => {
    clearTurboAuthCache();
    await responseCache.clearLocal();
    findMock.mockReset();
    findByIdMock.mockReset();
    findPointWireStreamMock.mockReset();
    findListWireStreamMock.mockReset();
    setSystemState("READY");
    settingsState.publicReadsEnabled = true;
    contentStore.setCollections("global", [schema() as never]);
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: '[{"_id":"a1","title":"published"}]', etag: '"anon-list"' },
    });
  });

  afterEach(() => {
    contentStore.clear();
    vi.unstubAllEnvs();
  });

  it("declines anonymous reads unless PUBLIC_COLLECTION_READS is enabled", async () => {
    settingsState.publicReadsEnabled = false;
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: anonEvent(LIST_PATH), resolve });

    expect(resolve).toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache")).toBeNull();
  });

  it("admits a pure anonymous published list read and serves public cache headers", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: anonEvent(LIST_PATH), resolve });

    expect(resolve).not.toHaveBeenCalled();
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(await res.text()).toContain('"published"');

    const cacheControl = res.headers.get("Cache-Control") ?? "";
    expect(cacheControl).toBe(PUBLIC_READ_CACHE_CONTROL);
    expect(cacheControl).toContain("public");
    expect(cacheControl).toContain("s-maxage");
    expect(cacheControl).toContain("stale-while-revalidate");

    // A public body must not fragment on Cookie, but keeps the compression variant.
    const vary = res.headers.get("Vary") ?? "";
    expect(vary).toContain("Accept-Encoding");
    expect(vary.toLowerCase()).not.toContain("cookie");
  });

  it("writes the anonymous entry under the dispatcher write key (read/write parity)", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));
    await tryCollectionReadLane({ event: anonEvent(LIST_PATH), resolve });

    // F2: the lane must not use the session list namespace (`#no-collection`)
    // for an anonymous read — the dispatcher writes `anon:path?search`.
    const writeKey = buildUserResponseCacheKey(`/api/collections/${COLLECTION}`, LIST_SEARCH);
    expect(writeKey.startsWith("anon:")).toBe(true);
    expect(writeKey).not.toContain("#no-collection");
    expect(collectionListLaneCacheKey(writeKey)).not.toBe(writeKey);
    expect(responseCache.get(writeKey, null)?.body).toContain('"published"');
  });

  it("serves a list body already warmed under the anonymous key", async () => {
    const key = buildUserResponseCacheKey(`/api/collections/${COLLECTION}`, LIST_SEARCH);
    responseCache.set(
      key,
      {
        body: '{"success":true,"data":[{"_id":"cached","title":"warm"}],"meta":{"_collection":{"id":"Articles"}}}',
        etag: '"warm-anon"',
      },
      300_000,
      null,
    );
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: anonEvent(LIST_PATH), resolve });

    expect(resolve).not.toHaveBeenCalled();
    expect(findListWireStreamMock).not.toHaveBeenCalled();
    expect(res.headers.get("X-Cache")).toBe("TURBO-HIT");
    expect(await res.text()).toContain("warm");
    expect(res.headers.get("Cache-Control")).toBe(PUBLIC_READ_CACHE_CONTROL);
  });

  it("keeps ETag / 304 revalidation on an anonymous read and carries the public policy", async () => {
    const key = buildUserResponseCacheKey(`/api/collections/${COLLECTION}`, LIST_SEARCH);
    responseCache.set(
      key,
      { body: '{"success":true,"data":[]}', etag: '"anon-etag"' },
      300_000,
      null,
    );
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({
      event: anonEvent(LIST_PATH, { "if-none-match": '"anon-etag"' }),
      resolve,
    });

    expect(res.status).toBe(304);
    expect(res.headers.get("ETag")).toBe('"anon-etag"');
    expect(res.headers.get("Cache-Control")).toBe(PUBLIC_READ_CACHE_CONTROL);
    expect(await res.text()).toBe("");
  });

  it("declines anonymous draft / preview reads to the pipeline", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));

    const draft = await tryCollectionReadLane({
      event: anonEvent(`/api/collections/${COLLECTION}?status=draft`),
      resolve,
    });
    await tryCollectionReadLane({
      event: anonEvent(`/api/collections/${COLLECTION}?preview=true`),
      resolve,
    });

    expect(await draft.text()).toBe("pipeline");
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(findListWireStreamMock).not.toHaveBeenCalled();
  });

  it("does not let a client ?tenantId redirect the tenant", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));

    await tryCollectionReadLane({
      event: anonEvent(`/api/collections/${COLLECTION}?tenantId=tenant-other`),
      resolve,
    });

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(findListWireStreamMock).not.toHaveBeenCalled();
    expect(
      responseCache.get(
        buildUserResponseCacheKey(`/api/collections/${COLLECTION}`, "?tenantId=tenant-other"),
        "tenant-other",
      ),
    ).toBeNull();
  });

  it("declines a request carrying an API key even without a session", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));

    await tryCollectionReadLane({
      event: anonEvent(LIST_PATH, { "x-api-key": "key-123" }),
      resolve,
    });

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(findListWireStreamMock).not.toHaveBeenCalled();
  });

  it("keeps the session path and its private cache policy unchanged", async () => {
    setTurboAuthContext(sessionId, user as never, [], null);
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({
      event: sessionListEvent(sessionId, user),
      resolve,
    });

    expect(resolve).not.toHaveBeenCalled();
    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({ requirePublished: false }),
    );
    expect(res.headers.get("Cache-Control")).toBe(PRIVATE_READ_CACHE_CONTROL);
    // Session reads stay in the collection-attached list namespace.
    const sessionKey = collectionListLaneCacheKey(
      buildUserResponseCacheKey(`/api/collections/${COLLECTION}`, LIST_SEARCH, user._id, {
        role: user.role,
        permRev: getRoleBitsetVersion(),
      }),
    );
    expect(responseCache.get(sessionKey, null)?.body).toContain('"published"');
  });

  it("passes the published clamp to the anonymous wire query", async () => {
    const resolve = vi.fn(async () => new Response("pipeline"));
    await tryCollectionReadLane({ event: anonEvent(LIST_PATH), resolve });

    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({ requirePublished: true }),
    );
  });

  it("admits a pure anonymous point read and serves public cache headers", async () => {
    findPointWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: '{"_id":"p1","title":"published"}', etag: '"anon-point"' },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event: anonEvent(POINT_PATH), resolve });

    expect(resolve).not.toHaveBeenCalled();
    expect(findPointWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      "p1",
      expect.objectContaining({ requirePublished: true }),
    );
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(await res.text()).toContain('"published"');

    const cacheControl = res.headers.get("Cache-Control") ?? "";
    expect(cacheControl).toBe(PUBLIC_READ_CACHE_CONTROL);
    const vary = res.headers.get("Vary") ?? "";
    expect(vary).toContain("Accept-Encoding");
    expect(vary.toLowerCase()).not.toContain("cookie");
  });

  it("writes and serves the anonymous point read under the dispatcher key", async () => {
    findPointWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: '{"_id":"p2","title":"warm"}', etag: '"anon-point-warm"' },
    });
    const resolve = vi.fn(async () => new Response("pipeline"));

    // Point tier admission is two-touch by design: the first sighting only
    // enters the nursery, the second one writes pointL1, the third one hits.
    const first = await tryCollectionReadLane({ event: anonEvent(POINT_PATH), resolve });
    expect(first.headers.get("X-Cache")).toBe("MISS");
    const second = await tryCollectionReadLane({ event: anonEvent(POINT_PATH), resolve });
    expect(second.headers.get("X-Cache")).toBe("MISS");

    const key = buildUserResponseCacheKey(POINT_PATH, "");
    expect(responseCache.getPoint(key, null)?.body).toContain("warm");

    const hit = await tryCollectionReadLane({ event: anonEvent(POINT_PATH), resolve });
    expect(resolve).not.toHaveBeenCalled();
    expect(findPointWireStreamMock).toHaveBeenCalledTimes(2);
    expect(hit.headers.get("X-Cache")).toBe("TURBO-HIT");
    expect(hit.headers.get("Cache-Control")).toBe(PUBLIC_READ_CACHE_CONTROL);
  });

  it("leaves locale-selected reads to the dispatcher instead of the default-language lane", async () => {
    const event = anonEvent(`${LIST_PATH}&locale=de`);
    expect(isSimpleCollectionRead(event)).toBe(false);
    const resolve = vi.fn(async () => new Response("pipeline"));

    const res = await tryCollectionReadLane({ event, resolve });

    expect(resolve).toHaveBeenCalledWith(event);
    expect(await res.text()).toBe("pipeline");
    expect(findMock).not.toHaveBeenCalled();
  });
});
