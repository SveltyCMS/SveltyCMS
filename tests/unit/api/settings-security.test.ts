/**
 * @file tests/unit/api/settings-security.test.ts
 * @description Unit tests for settings security and isolation.
 */

import { describe, it, expect, vi } from "vitest";
import { createMockSuperAdmin, createDbAdapterStub } from "../utils/mock-factories";

// Mock dependencies

// Mock dependencies
// Mock dependencies
vi.mock("@src/databases/db", () => {
  const dbAdapter = createDbAdapterStub();

  // Custom overrides for settings tests
  (dbAdapter.system.preferences.get as any) = vi
    .fn()
    .mockResolvedValue({ success: true, data: {} });

  return {
    dbAdapter,
    getDb: vi.fn().mockReturnValue(dbAdapter),
    getDbInitPromise: vi.fn().mockResolvedValue(undefined),
    isDbConnected: vi.fn().mockReturnValue(true),
    getAuth: vi.fn().mockReturnValue(dbAdapter.auth),
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn().mockReturnValue(false),
  getPublicSettingSync: vi.fn().mockReturnValue(true),
  getUntypedSetting: vi.fn().mockResolvedValue(undefined),
  getAllSettings: vi.fn().mockResolvedValue({ public: {}, private: {} }),
  updateSettingsFromSnapshot: vi.fn().mockResolvedValue({ success: true }),
  settingsService: {
    getPrivateSettingSync: vi.fn().mockReturnValue(false),
    getPublicSettingSync: vi.fn().mockReturnValue(true),
    getUntypedSetting: vi.fn().mockResolvedValue(undefined),
    getAllSettings: vi.fn().mockResolvedValue({ public: {}, private: {} }),
    updateSettingsFromSnapshot: vi.fn().mockResolvedValue({ success: true }),
  },
}));

vi.mock("@utils/api-handler", () => ({
  apiHandler: (fn: any) => fn,
}));

import { GET as dispatcherGET } from "@src/routes/api/[...path]/+server";
import { handleSettingsRoutes } from "@src/routes/api/[...path]/handlers/system/system-settings";
import type { LocalCMS } from "@src/services/sdk";
import * as settingsService from "@src/services/core/settings-service";

describe("Settings API Security Unit Tests", () => {
  it("should allow authenticated users with tenantId", async () => {
    const event = {
      locals: { user: createMockSuperAdmin({ _id: "u1" }), tenantId: "t1" },
      params: { path: "settings" },
      request: { method: "GET", headers: new Headers() },
      url: new URL("http://localhost/api/settings"),
      cookies: { get: vi.fn() },
    } as any;

    const response = await dispatcherGET(event);
    expect(response.status).toBe(200);
    expect(settingsService.getAllSettings).toHaveBeenCalled();
  });

  it("rejects unauthenticated settings request with 401", async () => {
    const event = {
      locals: { user: null, tenantId: null },
      params: { path: "settings" },
      request: { method: "GET", headers: new Headers() },
      url: new URL("http://localhost/api/settings"),
      cookies: { get: vi.fn() },
    } as any;

    let response: Response | undefined;
    try {
      response = await dispatcherGET(event);
    } catch (e: unknown) {
      expect((e as { status?: number }).status).toBe(401);
      return;
    }
    expect(response?.status).toBe(401);
  });

  it("returns 403 for editor trying to access GET settings", async () => {
    (settingsService.getPrivateSettingSync as any).mockReturnValueOnce?.(false);

    const event = {
      locals: {
        user: { _id: "editor-1", role: "editor", isAdmin: false },
        tenantId: "t1",
      },
      params: { path: "settings" },
      request: { method: "GET", headers: new Headers() },
      url: new URL("http://localhost/api/settings"),
      cookies: { get: vi.fn() },
    } as any;

    let response: Response | undefined;
    try {
      response = await dispatcherGET(event);
    } catch (e: any) {
      // SvelteKit error() throws with status
      expect(e.status).toBe(403);
      return;
    }
    // Some test-mode paths return a response instead of throwing — a 200 here
    // would mean an editor can read the settings endpoint.
    expect(response?.status).toBe(403);
  });

  it("redacts the private aggregate even for an admin API response", async () => {
    const cms = {
      system: {
        settings: {
          get: vi.fn(async () => ({
            public: { SITE_NAME: "Example" },
            private: { JWT_SECRET_KEY: "jwt-secret", DB_PASSWORD: "db-password", DB_NAME: "cms" },
          })),
        },
      },
    } as unknown as LocalCMS;
    const event = {
      locals: {
        user: createMockSuperAdmin({ _id: "u1" }),
        isAdmin: true,
        tenantId: "t1",
        roles: [],
      },
      request: new Request("http://localhost/api/settings", { method: "GET" }),
      url: new URL("http://localhost/api/settings"),
    } as any;

    const response = await handleSettingsRoutes(event, cms, "t1" as any, ["settings"]);
    const body = (await response!.json()) as {
      values: { public: Record<string, unknown>; private: Record<string, unknown> };
    };

    expect(body.values.private.JWT_SECRET_KEY).toBe("[REDACTED]");
    expect(body.values.private.DB_PASSWORD).toBe("[REDACTED]");
    expect(body.values.private.DB_NAME).toBe("cms");
  });

  it("denies the aggregate to a delegated non-admin settings reader", async () => {
    const cms = { system: { settings: { get: vi.fn() } } } as unknown as LocalCMS;
    const event = {
      locals: {
        user: { _id: "delegated-1", role: "custom", isAdmin: false },
        isAdmin: false,
        tenantId: "t1",
        roles: [],
      },
      request: new Request("http://localhost/api/settings", { method: "GET" }),
      url: new URL("http://localhost/api/settings"),
    } as any;

    await expect(handleSettingsRoutes(event, cms, "t1" as any, ["settings"])).rejects.toMatchObject(
      { status: 403 },
    );
    expect(cms.system.settings.get).not.toHaveBeenCalled();
  });

  it("denies an admin-only group to a delegated reader before reading the group document", async () => {
    const get = vi.fn();
    const cms = {
      db: { system: { preferences: { get } } },
      system: { settings: { get: vi.fn() } },
    } as unknown as LocalCMS;
    const event = {
      locals: {
        user: { _id: "delegated-2", role: "custom", isAdmin: false },
        isAdmin: false,
        tenantId: "t1",
        roles: [],
      },
      request: new Request("http://localhost/api/settings/security", { method: "GET" }),
      url: new URL("http://localhost/api/settings/security"),
    } as any;

    await expect(
      handleSettingsRoutes(event, cms, "t1" as any, ["settings", "security"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(get).not.toHaveBeenCalled();
  });
});
