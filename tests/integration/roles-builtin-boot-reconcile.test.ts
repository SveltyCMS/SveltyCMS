/**
 * @file tests/integration/roles-builtin-boot-reconcile.test.ts
 * @description Boot reconciliation must repair an installation that predates a
 * built-in role.
 *
 * Regression guard: `reviewer` entered the default role catalog after the first
 * release, but startup only re-applied permissions to roles that already
 * existed. An upgraded install therefore never had a reviewer role, so any
 * workflow step with `requiredRole: "reviewer"` was unsatisfiable forever —
 * with no error at all.
 *
 * This test seeds the "old install" state (reviewer + guest deleted), runs the
 * real boot step, and counts the roles before and after.
 *
 * Run: DB_TYPE=sqlite bun run test:integration -- tests/integration/roles-builtin-boot-reconcile.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseAdapter, DatabaseId } from "@src/databases/db-interface";
import { ensureFullInitialization, getDb } from "@src/databases/db";
import { assertRealAdapter } from "@tests/helpers/assert-real-adapter";
import { ensureBuiltinRoleSet } from "@src/databases/auth/role-permissions-reconcile";
import { defaultRoles } from "@src/databases/auth/default-roles";
import type { Role } from "@src/databases/auth/types";

const LATE_ROLES = ["reviewer", "guest"] as const;
const CATALOG_IDS = defaultRoles.map((role) => String(role._id));

let db: DatabaseAdapter;
const removed = new Map<string, Role>();

const roleIds = async (): Promise<string[]> =>
  (await db.auth.getAllRoles()).map((role) => String(role._id)).sort();

const catalogGrants = (id: string): string[] =>
  [...(defaultRoles.find((role) => String(role._id) === id)?.permissions ?? [])] as string[];

describe("boot reconciliation repairs an old install's role set", () => {
  beforeAll(async () => {
    await ensureFullInitialization();
    db = (await getDb()) as DatabaseAdapter;
    assertRealAdapter(db);

    // Simulate the upgrade path: the install exists, but the roles added after
    // the first release were never seeded.
    for (const id of LATE_ROLES) {
      const existing = (await db.auth.getAllRoles()).find((role) => String(role._id) === id);
      if (existing) removed.set(id, existing);
      await db.auth.deleteRole(id as DatabaseId);
    }
  });

  afterAll(async () => {
    // Leave the shared test DB in the catalog-complete state regardless of the
    // outcome, so a failing assertion cannot poison sibling test files.
    await ensureBuiltinRoleSet(db.auth).catch(() => undefined);
    for (const role of removed.values()) {
      await db.auth
        .createRole({ ...role, _id: String(role._id) as DatabaseId } as Role)
        .catch(() => undefined);
    }
  });

  it("seeds the old install without the late-added roles", async () => {
    const ids = await roleIds();
    for (const id of LATE_ROLES) expect(ids).not.toContain(id);
  });

  it("creates every missing catalog role on boot and reports what it did", async () => {
    const before = await roleIds();
    const result = await ensureBuiltinRoleSet(db.auth);
    const after = await roleIds();

    expect(result.catalog).toBe(CATALOG_IDS.length);
    expect(result.presentBefore).toBe(before.length);
    for (const id of LATE_ROLES) expect(result.created).toContain(id);
    expect(after.length).toBe(before.length + LATE_ROLES.length);
    expect(after).toEqual([...CATALOG_IDS].sort());
    expect(result.complete).toBe(true);

    // A created role carries its catalog grants — the whole point: a
    // `requiredRole: reviewer` step must be satisfiable, not just nameable.
    const reviewer = (await db.auth.getAllRoles()).find((role) => String(role._id) === "reviewer");
    expect(reviewer).toBeTruthy();
    expect([...(reviewer?.permissions ?? [])].sort()).toEqual(catalogGrants("reviewer").sort());
    expect((reviewer?.permissions ?? []).length).toBeGreaterThan(0);
  });

  it("is idempotent: a second boot pass creates and repairs nothing", async () => {
    const before = await roleIds();
    const result = await ensureBuiltinRoleSet(db.auth);

    expect(result.created).toEqual([]);
    expect(result.repaired).toEqual([]);
    expect(result.complete).toBe(true);
    expect(await roleIds()).toEqual(before);
  });

  it("repairs an existing catalog role whose permission set was emptied", async () => {
    const editor = (await db.auth.getAllRoles()).find((role) => String(role._id) === "editor");
    expect(editor).toBeTruthy();
    const original = [...(editor?.permissions ?? [])];
    expect(original.length).toBeGreaterThan(0);

    // An operator (or a bad import) wipes the grants: the role exists but
    // authorizes nothing — the same invisible 403 as a missing role.
    await db.auth.updateRole("editor" as DatabaseId, { permissions: [] } as Partial<Role>);
    const wiped = (await db.auth.getAllRoles()).find((role) => String(role._id) === "editor");
    expect([...(wiped?.permissions ?? [])]).toEqual([]);

    const result = await ensureBuiltinRoleSet(db.auth);
    expect(result.repaired).toContain("editor");

    const repaired = (await db.auth.getAllRoles()).find((role) => String(role._id) === "editor");
    expect((repaired?.permissions ?? []).length).toBeGreaterThan(0);
  });
});
