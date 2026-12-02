/**
 * @file src/databases/auth/role-resolution.ts
 * @description Maps a requested role name onto a role that actually exists.
 *
 * External identity providers name roles in their own vocabulary ("user",
 * "staff", "Admins"). Assigning such a name verbatim to a provisioned user
 * produces a user whose role resolves to no permission bits at all — every
 * request answers 403 for the whole life of the account, with no error anywhere
 * to explain it. This module makes that impossible: a role is only assigned when
 * it exists, and an unknown name falls back to an explicit, existing default with
 * a warning instead of silently producing a zero mask.
 *
 * Features:
 * - Matches on `_id` first, then on `name`, both case-insensitive and trimmed
 * - `describeRoleResolution` reports WHY a role was chosen, so callers can warn
 * - Fallback order is explicit and never yields an admin role
 */

import { logger } from "@utils/logger";
import type { Role } from "./types";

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
