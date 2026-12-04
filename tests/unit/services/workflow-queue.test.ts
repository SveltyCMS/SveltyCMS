/**
 * @file tests/unit/services/workflow-queue.test.ts
 * @description Direct unit tests for the extracted cold read-only workflow query,
 * review queue aggregation, and actor-enrichment helpers in `workflow-queue.ts`.
 *
 * Features:
 * - Row normalization for SQL JSON-string columns (`normalizeWorkflowDefinition`, `normalizeWorkflowInstance`)
 * - Localized entry title extraction (`readLocalizedString`, `extractEntryTitle`)
 * - Historic double-enrolment deduplication and tenant scoping (`deduplicateLatestInstances`)
 * - Missing-table fail-open behavior (`listWorkflowDefinitions`, `listWorkflowInstances`, `findLatestWorkflowInstance`)
 * - Distinct actor name lookup with auth-adapter fallback (`resolveWorkflowActorNames`)
 * - End-to-end review queue aggregation via injected transition evaluator (`queryPendingReviewQueue`)
 */

import { describe, expect, it, vi } from "vitest";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import type {
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowTransitionOption,
} from "@src/types/workflow-types";
import { nowISODateString } from "@utils/date";
import {
  WORKFLOW_DEFINITIONS_COLLECTION,
  WORKFLOW_INSTANCES_COLLECTION,
  deduplicateLatestInstances,
  extractEntryTitle,
  findLatestWorkflowInstance,
  listWorkflowDefinitions,
  listWorkflowInstances,
  normalizeWorkflowDefinition,
  normalizeWorkflowInstance,
  queryPendingReviewQueue,
  readLocalizedString,
  resolveWorkflowActorNames,
  resolveWorkflowEntryAuthorId,
} from "@src/services/background/workflow-queue";

const REVIEWER: User = {
  _id: "u-reviewer" as DatabaseId,
  role: "reviewer",
  isAdmin: false,
  email: "reviewer@test.dev",
  permissions: ["workflow:transition"],
  createdAt: nowISODateString(),
  updatedAt: nowISODateString(),
};

const REVIEWER_ROLE: Role = {
  _id: "reviewer" as DatabaseId,
  name: "reviewer",
  permissions: ["workflow:transition"],
};

describe("workflow-queue normalization and title helpers", () => {
  it("normalizes SQL JSON-string states, transitions, history, and integer gatePublication", () => {
    const def = normalizeWorkflowDefinition({
      id: "wf-sql-1",
      collectionId: "articles",
      gatePublication: 1,
      states: JSON.stringify([{ id: "draft", label: "Draft", color: "#fff", isInitial: true }]),
      transitions: JSON.stringify([{ id: "t1", from: "draft", to: "done", label: "Finish" }]),
    });

    expect(def._id).toBe("wf-sql-1");
    expect(def.name).toBe("articles");
    expect(def.gatePublication).toBe(true);
    expect(def.states).toHaveLength(1);
    expect(def.transitions).toHaveLength(1);

    const inst = normalizeWorkflowInstance({
      id: "inst-sql-1",
      entryId: "e-1",
      collectionId: "articles",
      currentState: "review",
      assigneeId: "u-rev",
      history: JSON.stringify([
        { fromState: "draft", toState: "review", userId: "u-ed", timestamp: 1234 },
      ]),
    });

    expect(inst._id).toBe("inst-sql-1");
    expect(inst.assigneeId).toBe("u-rev");
    expect(inst.history).toHaveLength(1);
    expect(inst.history[0]?.timestamp).toBe(1234);
  });

  it("extracts localized and nested titles with fallback order title -> name -> slug -> fallback", () => {
    expect(readLocalizedString({ de: "Hallo", en: "Hello" })).toBe("Hello");
    expect(readLocalizedString({ de: "Hallo" })).toBe("Hallo");
    expect(readLocalizedString("   ")).toBeNull();

    expect(extractEntryTitle({ data: { title: { en: "Nested Title" } } }, "id-1")).toBe(
      "Nested Title",
    );
    expect(extractEntryTitle({ name: "Named Row", slug: "slug-row" }, "id-2")).toBe("Named Row");
    expect(extractEntryTitle({ data: { slug: "nested-slug" } }, "id-3")).toBe("nested-slug");
    expect(extractEntryTitle(null, "fallback-id")).toBe("fallback-id");
  });

  it("deduplicates double-enrolled instances by newest activity and filters out other tenants", () => {
    const older: WorkflowInstance = {
      _id: "i1",
      tenantId: "t1",
      entryId: "e1",
      collectionId: "posts",
      currentState: "draft",
      history: [{ fromState: "", toState: "draft", userId: "u1", timestamp: 100 }],
    };
    const newer: WorkflowInstance = {
      _id: "i2",
      tenantId: "t1",
      entryId: "e1",
      collectionId: "posts",
      currentState: "review",
      history: [{ fromState: "draft", toState: "review", userId: "u1", timestamp: 500 }],
    };
    const otherTenant: WorkflowInstance = {
      _id: "i3",
      tenantId: "t2",
      entryId: "e2",
      collectionId: "posts",
      currentState: "review",
      history: [{ fromState: "draft", toState: "review", userId: "u2", timestamp: 900 }],
    };

    const result = deduplicateLatestInstances([older, newer, otherTenant], "t1");
    expect(result).toHaveLength(1);
    expect(result[0]?._id).toBe("i2");
  });
});

