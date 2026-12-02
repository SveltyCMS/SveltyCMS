/**
 * @file tests/integration/workflow-definition-migration.test.ts
 * @description Definition edit/delete must not strand enrolled entries (real SQLite).
 *
 * Before this fix, saving a definition that re-issued a stage id left the entries
 * enrolled in that stage with zero transitions — the publish gate refused them
 * forever and no UI action could move them. This suite drives the real service
 * against a provisioned adapter:
 *
 * 1. enrol -> submit -> definition edit (stage id re-issued, label kept) -> the
 *    instance follows the stage, keeps its trail and stays publishable;
 * 2. a stranded row (stage the definition never had) is reported by the repair
 *    sweep in dry-run, written on apply, and idempotent on the next run;
 * 3. deleting a definition with enrolled entries is refused with
 *    409 WORKFLOW_HAS_ENROLLED_INSTANCES; `force` deletes and marks them.
 */
import "../../src/utils/v8-shim";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, unlinkSync } from "node:fs";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import { setGlobal } from "@utils/native-utils";
import { WORKFLOW_NEEDS_MIGRATION } from "@src/services/background/workflow-migration";
import { workflowService } from "@src/services/background/workflow-service";
import type { Role, User } from "@src/databases/auth/types";
import type { WorkflowDefinition } from "@src/types/workflow-types";

const GLOBAL_ADAPTER_KEY = "__DB_ADAPTER_INSTANCE__";
const GLOBAL_BOOT_PHASE_KEY = "__BOOT_PHASE__";
const GLOBAL_INIT_PROMISE_KEY = "__DB_INIT_PROMISE__";

const DB_DIR = "config/test-database";
const DB_PATH = `${DB_DIR}/workflow-definition-migration.sqlite`;
const TENANT = "migration-tenant";
const COLLECTION = "posts";
const WORKFLOW_ID = "wf-migration";

const ROLE_EDITOR: Role = {
  _id: "editor" as DatabaseId,
  name: "Editor",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "workflow:transition"],
} as Role;

const AUTHOR = {
  _id: "u-author" as unknown as DatabaseId,
  role: "editor",
  isAdmin: false,
  email: "author@probe.dev",
  permissions: [...(ROLE_EDITOR.permissions ?? [])],
} as unknown as User;

const ADMIN = {
  _id: "u-admin" as unknown as DatabaseId,
  role: "admin",
  isAdmin: true,
  email: "admin@probe.dev",
  permissions: [],
} as unknown as User;

const definitionV1: WorkflowDefinition = {
  _id: WORKFLOW_ID,
  tenantId: TENANT,
  collectionId: COLLECTION,
  name: "Posts workflow",
  gatePublication: true,
  states: [
    { id: "draft", label: "Draft", isInitial: true },
    { id: "review", label: "In review" },
    { id: "published", label: "Published", isFinal: true },
  ],
  transitions: [
    { id: "t-submit", from: "draft", to: "review", label: "Submit" },
    { id: "t-publish", from: "review", to: "published", label: "Publish" },
  ],
} as unknown as WorkflowDefinition;

// Same definition after an edit that re-issued the review stage id ("review-v2")
// while keeping its label — exactly what a builder save does.
const definitionV2: WorkflowDefinition = {
  ...definitionV1,
  states: [
    { id: "draft", label: "Draft", isInitial: true },
    { id: "review-v2", label: "In review" },
    { id: "published", label: "Published", isFinal: true },
  ],
  transitions: [
    { id: "t-submit2", from: "draft", to: "review-v2", label: "Submit" },
    { id: "t-publish2", from: "review-v2", to: "published", label: "Publish" },
  ],
} as unknown as WorkflowDefinition;

let db: (IDBAdapter & { provision: () => Promise<void> }) | null = null;

async function instanceRow(entryId: string): Promise<any> {
  const result = await (db as IDBAdapter).crud.findMany(
    "workflow_instances",
    { entryId, collectionId: COLLECTION } as any,
    { tenantId: TENANT as unknown as DatabaseId, bypassCache: true } as any,
  );
  return (result as any)?.data?.[0];
}

