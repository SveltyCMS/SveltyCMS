/**
 * @file tests/unit/routes/app-layout-settings-snapshot.test.ts
 * @description Graceful-degradation contract for the `(app)` layout's settings
 * snapshot: a rejected `loadSettingsCache` falls back to `publicEnv`, and a
 * failing private AI setting falls back to the snapshot's `USE_AI_TAGGING`.
 *
 * Features:
 * - Snapshot rejection logs, returns null, and ships the reactive fallback store
 * - AI tagging flag falls back to the resolved settings snapshot on private-setting failure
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
  getWidgetDiscovery: vi.fn(async () => ({ pending: [] as string[] })),
  listThemes: vi.fn(async () => [] as Array<{ id: string; name: string }>),
  getTheme: vi.fn(async () => ({ name: "theme" })),
  getThemeById: vi.fn(async () => null),
  unreadCount: vi.fn(async () => 0),
  getUserCount: vi.fn(async () => 1),
  getPrivateSetting: vi.fn(async () => null as string | null),
  loadSettingsCache: vi.fn(async () => ({ public: {} }) as { public: Record<string, unknown> }),
  getCollectionOrder: vi.fn(async () => [] as string[]),
  publicEnv: { USE_AI_TAGGING: false },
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
  publicEnv: mocks.publicEnv,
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

function baseLocals() {
  return {
    user: { _id: "u1", email: "editor@example.com", role: "editor", permissions: [] },
    cspNonce: "nonce",
    tenantId: "t1",
    isAdmin: true,
    roles: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.contentStore.initState = "initialized";
  mocks.initializeContent.mockResolvedValue(undefined);
  mocks.getFreshLayoutUser.mockImplementation(async (user: unknown) => user);
  mocks.getTheme.mockResolvedValue({ name: "theme" });
  mocks.getThemeById.mockResolvedValue(null);
  mocks.listThemes.mockResolvedValue([]);
  mocks.getWidgetDiscovery.mockResolvedValue({ pending: [] });
  mocks.unreadCount.mockResolvedValue(0);
  mocks.getUserCount.mockResolvedValue(1);
  mocks.getPrivateSetting.mockResolvedValue(null);
  mocks.loadSettingsCache.mockResolvedValue({ public: {} });
  mocks.getCollectionOrder.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("(app) layout settings snapshot fallback", () => {
  it("falls back to the reactive publicEnv store when the settings snapshot rejects", async () => {
    mocks.loadSettingsCache.mockRejectedValueOnce(new Error("settings snapshot offline"));

    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.publicSettings).toEqual({ USE_AI_TAGGING: false });
    expect(result.layoutError).toBeUndefined();
    expect(result.aiEnabled).toBe(false);
  });

  it("reads AI tagging from the settings snapshot when the private setting fails", async () => {
    mocks.loadSettingsCache.mockResolvedValueOnce({
      public: { AVAILABLE_CONTENT_LANGUAGES: ["en"], USE_AI_TAGGING: true },
    });
    mocks.getPrivateSetting.mockRejectedValueOnce(new Error("private settings offline"));

    const result = (await load(makeEvent(baseLocals()))) as Record<string, unknown>;

    expect(result.aiEnabled).toBe(true);
    expect(result.publicSettings).toEqual({
      AVAILABLE_CONTENT_LANGUAGES: ["en"],
      USE_AI_TAGGING: true,
    });
  });
});
