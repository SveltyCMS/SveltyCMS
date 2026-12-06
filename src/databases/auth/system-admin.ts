/**
 * @file src/databases/auth/system-admin.ts
 * @description Single decision point for master (system) administrator authority.
 *
 * ## The rule
 * A principal is a master administrator only when ALL of the following hold:
 * 1. the server-owned `isAdmin` flag on the user row is true;
 * 2. the user has no tenant binding (`tenantId` null/empty — the tenant is
 *    written by the server and is on the client-write denylist);
 * 3. the user's `role`/`roleIds` reference an installed role ROW that is global
 *    (`tenantId` null) and `isAdmin: true` — matched on the row `_id`, never on
 *    a display name or an arbitrary role string.
 *
 * Missing user, missing role set, or a role id that resolves to nothing means
 * NO cross-tenant authority (fail closed). This is the only place the decision
 * is made: the REST dispatcher, the GraphQL tenant resolver, the system handler
 * guards and the user/role write paths all call this module, so the two
 * transports cannot drift into separate implementations.
 *
 * ## Why the role row is required
 * `role` is a client-writable user field. Treating the literal string
 * `"super-admin"` as authority was the escalation: a tenant administrator could
 * write it through the user create/update APIs. The role row itself is
 * server-owned (only administrators manage the role catalog), so authority is
 * derived from the row's `isAdmin` + scope, not from the string.
 */

import type { DatabaseId } from "@src/content/types";
import { logger } from "@utils/logger";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { isTenantScoped } from "./constants";
import type { Role } from "./types";

/** Why a principal is, or is not, a master administrator. */
export type SystemAdminReason =
  | "master"
  | "no-user"
  | "tenant-bound"
  | "not-admin-flag"
  | "roles-unavailable"
  | "role-unresolved"
  | "role-not-global-admin";

export interface SystemAdminDecision {
  isSystemAdmin: boolean;
  reason: SystemAdminReason;
}

/** Printable reason, for audit details and test failures. */
function decision(isSystemAdmin: boolean, reason: SystemAdminReason): SystemAdminDecision {
  return { isSystemAdmin, reason };
}

/**
 * Role ids/names that may only be minted at global scope. A tenant-scoped copy
 * shadows a global role (Mongo upserts by `_id` + tenantId) and turns a
 * client-writable string into something role resolution appears to recognise.
 * Matching is trimmed + case-insensitive.
 */
export const RESERVED_ROLE_IDENTIFIERS = [
  "admin",
  "super-admin",
  "owner",
  "system",
  "master",
] as const;

/**
 * Reserved markers that are never legitimate user-assignment targets. `admin`
 * is deliberately absent: it is the bootstrap role and remains the way a tenant
 * administrator delegates admin power INSIDE its tenant (the tenant binding is
 * what keeps that from becoming global).
 */
export const MASTER_ONLY_ROLE_IDENTIFIERS = ["super-admin", "owner", "system", "master"] as const;

const RESERVED_ROLE_SET = new Set<string>(RESERVED_ROLE_IDENTIFIERS);
const MASTER_ONLY_ROLE_SET = new Set<string>(MASTER_ONLY_ROLE_IDENTIFIERS);

function roleIdentifierMatches(set: Set<string>, value: unknown): boolean {
  if (typeof value === "string") return set.has(value.trim().toLowerCase());
  if (value && typeof value === "object") {
    const role = value as { _id?: unknown; name?: unknown };
    return roleIdentifierMatches(set, role._id) || roleIdentifierMatches(set, role.name);
  }
  return false;
}

/** True when a role value (string id/name or `{ _id, name }`) is reserved. */
export function isReservedRoleIdentifier(value: unknown): boolean {
  return roleIdentifierMatches(RESERVED_ROLE_SET, value);
}

/** True when a role value is a master-only marker (never assignable by tenants). */
export function isMasterOnlyRoleIdentifier(value: unknown): boolean {
  return roleIdentifierMatches(MASTER_ONLY_ROLE_SET, value);
}

function flagIsTrue(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

/**
 * Global-scope test for a stored role row.
 *
 * SQL adapters persist a system row with tenantId null/absent; the MongoDB
 * adapter stores the same row under the "global" sentinel (see its safeQuery
 * filtering). Both mean the same scope, and a row stored under one convention
 * must not stop being a global admin row when the platform changes.
 */
function isGlobalTenantValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  const normalized = String(value).trim().toLowerCase();
  return normalized === "" || normalized === "global";
}

function roleIsGlobal(role: Role): boolean {
  return isGlobalTenantValue((role as { tenantId?: unknown }).tenantId);
}

/**
 * Evaluates master authority. Pure — no I/O — so every transport and every
 * write path can share exactly one interpretation.
 */
