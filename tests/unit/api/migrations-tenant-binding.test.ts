/**
 * @file tests/unit/api/migrations-tenant-binding.test.ts
 * @description Tenant-bound migration plan store and admin gates: plans expire
 * after their TTL, stored plans are bound to the creating tenant, unstored
 * plans require system-admin privileges, and missing plans map to API errors.
 *
 * Features:
 * - Plan TTL timer evicts the stored plan
 * - Apply rejects tenant-admin direct plans and cross-tenant stored plans
 * - Apply rejects missing plan/planId payloads with 400
 * - Verify rejects a stored plan from another tenant while keeping ledger IDs working
 *
 * Boundaries mocked: migration engine and content registry.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeHandler } from "../utils/api-handler-invoke";

const mocks = vi.hoisted(() => ({
  createPlan: vi.fn(),
  applyMigration: vi.fn(),
  verifyMigration: vi.fn(),
  getStatus: vi.fn(),
  getHistory: vi.fn(),
  getCollection: vi.fn(),
}));

vi.mock("@src/services/core/migration-engine", () => ({
  MigrationEngine: {
    createPlan: mocks.createPlan,
    applyMigration: mocks.applyMigration,
    verifyMigration: mocks.verifyMigration,
    getStatus: mocks.getStatus,
    getHistory: mocks.getHistory,
  },
}));

vi.mock("@stores/content-registry.svelte", () => ({
  contentStore: { getCollection: mocks.getCollection },
}));

import { handleMigrationRoutes } from "@src/routes/api/[...path]/handlers/migrations";

const CODE_SCHEMA = { _id: "posts", name: "posts", fields: [] };
const PLAN = {
  planId: "plan-1",
  collectionId: "posts",
  changes: [],
  requiresMigration: true,
};
const SYSTEM_ADMIN = {
  _id: "sys-admin-1",
  email: "sys@test.com",
  role: "admin",
  isAdmin: true,
};
const SYSTEM_ROLES = [{ _id: "admin", name: "Administrator", isAdmin: true }];
const TENANT_A_ADMIN = {
  _id: "tenant-a-admin",
  email: "ta@test.com",
  role: "admin",
  isAdmin: true,
  tenantId: "tenant-a",
};
const TENANT_A_ROLES = [{ _id: "admin", name: "Admin", isAdmin: true, tenantId: "tenant-a" }];
const TENANT_B_ADMIN = {
  _id: "tenant-b-admin",
  email: "tb@test.com",
  role: "admin",
  isAdmin: true,
  tenantId: "tenant-b",
};
const TENANT_B_ROLES = [{ _id: "admin", name: "Admin", isAdmin: true, tenantId: "tenant-b" }];
const PLAN_TTL_MS = 30 * 60 * 1000;

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createPlan.mockResolvedValue(PLAN);
  mocks.applyMigration.mockResolvedValue({
    success: true,
    message: "Migration applied",
    migrationId: "mig-new",
  });
  mocks.verifyMigration.mockResolvedValue({ passed: true, message: "Verification passed" });
  mocks.getCollection.mockReturnValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("migration plan store lifecycle and tenant binding", () => {
  it("evicts a stored plan when its TTL timer fires", async () => {
    vi.useFakeTimers();
    mocks.createPlan.mockResolvedValueOnce({ ...PLAN, planId: "plan-expiring" });

    const planResponse = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/plan",
      body: { codeSchema: CODE_SCHEMA },
      user: SYSTEM_ADMIN,
      roles: SYSTEM_ROLES,
      tenantId: "t1",
    });
    expect(planResponse.status).toBe(200);

    vi.advanceTimersByTime(PLAN_TTL_MS + 1);

    const applyResponse = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { planId: "plan-expiring" },
      user: SYSTEM_ADMIN,
      roles: SYSTEM_ROLES,
      tenantId: "t1",
    });
    expect(applyResponse.status).toBe(404);
    expect(await json(applyResponse)).toMatchObject({ code: "PLAN_NOT_FOUND" });
    expect(mocks.applyMigration).not.toHaveBeenCalled();
  });

  it("rejects a plan/planId-less apply payload with 400", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { codeSchema: CODE_SCHEMA },
      user: SYSTEM_ADMIN,
      roles: SYSTEM_ROLES,
      tenantId: "t1",
    });

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.applyMigration).not.toHaveBeenCalled();
  });

  it("rejects direct unstored plans for tenant admins but allows system admins", async () => {
    const denied = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { plan: PLAN, codeSchema: CODE_SCHEMA, confirmed: true },
      user: TENANT_A_ADMIN,
      roles: TENANT_A_ROLES,
      tenantId: "tenant-a",
    });
    expect(denied.status).toBe(403);
    expect(await json(denied)).toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.applyMigration).not.toHaveBeenCalled();

    const allowed = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { plan: PLAN, codeSchema: CODE_SCHEMA, confirmed: true },
      user: SYSTEM_ADMIN,
      roles: SYSTEM_ROLES,
      tenantId: "t1",
    });
    expect(allowed.status).toBe(200);
    expect(mocks.applyMigration).toHaveBeenCalledTimes(1);
  });

  it("allows a tenant admin to apply its own stored plan and rejects another tenant's", async () => {
    mocks.createPlan.mockResolvedValueOnce({ ...PLAN, planId: "plan-tenant-a" });
    const planResponse = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/plan",
      body: { codeSchema: CODE_SCHEMA },
      user: TENANT_A_ADMIN,
      roles: TENANT_A_ROLES,
      tenantId: "tenant-a",
    });
    expect(planResponse.status).toBe(200);

    const foreignApply = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { planId: "plan-tenant-a" },
      user: TENANT_B_ADMIN,
      roles: TENANT_B_ROLES,
      tenantId: "tenant-b",
    });
    expect(foreignApply.status).toBe(403);
    expect(await json(foreignApply)).toMatchObject({ code: "TENANT_MISMATCH" });
    expect(mocks.applyMigration).not.toHaveBeenCalled();

    const ownApply = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { planId: "plan-tenant-a", codeSchema: CODE_SCHEMA },
      user: TENANT_A_ADMIN,
      roles: TENANT_A_ROLES,
      tenantId: "tenant-a",
    });
    expect(ownApply.status).toBe(200);
    expect(mocks.applyMigration).toHaveBeenCalledWith(
      expect.objectContaining({ planId: "plan-tenant-a" }),
      { _id: "posts", name: "posts", fields: [] },
      expect.objectContaining({ tenantId: "tenant-a" }),
    );
  });

  it("rejects verifying a stored plan owned by another tenant", async () => {
    mocks.createPlan.mockResolvedValueOnce({ ...PLAN, planId: "plan-verify-a" });
    const planResponse = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/plan",
      body: { codeSchema: CODE_SCHEMA },
      user: TENANT_A_ADMIN,
      roles: TENANT_A_ROLES,
      tenantId: "tenant-a",
    });
    expect(planResponse.status).toBe(200);

    const foreignVerify = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { planId: "plan-verify-a", codeSchema: CODE_SCHEMA },
      user: TENANT_B_ADMIN,
      roles: TENANT_B_ROLES,
      tenantId: "tenant-b",
    });
    expect(foreignVerify.status).toBe(403);
    expect(await json(foreignVerify)).toMatchObject({ code: "TENANT_MISMATCH" });
    expect(mocks.verifyMigration).not.toHaveBeenCalled();

    const ledgerVerify = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { migrationId: "mig-ledger", codeSchema: CODE_SCHEMA },
      user: TENANT_B_ADMIN,
      roles: TENANT_B_ROLES,
      tenantId: "tenant-b",
    });
    expect(ledgerVerify.status).toBe(200);
    expect(mocks.verifyMigration).toHaveBeenCalledWith(CODE_SCHEMA, "mig-ledger", {
      tenantId: "tenant-b",
    });
  });

  it("rejects non-admin callers before touching the engine", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/plan",
      body: { codeSchema: CODE_SCHEMA },
      user: { _id: "editor-1", email: "e@test.com", role: "editor", isAdmin: false },
      roles: [],
      tenantId: "t1",
    });
    expect(response.status).toBe(403);
    expect(mocks.createPlan).not.toHaveBeenCalled();
  });
});
