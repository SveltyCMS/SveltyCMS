/**
 * @file src/databases/auth/corePermissions.ts
 * @description Core permissions configuration for the authentication system
 *
 * This file contains the core permission definitions that can be easily modified
 * without affecting the core authentication logic.
 *
 * Features:
 * - Defines a set of core permissions used throughout the system.
 * - Each permission has an ID, name, action, type, and optional context.
 * - Permissions cover system access, dashboard, user management, collections, API access, and more.
 *
 * This modular approach allows for easy extension and customization of permissions
 * as the application evolves.
 */

import type { Role } from "./types";
import type { BaseQueryOptions, IAuthAdapter } from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { invalidateRoleBitsetsGlobally } from "./permission-bitmask";
import { logger } from "@utils/logger";
import { defaultRoles } from "./default-roles";
import { getAllPermissions, invalidatePermissionCache } from "./permissions";

export { corePermissions } from "./core-permission-definitions";

// ─── Role Permissions Reconcile (merged from role-permissions-reconcile.ts) ──

const LEGACY_BUILTIN_ROLE_PERMISSION_SETS: Readonly<
  Record<string, readonly (readonly string[])[]>
> = {
  developer: [
    [
      "system:dashboard",
      "api:graphql",
      "api:collections",
      "api:export",
      "api:systemInfo",
      "api:user",
      "api:userActivity",
      "api:media",
      "api:widgets",
      "api:send-mail",
      "collections:read",
      "collections:update",
      "collections:create",
      "content:builder",
      "config:collectionbuilder",
      "config:widgetManagement",
      "config:adminArea",
      "config:settings",
      "user:manage",
      "user.create",
    ],
  ],
  editor: [
    [
      "collections:read",
      "collections:read_drafts",
      "collections:update",
      "collections:create",
      "content:editor",
      "content:read_drafts",
      "content:images",
      "content:delete",
      "system:dashboard",
      "api:systemInfo",
      "api:collections",
      "api:user",
      "api:userActivity",
      "api:media",
      "media:read",
      "media:write",
      "media:delete",
      "ai:use",
      "workflow:transition",
      "config:themeManagement",
    ],
    [
      "collections:read",
      "collections:read_drafts",
      "collections:update",
      "collections:create",
      "content:editor",
      "content:read_drafts",
      "content:images",
      "system:dashboard",
      "api:systemInfo",
      "api:collections",
      "api:user",
      "api:userActivity",
      "api:media",
      "user:manage",
    ],
    [
      "collections:read",
      "collections:read_drafts",
      "collections:update",
      "collections:create",
      "content:editor",
      "content:read_drafts",
      "content:images",
      "system:dashboard",
      "api:systemInfo",
      "api:collections",
      "api:user",
      "api:userActivity",
      "api:media",
      "media:read",
      "media:write",
      "media:delete",
      "user:manage",
      "ai:use",
    ],
    [
      "collections:read",
      "collections:read_drafts",
      "collections:update",
      "collections:create",
      "content:editor",
      "content:read_drafts",
      "content:images",
      "system:dashboard",
      "api:systemInfo",
      "api:collections",
      "api:user",
      "api:userActivity",
      "api:media",
      "media:read",
      "media:write",
      "media:delete",
      "user:manage",
      "ai:use",
      "workflow:transition",
      "config:themeManagement",
    ],
  ],
};

function samePermissionSet(current: readonly string[], expected: readonly string[]): boolean {
  if (current.length !== expected.length) return false;
  const set = new Set(current);
  return expected.every((permission) => set.has(permission));
}

function builtinRoleId(role: Role): string | null {
  const id = String(role._id ?? "");
  if (LEGACY_BUILTIN_ROLE_PERMISSION_SETS[id]) return id;

  const name = String(role.name ?? "")
    .trim()
    .toLowerCase();
  if (name === "developer" || name === "editor") return name;
  return null;
}

export interface ReconcileResult {
  /** Built-in role ids whose permissions were upgraded. */
  updated: string[];
}

export interface EnsureBuiltinRolesResult {
  /** Built-in roles in the shipped catalog (`default-roles.ts`). */
  catalog: number;
  /** How many of those existed before this run. */
  presentBefore: number;
  /** Built-in ids created by this run. */
  created: string[];
  /** Built-in ids whose empty permission set was repaired from the catalog. */
  repaired: string[];
  /** Whether every catalog role exists after this run. */
  complete: boolean;
}

