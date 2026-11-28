/**
 * @file tests/unit/routes/plugins-toggle-route.test.ts
 * @description Route-behaviour contract suite for `POST /api/plugins/toggle`
 * (`src/routes/api/plugins/toggle/+server.ts`).
 *
 * Features:
 * - load-contract: verifies 200 response shape `{ success, data: { pluginId, enabled }, message }`
 * - failure-path: verifies 401 unauth, 403 non-admin/CSRF/missing tenant, 400 bad payload, 404 missing plugin, 500 toggle failure
 * - persistence: mutates plugin state via POST and re-reads persisted state via `pluginRegistry.getPluginState`
 * - concurrency: exercises parallel `Promise.all` toggle requests cleanly without race crashes
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const persistedStates = new Map<string, boolean>();
const registeredPlugins = new Set<string>(["redirect-manager", "sitemap"]);
let forceToggleFailure = false;
let csrfValid = true;
let multiTenantEnabled = false;

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    get: vi.fn((pluginId: string) =>
      registeredPlugins.has(pluginId)
        ? { metadata: { id: pluginId, name: pluginId, version: "1.0.0", enabled: true } }
        : undefined,
    ),
    togglePlugin: vi.fn(async (pluginId: string, enabled: boolean, tenantId = "default") => {
      if (forceToggleFailure) return false;
      persistedStates.set(`${tenantId}:${pluginId}`, enabled);
      return true;
    }),
    getPluginState: vi.fn(async (pluginId: string, tenantId = "default") => {
      const key = `${tenantId}:${pluginId}`;
      return persistedStates.has(key) ? { enabled: persistedStates.get(key) } : null;
    }),
  },
}));

vi.mock("@utils/security/csrf-utils", () => ({
  validateCsrfForRequest: vi.fn(() =>
    csrfValid ? { isValid: true } : { isValid: false, error: "Invalid CSRF token" },
  ),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn(() => multiTenantEnabled),
}));

import { POST } from "@src/routes/api/plugins/toggle/+server";
import { pluginRegistry } from "@src/plugins/registry";

function buildEvent(options: {
  body?: unknown;
  rawBody?: string;
  user?: { _id: string; role: string; isAdmin?: boolean } | null;
  isAdmin?: boolean;
  tenantId?: string | null;
}): Parameters<typeof POST>[0] {
  const payload =
    options.rawBody !== undefined
      ? options.rawBody
      : JSON.stringify(options.body ?? { pluginId: "redirect-manager", enabled: false });

  const request = new Request("http://127.0.0.1:4173/api/plugins/toggle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
  });

  return {
    request,
    url: new URL("http://127.0.0.1:4173/api/plugins/toggle"),
    cookies: {
      get: () => undefined,
      getAll: () => [],
      set: () => {},
      delete: () => {},
      serialize: () => "",
    },
    locals: {
      user:
        options.user === undefined
          ? { _id: "admin-1", role: "admin", isAdmin: true }
          : options.user,
      isAdmin:
        options.isAdmin ?? (options.user === undefined ? true : Boolean(options.user?.isAdmin)),
      tenantId: options.tenantId ?? null,
    },
  } as unknown as Parameters<typeof POST>[0];
}

describe("POST /api/plugins/toggle route behaviour", () => {
  beforeEach(() => {
    persistedStates.clear();
    forceToggleFailure = false;
    csrfValid = true;
    multiTenantEnabled = false;
    vi.clearAllMocks();
  });

  it("load-contract: toggles an installed plugin and returns canonical success envelope", async () => {
    const response = await POST(
      buildEvent({ body: { pluginId: "redirect-manager", enabled: false } }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      success: boolean;
      data: { pluginId: string; enabled: boolean };
      message: string;
    };
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ pluginId: "redirect-manager", enabled: false });
    expect(body.message).toContain("disabled");
  });

  it("failure-path: rejects unauthenticated, non-admin, CSRF, invalid payload, missing plugin, and runtime failure", async () => {
    const unauth = await POST(buildEvent({ user: null, isAdmin: false }));
    expect(unauth.status).toBe(401);

    const nonAdmin = await POST(
      buildEvent({ user: { _id: "ed-1", role: "editor", isAdmin: false }, isAdmin: false }),
    );
    expect(nonAdmin.status).toBe(403);

    multiTenantEnabled = true;
    const noTenant = await POST(buildEvent({ tenantId: null }));
    expect(noTenant.status).toBe(403);
    multiTenantEnabled = false;

    csrfValid = false;
    const badCsrf = await POST(buildEvent({}));
    expect(badCsrf.status).toBe(403);
    csrfValid = true;

    const badJson = await POST(buildEvent({ rawBody: "{not-json" }));
    expect(badJson.status).toBe(400);

    const badSlug = await POST(buildEvent({ body: { pluginId: "../evil", enabled: true } }));
    expect(badSlug.status).toBe(400);

    const badFlag = await POST(
      buildEvent({ body: { pluginId: "redirect-manager", enabled: "yes" } }),
    );
    expect(badFlag.status).toBe(400);

    const unknownPlugin = await POST(
      buildEvent({ body: { pluginId: "non-existent-plugin", enabled: true } }),
    );
    expect(unknownPlugin.status).toBe(404);

    forceToggleFailure = true;
    const failedToggle = await POST(
      buildEvent({ body: { pluginId: "redirect-manager", enabled: true } }),
    );
    expect(failedToggle.status).toBe(500);
  });

  it("persistence: mutates plugin state and re-reads persisted enabled value for tenant", async () => {
    const disableReq = new Request("http://127.0.0.1:4173/api/plugins/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pluginId: "sitemap", enabled: false }),
    });
    const disableRes = await POST({
      ...buildEvent({ tenantId: "tenant-alpha" }),
      request: disableReq,
    });
    expect(disableRes.status).toBe(200);
    expect(await pluginRegistry.getPluginState("sitemap", "tenant-alpha")).toEqual({
      enabled: false,
    });

    const enableRes = await POST(
      buildEvent({ body: { pluginId: "sitemap", enabled: true }, tenantId: "tenant-alpha" }),
    );
    expect(enableRes.status).toBe(200);
    expect(await pluginRegistry.getPluginState("sitemap", "tenant-alpha")).toEqual({
      enabled: true,
    });
  });

  it("concurrency: handles concurrent toggle requests cleanly across tenants", async () => {
    const responses = await Promise.all([
      POST(buildEvent({ body: { pluginId: "redirect-manager", enabled: false }, tenantId: "t1" })),
      POST(buildEvent({ body: { pluginId: "sitemap", enabled: true }, tenantId: "t2" })),
      POST(buildEvent({ body: { pluginId: "redirect-manager", enabled: true }, tenantId: "t3" })),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);
    }

    expect((await pluginRegistry.getPluginState("redirect-manager", "t1"))?.enabled).toBe(false);
    expect((await pluginRegistry.getPluginState("sitemap", "t2"))?.enabled).toBe(true);
    expect((await pluginRegistry.getPluginState("redirect-manager", "t3"))?.enabled).toBe(true);
  });
});
