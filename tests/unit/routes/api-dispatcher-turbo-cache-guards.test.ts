/**
 * @file tests/unit/routes/api-dispatcher-turbo-cache-guards.test.ts
 * @description Dispatcher turbo-cache write guards: shared media share links and
 * responses marked `no-store` must never be warmed into the dispatcher cache.
 *
 * Features:
 * - `GET /api/media/share` skips the turbo-cache write even for authenticated callers
 * - A `Cache-Control: private, no-store` response skips the turbo-cache write
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const dispMocks = vi.hoisted(() => ({
  isDbConnected: vi.fn(() => true),
  getDbInitPromise: vi.fn(async () => undefined),
  getDb: vi.fn(),
  cacheGetSync: vi.fn(() => null as unknown),
  applyTestBypass: vi.fn(() => false),
  handleCollectionsRoutes: vi.fn(),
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
  getOverallState: () => "READY",
  isSystemReady: () => true,
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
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
    getPluginState: vi.fn(),
    get: vi.fn(),
  },
}));

vi.mock("@utils/test-bypass.server", () => ({
  applyTestBypassFromRequest: dispMocks.applyTestBypass,
}));

vi.mock("@src/routes/api/[...path]/handlers/system", () => ({
  handleSettingsRoutes: vi.fn(),
  handleSystemRoutes: vi.fn(),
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
  handleAuthUserRoutes: vi.fn(),
  handlePermissionRoutes: vi.fn(),
  handleGdprRoutes: vi.fn(),
}));

vi.mock("@src/routes/api/[...path]/handlers/media", () => ({
  handleMediaRoutes: dispMocks.handleMediaRoutes,
}));

vi.mock("@src/routes/api/[...path]/handlers/forms", () => ({
  handleFormsRoutes: vi.fn(),
}));

vi.mock("@src/routes/api/[...path]/handlers/commerce", () => ({
  handleCommerceRoutes: vi.fn(),
  handleStripeRoutes: vi.fn(),
}));

vi.mock("@src/routes/api/[...path]/handlers/testing", () => ({
  handleTestingRoutes: vi.fn(),
}));

vi.mock("@src/routes/api/[...path]/handlers/utility", () => ({
  handleUtilityRoutes: undefined,
}));

import { GET } from "@src/routes/api/[...path]/+server";
import { createMockRequestEvent } from "../utils/mock-event";

const ADMIN_USER = { _id: "admin-1", email: "admin@example.com", role: "admin", isAdmin: true };

describe("dispatcher turbo-cache write guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dispMocks.isDbConnected.mockReturnValue(true);
    dispMocks.getDbInitPromise.mockResolvedValue(undefined);
    dispMocks.getDb.mockReturnValue({
      isConnected: () => true,
      crud: { findMany: vi.fn(async () => ({ success: true, data: [] })) },
      auth: {},
    });
    dispMocks.cacheGetSync.mockReturnValue(null);
    dispMocks.applyTestBypass.mockReturnValue(false);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("skips warming the dispatcher turbo cache for /api/media/share", async () => {
    dispMocks.handleMediaRoutes.mockImplementationOnce(async (ev: RequestEvent) => {
      const serialized = JSON.stringify({ success: true, data: { media: true } });
      (ev.locals as { apiBody?: string }).apiBody = serialized;
      return new Response(serialized, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const event = createMockRequestEvent({
      method: "GET",
      url: "http://localhost/api/media/share?id=m-share-1&token=raw-token",
      user: ADMIN_USER,
      tenantId: "t1",
    });

    const response = await GET(event);

    expect(response.status).toBe(200);
    expect((event.locals as { __dispatcherTurboWrite?: boolean }).__dispatcherTurboWrite).toBe(
      undefined,
    );
  });

  it("skips warming the dispatcher turbo cache when the response is no-store", async () => {
    dispMocks.handleCollectionsRoutes.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { items: [] } }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "private, no-store",
        },
      }),
    );
    const event = createMockRequestEvent({
      method: "GET",
      url: "http://localhost/api/collections/posts",
      user: ADMIN_USER,
      tenantId: "t1",
    }) as RequestEvent;

    const response = await GET(event);

    expect(response.status).toBe(200);
    expect((event.locals as { __dispatcherTurboWrite?: boolean }).__dispatcherTurboWrite).toBe(
      undefined,
    );
  });

  it("warms the dispatcher turbo cache for a cacheable GET response", async () => {
    dispMocks.handleCollectionsRoutes.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { items: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const event = createMockRequestEvent({
      method: "GET",
      url: "http://localhost/api/collections/posts",
      user: ADMIN_USER,
      tenantId: "t1",
    }) as RequestEvent;

    const response = await GET(event);

    expect(response.status).toBe(200);
    expect((event.locals as { __dispatcherTurboWrite?: boolean }).__dispatcherTurboWrite).toBe(
      true,
    );
  });
});
