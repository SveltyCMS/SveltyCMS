/**
 * @file tests/unit/utils/mock-factories/system-admin.ts
 * @description Fixtures for the server-owned master (system) administrator claim.
 *
 * Under the hardened model a master is: `isAdmin` true, NO tenant binding, and
 * a `role`/`roleIds` reference to an installed GLOBAL role row with
 * `isAdmin: true`. A bare `role: "super-admin"` string grants nothing — the
 * decision reads the role row (`src/databases/auth/system-admin.ts`), never the
 * client-writable string.
 *
 * The escalation regression suite and the REST tenant-override security tests
 * share these fixtures so every test provisions a master the same way.
 */

import type { Role, User } from "@src/databases/auth/types";

/** The global bootstrap role row setup seeds (tenantId null). */
export const GLOBAL_ADMIN_ROLE = {
  _id: "admin",
  name: "Administrator",
  isAdmin: true,
  permissions: [],
  tenantId: null,
} as unknown as Role;

export const EDITOR_ROLE = {
  _id: "editor",
  name: "Editor",
  isAdmin: false,
  permissions: [],
  tenantId: null,
} as unknown as Role;

/** A tenant-owned admin role (UUID id, as tenant seeding creates them). */
export const TENANT_ADMIN_ROLE = {
  _id: "role-tenant-admin",
  name: "Tenant Administrator",
  isAdmin: true,
  permissions: [],
  tenantId: "tenant-a",
} as unknown as Role;

/** Role catalog as hydrated into `locals.roles` for a request. */
export const SYSTEM_ADMIN_ROLES = [GLOBAL_ADMIN_ROLE, EDITOR_ROLE, TENANT_ADMIN_ROLE];

/**
 * A master administrator: tenantless user bound to the installed global admin
 * role row. Override `_id`/`email` per test; keep `role`/`isAdmin`/`tenantId`
 * unless the test deliberately exercises a failing shape.
 */
export function createMockMasterAdmin(
  overrides: Partial<Omit<User, "_id" | "tenantId" | "roleIds">> & {
    _id?: string;
    tenantId?: string | null;
    roleIds?: string[];
  } = {},
): User {
  return {
    _id: "mock-master-id",
    email: "master@sveltycms.test",
    role: "admin",
    isAdmin: true,
    tenantId: null,
    ...overrides,
  } as unknown as User;
}
