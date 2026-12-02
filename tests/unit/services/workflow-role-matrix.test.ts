/**
 * @file tests/unit/services/workflow-role-matrix.test.ts
 * @description Role matrix for the review/approval engine, driven through the
 * real `WorkflowService` against an in-memory adapter fake.
 *
 * Covers the journeys a human reviewer actually takes and the rules that decide
 * who may take them:
 * - start (lazy enrolment) → submit → claim → approve, per role
 * - `requiredRole` with OR semantics (`["editor","reviewer"]`) and the legacy
 *   single-string form; a custom role outside the list is refused
 * - assignee lock: unclaimed review steps cannot be advanced; another user's
 *   assignment is refused; the assignee (or an admin) may advance
 * - no self-approval (the actor who moved the entry into the step cannot approve)
 * - rejections require a written reason
 * - history survives the SQL round-trip (JSON string in, array in memory)
 * - enrolment is idempotent
 * - `getTransitionOptions` tells the UI what the actor may do and why not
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
      // Compare-and-swap surface the workflow transition/assign paths use: only
      // rows matching the whole filter are touched, and the count is reported.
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

function actor(id: string, role: Role, permissions = role.permissions ?? []): User {
  return {
    _id: id as unknown as DatabaseId,
    role: String(role._id),
    isAdmin: false,
    email: `${id}@test.dev`,
    permissions: [...permissions],
    createdAt: nowISODateString(),
    updatedAt: nowISODateString(),
  } as User;
}

const AUTHOR = actor("u-author", ROLE_EDITOR);
const REVIEWER = actor("u-reviewer", ROLE_REVIEWER);
const PUBLISHER = actor("u-publisher", ROLE_EDITOR);
const WRITER = actor("u-writer", ROLE_CUSTOM);
const ADMIN: User = {
  ...actor("u-admin", ROLE_EDITOR),
  role: "admin",
  isAdmin: true,
  permissions: [],
} as User;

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
      { id: "review", label: "In Review", color: "#fbbf24", requiresAssignee: true },
      { id: "approved", label: "Approved", color: "#22c55e", isFinal: true },
    ],
    transitions: [
      { id: "t-submit", from: "draft", to: "review", label: "Submit for review" },
      {
        id: "t-approve",
        from: "review",
        to: "approved",
        label: "Approve",
        requiredRole: ["editor", "reviewer"],
      },
      { id: "t-reject", from: "review", to: "draft", label: "Send back" },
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

async function instancesFor(entryId = ENTRY): Promise<any[]> {
  return store.workflow_instances.filter((row) => row.entryId === entryId);
}

/** Author starts + submits, so the entry sits in the review step. */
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

beforeEach(() => {
  store.workflow_definitions.length = 0;
  store.workflow_instances.length = 0;
  workflowService.invalidateWorkflowCache();
});

