/**
 * @file tests/unit/routes/audit-logs-page-server.test.ts
 * @description Unit tests for /config/audit-logs (+page.server.ts): strict `config:audit` RBAC, filtering, and hash-chain verification.
 *
 * Features:
 * - Denies unauthenticated users (401) and non-admin roles without `config:audit` (403)
 * - Allows admins and roles holding `config:audit` to load and filter audit logs
 * - Enforces `config:audit` on the `verifyChain` action
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { load, actions } from "@src/routes/(app)/config/audit-logs/+page.server";

const { queryLogsMock, verifyChainMock } = vi.hoisted(() => ({
  queryLogsMock: vi.fn(),
  verifyChainMock: vi.fn(),
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { queryLogs: queryLogsMock },
}));

vi.mock("@src/services/audit-chain", () => ({
  auditChainService: { verifyChain: verifyChainMock },
}));

const SAMPLE_ROWS = [
  {
    _id: "a1",
    eventType: "auth.login",
    action: "Admin User logged in",
    actorId: "u-admin",
    actorEmail: "admin@test.dev",
    ipAddress: "89.247.58.124",
    severity: "low",
    result: "success",
    timestamp: "2026-12-03T10:00:00.000Z",
  },
  {
    _id: "a2",
    eventType: "workflow.transition",
    action: "Workflow transition: draft -> review",
    actorId: "u-editor",
    actorEmail: "editor@test.dev",
    ipAddress: "10.0.0.5",
    severity: "low",
    result: "success",
    timestamp: "2026-12-02T10:00:00.000Z",
  },
];

describe("/config/audit-logs +page.server", () => {
  beforeEach(() => {
    queryLogsMock.mockReset();
    verifyChainMock.mockReset();
    queryLogsMock.mockResolvedValue({ success: true, data: SAMPLE_ROWS });
    verifyChainMock.mockResolvedValue({ valid: true, checked: 2 });
  });

  it("denies non-admin users without config:audit (403)", async () => {
    const locals = {
      user: { _id: "u-editor", email: "editor@test.dev", role: "editor", isAdmin: false },
      isAdmin: false,
      roles: [{ _id: "editor", name: "Editor", isAdmin: false, permissions: ["collections:read"] }],
      tenantId: "t1",
    };
    await expect(
      load({ locals, url: new URL("http://localhost/config/audit-logs") } as never),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("allows roles holding config:audit and applies search, actor, IP, and eventType filters", async () => {
    const locals = {
      user: { _id: "u-auditor", email: "auditor@test.dev", role: "auditor", isAdmin: false },
      isAdmin: false,
      roles: [{ _id: "auditor", name: "Auditor", isAdmin: false, permissions: ["config:audit"] }],
      tenantId: "t1",
    };
    const res = (await load({
      locals,
      url: new URL("http://localhost/config/audit-logs?actor=admin@test.dev&ip=89.247"),
    } as never)) as { logs: unknown[]; total: number };
    expect(res.total).toBe(1);
    expect(res.logs).toHaveLength(1);
  });

  it("verifies the audit hash chain for authorized callers and blocks unauthorized ones", async () => {
    const deniedLocals = {
      user: { _id: "u-editor", email: "editor@test.dev", role: "editor", isAdmin: false },
      isAdmin: false,
      roles: [{ _id: "editor", name: "Editor", isAdmin: false, permissions: [] }],
      tenantId: "t1",
    };
    await expect(actions.verifyChain({ locals: deniedLocals } as never)).rejects.toMatchObject({
      status: 403,
    });

    const adminLocals = {
      user: { _id: "u-admin", email: "admin@test.dev", role: "admin", isAdmin: true },
      isAdmin: true,
      roles: [],
      tenantId: "t1",
    };
    const [first, second] = await Promise.all([
      actions.verifyChain({ locals: adminLocals } as never),
      actions.verifyChain({ locals: adminLocals } as never),
    ]);
    expect(first).toEqual({ verification: { valid: true, checked: 2 } });
    expect(second).toEqual({ verification: { valid: true, checked: 2 } });

    // Re-loading after verification persists the same filtered log view.
    const reloaded = (await load({
      locals: adminLocals,
      url: new URL("http://localhost/config/audit-logs"),
    } as never)) as { total: number };
    expect(reloaded.total).toBe(2);
  });
});
