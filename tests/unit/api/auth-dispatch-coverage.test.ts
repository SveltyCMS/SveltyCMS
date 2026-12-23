/**
 * @file tests/unit/api/auth-dispatch-coverage.test.ts
 * @description Covers the auth/user/permission dispatcher branches that the
 * namespace probes reach over HTTP: namespace roots, action method gates,
 * unknown routes, delegation to the split handler modules and permission
 * inspection/update routes.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import { createMockRequestEvent } from "../utils/mock-event";

const mocks = vi.hoisted(() => ({
  handleCreateUser: vi.fn(),
  handleListUsers: vi.fn(),
  handleSaveAvatarRoute: vi.fn(),
  handleUpdateRoles: vi.fn(),
  handleUpdateUserAttributesRoute: vi.fn(),
  handleUserSpecificRoutes: vi.fn(),
  handleLogin: vi.fn(),
  handleLogout: vi.fn(),
  handleSessionsRoutes: vi.fn(),
  handleVerifyPassword: vi.fn(),
  handle2FARoutes: vi.fn(),
  getAllPermissions: vi.fn(),
  getCollectionFields: vi.fn(),
  explainCollectionAccess: vi.fn(),
}));

vi.mock("@src/routes/api/[...path]/handlers/auth-users", () => ({
  handleCreateUser: mocks.handleCreateUser,
  handleListUsers: mocks.handleListUsers,
  handleSaveAvatarRoute: mocks.handleSaveAvatarRoute,
  handleUpdateRoles: mocks.handleUpdateRoles,
  handleUpdateUserAttributesRoute: mocks.handleUpdateUserAttributesRoute,
  handleUserSpecificRoutes: mocks.handleUserSpecificRoutes,
}));
vi.mock("@src/routes/api/[...path]/handlers/auth-session", () => ({
  handleLogin: mocks.handleLogin,
  handleLogout: mocks.handleLogout,
  handleSessionsRoutes: mocks.handleSessionsRoutes,
  handleVerifyPassword: mocks.handleVerifyPassword,
}));
vi.mock("@src/routes/api/[...path]/handlers/auth-2fa", () => ({
  handle2FARoutes: mocks.handle2FARoutes,
}));
vi.mock("@src/databases/auth/permissions", () => ({
  getAllPermissions: mocks.getAllPermissions,
  hasPermissionWithRoles: vi.fn(() => false),
}));
vi.mock("@src/services/security/field-permission-service", () => ({
  getCollectionFields: mocks.getCollectionFields,
  explainCollectionAccess: mocks.explainCollectionAccess,
}));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) =>
    key === "GOOGLE_CLIENT_ID" || key === "TWITCH_CLIENT_ID" || key === "TIKTOK_TOKEN"
      ? "set"
      : null,
  ),
}));

import {
  handleAuthUserRoutes,
  handlePermissionRoutes,
} from "@src/routes/api/[...path]/handlers/auth";
import type { LocalCMS } from "@src/services/sdk";

const USER = {
  _id: "user-1",
  email: "user@test.dev",
  role: "admin",
  isAdmin: true,
  tenantId: "t1",
};

const TENANT = "t1" as never;

const deleteAvatar = vi.fn(async () => ({ success: true, data: { deleted: true } }));
const cms = { auth: { deleteAvatar } } as unknown as LocalCMS;

function okResponse(payload: unknown = { handled: true }): Response {
  return new Response(JSON.stringify({ success: true, data: payload }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function eventFor(
  method: string,
  path: string,
  opts: { user?: unknown; body?: unknown; url?: string } = {},
): RequestEvent {
  return createMockRequestEvent({
    method,
    path,
    url: opts.url,
    body: opts.body ?? {},
    ...(opts.user === undefined ? { user: USER } : { user: opts.user }),
    tenantId: "t1",
  });
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  for (const key of [
    "handleCreateUser",
    "handleListUsers",
    "handleSaveAvatarRoute",
    "handleUpdateRoles",
    "handleUpdateUserAttributesRoute",
    "handleUserSpecificRoutes",
    "handleLogin",
    "handleLogout",
    "handleSessionsRoutes",
    "handleVerifyPassword",
    "handle2FARoutes",
  ] as const) {
    mocks[key].mockImplementation(() => Promise.resolve(okResponse()));
  }
  mocks.getAllPermissions.mockReturnValue([{ _id: "perm:read" }]);
  mocks.getCollectionFields.mockResolvedValue([{ name: "title" }]);
  mocks.explainCollectionAccess.mockReturnValue({ read: ["title"], write: [] });
  deleteAvatar.mockResolvedValue({ success: true, data: { deleted: true } });
});

describe("handleAuthUserRoutes", () => {
  it("serves the namespace roots", async () => {
    const authRoot = await handleAuthUserRoutes(eventFor("GET", "auth"), cms, TENANT, ["auth"]);
    expect(authRoot.status).toBe(200);
    expect(await authRoot.json()).toMatchObject({ success: true, data: { email: USER.email } });

    await expect(
      handleAuthUserRoutes(eventFor("POST", "auth"), cms, TENANT, ["auth"]),
    ).rejects.toMatchObject({ status: 405 });

    const userGet = await handleAuthUserRoutes(eventFor("GET", "user"), cms, TENANT, ["user"]);
    expect(userGet.status).toBe(200);
    expect(mocks.handleListUsers).toHaveBeenCalledTimes(1);

    const userPost = await handleAuthUserRoutes(
      eventFor("POST", "user", { body: { email: "new@test.dev" } }),
      cms,
      TENANT,
      ["user"],
    );
    expect(userPost.status).toBe(200);
    expect(mocks.handleCreateUser).toHaveBeenCalledTimes(1);

    await expect(
      handleAuthUserRoutes(eventFor("PUT", "user"), cms, TENANT, ["user"]),
    ).rejects.toMatchObject({ status: 405 });

    const tokens = await handleAuthUserRoutes(eventFor("GET", "get-tokens-provided"), cms, TENANT, [
      "get-tokens-provided",
    ]);
    expect(await tokens.json()).toMatchObject({ google: true, twitch: true, tiktok: true });
    await expect(
      handleAuthUserRoutes(eventFor("POST", "get-tokens-provided"), cms, TENANT, [
        "get-tokens-provided",
      ]),
    ).rejects.toMatchObject({ status: 405 });
  });

  it("dispatches actions and enforces action method gates", async () => {
    expect(
      (await handleAuthUserRoutes(eventFor("POST", "auth/login"), cms, TENANT, ["auth", "login"]))
        .status,
    ).toBe(200);
    expect(mocks.handleLogin).toHaveBeenCalledTimes(1);

    await expect(
      handleAuthUserRoutes(eventFor("GET", "auth/logout"), cms, TENANT, ["auth", "logout"]),
    ).rejects.toMatchObject({ status: 405 });

    const me = await handleAuthUserRoutes(eventFor("GET", "auth/me"), cms, TENANT, ["auth", "me"]);
    expect(await me.json()).toMatchObject({ success: true, data: { _id: USER._id } });

    const verify = await handleAuthUserRoutes(
      eventFor("POST", "user/verify-password"),
      cms,
      TENANT,
      ["user", "verify-password"],
    );
    expect(verify.status).toBe(200);
    expect(mocks.handleVerifyPassword).toHaveBeenCalledTimes(1);

    expect(
      (
        await handleAuthUserRoutes(eventFor("PATCH", "user/update-user-attributes"), cms, TENANT, [
          "user",
          "update-user-attributes",
        ])
      ).status,
    ).toBe(200);
    expect(mocks.handleUpdateUserAttributesRoute).toHaveBeenCalledTimes(1);

    expect(
      (
        await handleAuthUserRoutes(eventFor("POST", "user/save-avatar"), cms, TENANT, [
          "user",
          "save-avatar",
        ])
      ).status,
    ).toBe(200);
    expect(mocks.handleSaveAvatarRoute).toHaveBeenCalledTimes(1);

    expect(
      (
        await handleAuthUserRoutes(eventFor("POST", "user/update-roles"), cms, TENANT, [
          "user",
          "update-roles",
        ])
      ).status,
    ).toBe(200);
    expect(mocks.handleUpdateRoles).toHaveBeenCalledTimes(1);

    const batch = await handleAuthUserRoutes(eventFor("POST", "user/batch"), cms, TENANT, [
      "user",
      "batch",
    ]);
    expect(batch.status).toBe(200);
    expect(mocks.handleUserSpecificRoutes).toHaveBeenCalledWith(
      expect.anything(),
      cms,
      TENANT,
      USER,
      "batch",
      ["user", "batch"],
    );
    await expect(
      handleAuthUserRoutes(eventFor("POST", "auth/batch"), cms, TENANT, ["auth", "batch"]),
    ).rejects.toMatchObject({ status: 405 });

    expect(
      (
        await handleAuthUserRoutes(eventFor("GET", "user/sessions"), cms, TENANT, [
          "user",
          "sessions",
        ])
      ).status,
    ).toBe(200);
    expect(mocks.handleSessionsRoutes).toHaveBeenCalledTimes(1);

    expect(
      (await handleAuthUserRoutes(eventFor("GET", "user/2fa"), cms, TENANT, ["user", "2fa"]))
        .status,
    ).toBe(200);
    expect(mocks.handle2FARoutes).toHaveBeenCalledTimes(1);

    expect(
      (
        await handleAuthUserRoutes(eventFor("DELETE", "user/delete-avatar"), cms, TENANT, [
          "user",
          "delete-avatar",
        ])
      ).status,
    ).toBe(200);
    expect(deleteAvatar).toHaveBeenCalledWith({ userId: USER._id, tenantId: "t1" });

    await expect(
      handleAuthUserRoutes(eventFor("DELETE", "user/delete-avatar", { user: null }), cms, TENANT, [
        "user",
        "delete-avatar",
      ]),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("fails closed for unknown roots, unknown actions and unexpected errors", async () => {
    await expect(
      handleAuthUserRoutes(eventFor("GET", "unknown"), cms, TENANT, ["unknown"]),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      handleAuthUserRoutes(eventFor("GET", "auth/nope"), cms, TENANT, ["auth", "nope"]),
    ).rejects.toMatchObject({ status: 404 });

    mocks.handleLogin.mockRejectedValueOnce(new Error("auth boom"));
    await expect(
      handleAuthUserRoutes(eventFor("POST", "auth/login"), cms, TENANT, ["auth", "login"]),
    ).rejects.toMatchObject({ status: 500, message: "auth boom" });
  });
});

describe("handlePermissionRoutes", () => {
  it("lists permissions and rejects the wrong method", async () => {
    const list = await handlePermissionRoutes(eventFor("GET", "permission/list"), cms, TENANT, [
      "permission",
      "list",
    ]);
    expect(await list.json()).toMatchObject({ success: true, data: [{ _id: "perm:read" }] });
    await expect(
      handlePermissionRoutes(eventFor("POST", "permission/list"), cms, TENANT, [
        "permission",
        "list",
      ]),
    ).rejects.toMatchObject({ status: 405 });
  });

  it("explains collection access with validation and role simulation", async () => {
    await expect(
      handlePermissionRoutes(eventFor("GET", "permission/explain", { user: null }), cms, TENANT, [
        "permission",
        "explain",
      ]),
    ).rejects.toMatchObject({ status: 400, code: "MISSING_COLLECTION" });

    await expect(
      handlePermissionRoutes(
        eventFor("GET", "permission/explain", {
          user: null,
          url: "http://localhost/api/permission/explain?collection=posts",
        }),
        cms,
        TENANT,
        ["permission", "explain"],
      ),
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });

    const asRole = await handlePermissionRoutes(
      eventFor("GET", "permission/explain", {
        user: null,
        url: "http://localhost/api/permission/explain?collection=posts&role=editor",
      }),
      cms,
      TENANT,
      ["permission", "explain"],
    );
    expect(await asRole.json()).toMatchObject({
      success: true,
      data: { collection: "posts", read: ["title"], write: [] },
    });
    expect(mocks.explainCollectionAccess).toHaveBeenCalledWith([{ name: "title" }], {
      _id: "explain:editor",
      role: "editor",
    });

    mocks.getCollectionFields.mockResolvedValueOnce([]);
    await expect(
      handlePermissionRoutes(
        eventFor("GET", "permission/explain", {
          url: "http://localhost/api/permission/explain?collection=missing",
        }),
        cms,
        TENANT,
        ["permission", "explain"],
      ),
    ).rejects.toMatchObject({ status: 404, code: "COLLECTION_NOT_FOUND" });

    await expect(
      handlePermissionRoutes(eventFor("POST", "permission/explain"), cms, TENANT, [
        "permission",
        "explain",
      ]),
    ).rejects.toMatchObject({ status: 405 });
  });

  it("validates permission updates and rejects unknown routes", async () => {
    await expect(
      handlePermissionRoutes(eventFor("GET", "permission/update"), cms, TENANT, [
        "permission",
        "update",
      ]),
    ).rejects.toMatchObject({ status: 405 });

    await expect(
      handlePermissionRoutes(
        eventFor("POST", "permission/update", {
          body: { userId: "test-user-id", permissions: [] },
        }),
        cms,
        TENANT,
        ["permission", "update"],
      ),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      handlePermissionRoutes(
        eventFor("POST", "permission/update", { body: { userId: "u1", permissions: "nope" } }),
        cms,
        TENANT,
        ["permission", "update"],
      ),
    ).rejects.toMatchObject({ status: 400 });

    const updated = await handlePermissionRoutes(
      eventFor("POST", "permission/update", { body: { userId: "u1", permissions: ["perm:read"] } }),
      cms,
      TENANT,
      ["permission", "update"],
    );
    expect(await updated.json()).toMatchObject({ success: true, data: { success: true } });

    await expect(
      handlePermissionRoutes(eventFor("GET", "permission/unknown"), cms, TENANT, [
        "permission",
        "unknown",
      ]),
    ).rejects.toMatchObject({ status: 404 });
  });
});