async function errorOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to be refused, but it resolved");
}

beforeAll(async () => {
  mkdirSync(DB_DIR, { recursive: true });
  try {
    unlinkSync(DB_PATH);
  } catch {}

  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  const adapter = new SQLiteAdapter() as unknown as IDBAdapter & {
    provision: () => Promise<void>;
  };
  const connected = await adapter.connect(DB_PATH);
  if (!(connected as any).success) {
    throw new Error(`probe DB connect failed: ${(connected as any).message}`);
  }
  await adapter.provision();
  db = adapter;
  setGlobal(GLOBAL_ADAPTER_KEY, adapter);
  setGlobal(GLOBAL_BOOT_PHASE_KEY, "READY");
  setGlobal(GLOBAL_INIT_PROMISE_KEY, Promise.resolve({ adapter, auth: null }));
  workflowService.invalidateWorkflowCache();
}, 120_000);

afterAll(async () => {
  if (db?.isConnected?.()) await db.disconnect();
  try {
    unlinkSync(DB_PATH);
  } catch {}
});

describe("workflow definition edit — enrolled entries are migrated", () => {
  it("keeps an entry publishable after the stage was re-issued", async () => {
    const created = await workflowService.saveWorkflow(definitionV1, ADMIN, TENANT);
    expect(created._id).toBe(WORKFLOW_ID);
    // Nothing enrolled yet: the pass runs but has nothing to map.
    expect(created.migration?.scanned ?? 0).toBe(0);

    // Enrol + submit: the entry now sits in "review".
    await workflowService.transition(
      "entry-1",
      "draft",
      AUTHOR,
      [ROLE_EDITOR],
      TENANT,
      undefined,
      undefined,
      COLLECTION,
    );
    await workflowService.transition("entry-1", "review", AUTHOR, [ROLE_EDITOR], TENANT);
    const before = await instanceRow("entry-1");
    expect(before.currentState).toBe("review");
    expect(before.history).toHaveLength(1); // enrolment itself is not a decision

    // The edit that used to strand the entry.
    const saved = await workflowService.saveWorkflow(definitionV2, ADMIN, TENANT);
    expect(saved.migration).toBeTruthy();
    expect(saved.migration).toMatchObject({
      scanned: 1,
      migrated: 1,
      flagged: 0,
      unchanged: 0,
      conflicts: 0,
    });

    // The instance followed its stage by label, trail intact.
    const after = await instanceRow("entry-1");
    expect(after.currentState).toBe("review-v2");
    expect(after.history).toHaveLength(2);
    expect(after.history[1]).toMatchObject({
      fromState: "review",
      toState: "review-v2",
    });

    // ... and it is still publishable by a reviewer: a legal transition exists and the gate opens.
    const REVIEWER = {
      ...AUTHOR,
      _id: "u-reviewer-mig" as unknown as User["_id"],
      email: "reviewer@test.dev",
    };
    const options = workflowService.getTransitionOptions(
      (await workflowService.getWorkflowForCollection(COLLECTION, TENANT)) as WorkflowDefinition,
      await workflowService.getWorkflowInstance("entry-1", TENANT, COLLECTION),
      REVIEWER,
      [ROLE_EDITOR],
    );
    expect(options.some((option: any) => option.to === "published" && option.allowed)).toBe(true);

    await workflowService.transition("entry-1", "published", REVIEWER, [ROLE_EDITOR], TENANT);
    await expect(
      workflowService.assertPublishAllowed(COLLECTION, TENANT, AUTHOR, "entry-1"),
    ).resolves.toBeUndefined();
  });
});

