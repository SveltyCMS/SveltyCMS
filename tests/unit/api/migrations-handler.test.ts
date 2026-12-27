/**
 * @file tests/unit/api/migrations-handler.test.ts
 * @description Unit tests for the data migration API handler (`/api/migrations/*`).
 *
 * Boundaries mocked: the migration engine (lazy dynamic import) and the content
 * store used for schema resolution. Handler routing, plan caching, tenant
 * scoping, and AppError-to-response mapping run for real.
 *
 * Features:
 * - Apply forwards the resolved tenantId (including the "global" fallback)
 * - Verify resolves migrationId (ledger lookup), cached planId, uncached planId
 * - Verify rejects requests with neither migrationId nor planId (400)
 * - Invalid collection resolution surfaces as an AppError response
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

const USER = {
  _id: "user-1",
  email: "user@test.com",
  role: "admin",
  isAdmin: true,
};
const CODE_SCHEMA = { _id: "posts", name: "posts", fields: [] };
const PLAN = {
  planId: "plan-1",
  collectionId: "posts",
  changes: [],
  requiresMigration: true,
};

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
  mocks.verifyMigration.mockResolvedValue({
    passed: true,
    message: "Verification passed",
    details: [],
  });
  mocks.getCollection.mockReturnValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("handleMigrationRoutes apply", () => {
  it("passes the resolved tenantId and caller to applyMigration", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { plan: PLAN, codeSchema: CODE_SCHEMA, confirmed: true },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(mocks.applyMigration).toHaveBeenCalledWith(PLAN, CODE_SCHEMA, {
      confirmed: true,
      appliedBy: "user-1",
      tenantId: "t1",
    });
    expect(await json(response)).toMatchObject({
      success: true,
      data: { success: true, migrationId: "mig-new" },
    });
  });

  it("falls back to the global tenant when no tenantId is bound", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { plan: PLAN, codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: null,
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(mocks.applyMigration).toHaveBeenCalledWith(
      PLAN,
      CODE_SCHEMA,
      expect.objectContaining({ confirmed: false, appliedBy: "user-1", tenantId: "global" }),
    );
  });

  it("returns an AppError response when the collection schema cannot be resolved", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/apply",
      body: { plan: { ...PLAN, collectionId: "missing" }, confirmed: true },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(response.status).toBe(404);
    expect(mocks.getCollection).toHaveBeenCalledWith("missing");
    expect(mocks.applyMigration).not.toHaveBeenCalled();
    expect(await json(response)).toMatchObject({
      success: false,
      message: 'Collection "missing" not found',
    });
  });
});

describe("handleMigrationRoutes verify", () => {
  it("verifies using a trimmed migrationId against the ledger", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { migrationId: "  mig-42  ", codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(mocks.verifyMigration).toHaveBeenCalledWith(CODE_SCHEMA, "mig-42", {
      tenantId: "t1",
    });
    expect(await json(response)).toMatchObject({
      success: true,
      data: { passed: true, message: "Verification passed" },
    });
  });

  it("prefers migrationId when both migrationId and planId are supplied", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { migrationId: "mig-7", planId: "plan-ignored", codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(mocks.verifyMigration).toHaveBeenCalledWith(CODE_SCHEMA, "mig-7", {
      tenantId: "t1",
    });
  });

  it("verifies a cached planId with the cached plan object", async () => {
    vi.useFakeTimers();
    const cachedPlan = { ...PLAN, planId: "plan-cached" };
    mocks.createPlan.mockResolvedValueOnce(cachedPlan);

    const planResponse = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/plan",
      body: { codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });
    expect(planResponse.status).toBe(200);
    expect(await json(planResponse)).toMatchObject({
      success: true,
      data: { planId: "plan-cached" },
    });

    const verifyResponse = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { planId: " plan-cached ", codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(verifyResponse.status).toBe(200);
    expect(mocks.verifyMigration).toHaveBeenCalledWith(CODE_SCHEMA, cachedPlan, {
      tenantId: "t1",
    });
  });

  it("verifies an uncached planId as a trimmed ledger id string", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { planId: " plan-expired ", codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(mocks.verifyMigration).toHaveBeenCalledWith(CODE_SCHEMA, "plan-expired", {
      tenantId: "t1",
    });
  });

  it("falls back to the global tenant when no tenantId is bound", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { migrationId: "mig-global", codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: null,
      bypass: true,
    });

    expect(response.status).toBe(200);
    expect(mocks.verifyMigration).toHaveBeenCalledWith(CODE_SCHEMA, "mig-global", {
      tenantId: "global",
    });
  });

  it("rejects verification when neither migrationId nor planId is provided", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(response.status).toBe(400);
    expect(mocks.verifyMigration).not.toHaveBeenCalled();
    expect(await json(response)).toMatchObject({
      success: false,
      message: expect.stringContaining("planId is required for verification"),
    });
  });

  it("treats whitespace-only or non-string ids as missing", async () => {
    const response = await invokeHandler(handleMigrationRoutes, {
      method: "POST",
      path: "migrations/verify",
      body: { migrationId: 42, planId: "   ", codeSchema: CODE_SCHEMA },
      user: USER,
      tenantId: "t1",
      bypass: true,
    });

    expect(response.status).toBe(400);
    expect(mocks.verifyMigration).not.toHaveBeenCalled();
    expect(await json(response)).toMatchObject({
      success: false,
      message: expect.stringContaining("planId is required for verification"),
    });
  });
});
