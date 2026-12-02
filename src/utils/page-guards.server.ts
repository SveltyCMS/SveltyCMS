/**
 * @file src/utils/page-guards.server.ts
 * @description Thin page-level guards that assume hooks already authenticated the request.
 *
 * `handleAuthentication` + `handleAuthorization` run before every `(app)` route.
 * Page loaders and actions should use these helpers for **resource permissions only**,
 * not session validation or login redirects.
 *
 * ### Features:
 * - getAuthenticatedUser — fail-closed 401 if hooks did not populate user
 * - requirePagePermission — RBAC check against locals.roles
 */

import type { User } from "@src/databases/auth/types";
import type { Role } from "@src/databases/auth/types";
import { isAdmin } from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { logger } from "@utils/logger";
import { error, redirect } from "@sveltejs/kit";

/**
 * Returns the authenticated user from hook-populated locals.
 * Redirects to /login if the session has expired or is missing,
 * optionally preserving the original URL so the user returns after signing in.
 */
export function getAuthenticatedUser(locals: App.Locals, returnUrl?: string): User {
  const user = locals.user;
  if (!user) {
    const loginUrl = returnUrl ? `/login?redirect=${encodeURIComponent(returnUrl)}` : "/login";
    throw redirect(302, loginUrl);
  }
  return user;
}

/**
 * Narrows the tenant-wide role table in `locals.roles` to the roles the caller
 * actually holds.
 *
 * `handleAuthorization` fills `locals.roles` with EVERY role of the tenant (the
 * access-management matrix renders from that table). Evaluating a page gate
 * against the whole table let a user pass through a role they do not hold, so
 * only the caller's own role ids/names are candidates here.
 */
export function getCallerRoles(user: User, roles: Role[]): Role[] {
  const withRoles = user as User & { roles?: Array<{ _id?: unknown; name?: unknown }> };
  const ids = new Set<string>();
  for (const roleId of Array.isArray(user.roleIds) ? user.roleIds : []) {
    ids.add(String(roleId));
  }
  for (const held of Array.isArray(withRoles.roles) ? withRoles.roles : []) {
    if (held?._id !== undefined) ids.add(String(held._id));
  }
  const names = new Set<string>();
  const primary = typeof user.role === "string" ? user.role.trim().toLowerCase() : "";
  if (primary) names.add(primary);

  return roles.filter((role) => {
    const roleId = role?._id !== undefined ? String(role._id) : "";
    if (roleId !== "" && ids.has(roleId)) return true;
    const name = typeof role?.name === "string" ? role.name.trim().toLowerCase() : "";
    if (name !== "" && names.has(name)) return true;
    // Seed/test fixtures sometimes carry only the id; `user.role` may store it.
    return roleId !== "" && names.has(roleId.toLowerCase());
  });
}

/**
 * Checks whether the caller's OWN roles grant `permission` (e.g. `media:read`).
 *
 * Grants are evaluated per role through `hasPermissionWithRoles`, so aliases,
 * admin roles, user-level overrides and the 64-bit mask keep working. The
 * per-role loop is required because the bitmask helper keys on the user's
 * primary role: a user holding two roles must be granted by either one.
 */
export function hasPagePermission(
  locals: App.Locals,
  permission: string,
  roles: Role[] = locals.roles ?? [],
): boolean {
  if (locals.isAdmin) return true;
  const user = locals.user;
  if (!user) return false;
  const callerRoles = getCallerRoles(user, roles ?? []);
  if (callerRoles.length === 0) return false;
  if (hasPermissionWithRoles(user, permission, callerRoles)) return true;
  const primary = String(user.role ?? "");
  return callerRoles.some((role) => {
    const roleId = String(role._id ?? "");
    if (roleId === "" || roleId === primary) return false;
    return hasPermissionWithRoles({ ...user, role: roleId }, permission, [role]);
  });
}

/**
 * Throws 403 unless the user has the given permission.
 */
export function requirePagePermission(
  locals: App.Locals,
  permission: string,
  message = "Insufficient permissions",
): void {
  getAuthenticatedUser(locals);
  if (!hasPagePermission(locals, permission)) {
    throw error(403, message);
  }
}

/**
 * Ensures an authenticated admin user for `(app)` page loaders.
 * Redirects unauthenticated visitors via `getAuthenticatedUser`, logs denials,
 * and throws HTTP 403 for non-admin sessions.
 */
export function requireAdminPage(
  locals: App.Locals,
  area = "this area",
  message = "Admin privileges required",
): User {
  const user = getAuthenticatedUser(locals);
  if (locals.isAdmin !== true && !isAdmin(user)) {
    logger.warn(`User ${user._id} denied access to ${area} (admin only)`);
    throw error(403, message);
  }
  return user;
}
