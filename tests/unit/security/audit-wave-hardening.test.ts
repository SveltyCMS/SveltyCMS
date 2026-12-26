/**
 * @file tests/unit/security/audit-wave-hardening.test.ts
 * @description Security regression tests for the December 2026 audit wave:
 * - POST /api/system-jobs restricts non-status-transition jobs to system admins
 * - GET /api/logs/download requires system admin in multi-tenant mode
 * - GraphQL contentSyncPush/contentSyncPull enforce channel tenant ownership
 * - SCIM user deactivation and group role changes revoke sessions and publish revocation
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DatabaseId } from "@src/content/types";

const mocks = vi.hoisted(() => ({
  isMultiTenantEnabled: vi.fn(() => true),
  buildLogExport: vi.fn(async () => ({
    body: "ok",
    contentType: "text/plain",
    filename: "logs.txt",
  })),
  getChannel: vi.fn(),
  pushContent: vi.fn(async () => ({
    success: true,
    channelId: "ch-1",
    direction: "push",
    jobId: "j-1",
    message: "ok",
  })),
  pullContent: vi.fn(async () => ({
    success: true,
    channelId: "ch-1",
    direction: "pull",
    jobId: "j-2",
    message: "ok",
  })),
  updateUser: vi.fn(async () => ({ success: true })),
  getUserById: vi.fn(async () => ({
    _id: "u-target",
    email: "u@example.com",
    username: "u",
    blocked: true,
  })),
  invalidateAllUserSessions: vi.fn(async () => {}),
  invalidatePermissionCache: vi.fn(),
  invalidateUserSessionCaches: vi.fn(),
  publishUserRevocation: vi.fn(async () => 1),
  validateScimAuth: vi.fn(async () => ({ authenticated: true, tenantId: "tenant-a" })),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => mocks.isMultiTenantEnabled(),
}));
vi.mock("@src/utils/log-export", () => ({
  buildLogExport: mocks.buildLogExport,
}));
vi.mock("@src/services/core/content-sync-service", () => ({
  contentSyncService: {
    getChannel: mocks.getChannel,
    pushContent: mocks.pushContent,
    pullContent: mocks.pullContent,
  },
}));
vi.mock("@src/databases/db", () => ({
  auth: {
    updateUser: mocks.updateUser,
    getUserById: mocks.getUserById,
    invalidateAllUserSessions: mocks.invalidateAllUserSessions,
    getAllRoles: vi.fn(async () => []),
  },
}));
vi.mock("@src/databases/auth/permissions", () => ({
  invalidatePermissionCache: mocks.invalidatePermissionCache,
}));
vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateUserSessionCaches: mocks.invalidateUserSessionCaches,
}));
vi.mock("@src/databases/auth/revocation-publish.server", () => ({
  publishUserRevocation: mocks.publishUserRevocation,
}));
vi.mock("@src/utils/scim-utils", async (orig) => {
  const actual = await orig<typeof import("@src/utils/scim-utils")>();
  return {
    ...actual,
    validateScimAuth: mocks.validateScimAuth,
  };
});

import { handleSystemJobRoutes } from "@src/routes/api/[...path]/handlers/system/system-jobs";
import { handleLogsRoutes } from "@src/routes/api/[...path]/handlers/system/system-logs";
import { dataOperationsMutationResolvers } from "@src/routes/api/graphql/resolvers/data-operations";
import { handleScimRoutes } from "@src/routes/api/[...path]/handlers/scim";

const TENANT_ADMIN = {
  _id: "ta-1",
  email: "ta@tenant-a.test",
  role: "admin",
  isAdmin: true,
  tenantId: "tenant-a",
};
const SYSTEM_ADMIN_ROLES = [
  { _id: "r-sys", name: "admin", isAdmin: true, tenantId: null, permissions: ["system:admin"] },
];

describe("Audit wave security hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isMultiTenantEnabled.mockReturnValue(true);
  });

  it("blocks tenant admins from enqueueing arbitrary system-jobs taskTypes (e.g. import-data)", async () => {
    const createJob = vi.fn(async () => ({ success: true, data: { _id: "job-1" } }));
    const cms = { db: { system: { jobs: { create: createJob } } } } as never;
    const req = new Request("http://localhost/api/system-jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskType: "import-data",
        payload: { backupTask: "restore", superAdminOverride: true, targetTenant: "tenant-b" },
      }),
    });

    await expect(
      handleSystemJobRoutes(
        {
          request: req,
          url: new URL(req.url),
          locals: { user: TENANT_ADMIN, isAdmin: true, roles: [], tenantId: "tenant-a" },
        } as never,
        cms,
        "tenant-a" as DatabaseId,
        ["system-jobs"],
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(createJob).not.toHaveBeenCalled();
  });

  it("blocks tenant admins from downloading shared instance logs in multi-tenant mode", async () => {
    const req = new Request("http://localhost/api/logs/download?type=latest&format=text");
    await expect(
      handleLogsRoutes(
        {
          request: req,
          url: new URL(req.url),
          locals: { user: TENANT_ADMIN, isAdmin: true, roles: [], tenantId: "tenant-a" },
        } as never,
        {} as never,
        "tenant-a" as DatabaseId,
        ["logs", "download"],
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.buildLogExport).not.toHaveBeenCalled();

    const sysRes = await handleLogsRoutes(
      {
        request: req,
        url: new URL(req.url),
        locals: {
          user: {
            _id: "sa-1",
            email: "sa@root.test",
            role: "r-sys",
            isAdmin: true,
            tenantId: null,
          },
          isAdmin: true,
          roles: SYSTEM_ADMIN_ROLES,
          tenantId: null,
        },
      } as never,
      {} as never,
      "tenant-a" as DatabaseId,
      ["logs", "download"],
    );
    expect(sysRes.status).toBe(200);
    expect(mocks.buildLogExport).toHaveBeenCalledTimes(1);
  });

  it("blocks tenant admins from triggering GraphQL contentSyncPush/Pull on another tenant's channel", async () => {
    mocks.getChannel.mockResolvedValue({
      id: "ch-other",
      source: { tenantId: "tenant-b" },
      target: { tenantId: "tenant-b" },
    });
    const mutations = dataOperationsMutationResolvers({} as never, "tenant-a");
    const ctx = { user: TENANT_ADMIN, roles: [], tenantId: "tenant-a" } as never;

    await expect(mutations.contentSyncPush(null, { channelId: "ch-other" }, ctx)).rejects.toThrow(
      /another tenant/i,
    );
    await expect(mutations.contentSyncPull(null, { channelId: "ch-other" }, ctx)).rejects.toThrow(
      /another tenant/i,
    );
    expect(mocks.pushContent).not.toHaveBeenCalled();
    expect(mocks.pullContent).not.toHaveBeenCalled();
  });

  it("revokes sessions and publishes distributed revocation on SCIM DELETE /Users/{id} and PATCH /Groups/{id}", async () => {
    const delReq = new Request("http://localhost/api/scim/v2/Users/u-target", {
      method: "DELETE",
      headers: { authorization: "Bearer scim-tok" },
    });
    const delRes = await handleScimRoutes(
      { request: delReq, url: new URL(delReq.url), locals: {} } as never,
      { db: { auth: {} } } as never,
      "tenant-a" as DatabaseId,
      ["scim", "v2", "Users", "u-target"],
    );
    expect(delRes.status).toBe(204);
    expect(mocks.invalidateAllUserSessions).toHaveBeenCalledWith("u-target");
    expect(mocks.invalidateUserSessionCaches).toHaveBeenCalledWith("u-target");
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u-target", "tenant-a");

    vi.clearAllMocks();
    const grpReq = new Request("http://localhost/api/scim/v2/Groups/role-1", {
      method: "PATCH",
      headers: { authorization: "Bearer scim-tok", "content-type": "application/json" },
      body: JSON.stringify({
        Operations: [{ op: "add", path: "members", value: [{ value: "u-member" }] }],
      }),
    });
    const cms = {
      db: {
        auth: {
          getRoleById: vi.fn(async () => ({
            success: true,
            data: { _id: "role-1", name: "editor" },
          })),
        },
      },
    } as never;
    const grpRes = await handleScimRoutes(
      { request: grpReq, url: new URL(grpReq.url), locals: {} } as never,
      cms,
      "tenant-a" as DatabaseId,
      ["scim", "v2", "Groups", "role-1"],
    );
    expect(grpRes.status).toBe(200);
    expect(mocks.updateUser).toHaveBeenCalledWith(
      "u-member",
      { role: "editor" },
      expect.objectContaining({ tenantId: "tenant-a", allowPrivilegeEscalation: true }),
    );
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u-member", "tenant-a");
  });
});
