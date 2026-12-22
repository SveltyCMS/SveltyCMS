/**
 * @file src/services/sdk/namespaces/collections/collection-permission-matrix.ts
 * @description Server-side enforcement of the per-collection role permission
 * matrix written by the Collection Builder ("Permissions" step).
 *
 * The builder stores `collection.permissions[roleKey] = { view, edit, write }`.
 * This module maps those three columns onto the four CRUD actions the API
 * enforces, mirroring the builder's own copy:
 *
 *   view  -> read  (list / detail)
 *   edit  -> create + update
 *   write -> delete
 *
 * The matrix is a *restrictive* layer on top of RBAC: a caller must still pass
 * `can()` for the underlying permission, and a matrix entry can only ever deny.
 * A collection with no matrix (or with the legacy `read/create/write/delete`
 * shape) yields `"unset"` so existing RBAC behaviour is preserved byte-for-byte.
 *
 * ### Features:
 * - admin fast-path — the matrix never restricts an admin (or a system caller)
 * - fail-closed explicit denies — a named role with a falsy or missing flag denies
 * - role-key matching across role id AND role name (the builder keys by role
 *   name, while `user.role` carries the role id for built-in roles)
 */

import { isAdmin } from "@src/databases/auth/constants";
import { raise } from "@utils/error-handling";

/** One role's row in the per-collection permission matrix (View / Edit / Write). */
export interface CollectionPermissionMatrixEntry {
  view?: boolean;
  edit?: boolean;
  write?: boolean;
}

/**
 * Per-role access matrix stored on `collection.permissions` by the Collection
 * Builder (keyed by role id or name). Enforced by this module; distinct from the
 * legacy `RolePermissions` shape (`read/create/write/delete/manage`).
 */
export type CollectionPermissionMatrix = Record<string, CollectionPermissionMatrixEntry>;

/** The CRUD actions the matrix governs. */
export type CollectionPermissionAction = "read" | "create" | "update" | "delete";

/** One of the three matrix columns the builder writes. */
export type CollectionMatrixColumn = "view" | "edit" | "write";

/** Tri-state answer: the matrix grants, the matrix denies, or it does not address the caller. */
export type CollectionMatrixDecision = "allow" | "deny" | "unset";

const MATRIX_COLUMN_FOR_ACTION: Record<CollectionPermissionAction, CollectionMatrixColumn> = {
  read: "view",
  create: "edit",
  update: "edit",
  delete: "write",
};

/**
 * True when `value` uses the builder's `{ view, edit, write }` matrix shape.
 *
 * The legacy `RolePermissions` shape (`{ read, create, write, delete, manage }`)
 * predates the matrix and is consumed by a different subsystem; it must never be
 * mistaken for a matrix or an unrelated collection would suddenly deny access.
 * The builder always writes an explicit `view` (and `edit`) boolean per role, so
 * the presence of either distinguishes the two shapes.
 */
export function isCollectionPermissionMatrix(value: unknown): value is CollectionPermissionMatrix {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const entry of Object.values(value)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.view === "boolean" || typeof record.edit === "boolean") return true;
  }
  return false;
}

/** Normalise an actor's role ids and names into the candidate matrix keys. */
export function collectionMatrixRoleKeys(
  user: { role?: unknown; roleIds?: unknown } | null | undefined,
  roles: unknown,
): string[] {
  const keys = new Set<string>();
  const push = (value: unknown): void => {
    if (value === undefined || value === null) return;
    const text = typeof value === "string" ? value : String(value);
    const trimmed = text.trim();
    if (trimmed) keys.add(trimmed);
  };
  if (user) {
    push(user.role);
    if (Array.isArray(user.roleIds)) for (const id of user.roleIds) push(id);
  }
  if (Array.isArray(roles)) {
    for (const role of roles) {
      if (!role || typeof role !== "object") continue;
      push((role as { _id?: unknown })._id);
      push((role as { name?: unknown }).name);
    }
  }
  return Array.from(keys);
}

/**
 * Decide whether the matrix grants, denies, or does not address the action for
 * the given actor role keys.
 *
 * - admin → `allow`
 * - no matrix → `unset` (defer to RBAC)
 * - no actor role is named by the matrix → `unset` (the matrix speaks only for
 *   the roles it lists; a role added after the matrix was saved keeps its RBAC)
 * - a named role grants the column (`=== true`) → `allow`
 * - every named role denies (falsy or missing flag) → `deny` (fail closed)
 */
export function collectionMatrixDecision(
  permissions: unknown,
  roleKeys: readonly string[],
  admin: boolean,
  action: CollectionPermissionAction,
): CollectionMatrixDecision {
  if (admin) return "allow";
  if (!isCollectionPermissionMatrix(permissions)) return "unset";

  const column = MATRIX_COLUMN_FOR_ACTION[action];
  let covered = false;
  let granted = false;
  for (const key of roleKeys) {
    const entry = permissions[key];
    if (!entry || typeof entry !== "object") continue;
    covered = true;
    if (entry[column] === true) granted = true;
  }
  if (!covered) return "unset";
  return granted ? "allow" : "deny";
}

/** Convenience wrapper that derives role keys and admin from a `user` + `roles` actor. */
export function collectionMatrixDecisionForActor(
  permissions: unknown,
  actor: { user?: unknown; roles?: unknown; system?: boolean } | null | undefined,
  action: CollectionPermissionAction,
): CollectionMatrixDecision {
  if (!actor) return "unset";
  if (actor.system === true || isAdmin(actor.user)) return "allow";
  // Hot path: almost every collection has no permission matrix. Avoid building
  // role-key arrays (and re-walking the matrix) on every point/list read.
  if (!isCollectionPermissionMatrix(permissions)) return "unset";
  return collectionMatrixDecision(
    permissions,
    collectionMatrixRoleKeys(
      actor.user as { role?: unknown; roleIds?: unknown } | null | undefined,
      actor.roles,
    ),
    false,
    action,
  );
}

/** Raise 403 when the matrix explicitly denies the action for the actor. */
export function assertCollectionMatrixAllows(
  permissions: unknown,
  roleKeys: readonly string[],
  admin: boolean,
  action: CollectionPermissionAction,
  collectionId: string,
): void {
  if (collectionMatrixDecision(permissions, roleKeys, admin, action) !== "deny") return;
  raise(
    403,
    `Forbidden: the permission matrix for collection "${collectionId}" denies ${action} access for your role.`,
    "COLLECTION_PERMISSION_DENIED",
  );
}

/** Convenience: raise 403 when the matrix denies the action for a `user` + `roles` actor. */
export function assertCollectionMatrixAllowsForActor(
  permissions: unknown,
  actor: { user?: unknown; roles?: unknown; system?: boolean } | null | undefined,
  action: CollectionPermissionAction,
  collectionId: string,
): void {
  if (collectionMatrixDecisionForActor(permissions, actor, action) !== "deny") return;
  raise(
    403,
    `Forbidden: the permission matrix for collection "${collectionId}" denies ${action} access for your role.`,
    "COLLECTION_PERMISSION_DENIED",
  );
}
