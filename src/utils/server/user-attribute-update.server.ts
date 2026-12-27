/**
 * @file src/utils/server/user-attribute-update.server.ts
 * @description Privilege-safe user attribute patch used by the API handler and remotes.
 */

import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import {
  hasCredentialChangeFields,
  hasPrivilegedUserFields,
  isAdminCaller,
  PRIVILEGED_USER_FIELDS,
  sanitizeClientUserAttributePatch,
} from "@utils/security/user-attribute-policy";
import { verifyPassword } from "@src/databases/auth";
import {
  evaluateSystemAdmin,
  isMasterOnlyRoleIdentifier,
  recordSystemAdminAudit,
} from "@src/databases/auth/system-admin";
import { sanitizeUserForClient } from "@src/databases/auth/session-user";
import { verifyReauthToken, verifyUserReauthToken } from "@utils/server/session-reauth.server";
import { AppError, raise, rethrow } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { invalidateSessionCache, primeSessionMemoryCache } from "@src/databases/auth/session-cache";
import { readSessionCookie } from "@utils/security/session-cookie";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { lazyModule } from "@utils/lazy-module";

const loadHandleTurboGetModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/turbo-auth-cache"),
);

const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);

const loadLayoutCachesModule = /* @__PURE__ */ lazyModule(
  () => import("@utils/server/layout-caches.server"),
);

/** Normalize a user's tenant ownership for comparison (null/empty → no tenant). */
function tenantIdOf(user: unknown): string | null {
  const raw = (user as { tenantId?: unknown } | null)?.tenantId;
  if (raw === undefined || raw === null || raw === "") return null;
  return String(raw);
}

/** Extract a User from either `{ data }` adapter results or direct user objects. */
function extractUserRecord(res: unknown): User | null {
  if (!res || typeof res !== "object") return null;
  if ("data" in res) {
    return ((res as { data?: User | null }).data ?? null) as User | null;
  }
  if ("success" in res) {
    return null;
  }
  return res as User;
}

/**
 * Record a blocked privilege-escalation attempt.
 *
 * Only field names are logged — never the submitted values (a rejected
 * `role` payload can still reveal intended targets). A failed audit write is
 * loud but does not turn the already-correct 403/partial success into a 500.
 */
