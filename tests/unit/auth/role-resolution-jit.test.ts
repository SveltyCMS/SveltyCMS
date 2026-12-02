/**
 * @file tests/unit/auth/role-resolution-jit.test.ts
 * @description SSO/JIT role resolution: a provisioned user must never land on a
 * role name that does not exist (mask 0 -> permanent 403).
 *
 * Features:
 * - Exact `_id` and display-name matching, trimmed/case-insensitive
 * - Unknown IdP role ("user", "staff") falls back to an existing default
 * - Fallback never selects an admin role
 * - Empty/admin-only role table reports `none` instead of inventing a grant
 * - `resolveExistingRoleWithWarning` warns on fallback, errors on none
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveExistingRole,
  resolveExistingRoleWithWarning,
  userRoleMatches,
} from "@src/databases/auth/role-resolution";
import { defaultRoles } from "@src/databases/auth/default-roles";
import { logger } from "@utils/logger";
import type { Role } from "@src/databases/auth/types";

const role = (id: string, name: string, isAdmin = false): Role =>
  ({ _id: id as Role["_id"], name, isAdmin, permissions: [] }) as Role;

const installed = [defaultRoles[0], defaultRoles[1], defaultRoles[2], defaultRoles[3]]; // admin, developer, editor, reviewer

describe("userRoleMatches", () => {
  it("matches on id and on display name, case-insensitively", () => {
    const editor = role("editor", "Editor");
    expect(userRoleMatches("editor", editor)).toBe(true);
    expect(userRoleMatches("EDITOR", editor)).toBe(true);
    expect(userRoleMatches(" editor ", editor)).toBe(true);
    expect(userRoleMatches("reviewer", editor)).toBe(false);
    expect(userRoleMatches(undefined, editor)).toBe(false);
  });
});

describe("resolveExistingRole", () => {
  it("returns the role verbatim when the requested name exists as an id", () => {
    const resolution = resolveExistingRole("reviewer", installed);
    expect(resolution).toEqual({ roleId: "reviewer", requested: "reviewer", reason: "id" });
  });

  it("resolves a display name onto its id", () => {
    const resolution = resolveExistingRole("Reviewer", [role("r-uuid-1", "Reviewer")]);
    expect(resolution.roleId).toBe("r-uuid-1");
    expect(resolution.reason).toBe("name");
  });

  it("falls back to an existing non-admin role for an unknown IdP role", () => {
    const resolution = resolveExistingRole("user", installed);
    expect(resolution.roleId).toBe("editor");
    expect(resolution.reason).toBe("fallback");
    expect(resolution.requested).toBe("user");
  });

  it("never falls back to the admin role", () => {
    for (const requested of ["user", "staff", "unknown-role", "", "(none)"]) {
      const resolution = resolveExistingRole(requested, installed);
      expect(resolution.roleId).not.toBe("admin");
      expect(resolution.reason).not.toBe("none");
    }
  });

  it("still honours an explicit request for an admin role by name", () => {
    const resolution = resolveExistingRole("Administrator", installed);
    expect(resolution.roleId).toBe("admin");
    expect(resolution.reason).toBe("name");
  });

  it("reports none when the installation has no assignable role", () => {
    expect(resolveExistingRole("user", [])).toEqual({
      roleId: null,
      requested: "user",
      reason: "none",
    });
    const adminOnly = [role("admin", "Administrator", true)];
    expect(resolveExistingRole("user", adminOnly).roleId).toBeNull();
  });

  it("resolves the requested role even when only an admin exists", () => {
    const adminOnly = [role("admin", "Administrator", true)];
    expect(resolveExistingRole("admin", adminOnly).roleId).toBe("admin");
  });
});

describe("resolveExistingRoleWithWarning", () => {
  beforeEach(() => {
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
  });

  it("warns when it had to substitute a role", () => {
    resolveExistingRoleWithWarning("user", installed, "OIDC JIT (okta)");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(logger.warn).mock.calls[0][0])).toContain("does not exist");
  });

  it("stays silent when the requested role exists", () => {
    resolveExistingRoleWithWarning("reviewer", installed, "SAML JIT");
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("errors when no assignable role exists at all", () => {
    const resolution = resolveExistingRoleWithWarning("user", [], "SAML JIT");
    expect(resolution.roleId).toBeNull();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
