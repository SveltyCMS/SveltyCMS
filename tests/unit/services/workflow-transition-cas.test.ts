/**
 * @file tests/unit/services/workflow-transition-cas.test.ts
 * @description Compare-and-swap behaviour of the workflow transition path,
 * driven through the real `WorkflowService` against an in-memory adapter fake.
 *
 * A transition is a read-modify-write: two reviewers acting at the same time
 * used to overwrite each other, so one decision vanished from `history` while
 * its audit entry stayed. These cases pin the guarantees that replace it:
 * - a lost race is retried against a freshly read row, then reported as 409
 *   `WORKFLOW_CONFLICT` (never as a silent overwrite, never as 400)
 * - state and history travel in ONE statement: a CAS miss leaves both untouched
 * - a decision that is still legal after the other reviewer moved the entry
 *   commits on retry, so both decisions end up in the trail in legal order
 * - a role without the transition's `requiredRole` is refused with 403 and no
 *   history row is written
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workflowService } from "@src/services/background/workflow-service";
import type { DatabaseId } from "@src/content/types";
import { nowISODateString } from "@utils/date";
import type { User, Role } from "@src/databases/auth/types";
import type { WorkflowDefinition } from "@src/types/workflow-types";

vi.mock("@src/databases/db", () => ({ dbAdapter: fakeAdapter }));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { logEvent: vi.fn().mockResolvedValue(undefined) },
  AuditEventType: { WORKFLOW_TRANSITION: "workflow.transition" },
}));

const { store, fakeAdapter, cas } = vi.hoisted(() => {
  const store: Record<string, any[]> = {
    workflow_definitions: [],
    workflow_instances: [],
  };
  let counter = 0;

  /**
   * Test-only interleaving hook: runs once before the next CAS write, so a case
   * can commit "another reviewer's" decision in the exact window between this
   * caller's read and its write.
   */
  const cas = {
    beforeWrite: null as null | (() => void | Promise<void>),
    writes: 0,
    /** When set, every CAS reports 0 rows touched (a permanently lost race). */
    alwaysMiss: false,
    /** When > 0, that many CAS calls are dropped before matching again. */
    dropNext: 0,
  };

  const matches = (row: Record<string, unknown>, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([key, value]) => row[key] === value);

  const fakeAdapter = {
    crud: {
      findMany: async (collection: string, filter: Record<string, unknown>) => {
        const rows = (store[collection] ?? []).filter((row) => matches(row, filter));
        return {
          success: true,
          data: rows.map((row) => ({ ...row })),
          total: rows.length,
        };
      },
      findOne: async (collection: string, filter: Record<string, unknown>) => {
        const row = (store[collection] ?? []).find((candidate) => matches(candidate, filter));
        return { success: true, data: row ? { ...row } : null };
      },
      insert: async (collection: string, doc: Record<string, unknown>) => {
        counter += 1;
        const stored = { ...doc, _id: doc._id ?? `inst-${counter}` };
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
        cas.writes += 1;
        const hook = cas.beforeWrite;
        if (hook) {
          cas.beforeWrite = null;
          await hook();
        }
        if (cas.alwaysMiss) return { success: true, data: { modifiedCount: 0 } };
        if (cas.dropNext > 0) {
          cas.dropNext -= 1;
          return { success: true, data: { modifiedCount: 0 } };
        }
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

  return { store, fakeAdapter, cas };
});

// ── Actors ──────────────────────────────────────────────────────────────
const ROLE_EDITOR: Role = {
  _id: "editor" as DatabaseId,
  name: "Editor",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "workflow:transition"],
} as Role;
const ROLE_REVIEWER: Role = {
  _id: "reviewer" as DatabaseId,
  name: "Reviewer",
  isAdmin: false,
  permissions: ["collections:read", "workflow:transition"],
} as Role;
const ROLE_CUSTOM: Role = {
  _id: "writer" as DatabaseId,
  name: "Writer",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "workflow:transition"],
} as Role;

