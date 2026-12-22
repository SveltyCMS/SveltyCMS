/**
 * @file tests/unit/routes/app-layout-server.test.ts
 * @description Admin layout loader capability flags: role-derived publish and
 * delete capabilities are resolved through `hasPagePermission` on the normal
 * path and inherited from `isAdmin` in the minimal-shell fallback.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  contentStore: { initState: "initialized" },
  initializeContent: vi.fn(async () => {}),
  hasPagePermission: vi.fn(
    (_locals: unknown, permission: string) => permission === "content:publish",
  ),
  getFreshLayoutUser: vi.fn(async (user: unknown) => user),
  getLayoutPluginStates: vi.fn(async () => ({})),
  getWidgetDiscovery: vi.fn(async () => ({ pending: ["todoWidget"] })),
  listThemes: vi.fn(async () => []),
  getAdminTheme: vi.fn(async () => null),
  unreadCount: vi.fn(async () => 2),
  getPublicSetting: vi.fn(async () => null),
  getUserCount: vi.fn(async () => 3),
  getPrivateSetting: vi.fn(async () => null),
  getCollectionOrder: vi.fn(async () => ["posts"]),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: { initialize: mocks.initializeContent },
}));
vi.mock("@stores/content-registry.svelte", () => ({
  contentStore: mocks.contentStore,
}));
vi.mock("@src/databases/db", () => ({
  auth: { getUserCount: mocks.getUserCount },
}));
vi.mock("@src/databases/theme-manager", () => ({
  DEFAULT_THEME: { name: "default" },
  ThemeManager: {
    getInstance: () => ({ getTheme: vi.fn(async () => ({ name: "theme" })) }),
  },
}));
vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: { USE_AI_TAGGING: false },
}));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSetting: mocks.getPrivateSetting,
}));
vi.mock("@src/databases/auth/permissions", () => ({
  resolveCallerRoles: vi.fn(() => []),
}));
vi.mock("@src/services/messaging/deliver", () => ({
  inboxRoleKeysFor: vi.fn(() => []),
  unreadCount: mocks.unreadCount,
}));
vi.mock("@src/services/core/widget-discovery.server", () => ({
  getWidgetDiscovery: mocks.getWidgetDiscovery,
}));
vi.mock("@src/services/core/admin-theme-service", () => ({
  adminThemeService: {
    listThemes: mocks.listThemes,
    getThemeById: vi.fn(async () => null),
  },
}));
vi.mock("@utils/collection-order.server", () => ({
  getCollectionOrder: mocks.getCollectionOrder,
}));
vi.mock("@src/services/intelligence/behavioral-learner", () => ({
  predictNextPath: vi.fn(() => null),
  predictNextPathAdaptive: vi.fn(() => null),
  recordCollectionAccess: vi.fn(),
  recordNavigation: vi.fn(),
  reinforceTransition: vi.fn(),
  applyExtinction: vi.fn(),
}));
vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    getSync: vi.fn(() => null),
    set: vi.fn(async () => {}),
  },
}));
vi.mock("@utils/server/layout-caches.server", () => ({
  LAYOUT_CACHE_TTL_S: 30,
  getFreshLayoutUser: mocks.getFreshLayoutUser,
  getLayoutPluginStates: mocks.getLayoutPluginStates,
  layoutUserCountKey: vi.fn((key: string) => `layout:userCount:${key}`),
}));
vi.mock("@utils/page-guards.server", () => ({
  hasPagePermission: mocks.hasPagePermission,
}));
vi.mock("@src/services/core/route-resource-state-machine", () => ({
  routeResourceStateMachine: { fillPredictedTurboCache: vi.fn(async () => {}) },
}));

import { load } from "@src/routes/(app)/+layout.server";

function makeEvent(locals: Record<string, unknown>) {
  return {
    locals,
    depends: vi.fn(),
    url: new URL("https://cms.example/dashboard"),
    request: new Request("https://cms.example/dashboard"),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.contentStore.initState = "initialized";
  mocks.getFreshLayoutUser.mockImplementation(async (user: unknown) => user);
  mocks.hasPagePermission.mockImplementation(
    (_locals: unknown, permission: string) => permission === "content:publish",
  );
  mocks.getUserCount.mockResolvedValue(3);
  mocks.getWidgetDiscovery.mockResolvedValue({ pending: ["todoWidget"] });
  mocks.unreadCount.mockResolvedValue(2);
  mocks.getCollectionOrder.mockResolvedValue(["posts"]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("(app) layout load content capabilities", () => {
  it("resolves role-derived publish/delete capabilities for the normal shell", async () => {
    const locals = {
      theme: { name: "theme" },
      user: { _id: "u1", email: "editor@example.com", role: "editor", permissions: [] },
      cspNonce: "nonce",
      tenantId: "t1",
      isAdmin: true,
      roles: [],
    };

    const result = (await load(makeEvent(locals))) as Record<string, unknown>;

    expect(mocks.hasPagePermission).toHaveBeenCalledWith(locals, "media:write");
    expect(mocks.hasPagePermission).toHaveBeenCalledWith(locals, "content:publish");
    expect(mocks.hasPagePermission).toHaveBeenCalledWith(locals, "content:delete");
    expect(result.canPublish).toBe(true);
    expect(result.canDeleteContent).toBe(false);
    expect(result.canWriteMedia).toBe(false);
    expect(result.pendingWidgets).toEqual(["todoWidget"]);
    expect(result.inboxUnread).toBe(2);
    expect(result.layoutError).toBeUndefined();
  });

  it("derives fallback capabilities from isAdmin when the layout load throws", async () => {
    mocks.contentStore.initState = "uninitialized";
    mocks.initializeContent.mockRejectedValueOnce(new Error("content init failed"));
    const locals = {
      user: { _id: "admin-1", email: "admin@example.com", role: "admin", permissions: [] },
      tenantId: "t1",
      isAdmin: true,
      roles: [],
    };

    const result = (await load(makeEvent(locals))) as Record<string, unknown>;

    expect(result.canWriteMedia).toBe(true);
    expect(result.canPublish).toBe(true);
    expect(result.canDeleteContent).toBe(true);
    expect(result.canReadUsers).toBe(false);
    expect(result.user).toMatchObject({ _id: "admin-1" });
    expect(result.layoutError).toMatchObject({ code: "LAYOUT_LOAD_ERROR" });
  });
});
