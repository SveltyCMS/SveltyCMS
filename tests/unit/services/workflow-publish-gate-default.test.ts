/**
 * @file tests/unit/services/workflow-publish-gate-default.test.ts
 * @description The builder's "Require review before publishing" switch must reach
 * the stored definition — and a definition saved through the same service call
 * the builder route uses (`POST /api/workflows` → `workflowService.saveWorkflow`)
 * must then refuse a publish that has not reached a final stage.
 *
 * WHY: `gatePublication` existed in the schema, in `saveWorkflow`'s spread and in
 * `assertPublishAllowed`, but nothing in the builder ever sent it, so a pipeline
 * drawn in the GUI gated nothing while the REST API could create a gating one.
 * These cases pin the write side (stored row, not the return value) AND the
 * read side (the gate that row now arms), plus the two "must not regress" cases:
 * `false` still publishes, and a client that omits the key does not become gated.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workflowService } from "@src/services/background/workflow-service";
import type { DatabaseId } from "@src/content/types";
import { nowISODateString } from "@utils/date";
import type { User } from "@src/databases/auth/types";
import type { WorkflowDefinition } from "@src/types/workflow-types";

vi.mock("@src/databases/db", () => ({ dbAdapter: fakeAdapter }));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { logEvent: vi.fn().mockResolvedValue(undefined) },
  AuditEventType: { WORKFLOW_TRANSITION: "workflow.transition" },
}));

const { store, fakeAdapter } = vi.hoisted(() => {
  const store: Record<string, any[]> = {
    workflow_definitions: [],
    workflow_instances: [],
  };
  let counter = 0;

  const matches = (row: Record<string, unknown>, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([key, value]) => row[key] === value);

  const fakeAdapter = {
    crud: {
      findMany: async (collection: string, filter: Record<string, unknown>) => {
        const rows = (store[collection] ?? []).filter((row) => matches(row, filter));
        return { success: true, data: rows.map((row) => ({ ...row })), total: rows.length };
      },
      findOne: async (collection: string, filter: Record<string, unknown>) => {
        const row = (store[collection] ?? []).find((candidate) => matches(candidate, filter));
        return { success: true, data: row ? { ...row } : null };
      },
      insert: async (collection: string, doc: Record<string, unknown>) => {
        counter += 1;
        const stored = { ...doc, _id: doc._id ?? `row-${counter}` };
        store[collection].push(stored);
        return { success: true, data: { ...stored } };
      },
      update: async (collection: string, id: string, doc: Record<string, unknown>) => {
        const index = store[collection].findIndex((row) => row._id === id);
        if (index === -1) return { success: false, error: { message: "not found" } };
        store[collection][index] = { ...store[collection][index], ...doc };
        return { success: true, data: { ...store[collection][index] } };
      },
      updateMany: async (
        collection: string,
        filter: Record<string, unknown>,
        doc: Record<string, unknown>,
      ) => {
        let modifiedCount = 0;
        store[collection] = (store[collection] ?? []).map((row) => {
          if (!matches(row, filter)) return row;
          modifiedCount += 1;
          return { ...row, ...doc };
        });
        return { success: true, data: { modifiedCount } };
      },
      delete: async (collection: string, id: string) => {
        const index = store[collection].findIndex((row) => row._id === id);
        if (index !== -1) store[collection].splice(index, 1);
        return { success: true };
      },
    },
  };

  return { store, fakeAdapter };
});

const ADMIN = {
  _id: "u-admin" as unknown as DatabaseId,
  role: "admin",
  isAdmin: true,
  email: "admin@test.dev",
  permissions: [],
  createdAt: nowISODateString(),
  updatedAt: nowISODateString(),
} as unknown as User;

const EDITOR = {
  _id: "u-editor" as unknown as DatabaseId,
  role: "editor",
  isAdmin: false,
  email: "editor@test.dev",
  permissions: ["collections:read", "collections:update", "workflow:transition"],
  createdAt: nowISODateString(),
  updatedAt: nowISODateString(),
} as unknown as User;

/** Exactly the shape the builder posts (see `saveWorkflow()` in +page.svelte). */
function builderPayload(
  collectionId: string,
  extra: Record<string, unknown> = {},
): WorkflowDefinition {
  return {
    collectionId,
    name: `${collectionId} review`,
    states: [
      { id: "draft", label: "Draft", isInitial: true },
      { id: "review", label: "In review" },
      { id: "published", label: "Published", isFinal: true },
    ],
    transitions: [
      { id: "t1", from: "draft", to: "review" },
      { id: "t2", from: "review", to: "published" },
    ],
    ...extra,
  } as unknown as WorkflowDefinition;
}

