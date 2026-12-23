/**
 * @file tests/unit/routes/config-page-server.test.ts
 * @description Permission contract for the `/config` workspace loader.
 *
 * The cache service is a boundary (mocked). Auth guards and the real 64-bit
 * permission engine stay live so the per-tile RBAC result is genuine.
 *
 * Features:
 * - Per-tile RBAC and admin bypass contract for the `/config` loader
 * - Pure tile-search filtering, aliases, punctuation folding, and AND semantics
 * - Legacy `/config/migration` permanent redirect to the smart-importer page
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: vi.fn(),
    set: vi.fn(),
  },
}));

import { load } from "../../../src/routes/(app)/config/+page.server";
import { CONFIG_TILE_PERMISSIONS } from "../../../src/routes/(app)/config/config-tile-permissions";
import {
  CONFIG_SEARCH_ALIASES,
  matchesConfigQuery,
  tokenizeConfigQuery,
} from "../../../src/routes/(app)/config/config-search";
import { load as loadMigration } from "../../../src/routes/(app)/config/migration/+page.server";
import { cacheService } from "@src/databases/cache/cache-service";
import { DEFAULT_ROLE_GRANTS, isCatalogPermissionId } from "@src/databases/auth/permission-catalog";

type ConfigPageData = {
  user: { _id: string; email?: string; role?: string };
  permissions: Record<string, { hasPermission: boolean; isRateLimited?: boolean }>;
  allPermissions: unknown[];
  isAdmin: boolean;
  pluginStates: Record<string, boolean>;
};

type ConfigLocals = Record<string, unknown>;

function makeEvent(
  locals: ConfigLocals,
  pluginStates: Record<string, boolean> = {},
): Parameters<typeof load>[0] {
  return {
    ...createMockRequestEvent({ locals, bypass: false }),
    parent: async () => ({ pluginStates }),
  } as unknown as Parameters<typeof load>[0];
}

describe("config +page.server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cacheService.get).mockResolvedValue(null);
    vi.mocked(cacheService.set).mockResolvedValue(undefined);
  });

  it("grants every config tile to an admin and serialises the user id (load-contract)", async () => {
    const data = (await load(
      makeEvent(
        {
          user: { _id: "u-admin", email: "admin@example.com", role: "admin" },
          isAdmin: true,
          roles: [],
          tenantId: "t1",
        },
        { "smart-importer": true },
      ),
    )) as unknown as ConfigPageData;

    const contextIds = Object.keys(data.permissions);
    expect(contextIds.length).toBeGreaterThan(0);
    expect(contextIds).toContain("config:media");

    for (const contextId of contextIds) {
      expect(data.permissions[contextId].hasPermission).toBe(true);
    }

    expect(data.user).toMatchObject({ _id: "u-admin", role: "admin" });
    expect(Array.isArray(data.allPermissions)).toBe(true);
    expect(data.allPermissions.length).toBeGreaterThan(0);
    expect(data.isAdmin).toBe(true);
    expect(data.pluginStates).toEqual({ "smart-importer": true });

    // Admin bypass never touches the permission cache.
    expect(vi.mocked(cacheService.get)).not.toHaveBeenCalled();
  });

  it("gates tiles per real RBAC for a non-admin and caches the result (failure-path)", async () => {
    const data = (await load(
      makeEvent({
        user: {
          _id: "u-editor",
          email: "editor@example.com",
          role: "editor",
          permissions: [],
        },
        isAdmin: false,
        roles: [{ _id: "editor", name: "Editor", permissions: ["media:write"], isAdmin: false }],
        tenantId: "t1",
      }),
    )) as unknown as ConfigPageData;

    expect(data.permissions["config:media"].hasPermission).toBe(true);
    expect(data.permissions["config:imageeditor"].hasPermission).toBe(true);
    expect(data.permissions["config:users"].hasPermission).toBe(false);
    expect(data.permissions["config:settings"].hasPermission).toBe(false);
    expect(data.isAdmin).toBe(false);

    expect(vi.mocked(cacheService.set)).toHaveBeenCalledWith(
      "config:permissions:u-editor",
      expect.objectContaining({ "config:users": { hasPermission: false, isRateLimited: false } }),
      300_000,
    );
  });

  it("rejects a user without a role with 403 (failure-path)", async () => {
    await expect(
      load(
        makeEvent({
          user: { _id: "u-norole", email: "norole@example.com" },
          isAdmin: false,
          roles: [],
          tenantId: "t1",
        }),
      ),
    ).rejects.toMatchObject({
      status: 403,
      body: { message: "User role is missing for user norole@example.com" },
    });
  });

  it("maps every tile to a real catalog permission and keeps admin-only routes admin-gated", () => {
    for (const [contextId, permissionId] of Object.entries(CONFIG_TILE_PERMISSIONS)) {
      expect(isCatalogPermissionId(permissionId), `${contextId} -> ${permissionId}`).toBe(true);
    }

    // Routes whose loader rejects every non-admin must not be suggested to one.
    for (const adminOnlyTile of [
      "config:accessManagement",
      "config:automations",
      "config:extensions",
      "config:queue",
      "config:redirects",
      "config:systemMonitor",
      "config:trash",
      "config:webhooks",
    ]) {
      expect(CONFIG_TILE_PERMISSIONS[adminOnlyTile], adminOnlyTile).toBe("system:admin");
    }
  });

  it("shows an Editor the Design System and Dashboard tiles only (retest m6)", async () => {
    const data = (await load(
      makeEvent({
        user: {
          _id: "u-editor-default",
          email: "editor@example.com",
          role: "editor",
          permissions: [],
        },
        isAdmin: false,
        roles: [
          {
            _id: "editor",
            name: "Editor",
            permissions: [...DEFAULT_ROLE_GRANTS.editor],
            isAdmin: false,
          },
        ],
        tenantId: "t1",
      }),
    )) as unknown as ConfigPageData;

    expect(data.permissions["config:appearance"].hasPermission).toBe(true);
    expect(data.permissions["system:dashboard"].hasPermission).toBe(true);

    // No admin-only system settings leak into the Editor's grid.
    for (const adminOnlyTile of [
      "config:settings",
      "config:accessManagement",
      "config:automations",
      "config:extensions",
      "config:systemMonitor",
      "config:webhooks",
    ]) {
      expect(data.permissions[adminOnlyTile].hasPermission, adminOnlyTile).toBe(false);
    }

    const visible = new Set(
      Object.entries(data.permissions)
        .filter(([, entry]) => entry.hasPermission)
        .map(([contextId]) => contextId),
    );
    expect(visible.has("config:appearance")).toBe(true);
    expect(visible.has("system:dashboard")).toBe(true);
    // A usable grid, never the empty state that started the retest.
    expect(visible.size).toBeGreaterThanOrEqual(2);
  });
});

const SETTINGS_TILE = {
  id: "settings",
  label: "System Settings",
  displayLabel: "System Settings",
  name: "System Settings",
  description: "Database and infrastructure configuration — extensible via plugins",
};

const SYNC_TILE = {
  id: "sync",
  label: "Data Sync",
  displayLabel: "Content Sync",
  name: "Data Sync",
  description: "Import content from external platforms and sync config to filesystem",
};

const TRASH_TILE = {
  id: "trash",
  label: "Trash",
  displayLabel: "Trash",
  name: "Trash",
  description: "Recover or permanently delete soft-deleted content",
};

describe("config tile search", () => {
  it("matches the label, key, and description regardless of case", () => {
    expect(matchesConfigQuery(SETTINGS_TILE, tokenizeConfigQuery("settings"))).toBe(true);
    expect(matchesConfigQuery(SETTINGS_TILE, tokenizeConfigQuery("INFRASTRUCTURE"))).toBe(true);
    expect(matchesConfigQuery(SETTINGS_TILE, tokenizeConfigQuery("extensible"))).toBe(true);
  });

  it("folds punctuation so hyphenated queries still match", () => {
    expect(matchesConfigQuery(SETTINGS_TILE, tokenizeConfigQuery("system-settings"))).toBe(true);
    expect(matchesConfigQuery(SYNC_TILE, tokenizeConfigQuery("data_sync"))).toBe(true);
  });

  it("finds setting-level terms through the aliases", () => {
    expect(matchesConfigQuery(SETTINGS_TILE, tokenizeConfigQuery("cache"))).toBe(true);
    expect(matchesConfigQuery(SETTINGS_TILE, tokenizeConfigQuery("smtp"))).toBe(true);
    expect(matchesConfigQuery(SETTINGS_TILE, tokenizeConfigQuery("2fa"))).toBe(true);
    expect(matchesConfigQuery(SYNC_TILE, tokenizeConfigQuery("wordpress"))).toBe(true);
    expect(matchesConfigQuery(TRASH_TILE, tokenizeConfigQuery("restore"))).toBe(true);
  });

  it("requires every token (AND semantics)", () => {
    expect(matchesConfigQuery(SYNC_TILE, tokenizeConfigQuery("import migration"))).toBe(true);
    expect(matchesConfigQuery(SYNC_TILE, tokenizeConfigQuery("import cache"))).toBe(false);
  });

  it("returns false when nothing matches and true for an empty query", () => {
    expect(matchesConfigQuery(TRASH_TILE, tokenizeConfigQuery("no-such-page"))).toBe(false);
    expect(matchesConfigQuery(TRASH_TILE, tokenizeConfigQuery("   "))).toBe(true);
    expect(tokenizeConfigQuery("   ")).toEqual([]);
  });

  it("keeps aliases lower-case, trimmed, and non-empty", () => {
    for (const alias of Object.values(CONFIG_SEARCH_ALIASES)) {
      expect(alias.length).toBeGreaterThan(0);
      expect(alias).toBe(alias.trim());
      expect(alias).toBe(alias.toLowerCase());
    }
  });
});

const migrationEvent = {} as unknown as Parameters<typeof loadMigration>[0];

describe("config/migration +page.server", () => {
  it("permanently redirects to the smart-importer plugin page (load-contract)", async () => {
    // `load` throws synchronously, so wrap it to get a rejected promise.
    await expect(async () => loadMigration(migrationEvent)).rejects.toMatchObject({
      status: 301,
      location: "/config?plugin=smart-importer",
    });
  });

  it("no longer loops back to the removed in-app wizard route (failure-path)", async () => {
    const redirectError = (await Promise.resolve()
      .then(() => loadMigration(migrationEvent))
      .catch((err: unknown) => err)) as {
      status?: number;
      location?: string;
    };

    expect(redirectError.status).toBe(301);
    expect(redirectError.location).not.toBe("/config/migration");
    expect(redirectError.location).toContain("plugin=smart-importer");
  });
});
