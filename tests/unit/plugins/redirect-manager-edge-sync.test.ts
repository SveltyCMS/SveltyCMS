/**
 * @file tests/unit/plugins/redirect-manager-edge-sync.test.ts
 * @description Edge KV sync path of the redirect-manager plugin through the egress guard.
 *
 * Features:
 * - validates the Edge KV target URL before calling safeFetch
 * - posts active redirects with bearer token and a bounded timeout
 * - records an unsuccessful egress response without throwing out of the lifecycle hook
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  validateEgressUrl: vi.fn(),
  safeFetch: vi.fn(),
  findMany: vi.fn(),
  loggerError: vi.fn(),
  loggerInfo: vi.fn(),
  invalidateRedirectCache: vi.fn(),
  invalidateSitemapCache: vi.fn(),
}));

vi.mock("@utils/egress-guard", () => ({
  validateEgressUrl: h.validateEgressUrl,
  safeFetch: h.safeFetch,
}));

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => ({
    EDGE_KV_URL: "https://kv.example.com",
    EDGE_KV_TOKEN: "edge-token",
  }),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: { crud: { findMany: h.findMany } },
}));

vi.mock("@src/services/cache/redirect-cache.server", () => ({
  invalidateRedirectCache: h.invalidateRedirectCache,
}));

vi.mock("@src/services/content/seo/sitemap-cache", () => ({
  invalidateSitemapCache: h.invalidateSitemapCache,
}));

vi.mock("@utils/logger", () => ({
  logger: {
    error: h.loggerError,
    info: h.loggerInfo,
    warn: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  },
}));

import { hooks } from "@src/plugins/redirect-manager/index.server";

type AfterSaveContext = Parameters<NonNullable<typeof hooks.afterSave>>[0];

function makeContext(): AfterSaveContext {
  return {
    tenantId: "tenant-1",
    pluginConfig: { syncToEdgeOnPublish: true },
    // Non-SQL adapter stops syncToMaterializedView before any DB transaction work.
    dbAdapter: { type: "mongodb" },
  } as unknown as AfterSaveContext;
}

const ACTIVE_REDIRECT = {
  source: "/old-path",
  target: "/new-path",
  type: 301,
  isRegex: false,
};

describe("redirect-manager edge KV sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.validateEgressUrl.mockImplementation(async (url: string) => new URL(url));
    h.findMany.mockResolvedValue({ success: true, data: [ACTIVE_REDIRECT] });
  });

  it("validates the target URL and posts active redirects through safeFetch", async () => {
    h.safeFetch.mockResolvedValue({ success: true, status: 200, body: "OK", headers: {} });

    await hooks.afterSave!(makeContext(), "plugin_redirect-manager_redirects", {});

    await vi.waitFor(() => expect(h.safeFetch).toHaveBeenCalledTimes(1));
    expect(h.validateEgressUrl).toHaveBeenCalledWith(
      "https://kv.example.com/set/redirects:tenant-1",
    );
    expect(h.findMany).toHaveBeenCalledWith("plugin_redirect-manager_redirects", {
      tenantId: "tenant-1",
      active: true,
    });
    expect(h.safeFetch).toHaveBeenCalledWith(
      "https://kv.example.com/set/redirects:tenant-1",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer edge-token",
          "Content-Type": "application/json",
        }),
        body: JSON.stringify([{ from: "/old-path", to: "/new-path", type: 301, isRegex: false }]),
        timeoutMs: 10_000,
      }),
    );
    expect(h.loggerInfo).toHaveBeenCalled();
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it("records an unsuccessful egress response as a sync error", async () => {
    h.safeFetch.mockResolvedValue({
      success: false,
      status: 503,
      error: "kv unavailable",
      headers: {},
    });

    await hooks.afterSave!(makeContext(), "plugin_redirect-manager_redirects", {});

    await vi.waitFor(() => expect(h.loggerError).toHaveBeenCalled());
    const [message, error] = h.loggerError.mock.calls[0] as [string, Error];
    expect(message).toBe("[RedirectManager] Edge KV sync error:");
    expect(error.message).toContain("Edge KV sync failed: 503 kv unavailable");
  });
});
