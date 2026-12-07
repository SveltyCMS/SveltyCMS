/**
 * @file tests/unit/hooks/fast-lane-and-write-lane-deep.test.ts
 * @description Deep behavioral unit tests for `src/hooks/fast-lane.server.ts` and
 * `src/hooks/handle-collection-write-lane.ts`.
 *
 * Features:
 * - FastRequestHeaders (.get/.has/.forEach/[Symbol.iterator]), array values, case-insensitivity
 * - FastLaneUrl (.searchParams lazy caching, .href, empty URL fallback) and parseOriginCached
 * - cookieLookup caching & malformed-part handling; serializeCookie all attributes via FastWriteCookies
 * - collectionReadLane sync/async Response, 204/304, zero-copy FastHeaders, fall-through, BENCH_VERIFY_RAW
 * - FastWriteRequest single-read promise memoization, Buffer vs Uint8Array decoding, error before/after read
 * - finishAsyncLanes sync/async error fallbacks and production stderr install notice
 * - handle-collection-write-lane: WAF, Content-Length 413, CSRF 403, JsonGuardError 400, minimal return
 * - Extended writes (bulk create/update, batch/batch-clone, increment, status), GraphQL write lane,
 *   idempotency replay, SVELTY_SRV_DUR / SVELTY_SRV_SPLIT header stamping, header template eviction
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const mocks = vi.hoisted(() => ({
  dbAdapter: {
    connected: true,
    crud: {},
  } as Record<string, unknown> | null,
  applyAdapterTenantContext: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  multiTenant: false,
  wafInspect: vi.fn(() => ({ blocked: false }) as { blocked: boolean; reason?: string }),
  handleCollectionBulkCreate: vi.fn(),
  handleCollectionBulkUpdate: vi.fn(),
  handleCollectionBatchAction: vi.fn(),
  handleCollectionIncrement: vi.fn(),
  handleCollectionStatusUpdate: vi.fn(),
  graphqlPost: vi.fn(),
  recordAuditEntry: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return mocks.dbAdapter;
  },
}));

vi.mock("@src/databases/tenant-adapter", () => ({
  applyAdapterTenantContext: mocks.applyAdapterTenantContext,
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = {
      create: mocks.create,
      update: mocks.update,
    };
  },
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => mocks.multiTenant,
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/hooks/handle-waf-guard", () => ({
  wafGuard: {
    inspectEvent: mocks.wafInspect,
  },
}));

vi.mock("@src/hooks/handle-audit-logging", () => ({
  recordAuditEntry: mocks.recordAuditEntry,
}));

vi.mock("@src/routes/api/[...path]/handlers/collections", () => ({
  handleCollectionBulkCreate: mocks.handleCollectionBulkCreate,
  handleCollectionBulkUpdate: mocks.handleCollectionBulkUpdate,
  handleCollectionBatchAction: mocks.handleCollectionBatchAction,
  handleCollectionIncrement: mocks.handleCollectionIncrement,
  handleCollectionStatusUpdate: mocks.handleCollectionStatusUpdate,
}));

vi.mock("@src/routes/api/graphql/+server", () => ({
  POST: mocks.graphqlPost,
}));

import {
  collectionWriteLaneKind,
  isCollectionWriteLanePath,
  parseCollectionWriteLaneTarget,
  resolveWarmWriteSession,
  serveWarmCollectionWrite,
  tryCollectionWriteLane,
  tryGraphqlWriteLane,
} from "@src/hooks/handle-collection-write-lane";
import {
  clearTurboAuthCache,
  createFastHeaders,
  getTurboAuthContext,
  setTurboAuthContext,
} from "@src/hooks/handle-turbo-get";
import { PERMISSION_BITS, getRoleBitsetVersion } from "@src/databases/auth/permission-bitmask";
import { setSystemState } from "@src/stores/system/state.svelte.ts";
import { API_MAX_BODY_SIZE_BYTES } from "@utils/api-body-limits";
import { cacheService } from "@src/databases/cache/cache-service";
import { createMockEvent } from "./test-utils";
import type { FastLaneInput, FastLaneResult } from "@src/hooks/fast-lane.server";

interface RegistryHost {
  __SVELTY_FAST_LANES__?: (input: FastLaneInput) => Promise<FastLaneResult | null>;
}

const CSRF_TOKEN = "deep-unit-csrf-token-123";

function makeWriteEvent(
  pathname: string,
  opts: {
    method?: string;
    sessionCookie?: string | null;
    headers?: Record<string, string>;
    cookies?: Record<string, string | null>;
    body?: string;
    protocol?: "http:" | "https:";
    hostname?: string;
    tenantId?: string;
  } = {},
): RequestEvent {
  const method = opts.method ?? "POST";
  const base = createMockEvent(pathname, {
    method,
    sessionCookie: opts.sessionCookie,
    protocol: opts.protocol ?? "http:",
    hostname: opts.hostname ?? "localhost",
    tenantId: opts.tenantId,
    cookies: { csrf_token: CSRF_TOKEN, ...opts.cookies },
    headers: { "x-csrf-token": CSRF_TOKEN, ...opts.headers },
  });
  if (opts.body !== undefined) {
    const req = new Request(base.url, {
      method,
      headers: {
        "content-type": "application/json",
        "x-csrf-token": CSRF_TOKEN,
        ...opts.headers,
      },
      body: opts.body,
    });
    return { ...base, request: req } as RequestEvent;
  }
  return base;
}

describe("handle-collection-write-lane deep behavioral coverage", () => {
  beforeEach(async () => {
    clearTurboAuthCache();
    mocks.dbAdapter = { connected: true, crud: {} };
    mocks.multiTenant = false;
    mocks.applyAdapterTenantContext.mockReset();
    mocks.create.mockReset();
    mocks.update.mockReset();
    mocks.wafInspect.mockReset().mockReturnValue({ blocked: false });
    mocks.handleCollectionBulkCreate.mockReset();
    mocks.handleCollectionBulkUpdate.mockReset();
    mocks.handleCollectionBatchAction.mockReset();
    mocks.handleCollectionIncrement.mockReset();
    mocks.handleCollectionStatusUpdate.mockReset();
    mocks.graphqlPost.mockReset();
    mocks.recordAuditEntry.mockReset();
    setSystemState("READY");
    await cacheService.clearByPattern?.("idem:", "t1").catch(() => undefined);
  });

  afterEach(() => {
    clearTurboAuthCache();
    setSystemState("READY");
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env.SVELTY_SRV_DUR;
    delete process.env.SVELTY_SRV_SPLIT;
  });

  it("parses targets with repeated slashes and caches resolved target on event.locals", () => {
    expect(parseCollectionWriteLaneTarget("POST", "/api/collections///articles")).toEqual({
      kind: "simple",
      collectionId: "articles",
      entryId: "",
      subAction: "",
    });
    expect(parseCollectionWriteLaneTarget("PATCH", "/api/collections//articles//e-1/")).toBeNull();
    expect(
      parseCollectionWriteLaneTarget("POST", "/api/collections/articles/e-1/increment///"),
    ).toEqual({
      kind: "extended",
      collectionId: "articles",
      entryId: "e-1",
      subAction: "increment",
    });
    expect(collectionWriteLaneKind("POST", "/api/collections/articles/e-1/status")).toBeNull();

    const event = makeWriteEvent("/api/collections/articles", { method: "POST" });
    expect(isCollectionWriteLanePath(event)).toBe(true);
    // Second call hits memoized locals.__writeTarget
    expect(isCollectionWriteLanePath(event)).toBe(true);
    const cachedLocals = event.locals as unknown as {
      __writeTarget?: { collectionId: string };
      __writeTargetMethod?: string;
      __writeTargetPath?: string;
    };
    expect(cachedLocals.__writeTarget?.collectionId).toBe("articles");
    expect(cachedLocals.__writeTargetMethod).toBe("POST");
    expect(cachedLocals.__writeTargetPath).toBe("/api/collections/articles");
  });

  it("resolves warm session from locals.turboSessionId fast path (both hit and explicit null)", () => {
    setTurboAuthContext(
      "stuffed-sess",
      { _id: "u1", role: "admin", isAdmin: true } as never,
      [],
      null,
    );

    const hitEvent = makeWriteEvent("/api/collections/posts", { sessionCookie: null });
    (hitEvent.locals as unknown as { turboSessionId?: string | null }).turboSessionId =
      "stuffed-sess";
    expect(resolveWarmWriteSession(hitEvent)?.user._id).toBe("u1");

    const nullEvent = makeWriteEvent("/api/collections/posts", { sessionCookie: "stuffed-sess" });
    (nullEvent.locals as unknown as { turboSessionId?: string | null }).turboSessionId = null;
    expect(resolveWarmWriteSession(nullEvent)).toBeNull();
  });

  it("blocks WAF violations with 400 (with explicit and default reason)", async () => {
    setTurboAuthContext("sess-waf", { _id: "a1", role: "admin", isAdmin: true } as never, [], null);
    const turbo = getTurboAuthContext("sess-waf")!;

    mocks.wafInspect.mockReturnValueOnce({ blocked: true, reason: "SQLi detected" });
    const res1 = await serveWarmCollectionWrite(
      makeWriteEvent("/api/collections/posts", { sessionCookie: "sess-waf" }),
      turbo,
    );
    expect(res1.status).toBe(400);
    expect(res1.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(await res1.json()).toMatchObject({ success: false, message: "SQLi detected" });

    mocks.wafInspect.mockReturnValueOnce({ blocked: true });
    const res2 = await serveWarmCollectionWrite(
      makeWriteEvent("/api/collections/posts", { sessionCookie: "sess-waf" }),
      turbo,
    );
    expect(res2.status).toBe(400);
    expect(await res2.json()).toMatchObject({
      success: false,
      message: "Security Policy Violation",
    });
  });

  it("rejects oversized Content-Length with 413 PAYLOAD_TOO_LARGE", async () => {
    setTurboAuthContext("sess-413", { _id: "a1", role: "admin", isAdmin: true } as never, [], null);
    const turbo = getTurboAuthContext("sess-413")!;

    const event = makeWriteEvent("/api/collections/posts", {
      sessionCookie: "sess-413",
      headers: { "content-length": String(API_MAX_BODY_SIZE_BYTES + 1024) },
    });
    const res = await serveWarmCollectionWrite(event, turbo);
    expect(res.status).toBe(413);
    expect(res.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(await res.json()).toMatchObject({ success: false, code: "PAYLOAD_TOO_LARGE" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("rejects CSRF mismatch with 403 CSRF_VIOLATION and marks __laneCsrfChecked on valid token", async () => {
    setTurboAuthContext(
      "sess-csrf",
      { _id: "a1", role: "admin", isAdmin: true } as never,
      [],
      null,
    );
    const turbo = getTurboAuthContext("sess-csrf")!;

    const badEvent = makeWriteEvent("/api/collections/posts", {
      sessionCookie: "sess-csrf",
      headers: { "x-csrf-token": "wrong-token" },
    });
    const badRes = await serveWarmCollectionWrite(badEvent, turbo);
    expect(badRes.status).toBe(403);
    expect(await badRes.json()).toMatchObject({ success: false, code: "CSRF_VIOLATION" });

    mocks.applyAdapterTenantContext.mockResolvedValueOnce(undefined);
    mocks.create.mockResolvedValueOnce({ success: true, data: { _id: "new-1" } });
    const okEvent = makeWriteEvent("/api/collections/posts", {
      sessionCookie: "sess-csrf",
      body: JSON.stringify({ title: "hello" }),
    });
    const okRes = await serveWarmCollectionWrite(okEvent, turbo);
    expect(okRes.status).toBe(201);
    expect((okEvent.locals as unknown as { __laneCsrfChecked?: boolean }).__laneCsrfChecked).toBe(
      true,
    );
    expect(mocks.applyAdapterTenantContext).toHaveBeenCalledTimes(1);
  });

  it("enforces defense-in-depth authz inside serveWarmCollectionWrite for direct callers", async () => {
    setTurboAuthContext("sess-editor-no-perm", { _id: "e1", role: "editor" } as never, [], null);
    const turbo = getTurboAuthContext("sess-editor-no-perm")!;

    const simpleRes = await serveWarmCollectionWrite(
      makeWriteEvent("/api/collections/posts", {
        sessionCookie: "sess-editor-no-perm",
        body: JSON.stringify({ title: "x" }),
      }),
      turbo,
    );
    expect(simpleRes.status).toBe(403);
    expect(await simpleRes.json()).toMatchObject({ code: "FORBIDDEN" });

    const extRes = await serveWarmCollectionWrite(
      makeWriteEvent("/api/collections/posts/bulk", {
        sessionCookie: "sess-editor-no-perm",
        body: JSON.stringify([]),
      }),
      turbo,
    );
    expect(extRes.status).toBe(403);
    expect(await extRes.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects prototype-pollution JSON payload with 400 JsonGuardError", async () => {
    setTurboAuthContext(
      "sess-guard",
      { _id: "a1", role: "admin", isAdmin: true } as never,
      [],
      null,
    );
    const turbo = getTurboAuthContext("sess-guard")!;

    const event = makeWriteEvent("/api/collections/posts", {
      sessionCookie: "sess-guard",
      body: '{"__proto__":{"polluted":true}}',
    });
    const res = await serveWarmCollectionWrite(event, turbo);
    expect(res.status).toBe(400);
    expect(res.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("handles PATCH with projection, expectedVersion, Prefer: return=minimal, and meta envelope", async () => {
    setTurboAuthContext(
      "sess-patch",
      { _id: "a1", role: "admin", isAdmin: true } as never,
      [],
      null,
    );
    const turbo = getTurboAuthContext("sess-patch")!;

    // 1. Standard PATCH with fields projection and expectedVersion via If-Match
    mocks.update.mockResolvedValueOnce({
      success: true,
      data: { _id: "entry-1", title: "Updated" },
    });
    const patchEvent = makeWriteEvent("/api/collections/posts/entry-1?fields=_id,title", {
      method: "PATCH",
      sessionCookie: "sess-patch",
      headers: { "if-match": '"7"' },
      body: JSON.stringify({ title: "Updated" }),
    });
    const patchRes = await serveWarmCollectionWrite(patchEvent, turbo);
    expect(patchRes.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(
      "posts",
      "entry-1",
      { title: "Updated" },
      expect.objectContaining({
        fields: ["_id", "title"],
        expectedVersion: '"7"',
      }),
    );

    // 2. Prefer: return=minimal on POST (201) and PATCH (200)
    mocks.create.mockResolvedValueOnce({ success: true, data: { _id: "min-1" } });
    const minPostRes = await serveWarmCollectionWrite(
      makeWriteEvent("/api/collections/posts", {
        method: "POST",
        sessionCookie: "sess-patch",
        headers: { prefer: "return=minimal" },
        body: JSON.stringify({ title: "Min" }),
      }),
      turbo,
    );
    expect(minPostRes.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith(
      "posts",
      { title: "Min" },
      expect.objectContaining({ skipReturning: true }),
    );
    expect(await minPostRes.json()).toEqual({ success: true, data: { _id: "min-1" } });

    mocks.update.mockResolvedValueOnce({ success: true, data: { _id: "entry-1" } });
    const minPatchRes = await serveWarmCollectionWrite(
      makeWriteEvent("/api/collections/posts/entry-1", {
        method: "PATCH",
        sessionCookie: "sess-patch",
        headers: { prefer: "return=minimal" },
        body: JSON.stringify({ title: "MinPatch" }),
      }),
      turbo,
    );
    expect(minPatchRes.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(
      "posts",
      "entry-1",
      { title: "MinPatch" },
      expect.objectContaining({ skipReturning: true }),
    );

    // 3. Result containing `meta` routes through full successResponse()
    mocks.create.mockResolvedValueOnce({
      success: true,
      data: { _id: "meta-1" },
      meta: { warnings: ["trimmed"] },
    });
    const metaRes = await serveWarmCollectionWrite(
      makeWriteEvent("/api/collections/posts", {
        method: "POST",
        sessionCookie: "sess-patch",
        body: JSON.stringify({ title: "Meta" }),
      }),
      turbo,
    );
    expect(metaRes.status).toBe(201);
    expect(await metaRes.json()).toMatchObject({
      success: true,
      data: { _id: "meta-1" },
    });
  });

  it("dispatches all 5 extended collection write routes for warm admins", async () => {
    setTurboAuthContext("sess-ext", { _id: "a1", role: "admin", isAdmin: true } as never, [], null);
    const resolve = vi.fn();

    mocks.handleCollectionBulkCreate.mockResolvedValueOnce(
      new Response('{"op":"bulk-create"}', {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const bulkCreateRes = await tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts/bulk", {
        method: "POST",
        sessionCookie: "sess-ext",
        body: JSON.stringify([{ title: "a" }]),
      }),
      resolve,
    });
    expect(bulkCreateRes.status).toBe(201);
    expect(bulkCreateRes.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(mocks.handleCollectionBulkCreate).toHaveBeenCalledTimes(1);

    mocks.handleCollectionBulkUpdate.mockResolvedValueOnce(
      new Response('{"op":"bulk-update"}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const bulkUpdateRes = await tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts/bulk", {
        method: "PATCH",
        sessionCookie: "sess-ext",
        body: JSON.stringify([]),
      }),
      resolve,
    });
    expect(bulkUpdateRes.status).toBe(200);
    expect(mocks.handleCollectionBulkUpdate).toHaveBeenCalledTimes(1);

    mocks.handleCollectionBatchAction.mockResolvedValueOnce(
      new Response('{"op":"batch"}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const batchRes = await tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts/batch-clone", {
        method: "POST",
        sessionCookie: "sess-ext",
        body: JSON.stringify({ ids: ["1"] }),
      }),
      resolve,
    });
    expect(batchRes.status).toBe(200);
    expect(mocks.handleCollectionBatchAction).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      null,
      expect.anything(),
      "posts",
      "batch-clone",
    );

    mocks.handleCollectionIncrement.mockResolvedValueOnce(
      new Response('{"op":"inc"}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const incRes = await tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts/e1/increment", {
        method: "POST",
        sessionCookie: "sess-ext",
        body: JSON.stringify({ field: "views", delta: 1 }),
      }),
      resolve,
    });
    expect(incRes.status).toBe(200);
    expect(mocks.handleCollectionIncrement).toHaveBeenCalledTimes(1);

    mocks.handleCollectionStatusUpdate.mockResolvedValueOnce(
      new Response('{"op":"status"}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const statusRes = await tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts/e1/status", {
        method: "PUT",
        sessionCookie: "sess-ext",
        body: JSON.stringify({ status: "publish" }),
      }),
      resolve,
    });
    expect(statusRes.status).toBe(200);
    expect(mocks.handleCollectionStatusUpdate).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("handles Idempotency-Key deduplication and replays with security + lane headers", async () => {
    setTurboAuthContext(
      "sess-idem",
      { _id: "a-idem", role: "admin", isAdmin: true } as never,
      [],
      "t1" as never,
    );
    const turbo = getTurboAuthContext("sess-idem")!;
    mocks.create.mockResolvedValueOnce({ success: true, data: { _id: "idem-created" } });

    const idemStore = new Map<string, unknown>();
    const getSpy = vi
      .spyOn(cacheService, "get")
      .mockImplementation(async (key) => (idemStore.get(key) ?? null) as never);
    const setSpy = vi.spyOn(cacheService, "set").mockImplementation(async (key, value) => {
      idemStore.set(key, value);
    });
    try {
      const idemKey = `idem-key-${Date.now()}`;
      const firstRes = await serveWarmCollectionWrite(
        makeWriteEvent("/api/collections/posts", {
          method: "POST",
          sessionCookie: "sess-idem",
          tenantId: "t1",
          headers: { "idempotency-key": idemKey },
          body: JSON.stringify({ title: "Idempotent Post" }),
        }),
        turbo,
      );
      expect(firstRes.status).toBe(201);
      expect(mocks.create).toHaveBeenCalledTimes(1);

      const replayRes = await serveWarmCollectionWrite(
        makeWriteEvent("/api/collections/posts", {
          method: "POST",
          sessionCookie: "sess-idem",
          tenantId: "t1",
          headers: { "idempotency-key": idemKey },
          body: JSON.stringify({ title: "Idempotent Post" }),
        }),
        turbo,
      );
      expect(replayRes.status).toBe(201);
      expect(replayRes.headers.get("x-idempotency-replayed")).toBe("true");
      expect(replayRes.headers.get("x-svelty-lane")).toBe("API_WRITE");
      expect(replayRes.headers.get("x-frame-options")).toBe("DENY");
      expect(mocks.create).toHaveBeenCalledTimes(1);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it("returns 503 WRITE_LANE_UNAVAILABLE when serveWarmCollectionWrite cannot serve, and rethrows non-api errors", async () => {
    setTurboAuthContext("sess-503", { _id: "a1", role: "admin", isAdmin: true } as never, [], null);
    const turbo = getTurboAuthContext("sess-503")!;

    // Non-collection path passed directly to serveWarmCollectionWrite -> executeWarmCollectionWrite returns null -> 503
    const res = await serveWarmCollectionWrite(
      makeWriteEvent("/api/settings/general", {
        method: "POST",
        sessionCookie: "sess-503",
        body: JSON.stringify({ k: "v" }),
      }),
      turbo,
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(await res.json()).toMatchObject({ code: "WRITE_LANE_UNAVAILABLE" });

    // Non-/api/ path throwing inside serveWarmCollectionWrite rethrows instead of wrapping in JSON
    mocks.wafInspect.mockReturnValueOnce({ blocked: true, reason: "bad" });
    await expect(
      serveWarmCollectionWrite(
        makeWriteEvent("/admin/posts", { method: "POST", sessionCookie: "sess-503" }),
        turbo,
      ),
    ).rejects.toThrow("bad");
  });

  it("falls through when multi-tenant is enabled and tenant cannot be resolved, and admits authorized non-admin editors", async () => {
    const resolve = vi.fn().mockResolvedValue(new Response("fell-through", { status: 200 }));

    // Multi-tenant enabled + null tenant on both collection & graphql lanes -> falls through
    mocks.multiTenant = true;
    setTurboAuthContext(
      "sess-mt-null",
      { _id: "a1", role: "admin", isAdmin: true } as never,
      [],
      null,
    );

    await tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts", {
        method: "POST",
        sessionCookie: "sess-mt-null",
      }),
      resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(1);

    await tryGraphqlWriteLane({
      event: makeWriteEvent("/api/graphql", {
        method: "POST",
        sessionCookie: "sess-mt-null",
      }),
      resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(2);

    // Non-admin editor with collections:write bitmask admitted on simple write
    mocks.multiTenant = false;
    setTurboAuthContext(
      "sess-editor-ok",
      { _id: "ed-1", role: "editor" } as never,
      [],
      null,
      PERMISSION_BITS["collections:write"],
      getRoleBitsetVersion(),
    );
    mocks.create.mockResolvedValueOnce({ success: true, data: { _id: "ed-doc" } });
    const edRes = await tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts", {
        method: "POST",
        sessionCookie: "sess-editor-ok",
        body: JSON.stringify({ title: "Editor Write" }),
      }),
      resolve,
    });
    expect(edRes.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("executes tryGraphqlWriteLane success, __graphqlIsRead audit skip, error envelope, and header template cache eviction", async () => {
    setTurboAuthContext(
      "sess-gql",
      { _id: "a-gql", role: "admin", isAdmin: true } as never,
      [],
      null,
    );
    const resolve = vi.fn();

    // 1. Mutation success -> records audit entry
    mocks.graphqlPost.mockImplementationOnce(async (ev: RequestEvent) => {
      const locals = ev.locals as unknown as { __graphqlSecurityHeaders?: Record<string, string> };
      expect(locals.__graphqlSecurityHeaders).toBeDefined();
      return new Response('{"data":{"createPost":{"id":"1"}}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const mutRes = await tryGraphqlWriteLane({
      event: makeWriteEvent("/api/graphql", {
        method: "POST",
        sessionCookie: "sess-gql",
        body: JSON.stringify({ query: "mutation { createPost { id } }" }),
      }),
      resolve,
    });
    expect(mutRes.status).toBe(200);
    expect(mutRes.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(mocks.recordAuditEntry).toHaveBeenCalledTimes(1);

    // 2. Read query marked __graphqlIsRead -> skips audit entry
    mocks.graphqlPost.mockImplementationOnce(async (ev: RequestEvent) => {
      (ev.locals as unknown as { __graphqlIsRead?: boolean }).__graphqlIsRead = true;
      return new Response('{"data":{"posts":[]}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const readRes = await tryGraphqlWriteLane({
      event: makeWriteEvent("/api/graphql", {
        method: "POST",
        sessionCookie: "sess-gql",
        body: JSON.stringify({ query: "query { posts { id } }" }),
      }),
      resolve,
    });
    expect(readRes.status).toBe(200);
    expect(mocks.recordAuditEntry).toHaveBeenCalledTimes(1);

    // 3. Handler throws -> caught and returned as API_WRITE error envelope
    mocks.graphqlPost.mockRejectedValueOnce(new Error("GraphQL engine boom"));
    const errRes = await tryGraphqlWriteLane({
      event: makeWriteEvent("/api/graphql", {
        method: "POST",
        sessionCookie: "sess-gql",
        body: JSON.stringify({ query: "mutation { fail }" }),
      }),
      resolve,
    });
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(mocks.recordAuditEntry).toHaveBeenCalledTimes(2);

    // 4. Exercise WRITE_HEADER_TEMPLATES eviction (> 32 distinct origins)
    for (let i = 0; i < 34; i++) {
      mocks.graphqlPost.mockResolvedValueOnce(
        new Response('{"data":{}}', {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const r = await tryGraphqlWriteLane({
        event: makeWriteEvent("/api/graphql", {
          method: "POST",
          sessionCookie: "sess-gql",
          headers: { origin: `https://origin-${i}.example.test` },
          body: JSON.stringify({ query: "{ __typename }" }),
        }),
        resolve,
      });
      expect(r.status).toBe(200);
    }
  });

  it("stamps x-srv-dur and x-srv-split when SVELTY_SRV_DUR=1 and SVELTY_SRV_SPLIT=1", async () => {
    process.env.SVELTY_SRV_DUR = "1";
    process.env.SVELTY_SRV_SPLIT = "1";
    vi.resetModules();

    const freshTurbo = await import("@src/hooks/handle-turbo-get");
    const freshWrite = await import("@src/hooks/handle-collection-write-lane");
    const freshState = await import("@src/stores/system/state.svelte.ts");

    freshState.setSystemState("READY");
    freshTurbo.clearTurboAuthCache();
    freshTurbo.setTurboAuthContext(
      "sess-timing",
      { _id: "a-t", role: "admin", isAdmin: true } as never,
      [],
      null,
    );

    mocks.create.mockResolvedValueOnce({ success: true, data: { _id: "timed-1" } });
    const resolve = vi.fn();
    const res = await freshWrite.tryCollectionWriteLane({
      event: makeWriteEvent("/api/collections/posts", {
        method: "POST",
        sessionCookie: "sess-timing",
        body: JSON.stringify({ title: "Timed" }),
      }),
      resolve,
    });

    expect(res.status).toBe(201);
    expect(res.headers.get("x-srv-dur")).toMatch(/^\d+\.\d{2}$/);
    const split = res.headers.get("x-srv-split") ?? "";
    expect(split).toContain("security=");
    expect(split).toContain("parse=");
    expect(split).toContain("persist=");
    expect(split).toContain("serve=");

    // Also stamp timing headers on GraphQL write lane
    mocks.graphqlPost.mockResolvedValueOnce(
      new Response('{"data":{}}', { status: 200, headers: { "content-type": "application/json" } }),
    );
    const gqlRes = await freshWrite.tryGraphqlWriteLane({
      event: makeWriteEvent("/api/graphql", {
        method: "POST",
        sessionCookie: "sess-timing",
        body: JSON.stringify({ query: "mutation { ping }" }),
      }),
      resolve,
    });
    expect(gqlRes.status).toBe(200);
    expect(gqlRes.headers.get("x-srv-dur")).toMatch(/^\d+\.\d{2}$/);
    expect(gqlRes.headers.get("x-srv-split")).toContain("security=");

    freshTurbo.clearTurboAuthCache();
  });
});

describe("fast-lane.server.ts transport facades, read/write lanes, and async error handling", () => {
  const readLaneMock = {
    isSimpleCollectionRead: vi.fn(),
    tryCollectionReadLane: vi.fn(),
  };
  const writeLaneMock = {
    tryCollectionWriteLane: vi.fn(),
    tryGraphqlWriteLane: vi.fn(),
  };
  let laneServingAllowed = true;

  async function loadFastLaneModule() {
    vi.resetModules();
    vi.doMock("@src/hooks/handle-collection-read-lane", () => ({
      isSimpleCollectionRead: readLaneMock.isSimpleCollectionRead,
      tryCollectionReadLane: readLaneMock.tryCollectionReadLane,
    }));
    vi.doMock("@src/hooks/handle-collection-write-lane", () => ({
      tryCollectionWriteLane: writeLaneMock.tryCollectionWriteLane,
      tryGraphqlWriteLane: writeLaneMock.tryGraphqlWriteLane,
    }));
    vi.doMock("@src/hooks/lane-state-gate", () => ({
      isLaneServingAllowed: () => laneServingAllowed,
    }));
    return import("@src/hooks/fast-lane.server");
  }

  beforeEach(() => {
    laneServingAllowed = true;
    readLaneMock.isSimpleCollectionRead.mockReset().mockReturnValue(true);
    readLaneMock.tryCollectionReadLane.mockReset();
    writeLaneMock.tryCollectionWriteLane.mockReset();
    writeLaneMock.tryGraphqlWriteLane.mockReset();
    process.env.SVELTY_FAST_LANE = "1";
    process.env.SVELTY_FAST_LANE_WRITE = "1";
    delete process.env.BENCH_VERIFY_RAW;
  });

  afterEach(() => {
    vi.doUnmock("@src/hooks/handle-collection-read-lane");
    vi.doUnmock("@src/hooks/handle-collection-write-lane");
    vi.doUnmock("@src/hooks/lane-state-gate");
    delete (globalThis as unknown as RegistryHost).__SVELTY_FAST_LANES__;
    delete process.env.SVELTY_FAST_LANE;
    delete process.env.SVELTY_FAST_LANE_WRITE;
    delete process.env.BENCH_VERIFY_RAW;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("exercises FastRequestHeaders (.get/.has/.forEach/[Symbol.iterator]), FastLaneUrl (.searchParams/.href), and cookieLookup caching", async () => {
    const mod = await loadFastLaneModule();
    mod.installFastLanes();
    const dispatch = (globalThis as unknown as RegistryHost).__SVELTY_FAST_LANES__!;

    let capturedCheck: Record<string, unknown> = {};
    readLaneMock.tryCollectionReadLane.mockImplementation(({ event }: { event: RequestEvent }) => {
      const headers = event.request.headers;
      const url = event.url;
      const iterated: Array<[string, string]> = [];
      for (const pair of headers) {
        iterated.push(pair);
      }
      const forEachEntries: Array<[string, string]> = [];
      headers.forEach((v, k) => forEachEntries.push([k, v]));

      // Access searchParams twice to exercise lazy creation + cached return
      const sp1 = url.searchParams;
      const sp2 = url.searchParams;

      capturedCheck = {
        hasExact: headers.has("x-custom"),
        hasMixedCase: headers.has("X-Custom"),
        hasAbsent: headers.has("x-missing"),
        getArray: headers.get("accept"),
        getMixedCase: headers.get("X-Custom"),
        getAbsent: headers.get("x-missing"),
        iterated,
        forEachEntries,
        sameSearchParamsRef: sp1 === sp2,
        pageParam: sp1.get("page"),
        href: url.href,
        hostname: url.hostname,
        cookieA: event.cookies.get("a"),
        cookieB: event.cookies.get("b"),
        cookieMissing: event.cookies.get("nope"),
      };
      // Zero-copy fastHeaders path (liveHeaders.__backingRecord === __fastHeaders)
      const backing: Record<string, string | string[]> = { "content-type": "application/json" };
      const fastHeaders = createFastHeaders(backing);
      return {
        status: 200,
        headers: fastHeaders,
        __fastHeaders: backing,
        __fastBody: '{"ok":true}',
      } as unknown as Response;
    });

    const res = await dispatch({
      method: "GET",
      url: "/api/collections/posts?page=2&limit=10",
      origin: "https://cms.example.com:8443",
      headers: {
        "x-custom": "val1",
        accept: ["application/json", "text/plain"],
        cookie: "malformed; =skip; a=1; b=two",
        "x-undefined": undefined,
      },
    });

    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    expect(res?.headers["x-svelty-lane"]).toBe("API_READ");
    expect(res?.headers["content-length"]).toBe("11");
    expect(res?.body).toBe('{"ok":true}');

    expect(capturedCheck.hasExact).toBe(true);
    expect(capturedCheck.hasMixedCase).toBe(true);
    expect(capturedCheck.hasAbsent).toBe(false);
    expect(capturedCheck.getArray).toBe("application/json, text/plain");
    expect(capturedCheck.getMixedCase).toBe("val1");
    expect(capturedCheck.getAbsent).toBeNull();
    expect(capturedCheck.sameSearchParamsRef).toBe(true);
    expect(capturedCheck.pageParam).toBe("2");
    expect(capturedCheck.href).toBe(
      "https://cms.example.com:8443/api/collections/posts?page=2&limit=10",
    );
    expect(capturedCheck.hostname).toBe("cms.example.com");
    expect(capturedCheck.cookieA).toBe("1");
    expect(capturedCheck.cookieB).toBe("two");
    expect(capturedCheck.cookieMissing).toBeUndefined();
    expect(capturedCheck.iterated).toEqual([
      ["x-custom", "val1"],
      ["accept", "application/json, text/plain"],
      ["cookie", "malformed; =skip; a=1; b=two"],
    ]);
    expect(capturedCheck.forEachEntries).toEqual(capturedCheck.iterated);

    // Repeat with identical cookie header & origin to exercise lastCookieHeader + parseOriginCached hits
    // and empty query string (EMPTY_SEARCH_PARAMS) + HEAD method + 304 empty body
    readLaneMock.tryCollectionReadLane.mockReturnValueOnce(
      new Response(null, { status: 304, headers: { etag: '"v1"' } }),
    );
    const res304 = await dispatch({
      method: "HEAD",
      url: "/api/collections/posts",
      origin: "https://cms.example.com:8443",
      headers: { cookie: "malformed; =skip; a=1; b=two" },
    });
    expect(res304?.status).toBe(304);
    expect(res304?.body).toBe("");
    expect(res304?.headers["content-length"]).toBeUndefined();
    expect(res304?.headers["etag"]).toBe('"v1"');
  });

  it("handles collectionReadLane sync/async fall-through, 204, Buffer body, schemeless origin, and BENCH_VERIFY_RAW=1", async () => {
    process.env.BENCH_VERIFY_RAW = "1";
    const mod = await loadFastLaneModule();
    mod.installFastLanes();
    const dispatch = (globalThis as unknown as RegistryHost).__SVELTY_FAST_LANES__!;

    // 1. isSimpleCollectionRead returns false -> declines
    readLaneMock.isSimpleCollectionRead.mockReturnValueOnce(false);
    await expect(
      dispatch({ method: "GET", url: "/api/collections/search", origin: "localhost", headers: {} }),
    ).resolves.toBeNull();

    // 2. Synchronous FALL_THROUGH (returns resolve()) and null -> declines
    readLaneMock.tryCollectionReadLane.mockImplementationOnce(
      ({ resolve }: { resolve: (e: unknown) => Promise<Response> }) => resolve({}),
    );
    await expect(
      dispatch({ method: "GET", url: "/api/collections/posts", origin: "localhost", headers: {} }),
    ).resolves.toBeNull();

    readLaneMock.tryCollectionReadLane.mockReturnValueOnce(null);
    await expect(
      dispatch({ method: "GET", url: "/api/collections/posts", origin: "localhost", headers: {} }),
    ).resolves.toBeNull();

    // 3. Async Promise resolving to Response with Uint8Array __fastBody & BENCH_VERIFY_RAW header
    const bytes = new Uint8Array([123, 125]);
    readLaneMock.tryCollectionReadLane.mockResolvedValueOnce(
      Object.assign(
        new Response(bytes, { status: 200, headers: { "content-type": "application/json" } }),
        {
          __fastBody: bytes,
        },
      ),
    );
    const asyncRes = await dispatch({
      method: "GET",
      url: "/api/collections/posts",
      origin: "http://127.0.0.1",
      headers: {},
    });
    expect(asyncRes?.status).toBe(200);
    expect(asyncRes?.headers["x-fast-lane-served"]).toBe("1");
    expect(asyncRes?.headers["content-length"]).toBe("2");
    expect(asyncRes?.body).toBeInstanceOf(Uint8Array);

    // 4. 204 No Content response
    readLaneMock.tryCollectionReadLane.mockReturnValueOnce(new Response(null, { status: 204 }));
    const res204 = await dispatch({
      method: "GET",
      url: "/api/collections/posts",
      origin: "http://127.0.0.1",
      headers: {},
    });
    expect(res204?.status).toBe(204);
    expect(res204?.body).toBe("");
    expect(res204?.headers["content-length"]).toBeUndefined();
  });

  it("serializes all Set-Cookie options via FastWriteCookies and decodes Buffer/Uint8Array with single read", async () => {
    const mod = await loadFastLaneModule();
    mod.installFastLanes();
    const dispatch = (globalThis as unknown as RegistryHost).__SVELTY_FAST_LANES__!;

    // 1. Missing readBody declines write lane
    await expect(
      dispatch({
        method: "POST",
        url: "/api/collections/posts",
        origin: "http://127.0.0.1",
        headers: {},
      }),
    ).resolves.toBeNull();

    // 2. FastWriteCookies .get() and .set() with all options + Buffer body + cached _bodyPromise
    const readBody = vi.fn(async () => Buffer.from(JSON.stringify({ name: "buf" }), "utf8"));
    let cookieReadVal: string | undefined;
    writeLaneMock.tryCollectionWriteLane.mockImplementationOnce(
      async ({ event }: { event: RequestEvent }) => {
        cookieReadVal = event.cookies.get("session");
        event.cookies.set("rl_token", "abc123", {
          path: "/",
          domain: "cms.example.com",
          maxAge: 3600,
          httpOnly: true,
          secure: true,
          sameSite: "strict",
        });
        event.cookies.set("minimal", "v");
        // Calling text() and json() shares the same underlying readBody() promise
        const text = await event.request.text();
        const parsed = (await event.request.json()) as { name: string };
        return new Response(JSON.stringify({ text, name: parsed.name }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const out = await dispatch({
      method: "POST",
      url: "/api/collections/posts",
      origin: "http://127.0.0.1",
      headers: { cookie: "session=s-cookie-1" },
      clientAddress: "127.0.0.1",
      readBody,
    });

    expect(cookieReadVal).toBe("s-cookie-1");
    expect(readBody).toHaveBeenCalledTimes(1);
    expect(out?.status).toBe(201);
    expect(out?.headers["set-cookie"]).toEqual([
      "rl_token=abc123; Path=/; Domain=cms.example.com; Max-Age=3600; HttpOnly; Secure; SameSite=strict",
      "minimal=v",
    ]);

    // 3. Preserves snapshot set-cookie when liveHeaders also has set-cookie
    writeLaneMock.tryCollectionWriteLane.mockImplementationOnce(async () => {
      const snapshot: Record<string, string | string[]> = {
        "content-type": "application/json",
        "set-cookie": ["snap=1"],
      };
      const res = new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": "live=2" },
      });
      (res as unknown as { __fastHeaders: Record<string, string | string[]> }).__fastHeaders =
        snapshot;
      return res;
    });
    const mergedOut = await dispatch({
      method: "PUT",
      url: "/api/collections/posts/1",
      origin: "http://127.0.0.1",
      headers: { cookie: "session=s-cookie-1" },
      readBody: async () => new Uint8Array(),
    });
    expect(mergedOut?.headers["set-cookie"]).toEqual(["snap=1"]);
  });

  it("preserves a 413 body-cap rejection as PAYLOAD_TOO_LARGE", async () => {
    const mod = await loadFastLaneModule();
    mod.installFastLanes();
    const dispatch = (globalThis as unknown as RegistryHost).__SVELTY_FAST_LANES__!;
    const capError = Object.assign(new Error("Request body too large"), {
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
    });

    writeLaneMock.tryCollectionWriteLane.mockImplementationOnce(
      async ({ event }: { event: RequestEvent }) => {
        await event.request.json();
      },
    );
    const res = await dispatch({
      method: "POST",
      url: "/api/collections/posts",
      origin: "http://127.0.0.1",
      headers: { cookie: "session=s-cookie-1" },
      readBody: async () => {
        throw capError;
      },
    });

    expect(res?.status).toBe(413);
    expect(JSON.parse(String(res?.body))).toMatchObject({
      success: false,
      code: "PAYLOAD_TOO_LARGE",
    });
  });

  it("returns null when write lane throws before reading body, and 500 JSON when throwing after body read", async () => {
    const mod = await loadFastLaneModule();
    mod.installFastLanes();
    const dispatch = (globalThis as unknown as RegistryHost).__SVELTY_FAST_LANES__!;

    // 1. Throws BEFORE reading body -> safe fall-through (null)
    const unreadSpy = vi.fn(async () => new TextEncoder().encode("{}"));
    writeLaneMock.tryCollectionWriteLane.mockRejectedValueOnce(new Error("pre-body failure"));
    await expect(
      dispatch({
        method: "POST",
        url: "/api/collections/posts",
        origin: "http://127.0.0.1",
        headers: { cookie: "session=s-cookie-1" },
        readBody: unreadSpy,
      }),
    ).resolves.toBeNull();
    expect(unreadSpy).not.toHaveBeenCalled();

    // 2. Throws AFTER reading body -> 500 JSON (cannot replay consumed stream)
    const readSpy = vi.fn(async () => new TextEncoder().encode('{"x":1}'));
    writeLaneMock.tryCollectionWriteLane.mockImplementationOnce(
      async ({ event }: { event: RequestEvent }) => {
        await event.request.json();
        throw new Error("post-body crash");
      },
    );
    const errRes = await dispatch({
      method: "POST",
      url: "/api/collections/posts",
      origin: "http://127.0.0.1",
      headers: { cookie: "session=s-cookie-1" },
      readBody: readSpy,
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(errRes).toEqual({
      status: 500,
      headers: { "content-type": "application/json", "x-svelty-lane": "API_WRITE" },
      body: '{"success":false,"message":"Internal error"}',
    });

    // 3. GraphQL URL with query string matches graphqlWriteLane
    writeLaneMock.tryGraphqlWriteLane.mockImplementationOnce(
      async ({ event }: { event: RequestEvent }) => {
        expect(event.request.url).toBe("http://127.0.0.1/api/graphql?op=Create");
        return new Response('{"data":{}}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    const gqlRes = await dispatch({
      method: "POST",
      url: "/api/graphql?op=Create",
      origin: "http://127.0.0.1",
      headers: { cookie: "session=s-cookie-1" },
      readBody: async () => new TextEncoder().encode('{"query":"{ __typename }"}'),
    });
    expect(gqlRes?.status).toBe(200);
  });

  it("exercises finishAsyncLanes error fallbacks (sync/async throws) and production stderr write", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("NODE_ENV", "production");

    const mod = await loadFastLaneModule();
    mod.resetFastLanesForTest();

    // Lane 0: throws synchronously (non-Error value)
    mod.registerFastLane(() => {
      throw "sync-lane-string-error";
    });
    // Lane 1: rejects asynchronously (Error)
    mod.registerFastLane(async () => {
      throw new Error("async-lane-1-boom");
    });
    // Lane 2: inside finishAsyncLanes, throws synchronously (Error)
    mod.registerFastLane(() => {
      throw new Error("sync-inside-finish-boom");
    });
    // Lane 3: inside finishAsyncLanes, rejects asynchronously (non-Error)
    mod.registerFastLane(async () => {
      throw "async-inside-finish-string";
    });
    // Lane 4: inside finishAsyncLanes, succeeds
    mod.registerFastLane(async () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"winner":4}',
    }));

    mod.installFastLanes();
    expect(stderrSpy).toHaveBeenCalledWith("[FastLane] 5 lane(s) registered\n");

    const dispatch = (globalThis as unknown as RegistryHost).__SVELTY_FAST_LANES__!;
    const out = await dispatch({
      method: "GET",
      url: "/api/custom",
      origin: "http://127.0.0.1",
      headers: {},
    });
    expect(out).toEqual({
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"winner":4}',
    });

    // Synchronous winning lane returns immediately via Promise.resolve(raw)
    mod.resetFastLanesForTest();
    mod.registerFastLane(() => ({
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "sync-hit",
    }));
    const syncOut = await dispatch({
      method: "GET",
      url: "/api/sync",
      origin: "http://127.0.0.1",
      headers: {},
    });
    expect(syncOut?.body).toBe("sync-hit");
  });
});
