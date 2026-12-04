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
import {
  getCallerRoles,
  hasAnyRolePermission,
  resolveCallerRoles,
} from "@src/databases/auth/permissions";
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
 * Checks whether the caller's OWN roles grant `permission` (e.g. `media:read`).
 * Reuses `locals.callerRoles` when memoized by `handleAuthorization` and falls back
 * to `getCallerRoles` when an explicit override catalog or synthetic `locals` is passed.
 */
export function hasPagePermission(locals: App.Locals, permission: string, roles?: Role[]): boolean {
  if (locals.isAdmin) return true;
  const user = locals.user;
  if (!user) return false;
  const callerRoles =
    roles === undefined || roles === locals.roles
      ? resolveCallerRoles(locals)
      : getCallerRoles(user, roles ?? []);
  return callerRoles.length > 0 && hasAnyRolePermission(user, permission, callerRoles);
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
