/**
 * @file tests/unit/routes/site-layout-server.test.ts
 * @description Site starter layout loader: preview-secret cache warm failure is
 * non-fatal, and a cross-origin signed preview token sets the framing ancestor.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadSettingsCache: vi.fn(async () => ({ loaded: true })),
  getPublicSettingSync: vi.fn((key: string) => (key === "SITE_NAME" ? "Site" : undefined)),
  validateToken: vi.fn(() => null as unknown),
  getAdminTheme: vi.fn(async () => null),
  getPluginState: vi.fn(async () => ({ enabled: false })),
  getPluginSettings: vi.fn(async () => ({})),
}));

vi.mock("@src/services/core/settings-service", () => ({
  loadSettingsCache: mocks.loadSettingsCache,
  getPublicSettingSync: mocks.getPublicSettingSync,
}));
vi.mock("@src/services/site/site-config.server", () => ({
  isSiteStarterEnabled: vi.fn(() => true),
}));
vi.mock("@src/services/content/preview-service", () => ({
  previewService: { validateToken: mocks.validateToken },
}));
vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    getPluginState: mocks.getPluginState,
    getPluginSettings: mocks.getPluginSettings,
  },
}));
vi.mock("@src/plugins/tenant-key", () => ({
  resolvePluginTenantKey: vi.fn((tenantId: string | null | undefined) => tenantId ?? "global"),
}));
vi.mock("@src/services/core/admin-theme-service", () => ({
  adminThemeService: { getAdminTheme: mocks.getAdminTheme },
}));

import { load } from "@src/routes/(site)/+layout.server";

function makeEvent(
  url: URL,
  locals: Record<string, unknown> = { tenantId: "t1" },
  cookieValue?: string,
) {
  return {
    url,
    cookies: { get: (name: string) => (name === "cms_preview_token" ? cookieValue : undefined) },
    locals,
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadSettingsCache.mockResolvedValue({ loaded: true });
  mocks.validateToken.mockReturnValue(null);
  mocks.getAdminTheme.mockResolvedValue(null);
  mocks.getPluginState.mockResolvedValue({ enabled: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("(site) layout load preview handling", () => {
  it("keeps rendering when the settings cache warm fails", async () => {
    mocks.loadSettingsCache.mockRejectedValueOnce(new Error("settings unavailable"));

    const result = (await load(makeEvent(new URL("https://site.example/")))) as Record<
      string,
      unknown
    >;

    expect(mocks.loadSettingsCache).toHaveBeenCalledWith("t1");
    expect(result.siteStarterEnabled).toBe(true);
    expect(result.isDraft).toBe(false);
  });

  it("sets the CSP frame ancestor for a cross-origin signed preview parent", async () => {
    mocks.validateToken.mockReturnValueOnce({
      valid: true,
      userId: "u1",
      tenantId: "t1",
      entryId: "entry-1",
      parentOrigin: "https://cms.example",
    });
    const locals: Record<string, unknown> = { tenantId: "t1" };

    const result = (await load(
      makeEvent(new URL("https://site.example/preview?preview_token=tok"), locals, "tok"),
    )) as Record<string, unknown>;

    expect(mocks.validateToken).toHaveBeenCalledWith("tok", undefined, "site.example");
    expect(locals.previewFrameAncestor).toBe("https://cms.example");
    expect(locals.allowSameOriginPreviewFrame).toBeUndefined();
    expect(result.isDraft).toBe(true);
    expect(result.previewParentOrigin).toBe("https://cms.example");
  });

  it("allows same-origin framing when the signed parent matches the page origin", async () => {
    mocks.validateToken.mockReturnValueOnce({
      valid: true,
      userId: "u1",
      tenantId: "t1",
      entryId: "entry-1",
      parentOrigin: "https://site.example",
    });
    const locals: Record<string, unknown> = { tenantId: "t1" };

    await load(makeEvent(new URL("https://site.example/preview?preview_token=tok"), locals));

    expect(locals.allowSameOriginPreviewFrame).toBe(true);
    expect(locals.previewFrameAncestor).toBeUndefined();
  });
});
