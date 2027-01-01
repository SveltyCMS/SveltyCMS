/**
 * @file src/databases/auth/permissions.ts
 * @description Permission utilities and checking functions
 *
 * This file contains utility functions for permission checking and management
 * that work with the simplified authentication system.
 */

// System Logger
import { logger } from "@utils/logger";
import { corePermissions } from "./core-permission-definitions";
import { isCatalogPermissionId, resolvePermissionId } from "./permission-catalog";
import { permissionCache } from "@utils/security/permission-cache";
import { isAdmin } from "./constants";
import {
  getPermissionBit,
  getRolePermMask,
  computeUserPermMask,
  registerBitmaskPermission,
  invalidateRoleBitsetsGlobally,
} from "./permission-bitmask";
// Auth
import type { Permission, Role, User } from "./types";

export interface PermissionConfig {
  action: string;
  contextId: string;
  contextType: string;
  description: string;
  name: string;
}

// Action index maps action:type:contextId string to the Permission object
const permissionActionIndex = new Map<string, Permission>();

function indexPermission(permission: Permission) {
  const key = `${permission.action}:${permission.type}:${permission.contextId || ""}`;
  permissionActionIndex.set(key, permission);
}

// Permission registry for dynamic permissions
const permissionRegistry = new Map<string, Permission>();
let registryInitialized = false;

function ensureRegistryInitialized(): void {
  if (registryInitialized) return;
  if (!Array.isArray(corePermissions)) return;
  registryInitialized = true;
  corePermissions.forEach((permission) => {
    permissionRegistry.set(permission._id, permission);
    indexPermission(permission);
  });
}

// Register a new permission
export function registerPermission(permission: Permission): void {
  ensureRegistryInitialized();
  permissionRegistry.set(permission._id, permission);
  indexPermission(permission);
  registerBitmaskPermission(permission._id);
  permissionCache.invalidateAll();
  invalidateRoleBitsetsGlobally();
  logger.trace(`Permission registered: ${permission._id}`);
}

// Get all registered permissions
export function getAllPermissions(): Permission[] {
  ensureRegistryInitialized();
  return Array.from(permissionRegistry.values());
}

// Whether an id may be stored on a role.
//
// The catalog is the source of truth for built-in ids; `corePermissions` is a legacy
// table that trails it, so checking the registry alone rejected valid grants
// (`collections:read_drafts` is granted to the built-in Editor role and lives only in
// the catalog, which made /api/user/update-roles answer 400 for the whole payload).
// Dynamic/plugin permissions are still only known to the registry.
export function isAcceptablePermissionId(permissionId: string): boolean {
  ensureRegistryInitialized();
  return permissionRegistry.has(permissionId) || isCatalogPermissionId(permissionId);
}

// Get a permission by ID
export function getPermissionById(permissionId: string): Permission | undefined {
  ensureRegistryInitialized();
  return permissionRegistry.get(permissionId);
}

// The legacy Uint32Array role bitset (`getRoleBitset`) and its permission→bit-index
// maps were removed here: zero call sites, and a second permission encoding beside the
// 64-bit `permMask` (see permission-bitmask.ts) is a correctness hazard, not a fast
// path. Authorization reads `permMask` / `computeUserPermMask` only; the global role
// epoch in permission-bitmask.ts is what invalidates cached grants.

export function setRolePermissions(role: Role, permissions: string[]): Role {
  role.permissions = permissions;
  delete (role as any).__bitset;
  invalidateRoleBitsetsGlobally();
  return role;
}

const DEFAULT_ROLE_NAMES: Record<string, string> = {
  admin: "Administrator",
  developer: "Developer",
  editor: "Editor",
  author: "Author",
};

const _roleIdsArrayCache = new WeakMap<Role[], string[]>();

function getRoleIdsArray(roles: Role[]): string[] {
  if (roles.length === 0) return [];
  let cached = _roleIdsArrayCache.get(roles);
  if (!cached) {
    cached = roles.map((r) => (typeof r._id === "string" ? r._id : String(r._id)));
    _roleIdsArrayCache.set(roles, cached);
  }
  return cached;
}

