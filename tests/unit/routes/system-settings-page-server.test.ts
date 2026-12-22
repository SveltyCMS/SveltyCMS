/**
 * @file tests/unit/routes/system-settings-page-server.test.ts
 * @description Permission gate for system-settings load (admin or config:settings).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { expectAdminGate, makePageLocals } from "../utils/page-server-gate";

vi.mock("@src/databases/auth/permissions", () => ({
  hasPermissionWithRoles: vi.fn((user: any, perm: string, roles: any[]) => {
    if (user?.isAdmin) return true;
    return (roles ?? []).some((r: any) => (r.permissions ?? []).includes(perm));
  }),
}));

// admin.remote side-effect import
vi.mock("../../../src/routes/(app)/config/system-settings/admin.remote", () => ({}));

import { load } from "../../../src/routes/(app)/config/system-settings/+page.server";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";

describe("system-settings +page.server load", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("allows admin and throws 403 without permission", async () => {
    vi.mocked(hasPermissionWithRoles).mockReturnValue(false);
    const data = (await expectAdminGate(load, {
      event: { url: new URL("http://localhost/config/system-settings") },
      adminLocals: {
        user: { _id: { toString: () => "u1" }, email: "a@b.co", role: "admin" },
      },
      nonAdminLocals: {
        user: { _id: { toString: () => "u3" }, email: "v@b.co", role: "viewer" },
        roles: [{ permissions: ["collection:read"] }],
      },
    })) as { isAdmin: boolean; user: { _id: string } };
    expect(data.isAdmin).toBe(true);
    expect(data.user._id).toBe("u1");
  });

  it("allows non-admin with config:settings", async () => {
    vi.mocked(hasPermissionWithRoles).mockReturnValue(true);
    const data = (await load({
      locals: makePageLocals({
        admin: false,
        user: { _id: { toString: () => "u2" }, email: "e@b.co", role: "editor" },
        roles: [{ permissions: ["config:settings"] }],
      }),
      url: new URL("http://localhost/config/system-settings"),
    } as unknown as Parameters<typeof load>[0])) as { isAdmin: boolean; user: { _id: string } };
    expect(data.isAdmin).toBe(false);
    expect(data.user._id).toBe("u2");
  });
});
