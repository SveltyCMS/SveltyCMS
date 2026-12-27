/**
 * @file tests/unit/services/gdpr-service-erasure-revocation.test.ts
 * @description Behavioural tests for GDPR erasure session-cache eviction and
 * cross-worker revocation publishing.
 *
 * Features:
 * - captures active sessions before deletion and evicts each from the L1 cache
 * - publishes the user revocation marker with the tenant id
 * - tolerates active-session lookup failures and revocation publish failures
 * - skips cache eviction when no active sessions are returned
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const adapter = {
    auth: {
      getActiveSessions: vi.fn(),
      deleteUserAndSessions: vi.fn(),
      deleteUser: vi.fn(),
    },
    crud: {
      deleteMany: vi.fn(),
      delete: vi.fn(),
    },
  };
  return {
    adapter,
    invalidateSessionCache: vi.fn(),
    publishUserRevocation: vi.fn(),
    auditLog: vi.fn(),
  };
});

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return h.adapter;
  },
  getDb: () => h.adapter,
  isDbConnected: () => true,
}));

vi.mock("@databases/db", () => ({
  get dbAdapter() {
    return h.adapter;
  },
}));

vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateSessionCache: h.invalidateSessionCache,
}));

vi.mock("@src/databases/auth/revocation-publish.server", () => ({
  publishUserRevocation: h.publishUserRevocation,
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { log: h.auditLog },
  AuditEventType: { DATA_DELETION: "data_deletion" },
}));

import { gdprService } from "@src/services/security/gdpr-service";

describe("GDPRService.eraseUser — session cache and revocation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.adapter.auth.getActiveSessions.mockResolvedValue({ success: true, data: [] });
    h.adapter.auth.deleteUserAndSessions.mockResolvedValue({
      success: true,
      data: { deletedUser: true, deletedSessionCount: 2 },
    });
    h.adapter.auth.deleteUser.mockResolvedValue({ success: true });
    h.adapter.crud.deleteMany.mockResolvedValue({ success: true, data: { deletedCount: 2 } });
    h.adapter.crud.delete.mockResolvedValue({ success: true });
    h.invalidateSessionCache.mockReset();
    h.publishUserRevocation.mockResolvedValue(1);
    h.auditLog.mockResolvedValue(undefined);
  });

  it("evicts every active session cache entry and publishes revocation with the tenant", async () => {
    h.adapter.auth.getActiveSessions.mockResolvedValueOnce({
      success: true,
      data: [{ _id: "sess-1" }, { _id: "sess-2" }],
    });

    const ok = await gdprService.eraseUser("user-1", "tenant-1");

    expect(ok).toBe(true);
    expect(h.adapter.auth.getActiveSessions).toHaveBeenCalledWith("user-1", {
      tenantId: "tenant-1",
    });
    expect(h.invalidateSessionCache).toHaveBeenCalledTimes(2);
    expect(h.invalidateSessionCache).toHaveBeenCalledWith("sess-1", "tenant-1");
    expect(h.invalidateSessionCache).toHaveBeenCalledWith("sess-2", "tenant-1");
    expect(h.publishUserRevocation).toHaveBeenCalledWith("user-1", "tenant-1");
  });

  it("tolerates an active-session lookup rejection and still erases the user", async () => {
    h.adapter.auth.getActiveSessions.mockRejectedValueOnce(new Error("lookup failed"));

    const ok = await gdprService.eraseUser("user-1", "tenant-1");

    expect(ok).toBe(true);
    expect(h.invalidateSessionCache).not.toHaveBeenCalled();
    expect(h.publishUserRevocation).toHaveBeenCalledWith("user-1", "tenant-1");
    expect(h.adapter.auth.deleteUserAndSessions).toHaveBeenCalledWith("user-1", {
      tenantId: "tenant-1",
    });
  });

  it("skips cache eviction when there are no active sessions or lookup fails softly", async () => {
    h.adapter.auth.getActiveSessions.mockResolvedValueOnce({
      success: true,
      data: [{ _id: "" }],
    });

    const emptyIds = await gdprService.eraseUser("user-1", "tenant-1");
    expect(emptyIds).toBe(true);
    expect(h.invalidateSessionCache).not.toHaveBeenCalled();

    h.adapter.auth.getActiveSessions.mockResolvedValueOnce({ success: false, data: [] });
    const failedLookup = await gdprService.eraseUser("user-1", "tenant-1");
    expect(failedLookup).toBe(true);
    expect(h.invalidateSessionCache).not.toHaveBeenCalled();
  });

  it("logs and continues when revocation publishing fails", async () => {
    h.adapter.auth.getActiveSessions.mockResolvedValueOnce({
      success: true,
      data: [{ _id: "sess-1" }],
    });
    h.publishUserRevocation.mockRejectedValueOnce(new Error("cache unavailable"));

    const ok = await gdprService.eraseUser("user-1", "tenant-1");

    expect(ok).toBe(true);
    expect(h.invalidateSessionCache).toHaveBeenCalledWith("sess-1", "tenant-1");
    expect(h.auditLog).toHaveBeenCalledTimes(1);
  });
});
