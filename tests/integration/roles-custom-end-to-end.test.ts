/**
 * @file tests/integration/roles-custom-end-to-end.test.ts
 * @description Admin-defined custom roles, end to end, on a real SQLite adapter.
 *
 * The constraint under test is that admins define roles themselves: no new
 * built-in auth role is added, yet a role that is not one of the five catalog
 * roles must be creatable through the Access Management save path, assignable
 * to a user, and able to gate a workflow transition on its own.
 *
 * Covered:
 * - create through `AuthNamespace.updateRoles` (the `/api/user/update-roles`
 *   save path) persists the role scoped to the calling tenant, reusing the
 *   existing `roles` table (no second storage);
 * - the workflow builder's role source (`getAllRoles({ tenantId })`, the same
 *   call `config/workflows/+page.server.ts` makes) lists only the current
 *   tenant's roles — another tenant's role never reaches the picker;
 * - a custom role (id not in the five built-ins) gates a transition for its
 *   assignee, and the same transition refuses an editor;
 * - deleting a role that is still assigned to a user, or still named by a
 *   workflow transition's `requiredRole`, is refused at save with a clear
 *   message; once both references are gone the delete succeeds.
 *
 * Zero mocks: the real adapter is provisioned and parked in the global slot the
 * boot sequence fills, so role storage, tenant filtering and the workflow gate
 * are the production modules.
 */
import "../../src/utils/v8-shim";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, unlinkSync } from "node:fs";
import type { IDBAdapter } from "@src/databases/db-interface";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import { defaultRoles } from "@src/databases/auth/default-roles";
import { setGlobal } from "@utils/native-utils";
import { AuthNamespace } from "@src/services/sdk/namespaces/auth-namespace";
import { workflowService } from "@src/services/background/workflow-service";
import {
  computeUserPermMask,
  getRoleBitsetVersion,
  hasPermissionBitmask,
} from "@src/databases/auth/permission-bitmask";
import { resolveSessionPermissions } from "@src/databases/auth/session-permissions";

const GLOBAL_ADAPTER_KEY = "__DB_ADAPTER_INSTANCE__";
const GLOBAL_BOOT_PHASE_KEY = "__BOOT_PHASE__";
const GLOBAL_INIT_PROMISE_KEY = "__DB_INIT_PROMISE__";

const DB_DIR = "config/test-database";
const DB_PATH = `${DB_DIR}/rbac-custom-roles.sqlite`;

const TENANT = "tenant-alpha";
const OTHER_TENANT = "tenant-beta";
const CUSTOM_ROLE_ID = "content-auditor";
const OTHER_ROLE_ID = "beta-reviewer";
const COLLECTION = "posts";

const holder: { db: (IDBAdapter & { provision: () => Promise<void> }) | null } = { db: null };

const adminRole = {
  _id: "admin" as DatabaseId,
  name: "Administrator",
  isAdmin: true,
  permissions: [],
} as Role;

const editorRole = {
  _id: "editor" as DatabaseId,
  name: "Editor",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "workflow:transition"],
} as Role;

const customRole = (): Role =>
  ({
    _id: CUSTOM_ROLE_ID as DatabaseId,
    name: "Content Auditor",
    description: "Reads content and signs off the audit step",
    isAdmin: false,
    permissions: ["collections:read", "workflow:transition"],
  }) as Role;

const actor = (user: User): User => user;
const adminActor = {
  _id: "admin-1" as unknown as DatabaseId,
  email: "admin@example.test",
  role: "admin",
  isAdmin: true,
} as unknown as User;

const DEFINITION = {
  _id: "wf-posts",
  tenantId: TENANT,
  collectionId: COLLECTION,
  name: "Posts workflow",
  states: [
    { id: "draft", label: "Draft", isInitial: true },
    { id: "audited", label: "Audited", isFinal: true },
  ],
  transitions: [
    {
      id: "t-audit",
      from: "draft",
      to: "audited",
      label: "Audit & publish",
      // The whole point: a role that exists only because an admin created it.
      requiredRole: CUSTOM_ROLE_ID,
    },
  ],
};

