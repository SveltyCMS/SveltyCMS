/**
 * @file tests/unit/routes/redirects-server-error-paths.test.ts
 * @description Failure-path coverage for redirect CRUD helpers: storage-not-ready
 * guards, missing-id validation, and MV upsert/delete failures.
 *
 * Boundaries mocked: the redirect MV service and the SDK/db adapter. Auth guards
 * and draft validation run for real.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isRedirectStorageReady: vi.fn(() => true),
  findRedirectMvRows: vi.fn(async () => ({ success: true, data: [] })),
  upsertRedirectMvRow: vi.fn(
    async () => ({ success: true }) as { success: boolean; message?: string },
  ),
  deleteRedirectMvRow: vi.fn(
    async () => ({ success: true }) as { success: boolean; message?: string },
  ),
}));

vi.mock("@src/services/core/redirect-service", () => ({
  isRedirectStorageReady: mocks.isRedirectStorageReady,
  findRedirectMvRows: mocks.findRedirectMvRows,
  upsertRedirectMvRow: mocks.upsertRedirectMvRow,
  deleteRedirectMvRow: mocks.deleteRedirectMvRow,
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {},
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    };
  },
}));

vi.mock("@src/services/cache/redirect-cache.server", () => ({
  invalidateRedirectCache: vi.fn(),
}));

import {
  deleteRedirect,
  listRedirects,
  saveRedirect,
} from "../../../src/routes/(app)/config/redirects/redirects.server";

const adminLocals = {
  user: { _id: "u1", role: "admin" },
  isAdmin: true,
  tenantId: "tenant-a",
} as never;

const validRule = {
  from: "old-path",
  to: "/new-path",
  type: 302,
  active: true,
  isRegex: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isRedirectStorageReady.mockReturnValue(true);
  mocks.findRedirectMvRows.mockResolvedValue({ success: true, data: [] });
  mocks.upsertRedirectMvRow.mockResolvedValue({ success: true });
  mocks.deleteRedirectMvRow.mockResolvedValue({ success: true });
});

describe("listRedirects storage guard", () => {
  it("raises 500 when the redirect store is not ready", async () => {
    mocks.isRedirectStorageReady.mockReturnValueOnce(false);

    await expect(listRedirects(adminLocals)).rejects.toMatchObject({
      status: 500,
      message: "Database not initialized",
    });
  });
});

describe("saveRedirect failure paths", () => {
  it("raises 500 when the redirect store is not ready", async () => {
    mocks.isRedirectStorageReady.mockReturnValueOnce(false);

    await expect(saveRedirect(adminLocals, validRule)).rejects.toMatchObject({
      status: 500,
      message: "Database not initialized",
    });
  });

  it("raises 400 with the MV error when the upsert fails", async () => {
    mocks.upsertRedirectMvRow.mockResolvedValueOnce({ success: false, message: "mv write failed" });

    await expect(saveRedirect(adminLocals, validRule)).rejects.toMatchObject({
      status: 400,
      message: "mv write failed",
    });
  });
});

describe("deleteRedirect failure paths", () => {
  it("raises 500 when the redirect store is not ready", async () => {
    mocks.isRedirectStorageReady.mockReturnValueOnce(false);

    await expect(deleteRedirect(adminLocals, "rid-1")).rejects.toMatchObject({
      status: 500,
      message: "Database not initialized",
    });
  });

  it("raises 400 when the redirect id is missing", async () => {
    await expect(deleteRedirect(adminLocals, "")).rejects.toMatchObject({
      status: 400,
      message: "Redirect id is required",
    });
  });

  it("raises 400 with the MV error when the delete fails", async () => {
    mocks.deleteRedirectMvRow.mockResolvedValueOnce({
      success: false,
      message: "delete failed",
    });

    await expect(deleteRedirect(adminLocals, "rid-1")).rejects.toMatchObject({
      status: 400,
      message: "delete failed",
    });
  });
});
