/**
 * @file tests/unit/api/user-list-fields.test.ts
 * @description P11 — the user list must not hand every caller the directory.
 * E-mail, role/permission and lockout/activity fields are returned only to a
 * caller that can manage users (`user:manage` or admin); everyone else gets the
 * identity fields a picker/byline needs.
 */

import { describe, expect, it, vi } from "vitest";
import { handleListUsers } from "@src/routes/api/[...path]/handlers/auth-users";

const roles = [
  { _id: "admin", name: "Administrator", isAdmin: true, permissions: [] },
  {
    _id: "editor",
    name: "Editor",
    isAdmin: false,
    permissions: ["collections:read", "user:manage"],
  },
  {
    _id: "author",
    name: "Author",
    isAdmin: false,
    permissions: ["collections:read", "collections:create"],
  },
];

const rows = [
  {
    _id: "user-1",
    username: "ada",
    firstName: "Ada",
    lastName: "Lovelace",
    avatar: "/files/avatars/ada.png",
    email: "ada@example.com",
    role: "editor",
    roleIds: ["editor"],
    permissions: ["collections:read"],
    blocked: false,
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    tenantId: "tenant-1",
  },
];

function makeEvent(user: Record<string, unknown> | null) {
  return {
    url: new URL("http://localhost/api/user?limit=20"),
    locals: { user, roles },
    request: { headers: { get: () => null } },
    cookies: { get: () => null },
  };
}

function makeCms() {
  return {
    auth: {
      listUsers: vi.fn(async () => ({
        success: true,
        data: {
          data: rows,
          pagination: { page: 1, limit: 20, total: rows.length, pages: 1 },
        },
      })),
    },
  };
}

async function listFor(user: Record<string, unknown> | null) {
  const response = (await handleListUsers(
    makeEvent(user) as never,
    makeCms() as never,
    "tenant-1" as never,
  )) as Response;
  const body = (await response.json()) as { data: Record<string, unknown>[] };
  return body.data[0];
}

describe("user list field restriction (P11)", () => {
  it("a caller without user:manage gets identity fields only", async () => {
    const row = await listFor({ _id: "u-author", role: "author", permissions: [] });
    expect(row).toEqual({
      _id: "user-1",
      username: "ada",
      avatar: "/files/avatars/ada.png",
      firstName: "Ada",
      lastName: "Lovelace",
    });
    expect(row.email).toBeUndefined();
    expect(row.role).toBeUndefined();
    expect(row.roleIds).toBeUndefined();
    expect(row.permissions).toBeUndefined();
    expect(row.blocked).toBeUndefined();
    expect(row.lastActiveAt).toBeUndefined();
  });

  it("an anonymous caller is restricted as well", async () => {
    const row = await listFor(null);
    expect(row.email).toBeUndefined();
    expect(row.role).toBeUndefined();
    expect(row.username).toBe("ada");
  });

  it("positive control: an editor holding user:manage sees the full row", async () => {
    const row = await listFor({ _id: "u-editor", role: "editor", permissions: [] });
    expect(row.email).toBe("ada@example.com");
    expect(row.role).toBe("editor");
    expect(row.roleIds).toEqual(["editor"]);
  });

  it("positive control: an admin sees the full row", async () => {
    const row = await listFor({ _id: "u-admin", role: "admin", isAdmin: true, permissions: [] });
    expect(row.email).toBe("ada@example.com");
    expect(row.role).toBe("editor");
  });
});
