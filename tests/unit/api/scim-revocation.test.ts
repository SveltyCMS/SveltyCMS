/**
 * @file tests/unit/api/scim-revocation.test.ts
 * @description SCIM deprovisioning and group membership changes must revoke
 * active sessions, permission caches, and distributed revocation markers, even
 * when an individual revocation step fails.
 *
 * Features:
 * - PATCH/PUT `active:false` and DELETE trigger session + cache + marker revocation
 * - Group membership additions update users and revoke their access
 * - Failures in any revocation step are logged and do not fail the SCIM response
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";
import type { LocalCMS } from "@src/services/sdk";

const mocks = vi.hoisted(() => ({
  validateScimAuth: vi.fn(async () => ({ authenticated: true, tenantId: "tenant-1" })),
  invalidateAllUserSessions: vi.fn(async () => undefined),
  invalidatePermissionCache: vi.fn(),
  invalidateUserSessionCaches: vi.fn(),
  publishUserRevocation: vi.fn(async () => 1),
  getUserById: vi.fn(),
  updateUser: vi.fn(async () => ({ success: true })),
  getRoleById: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  auth: {
    invalidateAllUserSessions: mocks.invalidateAllUserSessions,
    getUserById: mocks.getUserById,
    updateUser: mocks.updateUser,
  },
}));

vi.mock("@src/utils/scim-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/utils/scim-utils")>();
  return { ...actual, validateScimAuth: mocks.validateScimAuth };
});

vi.mock("@src/databases/auth/permissions", () => ({
  invalidatePermissionCache: mocks.invalidatePermissionCache,
}));
vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateUserSessionCaches: mocks.invalidateUserSessionCaches,
}));
vi.mock("@src/databases/auth/revocation-publish.server", () => ({
  publishUserRevocation: mocks.publishUserRevocation,
}));

import { handleScimRoutes } from "@src/routes/api/[...path]/handlers/scim";

const TENANT = "tenant-1" as never;
const SEGMENTS_USER = ["scim", "v2", "Users", "u1"];
const SEGMENTS_GROUP_PATCH = ["scim", "v2", "Groups", "role-1"];

function makeCms() {
  return {
    db: { auth: { getRoleById: mocks.getRoleById } },
  } as unknown as LocalCMS;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUserById.mockResolvedValue({
    _id: "u1",
    email: "u1@tenant.test",
    username: "u1",
    isActive: true,
    blocked: false,
  });
  mocks.getRoleById.mockResolvedValue({
    success: true,
    data: { _id: "role-1", name: "Editor", isActive: true },
  });
});

describe("SCIM access revocation", () => {
  it("revokes sessions, caches, and distributed markers when PATCH deactivates a user", async () => {
    const event = createMockRequestEvent({
      method: "PATCH",
      path: "scim/v2/Users/u1",
      body: {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", path: "active", value: false }],
      },
    });

    const response = await handleScimRoutes(event, makeCms(), TENANT, SEGMENTS_USER);

    expect(response.status).toBe(200);
    expect(mocks.updateUser).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ isActive: false, blocked: true }),
      { tenantId: "tenant-1" },
    );
    expect(mocks.invalidateAllUserSessions).toHaveBeenCalledWith("u1");
    expect(mocks.invalidatePermissionCache).toHaveBeenCalledWith("u1");
    expect(mocks.invalidateUserSessionCaches).toHaveBeenCalledWith("u1");
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u1", "tenant-1");
  });

  it("revokes access when PUT deactivates a user", async () => {
    const event = createMockRequestEvent({
      method: "PUT",
      path: "scim/v2/Users/u1",
      body: { displayName: "User One", active: false },
    });

    const response = await handleScimRoutes(event, makeCms(), TENANT, SEGMENTS_USER);

    expect(response.status).toBe(200);
    expect(mocks.updateUser).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ isActive: false, blocked: true }),
      { tenantId: "tenant-1" },
    );
    expect(mocks.invalidateAllUserSessions).toHaveBeenCalledWith("u1");
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u1", "tenant-1");
  });

  it("revokes access when DELETE soft-deletes a user", async () => {
    const event = createMockRequestEvent({ method: "DELETE", path: "scim/v2/Users/u1" });

    const response = await handleScimRoutes(event, makeCms(), TENANT, SEGMENTS_USER);

    expect(response.status).toBe(204);
    expect(mocks.updateUser).toHaveBeenCalledWith(
      "u1",
      { blocked: true },
      { tenantId: "tenant-1" },
    );
    expect(mocks.invalidateAllUserSessions).toHaveBeenCalledWith("u1");
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u1", "tenant-1");
  });

  it("logs revocation step failures without failing the SCIM response", async () => {
    mocks.invalidateAllUserSessions.mockRejectedValueOnce(new Error("session store down"));
    mocks.invalidatePermissionCache.mockImplementationOnce(() => {
      throw new Error("permission cache down");
    });
    mocks.publishUserRevocation.mockRejectedValueOnce(new Error("marker publish down"));
    const event = createMockRequestEvent({ method: "DELETE", path: "scim/v2/Users/u1" });

    const response = await handleScimRoutes(event, makeCms(), TENANT, SEGMENTS_USER);

    expect(response.status).toBe(204);
    expect(mocks.invalidateAllUserSessions).toHaveBeenCalledWith("u1");
    expect(mocks.invalidatePermissionCache).toHaveBeenCalledWith("u1");
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u1", "tenant-1");
  });

  it("updates group members and revokes each member's access", async () => {
    const event = createMockRequestEvent({
      method: "PATCH",
      path: "scim/v2/Groups/role-1",
      body: {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [
          {
            op: "add",
            path: "members",
            value: [{ value: "u2" }, { value: "" }, "u3"],
          },
        ],
      },
    });

    const response = await handleScimRoutes(event, makeCms(), TENANT, SEGMENTS_GROUP_PATCH);

    expect(response.status).toBe(200);
    expect(mocks.updateUser).toHaveBeenCalledWith(
      "u2",
      { role: "Editor" },
      { tenantId: "tenant-1", allowPrivilegeEscalation: true },
    );
    expect(mocks.updateUser).toHaveBeenCalledWith(
      "u3",
      { role: "Editor" },
      { tenantId: "tenant-1", allowPrivilegeEscalation: true },
    );
    expect(mocks.invalidateAllUserSessions).toHaveBeenCalledWith("u2");
    expect(mocks.invalidateAllUserSessions).toHaveBeenCalledWith("u3");
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u2", "tenant-1");
    expect(mocks.publishUserRevocation).toHaveBeenCalledWith("u3", "tenant-1");
  });
});