describe("workflow role matrix — who may move content", () => {
  it("lets an editor start the workflow (lazy enrolment) and submit, then blocks the unclaimed review step", async () => {
    seedWorkflow();

    const started = await workflowService.transition(
      ENTRY,
      "draft",
      AUTHOR,
      [ROLE_EDITOR],
      TENANT,
      undefined,
      undefined,
      COLLECTION,
    );
    expect(started.currentState).toBe("draft");
    expect(started._id).toBeTruthy();
    expect(await instancesFor()).toHaveLength(1);

    const submitted = await workflowService.transition(
      ENTRY,
      "review",
      AUTHOR,
      [ROLE_EDITOR],
      TENANT,
      "please review",
    );
    expect(submitted.currentState).toBe("review");
    expect(submitted.assigneeId).toBeUndefined();
    expect(submitted.history).toHaveLength(1);

    // The review step requires a reviewer: an unclaimed step cannot be approved,
    // not even by the author.
    await expect(
      workflowService.transition(ENTRY, "approved", AUTHOR, [ROLE_EDITOR], TENANT),
    ).rejects.toMatchObject({ code: "ASSIGNEE_REQUIRED" });
  });

  it("lets a reviewer claim the step and approve, and refuses another user's assignment", async () => {
    seedWorkflow();
    await submitForReview();

    const claimed = await workflowService.assign(ENTRY, "u-reviewer", REVIEWER, TENANT, [
      ROLE_REVIEWER,
    ]);
    expect(claimed.assigneeId).toBe("u-reviewer");

    // The author cannot move a step assigned to someone else.
    await expect(
      workflowService.transition(ENTRY, "approved", AUTHOR, [ROLE_EDITOR], TENANT),
    ).rejects.toMatchObject({ code: "ASSIGNEE_ONLY" });

    const approved = await workflowService.transition(
      ENTRY,
      "approved",
      REVIEWER,
      [ROLE_REVIEWER],
      TENANT,
      "copy reads well",
    );
    expect(approved.currentState).toBe("approved");
    expect(approved.history).toHaveLength(2);
    expect(approved.history[1].userId).toBe("u-reviewer");
    expect(approved.history[1].comment).toBe("copy reads well");

    // Final state → the publish gate opens for a non-admin publisher.
    await expect(
      workflowService.assertPublishAllowed(COLLECTION, TENANT, PUBLISHER, ENTRY),
    ).resolves.toBeUndefined();
  });

  it("honours requiredRole as an OR list (editor OR reviewer) and keeps the single-string form working", async () => {
    seedWorkflow();
    await submitForReview();

    // Publisher carries the Editor role → allowed by the OR list.
    await workflowService.assign(ENTRY, "u-publisher", PUBLISHER, TENANT, [ROLE_EDITOR]);
    const approved = await workflowService.transition(
      ENTRY,
      "approved",
      PUBLISHER,
      [ROLE_EDITOR],
      TENANT,
    );
    expect(approved.currentState).toBe("approved");

    // Legacy single-string form still gates the step.
    store.workflow_instances.length = 0;
    store.workflow_definitions.length = 0;
    seedWorkflow({
      transitions: [
        { id: "t-submit", from: "draft", to: "review", label: "Submit" },
        {
          id: "t-approve",
          from: "review",
          to: "approved",
          label: "Approve",
          requiredRole: "reviewer",
        },
        { id: "t-reject", from: "review", to: "draft", label: "Send back" },
      ],
    });
    await submitForReview();
    await workflowService.assign(ENTRY, "u-publisher", PUBLISHER, TENANT, [ROLE_EDITOR]);
    await expect(
      workflowService.transition(ENTRY, "approved", PUBLISHER, [ROLE_EDITOR], TENANT),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses a custom role that is not part of requiredRole", async () => {
    seedWorkflow();
    await submitForReview();
    await workflowService.assign(ENTRY, "u-writer", WRITER, TENANT, [ROLE_CUSTOM]);

    await expect(
      workflowService.transition(ENTRY, "approved", WRITER, [ROLE_CUSTOM], TENANT),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses self-approval: the actor who moved the entry into the step cannot sign it off", async () => {
    seedWorkflow();
    await submitForReview();
    // The reviewer claims, sends the entry back, then resubmits it themselves.
    await workflowService.assign(ENTRY, "u-reviewer", REVIEWER, TENANT, [ROLE_REVIEWER]);
    await workflowService.transition(
      ENTRY,
      "draft",
      REVIEWER,
      [ROLE_REVIEWER],
      TENANT,
      "needs a better headline",
    );
    await workflowService.transition(ENTRY, "review", REVIEWER, [ROLE_REVIEWER], TENANT);
    // Self-claim is blocked for the actor who just submitted the entry (audit C2).
    await expect(
      workflowService.assign(ENTRY, "u-reviewer", REVIEWER, TENANT, [ROLE_REVIEWER]),
    ).rejects.toMatchObject({ code: "SELF_APPROVAL" });
    // Even if an admin assigns it back to them, final approval is still refused.
    await workflowService.assign(ENTRY, "u-reviewer", ADMIN, TENANT, [ROLE_EDITOR]);

    await expect(
      workflowService.transition(ENTRY, "approved", REVIEWER, [ROLE_REVIEWER], TENANT),
    ).rejects.toMatchObject({ code: "SELF_APPROVAL" });

    // An admin keeps the explicit override.
    const approved = await workflowService.transition(
      ENTRY,
      "approved",
      ADMIN,
      [ROLE_EDITOR],
      TENANT,
    );
    expect(approved.currentState).toBe("approved");
  });

  it("requires a written reason when a step sends the entry back", async () => {
    seedWorkflow();
    await submitForReview();
    await workflowService.assign(ENTRY, "u-reviewer", REVIEWER, TENANT, [ROLE_REVIEWER]);

    await expect(
      workflowService.transition(ENTRY, "draft", REVIEWER, [ROLE_REVIEWER], TENANT),
    ).rejects.toMatchObject({ code: "COMMENT_REQUIRED" });
    await expect(
      workflowService.transition(ENTRY, "draft", REVIEWER, [ROLE_REVIEWER], TENANT, "   "),
    ).rejects.toMatchObject({ code: "COMMENT_REQUIRED" });

    const rejected = await workflowService.transition(
      ENTRY,
      "draft",
      REVIEWER,
      [ROLE_REVIEWER],
      TENANT,
      "Missing sources",
    );
    expect(rejected.currentState).toBe("draft");
    expect(rejected.history.at(-1)?.comment).toBe("Missing sources");
  });

  it("survives the SQL round-trip: history stored as a JSON string is normalised before push", async () => {
    seedWorkflow();
    // Simulate a SQLite/MariaDB row: history is TEXT, not an array.
    store.workflow_instances.push({
      _id: "inst-sql",
      tenantId: TENANT,
      entryId: ENTRY,
      collectionId: COLLECTION,
      currentState: "draft",
      history: JSON.stringify([
        { fromState: "", toState: "draft", userId: "u-author", timestamp: 1, comment: "started" },
      ]),
    });

    const moved = await workflowService.transition(
      ENTRY,
      "review",
      AUTHOR,
      [ROLE_EDITOR],
      TENANT,
      "ready for review",
    );
    expect(moved.currentState).toBe("review");
    expect(Array.isArray(moved.history)).toBe(true);
    expect(moved.history).toHaveLength(2);
    expect(moved.history[1]).toMatchObject({ toState: "review", userId: "u-author" });
  });

  it("enrols idempotently (no duplicate instance rows)", async () => {
    seedWorkflow();
    const first = await workflowService.initializeWorkflow(ENTRY, COLLECTION, TENANT);
    const second = await workflowService.initializeWorkflow(ENTRY, COLLECTION, TENANT);
    expect(first?._id).toBe(second?._id);
    expect(await instancesFor()).toHaveLength(1);
  });

  it("reports per-actor options with the blocking reason instead of letting the UI guess", async () => {
    const wf = seedWorkflow();
    await submitForReview();

    const unclaimed = await workflowService.getWorkflowInstance(ENTRY, TENANT, COLLECTION);
    const authorOptions = workflowService.getTransitionOptions(wf, unclaimed, AUTHOR, [
      ROLE_EDITOR,
    ]);
    const approveOption = authorOptions.find((option) => option.to === "approved");
    expect(approveOption?.allowed).toBe(false);
    expect(approveOption?.reason).toContain("claimed");

    await workflowService.assign(ENTRY, "u-reviewer", REVIEWER, TENANT, [ROLE_REVIEWER]);
    const claimed = await workflowService.getWorkflowInstance(ENTRY, TENANT, COLLECTION);

    const authorAfterClaim = workflowService
      .getTransitionOptions(wf, claimed, AUTHOR, [ROLE_EDITOR])
      .find((option) => option.to === "approved");
    expect(authorAfterClaim?.allowed).toBe(false);
    expect(authorAfterClaim?.reason).toContain("another reviewer");

    const reviewerOptions = workflowService.getTransitionOptions(wf, claimed, REVIEWER, [
      ROLE_REVIEWER,
    ]);
    const reviewerApprove = reviewerOptions.find((option) => option.to === "approved");
    expect(reviewerApprove?.allowed).toBe(true);
    const reviewerReject = reviewerOptions.find((option) => option.to === "draft");
    expect(reviewerReject?.requiresComment).toBe(true);

    const bareRole: Role = {
      _id: "guestish" as DatabaseId,
      name: "Guestish",
      isAdmin: false,
      permissions: ["collections:read"],
    } as Role;
    const noPermission = actor("u-guestish", bareRole, ["collections:read"]);
    const guestOptions = workflowService.getTransitionOptions(wf, claimed, noPermission, [
      bareRole,
    ]);
    expect(guestOptions.every((option) => option.allowed === false)).toBe(true);
    expect(guestOptions[0].reason).toContain("workflow:transition");
  });
});
