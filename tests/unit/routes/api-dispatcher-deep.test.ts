/**
 * @file tests/unit/routes/api-dispatcher-deep.test.ts
 * @description Deep unit tests for the catch-all API dispatcher (`src/routes/api/[...path]/+server.ts`).
 *
 * Features:
 * - All exported HTTP verbs (GET, POST, PUT, PATCH, DELETE, OPTIONS) and `/api/v1/` version stripping
 * - Empty namespace 404, super-admin tenantId override (403/400/200), owner tenant backstop
 * - Direct `/api/system/health` fast path (healthy 200, initializing 200, disconnected 533)
 * - DB adapter reconnection & 503 unavailable, last-chance session cookie hydration (valid & expired)
 * - `_checkEndpointPermission` complete matrix (exempt auth paths, MFA enforcement, SCIM, GDPR,
 *   forms, user self-service, collection actions, media TUS DELETE, wildcard, 64-bit bitmask, dashboard alias)
 * - CSRF enforcement on non-public & commerce mutations vs Stripe webhook / API-key / API-token bypass
 * - L1 cache HITs (tuple, Uint8Array buffer, legacy string, JSON object)
 * - Plugin route dispatch (disabled 403, public, capability check 401/403/200, admin)
 * - Dynamic handler loading, unavailable handler 404, invalid non-Response handler 500
 * - GET 200 ETag generation & 304 (COL-304, CONTENT-304, stashed apiBody, text read, empty body fallback)
 * - Streaming response passthrough, apiHandler 413 guard, BENCHMARK_DEBUG logging, frozen exports
 * - L1 turbo warm: collection GETs are warmed, workflow state GETs never are
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, type RequestEvent } from "@sveltejs/kit";

const dispMocks = vi.hoisted(() => ({
  isDbConnected: vi.fn(() => true),
  getDbInitPromise: vi.fn(async () => undefined),
  getDb: vi.fn() as ReturnType<typeof vi.fn>,
  overallState: "READY" as string,
  systemReady: true,
  multiTenant: false,
  cacheGetSync: vi.fn(() => null as unknown),
  pluginGetState: vi.fn(),
  pluginGetMeta: vi.fn(),
  applyTestBypass: vi.fn((_req: Request, _locals: App.Locals) => false),
  handleSettingsRoutes: vi.fn(),
  handleCollectionsRoutes: vi.fn(),
  handleSystemRoutes: vi.fn(),
  handleFormsRoutes: vi.fn(),
  handleCommerceRoutes: vi.fn(),
  handleStripeRoutes: vi.fn(),
  handleTestingRoutes: vi.fn(),
  handleAuthUserRoutes: vi.fn(),
  handleMediaRoutes: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    crud: { findMany: vi.fn().mockResolvedValue({ success: true, data: [] }) },
    auth: {},
  },
  isDbConnected: dispMocks.isDbConnected,
  getDbInitPromise: dispMocks.getDbInitPromise,
  getDb: dispMocks.getDb,
  getPrivateEnv: vi.fn(() => ({ CONCURRENT_UPLOAD_SIZE: 2 })),
  loadPrivateConfig: vi.fn(() => ({})),
}));

vi.mock("@src/stores/system/state.svelte.ts", () => ({
  getOverallState: () => dispMocks.overallState,
  isSystemReady: () => dispMocks.systemReady,
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => dispMocks.multiTenant,
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    getSync: dispMocks.cacheGetSync,
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
    clearByTags: vi.fn(async () => undefined),
    clearByPattern: vi.fn(async () => undefined),
    getCollectionEpoch: vi.fn(() => 0),
  },
}));

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    getPluginState: dispMocks.pluginGetState,
    get: dispMocks.pluginGetMeta,
  },
}));

vi.mock("@utils/test-bypass.server", () => ({
  applyTestBypassFromRequest: dispMocks.applyTestBypass,
}));

vi.mock("@src/routes/api/[...path]/handlers/system", () => ({
  handleSettingsRoutes: dispMocks.handleSettingsRoutes,
  handleSystemRoutes: dispMocks.handleSystemRoutes,
  handleHealthRoutes: vi.fn(),
  handleAiRoutes: vi.fn(),
  handleAiBuilderRoutes: vi.fn(),
  handleAutomationRoutes: vi.fn(),
  handleWorkflowRoutes: vi.fn(),
  handleExportRoutes: vi.fn(),
  handleImportRoutes: vi.fn(),
  handleThemeRoutes: vi.fn(),
  handlePreferenceRoutes: vi.fn(),
  handleDatabaseRoutes: vi.fn(),
  handleLogsRoutes: vi.fn(),
  handleWebhookRoutes: vi.fn(),
  handleSystemVirtualFolderRoutes: vi.fn(),
  handleVersionRoutes: vi.fn(),
  handleSystemJobRoutes: vi.fn(),
  handlePluginSettingsRoutes: vi.fn(),
}));

vi.mock("@src/routes/api/[...path]/handlers/collections", () => ({
  handleCollectionsRoutes: dispMocks.handleCollectionsRoutes,
}));

vi.mock("@src/routes/api/[...path]/handlers/auth", () => ({
  handleAuthUserRoutes: dispMocks.handleAuthUserRoutes,
  handlePermissionRoutes: vi.fn(),
  handleGdprRoutes: vi.fn(),
}));

vi.mock("@src/routes/api/[...path]/handlers/media", () => ({
  handleMediaRoutes: dispMocks.handleMediaRoutes,
}));

vi.mock("@src/routes/api/[...path]/handlers/forms", () => ({
  handleFormsRoutes: dispMocks.handleFormsRoutes,
}));

vi.mock("@src/routes/api/[...path]/handlers/commerce", () => ({
  handleCommerceRoutes: dispMocks.handleCommerceRoutes,
  handleStripeRoutes: dispMocks.handleStripeRoutes,
}));

vi.mock("@src/routes/api/[...path]/handlers/testing", () => ({
  handleTestingRoutes: dispMocks.handleTestingRoutes,
}));

vi.mock("@src/routes/api/[...path]/handlers/utility", () => ({
  // Deliberately omit `handleUtilityRoutes` to exercise API_ENDPOINT_NOT_AVAILABLE 404
  handleUtilityRoutes: undefined,
}));

import {
  _API_NAMESPACE_KEYS,
  _checkEndpointPermission,
  _ENDPOINT_PERMISSIONS,
  _handler,
  DELETE,
  GET,
  OPTIONS,
  PATCH,
  POST,
  PUT,
} from "@src/routes/api/[...path]/+server";
import { pluginRouteRegistry } from "@src/plugins/plugin-route-registry";
import { responseCache, generateContentEtag } from "@src/services/cache/response-cache";
import { PERMISSION_BITS } from "@src/databases/auth/permission-bitmask";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { API_MAX_BODY_SIZE_BYTES } from "@utils/api-body-limits";
import { createMockRequestEvent } from "../utils/mock-event";

describe("Catch-all API Dispatcher (+server.ts) deep coverage", () => {
  const defaultDbAdapter = {
    isConnected: () => true,
    crud: { findMany: vi.fn(async () => ({ success: true, data: [] })) },
    auth: {
      getSessionTokenData: vi.fn(),
      getUserById: vi.fn(),
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    pluginRouteRegistry.clear();
    await responseCache.clearLocal();
    dispMocks.isDbConnected.mockReturnValue(true);
    dispMocks.getDbInitPromise.mockResolvedValue(undefined);
    dispMocks.getDb.mockReturnValue(defaultDbAdapter);
    dispMocks.overallState = "READY";
    dispMocks.systemReady = true;
    dispMocks.multiTenant = false;
    dispMocks.cacheGetSync.mockReturnValue(null);
    dispMocks.pluginGetState.mockReset();
    dispMocks.pluginGetMeta.mockReset();
    dispMocks.applyTestBypass.mockReturnValue(false);
    dispMocks.handleSettingsRoutes.mockReset().mockImplementation(async () => json({ ok: true }));
    dispMocks.handleCollectionsRoutes
      .mockReset()
      .mockImplementation(async () => json({ items: [] }));
    dispMocks.handleSystemRoutes.mockReset().mockImplementation(async () => json({ ok: true }));
    dispMocks.handleFormsRoutes
      .mockReset()
      .mockImplementation(async () => json({ submitted: true }, { status: 201 }));
    dispMocks.handleCommerceRoutes.mockReset().mockImplementation(async () => json({ cart: true }));
    dispMocks.handleStripeRoutes
      .mockReset()
      .mockImplementation(async () => json({ received: true }));
    dispMocks.handleTestingRoutes
      .mockReset()
      .mockImplementation(async () => json({ seeded: true }));
    dispMocks.handleAuthUserRoutes.mockReset().mockImplementation(async () => json({ user: true }));
    dispMocks.handleMediaRoutes.mockReset().mockImplementation(async () => json({ media: true }));
    delete process.env.BENCHMARK_DEBUG;
    delete process.env.TEST_MODE;
  });

  afterEach(() => {
    pluginRouteRegistry.clear();
    vi.unstubAllEnvs();
    delete process.env.BENCHMARK_DEBUG;
    delete process.env.TEST_MODE;
  });

  it("exposes frozen namespace keys and endpoint permissions, and routes all HTTP verbs with /v1/ stripping", async () => {
    expect(Object.isFrozen(_API_NAMESPACE_KEYS)).toBe(true);
    expect(_API_NAMESPACE_KEYS).toContain("collections");
    expect(_ENDPOINT_PERMISSIONS.collections).toBeDefined();

    // Empty namespace -> 404 Not Found
    const emptyRes = await GET(
      createMockRequestEvent({ url: "http://localhost/api/", method: "GET" }),
    );
    expect(emptyRes.status).toBe(404);
    expect(await emptyRes.text()).toBe("Not Found");

    // Versioned /api/v1/settings routes through all verbs (GET, POST, PUT, PATCH, DELETE, OPTIONS)
    const verbs: Array<["GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS", typeof GET]> = [
      ["GET", GET],
      ["POST", POST],
      ["PUT", PUT],
      ["PATCH", PATCH],
      ["DELETE", DELETE],
      ["OPTIONS", OPTIONS],
    ];
    for (const [method, handlerFn] of verbs) {
      dispMocks.handleSettingsRoutes.mockResolvedValueOnce(
        json({ method }, { status: method === "POST" ? 201 : 200 }),
      );
      const res = await handlerFn(
        createMockRequestEvent({ url: "http://localhost/api/v1/settings", method }),
      );
      expect(res.status).toBe(method === "POST" ? 201 : 200);
      expect(res.headers.get("X-API-Version")).toBe("1");
      expect(await res.json()).toEqual({ method });
    }
  });

  it("handles direct /api/system/health fast-path states (healthy 200, initializing 200, disconnected 533)", async () => {
    dispMocks.isDbConnected.mockReturnValue(true);
    dispMocks.overallState = "READY";
    dispMocks.systemReady = true;
    const healthy = await GET(
      createMockRequestEvent({ path: "system/health", user: null, bypass: false }),
    );
    expect(healthy.status).toBe(200);
    const healthyBody = await healthy.json();
    expect(healthyBody).toMatchObject({
      status: "healthy",
      overallStatus: "READY",
      ready: true,
    });
    expect(healthyBody).not.toHaveProperty("database");

    dispMocks.overallState = "INITIALIZING";
    dispMocks.systemReady = false;
    const booting = await GET(
      createMockRequestEvent({ path: "system/health", user: null, bypass: false }),
    );
    expect(booting.status).toBe(200);
    const bootingBody = await booting.json();
    expect(bootingBody).toMatchObject({
      status: "initializing",
      overallStatus: "INITIALIZING",
      ready: false,
    });
    expect(bootingBody).not.toHaveProperty("database");

    dispMocks.isDbConnected.mockReturnValue(false);
    const down = await GET(
      createMockRequestEvent({ path: "system/health", user: null, bypass: false }),
    );
    expect(down.status).toBe(533);
    const downBody = await down.json();
    expect(downBody).toMatchObject({ status: "initializing", ready: false });
    expect(downBody).not.toHaveProperty("database");
  });

  it("enforces master-only tenantId query override validation (403 non-master, 400 invalid, 200 master)", async () => {
    // Non-super-admin rejected with 403. The fixture is tenant-bound on purpose:
    // global authority is admin + no tenant binding, never a role string.
    const forbidden = await GET(
      createMockRequestEvent({
        url: "http://localhost/api/settings?tenantId=acme",
        user: { _id: "u1", role: "admin", isAdmin: true, tenantId: "t1" },
      }),
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: "FORBIDDEN" });

    // Master admin (tenantless + global admin role row) with invalid characters
    // is rejected with 400 — the claim is valid, the tenant string is not.
    const badFormat = await GET(
      createMockRequestEvent({
        url: "http://localhost/api/settings?tenantId=../evil",
        user: { _id: "sa1", role: "admin", isAdmin: true, tenantId: null },
      }),
    );
    expect(badFormat.status).toBe(400);
    expect(await badFormat.json()).toMatchObject({ code: "INVALID_TENANT_ID" });

    // Master admin with a valid tenantId overrides locals.tenantId
    const okEvent = createMockRequestEvent({
      url: "http://localhost/api/settings?tenantId=tenant_acme-2",
      user: { _id: "sa1", role: "admin", isAdmin: true, tenantId: null },
      tenantId: "t1",
    });
    const okRes = await GET(okEvent);
    expect(okRes.status).toBe(200);
    expect(okEvent.locals.tenantId).toBe("tenant_acme-2");
    expect(dispMocks.handleSettingsRoutes).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "tenant_acme-2",
      ["settings"],
    );
  });

  it("rejects the tenantId override for a tenant-bound principal whose role string is super-admin", async () => {
    // Regression: the override used to key off the literal role string, which a
    // tenant admin could write through POST /api/user/create-user. Scope, not
    // the string, is the authority now.
    const res = await GET(
      createMockRequestEvent({
        url: "http://localhost/api/settings?tenantId=tenant_other",
        user: { _id: "ta1", role: "super-admin", isAdmin: true, tenantId: "tenant-a" },
        tenantId: "tenant-a",
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects a tenant admin on a state-changing request with ?tenantId=<other>", async () => {
    const res = await POST(
      createMockRequestEvent({
        method: "POST",
        url: "http://localhost/api/settings?tenantId=tenant_other",
        user: { _id: "ta1", role: "admin", isAdmin: true, tenantId: "tenant-a" },
        tenantId: "tenant-a",
        body: { any: "thing" },
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  it("keeps tenant isolation symmetric: a tenant-B admin cannot reach tenant A", async () => {
    const res = await GET(
      createMockRequestEvent({
        url: "http://localhost/api/settings?tenantId=tenant-a",
        user: { _id: "tb1", role: "admin", isAdmin: true, tenantId: "tenant-b" },
        tenantId: "tenant-b",
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects a tenantless admin whose role row cannot be resolved (fail closed)", async () => {
    const res = await GET(
      createMockRequestEvent({
        url: "http://localhost/api/settings?tenantId=tenant_other",
        user: { _id: "ghost", role: "admin", isAdmin: true, tenantId: null },
        tenantId: "t1",
        roles: [],
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  it("reacquires disconnected DB adapter, returns 503 if unavailable, and hydrates session cookies", async () => {
    // 1. Disconnected adapter triggers getDbInitPromise + getDb()
    dispMocks.isDbConnected.mockReturnValueOnce(false);
    dispMocks.getDb.mockReturnValueOnce(defaultDbAdapter);
    const reconnected = await GET(
      createMockRequestEvent({
        path: "settings",
        dbAdapter: { isConnected: () => false },
      }),
    );
    expect(reconnected.status).toBe(200);
    expect(dispMocks.getDbInitPromise).toHaveBeenCalledTimes(1);
    expect(dispMocks.getDb).toHaveBeenCalledTimes(1);

    // 2. Null adapter after refresh -> 503 Database unavailable
    dispMocks.getDb.mockReturnValueOnce(null);
    const unavail = await GET(
      createMockRequestEvent({
        path: "settings",
        dbAdapter: { isConnected: () => false },
      }),
    );
    expect(unavail.status).toBe(503);

    // 3. Last-chance session hydration: valid session hydrates user & tenantId
    const sessionAdapter = {
      ...defaultDbAdapter,
      auth: {
        getSessionTokenData: vi.fn().mockResolvedValue({
          success: true,
          data: { user_id: "u-hyd", expiresAt: new Date(Date.now() + 60_000).toISOString() },
        }),
        getUserById: vi.fn().mockResolvedValue({
          success: true,
          data: { _id: "u-hyd", role: "admin", isAdmin: true, tenantId: "t-hyd" },
        }),
      },
    };
    const hydEvent = createMockRequestEvent({
      path: "settings",
      user: null,
      tenantId: null,
      bypass: false,
      cookies: { [SESSION_COOKIE_NAME]: "sess-valid-1" },
      dbAdapter: sessionAdapter,
    });
    const hydRes = await GET(hydEvent);
    expect(hydRes.status).toBe(200);
    expect(hydEvent.locals.user?._id).toBe("u-hyd");
    expect(hydEvent.locals.tenantId).toBe("t-hyd");

    // 4. Expired session stays unauthenticated -> 401
    const expiredAdapter = {
      ...defaultDbAdapter,
      auth: {
        getSessionTokenData: vi.fn().mockResolvedValue({
          success: true,
          data: { user_id: "u-exp", expiresAt: new Date(Date.now() - 1000).toISOString() },
        }),
        getUserById: vi.fn(),
      },
    };
    const expRes = await GET(
      createMockRequestEvent({
        path: "settings",
        user: null,
        bypass: false,
        cookies: { [SESSION_COOKIE_NAME]: "sess-expired" },
        dbAdapter: expiredAdapter,
      }),
    );
    expect(expRes.status).toBe(401);
    expect(expiredAdapter.auth.getUserById).not.toHaveBeenCalled();
  });

  it("exercises every branch of _checkEndpointPermission (MFA, self-service, TUS, actions, bitmask, dashboard alias)", () => {
    const editor = { _id: "ed-1", role: "editor", isAdmin: false };
    const mfaRole = [
      {
        _id: "editor",
        name: "Editor",
        isAdmin: false,
        mfaRequired: true,
        permissions: ["collections:read"],
      },
    ];
    const plainRole = [
      { _id: "editor", name: "Editor", isAdmin: false, permissions: ["collections:read"] },
    ];

    // MFA required on non-exempt route throws 403 MFA_REQUIRED without mfa/webauthn AMR
    expect(() =>
      _checkEndpointPermission(editor, mfaRole, "GET", "collections", ["collections"], ["pwd"]),
    ).toThrowError(/Multi-Factor Authentication/);

    // MFA satisfied by "mfa" or "webauthn"
    expect(
      _checkEndpointPermission(
        editor,
        mfaRole,
        "GET",
        "collections",
        ["collections"],
        ["pwd", "mfa"],
      ),
    ).toBe(true);
    expect(
      _checkEndpointPermission(
        editor,
        mfaRole,
        "GET",
        "collections",
        ["collections"],
        ["webauthn"],
      ),
    ).toBe(true);

    // Exempt auth paths bypass MFA requirement
    expect(_checkEndpointPermission(editor, mfaRole, "GET", "auth", ["auth"], ["pwd"])).toBe(true);
    expect(
      _checkEndpointPermission(editor, mfaRole, "POST", "auth", ["auth", "2fa"], ["pwd"]),
    ).toBe(true);
    expect(_checkEndpointPermission(editor, mfaRole, "GET", "user", ["user", "me"], ["pwd"])).toBe(
      true,
    );

    // GDPR self-service, public forms POST, user self-service routes
    expect(_checkEndpointPermission(editor, plainRole, "GET", "gdpr", ["gdpr"])).toBe(true);
    expect(_checkEndpointPermission(null, [], "POST", "forms", ["forms", "contact"])).toBe(true);
    expect(
      _checkEndpointPermission(editor, plainRole, "POST", "user", [
        "user",
        "update-user-attributes",
      ]),
    ).toBe(true);
    expect(
      _checkEndpointPermission(editor, plainRole, "POST", "user", ["user", "save-avatar"]),
    ).toBe(true);
    expect(_checkEndpointPermission(editor, plainRole, "GET", "user", ["user", "ed-1"])).toBe(true);
    expect(_checkEndpointPermission(editor, plainRole, "GET", "user", ["user", "other-user"])).toBe(
      false,
    );

    // Collection action allows any authenticated user; TUS DELETE checks media:write
    expect(
      _checkEndpointPermission(editor, [], "POST", "collections", [
        "collections",
        "posts",
        "actions",
        "publish",
      ]),
    ).toBe(true);
    const mediaWriterRole = [
      { _id: "media-writer", name: "Media Writer", isAdmin: false, permissions: ["media:write"] },
    ];
    const mediaWriterUser = { _id: "mw-1", role: "media-writer", isAdmin: false };
    expect(
      _checkEndpointPermission(mediaWriterUser, mediaWriterRole, "DELETE", "media", [
        "media",
        "tus",
        "up-1",
      ]),
    ).toBe(true);
    expect(
      _checkEndpointPermission(editor, plainRole, "DELETE", "media", ["media", "tus", "up-1"]),
    ).toBe(false);

    // Unmapped namespace fails closed; anonymous with stray permMask fails closed
    expect(_checkEndpointPermission(editor, plainRole, "GET", "unmapped-ns", ["unmapped-ns"])).toBe(
      false,
    );
    expect(
      _checkEndpointPermission(null, [], "GET", "collections", ["collections"], undefined, 0xffffn),
    ).toBe(false);

    // 64-bit bitmask fast-path (collections:read and dashboard via system:dashboard alias)
    expect(
      _checkEndpointPermission(
        editor,
        [],
        "GET",
        "collections",
        ["collections"],
        undefined,
        PERMISSION_BITS["collections:read"],
      ),
    ).toBe(true);
    expect(
      _checkEndpointPermission(
        editor,
        [],
        "GET",
        "dashboard",
        ["dashboard"],
        undefined,
        PERMISSION_BITS["system:dashboard"],
      ),
    ).toBe(true);

    // Zero bitmask falls through to role check (including dashboard system:dashboard alias)
    const dashRole = [
      { _id: "editor", name: "Editor", isAdmin: false, permissions: ["system:dashboard"] },
    ];
    expect(
      _checkEndpointPermission(editor, dashRole, "GET", "dashboard", ["dashboard"], undefined, 0n),
    ).toBe(true);
  });

  it("enforces CSRF on protected and commerce mutations while exempting Stripe webhook, API keys, and API tokens", async () => {
    // Protected mutation without valid CSRF -> 403 CSRF_VIOLATION
    const badCsrf = await POST(
      createMockRequestEvent({
        path: "settings",
        method: "POST",
        bypass: false,
        headers: { "x-csrf-token": "wrong" },
        cookies: { csrf_token: "expected" },
      }),
    );
    expect(badCsrf.status).toBe(403);
    expect(await badCsrf.json()).toMatchObject({ code: "CSRF_VIOLATION" });

    // Public guest commerce mutation STILL requires CSRF -> 403
    const commerceNoCsrf = await POST(
      createMockRequestEvent({
        path: "commerce/cart",
        method: "POST",
        user: null,
        bypass: false,
        headers: { "x-csrf-token": "bad" },
        cookies: { csrf_token: "good" },
      }),
    );
    expect(commerceNoCsrf.status).toBe(403);
    expect(await commerceNoCsrf.json()).toMatchObject({ code: "CSRF_VIOLATION" });

    // Stripe webhook skips CSRF
    const stripeRes = await POST(
      createMockRequestEvent({
        path: "stripe/webhook",
        method: "POST",
        user: null,
        bypass: false,
        headers: { "x-csrf-token": "" },
        cookies: {},
      }),
    );
    expect(stripeRes.status).toBe(200);
    expect(dispMocks.handleStripeRoutes).toHaveBeenCalledTimes(1);

    // API key user skips CSRF
    const apiKeyRes = await POST(
      createMockRequestEvent({
        path: "settings",
        method: "POST",
        bypass: false,
        user: { _id: "apikey:1", role: "admin", isAdmin: true, isApiKey: true },
        headers: { "x-csrf-token": "mismatch" },
        cookies: { csrf_token: "other" },
      }),
    );
    expect(apiKeyRes.status).toBe(200);

    // API token user skips CSRF
    const apiTokenRes = await POST(
      createMockRequestEvent({
        path: "settings",
        method: "POST",
        bypass: false,
        user: { _id: "tok:1", role: "admin", isAdmin: true, isApiToken: true },
        headers: { "x-csrf-token": "mismatch" },
        cookies: { csrf_token: "other" },
      }),
    );
    expect(apiTokenRes.status).toBe(200);
  });

  it("serves L1 synchronous cache HITs (tuple, Uint8Array buffer, legacy string, JSON object)", async () => {
    // 1. Tuple with string body & etag
    dispMocks.cacheGetSync.mockReturnValueOnce({ body: '{"cached":1}', etag: '"e1"' });
    const tupleRes = await GET(createMockRequestEvent({ path: "settings" }));
    expect(tupleRes.status).toBe(200);
    expect(tupleRes.headers.get("X-Cache")).toBe("HIT-L1");
    expect(tupleRes.headers.get("ETag")).toBe('"e1"');
    expect(await tupleRes.text()).toBe('{"cached":1}');

    // 2. Tuple with pre-encoded Uint8Array buffer
    dispMocks.cacheGetSync.mockReturnValueOnce({
      body: '{"buf":true}',
      buffer: new TextEncoder().encode('{"buf":true}'),
      etag: '"e2"',
    });
    const bufRes = await GET(createMockRequestEvent({ path: "settings" }));
    expect(bufRes.headers.get("X-Cache")).toBe("HIT-L1");
    expect(await bufRes.text()).toBe('{"buf":true}');

    // 3. Legacy string body
    dispMocks.cacheGetSync.mockReturnValueOnce('{"legacy":true}');
    const strRes = await GET(createMockRequestEvent({ path: "settings" }));
    expect(strRes.headers.get("X-Cache")).toBe("HIT-L1");
    expect(await strRes.text()).toBe('{"legacy":true}');

    // 4. Plain object body
    dispMocks.cacheGetSync.mockReturnValueOnce({ obj: true });
    const objRes = await GET(createMockRequestEvent({ path: "settings" }));
    expect(objRes.headers.get("X-Cache")).toBe("HIT-L1");
    expect(await objRes.json()).toEqual({ obj: true });
    expect(dispMocks.handleSettingsRoutes).not.toHaveBeenCalled();
  });

  it("dispatches plugin routes with enablement and capability enforcement", async () => {
    const pluginHandler = vi.fn(async () => json({ plugin: "ok" }));
    pluginRouteRegistry.register("analytics-plugin", {
      method: "GET",
      path: "/api/analytics/report",
      requiredCapabilities: ["collections:read"],
      handler: pluginHandler,
    });
    pluginRouteRegistry.register("public-plugin", {
      method: "GET",
      path: "/api/public-hook/ping",
      requiredCapabilities: "public",
      handler: pluginHandler,
    });

    // 1. Disabled plugin -> 403 PLUGIN_DISABLED
    dispMocks.pluginGetState.mockResolvedValueOnce({ enabled: false });
    const disabledRes = await GET(createMockRequestEvent({ path: "analytics/report" }));
    expect(disabledRes.status).toBe(403);
    expect(await disabledRes.json()).toMatchObject({ code: "PLUGIN_DISABLED" });

    // 2. Enabled plugin, non-admin lacking capability -> 403 FORBIDDEN
    dispMocks.pluginGetState.mockResolvedValueOnce({ enabled: true });
    const deniedRes = await GET(
      createMockRequestEvent({
        path: "analytics/report",
        user: { _id: "e1", role: "editor", isAdmin: false },
        roles: [{ _id: "editor", name: "Editor", isAdmin: false, permissions: [] }],
        bypass: false,
      }),
    );
    expect(deniedRes.status).toBe(403);
    expect(await deniedRes.json()).toMatchObject({ code: "FORBIDDEN" });

    // 3. Enabled plugin, non-admin holding capability -> 200
    dispMocks.pluginGetState.mockResolvedValueOnce({ enabled: true });
    const allowedRes = await GET(
      createMockRequestEvent({
        path: "analytics/report",
        user: { _id: "e2", role: "analytics-reader", isAdmin: false },
        roles: [
          {
            _id: "analytics-reader",
            name: "Analytics Reader",
            isAdmin: false,
            permissions: ["collections:read"],
          },
        ],
        bypass: false,
      }),
    );
    expect(allowedRes.status).toBe(200);
    expect(await allowedRes.json()).toEqual({ plugin: "ok" });

    // 4. Public plugin route enabled via metadata fallback (state=null) allows unauthenticated
    dispMocks.pluginGetState.mockResolvedValueOnce(null);
    dispMocks.pluginGetMeta.mockReturnValueOnce({ metadata: { enabled: true } });
    const pubRes = await GET(
      createMockRequestEvent({ path: "public-hook/ping", user: null, bypass: false }),
    );
    expect(pubRes.status).toBe(200);
    expect(pluginHandler).toHaveBeenCalledTimes(2);
  });

  it("loads dynamic handlers, handles missing handler 404, invalid Response 500, and testing bypass", async () => {
    // Dynamic handler (`forms`) loads and executes
    const formsRes = await POST(
      createMockRequestEvent({ path: "forms/contact", method: "POST", user: null, bypass: false }),
    );
    expect(formsRes.status).toBe(201);
    expect(dispMocks.handleFormsRoutes).toHaveBeenCalledTimes(1);

    // Dynamic handler missing exported fn (`utility` -> `cache`) -> 404 API_ENDPOINT_NOT_AVAILABLE
    const missingFnRes = await GET(createMockRequestEvent({ path: "cache/stats" }));
    expect(missingFnRes.status).toBe(404);
    expect(await missingFnRes.json()).toMatchObject({ code: "API_ENDPOINT_NOT_AVAILABLE" });

    // Handler returning non-Response -> 500 INVALID_HANDLER_RESPONSE
    dispMocks.handleSettingsRoutes.mockResolvedValueOnce({ notAResponse: true });
    const invalidRes = await GET(createMockRequestEvent({ path: "settings" }));
    expect(invalidRes.status).toBe(500);
    expect(await invalidRes.json()).toMatchObject({ code: "INVALID_HANDLER_RESPONSE" });

    // Testing namespace invokes applyTestBypassFromRequest when __testBypass is absent
    dispMocks.applyTestBypass.mockImplementationOnce((_req: Request, locals: App.Locals) => {
      (locals as unknown as { __testBypass: boolean }).__testBypass = true;
      locals.user = { _id: "test-bot", role: "admin", isAdmin: true } as never;
      locals.tenantId = "t-test" as never;
      return true;
    });
    const testRes = await POST(
      createMockRequestEvent({ path: "testing/seed", method: "POST", user: null, bypass: false }),
    );
    expect(testRes.status).toBe(200);
    expect(dispMocks.applyTestBypass).toHaveBeenCalledTimes(1);
    expect(dispMocks.handleTestingRoutes).toHaveBeenCalledTimes(1);
  });

  it("handles stashed apiBody ETag/304 (COL-304 & CONTENT-304), text-read ETag/304, empty-body fallback, streaming, and apiHandler 413", async () => {
    process.env.BENCHMARK_DEBUG = "true";

    // 1. Stashed apiBody (>1KB JSON triggers compressed:{} guard) + CONTENT-ETAG & CONTENT-304
    const largeBody = JSON.stringify({ data: "z".repeat(1200) });
    const expectedEtag = generateContentEtag(largeBody);
    dispMocks.handleCollectionsRoutes.mockImplementationOnce(async (ev: RequestEvent) => {
      (ev.locals as unknown as { apiBody?: string }).apiBody = largeBody;
      return new Response(largeBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const stashRes = await GET(createMockRequestEvent({ path: "collections/posts/entry-1" }));
    expect(stashRes.status).toBe(200);
    expect(stashRes.headers.get("ETag")).toBe(expectedEtag);
    expect(stashRes.headers.get("X-Cache")).toBe("CONTENT-ETAG");
    expect(stashRes.headers.get("X-API-Version")).toBe("1");

    // Matching If-None-Match on stashed body -> 304 CONTENT-304
    dispMocks.handleCollectionsRoutes.mockImplementationOnce(async (ev: RequestEvent) => {
      (ev.locals as unknown as { apiBody?: string }).apiBody = largeBody;
      return new Response(largeBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const content304 = await GET(
      createMockRequestEvent({
        path: "collections/posts/entry-1",
        headers: { "if-none-match": expectedEtag },
      }),
    );
    expect(content304.status).toBe(304);
    expect(content304.headers.get("X-Cache")).toBe("CONTENT-304");

    // Existing collection epoch W/"cv1|..." -> 304 COL-304
    const colEtag = 'W/"cv1|posts|1"';
    dispMocks.handleCollectionsRoutes.mockImplementationOnce(async (ev: RequestEvent) => {
      (ev.locals as unknown as { apiBody?: string }).apiBody = '{"ok":1}';
      return new Response('{"ok":1}', {
        status: 200,
        headers: { "content-type": "application/json", ETag: colEtag },
      });
    });
    const col304 = await GET(
      createMockRequestEvent({
        path: "collections/posts",
        headers: { "if-none-match": colEtag },
      }),
    );
    expect(col304.status).toBe(304);
    expect(col304.headers.get("X-Cache")).toBe("COL-304");

    // 2. Non-stashed GET 200 (reads response.text()) with matching If-None-Match -> 304
    const settingsPayload = JSON.stringify({ theme: "dark" });
    const settingsEtag = generateContentEtag(settingsPayload);
    dispMocks.handleSettingsRoutes.mockResolvedValueOnce(
      new Response(settingsPayload, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const text304 = await GET(
      createMockRequestEvent({
        path: "settings/general",
        headers: { "if-none-match": settingsEtag },
      }),
    );
    expect(text304.status).toBe(304);
    expect(text304.headers.get("ETag")).toBe(settingsEtag);

    // 3. Empty body GET 200 (etag === "") -> fallback response without ETag preserving custom headers
    dispMocks.handleSettingsRoutes.mockResolvedValueOnce(
      new Response("", {
        status: 200,
        headers: { "x-custom-empty": "yes" },
      }),
    );
    const emptyBodyRes = await GET(createMockRequestEvent({ path: "settings/empty" }));
    expect(emptyBodyRes.status).toBe(200);
    expect(emptyBodyRes.headers.get("ETag")).toBeNull();
    expect(emptyBodyRes.headers.get("x-custom-empty")).toBe("yes");
    expect(emptyBodyRes.headers.get("X-API-Version")).toBe("1");

    // 4. Streaming (SSE) response bypasses ETag body buffering and stamps X-API-Version
    dispMocks.handleSystemRoutes.mockResolvedValueOnce(
      new Response("data: ping\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    const sseRes = await GET(createMockRequestEvent({ path: "system/events" }));
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("X-API-Version")).toBe("1");
    expect(sseRes.headers.get("ETag")).toBeNull();

    // 5. apiHandler outer Content-Length 413 guard
    const tooBig = await POST(
      createMockRequestEvent({
        path: "settings",
        method: "POST",
        headers: { "content-length": String(API_MAX_BODY_SIZE_BYTES + 1) },
      }),
    );
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

    // 6. Direct _handler check with malformed JSON thrown by handler -> apiHandler maps to error envelope
    dispMocks.handleSettingsRoutes.mockRejectedValueOnce(new SyntaxError("Unexpected token }"));
    const malformedRes = await POST(createMockRequestEvent({ path: "settings", method: "POST" }));
    expect(malformedRes.status).toBe(500);
    expect((await malformedRes.json()) as { success: boolean }).toMatchObject({ success: false });

    // Verify _handler itself works for HEAD verb
    dispMocks.handleSettingsRoutes.mockResolvedValueOnce(new Response(null, { status: 200 }));
    const headRes = await _handler(createMockRequestEvent({ path: "settings", method: "HEAD" }));
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("X-API-Version")).toBe("1");
  });

  it("warms the turbo cache for collection GETs but never for workflow state", async () => {
    const { handleWorkflowRoutes } = await import("@src/routes/api/[...path]/handlers/system");
    const stateBody = JSON.stringify({ success: true, data: { state: "in_review" } });
    vi.mocked(handleWorkflowRoutes).mockImplementationOnce(async (ev: RequestEvent) => {
      (ev.locals as unknown as { apiBody?: string }).apiBody = stateBody;
      return new Response(stateBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const setSpy = vi.spyOn(responseCache, "set");
    try {
      const wfEvent = createMockRequestEvent({ path: "workflows/entry-state" });
      const wfRes = await GET(wfEvent);
      expect(wfRes.status).toBe(200);
      expect(wfEvent.locals.__dispatcherTurboWrite).not.toBe(true);
      expect(setSpy).not.toHaveBeenCalled();

      const colEvent = createMockRequestEvent({ path: "collections/posts" });
      const colRes = await GET(colEvent);
      expect(colRes.status).toBe(200);
      expect(colEvent.locals.__dispatcherTurboWrite).toBe(true);
      expect(setSpy).toHaveBeenCalledTimes(1);
    } finally {
      setSpy.mockRestore();
    }
  });
});

describe("Catch-all API Dispatcher (+server.ts) — boundaries", () => {
  it("rejects an oversized declared body inside _handler before reading it", async () => {
    const event = createMockRequestEvent({
      path: "settings",
      method: "POST",
      headers: { "content-length": String(API_MAX_BODY_SIZE_BYTES + 1) },
    });
    // The shared mock omits body; a real POST always carries one, and the
    // in-handler guard only runs when it does (the outer apiHandler guard is
    // tested separately and would otherwise mask this branch).
    Object.defineProperty(event.request, "body", { value: {}, configurable: true });

    await expect(_handler(event)).rejects.toMatchObject({
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
    });
  });

  it("requires authentication for a capability-protected plugin on a public path", async () => {
    const handler = vi.fn(async () => json({ plugin: "ok" }));
    pluginRouteRegistry.register("capability-plugin", {
      method: "GET",
      path: "/api/preview",
      requiredCapabilities: ["collections:read"],
      handler,
    });
    dispMocks.pluginGetState.mockResolvedValueOnce({ enabled: true });

    const res = await GET(createMockRequestEvent({ path: "preview", user: null, bypass: false }));

    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
});
