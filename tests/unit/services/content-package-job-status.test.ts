/**
 * @file tests/unit/services/content-package-job-status.test.ts
 * @description Behavioural tests for ContentPackageService.getJobStatus tenant
 * scoping and operation/progress calculation.
 *
 * Features:
 * - tenant mismatch returns null; matching tenant, global, and tenantless jobs are visible
 * - job.tenantId falls back to payload.tenantId
 * - total/processed derive from payload.operations, with sensible defaults
 * - missing db/jobs, failed lookup, and thrown errors return null
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

interface JobRecord {
  _id?: string;
  status: string;
  progress?: number;
  tenantId?: string;
  payload?: Record<string, unknown> | null;
  createdAt?: string;
  nextRunAt?: string;
  lastError?: string;
}

type JobResult = { success: boolean; data?: JobRecord; message?: string };

const h = vi.hoisted(() => {
  const getById = vi.fn<(id: string) => Promise<JobResult>>();
  const state: {
    db: {
      system?: { jobs?: { getById: (id: string) => Promise<JobResult> } };
    } | null;
  } = { db: null };
  return { getById, state };
});

vi.mock("@src/databases/db", () => ({
  dbAdapter: {},
  getDb: () => h.state.db,
  isDbConnected: () => Boolean(h.state.db),
}));

vi.mock("@stores/content-registry.svelte", () => ({
  contentStore: {
    getCollections: () => [],
    getCollection: () => undefined,
  },
}));

import { contentPackageService } from "@src/services/core/content-package-service";

function setJob(job: JobRecord | null, success = true, message?: string): void {
  h.state.db = { system: { jobs: { getById: h.getById } } };
  h.getById.mockResolvedValue(
    success && job ? { success: true, data: job } : { success, data: job ?? undefined, message },
  );
}

describe("ContentPackageService.getJobStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.state.db = null;
    h.getById.mockReset();
  });

  it("returns null when the database or jobs API is unavailable", async () => {
    await expect(contentPackageService.getJobStatus("job-1")).resolves.toBeNull();

    h.state.db = {};
    await expect(contentPackageService.getJobStatus("job-1")).resolves.toBeNull();
    expect(h.getById).not.toHaveBeenCalled();
  });

  it("returns null when the job lookup fails or throws", async () => {
    setJob(null, false, "not found");
    await expect(contentPackageService.getJobStatus("job-1")).resolves.toBeNull();

    h.getById.mockRejectedValueOnce(new Error("db down"));
    await expect(contentPackageService.getJobStatus("job-1")).resolves.toBeNull();
  });

  it("hides a job owned by another tenant and shows it to the owning tenant", async () => {
    setJob({
      _id: "job-1",
      status: "running",
      progress: 50,
      tenantId: "tenant-a",
      payload: { operations: [{}, {}, {}, {}] },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await expect(contentPackageService.getJobStatus("job-1", "tenant-b")).resolves.toBeNull();
    expect(h.getById).toHaveBeenCalledWith("job-1");

    const visible = await contentPackageService.getJobStatus("job-1", "tenant-a");
    expect(visible).toEqual(
      expect.objectContaining({
        jobId: "job-1",
        status: "running",
        progress: 50,
        total: 4,
        processed: 2,
        errors: 0,
        startTime: "2026-01-01T00:00:00.000Z",
      }),
    );
  });

  it("uses payload.tenantId when the job row has no tenantId", async () => {
    setJob({
      _id: "job-2",
      status: "pending",
      progress: 0,
      payload: { tenantId: "tenant-a", operations: [] },
    });

    await expect(contentPackageService.getJobStatus("job-2", "tenant-b")).resolves.toBeNull();

    const visible = await contentPackageService.getJobStatus("job-2", "tenant-a");
    expect(visible).toEqual(expect.objectContaining({ jobId: "job-2", status: "pending" }));
  });

  it("allows global jobs for any tenant caller", async () => {
    setJob({
      _id: "job-global",
      status: "running",
      progress: 25,
      tenantId: "global",
      payload: { operations: [{}, {}] },
    });

    const visible = await contentPackageService.getJobStatus("job-global", "tenant-b");
    expect(visible).toEqual(
      expect.objectContaining({
        jobId: "job-global",
        total: 2,
        processed: 1,
      }),
    );
  });

  it("allows tenantless jobs for any tenant caller", async () => {
    setJob({
      _id: "job-tenantless",
      status: "completed",
      progress: 100,
      payload: { operations: [{}, {}, {}] },
      nextRunAt: "2026-01-02T00:00:00.000Z",
    });

    const visible = await contentPackageService.getJobStatus("job-tenantless", "tenant-b");
    expect(visible).toEqual(
      expect.objectContaining({
        jobId: "job-tenantless",
        status: "completed",
        progress: 100,
        total: 3,
        processed: 3,
        estimatedCompletion: "2026-01-02T00:00:00.000Z",
      }),
    );
  });

  it("computes total and processed defaults when payload or operations are absent", async () => {
    setJob({ _id: "job-null-payload", status: "running", progress: 80, payload: null });
    const nullPayload = await contentPackageService.getJobStatus("job-null-payload");
    expect(nullPayload).toEqual(
      expect.objectContaining({
        total: 0,
        processed: 1,
        errors: 0,
        startTime: "",
      }),
    );

    setJob({ _id: "job-empty", status: "pending" });
    const empty = await contentPackageService.getJobStatus("job-empty");
    expect(empty).toEqual(
      expect.objectContaining({
        jobId: "job-empty",
        progress: 0,
        total: 0,
        processed: 0,
        errors: 0,
      }),
    );
  });
});