function actor(id: string, role: Role): User {
  return {
    _id: id as unknown as DatabaseId,
    role: String(role._id),
    isAdmin: false,
    email: `${id}@test.dev`,
    permissions: [...(role.permissions ?? [])],
    createdAt: nowISODateString(),
    updatedAt: nowISODateString(),
  } as User;
}

const AUTHOR = actor("u-author", ROLE_EDITOR);
const REVIEWER = actor("u-reviewer", ROLE_REVIEWER);
const WRITER = actor("u-writer", ROLE_CUSTOM);

const TENANT = "t1";
const COLLECTION = "posts";
const ENTRY = "entry-1";

function definition(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    _id: "wf-1",
    tenantId: TENANT,
    collectionId: COLLECTION,
    name: "Editorial",
    gatePublication: true,
    states: [
      { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
      { id: "review", label: "In Review", color: "#fbbf24" },
      { id: "approved", label: "Approved", color: "#22c55e" },
      { id: "published", label: "Published", color: "#16a34a", isFinal: true },
    ],
    transitions: [
      {
        id: "t-submit",
        from: "draft",
        to: "review",
        label: "Submit for review",
      },
      {
        id: "t-approve",
        from: "review",
        to: "approved",
        label: "Approve",
        requiredRole: ["reviewer"],
      },
      { id: "t-publish", from: "approved", to: "published", label: "Publish" },
      {
        id: "t-publish-direct",
        from: "review",
        to: "published",
        label: "Publish",
        requiredRole: ["reviewer"],
      },
      { id: "t-send-back", from: "review", to: "draft", label: "Send back" },
    ],
    ...overrides,
  };
}

function seedWorkflow(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  const wf = definition(overrides);
  store.workflow_definitions.push({ ...wf });
  workflowService.invalidateWorkflowCache();
  return wf;
}

/** Author enrols the entry and submits it, so it sits in `review`. */
async function submitForReview() {
  await workflowService.transition(
    ENTRY,
    "draft",
    AUTHOR,
    [ROLE_EDITOR],
    TENANT,
    undefined,
    undefined,
    COLLECTION,
  );
  await workflowService.transition(ENTRY, "review", AUTHOR, [ROLE_EDITOR], TENANT);
}

const row = () => store.workflow_instances.find((candidate) => candidate.entryId === ENTRY);

/** Seed + submit, then zero the write counter so a case counts only its own CAS. */
async function setupInReview(overrides: Partial<WorkflowDefinition> = {}) {
  seedWorkflow(overrides);
  await submitForReview();
  cas.writes = 0;
}

beforeEach(() => {
  store.workflow_definitions.length = 0;
  store.workflow_instances.length = 0;
  cas.beforeWrite = null;
  cas.writes = 0;
  cas.alwaysMiss = false;
  cas.dropNext = 0;
  workflowService.invalidateWorkflowCache();
});