describe("repair sweep", () => {
  it("reports, applies and then skips a stranded instance", async () => {
    // A row stranded by an edit made before this migration existed: its stage is
    // in no definition at all.
    const seeded = await (db as IDBAdapter).crud.insert(
      "workflow_instances",
      {
        entryId: "ghost-1",
        collectionId: COLLECTION,
        tenantId: TENANT,
        currentState: "ghost-stage",
        history: [],
      } as any,
      { tenantId: TENANT as unknown as DatabaseId } as any,
    );
    expect((seeded as any).success).toBe(true);

    const dry = await workflowService.repairStrandedInstances({ tenantId: TENANT, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.details.filter((detail) => detail.entryId === "ghost-1")).toEqual([
      expect.objectContaining({
        fromState: "ghost-stage",
        toState: WORKFLOW_NEEDS_MIGRATION,
        reason: "unknown-stage",
      }),
    ]);
    // Dry-run: nothing written.
    expect((await instanceRow("ghost-1")).currentState).toBe("ghost-stage");

    const applied = await workflowService.repairStrandedInstances({
      tenantId: TENANT,
      dryRun: false,
    });
    expect(applied.flagged).toBeGreaterThanOrEqual(1);
    expect(applied.conflicts).toBe(0);
    const repaired = await instanceRow("ghost-1");
    expect(repaired.currentState).toBe(WORKFLOW_NEEDS_MIGRATION);
    expect(repaired.history).toHaveLength(1);
    expect(repaired.history[0]).toMatchObject({ fromState: "ghost-stage" });
    expect(String(repaired.history[0].comment)).toContain("no longer exists");

    // Idempotent: the second pass counts it, does not rewrite it.
    const again = await workflowService.repairStrandedInstances({
      tenantId: TENANT,
      dryRun: false,
    });
    expect(again.alreadyFlagged).toBeGreaterThanOrEqual(1);
    expect(again.details.some((detail) => detail.entryId === "ghost-1")).toBe(false);
    expect((await instanceRow("ghost-1")).history).toHaveLength(1);
  });
});

describe("workflow definition delete — enrolled entries", () => {
  it("refuses while entries are enrolled and flags them on force", async () => {
    await workflowService.transition(
      "entry-2",
      "draft",
      AUTHOR,
      [ROLE_EDITOR],
      TENANT,
      undefined,
      undefined,
      COLLECTION,
    );
    const enrolledBefore = (await instanceRow("entry-2")).currentState;
    expect(enrolledBefore).toBe("draft");

    const refused = await errorOf(workflowService.deleteWorkflow(WORKFLOW_ID, ADMIN, TENANT));
    expect(refused.status).toBe(409);
    expect(refused.code).toBe("WORKFLOW_HAS_ENROLLED_INSTANCES");
    expect(refused.details?.enrolled).toBeGreaterThanOrEqual(1);
    // Refusal is side-effect free: definition and instances intact.
    expect(await workflowService.getWorkflowForCollection(COLLECTION, TENANT)).toBeTruthy();
    expect((await instanceRow("entry-2")).currentState).toBe("draft");

    const forced = await workflowService.deleteWorkflow(WORKFLOW_ID, ADMIN, TENANT, {
      force: true,
    });
    expect(forced.enrolled).toBeGreaterThanOrEqual(1);
    expect(forced.flagged).toBeGreaterThanOrEqual(1);
    expect(await workflowService.getWorkflowForCollection(COLLECTION, TENANT)).toBeFalsy();

    const flagged = await instanceRow("entry-2");
    expect(flagged.currentState).toBe(WORKFLOW_NEEDS_MIGRATION);
    // The trail is kept — the entry did not lose its history with the definition.
    expect(flagged.history.length).toBeGreaterThanOrEqual(1);
    expect(flagged.history.at(-1)).toMatchObject({
      fromState: "draft",
      toState: WORKFLOW_NEEDS_MIGRATION,
    });

    // Deleting again is an idempotent no-op, not a 409 loop for the admin.
    const again = await workflowService.deleteWorkflow(WORKFLOW_ID, ADMIN, TENANT);
    expect(again).toEqual({ enrolled: 0, flagged: 0 });
    expect((await instanceRow("entry-2")).currentState).toBe(WORKFLOW_NEEDS_MIGRATION);
  });
});
