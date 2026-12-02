/**
 * @file tests/unit/routes/audit-history-remote.test.ts
 * @description Unit tests for the audit history remote functions.
 *
 * Security focus (audit P9): the audit-history query used to require only a
 * signed-in session, yet entries expose actor e-mail addresses, client IPs and
 * review comments. Reading them now needs the canonical `config:audit`
 * permission, with the admin fast-path preserved.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockQueryLogs = vi.fn();

let mockLocals: any = {};

vi.mock("$app/server", () => ({
  query: (_mode: string, fn: any) => fn,
  getRequestEvent: () => ({ locals: mockLocals }),
}));

vi.mock("@utils/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() },
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { queryLogs: mockQueryLogs },
  AuditEventType: {},
}));

import { isHttpError, isRedirect } from "@sveltejs/kit";
import { queryAuditLogs } from "@src/routes/(app)/audit-history.remote";

const ADMIN_ROLE = {
  _id: "admin" as never,
  name: "Admin",
  isAdmin: true,
  permissions: [] as string[],
};

const EDITOR_ROLE = {
  _id: "editor" as never,
  name: "Editor",
  isAdmin: false,
  permissions: ["content:read"] as string[],
};

const GUEST_ROLE = {
  _id: "guest" as never,
  name: "Guest",
  isAdmin: false,
  permissions: [] as string[],
};

const AUDITOR_ROLE = {
  _id: "auditor" as never,
  name: "Auditor",
  isAdmin: false,
  permissions: ["config:audit"] as string[],
};

function session(user: any, role: any, isAdmin = false) {
  return {
    user,
    isAdmin,
    roles: [role],
    tenantId: "test-tenant",
  };
}

describe("audit history remote — read permission (audit P9)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQueryLogs.mockResolvedValue({
      success: true,
      data: [{ _id: "log-1", actorEmail: "someone@example.com", ip: "10.0.0.9" }],
    });
    mockLocals = session({ _id: "editor-1", role: "editor", isAdmin: false }, EDITOR_ROLE);
  });

  it("denies an Editor without config:audit with 403 and never queries the log", async () => {
    await expect(queryAuditLogs({ targetId: "entry-1" })).rejects.toMatchObject({
      status: 403,
      message: "Audit log access required",
    });
    expect(mockQueryLogs).not.toHaveBeenCalled();
  });

  it("denies a Guest role with 403 and never queries the log", async () => {
    mockLocals = session({ _id: "guest-1", role: "guest", isAdmin: false }, GUEST_ROLE);

    await expect(queryAuditLogs({ targetId: "entry-1" })).rejects.toMatchObject({
      status: 403,
    });
    expect(mockQueryLogs).not.toHaveBeenCalled();
  });

  it("denies a user holding an unrelated permission instead of config:audit", async () => {
    mockLocals = session(
      { _id: "editor-1", role: "editor", isAdmin: false, permissions: ["content:write"] },
      { ...EDITOR_ROLE, permissions: ["content:read", "content:write"] },
    );

    await expect(queryAuditLogs({ targetId: "entry-1" })).rejects.toMatchObject({
      status: 403,
    });
    expect(mockQueryLogs).not.toHaveBeenCalled();
  });

  it("allows a user-level config:audit grant without a matching role grant", async () => {
    mockLocals = session(
      { _id: "editor-2", role: "editor", isAdmin: false, permissions: ["config:audit"] },
      EDITOR_ROLE,
    );

    const result = await queryAuditLogs({ targetId: "entry-1" });

    expect(result.success).toBe(true);
    expect(mockQueryLogs).toHaveBeenCalledTimes(1);
  });

  it("allows a non-admin role that holds config:audit", async () => {
    mockLocals = session({ _id: "auditor-1", role: "auditor", isAdmin: false }, AUDITOR_ROLE);

    const result = await queryAuditLogs({ targetId: "entry-1", limit: 10 });

    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(1);
    expect(mockQueryLogs).toHaveBeenCalledWith({
      filters: { targetId: "entry-1" },
      limit: 10,
      tenantId: "test-tenant",
    });
  });

  it("keeps the admin bypass without requiring the permission", async () => {
    mockLocals = session({ _id: "admin-1", role: "admin", isAdmin: true }, ADMIN_ROLE, true);

    const result = await queryAuditLogs({ targetId: "entry-1" });

    expect(result.success).toBe(true);
    expect(mockQueryLogs).toHaveBeenCalledTimes(1);
  });

  it("keeps the admin bypass when only the role marks the user as admin", async () => {
    mockLocals = session({ _id: "admin-2", role: "admin", isAdmin: true }, ADMIN_ROLE, false);

    const result = await queryAuditLogs({ targetId: "entry-1" });

    expect(result.success).toBe(true);
    expect(mockQueryLogs).toHaveBeenCalledTimes(1);
  });

  it("rejects an anonymous caller before touching the log", async () => {
    mockLocals = { user: null, isAdmin: false, roles: [], tenantId: "test-tenant" };

    let thrown: unknown;
    try {
      await queryAuditLogs({ targetId: "entry-1" });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeDefined();
    expect(isRedirect(thrown) || isHttpError(thrown, 401)).toBe(true);
    expect(mockQueryLogs).not.toHaveBeenCalled();
  });
});