// Check if a user has a specific permission (with roles parameter to avoid circular dependency)
// Supports multiple roles — grants access if ANY role has the permission.
export function hasPermissionWithRoles(
  user: User,
  permissionId: string,
  roles: Role[] = [],
): boolean {
  // ADMIN FAST-PATH: If the user object is already marked as admin, grant immediately.
  if (isAdmin(user)) {
    return true;
  }

  const safeRoles = roles || [];
  const userId = user._id ? (typeof user._id === "string" ? user._id : String(user._id)) : null;
  const tenantId = user.tenantId ? String(user.tenantId) : null;
  let roleIds: string[] | undefined;

  if (userId) {
    roleIds = getRoleIdsArray(safeRoles);
    const cached = permissionCache.get(userId, permissionId, roleIds, tenantId);
    if (cached !== null) return cached;
  }

  const granted = evaluatePermissionWithRoles(user, permissionId, safeRoles);

  if (userId && roleIds) {
    permissionCache.set(userId, permissionId, roleIds, granted, tenantId);
  }
  return granted;
}

/**
 * Fast 64-bit bitmask permission evaluation — the decision engine behind hasPermissionWithRoles.
 * Evaluates ((userMask & reqBit) !== 0n) with zero memory allocations.
 */
function evaluatePermissionWithRoles(user: User, permissionId: string, safeRoles: Role[]): boolean {
  // Direct user-level permission override fast path
  if (Array.isArray(user.permissions) && user.permissions.includes(permissionId)) {
    return true;
  }

  // Future FLAC / Field-Level Access Control forward-compatibility
  if (permissionId.startsWith("field:")) {
    return evaluateFieldPermission(user, permissionId, safeRoles);
  }

  const reqBit = getPermissionBit(permissionId);
  if (reqBit !== 0n) {
    const userMask = computeUserPermMask(user, safeRoles);
    return (userMask & reqBit) !== 0n;
  }

  // Fallback for unmapped dynamic permissions
  return evaluateUnmappedPermission(user, permissionId, safeRoles);
}

/**
 * Forward-compatible handler for future Field-Level Access Control (FLAC).
 * Supports field:collection:fieldName:read/write conventions.
 */
function evaluateFieldPermission(user: User, permissionId: string, safeRoles: Role[]): boolean {
  if (Array.isArray(user.permissions) && user.permissions.includes(permissionId)) {
    return true;
  }
  const userRoleLower = (user.role || "").toLowerCase();
  const defaultRoleName = DEFAULT_ROLE_NAMES[userRoleLower];
  for (let i = 0; i < safeRoles.length; i++) {
    const role = safeRoles[i];
    const matches =
      role._id === user.role || (defaultRoleName ? role.name === defaultRoleName : false);
    if (!matches) continue;
    if (role.isAdmin) return true;
    if (role.permissions?.includes(permissionId)) return true;
  }
  return false;
}

/**
 * Fallback evaluator for unmapped dynamic permissions outside the 64-bit window.
 */
function evaluateUnmappedPermission(user: User, permissionId: string, safeRoles: Role[]): boolean {
  const userRoleLower = (user.role || "").toLowerCase();
  const defaultRoleName = DEFAULT_ROLE_NAMES[userRoleLower];
  for (let i = 0; i < safeRoles.length; i++) {
    const role = safeRoles[i];
    const matches =
      role._id === user.role || (defaultRoleName ? role.name === defaultRoleName : false);
    if (!matches) continue;
    if (role.isAdmin) return true;
    if (role.permissions?.includes(permissionId)) return true;
  }
  return false;
}

// Add cache invalidation function.
// Pass a userId to clear one user's cache; omit to clear all entries
// (use after role/permission mutations that affect multiple users).
export function invalidatePermissionCache(userId?: string): void {
  if (userId) {
    permissionCache.invalidateUser(userId);
  } else {
    permissionCache.invalidateAll();
  }
  invalidateRoleBitsetsGlobally();
}

