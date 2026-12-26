/**
 * @file tests/unit/routes/dashboard-widget-runtime.test.ts
 * @description Dashboard route contracts: user-scoped preference gates,
 * privileged widget endpoint resilience, and widget payload normalization.
 *
 * Features:
 * - Editor/admin dashboard preference scopes under the namespace gate
 * - Dashboard and database widget actions, 403/404 behavior, degraded health
 * - Media/log/avatar payload normalization and widget registry picker list
 */

import { describe, expect, it, vi } from "vitest";
import { handlePreferenceRoutes } from "@src/routes/api/[...path]/handlers/system/system-telemetry";
import { checkEndpointPermission } from "@src/databases/auth/endpoint-authorization";
import type { LocalCMS } from "@src/services/sdk";
import { createMockRequestEvent } from "../utils/mock-event";
import { handleDashboardRoutes } from "../../../src/routes/api/[...path]/handlers/dashboard";
import { handleDatabaseRoutes } from "../../../src/routes/api/[...path]/handlers/system/system-database";
import type { DatabaseId } from "@src/content/types";
import { getInstalledDashboardWidgets } from "@src/services/core/dashboard-manifest-registry";
import { manifestsToPickerList } from "../../../src/routes/(app)/dashboard/widget-runtime";
import { toMediaFiles } from "../../../src/routes/(app)/dashboard/widgets/last5-media/media-list";
import { toLogEntries } from "../../../src/routes/(app)/dashboard/widgets/logs/log-list";
import {
  getAvatarUrl,
  getInitials,
} from "../../../src/routes/(app)/dashboard/widgets/user-online/avatar";