export function evaluateSystemAdmin(
  user:
    | { isAdmin?: unknown; role?: unknown; roleIds?: unknown; tenantId?: unknown }
    | null
    | undefined,
  roles: readonly Role[] | null | undefined,
): SystemAdminDecision {
  if (!user) return decision(false, "no-user");
  // A tenant binding is server-owned and cannot be cleared by a client patch:
  // a tenant principal is never a master, whatever its role string claims.
  if (isTenantScoped(user)) return decision(false, "tenant-bound");
  if (!flagIsTrue(user.isAdmin)) return decision(false, "not-admin-flag");
  if (!Array.isArray(roles) || roles.length === 0) return decision(false, "roles-unavailable");

  const referencedIds = [user.role, ...(Array.isArray(user.roleIds) ? user.roleIds : [])]
    .filter((id) => id !== undefined && id !== null && String(id).trim() !== "")
    .map((id) => String(id));

  let matchedAnyRole = false;
  for (const role of roles) {
    if (!referencedIds.some((id) => String(role._id) === id)) continue;
    matchedAnyRole = true;
    if (roleIsGlobal(role) && flagIsTrue((role as { isAdmin?: unknown }).isAdmin)) {
      return decision(true, "master");
    }
  }

  return decision(false, matchedAnyRole ? "role-not-global-admin" : "role-unresolved");
}

/** Convenience wrapper for call sites that only need the boolean. */
export function isSystemAdmin(
  user:
    | { isAdmin?: unknown; role?: unknown; roleIds?: unknown; tenantId?: unknown }
    | null
    | undefined,
  roles: readonly Role[] | null | undefined,
): boolean {
  return evaluateSystemAdmin(user, roles).isSystemAdmin;
}

/**
 * Role-row lookup for the per-tenant administrator flag.
 *
 * Resolves each assigned role reference against the installed role catalog and
 * returns true only when a matched ROW carries `isAdmin: true` and is visible to
 * the user's scope: a global row (tenantId null) or a row of the same tenant.
 * An id/name that resolves to nothing grants nothing — no role, no authority.
 */
export function roleRowsGrantAdmin(
  roleRefs: readonly unknown[],
  roles: readonly Role[] | null | undefined,
  tenantId?: string | null,
): boolean {
  if (!Array.isArray(roles) || roles.length === 0) return false;
  const scope = tenantId === undefined || tenantId === null ? null : String(tenantId);
  const wanted = roleRefs
    .filter((ref) => ref !== undefined && ref !== null && String(ref).trim() !== "")
    .map((ref) => String(ref));
  if (wanted.length === 0) return false;

  for (const role of roles) {
    const matches = wanted.some(
      (ref) => String(role._id) === ref || String((role as { name?: unknown }).name ?? "") === ref,
    );
    if (!matches) continue;
    if (!flagIsTrue((role as { isAdmin?: unknown }).isAdmin)) continue;
    const roleTenant = (role as { tenantId?: unknown }).tenantId;
    const roleScope = isGlobalTenantValue(roleTenant) ? null : String(roleTenant);
    if (roleScope === null || roleScope === scope) return true;
  }
  return false;
}

export interface SystemAdminAuditInput {
  /** `override` = cross-tenant action, `grant` = granting/reserving master authority. */
  action: "cross_tenant_access" | "grant_system_authority";
  result: "success" | "failure" | "partial";
  actor: { _id?: unknown; email?: unknown; role?: unknown; tenantId?: unknown } | null | undefined;
  /** Tenant the action targeted (the tenant being read/written, or role scope). */
  targetTenantId?: string | null;
  /** Request path / operation label. */
  path: string;
  details?: Record<string, unknown>;
}

/**
 * Writes the audit row required for every cross-tenant action and every attempt
 * to grant system authority. Never throws: the authorization decision must not
 * depend on the audit sink being available, but a failure is logged loudly.
 */
export async function recordSystemAdminAudit(input: SystemAdminAuditInput): Promise<void> {
  const eventType =
    input.action === "cross_tenant_access"
      ? AuditEventType.SYSTEM_ADMIN_OVERRIDE
      : AuditEventType.SYSTEM_ADMIN_GRANT;
  const actor = input.actor ?? null;
  try {
    await auditLogService.log(
      input.action === "cross_tenant_access"
        ? "Cross-tenant access"
        : "System administrator authority granted",
      {
        id: (actor?._id as DatabaseId | undefined) ?? null,
        email: typeof actor?.email === "string" ? actor.email : "unknown",
        role: typeof actor?.role === "string" ? actor.role : undefined,
      },
      { type: "tenant", id: (input.targetTenantId as DatabaseId | undefined) ?? null },
      eventType,
      "high",
      {
        actorTenantId: actor?.tenantId ?? null,
        targetTenantId: input.targetTenantId ?? null,
        path: input.path,
        result: input.result,
        ...input.details,
      },
      (input.targetTenantId as DatabaseId | undefined) ?? null,
      input.result,
    );
  } catch (err) {
    logger.error("[Auth] Failed to write system-admin audit event", {
      action: input.action,
      path: input.path,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
