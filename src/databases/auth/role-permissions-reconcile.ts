/**
 * @file src/databases/auth/role-permissions-reconcile.ts
 * @description
 * One-time upgrade for pristine built-in role permission sets.
 *
 * `seedRoles()` is idempotent: it creates the built-in roles on first setup and
 * then skips them. That means permission fixes in `default-roles.ts` never reach
 * an existing installation. This module upgrades a role only when its stored
 * permissions are *exactly* the previous default set — a role an admin has
 * customised (added or removed anything) is left untouched, because the database
 * is the source of truth for role permissions.
 *
 * ### Features:
 * - Exact-set match against the pre-fix developer/editor defaults
 * - Never overwrites customised roles
 * - Idempotent (after the upgrade the role no longer matches the legacy set)
 * - Invalidates role bitsets so in-flight sessions pick up the new grants
 */

import { defaultRoles } from "./default-roles";
import { getAllPermissions } from "./permissions";
import type { Role } from "./types";
import type { BaseQueryOptions, IAuthAdapter } from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { invalidateRoleBitsetsGlobally } from "./permission-bitmask";
import { invalidatePermissionCache } from "./permissions";
import { logger } from "@utils/logger";

/**
 * Permission sets shipped before the media-capability fix. A stored role that
 * matches one of these byte-for-byte (as a set) was never customised.
 *
 * A role is a list of sets, not one set: the editor default gained the media
 * capabilities and `ai:use`, then the Design System tile grant
 * (`config:themeManagement`, retest m6). An install seeded before either change
 * must still be recognised as pristine so the next boot can add the new grant.
 */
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
    // Shipped default before `content:publish` was granted to Editor (the
    // WordPress-parity publish fix). An install seeded with this exact set is
    // pristine and gains the publish grant on the next boot.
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
    // Original seed before the media capabilities / ai:use grant.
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
    // Previous default, before the Design System tile grant.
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
    // Shipped default before the least-privilege trim: editor held full user
    // administration (`user:manage`). Such a role was never customised, so the
    // next boot narrows it to the current catalog grants.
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

/** Resolve a stored role to a built-in id, falling back to its display name. */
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

/**
 * Idempotently makes the installation carry the FULL built-in role set.
 *
 * `seedRoles()` runs during setup only, so an installation upgraded from a build
 * released before `reviewer`/`guest` existed never got them — and a workflow step
 * with `requiredRole: "reviewer"` was unsatisfiable forever, with no error to
 * point at the cause. Boot must reconcile the whole catalog, not just the two
 * roles that had their permissions rewritten.
 *
 * Only two things are written:
 * - a catalog role that does not exist yet → created with its default grants
 * - an existing role whose permission list is EMPTY while the catalog grants
 *   permissions → repaired, because an empty non-admin role resolves to a zero
 *   mask (the identical failure SSO provisioning produced). A non-empty set is
 *   never touched: the database is the source of truth for customised roles.
 */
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

/**
 * Upgrade built-in roles that still carry a pre-fix default permission set.
 *
 * Safe to call on every boot: it performs no write once a role has been
 * upgraded or customised. Failures are logged and swallowed — a boot must never
 * fail because a role could not be reconciled.
 */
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
    // Only an EXPLICIT historical set counts as pristine. A set derived from the
    // current default ("everything except one of the late add-on grants") is not
    // history: it is exactly what an admin gets after deliberately removing that
    // grant from the built-in role, and matching it would re-grant on every boot
    // what the admin removed. Add a row here when a release ships a new default.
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
