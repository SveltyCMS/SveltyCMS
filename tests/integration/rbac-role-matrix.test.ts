/**
 * @file tests/integration/rbac-role-matrix.test.ts
 * @description
 * Generated role × permission matrix for the built-in RBAC lane, plus a
 * negative matrix that drives the actions a role must NOT be able to perform
 * through the real enforcement entry points and proves the stored row did not
 * move.
 *
 * WHY: every authorization surface (hook, SDK, API dispatcher, media handler,
 * workflow service) resolves through `hasPermissionWithRoles`, which is fed by
 * `DEFAULT_ROLE_GRANTS`. A grant that silently changes, or a gate that checks a
 * different id than the catalog documents, is invisible until someone 403s in
 * production. This spec pins both directions:
 *
 * 1. POSITIVE/NEGATIVE MATRIX — for every role in `default-roles.ts` and every
 *    id in `PERMISSION_CATALOG`, the evaluator's answer must equal the grant
 *    table (aliases resolved, admin = everything).
 * 2. ENDPOINT GATE MATRIX — the same roles against the dispatcher gate
 *    (`_checkEndpointPermission`) for a table of namespace/method probes with
 *    expectations written independently of the grants.
 * 3. NEGATIVE MATRIX WITH DB ROWS — guest/reviewer media deletion, editor
 *    publish behind a review workflow and guest workflow transitions are all
 *    refused (403) AND the row re-read afterwards is byte-identical; the
 *    positive control shows the same call DOES move the row for a role that
 *    holds the grant, so the assertion cannot pass vacuously.
 *
 * The DB-backed cases use a real file SQLite adapter provisioned in-test (the
 * same zero-mock harness as `tests/integration/workflow-transition-concurrency.test.ts`),
 * not a fake, so the "row unchanged" claim is about stored data.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, unlinkSync } from "node:fs";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import {
  DEFAULT_ROLE_GRANTS,
  PERMISSION_CATALOG,
  PERMISSION_CATALOG_BY_ID,
  resolvePermissionId,
} from "@src/databases/auth/permission-catalog";
import { defaultRoles, getDefaultRoles } from "@src/databases/auth/default-roles";
import { _checkEndpointPermission } from "@src/routes/api/[...path]/+server";
import { handleMediaPostDelete } from "@src/routes/api/[...path]/handlers/media";
import { workflowService } from "@src/services/background/workflow-service";
import { setGlobal } from "@utils/native-utils";

// ── Roles under test ────────────────────────────────────────────────────────

/** Every role the CMS ships, with admin expanded to the full permission list. */
const ROLES: Role[] = getDefaultRoles();
const ROLE_IDS = defaultRoles.map((role) => String(role._id));

/** Grants a role actually holds, canonicalised so aliases count for their gate. */
const canonicalGrants = (role: Role): Set<string> =>
  new Set((role.permissions ?? []).map((id) => resolvePermissionId(id)));

/**
 * The documented grant: admin is a superuser, every other role is exactly its
 * `DEFAULT_ROLE_GRANTS` list (alias-resolved).
 */
function expectedGrant(role: Role, permissionId: string): boolean {
  if (role.isAdmin) return true;
  const grants = canonicalGrants(role);
  if (grants.has(resolvePermissionId(permissionId))) return true;
  // A role may also hold the raw alias of the permission under test.
  return (role.permissions ?? []).includes(permissionId);
}

/** A session user for a role — no per-user overrides, so the role drives the answer. */
function userFor(role: Role): User {
  return {
    _id: `matrix-${String(role._id)}` as unknown as DatabaseId,
    role: String(role._id),
    email: `${String(role._id)}@matrix.test`,
    isAdmin: role.isAdmin === true,
    permissions: [],
  } as unknown as User;
}

