/**
 * @file tests/unit/routes/app-layout-server.test.ts
 * @description `(app)` layout loader contract: role-derived publish/delete
 * capabilities (plus the minimal-shell fallback), theme fallback and override
 * resolution, locked presets, widget discovery, inbox unread count, and
 * available-theme listing — each with its graceful-degradation path.
 *
 * Features:
 * - `hasPagePermission` drives publish/delete/media capabilities on the normal path
 * - `isAdmin` fallback when content initialization fails
 * - Theme fallback, locked presets, and user theme overrides
 * - Admin-only widget discovery, session-scoped unread count, and theme summaries
 *
 * Boundaries mocked: content system, theme manager, admin-theme service, widget
 * discovery, messaging, cache service, behavioral learner, page guards, layout
 * caches, and route resource state machine.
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
  listThemes: vi.fn(
    async () => [] as Array<{ id: string; name: string; isActive: boolean; isDefault: boolean }>,
  ),
  getTheme: vi.fn(async () => ({ name: "theme" })),
  getThemeById: vi.fn(
    async () => null as null | { id: string; name?: string; adminTheme?: { customCss?: string } },
  ),
  unreadCount: vi.fn(async () => 2),
  getUserCount: vi.fn(async () => 3),
  getPrivateSetting: vi.fn(async () => null),
  loadSettingsCache: vi.fn(async () => ({
    public: {
      AVAILABLE_CONTENT_LANGUAGES: ["en", "de"],
      SITE_STARTER_ENABLED: true,
    },
  })),
  getCollectionOrder: vi.fn(async () => ["posts"]),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    get isInitialized() {
      return mocks.contentStore.initState === "initialized";
    },
    initialize: mocks.initializeContent,
  },
}));
vi.mock("@src/databases/db", () => ({
  auth: { getUserCount: mocks.getUserCount },
}));
vi.mock("@src/databases/theme-manager", () => ({
  DEFAULT_THEME: { name: "default-theme" },
  ThemeManager: {
    getInstance: () => ({ getTheme: mocks.getTheme }),
  },
}));
vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: { USE_AI_TAGGING: false },
}));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSetting: mocks.getPrivateSetting,
  loadSettingsCache: mocks.loadSettingsCache,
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
    getThemeById: mocks.getThemeById,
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

function baseLocals(overrides: Record<string, unknown> = {}) {
  return {
    user: { _id: "u1", email: "editor@example.com", role: "editor", permissions: [] },
    cspNonce: "nonce",
    tenantId: "t1",
    isAdmin: true,
    roles: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.contentStore.initState = "initialized";
  mocks.initializeContent.mockResolvedValue(undefined);
  mocks.getFreshLayoutUser.mockImplementation(async (user: unknown) => user);
  mocks.hasPagePermission.mockImplementation(
    (_locals: unknown, permission: string) => permission === "content:publish",
  );
  mocks.getTheme.mockResolvedValue({ name: "theme" });
  mocks.getThemeById.mockResolvedValue(null);
  mocks.listThemes.mockResolvedValue([]);
  mocks.getWidgetDiscovery.mockResolvedValue({ pending: ["todoWidget"] });
  mocks.unreadCount.mockResolvedValue(2);
  mocks.getUserCount.mockResolvedValue(3);
  mocks.getPrivateSetting.mockResolvedValue(null);
  mocks.loadSettingsCache.mockResolvedValue({
    public: {
      AVAILABLE_CONTENT_LANGUAGES: ["en", "de"],
      SITE_STARTER_ENABLED: true,
    },
  });
  mocks.getCollectionOrder.mockResolvedValue(["posts"]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("(app) layout load content capabilities", () => {
  it("ships the real public settings snapshot to the client (languages survive hydration)", async () => {
    // The layout used to return the server-side reactive store, which is never
    // hydrated on the server — the client then initialised the store and the
    // route-language matcher with an empty payload (every `/de/...` URL 404'd).
    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(mocks.loadSettingsCache).toHaveBeenCalledWith("t1");
    expect(result.publicSettings).toMatchObject({
      AVAILABLE_CONTENT_LANGUAGES: ["en", "de"],
      SITE_STARTER_ENABLED: true,
    });
  });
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

describe("(app) layout theme resolution", () => {
  it("extracts locked settings and marks a locked theme preset", async () => {
    const locals = baseLocals({
      theme: {
        name: "locked",
        config: { adminTheme: { lockedSettings: { themeId: "locked-id" } } },
      },
    });

    const result = (await load(makeEvent(locals))) as Record<string, unknown>;

    expect(result.themePresetLocked).toBe(true);
    expect((result.lockedSettings as Record<string, unknown>).themeId).toBe("locked-id");
    expect(result.userThemeOverride).toBeNull();
  });

  it("falls back to the default theme when getTheme rejects", async () => {
    mocks.getTheme.mockRejectedValueOnce(new Error("theme store offline"));
    const locals = baseLocals({ theme: undefined });

    const result = (await load(makeEvent(locals))) as Record<string, unknown>;

    expect(result.theme).toMatchObject({ name: "default-theme" });
  });

  it("applies a user theme override when the preset is not locked", async () => {
    mocks.getFreshLayoutUser.mockResolvedValueOnce({
      _id: "u1",
      preferences: { theme: { themeId: "custom" } },
    });
    mocks.getThemeById.mockResolvedValueOnce({
      id: "custom",
      name: "Custom",
      adminTheme: { customCss: "body{}" },
    });

    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(mocks.getThemeById).toHaveBeenCalledWith("custom", "t1");
    expect(result.userThemeOverride).toMatchObject({ id: "custom", name: "Custom" });
  });

  it("ignores a failed theme override lookup", async () => {
    mocks.getFreshLayoutUser.mockResolvedValueOnce({
      _id: "u1",
      preferences: { theme: { themeId: "custom" } },
    });
    mocks.getThemeById.mockRejectedValueOnce(new Error("theme lookup failed"));

    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.userThemeOverride).toBeNull();
  });
});

describe("(app) layout widget discovery and inbox", () => {
  it("returns no pending widgets for non-admins", async () => {
    mocks.getWidgetDiscovery.mockResolvedValue({ pending: ["should-not-be-read"] });
    const result = (await load(makeEvent(baseLocals({ isAdmin: false })))) as Record<
      string,
      unknown
    >;

    expect(result.pendingWidgets).toEqual([]);
    expect(mocks.getWidgetDiscovery).not.toHaveBeenCalled();
  });

  it("surfaces discovered pending widgets for admins", async () => {
    mocks.getWidgetDiscovery.mockResolvedValueOnce({ pending: ["todoWidget"] });
    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.pendingWidgets).toEqual(["todoWidget"]);
  });

  it("ignores a failed widget discovery", async () => {
    mocks.getWidgetDiscovery.mockRejectedValueOnce(new Error("discovery down"));
    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.pendingWidgets).toEqual([]);
  });

  it("returns zero unread for an anonymous (no session user) layout", async () => {
    mocks.unreadCount.mockResolvedValue(5);
    const result = (await load(makeEvent(baseLocals({ user: null })))) as Record<string, unknown>;

    expect(result.inboxUnread).toBe(0);
    expect(mocks.unreadCount).not.toHaveBeenCalled();
  });

  it("ignores a failed unread count", async () => {
    mocks.unreadCount.mockRejectedValueOnce(new Error("inbox down"));
    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.inboxUnread).toBe(0);
  });
});

describe("(app) layout available themes", () => {
  it("maps the theme list to the sidebar summaries", async () => {
    mocks.listThemes.mockResolvedValueOnce([
      { id: "t1", name: "Theme 1", isActive: true, isDefault: false },
      { id: "t2", name: "Theme 2", isActive: false, isDefault: true },
    ]);

    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.availableThemes).toEqual([
      { id: "t1", name: "Theme 1", isActive: true, isDefault: false },
      { id: "t2", name: "Theme 2", isActive: false, isDefault: true },
    ]);
  });

  it("ignores a failed theme list", async () => {
    mocks.listThemes.mockRejectedValueOnce(new Error("theme list down"));
    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.availableThemes).toEqual([]);
  });
});
