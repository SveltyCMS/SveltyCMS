/**
 * @file tests/unit/security/gdpr-service.test.ts
 * @description Unit tests for GDPR data export, anonymization, and erasure.
 *
 * Features:
 * - exportUserData lookup by id, by email, email fallback, and not-found error
 * - anonymizeUser updates pseudonymous attributes and logs a pseudonymous audit entry
 * - eraseUser deletes sessions/tokens/user but never deletes `audit_logs` rows
 * - erasure logging uses a pseudonymous actor and never retains the user's email
 * - adapter-missing and failed-deletion paths return false
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  state,
  auditLogMock,
  dbAdapterMock,
  invalidateSessionCacheMock,
  publishUserRevocationMock,
} = vi.hoisted(() => {
  const dbAdapterMock = {
    auth: {
      getUserById: vi.fn(),
      getUserByEmail: vi.fn(),
      updateUserAttributes: vi.fn(),
      deleteUserAndSessions: vi.fn(),
      deleteUser: vi.fn(),
      getActiveSessions: vi.fn(),
      invalidateAllUserSessions: vi.fn(),
    },
    crud: {
      deleteMany: vi.fn(),
      delete: vi.fn(),
    },
  };
  const state = { current: dbAdapterMock as typeof dbAdapterMock | null };
  const auditLogMock = {
    log: vi.fn().mockResolvedValue(undefined),
    queryLogs: vi.fn().mockResolvedValue({ success: true, data: [] }),
  };
  const invalidateSessionCacheMock = vi.fn();
  const publishUserRevocationMock = vi.fn();
  return {
    state,
    auditLogMock,
    dbAdapterMock,
    invalidateSessionCacheMock,
    publishUserRevocationMock,
  };
});

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return state.current;
  },
  getDb: vi.fn(() => state.current),
  isDbConnected: vi.fn(() => Boolean(state.current)),
}));

vi.mock("@databases/db", () => ({
  get dbAdapter() {
    return state.current;
  },
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: auditLogMock,
  AuditEventType: { DATA_EXPORT: "data_export", DATA_DELETION: "data_deletion" },
}));

vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateSessionCache: invalidateSessionCacheMock,
}));

vi.mock("@src/databases/auth/revocation-publish.server", () => ({
  publishUserRevocation: publishUserRevocationMock,
}));

import { gdprService } from "@src/services/security/gdpr-service";

describe("GDPRService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.current = dbAdapterMock;
    auditLogMock.log.mockResolvedValue(undefined);
    auditLogMock.queryLogs.mockResolvedValue({ success: true, data: [] });
    dbAdapterMock.auth.getUserById.mockReset();
    dbAdapterMock.auth.getUserByEmail.mockReset();
    dbAdapterMock.auth.updateUserAttributes.mockReset();
    dbAdapterMock.auth.deleteUserAndSessions.mockReset();
    dbAdapterMock.auth.deleteUser.mockReset();
    dbAdapterMock.crud.deleteMany.mockReset();
    dbAdapterMock.crud.delete.mockReset();
    dbAdapterMock.auth.getActiveSessions.mockReset();
    dbAdapterMock.auth.getActiveSessions.mockResolvedValue({ success: true, data: [] });
    dbAdapterMock.auth.invalidateAllUserSessions.mockReset();
    dbAdapterMock.auth.invalidateAllUserSessions.mockResolvedValue(undefined);
    invalidateSessionCacheMock.mockReset();
    publishUserRevocationMock.mockReset();
    publishUserRevocationMock.mockResolvedValue(1);
  });

  describe("exportUserData", () => {
    it("exports profile, history, and metadata by user id", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({
        success: true,
        data: { _id: "user-1", email: "alice@example.com", username: "alice" },
      });
      auditLogMock.queryLogs.mockResolvedValue({ success: true, data: [{ _id: "log-1" }] });

      const result = await gdprService.exportUserData("user-1", "tenant-1");

      expect(result.profile).toEqual(
        expect.objectContaining({ _id: "user-1", email: "alice@example.com" }),
      );
      expect(result.history).toEqual([{ _id: "log-1" }]);
      expect(result.metadata).toEqual(
        expect.objectContaining({ tenantId: "tenant-1", version: "1.0" }),
      );
      expect(dbAdapterMock.auth.getUserById).toHaveBeenCalledWith("user-1", {
        tenantId: "tenant-1",
      });
      expect(dbAdapterMock.auth.getUserByEmail).not.toHaveBeenCalled();
      expect(auditLogMock.queryLogs).toHaveBeenCalledWith({
        limit: 1000,
        tenantId: "tenant-1",
        filters: { actorId: "user-1" },
      });
      expect(auditLogMock.log).toHaveBeenCalledWith(
        "GDPR Data Export",
        expect.objectContaining({ id: "user-1", email: "alice@example.com" }),
        { type: "user", id: "user-1" },
        "data_export",
        "medium",
        expect.objectContaining({ method: "GDPRService.exportUserData", tenantId: "tenant-1" }),
      );
    });

    it("exports by email address when the input contains @", async () => {
      dbAdapterMock.auth.getUserByEmail.mockResolvedValue({
        success: true,
        data: { _id: "user-2", email: "bob@example.com" },
      });

      const result = await gdprService.exportUserData("bob@example.com", "tenant-1");

      expect(result.profile).toEqual(
        expect.objectContaining({ _id: "user-2", email: "bob@example.com" }),
      );
      expect(dbAdapterMock.auth.getUserByEmail).toHaveBeenCalledWith(
        { email: "bob@example.com", tenantId: "tenant-1" },
        { tenantId: "tenant-1" },
      );
      expect(dbAdapterMock.auth.getUserById).not.toHaveBeenCalled();
    });

    it("falls back to an email lookup when the id lookup does not find a user", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({ success: true, data: null });
      dbAdapterMock.auth.getUserByEmail.mockResolvedValue({
        success: true,
        data: { _id: "user-3", email: "carol@example.com" },
      });

      const result = await gdprService.exportUserData("legacy-user-id", "tenant-1");

      expect(result.profile).toEqual(
        expect.objectContaining({ _id: "user-3", email: "carol@example.com" }),
      );
      expect(dbAdapterMock.auth.getUserByEmail).toHaveBeenCalledWith(
        { email: "legacy-user-id", tenantId: "tenant-1" },
        { tenantId: "tenant-1" },
      );
    });

    it("throws when the user is not found", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({ success: true, data: null });
      dbAdapterMock.auth.getUserByEmail.mockResolvedValue({ success: true, data: null });

      await expect(gdprService.exportUserData("missing-user", "tenant-1")).rejects.toThrow(
        "User not found or access denied",
      );
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });
  });

  describe("anonymizeUser", () => {
    it("updates pseudonymous attributes and logs without the original email", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({
        success: true,
        data: { _id: "user-12345678", email: "alice@example.com" },
      });
      dbAdapterMock.auth.updateUserAttributes.mockResolvedValue({ success: true, data: {} });

      const ok = await gdprService.anonymizeUser("user-12345678", "tenant-1", "User Request");

      expect(ok).toBe(true);
      expect(dbAdapterMock.auth.updateUserAttributes).toHaveBeenCalledWith(
        "user-12345678",
        {
          email: "deleted-user-123@anonymized.sveltycms.com",
          username: "ghost-user-123",
          blocked: true,
        },
        { tenantId: "tenant-1" },
      );

      expect(auditLogMock.log).toHaveBeenCalledTimes(1);
      const [action, actor, resource, eventType, severity, details] = auditLogMock.log.mock
        .calls[0] as [
        string,
        { id: string; email: string },
        { type: string; id: string },
        string,
        string,
        Record<string, unknown>,
      ];
      expect(action).toBe("GDPR Data Erasure");
      expect(actor.email).toBe("gdpr-anonymizer@sveltycms.invalid");
      expect(actor.email).not.toBe("alice@example.com");
      expect(resource).toEqual({ type: "user", id: "user-12345678" });
      expect(eventType).toBe("data_deletion");
      expect(severity).toBe("high");
      expect(details).toEqual(
        expect.objectContaining({
          action: "anonymize",
          targetUserId: "user-12345678",
          reason: "User Request",
          newIdentity: "deleted-user-123@anonymized.sveltycms.com",
          tenantId: "tenant-1",
        }),
      );
      expect(JSON.stringify(auditLogMock.log.mock.calls)).not.toContain("alice@example.com");
    });

    it("returns false when the user does not exist", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({ success: true, data: null });

      const ok = await gdprService.anonymizeUser("missing-user", "tenant-1");

      expect(ok).toBe(false);
      expect(dbAdapterMock.auth.updateUserAttributes).not.toHaveBeenCalled();
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });

    it("returns false when updating attributes fails", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({
        success: true,
        data: { _id: "user-12345678", email: "alice@example.com" },
      });
      dbAdapterMock.auth.updateUserAttributes.mockResolvedValue({
        success: false,
        error: { code: "UPDATE_FAILED", message: "update failed" },
      });

      const ok = await gdprService.anonymizeUser("user-12345678", "tenant-1");

      expect(ok).toBe(false);
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });

    it("falls back to no active sessions when the session lookup rejects", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({
        success: true,
        data: { _id: "user-12345678", email: "alice@example.com" },
      });
      dbAdapterMock.auth.updateUserAttributes.mockResolvedValue({ success: true, data: {} });
      dbAdapterMock.auth.getActiveSessions.mockRejectedValue(new Error("lookup failed"));

      const ok = await gdprService.anonymizeUser("user-12345678", "tenant-1");

      expect(ok).toBe(true);
      expect(invalidateSessionCacheMock).not.toHaveBeenCalled();
      expect(dbAdapterMock.auth.invalidateAllUserSessions).toHaveBeenCalledWith("user-12345678", {
        tenantId: "tenant-1",
      });
    });

    it("tolerates session invalidation and revocation publish failures", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({
        success: true,
        data: { _id: "user-12345678", email: "alice@example.com" },
      });
      dbAdapterMock.auth.updateUserAttributes.mockResolvedValue({ success: true, data: {} });
      dbAdapterMock.auth.getActiveSessions.mockResolvedValue({
        success: true,
        data: [{ _id: "sess-1" }],
      });
      dbAdapterMock.auth.invalidateAllUserSessions.mockRejectedValue(
        new Error("invalidate failed"),
      );
      publishUserRevocationMock.mockRejectedValue(new Error("publish failed"));

      const ok = await gdprService.anonymizeUser("user-12345678", "tenant-1");

      expect(ok).toBe(true);
      expect(invalidateSessionCacheMock).toHaveBeenCalledWith("sess-1", "tenant-1");
    });

    it("falls back to deleting auth_sessions when session invalidation is unavailable", async () => {
      dbAdapterMock.auth.getUserById.mockResolvedValue({
        success: true,
        data: { _id: "user-12345678", email: "alice@example.com" },
      });
      dbAdapterMock.auth.updateUserAttributes.mockResolvedValue({ success: true, data: {} });
      dbAdapterMock.crud.deleteMany.mockRejectedValue(new Error("session cleanup failed"));
      const auth = dbAdapterMock.auth as unknown as Record<string, unknown>;
      const original = auth.invalidateAllUserSessions;
      delete auth.invalidateAllUserSessions;

      try {
        const ok = await gdprService.anonymizeUser("user-12345678", "tenant-1");

        expect(ok).toBe(true);
        expect(dbAdapterMock.crud.deleteMany).toHaveBeenCalledWith(
          "auth_sessions",
          { user_id: "user-12345678" },
          { tenantId: "tenant-1" },
        );
      } finally {
        auth.invalidateAllUserSessions = original;
      }
    });
  });

  describe("eraseUser", () => {
    it("deletes sessions, tokens, and the user but never deletes audit_logs", async () => {
      dbAdapterMock.auth.deleteUserAndSessions.mockResolvedValue({
        success: true,
        data: { deletedUser: true, deletedSessionCount: 2 },
      });
      dbAdapterMock.crud.deleteMany.mockResolvedValue({ success: true, data: { deletedCount: 2 } });
      dbAdapterMock.crud.delete.mockResolvedValue({ success: true });
      dbAdapterMock.auth.deleteUser.mockResolvedValue({ success: true });

      const ok = await gdprService.eraseUser("user-12345678", "tenant-1", "Article 17 request");

      expect(ok).toBe(true);
      expect(dbAdapterMock.auth.deleteUserAndSessions).toHaveBeenCalledWith("user-12345678", {
        tenantId: "tenant-1",
      });

      const deletedCollections = dbAdapterMock.crud.deleteMany.mock.calls.map((call) => call[0]);
      expect(deletedCollections).not.toContain("audit_logs");
      expect(deletedCollections).not.toContain("auditLogs");
      expect(deletedCollections).toEqual(expect.arrayContaining(["auth_sessions", "auth_tokens"]));
      expect(dbAdapterMock.crud.delete).toHaveBeenCalledWith("auth_users", "user-12345678", {
        permanent: true,
        tenantId: "tenant-1",
      });

      // No raw email anywhere in the erasure audit record.
      expect(auditLogMock.log).toHaveBeenCalledTimes(1);
      const [action, actor, resource, eventType, severity, details] = auditLogMock.log.mock
        .calls[0] as [
        string,
        { id: string; email: string; ip: string },
        { type: string; id: string },
        string,
        string,
        Record<string, unknown>,
      ];
      expect(action).toBe("GDPR Data Erasure");
      expect(actor).toEqual(
        expect.objectContaining({ email: "gdpr-erasure@sveltycms.invalid", ip: "system" }),
      );
      expect(resource).toEqual({ type: "user", id: "user-12345678" });
      expect(eventType).toBe("data_deletion");
      expect(severity).toBe("high");
      expect(details).toEqual(
        expect.objectContaining({
          reason: "Article 17 request",
          action: "erase",
          targetUserId: "user-12345678",
          tenantId: "tenant-1",
        }),
      );
      expect(JSON.stringify(auditLogMock.log.mock.calls)).not.toMatch(/@example\.com/);
    });

    it("returns false when no deletion strategy removed the user", async () => {
      dbAdapterMock.auth.deleteUserAndSessions.mockResolvedValue({
        success: true,
        data: { deletedUser: false, deletedSessionCount: 0 },
      });
      dbAdapterMock.crud.deleteMany.mockResolvedValue({ success: true, data: { deletedCount: 0 } });
      dbAdapterMock.crud.delete.mockResolvedValue({ success: false, message: "not found" });
      dbAdapterMock.auth.deleteUser.mockResolvedValue({ success: false, message: "not found" });

      const ok = await gdprService.eraseUser("missing-user", "tenant-1");

      expect(ok).toBe(false);
      // The erasure attempt is still audited.
      expect(auditLogMock.log).toHaveBeenCalledTimes(1);
    });

    it("returns false when the database adapter is missing", async () => {
      state.current = null;

      const ok = await gdprService.eraseUser("user-1", "tenant-1");

      expect(ok).toBe(false);
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });

    it("tolerates session and token cleanup failures and still erases the user", async () => {
      dbAdapterMock.auth.deleteUserAndSessions.mockResolvedValue({
        success: false,
        data: { deletedUser: false },
      });
      dbAdapterMock.crud.deleteMany.mockRejectedValue(new Error("cleanup failed"));
      dbAdapterMock.crud.delete.mockResolvedValue({ success: true });
      dbAdapterMock.auth.deleteUser.mockResolvedValue({ success: true });

      const ok = await gdprService.eraseUser("user-12345678", "tenant-1", "Article 17 request");

      expect(ok).toBe(true);
      expect(auditLogMock.log).toHaveBeenCalledTimes(1);
    });
  });
});
