/**
 * @file tests/unit/auth/auth-role-policy.test.ts
 * @description API permission RBAC evaluation and SSO/JIT role resolution.
 *
 * Features:
 * - api-permissions: merged suite preserved verbatim under its stem describe
 * - role-resolution-jit: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { hasApiPermission } from "@src/databases/auth/endpoint-authorization";
import {
  resolveExistingRole,
  resolveExistingRoleWithWarning,
  userRoleMatches,
} from "@src/databases/auth/default-roles";
import { defaultRoles } from "@src/databases/auth/default-roles";
import { logger } from "@utils/logger";
import type { Role } from "@src/databases/auth/types";

describe("api-permissions", () => {
  describe("hasApiPermission RBAC evaluation", () => {
    it("grants access unconditionally when isAdmin flag is true", () => {
      expect(hasApiPermission("guest", "config", true)).toBe(true);
      expect(hasApiPermission([], "unknown-endpoint", true)).toBe(true);
    });

    it("grants access unconditionally when user role is admin", () => {
      expect(hasApiPermission("admin", "config")).toBe(true);
      expect(hasApiPermission(["admin"], "settings")).toBe(true);
      expect(hasApiPermission(["editor", "admin"], "api-keys")).toBe(true);
    });

    it("allows wildcard endpoints for any authenticated role", () => {
      expect(hasApiPermission("author", "auth")).toBe(true);
      expect(hasApiPermission("viewer", "events")).toBe(true);
      expect(hasApiPermission(["guest"], "testing")).toBe(true);
    });

    it("allows authorized roles for multi-role endpoints", () => {
      expect(hasApiPermission("editor", "collections")).toBe(true);
      expect(hasApiPermission("editor", "user")).toBe(true);
      expect(hasApiPermission(["editor"], "media")).toBe(true);
      expect(hasApiPermission("guest", "system-virtual-folder")).toBe(true);
      expect(hasApiPermission("reviewer", "system-virtual-folder")).toBe(true);
    });

    it("denies access when user role is not permitted", () => {
      expect(hasApiPermission("author", "collections")).toBe(false);
      expect(hasApiPermission("editor", "config")).toBe(false);
      expect(hasApiPermission("editor", "api-keys")).toBe(false);
      expect(hasApiPermission(["viewer", "guest"], "user")).toBe(false);
    });

    it("resolves nested endpoints with wildcards and specific roles", () => {
      expect(hasApiPermission("guest", "system/health")).toBe(true);
      expect(hasApiPermission("viewer", "settings/public")).toBe(true);
      expect(hasApiPermission("editor", "system")).toBe(true);
      expect(hasApiPermission("editor", "system/license-status")).toBe(true);
      expect(hasApiPermission("reviewer", "system/license-status")).toBe(true);
    });

    it("allows any authenticated role on self-service user sub-routes while denying directory writes to reviewers", () => {
      for (const subPath of [
        "user/me",
        "user/update-user-attributes",
        "user/save-avatar",
        "user/delete-avatar",
        "user/verify-password",
        "user/sessions",
        "user/sessions/sess-123",
        "user/2fa",
      ]) {
        expect(hasApiPermission("reviewer", subPath), subPath).toBe(true);
        expect(hasApiPermission("editor", subPath), subPath).toBe(true);
      }
      expect(hasApiPermission("reviewer", "user")).toBe(false);
      expect(hasApiPermission("reviewer", "user/create-user")).toBe(false);
      expect(hasApiPermission("reviewer", "user/batch")).toBe(false);
      expect(hasApiPermission("reviewer", "user/update-roles")).toBe(false);
    });

    it("fails closed (denies access) for undefined/unknown endpoints", () => {
      expect(hasApiPermission("editor", "completely-unknown-route")).toBe(false);
      expect(hasApiPermission("author", "non-existent")).toBe(false);
      expect(hasApiPermission([], "collections")).toBe(false);
    });
  });
});

describe("role-resolution-jit", () => {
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
});
