/**
 * @file tests/unit/api/system-mgmt-refresh-setup.test.ts
 * @description System management refresh/setup contracts: cross-tenant refresh
 * is master-admin only, same-tenant refresh warms the GraphQL schema with the
 * effective tenant, and setup `initialize` requires an admin session.
 *
 * Features:
 * - Tenant-scoped admin refresh defaults to its own tenant and warms Yoga with it
 * - Cross-tenant refresh is rejected for tenant admins and allowed for master admins
 * - Setup initialize rejects anonymous/editor callers and reinitializes for admins
 *
 * Boundaries mocked: GraphQL Yoga schema warm-up.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";
import type { LocalCMS } from "@src/services/sdk";

const mocks = vi.hoisted(() => ({
  getYogaApp: vi.fn(async () => undefined),
  refresh: vi.fn(),
  reinitialize: vi.fn(),
}));

vi.mock("@src/routes/api/graphql/+server", () => ({
  _getYogaApp: mocks.getYogaApp,
}));

import {
  handleSetupRoutes,
  handleSystemMgmtRoutes,
} from "@src/routes/api/[...path]/handlers/system/system-mgmt";

const TENANT_A = "tenant-a" as never;
const FAKE_DB = { name: "fake-db" };
const TENANT_ADMIN = {
  _id: "tenant-admin-1",
  email: "ta@example.com",
  role: "admin",
  isAdmin: true,
  tenantId: "tenant-a",
};
const TENANT_ROLES = [{ _id: "admin", name: "Admin", isAdmin: true, tenantId: "tenant-a" }];
const MASTER_ADMIN = {
  _id: "master-admin-1",
  email: "master@example.com",
  role: "admin",
  isAdmin: true,
};
const MASTER_ROLES = [{ _id: "admin", name: "Administrator", isAdmin: true }];
const EDITOR = { _id: "editor-1", email: "editor@example.com", role: "editor", isAdmin: false };

function makeCms() {
  return {
    db: FAKE_DB,
    system: { refresh: mocks.refresh, reinitialize: mocks.reinitialize },
  } as unknown as LocalCMS;
}

function refreshEvent(user: Record<string, unknown> | null, roles: unknown[], body: unknown) {
  return createMockRequestEvent({
    method: "POST",
    path: "system/refresh",
    body,
    user,
    roles: roles as Array<Record<string, unknown>>,
    tenantId: "tenant-a",
  });
}

function setupEvent(user: Record<string, unknown> | null, roles: unknown[] = []) {
  return createMockRequestEvent({
    method: "POST",
    path: "setup/initialize",
    body: {},
    user,
    roles: roles as Array<Record<string, unknown>>,
    tenantId: "tenant-a",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getYogaApp.mockResolvedValue(undefined);
  mocks.refresh.mockResolvedValue({ refreshed: true });
  mocks.reinitialize.mockResolvedValue({ reinitialized: true });
});

describe("system refresh tenant targeting", () => {
  it("defaults to the bound tenant and warms the GraphQL schema with it", async () => {
    const event = refreshEvent(TENANT_ADMIN, TENANT_ROLES, {});

    const response = await handleSystemMgmtRoutes(event, makeCms(), TENANT_A, [
      "system",
      "refresh",
    ]);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: { refreshed: true } });
    expect(mocks.refresh).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      skipReconciliation: false,
    });
    expect(mocks.getYogaApp).toHaveBeenCalledWith(FAKE_DB, "tenant-a");
  });

  it("honors a same-tenant body override and skipReconciliation flag", async () => {
    const event = refreshEvent(TENANT_ADMIN, TENANT_ROLES, {
      tenantId: "tenant-a",
      skipReconciliation: true,
    });

    const response = await handleSystemMgmtRoutes(event, makeCms(), TENANT_A, [
      "system",
      "refresh",
    ]);

    expect(response.status).toBe(200);
    expect(mocks.refresh).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      skipReconciliation: true,
    });
  });

  it("rejects cross-tenant refresh for tenant-scoped admins", async () => {
    const event = refreshEvent(TENANT_ADMIN, TENANT_ROLES, { tenantId: "tenant-b" });

    await expect(
      handleSystemMgmtRoutes(event, makeCms(), TENANT_A, ["system", "refresh"]),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.getYogaApp).not.toHaveBeenCalled();
  });

  it("allows cross-tenant refresh for master admins and warms the target schema", async () => {
    const event = refreshEvent(MASTER_ADMIN, MASTER_ROLES, { tenantId: "tenant-b" });

    const response = await handleSystemMgmtRoutes(event, makeCms(), TENANT_A, [
      "system",
      "refresh",
    ]);

    expect(response.status).toBe(200);
    expect(mocks.refresh).toHaveBeenCalledWith({
      tenantId: "tenant-b",
      skipReconciliation: false,
    });
    expect(mocks.getYogaApp).toHaveBeenCalledWith(FAKE_DB, "tenant-b");
  });
});

describe("setup initialize admin gate", () => {
  it("reinitializes the system for an authenticated admin", async () => {
    const response = await handleSetupRoutes(
      setupEvent(TENANT_ADMIN, TENANT_ROLES),
      makeCms(),
      TENANT_A,
      ["setup", "initialize"],
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: { reinitialized: true } });
    expect(mocks.reinitialize).toHaveBeenCalledWith(true);
  });

  it("rejects anonymous callers with 401 and editors with 403", async () => {
    await expect(
      handleSetupRoutes(setupEvent(null), makeCms(), TENANT_A, ["setup", "initialize"]),
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });

    await expect(
      handleSetupRoutes(setupEvent(EDITOR), makeCms(), TENANT_A, ["setup", "initialize"]),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(mocks.reinitialize).not.toHaveBeenCalled();
  });
});
