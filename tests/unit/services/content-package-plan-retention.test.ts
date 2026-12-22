/**
 * @file tests/unit/services/content-package-plan-retention.test.ts
 * @description Regression tests for bounded import-plan retention in ContentPackageService.
 *
 * Features:
 * - `applyImport` consumes its plan so repeated applies fail and operations release
 * - expired plans are pruned opportunistically when a new plan is created
 * - the retained-plan map is capped and evicts the oldest plans first
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { nowISODateString } from "@utils/date";
import type {
  ContentPackage,
  ContentPackageManifest,
} from "@src/services/core/content-package-service";
import { contentPackageService } from "@src/services/core/content-package-service";

const mocks = vi.hoisted(() => ({
  insert: vi.fn(),
  update: vi.fn(),
  findMany: vi.fn(),
  getUserById: vi.fn(),
  dispatch: vi.fn(),
  getCollection: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    crud: { insert: mocks.insert, update: mocks.update, findMany: mocks.findMany },
    auth: { getUserById: mocks.getUserById },
  },
  getDb: () => null,
}));

vi.mock("@src/services/background/jobs/job-queue-service", () => ({
  jobQueue: { dispatch: mocks.dispatch },
}));

vi.mock("@src/services/background/workflow-service", () => ({
  workflowService: { assertPublishAllowed: vi.fn(async () => undefined) },
}));

vi.mock("@stores/content-registry.svelte", () => ({
  contentStore: { getCollection: mocks.getCollection },
}));

vi.mock("@utils/security/checksum", () => ({
  createChecksum: vi.fn(async () => "test-checksum"),
}));

const TENANT = "tenant-1";

function makePackage(): ContentPackage {
  const collection = "posts";
  const manifest: ContentPackageManifest = {
    schemaVersion: 1,
    operationType: "content-export",
    cmsVersion: "0.0.7",
    adapter: "sqlite",
    tenantId: TENANT,
    createdAt: nowISODateString(),
    createdBy: "u-admin",
    resources: { [collection]: 1 },
    checksums: { "manifest.json": "test-checksum" },
  };
  return {
    manifest,
    collections: {
      [collection]: JSON.stringify({ _id: "src-1", title: "Draft", status: "draft" }),
    },
    relationMap: {},
    mediaMap: {},
    checksums: {},
  };
}

describe("ContentPackageService import plan retention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue({ success: true, data: [] });
    mocks.insert.mockResolvedValue({ success: true, data: { _id: "created-1" } });
    mocks.update.mockResolvedValue({ success: true, data: { _id: "existing-1" } });
    mocks.getCollection.mockReturnValue({ _id: "posts" });
    mocks.dispatch.mockResolvedValue("job-1");
  });

  it("consumes the plan on applyImport and rejects a second apply", async () => {
    const plan = await contentPackageService.planImport(makePackage(), {
      tenantId: TENANT,
      userId: "u-editor",
    });
    const internal = contentPackageService as unknown as {
      importPlans: Map<string, unknown>;
      importPlanCreatedAt: Map<string, number>;
    };
    expect(internal.importPlans.has(plan.planId)).toBe(true);

    const first = await contentPackageService.applyImport(plan.planId, {
      tenantId: TENANT,
      userId: "u-editor",
      background: false,
    });
    expect(first.success).toBe(true);
    expect(internal.importPlans.has(plan.planId)).toBe(false);
    expect(internal.importPlanCreatedAt.has(plan.planId)).toBe(false);

    const second = await contentPackageService.applyImport(plan.planId, {
      tenantId: TENANT,
      userId: "u-editor",
      background: false,
    });
    expect(second.success).toBe(false);
    expect(second.message).toMatch(/not found/i);
    expect(mocks.insert).toHaveBeenCalledTimes(1);
  });

  it("prunes expired plans when a new plan is created", async () => {
    const internal = contentPackageService as unknown as {
      importPlans: Map<string, unknown>;
      importPlanCreatedAt: Map<string, number>;
    };
    const expiredId = "import_expired-plan";
    internal.importPlans.set(expiredId, { planId: expiredId });
    internal.importPlanCreatedAt.set(expiredId, Date.now() - 31 * 60 * 1000);

    try {
      const plan = await contentPackageService.planImport(makePackage(), {
        tenantId: TENANT,
      });
      expect(internal.importPlans.has(expiredId)).toBe(false);
      expect(internal.importPlanCreatedAt.has(expiredId)).toBe(false);
      expect(internal.importPlans.has(plan.planId)).toBe(true);
      internal.importPlans.delete(plan.planId);
      internal.importPlanCreatedAt.delete(plan.planId);
    } finally {
      internal.importPlans.delete(expiredId);
      internal.importPlanCreatedAt.delete(expiredId);
    }
  });

  it("caps retained plans and evicts the oldest entries first", () => {
    const internal = contentPackageService as unknown as {
      importPlans: Map<string, unknown>;
      importPlanCreatedAt: Map<string, number>;
    };
    const addedIds: string[] = [];
    const now = Date.now();

    try {
      for (let i = 0; i < 120; i++) {
        const id = `import_cap-${String(i).padStart(3, "0")}`;
        addedIds.push(id);
        internal.importPlans.set(id, { planId: id });
        internal.importPlanCreatedAt.set(id, now - (120 - i) * 1000);
      }

      contentPackageService.cleanupImportPlans(60_000);

      expect(internal.importPlans.size).toBeLessThanOrEqual(100);
      expect(internal.importPlans.has(addedIds[0]!)).toBe(false);
      expect(internal.importPlans.has(addedIds[119]!)).toBe(true);
    } finally {
      for (const id of addedIds) {
        internal.importPlans.delete(id);
        internal.importPlanCreatedAt.delete(id);
      }
    }
  });
});