describe("workflow transition — compare-and-swap", () => {
  it("retries a lost race three times, then reports 409 WORKFLOW_CONFLICT without touching the trail", async () => {
    await setupInReview();
    const before = row();
    const historyBefore = [...before.history];
    cas.alwaysMiss = true;

    const error = await workflowService
      .transition(ENTRY, "approved", REVIEWER, [ROLE_REVIEWER], TENANT, "looks good")
      .then(
        () => null,
        (thrown: any) => thrown,
      );

    expect(error).toMatchObject({ status: 409, code: "WORKFLOW_CONFLICT" });
    expect(error.details).toMatchObject({
      expectedState: "review",
      targetState: "approved",
    });
    // Bounded retry: exactly the documented number of attempts, no unbounded spin.
    expect(cas.writes).toBe(3);
    // The decision never reached the row: state and history are both untouched.
    expect(row().currentState).toBe("review");
    expect(row().history).toEqual(historyBefore);
  });

  it("commits on the second attempt when the first write lost the row to a concurrent claim", async () => {
    await setupInReview();
    cas.dropNext = 1;

    const approved = await workflowService.transition(
      ENTRY,
      "approved",
      REVIEWER,
      [ROLE_REVIEWER],
      TENANT,
      "copy reads well",
    );

    expect(cas.writes).toBe(2);
    expect(approved.currentState).toBe("approved");
    expect(approved.history).toHaveLength(2);
    expect(approved.history[1]).toMatchObject({
      fromState: "review",
      toState: "approved",
      userId: "u-reviewer",
    });
    expect(row().currentState).toBe("approved");
  });

  it("records BOTH decisions when the other reviewer moved the entry one step and the target is still reachable", async () => {
    await setupInReview();

    // Another reviewer approves in the exact window between this caller's read
    // and its write. The outcome must not be a lost decision: the CAS misses,
    // the caller re-reads `approved`, finds `approved -> published` still leads
    // to its target, and commits — with the other decision intact above it.
    cas.beforeWrite = () => {
      const current = row();
      store.workflow_instances = store.workflow_instances.map((candidate) =>
        candidate.entryId === ENTRY
          ? {
              ...candidate,
              currentState: "approved",
              history: [
                ...candidate.history,
                {
                  fromState: "review",
                  toState: "approved",
                  userId: "u-reviewer-b",
                  timestamp: Date.now(),
                },
              ],
            }
          : candidate,
      );
      expect(current.currentState).toBe("review");
    };

    const published = await workflowService.transition(
      ENTRY,
      "published",
      REVIEWER,
      [ROLE_REVIEWER],
      TENANT,
    );

    expect(published.currentState).toBe("published");
    const trail = row().history;
    expect(trail).toHaveLength(3);
    // Both decisions exist, in a legal order — no impossible sequence.
    expect(trail[0]).toMatchObject({ fromState: "draft", toState: "review" });
    expect(trail[1]).toMatchObject({
      fromState: "review",
      toState: "approved",
      userId: "u-reviewer-b",
    });
    expect(trail[2]).toMatchObject({
      fromState: "approved",
      toState: "published",
      userId: "u-reviewer",
    });
    for (let index = 1; index < trail.length; index += 1) {
      expect(trail[index].fromState).toBe(trail[index - 1].toState);
    }
  });

  it("re-reports a two-reviewer race as 409, never as an invalid transition", async () => {
    await setupInReview();

    // The other reviewer approves, so this caller's target state becomes
    // unreachable from where the entry now sits.
    cas.beforeWrite = () => {
      store.workflow_instances = store.workflow_instances.map((candidate) =>
        candidate.entryId === ENTRY
          ? {
              ...candidate,
              currentState: "approved",
              history: [
                ...candidate.history,
                {
                  fromState: "review",
                  toState: "approved",
                  userId: "u-reviewer-b",
                  timestamp: Date.now(),
                },
              ],
            }
          : candidate,
      );
    };

    const error = await workflowService
      .transition(ENTRY, "draft", REVIEWER, [ROLE_REVIEWER], TENANT, "needs work")
      .then(
        () => null,
        (thrown: any) => thrown,
      );

    expect(error).toMatchObject({ status: 409, code: "WORKFLOW_CONFLICT" });
    expect(error.details).toMatchObject({
      expectedState: "review",
      currentState: "approved",
    });
    // The losing decision was never written; the winner's trail is intact.
    expect(row().history).toHaveLength(2);
    expect(row().currentState).toBe("approved");
  });

  it("refuses a role outside requiredRole with 403 and writes no history row", async () => {
    await setupInReview();
    const historyBefore = [...row().history];

    const error = await workflowService
      .transition(ENTRY, "approved", WRITER, [ROLE_CUSTOM], TENANT, "I'll sign this off")
      .then(
        () => null,
        (thrown: any) => thrown,
      );

    expect(error).toMatchObject({ status: 403, code: "FORBIDDEN" });
    // Both halves of the guarantee: no state write was attempted at all …
    expect(cas.writes).toBe(0);
    // … and the trail is byte-identical to before the refused attempt.
    expect(row().currentState).toBe("review");
    expect(row().history).toEqual(historyBefore);
  });
});
