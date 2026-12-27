/**
 * @file tests/unit/api/backups-restore-plan-tenant.test.ts
 * @description Restore-plan tenant containment for the backup handler: a
 * tenant-bound admin cannot create a restore plan for a backup whose manifest
 * belongs to another tenant, while a master admin may.
 *
 * Features:
 * - Non-admin callers are rejected by `requireAdminUser`
 * - Tenant admin with a foreign manifest receives 403 TENANT_MISMATCH
 * - Same-tenant manifest succeeds and master admin may cross tenants
 *
 * Boundaries mocked: backup service (lazy import).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";

const mocks = vi.hoisted(() => ({
  createRestorePlan: vi.fn(),
}));

vi.mock("@src/services/core/backup-service", () => ({
  backupService: {
    createRestorePlan: mocks.createRestorePlan,
  },
}));

import { handleBackupRoutes } from "@src/routes/api/[...path]/handlers/backups";

const TENANT = "tenant-a" as never;
const TENANT_ADMIN = {
  _id: "tadmin-1",
  email: "tadmin@example.com",
  role: "admin",
  isAdmin: true,
  tenantId: "tenant-a",
};
const TENANT_ROLES = [{ _id: "admin", name: "Admin", isAdmin: true, tenantId: "tenant-a" }];
const MASTER_ADMIN = { _id: "master-1", email: "master@example.com", role: "admin", isAdmin: true };
const MASTER_ROLES = [{ _id: "admin", name: "Administrator", isAdmin: true }];

function restorePlanEvent(user: Record<string, unknown> | null, roles: unknown[]) {
  return createMockRequestEvent({
    method: "POST",
    path: "backups/restore-plan",
    body: { backupPath: "/backups/nightly.bak" },
    user,
    roles: roles as Array<Record<string, unknown>>,
    tenantId: "tenant-a",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("backup restore-plan tenant containment", () => {
  it("rejects non-admin callers with 403", async () => {
    const event = restorePlanEvent(
      { _id: "editor-1", email: "e@example.com", role: "editor", isAdmin: false },
      [],
    );

    await expect(
      handleBackupRoutes(event, {} as never, TENANT, ["backups", "restore-plan"]),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(mocks.createRestorePlan).not.toHaveBeenCalled();
  });

  it("rejects a tenant admin creating a restore plan from another tenant's manifest", async () => {
    mocks.createRestorePlan.mockResolvedValueOnce({
      success: true,
      message: "Restore plan ready",
      plan: { manifest: { tenantId: "tenant-b" } },
    });
    const event = restorePlanEvent(TENANT_ADMIN, TENANT_ROLES);

    const response = await handleBackupRoutes(event, {} as never, TENANT, [
      "backups",
      "restore-plan",
    ]);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      success: false,
      message: expect.stringContaining("cannot create restore plan"),
      error: { code: "TENANT_MISMATCH", status: 403 },
    });
  });

  it("allows a tenant admin to create a restore plan for its own tenant", async () => {
    mocks.createRestorePlan.mockResolvedValueOnce({
      success: true,
      message: "Restore plan ready",
      plan: { manifest: { tenantId: "tenant-a" } },
    });
    const event = restorePlanEvent(TENANT_ADMIN, TENANT_ROLES);

    const response = await handleBackupRoutes(event, {} as never, TENANT, [
      "backups",
      "restore-plan",
    ]);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      data: { message: "Restore plan ready", plan: { manifest: { tenantId: "tenant-a" } } },
    });
  });

  it("allows a master admin to create a restore plan across tenants", async () => {
    mocks.createRestorePlan.mockResolvedValueOnce({
      success: true,
      message: "Restore plan ready",
      plan: { manifest: { tenantId: "tenant-b" } },
    });
    const event = restorePlanEvent(MASTER_ADMIN, MASTER_ROLES);

    const response = await handleBackupRoutes(event, {} as never, TENANT, [
      "backups",
      "restore-plan",
    ]);

    expect(response.status).toBe(200);
  });
});
