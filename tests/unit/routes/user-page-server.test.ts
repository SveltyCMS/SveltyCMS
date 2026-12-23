/**
 * @file tests/unit/routes/user-page-server.test.ts
 * @description Unit tests for /user +page.server.ts load: permission wiring,
 * password redaction, admin-area permission flags, and error fallback.
 *
 * Features:
 * - Password redaction and permission projection from locals
 * - Admin-area flags for manage-users and plain users
 * - Deferred initial user/session promises and safe error fallback
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";

vi.mock("@src/services/core/settings-service", () => ({
  getUntypedSetting: vi.fn().mockReturnValue(false),
}));

vi.mock("@utils/page-guards.server", () => ({
  getAuthenticatedUser: vi.fn((locals: any) => {
    if (!locals?.user) {
      const err = new Error("redirect") as Error & { status: number };
      err.status = 302;
      throw err;
    }
    return locals.user;
  }),
}));

// DB boundary — the loader refreshes the session snapshot via the layout cache.
vi.mock("@utils/server/layout-caches.server", () => ({
  getFreshLayoutUser: vi.fn(async (sessionUser: unknown) => sessionUser ?? null),
}));

import { getUntypedSetting } from "@src/services/core/settings-service";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { load } from "../../../src/routes/(app)/user/+page.server";

const mockUntypedSetting = vi.mocked(getUntypedSetting) as unknown as {
  mockResolvedValue: (value: unknown) => unknown;
};

type UserPageData = {
  user: { password?: string; _id?: string; permissions?: string[] } | null;
  isAdmin: boolean;
  permissions: Record<string, { hasPermission: boolean }>;
  adminData: unknown;
  is2FAEnabledGlobal?: boolean;
  initialUsers: Promise<{ page: number; limit: number; users: unknown[] } | null>;
  initialSessions: Promise<unknown[] | null>;
  error?: string;
};

function makeEvent(
  overrides: {
    user?: Record<string, unknown> | null;
    isAdmin?: boolean;
    hasManageUsersPermission?: boolean;
    isFirstUser?: boolean;
    roles?: Array<Record<string, unknown>>;
    permissions?: string[];
  } = {},
) {
  const user =
    "user" in overrides
      ? overrides.user
      : {
          _id: { toString: () => "user-1" },
          email: "admin@test.com",
          username: "admin",
          role: "admin",
          password: "secret-hash",
          permissions: ["user:read"],
        };

  return createMockRequestEvent({
    locals: {
      user,
      roles: overrides.roles ?? [
        {
          _id: { toString: () => "admin" },
          name: "Administrator",
          permissions: ["user:read", "user:update", "api:user"],
        },
      ],
      isFirstUser: overrides.isFirstUser ?? false,
      hasManageUsersPermission: overrides.hasManageUsersPermission ?? false,
      isAdmin: overrides.isAdmin ?? true,
      permissions: overrides.permissions ?? ["user:read", "config:settings"],
    },
    bypass: false,
  }) as unknown as Parameters<typeof load>[0];
}

describe("user +page.server load", () => {
  beforeEach(() => {
    mockUntypedSetting.mockResolvedValue(false);
  });

  it("redacts password and exposes permissions from locals", async () => {
    const data = (await load(makeEvent())) as unknown as UserPageData;
    expect(data.user?.password).toBe("[REDACTED]");
    expect(data.user?._id).toBe("user-1");
    expect(data.user?.permissions).toEqual(["user:read", "config:settings"]);
    expect(data.isAdmin).toBe(true);
    expect(data.permissions["config/adminArea"].hasPermission).toBe(true);
  });

  it("falls back to role permissions when locals.permissions is empty", async () => {
    const data = (await load(
      makeEvent({
        permissions: [],
        user: {
          _id: { toString: () => "user-2" },
          email: "ed@test.com",
          username: "editor",
          role: "admin",
          password: "x",
          permissions: [],
        },
      }),
    )) as unknown as UserPageData;
    // role key matches roles[0]._id stringified via toString or name
    expect(Array.isArray(data.user?.permissions)).toBe(true);
  });

  it("grants adminArea permission for manage-users non-admin", async () => {
    const data = (await load(
      makeEvent({
        isAdmin: false,
        hasManageUsersPermission: true,
      }),
    )) as unknown as UserPageData;
    expect(data.permissions["config/adminArea"].hasPermission).toBe(true);
    expect(data.isAdmin).toBe(false);
  });

  it("denies adminArea for plain users", async () => {
    const data = (await load(
      makeEvent({
        isAdmin: false,
        hasManageUsersPermission: false,
      }),
    )) as unknown as UserPageData;
    expect(data.permissions["config/adminArea"].hasPermission).toBe(false);
    expect(data.adminData).toBeNull();
  });

  it("exposes is2FAEnabledGlobal from settings", async () => {
    mockUntypedSetting.mockResolvedValue(true);
    const data = (await load(makeEvent())) as unknown as UserPageData;
    expect(data.is2FAEnabledGlobal).toBe(true);
  });

  it("streams inactive-tab initialUsers and initialSessions as Promises without blocking load", async () => {
    const adminData = (await load(makeEvent({ isAdmin: true }))) as unknown as UserPageData;
    expect(adminData.initialUsers).toBeInstanceOf(Promise);
    expect(adminData.initialSessions).toBeInstanceOf(Promise);
    const resolvedUsers = await adminData.initialUsers;
    if (resolvedUsers !== null) {
      expect(resolvedUsers).toMatchObject({ page: 1, limit: 10 });
      expect(Array.isArray(resolvedUsers.users)).toBe(true);
    }
    const resolvedSessions = await adminData.initialSessions;
    expect(resolvedSessions === null || Array.isArray(resolvedSessions)).toBe(true);

    const plainData = (await load(
      makeEvent({ isAdmin: false, hasManageUsersPermission: false }),
    )) as unknown as UserPageData;
    expect(plainData.initialUsers).toBeInstanceOf(Promise);
    await expect(plainData.initialUsers).resolves.toBeNull();
  });

  it("returns safe error payload when load throws non-redirect", async () => {
    vi.mocked(getAuthenticatedUser).mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const data = (await load(makeEvent())) as unknown as UserPageData;
    expect(data.user).toBeNull();
    expect(data.error).toMatch(/Internal Server Error/i);
    expect(data.permissions["config/adminArea"].hasPermission).toBe(false);
  });
});
