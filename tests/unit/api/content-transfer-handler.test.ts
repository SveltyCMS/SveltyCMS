/**
 * @file tests/unit/api/content-transfer-handler.test.ts
 * @description Unit tests for the content package import/export handler.
 *
 * Boundaries mocked: the content-package service (lazy dynamic import) and the
 * system-admin decision/audit helpers. The handler's own routing, response
 * wrapping, inline-vs-job export split, and cross-tenant decision points run
 * for real.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";
import { AppError } from "@utils/error-handling";

const mocks = vi.hoisted(() => ({
  validateExport: vi.fn(async () => ({ valid: true, errors: [], warnings: [] })),
  planExport: vi.fn(async () => ({ totalEntries: 1 })),
  runExport: vi.fn(async () => ({
    manifest: { createdAt: "2026-01-01T00:00:00.000Z" },
    collections: {},
    relationMap: {},
    mediaMap: {},
    checksums: {},
  })),
  getJobStatus: vi.fn(async () => null as null | { jobId: string; status?: string }),
  validateImport: vi.fn(async () => ({ valid: true, errors: [] })),
  planImport: vi.fn(async () => ({ planId: "plan-1", operations: [] })),
  applyImport: vi.fn(async () => ({ success: true }) as { success: boolean; message?: string }),
  evaluateSystemAdmin: vi.fn(() => ({ isSystemAdmin: false, reason: "tenant-bound" })),
  recordSystemAdminAudit: vi.fn(async () => {}),
}));

vi.mock("@src/services/core/content-package-service", () => ({
  contentPackageService: {
    validateExport: mocks.validateExport,
    planExport: mocks.planExport,
    runExport: mocks.runExport,
    getJobStatus: mocks.getJobStatus,
    validateImport: mocks.validateImport,
    planImport: mocks.planImport,
    applyImport: mocks.applyImport,
  },
}));

vi.mock("@src/databases/auth/system-admin", () => ({
  evaluateSystemAdmin: mocks.evaluateSystemAdmin,
  recordSystemAdminAudit: mocks.recordSystemAdminAudit,
}));

import {
  handleContentExportRoutes,
  handleContentImportRoutes,
  handleImporterRoutes,
} from "../../../src/routes/api/[...path]/handlers/content-transfer";

const TENANT = "t1" as never;
const CMS = {} as never;

function event(method: string, body: unknown = {}, path = "/api/content-export/validate") {
  return createMockRequestEvent({
    method,
    url: `http://localhost${path}`,
    body,
    user: { _id: "u1", email: "u1@example.com", role: "admin" },
    tenantId: "t1",
    bypass: false,
  });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.evaluateSystemAdmin.mockReturnValue({ isSystemAdmin: false, reason: "tenant-bound" });
});

describe("handleContentExportRoutes", () => {
  it("validates an export plan", async () => {
    const response = await handleContentExportRoutes(
      event("POST", { collections: ["posts"] }),
      CMS,
      TENANT,
      ["content-export", "validate"],
    );

    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({ success: true });
    expect(mocks.validateExport).toHaveBeenCalledWith(
      expect.objectContaining({ collections: ["posts"], tenantId: "t1", userId: "u1" }),
    );
  });

  it("plans an export", async () => {
    const response = await handleContentExportRoutes(event("POST", { locale: "en" }), CMS, TENANT, [
      "content-export",
      "plan",
    ]);

    expect(response.status).toBe(200);
    expect(mocks.planExport).toHaveBeenCalled();
  });

  it("returns a small export inline", async () => {
    mocks.runExport.mockResolvedValueOnce({
      manifest: { createdAt: "2026-01-01T00:00:00.000Z" },
      collections: { posts: "{}" },
      relationMap: {},
      mediaMap: {},
      checksums: {},
    });

    const response = await handleContentExportRoutes(event("POST", {}), CMS, TENANT, [
      "content-export",
      "run",
    ]);

    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({ success: true });
  });

  it("stores large exports and returns a download jobId", async () => {
    mocks.runExport.mockResolvedValueOnce({
      manifest: { createdAt: "2026-01-01T00:00:00.000Z" },
      collections: { posts: "x".repeat(1024 * 1024 + 64) },
      relationMap: {},
      mediaMap: {},
      checksums: {},
    });

    const response = await handleContentExportRoutes(event("POST", {}), CMS, TENANT, [
      "content-export",
      "run",
    ]);
    const body = await json(response);

    expect(body.success).toBe(true);
    expect(String((body.data as Record<string, unknown>).jobId)).toMatch(/^export_/);
  });

  it("reports a missing export job as 404", async () => {
    mocks.getJobStatus.mockResolvedValueOnce(null);
    const response = await handleContentExportRoutes(
      event("GET", {}, "/api/content-export/jobs/missing"),
      CMS,
      TENANT,
      ["content-export", "jobs", "missing"],
    );

    expect(response.status).toBe(404);
    expect(await json(response)).toMatchObject({
      success: false,
      message: "Job not found: missing",
    });
  });

  it("reports a missing download as 404", async () => {
    const response = await handleContentExportRoutes(
      event("GET", {}, "/api/content-export/download/missing"),
      CMS,
      TENANT,
      ["content-export", "download", "missing"],
    );

    expect(response.status).toBe(404);
  });

  it("serves a stored large export with a content-disposition header", async () => {
    mocks.runExport.mockResolvedValueOnce({
      manifest: { createdAt: "2026-01-01T00:00:00.000Z" },
      collections: { posts: "x".repeat(1024 * 1024 + 64) },
      relationMap: {},
      mediaMap: {},
      checksums: {},
    });

    const runResponse = await handleContentExportRoutes(event("POST", {}), CMS, TENANT, [
      "content-export",
      "run",
    ]);
    const jobId = String(((await json(runResponse)).data as Record<string, unknown>).jobId);

    const download = await handleContentExportRoutes(
      event("GET", {}, `/api/content-export/download/${jobId}`),
      CMS,
      TENANT,
      ["content-export", "download", jobId],
    );

    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(download.headers.get("content-disposition")).toContain("attachment; filename=");
  });

  it("rejects unknown export actions with 404", async () => {
    await expect(
      handleContentExportRoutes(event("GET", {}), CMS, TENANT, ["content-export", "nope"]),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("preserves the AppError status and code when export execution fails", async () => {
    mocks.runExport.mockRejectedValueOnce(
      new AppError("Export quota exceeded", 429, "RATE_LIMITED"),
    );

    const response = await handleContentExportRoutes(event("POST", {}), CMS, TENANT, [
      "content-export",
      "run",
    ]);

    expect(response.status).toBe(429);
    expect(await json(response)).toMatchObject({
      success: false,
      message: "Export quota exceeded",
      error: { code: "RATE_LIMITED", status: 429 },
    });
  });

  it("queries export job status scoped to the caller tenant", async () => {
    mocks.getJobStatus.mockResolvedValueOnce({ jobId: "job-42", status: "running" });

    const response = await handleContentExportRoutes(
      event("GET", {}, "/api/content-export/jobs/job-42"),
      CMS,
      TENANT,
      ["content-export", "jobs", "job-42"],
    );

    expect(response.status).toBe(200);
    expect(mocks.getJobStatus).toHaveBeenCalledWith("job-42", "t1");
    expect(await json(response)).toMatchObject({ success: true });
  });

  it("preserves the AppError status and code when export job lookup fails", async () => {
    mocks.getJobStatus.mockRejectedValueOnce(
      new AppError("Forbidden: job belongs to another tenant", 403, "FORBIDDEN"),
    );

    const response = await handleContentExportRoutes(
      event("GET", {}, "/api/content-export/jobs/job-9"),
      CMS,
      TENANT,
      ["content-export", "jobs", "job-9"],
    );

    expect(response.status).toBe(403);
    expect(mocks.getJobStatus).toHaveBeenCalledWith("job-9", "t1");
    expect(await json(response)).toMatchObject({
      success: false,
      message: "Forbidden: job belongs to another tenant",
      error: { code: "FORBIDDEN", status: 403 },
    });
  });
});

describe("handleContentImportRoutes", () => {
  it("validates an import package for the caller tenant", async () => {
    const response = await handleContentImportRoutes(event("POST", { manifest: {} }), CMS, TENANT, [
      "content-import",
      "validate",
    ]);

    expect(response.status).toBe(200);
    expect(mocks.validateImport).toHaveBeenCalledWith(
      expect.objectContaining({}),
      expect.objectContaining({ tenantId: "t1", userId: "u1" }),
    );
  });

  it("plans an import with a duplicate strategy", async () => {
    const response = await handleContentImportRoutes(
      event("POST", { duplicateStrategy: "update", manifest: {} }),
      CMS,
      TENANT,
      ["content-import", "plan"],
    );

    expect(response.status).toBe(200);
    expect(mocks.planImport).toHaveBeenCalledWith(
      expect.objectContaining({}),
      expect.objectContaining({ duplicateStrategy: "update", tenantId: "t1", userId: "u1" }),
    );
  });

  it("requires a planId before applying an import", async () => {
    const response = await handleContentImportRoutes(event("POST", {}), CMS, TENANT, [
      "content-import",
      "apply",
    ]);

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({
      success: false,
      message: expect.stringContaining("planId is required"),
    });
  });

  it("applies a valid import plan", async () => {
    mocks.applyImport.mockResolvedValueOnce({ success: true });
    const response = await handleContentImportRoutes(
      event("POST", { planId: "plan-1" }),
      CMS,
      TENANT,
      ["content-import", "apply"],
    );

    expect(response.status).toBe(200);
    expect(mocks.applyImport).toHaveBeenCalledWith(
      "plan-1",
      expect.objectContaining({ tenantId: "t1", userId: "u1" }),
    );
  });

  it("surfaces a failed apply as 400", async () => {
    mocks.applyImport.mockResolvedValueOnce({ success: false, message: "conflict" });
    const response = await handleContentImportRoutes(
      event("POST", { planId: "plan-1" }),
      CMS,
      TENANT,
      ["content-import", "apply"],
    );

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ success: false, message: "conflict" });
  });

  it("reports a missing import job as 404", async () => {
    mocks.getJobStatus.mockResolvedValueOnce(null);
    const response = await handleContentImportRoutes(
      event("GET", {}, "/api/content-import/jobs/missing"),
      CMS,
      TENANT,
      ["content-import", "jobs", "missing"],
    );

    expect(response.status).toBe(404);
  });

  it("queries import job status scoped to the caller tenant", async () => {
    mocks.getJobStatus.mockResolvedValueOnce({ jobId: "ijob-1", status: "completed" });

    const response = await handleContentImportRoutes(
      event("GET", {}, "/api/content-import/jobs/ijob-1"),
      CMS,
      TENANT,
      ["content-import", "jobs", "ijob-1"],
    );

    expect(response.status).toBe(200);
    expect(mocks.getJobStatus).toHaveBeenCalledWith("ijob-1", "t1");
  });

  it("preserves the AppError status and code when import job lookup fails", async () => {
    mocks.getJobStatus.mockRejectedValueOnce(
      new AppError("Forbidden: import job belongs to another tenant", 403, "FORBIDDEN"),
    );

    const response = await handleContentImportRoutes(
      event("GET", {}, "/api/content-import/jobs/ijob-9"),
      CMS,
      TENANT,
      ["content-import", "jobs", "ijob-9"],
    );

    expect(response.status).toBe(403);
    expect(mocks.getJobStatus).toHaveBeenCalledWith("ijob-9", "t1");
    expect(await json(response)).toMatchObject({
      success: false,
      message: "Forbidden: import job belongs to another tenant",
      error: { code: "FORBIDDEN", status: 403 },
    });
  });

  it("audits and rejects a cross-tenant import for a non-system admin", async () => {
    mocks.evaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: false, reason: "tenant-bound" });

    const response = await handleContentImportRoutes(
      event("POST", { tenantId: "other-tenant", manifest: {} }),
      CMS,
      TENANT,
      ["content-import", "validate"],
    );

    expect(mocks.recordSystemAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "cross_tenant_access", result: "failure" }),
    );
    expect(mocks.validateImport).toHaveBeenCalledWith(
      expect.objectContaining({}),
      expect.objectContaining({ tenantId: "t1" }),
    );
    expect(response.status).toBe(200);
  });

  it("honours a cross-tenant import for a system admin", async () => {
    mocks.evaluateSystemAdmin.mockReturnValueOnce({ isSystemAdmin: true, reason: "master" });

    const response = await handleContentImportRoutes(
      event("POST", { tenantId: "other-tenant", manifest: {} }),
      CMS,
      TENANT,
      ["content-import", "validate"],
    );

    expect(mocks.recordSystemAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({ result: "success" }),
    );
    expect(mocks.validateImport).toHaveBeenCalledWith(
      expect.objectContaining({}),
      expect.objectContaining({ tenantId: "other-tenant" }),
    );
    expect(response.status).toBe(200);
  });
});

describe("handleImporterRoutes", () => {
  it("lists the supported importer sources", async () => {
    const response = await handleImporterRoutes(
      event("GET", {}, "/api/importers/sources"),
      CMS,
      TENANT,
      ["importers", "sources"],
    );

    expect(response.status).toBe(200);
    const body = await json(response);
    const sources = (body.data as { sources: Array<{ id: string }> }).sources;
    expect(sources.map((source) => source.id)).toEqual(
      expect.arrayContaining(["wordpress", "csv", "json", "sveltycms"]),
    );
  });

  it("rejects an unknown importer action with 404", async () => {
    await expect(
      handleImporterRoutes(event("GET", {}), CMS, TENANT, ["importers", "nope"]),
    ).rejects.toMatchObject({ status: 404 });
  });
});