// isolation: shared — own SQLite adapter; dispatcher probes never reach the shared server
describe("RBAC role × permission matrix", () => {
  it("covers every built-in role and every catalog permission", () => {
    expect(ROLE_IDS).toEqual(["admin", "developer", "editor", "reviewer", "guest"]);
    expect(PERMISSION_CATALOG.length).toBeGreaterThan(90);
    // Every grant a role holds must be a catalog id (or a documented alias).
    for (const [roleId, grants] of Object.entries(DEFAULT_ROLE_GRANTS)) {
      for (const grant of grants) {
        expect(
          PERMISSION_CATALOG_BY_ID.has(resolvePermissionId(grant)),
          `${roleId} grants unknown permission "${grant}"`,
        ).toBe(true);
      }
    }
  });

  for (const role of ROLES) {
    it(`${String(role._id)}: can/cannot for all ${PERMISSION_CATALOG.length} permissions`, () => {
      const user = userFor(role);
      let allowed = 0;
      for (const permission of PERMISSION_CATALOG) {
        const granted = hasPermissionWithRoles(user, permission.id, ROLES);
        const expected = expectedGrant(role, permission.id);
        if (expected) allowed += 1;
        expect(
          granted,
          `${String(role._id)} ${granted ? "unexpectedly has" : "is missing"} "${permission.id}"`,
        ).toBe(expected);
      }
      // Sanity: every role (including guest) holds at least one grant, and only
      // admin holds them all.
      if (role.isAdmin) {
        expect(allowed).toBe(PERMISSION_CATALOG.length);
      } else {
        expect(allowed).toBeGreaterThan(0);
        expect(allowed).toBeLessThan(PERMISSION_CATALOG.length);
      }
    });
  }

  it("resolves aliases to their canonical gate (collections:create ⇒ collections:write)", () => {
    const editor = ROLES.find((role) => String(role._id) === "editor")!;
    const guest = ROLES.find((role) => String(role._id) === "guest")!;
    expect(hasPermissionWithRoles(userFor(editor), "collections:write", ROLES)).toBe(true);
    expect(hasPermissionWithRoles(userFor(editor), "collections:create", ROLES)).toBe(true);
    expect(hasPermissionWithRoles(userFor(guest), "collections:write", ROLES)).toBe(false);
  });
});

// ── API dispatcher gate ─────────────────────────────────────────────────────

type EndpointProbe = {
  namespace: string;
  method: string;
  segments: string[];
  /** What the gate must answer, written from the grant table — not from the gate. */
  allowed: Record<string, boolean>;
};

/**
 * Independent expectations for the dispatcher gate. `user:write` is the user
 * management gate: only admin holds it, so an editor holding the broader
 * `user:manage` grant is still refused by the dispatcher today (documented
 * behaviour, pinned here rather than silently changed by a test lane).
 */
const ENDPOINT_PROBES: EndpointProbe[] = [
  {
    namespace: "user",
    method: "POST",
    segments: ["user"],
    allowed: { admin: true, developer: false, editor: false, reviewer: false, guest: false },
  },
  {
    namespace: "media",
    method: "DELETE",
    segments: ["media", "asset-1"],
    allowed: { admin: true, developer: true, editor: true, reviewer: false, guest: false },
  },
  {
    namespace: "media",
    method: "POST",
    segments: ["media", "upload"],
    allowed: { admin: true, developer: true, editor: true, reviewer: false, guest: false },
  },
  {
    namespace: "system-settings",
    method: "POST",
    segments: ["system-settings"],
    allowed: { admin: true, developer: false, editor: false, reviewer: false, guest: false },
  },
  {
    namespace: "collections",
    method: "POST",
    segments: ["collections", "new-collection"],
    allowed: { admin: true, developer: true, editor: true, reviewer: false, guest: false },
  },
  {
    namespace: "workflows",
    method: "POST",
    segments: ["workflows", "transition"],
    allowed: { admin: true, developer: true, editor: true, reviewer: true, guest: false },
  },
];

describe("API dispatcher role × endpoint gate", () => {
  for (const role of ROLES) {
    it(`${String(role._id)}: endpoint gate matches the grant table`, () => {
      const user = userFor(role);
      for (const probe of ENDPOINT_PROBES) {
        const label = `${probe.method} /api/${probe.segments.join("/")}`;
        const expected = probe.allowed[String(role._id)];
        expect(
          _checkEndpointPermission(user, ROLES, probe.method, probe.namespace, probe.segments),
          `${String(role._id)} ${label}`,
        ).toBe(expected);
      }
    });
  }

  it("fails closed for an unmapped namespace", () => {
    const editor = ROLES.find((role) => String(role._id) === "editor")!;
    expect(
      _checkEndpointPermission(userFor(editor), ROLES, "GET", "not-a-namespace", [
        "not-a-namespace",
      ]),
    ).toBe(false);
  });
});