// Check if a user has permission by action and type
export function hasPermissionByAction(
  user: User,
  action: string,
  type: string,
  contextId?: string,
  userRoles?: Role[],
): boolean {
  // If user is null, they don't have any permissions
  if (!user) {
    return false;
  }

  // ADMIN FAST-PATH: If user is admin, grant immediately without role lookup
  if (user.isAdmin) {
    return true;
  }

  const roles: Role[] = userRoles || [];
  if (!userRoles) {
    logger.warn("No roles available for permission check - defaulting to deny");
    return false;
  }

  const safeRoles = roles || [];
  const userRole = safeRoles.find((role) => role._id === user.role);
  if (!userRole) {
    return false;
  }

  // ADMIN OVERRIDE: Admins automatically have ALL permissions
  if (userRole.isAdmin) {
    logger.trace("Admin user granted permission for action", {
      email: user.email,
      action,
      type,
    });
    return true;
  }

  // Find matching permission via Action Index
  const key = `${action}:${type}:${contextId || ""}`;
  const permission = permissionActionIndex.get(key);

  if (!permission) {
    return false;
  }

  const reqBit = getPermissionBit(permission._id);
  if (reqBit !== 0n) {
    const roleMask = getRolePermMask(userRole);
    return (roleMask & reqBit) !== 0n;
  }

  return userRole.permissions?.includes(permission._id) ?? false;
}

// Get permissions for a specific role (with roles parameter)
export function getRolePermissionsWithRoles(roleId: string, roles: Role[] = []): string[] {
  const safeRoles = roles || [];
  const role = safeRoles.find((r) => r._id === roleId);
  return role?.permissions || [];
}

// Check if a role is admin (with roles parameter)
export function isAdminRoleWithRoles(roleId: string, roles: Role[] = []): boolean {
  const safeRoles = roles || [];
  const role = safeRoles.find((r) => r._id === roleId);
  return role?.isAdmin === true;
}

// Validate user permission from locals.permissions array
export function validateUserPermission(
  userPermissions: string[] | undefined,
  requiredPermission: string,
): boolean {
  if (!userPermissions) {
    logger.warn("No user permissions provided for validation", {
      requiredPermission,
    });
    return false;
  }

  const hasPermission = userPermissions.includes(requiredPermission);
  logger.trace("User permission validation", {
    requiredPermission,
    granted: hasPermission,
  });
  return hasPermission;
}

// Export permissions array for compatibility
export const permissions = getAllPermissions();

// Convenience functions for common operations
export function checkPermissions(user: User, permissionIds: string[], roles: Role[] = []): boolean {
  const safeRoles = roles || [];
  return permissionIds.every((permissionId) =>
    hasPermissionWithRoles(user, permissionId, safeRoles),
  );
}

/** Registered permission for Collection Builder create/edit operations */
export const COLLECTION_BUILDER_PERMISSION_ID = "config:collectionbuilder";

/**
 * Check whether a user may create or edit collections (Collection Builder pipeline).
 * Admins and users with `config:collectionbuilder` are allowed.
 */
export function hasCollectionBuilderPermission(
  user: User | null | undefined,
  roles: Role[] = [],
  isAdmin = false,
): boolean {
  if (!user) return false;
  if (isAdmin || user.isAdmin) return true;
  return hasPermissionWithRoles(user, COLLECTION_BUILDER_PERMISSION_ID, roles);
}

/**
 * Checks whether any assigned role of the user mandates Multi-Factor Authentication.
 * Returns true if ANY active role for the user has mfaRequired === true.
 */
