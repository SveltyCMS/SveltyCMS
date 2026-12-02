/**
 * @file src/databases/auth/session-permissions.ts
 * @description Keeps a live session's permission mask in step with the current
 * permission epoch.
 *
 * A session stores the mask resolved at login plus the epoch it was resolved at
 * (`permRev`). When a role or a permission changes, the epoch advances; the next
 * read of that session compares the two and, when they differ, re-resolves the
 * mask from the authoritative role rows and hands the fresh mask back. This is
 * what makes a revocation reach a session that was issued hours ago, without
 * logging the user out (the card's "403 within the documented window").
 *
 * Features:
 * - Re-resolve triggers on epoch mismatch AND on a session that carries no epoch
 *   (a session minted before this mechanism existed)
 * - Admins short-circuit to the admin mask — no DB read
 * - A failed role read returns NO mask (fail-closed on the fast lanes) and keeps
 *   the old epoch, so the next request retries instead of caching a wrong grant
 * - Never stamps an epoch older than the one the session already carries
 */

import { isAdmin } from "./constants";
import { ADMIN_PERM_MASK, computeUserPermMask, toPersistablePermMask } from "./permission-bitmask";
import { getPermissionEpoch } from "./permission-epoch.server";
import type { Role, User } from "./types";
import { logger } from "@utils/logger";

export interface SessionPermissionResolution {
  /** Mask to authorize with. `undefined` = unknown; consumers must fall back to a role lookup. */
  permMask?: bigint;
  /** Epoch this resolution is valid at — store it on the session. */
  permRev: number;
  /** True when the mask was recomputed (the caller should persist it). */
  refreshed: boolean;
}

/**
 * Returns the permission state a session should be authorized with right now.
 *
 * `loadRoles` must read the authoritative role rows (no request-scoped or
 * time-based cache): the whole point of the refresh is that a role write which
 * bumped the epoch is visible in this read.
 */
export async function resolveSessionPermissions(args: {
  user: User;
  permMask?: bigint;
  permRev?: number;
  loadRoles: () => Promise<Role[]>;
}): Promise<SessionPermissionResolution> {
  const epoch = await getPermissionEpoch();
  // A session must never move backwards: a worker whose distributed memo still
  // carries the previous value must not un-stamp a session another worker just
  // refreshed (that would flap between two epoch values on every request).
  const stampedRev = Math.max(epoch, args.permRev ?? 0);

  if (isAdmin(args.user)) {
    return {
      permMask: ADMIN_PERM_MASK,
      permRev: stampedRev,
      refreshed: args.permRev !== stampedRev,
    };
  }

  // Sessions minted before epoch stamping carry no `permRev`: refresh them once
  // rather than trusting a mask of unknown age for the rest of their lifetime.
  if (args.permRev !== undefined && args.permRev >= epoch) {
    return { permMask: args.permMask, permRev: args.permRev, refreshed: false };
  }

  try {
    const roles = await args.loadRoles();
    if (!Array.isArray(roles) || roles.length === 0) {
      // An empty role set is a broken installation, not "no permissions": never
      // persist a mask derived from it (that is how a user ends up with a
      // permanent 403), and never keep a mask the epoch says is outdated.
      logger.warn(
        `[authz] permission epoch ${epoch} advanced but the role set is empty — session mask not refreshed (user ${String(args.user._id ?? "unknown")})`,
      );
      return { permMask: undefined, permRev: args.permRev ?? 0, refreshed: false };
    }
    // A role that matches no installed role yields a zero mask — the exact state
    // that made every SSO-provisioned user 403 forever. Report "unknown", never
    // a resolved-looking zero, so the caller keeps the roles-based path.
    const userRole = String(args.user.role ?? "");
    const roleResolved =
      userRole !== "" &&
      roles.some((role) => {
        const roleId = String(role?._id ?? "");
        const roleName = String(role?.name ?? "").toLowerCase();
        return roleId === userRole || (roleName !== "" && roleName === userRole.toLowerCase());
      });
    if (!roleResolved) {
      logger.warn(
        `[authz] session role "${userRole}" matches no installed role — permission mask not refreshed (user ${String(args.user._id ?? "unknown")}, epoch ${epoch})`,
      );
      return { permMask: undefined, permRev: args.permRev ?? 0, refreshed: false };
    }
    const permMask = toPersistablePermMask(computeUserPermMask(args.user, roles));
    return { permMask, permRev: stampedRev, refreshed: true };
  } catch (error) {
    logger.warn(
      `[authz] permission refresh failed for session user ${String(args.user._id ?? "unknown")}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    // Fail closed: no mask means the fast lanes deny and the request falls back
    // to the roles-based path. Keep the old epoch so the next request retries.
    return { permMask: undefined, permRev: args.permRev ?? 0, refreshed: false };
  }
}