// ── DB-backed negative matrix ───────────────────────────────────────────────

const DB_DIR = "config/test-database";
const DB_PATH = `${DB_DIR}/rbac-lane6-matrix.sqlite`;
const TENANT = "rbac-matrix-tenant";
const COLLECTION = "rbac_matrix_posts";
const MEDIA_ID = "0190a5b2-0000-7000-8000-000000000003";
const ENTRY_ID = "0190a5b2-0000-7000-8000-000000000001";
const INSTANCE_ID = "0190a5b2-0000-7000-8000-000000000002";

type Settlement = { ok: true } | { ok: false; status: number; code: string; message: string };

function settle(promise: Promise<unknown>): Promise<Settlement> {
  return promise.then(
    () => ({ ok: true }) as Settlement,
    (error: any) =>
      ({
        ok: false,
        status: Number(error?.status ?? 0),
        code: String(error?.code ?? ""),
        message: String(error?.message ?? error),
      }) as Settlement,
  );
}

const roleOf = (id: string): Role => ROLES.find((role) => String(role._id) === id)!;

let adapter: IDBAdapter & { provision: () => Promise<void> };

/** Real delete through the adapter: if the gate ever opened, the row would go. */
function mediaCms() {
  return {
    db: adapter,
    media: {
      delete: (id: string, options: { tenantId: DatabaseId }) =>
        adapter.crud.delete("media_items", id as DatabaseId, options),
      getPublishedReferences: async () => [],
    },
  } as never;
}

function mediaEvent(user: User | null) {
  return {
    request: { json: async () => ({ id: MEDIA_ID }) },
    url: new URL(`http://localhost/api/media/${MEDIA_ID}`),
    locals: { user, isAdmin: user?.isAdmin === true, roles: ROLES, tenantId: TENANT },
    getClientAddress: () => "127.0.0.1",
  } as never;
}

async function readMediaRow() {
  const result = await adapter.crud.findById(
    "media_items",
    MEDIA_ID as DatabaseId,
    {
      tenantId: TENANT as unknown as DatabaseId,
    } as never,
  );
  return result.success ? ((result.data as unknown as Record<string, unknown>) ?? null) : null;
}

async function seedMediaRow() {
  await adapter.crud.delete(
    "media_items",
    MEDIA_ID as DatabaseId,
    {
      tenantId: TENANT as unknown as DatabaseId,
    } as never,
  );
  const inserted = await adapter.crud.insert(
    "media_items",
    {
      _id: MEDIA_ID,
      filename: "asset-1.jpg",
      originalFilename: "asset-1.jpg",
      hash: "hash-asset-1",
      path: "/files/asset-1.jpg",
      mimeType: "image/jpeg",
      size: 1024,
      createdBy: "matrix-seed",
      updatedBy: "matrix-seed",
      tenantId: TENANT,
    } as never,
    { tenantId: TENANT as unknown as DatabaseId } as never,
  );
  expect(inserted.success, `seed media row failed: ${(inserted as any).error?.message}`).toBe(true);
}

async function readEntryRow(entryId: string) {
  const result = await adapter.crud.findOne(
    COLLECTION,
    { _id: entryId } as never,
    { tenantId: TENANT as unknown as DatabaseId } as never,
  );
  return result.success ? ((result.data as unknown as Record<string, unknown>) ?? null) : null;
}

async function readWorkflowRow(entryId: string) {
  const result = await adapter.crud.findMany(
    "workflow_instances",
    { entryId, collectionId: COLLECTION } as never,
    { tenantId: TENANT as unknown as DatabaseId, bypassCache: true } as never,
  );
  return (result as any)?.data?.[0] ?? null;
}

