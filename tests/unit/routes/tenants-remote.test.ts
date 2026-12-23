/**
 * @file tests/unit/routes/tenants-remote.test.ts
 * @description Runtime guard and delegation tests for tenant remote commands.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  multiTenant: true,
  systemAdmin: true,
  user: { _id: "u-admin", role: "admin" } as Record<string, unknown> | null,
  dbAdapter: { marker: "scoped" } as Record<string, unknown> | undefined,
  dbAdapterUnscoped: { marker: "unscoped" } as Record<string, unknown> | undefined,
  tenantId: null as string | null,
  roles: [] as unknown[],
}));

vi.mock("$app/server", () => ({
  command: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  query: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  getRequestEvent: () => ({ locals: state }),
}));

vi.mock("@utils/tenant-isolation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/tenant-isolation.server")>();
  return { ...actual, isMultiTenantEnabled: () => state.multiTenant };
});

vi.mock("@src/databases/auth/system-admin", () => ({
  evaluateSystemAdmin: () => ({ isSystemAdmin: state.systemAdmin }),
}));

const actionMocks = vi.hoisted(() => ({
  toggleTenantStatus: vi.fn().mockResolvedValue({ success: true, action: "toggle" }),
  createTenant: vi.fn().mockResolvedValue({ success: true, action: "create" }),
  updateTenant: vi.fn().mockResolvedValue({ success: true, action: "update" }),
  deleteTenant: vi.fn().mockResolvedValue({ success: true, action: "delete" }),
}));

vi.mock("@src/routes/(app)/config/tenants/tenants-actions.server", () => actionMocks);

import {
  toggleTenantStatus,
  createTenant,
  updateTenant,
  deleteTenant,
} from "@src/routes/(app)/config/tenants/tenants.remote";

describe("tenants remote command guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.multiTenant = true;
    state.systemAdmin = true;
    state.user = { _id: "u-admin", role: "admin" };
    state.dbAdapter = { marker: "scoped" };
    state.dbAdapterUnscoped = { marker: "unscoped" };
    state.tenantId = null;
    state.roles = [];
  });

  it("rejects when multi-tenancy is disabled", async () => {
    state.multiTenant = false;
    await expect(createTenant({ name: "Acme" })).rejects.toMatchObject({ status: 403 });
    expect(actionMocks.createTenant).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated callers with 401", async () => {
    state.user = null;
    await expect(updateTenant({ tenantId: "t1", name: "Renamed" })).rejects.toMatchObject({
      status: 401,
    });
  });

  it("rejects non-system-admin callers with 403", async () => {
    state.systemAdmin = false;
    await expect(toggleTenantStatus({ tenantId: "t1", status: "suspended" })).rejects.toMatchObject(
      { status: 403 },
    );
  });

  it("rejects when no database adapter is available", async () => {
    state.dbAdapter = undefined;
    await expect(deleteTenant({ tenantId: "t1" })).rejects.toMatchObject({ status: 500 });
  });

  it("forwards tenant actions to the unscoped adapter after the guard passes", async () => {
    state.tenantId = "master-tenant";

    await expect(createTenant({ name: "Acme", plan: "pro" })).resolves.toEqual({
      success: true,
      action: "create",
    });
    await expect(updateTenant({ tenantId: "t1", name: "Renamed" })).resolves.toEqual({
      success: true,
      action: "update",
    });
    await expect(toggleTenantStatus({ tenantId: "t1", status: "active" })).resolves.toEqual({
      success: true,
      action: "toggle",
    });
    await expect(deleteTenant({ tenantId: "t1" })).resolves.toEqual({
      success: true,
      action: "delete",
    });

    expect(actionMocks.createTenant).toHaveBeenCalledWith(
      { name: "Acme", plan: "pro" },
      state.dbAdapterUnscoped,
    );
    expect(actionMocks.updateTenant).toHaveBeenCalledWith(
      { tenantId: "t1", name: "Renamed" },
      state.dbAdapterUnscoped,
    );
    expect(actionMocks.toggleTenantStatus).toHaveBeenCalledWith(
      { tenantId: "t1", status: "active" },
      state.dbAdapterUnscoped,
    );
    expect(actionMocks.deleteTenant).toHaveBeenCalledWith(
      { tenantId: "t1", currentTenantId: "master-tenant" },
      state.dbAdapterUnscoped,
    );
  });

  it("falls back to the scoped adapter when no unscoped adapter is attached", async () => {
    state.dbAdapterUnscoped = undefined;
    await createTenant({ name: "Fallback" });
    expect(actionMocks.createTenant).toHaveBeenCalledWith({ name: "Fallback" }, state.dbAdapter);
  });
});