/** The STORED row — a return value alone hides a dropped column. */
function storedDefinition(collectionId: string): Record<string, unknown> {
  const row = store.workflow_definitions.find((r) => r.collectionId === collectionId);
  if (!row) throw new Error(`no stored definition for ${collectionId}`);
  return row;
}

describe("publish gate is settable from the builder and persisted", () => {
  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    workflowService.invalidateWorkflowCache();
  });

  it("persists gatePublication=true and then refuses a publish before the final stage", async () => {
    const saved = await workflowService.saveWorkflow(
      builderPayload("Posts", { gatePublication: true }),
      ADMIN,
      undefined,
    );
    expect(saved.gatePublication).toBe(true);
    // The stored row is the contract with every engine (0/1 on sqlite, BOOLEAN
    // on mariadb/postgres): assert what was written, not what was returned.
    expect(storedDefinition("Posts").gatePublication).toBe(true);

    const instance = await workflowService.initializeWorkflow("entry-1", "Posts", undefined);
    expect(instance?.currentState).toBe("draft");

    await expect(
      workflowService.assertPublishAllowed("Posts", undefined, EDITOR, "entry-1"),
    ).rejects.toMatchObject({ code: "WORKFLOW_PUBLISH_GATE", status: 403 });
  });

  it("allows the publish once the enrolled entry sits in a final stage", async () => {
    await workflowService.saveWorkflow(
      builderPayload("Posts", { gatePublication: true }),
      ADMIN,
      undefined,
    );
    await workflowService.initializeWorkflow("entry-done", "Posts", undefined);
    // Advance the stored row the way a reviewer's approval would leave it.
    const row = store.workflow_instances.find((i) => i.entryId === "entry-done");
    row!.currentState = "published";

    await expect(
      workflowService.assertPublishAllowed("Posts", undefined, EDITOR, "entry-done"),
    ).resolves.toBeUndefined();
  });

  it("still allows the publish when the builder saved gatePublication=false", async () => {
    const saved = await workflowService.saveWorkflow(
      builderPayload("Pages", { gatePublication: false }),
      ADMIN,
      undefined,
    );
    expect(saved.gatePublication).toBe(false);
    expect(storedDefinition("Pages").gatePublication).toBe(false);

    await workflowService.initializeWorkflow("page-1", "Pages", undefined);
    await expect(
      workflowService.assertPublishAllowed("Pages", undefined, EDITOR, "page-1"),
    ).resolves.toBeUndefined();
  });

  it("does not gate a definition saved without the key (legacy API client)", async () => {
    const saved = await workflowService.saveWorkflow(builderPayload("Legacy"), ADMIN, undefined);
    expect(saved.gatePublication).toBe(false);
    expect(storedDefinition("Legacy").gatePublication).not.toBe(true);

    await workflowService.initializeWorkflow("legacy-1", "Legacy", undefined);
    await expect(
      workflowService.assertPublishAllowed("Legacy", undefined, EDITOR, "legacy-1"),
    ).resolves.toBeUndefined();
  });

  it("lets an admin disarm an armed definition on the next save", async () => {
    const first = await workflowService.saveWorkflow(
      builderPayload("News", { gatePublication: true }),
      ADMIN,
      undefined,
    );
    const second = await workflowService.saveWorkflow(
      { ...builderPayload("News", { gatePublication: false }), _id: first._id },
      ADMIN,
      undefined,
    );

    expect(second.gatePublication).toBe(false);
    expect(storedDefinition("News").gatePublication).toBe(false);
    await workflowService.initializeWorkflow("news-1", "News", undefined);
    await expect(
      workflowService.assertPublishAllowed("News", undefined, EDITOR, "news-1"),
    ).resolves.toBeUndefined();
  });
});