beforeAll(async () => {
  mkdirSync(DB_DIR, { recursive: true });
  try {
    unlinkSync(DB_PATH);
  } catch {
    /* fresh run */
  }

  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  const sqlite = new SQLiteAdapter() as unknown as typeof adapter;
  const connected = await sqlite.connect(DB_PATH);
  if (!(connected as any).success) {
    throw new Error(`rbac matrix DB connect failed: ${(connected as any).message}`);
  }
  await sqlite.provision();
  adapter = sqlite;
  // The workflow service and the media handler resolve the adapter through the
  // same global slot the boot sequence fills.
  setGlobal("__DB_ADAPTER_INSTANCE__", adapter);
  setGlobal("__BOOT_PHASE__", "READY");
  setGlobal("__DB_INIT_PROMISE__", Promise.resolve({ adapter, auth: null }));

  // Content collection with a publication status, so "publish denied" can be
  // re-read as a stored status that did not move.
  await adapter.collection.createModel({
    _id: COLLECTION,
    name: COLLECTION,
    fields: [
      { db_fieldName: "title", type: "string", widget: { Name: "Input" } },
      { db_fieldName: "status", type: "string", widget: { Name: "Input" } },
    ],
  } as never);

  // Gated review workflow: publishing requires reaching a final stage.
  const definition = await adapter.crud.insert(
    "workflow_definitions",
    {
      _id: "rbac-matrix-wf",
      tenantId: TENANT,
      collectionId: COLLECTION,
      name: "Matrix review",
      gatePublication: true,
      states: [
        { id: "draft", label: "Draft", isInitial: true },
        { id: "review", label: "In review" },
        { id: "approved", label: "Approved" },
        { id: "published", label: "Published", isFinal: true },
      ],
      transitions: [
        { id: "t-submit", from: "draft", to: "review", label: "Submit" },
        {
          id: "t-approve",
          from: "review",
          to: "approved",
          label: "Approve",
          requiredRole: ["reviewer"],
        },
        { id: "t-publish", from: "approved", to: "published", label: "Publish" },
      ],
    } as never,
    { tenantId: TENANT as unknown as DatabaseId } as never,
  );
  expect(
    (definition as any).success,
    `definition insert failed: ${JSON.stringify((definition as any).error ?? definition)}`,
  ).toBe(true);

  const entry = await adapter.crud.insert(
    COLLECTION,
    { _id: ENTRY_ID, title: "Draft post", status: "draft", tenantId: TENANT } as never,
    { tenantId: TENANT as unknown as DatabaseId } as never,
  );
  expect(
    (entry as any).success,
    `entry insert failed: ${JSON.stringify((entry as any).error ?? entry)}`,
  ).toBe(true);

  const instance = await adapter.crud.insert(
    "workflow_instances",
    {
      _id: INSTANCE_ID,
      tenantId: TENANT,
      collectionId: COLLECTION,
      entryId: ENTRY_ID,
      currentState: "review",
      history: [],
      assigneeId: null,
    } as never,
    { tenantId: TENANT as unknown as DatabaseId } as never,
  );
  expect((instance as any).success).toBe(true);
  workflowService.invalidateWorkflowCache();
}, 120_000);

afterAll(async () => {
  // The media handler fires its audit write through the batcher; let the queue
  // drain before closing the handle, otherwise bun reports a post-suite
  // "closed database" error that is not a test failure.
  await new Promise((resolve) => setTimeout(resolve, 150));
  if (adapter?.isConnected?.()) await adapter.disconnect();
  try {
    unlinkSync(DB_PATH);
  } catch {
    /* already gone */
  }
});

