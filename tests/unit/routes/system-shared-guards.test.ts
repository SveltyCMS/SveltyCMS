/**
 * @file tests/unit/routes/system-shared-guards.test.ts
 * @description Pins the shared system-handler guards (401-before-403 admin
 * checks and the super-admin-only `?tenantId=` override) plus the health and
 * version dispatch entries of `handleSystemRoutes`.
 *
 * Features:
 * - 401/403 ordering for authenticated vs admin sessions
 * - Super-admin-only tenant override with tenant-bound refusals
 * - Health and version endpoint routing shapes
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const { isMultiTenantEnabled } = vi.hoisted(() => ({
  isMultiTenantEnabled: vi.fn(() => true),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled,
}));

import {
  requireAdminUser,
  requireAuthenticatedUser,
  requireTenant,
  resolveRequestTenant,
} from "../../../src/routes/api/[...path]/handlers/system/system-shared";
import { handleSystemRoutes } from "@src/routes/api/[...path]/handlers/system";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";

const GLOBAL_ADMIN_ROLE = {
  _id: "admin",
  name: "Administrator",
  isAdmin: true,
  permissions: [],
  tenantId: null,
};

function eventFor(
  url: string,
  user: Record<string, unknown> | null,
  roles: Array<Record<string, unknown>> = [GLOBAL_ADMIN_ROLE],
): RequestEvent {
  return { url: new URL(url), locals: { user, roles, isAdmin: false } } as unknown as RequestEvent;
}

describe("system-shared guards", () => {
  beforeEach(() => {
    isMultiTenantEnabled.mockReturnValue(true);
  });

  it("rejects a missing session with 401", () => {
    expect(() => requireAuthenticatedUser(eventFor("http://x/api/system", null))).toThrow(
      expect.objectContaining({ status: 401 }),
    );
  });

  it("rejects a non-admin session with 403", () => {
    expect(() => requireAdminUser(eventFor("http://x/api/system", { role: "editor" }))).toThrow(
      expect.objectContaining({ status: 403 }),
    );
  });

  it("returns the admin user", () => {
    const user = { role: "admin", _id: "u1", isAdmin: true };
    expect(requireAdminUser(eventFor("http://x/api/system", user))).toBe(user);
  });

  it("requires a tenant only when multi-tenancy is enabled", () => {
    expect(() => requireTenant("")).toThrow(expect.objectContaining({ status: 400 }));
    isMultiTenantEnabled.mockReturnValue(false);
    expect(requireTenant("")).toBe("");
  });

  it("lets a master admin (tenantless, global admin role row) override the tenant", async () => {
    await expect(
      resolveRequestTenant(
        eventFor("http://x/api/automations?tenantId=t2", {
          _id: "master",
          role: "admin",
          isAdmin: true,
          tenantId: null,
        }),
        "t1",
        {
          role: "admin",
          isAdmin: true,
          tenantId: null,
          roleIds: ["admin"] as never,
        },
      ),
    ).resolves.toBe("t2");
  });

  it("blocks a tenant override for tenant-bound admins", async () => {
    await expect(
      resolveRequestTenant(
        eventFor("http://x/api/automations?tenantId=t2", {
          _id: "ta",
          role: "admin",
          isAdmin: true,
          tenantId: "t1",
        }),
        "t1",
        {
          role: "admin",
          isAdmin: true,
          tenantId: "t1" as never,
          roleIds: ["admin"] as never,
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("blocks a tenant-bound principal whose role string is super-admin", async () => {
    await expect(
      resolveRequestTenant(
        eventFor("http://x/api/automations?tenantId=t2", {
          _id: "forged",
          role: "super-admin",
          isAdmin: true,
          tenantId: "t1",
        }),
        "t1",
        {
          role: "super-admin",
          isAdmin: true,
          tenantId: "t1" as never,
          roleIds: ["super-admin"] as never,
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("blocks a tenantless admin whose role row cannot be resolved", async () => {
    await expect(
      resolveRequestTenant(
        eventFor(
          "http://x/api/automations?tenantId=t2",
          { _id: "ghost", role: "admin", isAdmin: true, tenantId: null },
          [],
        ),
        "t1",
        { role: "admin", isAdmin: true, tenantId: null, roleIds: ["admin"] as never },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe("handleSystemRoutes - System Endpoints", () => {
  it("routes GET /api/system/health to health handler", async () => {
    const mockCms = {
      db: {
        isConnected: vi.fn().mockResolvedValue(true),
      },
    } as unknown as LocalCMS;

    const mockUrl = new URL("http://localhost:5173/api/system/health");
    const event = {
      url: mockUrl,
      request: new Request(mockUrl),
      locals: {},
    } as unknown as RequestEvent;

    const response = await handleSystemRoutes(event, mockCms, "global" as DatabaseId, [
      "system",
      "health",
    ]);
    expect(response).toBeDefined();
    expect(response?.status).toBe(200);

    const body = await response?.json();
    expect(body.success).toBe(true);
    expect(body.data.database).toBe("connected");
  });

  it("routes GET /api/system?action=health to health handler", async () => {
    const mockCms = {
      db: {
        isConnected: vi.fn().mockResolvedValue(true),
      },
    } as unknown as LocalCMS;

    const mockUrl = new URL("http://localhost:5173/api/system?action=health");
    const event = {
      url: mockUrl,
      request: new Request(mockUrl),
      locals: {},
    } as unknown as RequestEvent;

    const response = await handleSystemRoutes(event, mockCms, "global" as DatabaseId, ["system"]);
    expect(response).toBeDefined();
    expect(response?.status).toBe(200);

    const body = await response?.json();
    expect(body.success).toBe(true);
    expect(body.data.database).toBe("connected");
  });

  it("routes GET /api/system/version to version handler", async () => {
    const mockCms = {} as unknown as LocalCMS;

    const mockUrl = new URL("http://localhost:5173/api/system/version");
    const event = {
      url: mockUrl,
      request: new Request(mockUrl),
      locals: {},
    } as unknown as RequestEvent;

    const response = await handleSystemRoutes(event, mockCms, "global" as DatabaseId, [
      "system",
      "version",
    ]);
    expect(response).toBeDefined();
    expect(response?.status).toBe(200);

    const body = await response?.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveProperty("currentVersion");
  });
});