export function isMfaRequiredForUser(user: User | null | undefined, roles: Role[] = []): boolean {
  if (!user || roles.length === 0) return false;
  const withRoles = user as User & { roles?: Array<{ _id?: unknown; name?: unknown }> };
  const primaryLower = typeof user.role === "string" ? user.role.trim().toLowerCase() : "";
  const defaultRoleName = primaryLower ? DEFAULT_ROLE_NAMES[primaryLower] : undefined;
  const defaultRoleLower = defaultRoleName ? String(defaultRoleName).toLowerCase() : "";
  const roleIds = Array.isArray(user.roleIds) ? user.roleIds : null;
  const hydratedRoles = Array.isArray(withRoles.roles) ? withRoles.roles : null;
  const hasSecondary =
    (roleIds !== null && roleIds.length > 0) ||
    (hydratedRoles !== null && hydratedRoles.length > 0);

  if (!primaryLower && !hasSecondary) return false;

  // Fast path: the overwhelmingly common single-role caller. Avoids allocating
  // a caller-id/name Set pair on every warm write request.
  if (!hasSecondary) {
    for (let i = 0; i < roles.length; i++) {
      const role = roles[i];
      if (!role?.mfaRequired) continue;
      const roleId = String(role._id ?? "")
        .trim()
        .toLowerCase();
      if (roleId && roleId === primaryLower) return true;
      const roleName = typeof role.name === "string" ? role.name.trim().toLowerCase() : "";
      if (roleName && (roleName === primaryLower || roleName === defaultRoleLower)) return true;
    }
    return false;
  }

  // Every role the caller holds counts: primary role, secondary roleIds, and
  // hydrated `user.roles` objects when a caller attaches them.
  const callerIds = new Set<string>();
  const callerNames = new Set<string>();
  if (primaryLower) {
    callerIds.add(primaryLower);
    callerNames.add(primaryLower);
  }
  if (defaultRoleLower) callerNames.add(defaultRoleLower);
  if (roleIds) {
    for (const roleId of roleIds) {
      const normalized = String(roleId ?? "")
        .trim()
        .toLowerCase();
      if (normalized) callerIds.add(normalized);
    }
  }
  if (hydratedRoles) {
    for (const hydrated of hydratedRoles) {
      if (hydrated?._id !== undefined) {
        const id = String(hydrated._id).trim().toLowerCase();
        if (id) callerIds.add(id);
      }
      if (hydrated?.name !== undefined) {
        const name = String(hydrated.name).trim().toLowerCase();
        if (name) callerNames.add(name);
      }
    }
  }

  for (const role of roles) {
    if (!role?.mfaRequired) continue;
    const roleId = String(role._id ?? "")
      .trim()
      .toLowerCase();
    const roleName = typeof role.name === "string" ? role.name.trim().toLowerCase() : "";
    if ((roleId && callerIds.has(roleId)) || (roleName && callerNames.has(roleName))) {
      return true;
    }
  }
  return false;
}

const _roleLookupCache = new WeakMap<Role[], Map<string, Role>>();

function getRoleLookupMap(roles: Role[]): Map<string, Role> {
  let map = _roleLookupCache.get(roles);
  if (map) return map;
  map = new Map<string, Role>();
  for (let i = 0; i < roles.length; i++) {
    const role = roles[i];
    if (role?._id != null) {
      const id = String(role._id);
      if (id !== "") {
        map.set(id, role);
        const lowerId = id.toLowerCase();
        if (!map.has(lowerId)) map.set(lowerId, role);
      }
    }
    if (typeof role?.name === "string") {
      const lowerName = role.name.trim().toLowerCase();
      if (lowerName !== "" && !map.has(lowerName)) {
        map.set(lowerName, role);
      }
    }
  }
  _roleLookupCache.set(roles, map);
  return map;
}

/**
 * Narrows a tenant-wide role catalog (such as `locals.roles`) to the roles the
 * caller actually holds (`user.role`, `user.roleIds`, and `user.roles`).
 *
 * `handleAuthorization` populates `locals.roles` with EVERY role of the tenant
 * so the access-management UI and `hasPermissionWithRoles` can resolve definitions.
 * Any check that asks "does this caller hold role X?" must narrow through this
 * helper first so a non-admin cannot match another role merely because it exists
 * in the tenant catalog.
 */
export function getCallerRoles(user: User, roles: Role[] = []): Role[] {
  if (!Array.isArray(roles) || roles.length === 0) return [];
  const withRoles = user as User & { roles?: Array<{ _id?: unknown; name?: unknown }> };
  const roleIds = Array.isArray(user.roleIds) ? user.roleIds : null;
  const hydratedRoles = Array.isArray(withRoles.roles) ? withRoles.roles : null;
  const primary = typeof user.role === "string" ? user.role.trim().toLowerCase() : "";
  const hasRoleIds = roleIds !== null && roleIds.length > 0;
  const hasHydrated = hydratedRoles !== null && hydratedRoles.length > 0;
  if (!primary && !hasRoleIds && !hasHydrated) return [];

  const roleMap = getRoleLookupMap(roles);

  // Fast path: single primary role (no secondary roleIds or hydrated user.roles).
  // Avoids Set and intermediate array allocations on the common single-role path.
  if (!hasRoleIds && !hasHydrated) {
    const match = roleMap.get(primary);
    return match ? [match] : [];
  }

  const result: Role[] = [];
  if (primary) {
    const match = roleMap.get(primary);
    if (match) result.push(match);
  }
  if (hasRoleIds) {
    for (let i = 0; i < roleIds.length; i++) {
      const idStr = String(roleIds[i]);
      const match = roleMap.get(idStr);
      if (match && String(match._id) === idStr && !result.includes(match)) {
        result.push(match);
      }
    }
  }
  if (hasHydrated) {
    for (let i = 0; i < hydratedRoles.length; i++) {
      const held = hydratedRoles[i];
      if (held?._id === undefined) continue;
      const idStr = String(held._id);
      const match = roleMap.get(idStr);
      if (match && String(match._id) === idStr && !result.includes(match)) {
        result.push(match);
      }
    }
  }
  return result;
}