describe("dashboard-preferences-scope", () => {
  const TENANT = "t1";
  const EDITOR = { _id: "ed1", email: "editor@test.dev", role: "editor", isAdmin: false };
  const ADMIN = { _id: "admin1", email: "admin@test.dev", role: "admin", isAdmin: true };
  const EDITOR_ROLES = [
    { _id: "editor", name: "Editor", isAdmin: false, permissions: ["system:dashboard"] },
  ];

  function cmsWithPreferences() {
    const preferences = {
      get: vi.fn().mockResolvedValue({ success: true, data: { preferences: [] } }),
      set: vi.fn().mockResolvedValue({ success: true }),
      delete: vi.fn().mockResolvedValue({ success: true }),
    };
    return { cms: { db: { system: { preferences } } } as unknown as LocalCMS, preferences };
  }

  describe("system-preferences namespace gate", () => {
    it("lets a seeded editor through with the dashboard capability", () => {
      expect(
        checkEndpointPermission(EDITOR, EDITOR_ROLES, "GET", "system-preferences", [
          "system-preferences",
        ]),
      ).toBe(true);
      expect(
        checkEndpointPermission(EDITOR, EDITOR_ROLES, "POST", "system-preferences", [
          "system-preferences",
        ]),
      ).toBe(true);
    });
  });

  describe("user-scope preferences", () => {
    it("reads the caller's own dashboard layout", async () => {
      const { cms, preferences } = cmsWithPreferences();
      const event = createMockRequestEvent({
        method: "GET",
        url: "/api/system-preferences?key=dashboard.layout.default",
        user: EDITOR,
        locals: { isAdmin: false },
      });

      const response = await handlePreferenceRoutes(event, cms, TENANT as never, [
        "system-preferences",
      ]);

      expect(response.status).toBe(200);
      expect(preferences.get).toHaveBeenCalledWith(
        "dashboard.layout.default",
        expect.objectContaining({ scope: "user", userId: "ed1" }),
      );
    });

    it("writes only the caller's own user-scoped key", async () => {
      const { cms, preferences } = cmsWithPreferences();
      const event = createMockRequestEvent({
        method: "POST",
        path: "system-preferences",
        body: { key: "dashboard.layout.default", value: { preferences: [] } },
        user: EDITOR,
        locals: { isAdmin: false },
      });

      const response = await handlePreferenceRoutes(event, cms, TENANT as never, [
        "system-preferences",
      ]);

      expect(response.status).toBe(200);
      expect(preferences.set).toHaveBeenCalledWith(
        "dashboard.layout.default",
        expect.anything(),
        expect.objectContaining({ scope: "user", userId: "ed1" }),
      );
    });

    it("denies system scope to an editor", async () => {
      const { cms } = cmsWithPreferences();
      const event = createMockRequestEvent({
        method: "GET",
        url: "/api/system-preferences?key=site.name&scope=system",
        user: EDITOR,
        locals: { isAdmin: false },
      });

      await expect(
        handlePreferenceRoutes(event, cms, TENANT as never, ["system-preferences"]),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("lets an admin read system scope", async () => {
      const { cms, preferences } = cmsWithPreferences();
      const event = createMockRequestEvent({
        method: "GET",
        url: "/api/system-preferences?key=site.name&scope=system",
        user: ADMIN,
        locals: { isAdmin: true },
      });

      const response = await handlePreferenceRoutes(event, cms, TENANT as never, [
        "system-preferences",
      ]);

      expect(response.status).toBe(200);
      expect(preferences.get).toHaveBeenCalledWith(
        "site.name",
        expect.objectContaining({ scope: "system", userId: undefined }),
      );
    });
  });
});

describe("dashboard-widget-endpoints", () => {
  const TENANT = "t1" as DatabaseId;

  function fakeEvent(action: string, isAdmin = true) {
    const url = new URL(`http://localhost/api/dashboard/${action}`);
    return {
      url,
      request: new Request(url),
      locals: { isAdmin, user: { _id: "admin-1", role: isAdmin ? "admin" : "editor" } },
    } as never;
  }

  /** CMS stub: the widget's action is the only thing that reads it. */
  function cmsWithSearch(items: unknown[]) {
    return {
      db: {
        isConnected: vi.fn(async () => true),
      },
      collections: {
        search: vi.fn(async () => ({ items, total: items.length, page: 1, pageSize: 5 })),
      },
    } as unknown as LocalCMS;
  }

  describe("privileged dashboard widgets", () => {
    it("rejects non-admin callers before reading operational data", async () => {
      for (const action of [
        "system-messages",
        "system-info",
        "audit",
        "logs",
        "security",
        "cache-metrics",
        "online-user",
        "commerce-orders",
        "metrics",
      ]) {
        await expect(
          handleDashboardRoutes(fakeEvent(action, false), {} as LocalCMS, TENANT, [
            "dashboard",
            action,
          ]),
        ).rejects.toMatchObject({ status: 403 });
      }
    });
  });

  describe("last5-content dashboard widget", () => {
    it("answers the action the widget polls", async () => {
      const cms = cmsWithSearch([{ _id: "c1", title: "Hello", updatedAt: "2026-01-01" }]);

      const res = await handleDashboardRoutes(fakeEvent("last5-content"), cms, TENANT, [
        "dashboard",
        "last5-content",
      ]);

      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({ id: "c1", title: "Hello" });
      expect(cms.collections.search).toHaveBeenCalledTimes(1);
    });

    it("answers 404 for the unimplemented bare `last5` action", async () => {
      const cms = cmsWithSearch([]);

      await expect(
        handleDashboardRoutes(fakeEvent("last5"), cms, TENANT, ["dashboard", "last5"]),
      ).rejects.toMatchObject({ status: 404 });
      // The widget would render empty either way — the difference is that this is a
      // named 404 instead of a silent empty list.
      expect(cms.collections.search).not.toHaveBeenCalled();
    });
  });

  describe("monitoring widgets resilience", () => {
    it("serves health safely even when db is disconnected", async () => {
      const cms = {
        db: { isConnected: vi.fn(async () => false) },
      } as unknown as LocalCMS;

      const res = await handleDashboardRoutes(fakeEvent("health"), cms, TENANT, [
        "dashboard",
        "health",
      ]);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.status).toBe("degraded");
      expect(body.database).toBe("disconnected");
    });

    it("serves system-messages fallback when audit service is empty", async () => {
      const cms = {} as unknown as LocalCMS;
      const res = await handleDashboardRoutes(fakeEvent("system-messages"), cms, TENANT, [
        "dashboard",
        "system-messages",
      ]);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBeGreaterThanOrEqual(1);
    });

    it("serves database pool-diagnostics without licensing block", async () => {
      const cms = { db: {} } as unknown as LocalCMS;
      const url = new URL("http://localhost/api/database/pool-diagnostics");
      const event = {
        url,
        request: new Request(url),
        locals: { isAdmin: true, user: { _id: "admin-1", role: "admin" } },
      } as never;

      const res = await handleDatabaseRoutes(event, cms, TENANT, ["database", "pool-diagnostics"]);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: Record<string, unknown> };
      expect(body.success).toBe(true);
      expect(body.data).toHaveProperty("totalConnections");
      expect(body.data).toHaveProperty("healthStatus");
    });
  });
});

describe("dashboard-widget-payloads", () => {
  describe("last5-media payload", () => {
    it("uses the stored _id as a stable, unique key", () => {
      const files = toMediaFiles([
        { _id: "m1", filename: "a.png", mimeType: "image/png", size: 10 },
        { _id: "m2", filename: "b.png", mimeType: "image/png", size: 20 },
      ]);

      expect(files.map((file) => file.id)).toEqual(["m1", "m2"]);
      expect(new Set(files.map((file) => file.id)).size).toBe(2);
      expect(files[0].mimeType).toBe("image/png");
    });

    it("accepts an { items } envelope and never leaves a missing id", () => {
      const files = toMediaFiles({ items: [{ filename: "no-id.png" }] });
      expect(files).toHaveLength(1);
      expect(files[0].id).toBeTruthy();
    });
  });

  describe("logs payload", () => {
    it("reads the list out of the paginated envelope", () => {
      const logs = toLogEntries({
        logs: [{ timestamp: "2026-01-01T00:00:00.000Z", level: "info", message: "hello" }],
        total: 1,
      });
      expect(logs).toHaveLength(1);
      expect(logs[0].message).toBe("hello");
    });

    it("still accepts a bare array", () => {
      expect(
        toLogEntries([{ timestamp: "2026-01-01T00:00:00.000Z", level: "warn", message: "oops" }]),
      ).toHaveLength(1);
    });
  });

  describe("user-online avatar", () => {
    it("never builds a third-party avatar URL from the email", () => {
      expect(getAvatarUrl({ name: "Ada Lovelace", avatarUrl: null })).toBeNull();
      expect(getAvatarUrl({ name: "Grace Hopper", avatarUrl: "/media/grace.png" })).toBe(
        "/media/grace.png",
      );
    });

    it("renders initials locally when no avatar is stored", () => {
      expect(getInitials("Ada Lovelace")).toBe("AL");
      expect(getInitials("")).toBe("?");
    });
  });

  describe("dashboard widget registry", () => {
    it("discovers built-in widget packages", () => {
      const widgets = getInstalledDashboardWidgets();
      expect(widgets.length).toBeGreaterThan(0);
      expect(widgets.map((w) => w.id)).toContain("cpu");
    });

    it("builds a non-empty picker list", () => {
      const picker = manifestsToPickerList(getInstalledDashboardWidgets());
      expect(picker.length).toBeGreaterThan(0);
    });
  });
});