describe("workflow-queue adapter queries and actor resolution", () => {
  it("fails open on missing SQLite tables for definition/instance listings and lookups", async () => {
    const missingTableAdapter = {
      crud: {
        findMany: vi.fn().mockRejectedValue(new Error("SQLITE_ERROR: no such table")),
        findOne: vi.fn().mockRejectedValue(new Error("SQLITE_ERROR: no such table")),
      },
    } as unknown as IDBAdapter;

    expect((await listWorkflowDefinitions(missingTableAdapter, "t1")).size).toBe(0);
    expect(await listWorkflowInstances(missingTableAdapter, {}, "t1")).toEqual([]);
    expect(await findLatestWorkflowInstance(missingTableAdapter, "e1", "t1")).toBeNull();
    expect(await resolveWorkflowEntryAuthorId(missingTableAdapter, "posts", "e1", "t1")).toBeNull();
  });

  it("falls back to raw IDs when auth.getUserById is absent or throws", async () => {
    const instance: WorkflowInstance = {
      _id: "i1",
      entryId: "e1",
      collectionId: "posts",
      currentState: "review",
      assigneeId: "u-b",
      history: [{ fromState: "draft", toState: "review", userId: "u-a", timestamp: 10 }],
    };

    const noAuthAdapter = {} as unknown as IDBAdapter;
    expect(await resolveWorkflowActorNames(noAuthAdapter, instance, "t1")).toEqual({
      "u-a": "u-a",
      "u-b": "u-b",
    });

    const failingAuthAdapter = {
      auth: {
        getUserById: vi.fn().mockRejectedValue(new Error("transient lookup error")),
      },
    } as unknown as IDBAdapter;
    expect(await resolveWorkflowActorNames(failingAuthAdapter, instance, "t1")).toEqual({
      "u-a": "u-a",
      "u-b": "u-b",
    });
  });

  it("aggregates pending review queue items sorted newest-first using the injected transition evaluator", async () => {
    const def: WorkflowDefinition = {
      _id: "wf-1",
      tenantId: "t1",
      collectionId: "posts",
      name: "Editorial",
      gatePublication: true,
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "In Review", color: "#fbbf24", requiresAssignee: true },
        { id: "approved", label: "Approved", color: "#22c55e", isFinal: true },
      ],
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit" },
        { id: "t2", from: "review", to: "approved", label: "Approve", requiredRole: "reviewer" },
      ],
    };

    const instances: WorkflowInstance[] = [
      {
        _id: "i-old",
        tenantId: "t1",
        entryId: "e-old",
        collectionId: "posts",
        currentState: "review",
        history: [{ fromState: "draft", toState: "review", userId: "u-author", timestamp: 1000 }],
      },
      {
        _id: "i-new",
        tenantId: "t1",
        entryId: "e-new",
        collectionId: "posts",
        currentState: "review",
        assigneeId: REVIEWER._id,
        history: [{ fromState: "draft", toState: "review", userId: "u-author", timestamp: 2000 }],
      },
      {
        _id: "i-final",
        tenantId: "t1",
        entryId: "e-final",
        collectionId: "posts",
        currentState: "approved",
        history: [
          { fromState: "review", toState: "approved", userId: REVIEWER._id, timestamp: 3000 },
        ],
      },
    ];

    const entries: Record<string, Record<string, unknown>> = {
      "e-old": { _id: "e-old", title: "Older Entry", createdBy: "u-author" },
      "e-new": { _id: "e-new", title: "Newer Entry", createdBy: "u-author" },
    };

    const adapter = {
      crud: {
        findMany: vi.fn(async (collection: string) => {
          if (collection === WORKFLOW_DEFINITIONS_COLLECTION) {
            return { success: true, data: [def] };
          }
          if (collection === WORKFLOW_INSTANCES_COLLECTION) {
            return { success: true, data: instances };
          }
          return { success: true, data: [] };
        }),
        findOne: vi.fn(async (_collection: string, filter: Record<string, unknown>) => ({
          success: true,
          data: entries[String(filter._id)] ?? null,
        })),
      },
    } as unknown as IDBAdapter;

    const evaluateTransitionOptions = vi.fn(
      (
        _workflow: WorkflowDefinition,
        instance: WorkflowInstance | null,
        user: User,
      ): WorkflowTransitionOption[] => [
        {
          id: "t2",
          from: "review",
          to: "approved",
          label: "Approve",
          allowed: instance?.assigneeId === String(user._id),
        },
      ],
    );

    const queue = await queryPendingReviewQueue({
      dbAdapter: adapter,
      user: REVIEWER,
      roles: [REVIEWER_ROLE],
      tenantId: "t1",
      evaluateTransitionOptions,
    });

    expect(queue.map((item) => item.entryId)).toEqual(["e-new", "e-old"]);
    expect(queue[0]).toMatchObject({
      entryId: "e-new",
      entryTitle: "Newer Entry",
      stateLabel: "In Review",
      assigneeId: REVIEWER._id,
      updatedAt: 2000,
    });
    expect(queue[1]).toMatchObject({
      entryId: "e-old",
      entryTitle: "Older Entry",
      stateLabel: "In Review",
      updatedAt: 1000,
    });
    expect(queue[1]?.assigneeId).toBeUndefined();
  });
});