const namespace = (): AuthNamespace => new AuthNamespace(holder.db as IDBAdapter);

/** Discriminated-union results are read loosely here: a failed save still
 * carries `message`/`error`, which the narrow success type does not expose. */
interface LooseResult<T = unknown> {
  success: boolean;
  message?: string;
  data?: T;
  error?: { code?: string; message?: string };
}
const loose = <T = unknown>(value: unknown): LooseResult<T> => value as LooseResult<T>;

const rolesOf = async (tenantId?: string | null): Promise<Role[]> =>
  (await (holder.db as IDBAdapter).auth.getAllRoles(
    tenantId === undefined ? undefined : ({ tenantId } as never),
  )) as Role[];

const roleById = async (id: string): Promise<Role | undefined> =>
  (await rolesOf(TENANT)).find((role) => String(role._id) === id);

const saveRoles = async (roles: Role[], tenantId: string | null = TENANT) =>
  namespace().updateRoles(roles, { user: adminActor as never, tenantId: tenantId as never });

const enrol = async (entryId: string, user: User, roles: Role[]) =>
  workflowService.transition(
    entryId,
    "draft",
    actor(user),
    roles,
    TENANT,
    undefined,
    undefined,
    COLLECTION,
  );

let auditorUser: User;

beforeAll(async () => {
  mkdirSync(DB_DIR, { recursive: true });
  try {
    unlinkSync(DB_PATH);
  } catch {
    /* fresh file per run */
  }

  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  const adapter = new SQLiteAdapter() as unknown as IDBAdapter & {
    provision: () => Promise<void>;
  };
  const connected = await adapter.connect(DB_PATH);
  if (!(connected as { success?: boolean }).success) {
    throw new Error(`role probe DB connect failed: ${(connected as { message?: string }).message}`);
  }
  await adapter.provision();
  holder.db = adapter;
  setGlobal(GLOBAL_ADAPTER_KEY, adapter);
  setGlobal(GLOBAL_BOOT_PHASE_KEY, "READY");
  setGlobal(GLOBAL_INIT_PROMISE_KEY, Promise.resolve({ adapter, auth: null }));

  // Built-in roles stay global (tenantId null), as boot reconciliation seeds
  // them. The beta role proves tenant A cannot see tenant B's definitions.
  for (const role of [adminRole, editorRole]) {
    const created = await adapter.auth.createRole({ ...role, tenantId: null } as Role);
    if (!created.success) throw new Error(`seed role ${role._id} failed: ${created.message}`);
  }
  const betaRole = await adapter.auth.createRole({
    _id: OTHER_ROLE_ID as DatabaseId,
    name: "Beta Reviewer",
    isAdmin: false,
    permissions: ["collections:read", "workflow:transition"],
    tenantId: OTHER_TENANT as DatabaseId,
  } as Role);
  if (!betaRole.success) throw new Error(`seed beta role failed: ${betaRole.message}`);

  const createdUser = await adapter.auth.createUser({
    email: "auditor@example.test",
    password: "Passw0rd!audit",
    username: "auditor",
    role: "editor",
    roleIds: ["editor"] as DatabaseId[],
    tenantId: TENANT as DatabaseId,
  } as never);
  if (!createdUser.success) throw new Error(`seed user failed: ${createdUser.message}`);
  auditorUser = createdUser.data;

  const definition = await adapter.crud.insert(
    "workflow_definitions",
    { ...DEFINITION } as never,
    {
      tenantId: TENANT as DatabaseId,
    } as never,
  );
  if (!definition.success) {
    throw new Error(`seed workflow failed: ${(definition as { message?: string }).message}`);
  }
  workflowService.invalidateWorkflowCache();
}, 120_000);

afterAll(async () => {
  if (holder.db?.isConnected?.()) await holder.db.disconnect();
  try {
    unlinkSync(DB_PATH);
  } catch {
    /* already gone */
  }
});