export async function ensureBuiltinRoleSet(
  auth: IAuthAdapter | null | undefined,
  options?: BaseQueryOptions,
): Promise<EnsureBuiltinRolesResult> {
  const empty: EnsureBuiltinRolesResult = {
    catalog: defaultRoles.length,
    presentBefore: 0,
    created: [],
    repaired: [],
    complete: false,
  };
  if (!auth || typeof auth.getAllRoles !== "function" || typeof auth.createRole !== "function") {
    return empty;
  }

  const scope = withSystemScope("migration");
  const roles = await auth.getAllRoles({ ...options, ...scope });
  if (!Array.isArray(roles)) return empty;

  const byId = new Map<string, Role>();
  const byName = new Map<string, Role>();
  for (const role of roles) {
    if (role?._id !== undefined) byId.set(String(role._id), role);
    const name = String(role?.name ?? "")
      .trim()
      .toLowerCase();
    if (name) byName.set(name, role);
  }

  const allPermissions = getAllPermissions().map((permission) => permission._id);
  const created: string[] = [];
  const repaired: string[] = [];
  let presentBefore = 0;

  for (const builtin of defaultRoles) {
    const id = String(builtin._id);
    const grants = builtin.isAdmin ? allPermissions : (builtin.permissions ?? []);
    const existing = byId.get(id) ?? byName.get(String(builtin.name ?? "").toLowerCase());

    if (existing) {
      presentBefore += 1;
      const current = existing.permissions ?? [];
      if (current.length === 0 && grants.length > 0) {
        try {
          const result = await auth.updateRole(
            existing._id,
            { permissions: [...grants] },
            { ...options, ...scope },
          );
          if (result && "success" in result && !result.success) {
            logger.warn(
              `[Roles] Could not repair empty role "${id}": ${result.error?.message ?? "unknown error"}`,
            );
          } else {
            repaired.push(id);
          }
        } catch (error) {
          logger.warn(`[Roles] Repair failed for "${id}":`, error);
        }
      }
      continue;
    }

    try {
      const result = await auth.createRole(
        { ...builtin, _id: builtin._id, permissions: [...grants] } as Role,
        { ...options, ...scope },
      );
      if (result && "success" in result && !result.success) {
        logger.warn(
          `[Roles] Could not create built-in role "${id}": ${result.error?.message ?? "unknown error"}`,
        );
      } else {
        created.push(id);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/duplicate|E11000|ER_DUP_ENTRY|UNIQUE constraint/i.test(message)) {
        logger.debug(`[Roles] Built-in role "${id}" already exists, skipping`);
      } else {
        logger.warn(`[Roles] Creation failed for built-in role "${id}":`, error);
      }
    }
  }

  if (created.length > 0 || repaired.length > 0) {
    invalidatePermissionCache();
    invalidateRoleBitsetsGlobally();
    logger.info(
      `[Roles] Built-in role reconciliation: created [${created.join(", ")}], repaired [${repaired.join(", ")}]`,
    );
  }

  const total = defaultRoles.length;
  const present = presentBefore + created.length;
  return {
    catalog: total,
    presentBefore,
    created,
    repaired,
    complete: present === total,
  };
}

export async function reconcileBuiltinRolePermissions(
  auth: IAuthAdapter | null | undefined,
  options?: BaseQueryOptions,
): Promise<ReconcileResult> {
  if (!auth || typeof auth.getAllRoles !== "function") return { updated: [] };

  const scope = withSystemScope("migration");
  const roles = await auth.getAllRoles(scope);
  if (!Array.isArray(roles) || roles.length === 0) return { updated: [] };

  const nextPermissions = new Map<string, readonly string[]>(
    defaultRoles.map((role) => [String(role._id), role.permissions ?? []]),
  );

  const updated: string[] = [];

  for (const role of roles) {
    const id = builtinRoleId(role);
    if (!id) continue;

    const legacySets = LEGACY_BUILTIN_ROLE_PERMISSION_SETS[id];
    const next = nextPermissions.get(id);
    if (!next || next.length === 0) continue;

    const current = role.permissions ?? [];
    if (!(legacySets ?? []).some((legacy) => samePermissionSet(current, legacy))) continue;

    try {
      const result = await auth.updateRole(
        role._id,
        { permissions: [...next] },
        { ...options, ...scope },
      );
      if (result && "success" in result && !result.success) {
        logger.warn(
          `[RolePermissions] Could not upgrade "${id}": ${result.error?.message ?? "unknown error"}`,
        );
        continue;
      }
      updated.push(id);
    } catch (error) {
      logger.warn(`[RolePermissions] Upgrade failed for "${id}":`, error);
    }
  }

  if (updated.length > 0) {
    invalidatePermissionCache();
    invalidateRoleBitsetsGlobally();
    logger.info(`[RolePermissions] Upgraded built-in role permissions: ${updated.join(", ")}`);
  }

  return { updated };
}
