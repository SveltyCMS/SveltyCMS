/**
 * @file src/databases/auth/defaultRoles.ts
 * @description Default roles for CMS initialization and fallback
 *
 * This module provides default roles that are:
 * - Seeded to database during setup wizard (see src/routes/setup/seed.ts)
 * - Used as fallback when database is unavailable (see hooks/handleAuthorization.ts)
 * - Following headless CMS best practices (admin, developer, editor)
 *
 * ### Architecture Notes
 * - Website tokens handle external API access (not user roles)
 * - Multi-tenant support: roles can have optional tenantId field
 * - Database-first: defaultRoles are reference data, DB is source of truth
 */

import { logger } from "@utils/logger";
import { getAllPermissions } from "./permissions";
import { DEFAULT_ROLE_GRANTS } from "./permission-catalog";
import type { Role } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/content/types";

/**
 * Default roles for headless CMS workflow
 * - Admin: Superuser with full system access
 * - Developer: Setup and development access (technical users)
 * - Editor: Data entry and content management (business users)
 *
 * Note: Admin role permissions will be populated with getAllPermissions()
 * when used. Other roles have explicitly defined permission sets.
 */
export const defaultRoles: Role[] = [
  {
    _id: "admin" as DatabaseId,
    name: "Administrator",
    description: "Superuser - Full system access to all features and settings",
    isAdmin: true,
    permissions: [], // Will be populated with all permissions
    icon: "material-symbols:verified-outline",
    color: "gradient-primary",
  },
  {
    _id: "developer" as DatabaseId,
    name: "Developer",
    description: "Technical users - Access to development tools, APIs, and system configuration",
    isAdmin: false,
    // Canonical grants live in `permission-catalog.ts`; aliases such as
    // collections:create/update resolve to the collections:write gate there.
    permissions: [...DEFAULT_ROLE_GRANTS.developer],
    icon: "material-symbols:code",
    color: "gradient-pink",
  },
  {
    _id: "editor" as DatabaseId,
    name: "Editor",
    description: "Content managers - Create and edit content, manage media and users",
    isAdmin: false,
    permissions: [...DEFAULT_ROLE_GRANTS.editor],
    icon: "material-symbols:edit",
    color: "gradient-tertiary",
  },
  {
    _id: "reviewer" as DatabaseId,
    name: "Reviewer",
    description:
      "Review seat - reads content and runs workflow steps (approve/reject) without editing rights",
    isAdmin: false,
    permissions: [...DEFAULT_ROLE_GRANTS.reviewer],
    icon: "material-symbols:fact-check",
    color: "gradient-amber",
  },
  {
    _id: "guest" as DatabaseId,
    name: "Guest",
    description:
      "Read-only visitor - Access to read public collections, media and query GraphQL APIs",
    isAdmin: false,
    permissions: [...DEFAULT_ROLE_GRANTS.guest],
    icon: "material-symbols:person-outline",
    color: "gradient-grey",
  },
];

/**
 * Get default roles with admin permissions populated
 * Call this function when you need roles with complete permission sets
 */
export function getDefaultRoles(): Role[] {
  const allPermissions = getAllPermissions();
  return defaultRoles.map((role) => ({
    ...role,
    permissions: role.isAdmin ? allPermissions.map((p) => p._id) : role.permissions,
  }));
}

// ---------------------------------------------------------------------------
// Role resolution (merged from role-resolution.ts)
// ---------------------------------------------------------------------------

export type RoleResolutionReason = "id" | "name" | "fallback" | "none";

export interface RoleResolution {
  /** The role to assign (its `_id`), or `null` when no assignable role exists. */
  roleId: string | null;
  /** Normalized name the caller asked for. */
  requested: string;
  reason: RoleResolutionReason;
}

function normalize(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** True when `userRole` (whatever the user row stores: id or display name) is this role. */
export function userRoleMatches(userRole: unknown, role: Role): boolean {
  const needle = normalize(userRole);
  if (!needle) return false;
  return needle === normalize(role._id) || needle === normalize(role.name);
}

/**
 * Roles that may receive a JIT-provisioned user when the requested one is
 * unknown. Deliberately NOT admin: an IdP claim typo must not mint an admin.
 */
const FALLBACK_ROLE_CANDIDATES = ["editor", "author", "user", "viewer"];

/**
 * Resolves `requested` against the installed role set.
 *
 * Returns `reason: "none"` only when the set is empty or every role is an admin
 * role — a broken installation the caller must surface, not paper over by
 * creating a user nobody can authorize.
 */
export function resolveExistingRole(
  requested: string | undefined | null,
  roles: Role[],
): RoleResolution {
  const wanted = normalize(requested);
  const usable = Array.isArray(roles) ? roles.filter((role) => role && role._id !== undefined) : [];

  if (wanted) {
    const byId = usable.find((role) => normalize(role._id) === wanted);
    if (byId) return { roleId: String(byId._id), requested: wanted, reason: "id" };
    const byName = usable.find((role) => normalize(role.name) === wanted);
    if (byName) return { roleId: String(byName._id), requested: wanted, reason: "name" };
  }

  const nonAdmin = usable.filter(
    (role) =>
      !role.isAdmin && normalize(role.name) !== "admin" && normalize(role.name) !== "super-admin",
  );
  for (const candidate of FALLBACK_ROLE_CANDIDATES) {
    const hit = nonAdmin.find(
      (role) => normalize(role._id) === candidate || normalize(role.name) === candidate,
    );
    if (hit) return { roleId: String(hit._id), requested: wanted, reason: "fallback" };
  }
  const first = nonAdmin[0];
  return first
    ? { roleId: String(first._id), requested: wanted, reason: "fallback" }
    : { roleId: null, requested: wanted, reason: "none" };
}

/**
 * Same as `resolveExistingRole`, but logs the fallback so the operator sees the
 * IdP/CMS role mismatch instead of discovering it through a support ticket.
 */
export function resolveExistingRoleWithWarning(
  requested: string | undefined | null,
  roles: Role[],
  context: string,
): RoleResolution {
  const resolution = resolveExistingRole(requested, roles);
  if (resolution.reason === "fallback") {
    logger.warn(
      `[authz] ${context}: role "${resolution.requested || "(none)"}" does not exist in this installation — provisioning into existing role "${resolution.roleId}" instead`,
    );
  } else if (resolution.reason === "none") {
    logger.error(
      `[authz] ${context}: role "${resolution.requested || "(none)"}" requested but no assignable role exists — the role table is empty or admin-only`,
    );
  }
  return resolution;
}