async function recordPrivilegeEscalation(
  event: RequestEvent,
  actor: { id?: DatabaseId | null; email?: string; role?: string },
  targetId: string,
  strippedFields: string[],
  tenantId?: DatabaseId,
): Promise<void> {
  try {
    await auditLogService.log(
      "Privilege escalation attempt blocked",
      {
        id: actor.id ?? null,
        email: actor.email ?? "unknown",
        role: actor.role,
        ip: event.getClientAddress?.(),
      },
      { type: "user", id: targetId as DatabaseId },
      AuditEventType.PRIVILEGE_ESCALATION,
      "high",
      { strippedFields },
      tenantId ?? null,
      "failure",
    );
  } catch (err) {
    logger.error("[Auth] Failed to write PRIVILEGE_ESCALATION audit event", {
      targetId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * True when a role row carries administrator authority.
 *
 * `isAdmin()` cannot be used on a Role: it reads `role.isAdmin` / `user.role`,
 * while a role row keeps its display name on `name`.
 */
function roleGrantsAdmin(role: Role | null | undefined): boolean {
  // The role ROW is the authority. A role whose display name is "admin" but
  // whose row does not carry `isAdmin` grants nothing (fail closed).
  return role?.isAdmin === true;
}

/**
 * Installed role rows for the tenant: the request-hydrated set first, then the
 * adapter — never the request body. A user-update without a role set cannot be
 * validated, and an unvalidated role write is exactly the P6 defect.
 */
async function loadTenantRoles(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
): Promise<Role[]> {
  const hydrated = (event.locals as { roles?: Role[] } | undefined)?.roles;
  if (Array.isArray(hydrated) && hydrated.length > 0) return hydrated;
  try {
    const roles = await cms.db.auth.getAllRoles({ tenantId });
    return Array.isArray(roles) ? roles : [];
  } catch (err) {
    logger.debug("[Auth] Role set lookup failed during user update", err);
    return [];
  }
}

/** Strict role lookup by id or display name — unknown values never match. */
function matchRole(roles: readonly Role[], value: unknown): Role | null {
  if (typeof value !== "string") return null;
  const needle = value.trim().toLowerCase();
  if (!needle) return null;
  for (const role of roles) {
    if (
      String(role?._id ?? "")
        .trim()
        .toLowerCase() === needle
    )
      return role;
    if (
      String(role?.name ?? "")
        .trim()
        .toLowerCase() === needle
    )
      return role;
  }
  return null;
}

/**
 * Validate a client-supplied role assignment and recompute the denormalised
 * `isAdmin` flag (P3/P6).
 *
 * - An id/name that matches no installed role of this tenant is rejected with
 *   `400 UNKNOWN_ROLE` instead of being persisted verbatim.
 * - The stored `isAdmin` flag is derived from the assigned role rows. It used to
 *   be evaluated once at sign-in (and echoed from the session snapshot), so a
 *   demoted administrator kept admin authority for the rest of the token's life.
 * - `roleIds` is kept in step with `role`: the relational mapper prefers
 *   `roleIds[0]` as the active role, and a stale `["admin"]` entry would
 *   otherwise outvote the demotion.
 * - RULE: master-only role markers (`super-admin`, `owner`, `system`, `master`)
 *   may only be assigned by a principal the shared decision point accepts as a
 *   master administrator. `role` is a client-writable field; a tenant admin
 *   must not be able to promote anyone — including themselves — into a marker
 *   the tenant override used to trust.
 */
async function reconcileRoleAssignment(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  targetId: string,
  updates: Record<string, unknown>,
): Promise<void> {
  const roleValue = updates.role;
  const roleIdsValue = updates.roleIds;
  const hasRoleValue = typeof roleValue === "string" && roleValue.trim().length > 0;
  const hasRoleIds = Array.isArray(roleIdsValue);
  if (!hasRoleValue && !hasRoleIds) return;

  const roles = await loadTenantRoles(event, cms, tenantId);
  const requested: unknown[] = [];
  if (hasRoleValue) requested.push(roleValue);
  if (hasRoleIds) {
    for (const id of roleIdsValue as unknown[]) requested.push(id);
  }

  const resolved: Role[] = [];
  for (const candidate of requested) {
    const role = matchRole(roles, candidate);
    if (!role) {
      const label = typeof candidate === "string" ? candidate : String(candidate);
      raise(400, `Unknown role: ${label}`, "UNKNOWN_ROLE");
    }
    if (!resolved.some((entry) => String(entry._id) === String(role._id))) {
      resolved.push(role);
    }
  }
  if (resolved.length === 0) {
    raise(400, "At least one valid role id is required", "UNKNOWN_ROLE");
  }

  // RULE: granting master authority is decided by the same server-owned claim
  // as the tenant override (evaluateSystemAdmin). The check runs on the
  // *resolved* rows, so a client cannot dodge it by sending a display name
  // instead of an id. A tenant admin keeps full power over tenant-scoped roles.
  const assignmentDecision = evaluateSystemAdmin(event.locals.user, roles);
  const masterOnlyRoles = resolved.filter((role) => isMasterOnlyRoleIdentifier(role));
  if (!assignmentDecision.isSystemAdmin && masterOnlyRoles.length > 0) {
    logger.warn(
      `[Auth] Blocked master-role assignment (user=${event.locals.user?._id}, roles=${masterOnlyRoles
        .map((role) => role._id)
        .join(",")})`,
    );
    await recordSystemAdminAudit({
      action: "grant_system_authority",
      result: "failure",
      actor: event.locals.user,
      targetTenantId: tenantId,
      path: event.url.pathname,
      details: {
        operation: "update_user_role",
        targetUserId: targetId,
        reason: assignmentDecision.reason,
        requestedRoles: masterOnlyRoles.map((role) => String(role._id)),
      },
    });
    raise(
      403,
      "Only a master administrator can grant system administrator authority",
      "FORBIDDEN_SYSTEM_ROLE",
    );
  }
  if (assignmentDecision.isSystemAdmin && masterOnlyRoles.length > 0) {
    await recordSystemAdminAudit({
      action: "grant_system_authority",
      result: "success",
      actor: event.locals.user,
      targetTenantId: tenantId,
      path: event.url.pathname,
      details: {
        operation: "update_user_role",
        targetUserId: targetId,
        grantedRoles: masterOnlyRoles.map((role) => String(role._id)),
      },
    });
  }

  const primary = resolved[0];
  updates.role = String(primary._id);
  updates.roleIds = resolved.map((role) => String(role._id));
  updates.isAdmin = resolved.some(roleGrantsAdmin);
}

export async function applyUserAttributeUpdate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  body: Record<string, unknown>,
): Promise<unknown> {
  const caller = event.locals.user;
  if (!caller?._id) throw new AppError("Unauthorized", 401);

  const { user_id, newUserData, ...directUpdates } = body;
  const targetId = !user_id || user_id === "self" ? caller._id : user_id;
  if (!targetId) throw new AppError("User ID is required", 400);
  const targetIdStr = String(targetId);
  const callerIdStr = String(caller._id);

  const isSelf = targetIdStr === callerIdStr;
  const isAdmin = isAdminCaller(caller);
  const roles = (event.locals.roles ?? []) as Parameters<typeof hasPermissionWithRoles>[2];
  const canManageUsers = isAdmin || hasPermissionWithRoles(caller as User, "user:write", roles);
  if (!isSelf && !canManageUsers) {
    throw new AppError("Forbidden: cannot update another user", 403, "FORBIDDEN");
  }

  const merged: Record<string, unknown> =
    newUserData && typeof newUserData === "object"
      ? { ...directUpdates, ...(newUserData as Record<string, unknown>) }
      : { ...directUpdates };

  // Non-admin user:write holders may never reset another user's credentials or
  // touch an administrator account (prevents role-denylist bypass via password reset).
  if (!isSelf && !isAdmin) {
    if (hasCredentialChangeFields(merged)) {
      raise(
        403,
        "Admin privileges required to change another user's email or password",
        "FORBIDDEN_CREDENTIAL_RESET",
      );
    }
    try {
      const targetLookupOpts = tenantId ? { tenantId } : withSystemScope("auth-bootstrap");
      const targetRes = await cms.auth.getUserById(targetIdStr, targetLookupOpts as never);
      const targetUser = extractUserRecord(targetRes);
      if (targetUser && isAdminCaller(targetUser as { isAdmin?: boolean; role?: string })) {
        raise(403, "Forbidden: cannot modify an administrator account", "FORBIDDEN_TARGET_RANK");
      }
    } catch (err) {
      rethrow(err);
      if (err instanceof AppError && err.status === 403) throw err;
    }
  }

  if (hasPrivilegedUserFields(merged) && !isAdmin) {
    const strippedFields = PRIVILEGED_USER_FIELDS.filter((field) => Object.hasOwn(merged, field));
    logger.warn(
      `[Auth] Stripped privileged fields from update-user-attributes (user=${caller._id})`,
    );
    await recordPrivilegeEscalation(
      event,
      { id: caller._id, email: caller.email, role: caller.role },
      targetIdStr,
      strippedFields,
      tenantId,
    );
  }

  const updates = sanitizeClientUserAttributePatch(merged, { isAdmin });

  // Only an admin can reach a role/isAdmin write here (the denylist stripped it
  // for everyone else). Validate the assignment against this tenant's roles and
  // recompute `isAdmin` before the row — and every session snapshot — is written.
  // A tenant admin may pick tenant roles, never a master-only marker; the
  // decision is delegated to the shared system-admin module.
  if (isAdmin) {
    await reconcileRoleAssignment(event, cms, tenantId, targetIdStr, updates);
  }

  // A real password change invalidates every trusted 2FA device: a browser
  // remembered under the old credential must not keep skipping TOTP. Profile
  // saves without a password field leave the trusted list untouched.
  if (typeof updates.password === "string" && updates.password.trim().length > 0) {
    updates.twoFactorTrustedDevices = [];
  }

  // H1: a self-service change of email or password must prove the current
  // password for THIS request, either via x-reauth-token (5 min TTL) or
  // server-side verification of currentPassword against the stored hash.
  const isPasswordUpdating =
    "password" in merged &&
    merged.password !== undefined &&
    String(merged.password).trim().length > 0;
  const callerEmail = typeof caller.email === "string" ? caller.email.trim().toLowerCase() : "";
  const isEmailUpdating =
    "email" in merged &&
    merged.email !== undefined &&
    String(merged.email).trim().toLowerCase() !== callerEmail;

  if (isSelf && (isPasswordUpdating || isEmailUpdating)) {
    const sessionCandidates = [
      String((event.locals.session_id as DatabaseId | undefined) ?? ""),
      String(readSessionCookie(event.cookies, event.url.protocol === "https:") ?? ""),
    ].filter((id) => id.length > 0);
    const proof = event.request.headers.get("x-reauth-token");
    let proven =
      sessionCandidates.some((id) => verifyReauthToken(proof, callerIdStr, id)) ||
      verifyUserReauthToken(proof, callerIdStr);

    if (
      !proven &&
      typeof merged.currentPassword === "string" &&
      merged.currentPassword.length > 0
    ) {
      try {
        const freshOpts = tenantId ? { tenantId } : withSystemScope("auth-bootstrap");
        const freshRes = await cms.auth.getUserById(callerIdStr, freshOpts as never);
        const freshUser = extractUserRecord(freshRes);
        if (freshUser?.password) {
          proven = Boolean(await verifyPassword(freshUser.password, merged.currentPassword));
        }
      } catch {
        proven = false;
      }
    }

    if (!proven) {
      raise(403, "Re-authentication required to change email or password", "REAUTH_REQUIRED");
    }
  }
  if (Object.keys(updates).length === 0) {
    throw new AppError("At least one user attribute is required", 400);
  }

  const updateOpts: {
    tenantId?: DatabaseId;
    systemScope?: ReturnType<typeof withSystemScope>["systemScope"];
    allowPrivilegeEscalation?: boolean;
  } = {};
  if (isAdmin) updateOpts.allowPrivilegeEscalation = true;
  if (tenantId) {
    updateOpts.tenantId = tenantId;
  } else {
    // Single-tenant / legacy profile route without a tenant context — branded
    // system scope (auth-bootstrap) instead of the deprecated bypass boolean
    // the tenant isolation gate (lint:tenant) rejects.
    updateOpts.systemScope = withSystemScope("auth-bootstrap").systemScope;
  }

  let resolvedId = targetIdStr;
  let result = await cms.auth.updateUserAttributes(resolvedId, updates, updateOpts);

  if (
    !result.success &&
    /not found/i.test(String(result.message || "")) &&
    event.locals.user?.email
  ) {
    try {
      const email = String(event.locals.user.email);

      // Resolve the legacy "stale session id after re-seed" case inside the
      // ambient tenant only. Never let the fallback cross a tenant boundary.
      const byEmail = await cms.auth.getUserByEmail(email, { tenantId } as never);
      const emailUser = byEmail?.success && byEmail.data ? byEmail.data : null;

      if (emailUser) {
        const ownerTenant = tenantIdOf(emailUser);
        if (tenantId && ownerTenant !== String(tenantId)) {
          raise(409, "Email is already in use in another tenant", "EMAIL_IN_USE");
        }
        const emailId = (emailUser as { _id?: DatabaseId })._id;
        if (emailId && String(emailId) !== resolvedId) {
          resolvedId = String(emailId);
          result = await cms.auth.updateUserAttributes(resolvedId, updates, {
            tenantId,
            ...(isAdmin ? { allowPrivilegeEscalation: true } : {}),
          } as never);
        }
      } else if (tenantId) {
        // The adapter scoped the lookup correctly and found no user. Check
        // whether the same email is owned by another tenant: if so this is a
        // cross-tenant conflict, not a resolvable fallback — reject and never
        // touch the foreign record.
        const foreign = await cms.auth.getUserByEmail(String(email), {
          ...withSystemScope("auth-bootstrap"),
        } as never);
        const foreignUser = foreign?.success && foreign.data ? foreign.data : null;
        const foreignTenant = foreignUser ? tenantIdOf(foreignUser) : null;
        if (foreignUser && foreignTenant !== String(tenantId)) {
          raise(409, "Email is already in use in another tenant", "EMAIL_IN_USE");
        }
      }
    } catch (err) {
      rethrow(err);
      // Preserve intentional 409s; lookup failures keep the original result.
      if (err instanceof AppError) throw err;
      logger.debug("[Auth] Email fallback lookup failed", err);
    }
  }

  if (!result.success) throw new AppError(result.message || "Update failed", 400);

  try {
    const { invalidateLayoutUserCache } = await loadLayoutCachesModule();
    await invalidateLayoutUserCache(resolvedId, tenantId as string | undefined);
  } catch {
    /* server cache helper unavailable */
  }

  try {
    const { invalidateTurboAuthForUser } = await loadHandleTurboGetModule();
    invalidateTurboAuthForUser(resolvedId);
  } catch {
    /* turbo auth cache helper unavailable */
  }

  const currentSessionId =
    (event.locals.session_id as DatabaseId | undefined) ??
    readSessionCookie(event.cookies, event.url.protocol === "https:");
  if (targetIdStr === callerIdStr && currentSessionId && result.data) {
    primeSessionMemoryCache(
      currentSessionId,
      result.data as User,
      tenantId as DatabaseId | null | undefined,
      event.locals.sessionAmr,
      event.locals.mfaVerifiedAt,
      event.locals.roles,
    );
    try {
      const { cacheService } = await loadCacheServiceModule();
      const cacheKey = tenantId
        ? `session:${tenantId}:${currentSessionId}`
        : `session:${currentSessionId}`;
      cacheService.delete(cacheKey, tenantId ?? undefined).catch(() => {});
    } catch {
      /* memory-only is fine */
    }
  }

  const hasPasswordField = "password" in updates || "password" in body;
  if (hasPasswordField || isEmailUpdating) {
    if (isSelf && currentSessionId) {
      // Self-service credential change: the caller just re-proved their password
      // for this request, so keep THIS session and revoke every other device.
      // `invalidateAllUserSessions` would also kill the caller's own session and
      // log them out mid-profile-edit.
      const sessionsResult = await cms.auth.getActiveSessions(targetIdStr, { tenantId });
      const otherSessions = (
        (sessionsResult as { data?: Array<{ _id?: string }> }).data || []
      ).filter((s) => s._id && String(s._id) !== String(currentSessionId));
      for (const s of otherSessions) {
        const otherSessionId = String(s._id);
        try {
          await cms.auth.logout(otherSessionId);
        } catch (err) {
          logger.debug("[Auth] Failed to revoke peer session after credential change", err);
        }
        invalidateSessionCache(otherSessionId, tenantId);
      }
    } else {
      // Admin-driven reset for another user, or a self-update with no resolvable
      // current session: revoke every session belonging to the target.
      await cms.auth.invalidateAllUserSessions(targetIdStr, { tenantId });
    }
  }

  return sanitizeUserForClient(result.data);
}

/**
 * Prevents non-admin callers (e.g. a role holding `user:write`) from deleting,
 * blocking, or unblocking administrator accounts via batch operations.
 */
export async function assertNonAdminTargetsForCaller(
  cms: LocalCMS,
  targetIds: readonly string[],
  tenantId: DatabaseId | undefined,
  caller: { isAdmin?: boolean; role?: string } | null | undefined,
): Promise<void> {
  if (isAdminCaller(caller)) return;
  const lookupOpts = tenantId ? { tenantId } : withSystemScope("auth-bootstrap");
  for (const id of targetIds) {
    try {
      const targetRes = await cms.auth.getUserById(id, lookupOpts as never);
      const targetUser = extractUserRecord(targetRes);
      if (targetUser && isAdminCaller(targetUser as { isAdmin?: boolean; role?: string })) {
        raise(403, "Forbidden: cannot modify an administrator account", "FORBIDDEN_TARGET_RANK");
      }
    } catch (err) {
      rethrow(err);
      if (err instanceof AppError && err.status === 403) throw err;
    }
  }
}
