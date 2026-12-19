/**
 * @file tests/unit/security/user-demotion-role-validation.test.ts
 * @description P3 — demoting an administrator clears admin authority in the
 * same session; P6 — role ids from the client are validated against the
 * tenant's installed roles instead of being persisted verbatim.
 */

import { describe, expect, it, vi } from "vitest";
import { applyUserAttributeUpdate } from "@utils/server/user-attribute-update.server";
import { handleUpdateRoles } from "@src/routes/api/[...path]/handlers/auth-users";
import { isAdmin } from "@src/databases/auth/constants";

vi.mock("@src/databases/auth/session-cache", () => ({
  invalidateSessionCache: vi.fn(),
  primeSessionMemoryCache: vi.fn(),
}));

vi.mock("@src/hooks.server", () => ({
  invalidateTurboAuthForUser: vi.fn(),
}));

const roles = [
  { _id: "admin", name: "Administrator", isAdmin: true, permissions: [] },
  {
    _id: "editor",
    name: "Editor",
    isAdmin: false,
    permissions: ["collections:read", "collections:read_drafts", "content:editor"],
  },
];

const adminCaller = {
  _id: "caller-admin",
  email: "root@example.com",
  role: "admin",
  isAdmin: true,
};

function makeCms({ patch = {} as Record<string, unknown> } = {}) {
  const updateUserAttributes = vi.fn(async (userId: string, data: Record<string, unknown>) => ({
    success: true,
    data: { _id: String(userId), email: "target@example.com", ...data, ...patch },
  }));
  return {
    auth: {
      updateUserAttributes,
      updateRoles: vi.fn(async () => ({ success: true, data: { updated: [] } })),
    },
    db: { auth: { getAllRoles: vi.fn(async () => roles) } },
  };
}

function makeEvent(
  user: Record<string, unknown> = adminCaller,
  localsExtra: Record<string, unknown> = {},
) {
  return {
    locals: { user, roles, ...localsExtra },
    cookies: { get: () => null },
    url: { protocol: "http:", searchParams: new URLSearchParams() },
    request: {
      headers: { get: () => null },
      json: async () => [],
    },
    getClientAddress: () => "127.0.0.1",
  };
}

describe("P3 — demotion clears admin in the same session", () => {
  it("recomputes isAdmin=false and normalises roleIds when an admin demotes to editor", async () => {
    const cms = makeCms();
    const event = makeEvent();

    const updated = (await applyUserAttributeUpdate(
      event as never,
      cms as never,
      "tenant-1" as never,
      { user_id: "self", newUserData: { role: "editor" } },
    )) as Record<string, unknown>;

    const patch = cms.auth.updateUserAttributes.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.role).toBe("editor");
    expect(patch.isAdmin).toBe(false);
    expect(patch.roleIds).toEqual(["editor"]);

    // The handler primes the caller's session with this record; the next request
    // therefore authorizes against the demoted snapshot, not the stale admin one.
    expect(updated.isAdmin).toBe(false);
    expect(isAdmin(updated)).toBe(false);
  });

  it("returns 403 for an admin-only request made with the demoted session", async () => {
    const cms = makeCms();
    const demoted = {
      _id: "caller-admin",
      email: "root@example.com",
      role: "editor",
      isAdmin: false,
    };

    const nextRequest = makeEvent(demoted, { isAdmin: false });
    await expect(
      handleUpdateRoles(nextRequest as never, cms as never, "tenant-1" as never, demoted),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.auth.updateRoles).not.toHaveBeenCalled();
  });

  it("positive control: the same admin-only request succeeds before the demotion", async () => {
    const cms = makeCms();
    const event = makeEvent();
    const response = (await handleUpdateRoles(
      event as never,
      cms as never,
      "tenant-1" as never,
      adminCaller,
    )) as Response;
    expect(response.status).toBe(200);
    expect(cms.auth.updateRoles).toHaveBeenCalledTimes(1);
  });

  it("promoting to the admin role keeps isAdmin true", async () => {
    const cms = makeCms();
    await applyUserAttributeUpdate(makeEvent() as never, cms as never, "tenant-1" as never, {
      user_id: "target-user",
      newUserData: { role: "admin" },
    });
    const patch = cms.auth.updateUserAttributes.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.role).toBe("admin");
    expect(patch.isAdmin).toBe(true);
    expect(patch.roleIds).toEqual(["admin"]);
  });
});

describe("P6 — role ids are validated against the tenant's roles", () => {
  it("rejects an unknown role id with 400 and never writes it", async () => {
    const cms = makeCms();
    await expect(
      applyUserAttributeUpdate(makeEvent() as never, cms as never, "tenant-1" as never, {
        user_id: "target-user",
        newUserData: { role: "ghost-role" },
      }),
    ).rejects.toMatchObject({ status: 400, code: "UNKNOWN_ROLE" });
    expect(cms.auth.updateUserAttributes).not.toHaveBeenCalled();
  });

  it("rejects an unknown id inside roleIds", async () => {
    const cms = makeCms();
    await expect(
      applyUserAttributeUpdate(makeEvent() as never, cms as never, "tenant-1" as never, {
        user_id: "target-user",
        newUserData: { roleIds: ["editor", "ghost-role"] },
      }),
    ).rejects.toMatchObject({ status: 400, code: "UNKNOWN_ROLE" });
    expect(cms.auth.updateUserAttributes).not.toHaveBeenCalled();
  });

  it("accepts a display name and stores the canonical role id", async () => {
    const cms = makeCms();
    await applyUserAttributeUpdate(makeEvent() as never, cms as never, "tenant-1" as never, {
      user_id: "target-user",
      newUserData: { role: "Editor" },
    });
    const patch = cms.auth.updateUserAttributes.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.role).toBe("editor");
    expect(patch.isAdmin).toBe(false);
  });

  it("falls back to the adapter role set when the request has no hydrated roles", async () => {
    const cms = makeCms();
    const event = makeEvent(adminCaller, { roles: [] });
    await applyUserAttributeUpdate(event as never, cms as never, "tenant-1" as never, {
      user_id: "target-user",
      newUserData: { role: "editor" },
    });
    expect(cms.db.auth.getAllRoles).toHaveBeenCalledTimes(1);
    const patch = cms.auth.updateUserAttributes.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.role).toBe("editor");
  });
});