describe("negative matrix: denied action leaves the stored row untouched", () => {
  // F-019: the admin publish gate performs the documented override, moving the
  // instance to its final state and writing history. Reset the seeded row before
  // each case so the transition assertions start from the `review` state.
  beforeEach(async () => {
    await adapter.crud.update(
      "workflow_instances",
      INSTANCE_ID as unknown as DatabaseId,
      { currentState: "review", history: [], assigneeId: null } as never,
      { tenantId: TENANT as unknown as DatabaseId } as never,
    );
    workflowService.invalidateWorkflowCache();
  });

  it("guest cannot delete media (403) and the asset row survives", async () => {
    await seedMediaRow();
    const before = await readMediaRow();
    expect(before?.filename).toBe("asset-1.jpg");

    const outcome = await settle(
      handleMediaPostDelete(mediaEvent(userFor(roleOf("guest"))), mediaCms(), TENANT as never),
    );
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });

    const after = await readMediaRow();
    expect(after).toEqual(before);
  });

  it("reviewer cannot delete media (403) and the asset row survives", async () => {
    await seedMediaRow();
    const before = await readMediaRow();

    const outcome = await settle(
      handleMediaPostDelete(mediaEvent(userFor(roleOf("reviewer"))), mediaCms(), TENANT as never),
    );
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
    expect(await readMediaRow()).toEqual(before);
  });

  it("editor CAN delete media — positive control for the row-unchanged assertion", async () => {
    await seedMediaRow();
    expect(await readMediaRow()).not.toBeNull();

    const outcome = await settle(
      handleMediaPostDelete(mediaEvent(userFor(roleOf("editor"))), mediaCms(), TENANT as never),
    );
    expect(outcome.ok, `expected editor delete to pass the gate: ${JSON.stringify(outcome)}`).toBe(
      true,
    );
    expect(await readMediaRow()).toBeNull();
  });

  it("editor cannot publish gated content (403 WORKFLOW_PUBLISH_GATE) and status stays draft", async () => {
    const entryBefore = await readEntryRow(ENTRY_ID);
    const instanceBefore = await readWorkflowRow(ENTRY_ID);
    expect(entryBefore?.status).toBe("draft");

    const outcome = await settle(
      workflowService.assertPublishAllowed(COLLECTION, TENANT, userFor(roleOf("editor")), ENTRY_ID),
    );
    expect(outcome).toMatchObject({
      ok: false,
      status: 403,
      code: "WORKFLOW_PUBLISH_GATE",
    });

    expect(await readEntryRow(ENTRY_ID)).toEqual(entryBefore);
    expect(await readWorkflowRow(ENTRY_ID)).toEqual(instanceBefore);
  });

  it("admin passes the same publish gate — positive control", async () => {
    const outcome = await settle(
      workflowService.assertPublishAllowed(COLLECTION, TENANT, userFor(roleOf("admin")), ENTRY_ID),
    );
    expect(outcome.ok, `admin must bypass the gate: ${JSON.stringify(outcome)}`).toBe(true);
  });

  it("guest cannot start a workflow transition (403) and history does not grow", async () => {
    const before = await readWorkflowRow(ENTRY_ID);
    const outcome = await settle(
      workflowService.transition(
        ENTRY_ID,
        "approved",
        userFor(roleOf("guest")),
        [roleOf("guest")],
        TENANT,
        undefined,
        undefined,
        COLLECTION,
      ),
    );
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
    expect(await readWorkflowRow(ENTRY_ID)).toEqual(before);
  });

  it("editor cannot run a reviewer-only step (403) and history does not grow", async () => {
    const before = await readWorkflowRow(ENTRY_ID);
    const outcome = await settle(
      workflowService.transition(
        ENTRY_ID,
        "approved",
        userFor(roleOf("editor")),
        [roleOf("editor")],
        TENANT,
        undefined,
        undefined,
        COLLECTION,
      ),
    );
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
    expect(await readWorkflowRow(ENTRY_ID)).toEqual(before);
  });

  it("reviewer CAN run the same step — positive control moves the row", async () => {
    const before = await readWorkflowRow(ENTRY_ID);
    const outcome = await settle(
      workflowService.transition(
        ENTRY_ID,
        "approved",
        userFor(roleOf("reviewer")),
        [roleOf("reviewer")],
        TENANT,
        undefined,
        undefined,
        COLLECTION,
      ),
    );
    expect(outcome.ok, `reviewer transition must commit: ${JSON.stringify(outcome)}`).toBe(true);
    const after = await readWorkflowRow(ENTRY_ID);
    expect(after?.currentState).toBe("approved");
    expect((after?.history ?? []).length).toBe((before?.history ?? []).length + 1);
  });
});