/**
 * Returns the caller's narrowed roles from `locals`, reusing `locals.callerRoles`
 * when memoized by `handleAuthorization` and falling back to `getCallerRoles()`
 * for synthetic/test locals or fast lanes that only populate `locals.roles`.
 */
export function resolveCallerRoles(
  locals: { user?: User | null; roles?: Role[]; callerRoles?: Role[] },
  fallbackCatalog?: Role[],
): Role[] {
  if (Array.isArray(locals.callerRoles)) return locals.callerRoles;
  const user = locals.user;
  if (!user) return [];
  const catalog = Array.isArray(locals.roles)
    ? locals.roles
    : Array.isArray(fallbackCatalog)
      ? fallbackCatalog
      : [];
  return getCallerRoles(user, catalog);
}

/**
 * Checks whether ANY of the caller's own narrowed roles grant `permission`.
 * Needed alongside `hasPermissionWithRoles` because the bitmask helper keys on
 * `user.role` (primary role) while multi-role users also hold `user.roleIds`.
 */
export function hasAnyRolePermission(user: User, permission: string, callerRoles: Role[]): boolean {
  if (hasPermissionWithRoles(user, permission, callerRoles)) return true;
  const primary = String(user.role ?? "");
  return callerRoles.some((role) => {
    const roleId = String(role._id ?? "");
    return (
      roleId !== "" &&
      roleId !== primary &&
      hasPermissionWithRoles({ ...user, role: roleId }, permission, [role])
    );
  });
}

/**
 * Validates whether the user's current session satisfies role-based MFA requirements.
 * Returns true if the user's role does not require MFA OR if the session AMR contains "mfa" or "webauthn".
 */
export function validateSessionMfaRequirement(
  user: User | null | undefined,
  roles: Role[] = [],
  sessionAmr?: string[],
): boolean {
  if (!isMfaRequiredForUser(user, roles)) {
    return true;
  }
  return Boolean(sessionAmr && (sessionAmr.includes("mfa") || sessionAmr.includes("webauthn")));
}

// ─── Dashboard Access (merged from dashboard-access.ts) ─────────────────────

/** The widget/metrics permission the `/api/dashboard` endpoints require. */
export const DASHBOARD_READ_PERMISSION = "dashboard:read";

/** The access grant seeded roles carry (legacy spelling of the same surface). */
export const SYSTEM_DASHBOARD_PERMISSION = "system:dashboard";

/** Any of these grants opens the dashboard page and its endpoints. */
export const DASHBOARD_ACCESS_PERMISSION_IDS = [
  DASHBOARD_READ_PERMISSION,
  SYSTEM_DASHBOARD_PERMISSION,
] as const;

const DASHBOARD_ACCESS_IDS: ReadonlySet<string> = new Set(DASHBOARD_ACCESS_PERMISSION_IDS);

/** True for a canonical dashboard id or any alias of one. */
export function isDashboardAccessPermission(permissionId: string): boolean {
  return DASHBOARD_ACCESS_IDS.has(resolvePermissionId(permissionId));
}

/**
 * True when any of `roles` grants dashboard access. Reads the same role rows the
 * page guard already has in `locals.roles` — no DB lookup, no allocation beyond
 * the walk itself.
 */
export function rolesGrantDashboardAccess(
  roles: readonly { permissions?: readonly string[] | null }[] | null | undefined,
): boolean {
  if (!roles) return false;
  for (const role of roles) {
    const permissions = role?.permissions;
    if (!permissions) continue;
    for (const permission of permissions) {
      if (isDashboardAccessPermission(permission)) return true;
    }
  }
  return false;
}