describe("admin-defined custom roles", () => {
  it("creates the role through the access-management save path, scoped to the tenant", async () => {
    // Not one of the five built-ins — the constraint is satisfied by an
    // admin-defined role, not by a new catalog entry.
    expect(defaultRoles.map((role) => String(role._id))).not.toContain(CUSTOM_ROLE_ID);

    const saved = loose(await saveRoles([adminRole, editorRole, customRole()]));
    expect(saved.success, saved.message).toBe(true);

    const stored = await roleById(CUSTOM_ROLE_ID);
    expect(stored).toBeTruthy();
    expect(stored?.tenantId).toBe(TENANT);
    expect(stored?.permissions).toEqual(
      expect.arrayContaining(["collections:read", "workflow:transition"]),
    );
  });

  it("only offers the current tenant's roles to the workflow builder picker", async () => {
    const alpha = await rolesOf(TENANT);
    const beta = await rolesOf(OTHER_TENANT);

    const alphaIds = alpha.map((role) => String(role._id));
    const betaIds = beta.map((role) => String(role._id));

    // Tenant A sees its own custom role and the global built-ins.
    expect(alphaIds).toContain(CUSTOM_ROLE_ID);
    expect(alphaIds).toEqual(expect.arrayContaining(["admin", "editor"]));
    // …and never tenant B's role.
    expect(alphaIds).not.toContain(OTHER_ROLE_ID);

    // Tenant B never sees tenant A's role.
    expect(betaIds).toContain(OTHER_ROLE_ID);
    expect(betaIds).not.toContain(CUSTOM_ROLE_ID);
  });

  it("assigns the custom role to a user and gates a transition on it alone", async () => {
    const assigned = loose<User>(
      await (holder.db as IDBAdapter).auth.updateUserAttributes(
        auditorUser._id as DatabaseId,
        { role: CUSTOM_ROLE_ID, roleIds: [CUSTOM_ROLE_ID as DatabaseId] } as never,
        { tenantId: TENANT as DatabaseId, allowPrivilegeEscalation: true } as never,
      ),
    );
    expect(assigned.success, assigned.message).toBe(true);
    expect(assigned.data?.role).toBe(CUSTOM_ROLE_ID);

    const roles = await rolesOf(TENANT);
    const auditorRole = roles.find((role) => String(role._id) === CUSTOM_ROLE_ID);
    expect(auditorRole).toBeTruthy();

    // Enrol, then move draft → audited. The actor carries ONLY the custom role.
    await enrol("entry-custom", assigned.data as User, [auditorRole as Role]);
    const moved = await workflowService.transition(
      "entry-custom",
      "audited",
      actor(assigned.data as User),
      [auditorRole as Role],
      TENANT,
    );
    expect(moved.currentState).toBe("audited");

    // A note appended to the trail proves the gate ran for this actor, not admin.
    expect(moved.history.at(-1)?.userId).toBe(auditorUser._id);
  });

  it("refuses the same transition for a role the step does not name", async () => {
    const roles = await rolesOf(TENANT);
    const editor = roles.find((role) => String(role._id) === "editor") as Role;
    const editorUser = { ...auditorUser, role: "editor", roleIds: ["editor"], isAdmin: false };

    await enrol("entry-editor", editorUser as User, [editor]);
    await expect(
      workflowService.transition("entry-editor", "audited", editorUser as User, [editor], TENANT),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  });

  it("refuses to delete a role a user still has assigned", async () => {
    const rejected = loose(await saveRoles([adminRole, editorRole]));

    expect(rejected.success).toBe(false);
    expect(rejected.error?.code).toBe("ROLE_IN_USE");
    expect(rejected.message).toContain("Content Auditor");
    expect(rejected.message).toMatch(/1 user/);
    expect(rejected.message).toMatch(/Reassign those users/);
    // Nothing was deleted — the role is still there.
    expect(await roleById(CUSTOM_ROLE_ID)).toBeTruthy();
  });

  it("refuses to delete a role a workflow transition still requires", async () => {
    // Drop the user reference, keep the workflow reference.
    const reassigned = loose<User>(
      await (holder.db as IDBAdapter).auth.updateUserAttributes(
        auditorUser._id as DatabaseId,
        { role: "editor", roleIds: ["editor" as DatabaseId] } as never,
        { tenantId: TENANT as DatabaseId, allowPrivilegeEscalation: true } as never,
      ),
    );
    expect(reassigned.success, reassigned.message).toBe(true);

    const rejected = loose(await saveRoles([adminRole, editorRole]));
    expect(rejected.success).toBe(false);
    expect(rejected.error?.code).toBe("ROLE_IN_USE");
    expect(rejected.message).toContain("Content Auditor");
    expect(rejected.message).toMatch(/workflow transition/);
    expect(rejected.message).toContain("posts:t-audit");
    expect(await roleById(CUSTOM_ROLE_ID)).toBeTruthy();
  });

  it("deletes the role once no user or workflow references it", async () => {
    const definition = loose<Record<string, unknown> | null>(
      await (holder.db as IDBAdapter).crud.findOne(
        "workflow_definitions",
        { _id: "wf-posts" } as never,
        { tenantId: TENANT as DatabaseId } as never,
      ),
    );
    expect(definition.success && definition.data).toBeTruthy();

    const updated = loose(
      await (holder.db as IDBAdapter).crud.update(
        "workflow_definitions",
        "wf-posts" as DatabaseId,
        {
          ...(definition.data as Record<string, unknown>),
          transitions: [{ id: "t-audit", from: "draft", to: "audited", label: "Audit & publish" }],
        } as never,
        { tenantId: TENANT as DatabaseId } as never,
      ),
    );
    expect(updated.success, updated.message).toBe(true);
    workflowService.invalidateWorkflowCache();

    const removed = loose(await saveRoles([adminRole, editorRole]));
    expect(removed.success, removed.message).toBe(true);
    expect(await roleById(CUSTOM_ROLE_ID)).toBeUndefined();
    // Tenant B's role was never part of tenant A's save.
    expect((await rolesOf(OTHER_TENANT)).map((role) => String(role._id))).toContain(OTHER_ROLE_ID);
  });

  it("bumps the permission epoch on a role edit through the save path, staling a cached mask", async () => {
    // Restore the custom role via the real access-management save path
    // (`/api/user/update-roles`).
    const seeded = loose(await saveRoles([adminRole, editorRole, customRole()]));
    expect(seeded.success, seeded.message).toBe(true);

    const cachedRoles = await rolesOf(TENANT);
    const probe = {
      _id: "epoch-probe-user",
      email: "epoch-probe@example.test",
      role: CUSTOM_ROLE_ID,
      permissions: [],
      isAdmin: false,
    } as unknown as User;
    const cachedMask = computeUserPermMask(probe, cachedRoles);
    const cachedEpoch = getRoleBitsetVersion();
    expect(hasPermissionBitmask(cachedMask, "collections:read")).toBe(true);

    // The admin removes collections:read from the custom role.
    const edited = loose(
      await saveRoles([
        adminRole,
        editorRole,
        { ...customRole(), permissions: ["workflow:transition"] } as Role,
      ]),
    );
    expect(edited.success, edited.message).toBe(true);
    expect(getRoleBitsetVersion()).toBeGreaterThan(cachedEpoch);

    // The cached bitset stamped with the old epoch is stale: the next request
    // re-resolves the mask and the removed grant is gone.
    const resolution = await resolveSessionPermissions({
      user: probe,
      permMask: cachedMask,
      permRev: cachedEpoch,
      loadRoles: () => rolesOf(TENANT),
    });
    expect(resolution.refreshed).toBe(true);
    expect(hasPermissionBitmask(resolution.permMask as bigint, "collections:read")).toBe(false);
  });
});
