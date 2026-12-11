/**
 * @file tests/unit/services/workflow-service-completion.test.ts
 * @description Unit tests for the workflow governance completion:
 * assignee/reviewer semantics (requiresAssignee states + assignee lock),
 * the publication gate (gatePublication → final state required) and the
 * workflow:transitioned automation event. Runs against an in-memory fake of
 * the DB adapter — no harness, no network.
 *
 * Features:
 * - Gate: off/no definition → publish allowed; on + final state → allowed
 * - Gate: on + non-final state / missing instance → 403 WORKFLOW_PUBLISH_GATE
 * - Gate: missing instance auto-enrolls the entry (no permanent deadlock)
 * - Gate: admins/super-admins keep an explicit override
 * - Assignee: entering a requiresAssignee state demands an assignee (400)
 * - Assignee: only the assigned reviewer (or admin) may advance (403)
 * - Assignee: assign() handoff restricted to admins / current assignee
 * - Side effects: eventBus emits workflow:transitioned after a transition
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workflowService } from "@src/services/background/workflow-service";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { eventBus } from "@src/services/background/automation/event-bus";
import { deliver, resolvePendingReviewNotifications } from "@src/services/messaging/deliver";
import type { DatabaseId, Schema } from "@src/content/types";
import { nowISODateString } from "@utils/date";
import type { Role, User } from "@src/databases/auth/types";
import type { ContentDraft, DraftUpsertInput, IDBAdapter } from "@src/databases/db-interface";
import type { WorkflowDefinition, WorkflowInstance } from "@src/types/workflow-types";

vi.mock("@src/databases/db", () => ({
  dbAdapter: fakeAdapter,
  getDb: () => null,
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { logEvent: vi.fn().mockResolvedValue(undefined) },
  AuditEventType: { WORKFLOW_TRANSITION: "workflow.transition" },
}));

vi.mock("@src/services/messaging/deliver", () => ({
  deliver: vi.fn().mockResolvedValue(undefined),
  resolvePendingReviewNotifications: vi.fn().mockResolvedValue(0),
}));

// ── In-memory adapter fake (hoisted: referenced by the db mock factory) ──
const { store, authUsers, getUserByIdSpy, fakeAdapter } = vi.hoisted(() => {
  type FakeStore = {
    workflow_definitions: WorkflowDefinition[];
    workflow_instances: WorkflowInstance[];
    content_drafts: Array<Record<string, unknown>>;
    collection_posts: Array<Record<string, unknown>>;
    [collection: string]:
      | Array<Record<string, unknown>>
      | WorkflowDefinition[]
      | WorkflowInstance[];
  };

  const store: FakeStore = {
    workflow_definitions: [],
    workflow_instances: [],
    content_drafts: [],
    collection_posts: [],
  };
  const authUsers = new Map<string, Partial<User>>();
  let draftCounter = 0;

  const getUserByIdSpy = vi.fn(async (userId: string) => {
    const found = authUsers.get(String(userId)) ?? null;
    return { success: true, data: found };
  });

  const rowsOf = (collection: string): Array<Record<string, unknown>> =>
    (store[collection] ?? []) as unknown as Array<Record<string, unknown>>;

  const fakeAdapter = {
    type: "sqlite",
    isConnected: () => true,
    crud: {
      findMany: async (collection: string, filter: Record<string, unknown>) => {
        const rows = rowsOf(collection).filter((r) =>
          Object.entries(filter).every(([k, v]) => r[k] === v),
        );
        return { success: true, data: rows, total: rows.length };
      },
      findOne: async (collection: string, filter: Record<string, unknown>) => {
        const row = rowsOf(collection).find((r) =>
          Object.entries(filter).every(([k, v]) => r[k] === v),
        );
        return { success: true, data: row ?? null };
      },
      insert: async (collection: string, doc: Record<string, unknown>) => {
        if (!store[collection]) store[collection] = [];
        const list = rowsOf(collection);
        const inserted = {
          ...doc,
          _id: doc._id ?? `${collection}-${list.length + 1}`,
        };
        list.push(inserted);
        return { success: true, data: { ...inserted } };
      },
      update: async (collection: string, id: string, doc: Record<string, unknown>) => {
        const list = rowsOf(collection);
        const idx = list.findIndex((r) => r._id === id);
        if (idx !== -1) list[idx] = { ...list[idx], ...doc };
        return { success: true, data: list[idx] ?? { ...doc } };
      },
      // CAS surface used by the workflow transition/assign paths.
      updateMany: async (
        collection: string,
        filter: Record<string, unknown>,
        doc: Record<string, unknown>,
      ) => {
        let modifiedCount = 0;
        store[collection] = rowsOf(collection).map((r) => {
          if (!Object.entries(filter).every(([k, v]) => r[k] === v)) return r;
          modifiedCount += 1;
          return { ...r, ...doc };
        });
        return { success: true, data: { modifiedCount } };
      },
      delete: async (collection: string, id: string) => {
        const list = rowsOf(collection);
        const idx = list.findIndex((r) => r._id === id);
        if (idx !== -1) list.splice(idx, 1);
        return { success: true, data: undefined };
      },
      deleteMany: async (collection: string, filter: Record<string, unknown>) => {
        const list = rowsOf(collection);
        const before = list.length;
        store[collection] = list.filter(
          (r) => !Object.entries(filter).every(([k, v]) => r[k] === v),
        );
        return { success: true, data: { deletedCount: before - store[collection].length } };
      },
    },
    content: {
      drafts: {
        upsertDraft: async (draft: DraftUpsertInput) => {
          const existing = store.content_drafts.find(
            (row) =>
              row.contentId === draft.contentId &&
              row.authorId === draft.authorId &&
              row.tenantId === draft.tenantId,
          );
          if (existing) {
            existing.data = draft.data;
            existing.status = draft.status ?? "draft";
            existing.collectionId = draft.collectionId ?? existing.collectionId;
            existing.version = Number(existing.version ?? 1) + 1;
            return { success: true, data: { ...existing } as unknown as ContentDraft };
          }
          draftCounter += 1;
          const created = {
            _id: `draft-${draftCounter}`,
            contentId: draft.contentId ?? `draft-${draftCounter}`,
            collectionId: draft.collectionId ?? null,
            authorId: draft.authorId,
            data: draft.data,
            status: draft.status ?? "draft",
            version: 1,
            tenantId: draft.tenantId ?? null,
          };
          store.content_drafts.push(created);
          return { success: true, data: { ...created } as unknown as ContentDraft };
        },
        getLatestForContent: async (contentId: string, opts?: { tenantId?: string | null }) => {
          const matches = store.content_drafts
            .filter(
              (row) =>
                row.contentId === contentId &&
                (opts?.tenantId === undefined || row.tenantId === opts.tenantId),
            )
            .sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0));
          return {
            success: true,
            data: (matches[0] ? { ...matches[0] } : null) as unknown as ContentDraft | null,
          };
        },
        delete: async (draftId: string) => {
          const idx = store.content_drafts.findIndex((row) => row._id === draftId);
          if (idx !== -1) store.content_drafts.splice(idx, 1);
          return { success: true, data: undefined };
        },
        deleteForContent: async (contentId: string) => {
          const before = store.content_drafts.length;
          store.content_drafts = store.content_drafts.filter((row) => row.contentId !== contentId);
          return { success: true, data: { deletedCount: before - store.content_drafts.length } };
        },
      },
    },
    auth: {
      getUserById: getUserByIdSpy,
    },
  };

  return { store, authUsers, getUserByIdSpy, fakeAdapter };
});

// ── Fixtures ────────────────────────────────────────────────────────────
const EDITOR: User = {
  _id: "u-editor" as unknown as DatabaseId,
  role: "editor",
  isAdmin: false,
  email: "editor@test.dev",
  permissions: ["workflow:transition"],
  createdAt: nowISODateString(),
  updatedAt: nowISODateString(),
};
const REVIEWER: User = {
  _id: "u-reviewer" as unknown as DatabaseId,
  role: "reviewer",
  isAdmin: false,
  email: "rev@test.dev",
  permissions: ["workflow:transition"],
  createdAt: nowISODateString(),
  updatedAt: nowISODateString(),
};
const ADMIN: User = {
  _id: "u-admin" as unknown as DatabaseId,
  role: "admin",
  isAdmin: true,
  email: "admin@test.dev",
  permissions: [],
  createdAt: nowISODateString(),
  updatedAt: nowISODateString(),
};
const TENANT = "t1";

function makeDefinition(gatePublication = true): WorkflowDefinition {
  return {
    _id: "wf-1",
    tenantId: TENANT,
    collectionId: "posts",
    name: "Editorial",
    gatePublication,
    states: [
      { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
      { id: "review", label: "In Review", color: "#fbbf24", requiresAssignee: true },
      { id: "approved", label: "Approved", color: "#22c55e", isFinal: true },
    ],
    transitions: [
      { id: "t1", from: "draft", to: "review", label: "Submit" },
      { id: "t2", from: "review", to: "approved", label: "Approve" },
      { id: "t3", from: "review", to: "draft", label: "Send back" },
    ],
  };
}

function seedInstance(overrides: Partial<WorkflowInstance> = {}): WorkflowInstance {
  const instance: WorkflowInstance = {
    _id: "inst-1",
    tenantId: TENANT,
    entryId: "entry-1",
    collectionId: "posts",
    currentState: "draft",
    history: [],
    ...overrides,
  };
  store.workflow_instances.push({ ...instance });
  return instance;
}

function expectRejected(promise: Promise<unknown>, code: string): Promise<void> {
  return expect(promise).rejects.toMatchObject({ code });
}

describe("workflow publish gate (assertPublishAllowed)", () => {
  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    workflowService.invalidateWorkflowCache();
  });

  it("allows publishing when no workflow definition exists", async () => {
    await expect(
      workflowService.assertPublishAllowed("posts", TENANT, EDITOR, "entry-1"),
    ).resolves.toBeUndefined();
  });

  it("allows publishing when the workflow has no gate", async () => {
    store.workflow_definitions.push(makeDefinition(false));
    await expect(
      workflowService.assertPublishAllowed("posts", TENANT, EDITOR, "entry-1"),
    ).resolves.toBeUndefined();
  });

  it("allows publishing when the instance is in a final state", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({ currentState: "approved" });
    await expect(
      workflowService.assertPublishAllowed("posts", TENANT, EDITOR, "entry-1"),
    ).resolves.toBeUndefined();
  });

  it("blocks publishing from a non-final state", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    await expectRejected(
      workflowService.assertPublishAllowed("posts", TENANT, EDITOR, "entry-1"),
      "WORKFLOW_PUBLISH_GATE",
    );
  });

  it("blocks publish-on-create (no entry yet) for non-admins", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    await expectRejected(
      workflowService.assertPublishAllowed("posts", TENANT, EDITOR),
      "WORKFLOW_PUBLISH_GATE",
    );
  });

  it("auto-enrolls entries that predate the workflow and blocks until approved", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({ currentState: "approved" }); // unrelated entry
    const entryId = "legacy-entry";
    await expectRejected(
      workflowService.assertPublishAllowed("posts", TENANT, EDITOR, entryId),
      "WORKFLOW_PUBLISH_GATE",
    );
    const enrolled = store.workflow_instances.find((i) => i.entryId === entryId);
    expect(enrolled).toBeDefined();
    expect(enrolled?.currentState).toBe("draft");
  });

  it("lets admins override the gate", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    await expect(
      workflowService.assertPublishAllowed("posts", TENANT, ADMIN, "entry-1"),
    ).resolves.toBeUndefined();
  });
});

describe("workflow assignee semantics (transition)", () => {
  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    workflowService.invalidateWorkflowCache();
    store.workflow_definitions.push(makeDefinition(false));
  });

  it("allows entering a requiresAssignee state unassigned, then blocks it until a reviewer claims", async () => {
    seedInstance();
    const instance = await workflowService.transition("entry-1", "review", EDITOR, [], TENANT);
    expect(instance.currentState).toBe("review");
    // Unclaimed is a valid state (the UI shows "Claim for review") — but it
    // cannot be advanced until someone owns it.
    expect(instance.assigneeId).toBeUndefined();
    await expectRejected(
      workflowService.transition("entry-1", "approved", EDITOR, [], TENANT),
      "ASSIGNEE_REQUIRED",
    );
  });

  it("blocks non-admins from setting an assignee during transition", async () => {
    seedInstance();
    await expectRejected(
      workflowService.transition(
        "entry-1",
        "review",
        EDITOR,
        [],
        TENANT,
        "please review",
        REVIEWER._id,
      ),
      "ASSIGNEE_FORBIDDEN",
    );
  });

  it("lets admins pre-assign a reviewer when entering a requiresAssignee state", async () => {
    seedInstance();
    const instance = await workflowService.transition(
      "entry-1",
      "review",
      ADMIN,
      [],
      TENANT,
      "please review",
      REVIEWER._id,
    );
    expect(instance.currentState).toBe("review");
    expect(instance.assigneeId).toBe(REVIEWER._id);
  });

  it("blocks the original submitter from approving even after a colleague moves the entry", async () => {
    seedInstance({
      currentState: "review",
      assigneeId: EDITOR._id,
      history: [
        { fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 1 },
        { fromState: "review", toState: "review", userId: REVIEWER._id, timestamp: 2 },
      ],
    });
    await expectRejected(
      workflowService.transition("entry-1", "approved", EDITOR, [], TENANT),
      "SELF_APPROVAL",
    );
  });

  it("blocks advancement by a non-assignee while assigned", async () => {
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    await expectRejected(
      workflowService.transition("entry-1", "approved", EDITOR, [], TENANT),
      "ASSIGNEE_ONLY",
    );
  });

  it("allows the assigned reviewer to advance", async () => {
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    const instance = await workflowService.transition("entry-1", "approved", REVIEWER, [], TENANT);
    expect(instance.currentState).toBe("approved");
    expect(instance.assigneeId).toBeUndefined(); // cleared outside assignee states
  });

  it("lets admins advance an assigned entry", async () => {
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    const instance = await workflowService.transition("entry-1", "approved", ADMIN, [], TENANT);
    expect(instance.currentState).toBe("approved");
  });

  it("emits the workflow:transitioned event after a transition", async () => {
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    await workflowService.transition("entry-1", "approved", REVIEWER, [], TENANT);
    // The event bus is globally mocked in unit tests (setup.ts) — assert the emit.
    expect(eventBus.emit).toHaveBeenCalledWith(
      "workflow:transitioned",
      expect.objectContaining({
        tenantId: TENANT,
        collection: "posts",
        entryId: "entry-1",
      }),
    );
  });
});

describe("workflow assign() handoff", () => {
  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    workflowService.invalidateWorkflowCache();
    store.workflow_definitions.push(makeDefinition(false));
  });

  it("rejects assignment for a non-admin non-assignee", async () => {
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    await expectRejected(
      workflowService.assign("entry-1", "u-someone-else", EDITOR, TENANT),
      "FORBIDDEN",
    );
  });

  it("lets the current assignee hand the entry over", async () => {
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });
    const instance = await workflowService.assign("entry-1", "u-next-reviewer", REVIEWER, TENANT);
    expect(instance.assigneeId).toBe("u-next-reviewer");
  });

  it("requires an assigneeId", async () => {
    seedInstance();
    await expectRejected(workflowService.assign("entry-1", "", ADMIN, TENANT), "ASSIGNEE_REQUIRED");
  });
});

describe("workflow author notifications (A6) and intermediate self-approval (C3)", () => {
  const REVIEWER_ROLE = {
    _id: "reviewer",
    name: "reviewer",
    permissions: ["workflow:transition"],
  } as unknown as import("@src/databases/auth/types").Role;

  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    store.collection_posts = [{ _id: "entry-1", createdBy: EDITOR._id }];
    workflowService.invalidateWorkflowCache();
    vi.mocked(deliver).mockClear();
  });

  it("notifies the entry author on rejection (backward move) with comment and edit URL", async () => {
    store.workflow_definitions.push({
      ...makeDefinition(false),
      transitions: [
        ...makeDefinition(false).transitions,
        { id: "t-reject", from: "review", to: "draft", label: "Request Changes" },
      ],
    });
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });

    await workflowService.transition(
      "entry-1",
      "draft",
      REVIEWER,
      [REVIEWER_ROLE],
      TENANT,
      "Please fix the intro paragraph",
    );

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: EDITOR._id,
        kind: "notification",
        body: expect.stringContaining("Please fix the intro paragraph"),
        metadata: expect.objectContaining({
          outcome: "rejected",
          url: "/en/collection/posts?edit=entry-1",
        }),
      }),
    );
  });

  it("notifies the entry author on final approval with the direct edit URL", async () => {
    store.workflow_definitions.push(makeDefinition(false));
    seedInstance({ currentState: "review", assigneeId: REVIEWER._id });

    await workflowService.transition("entry-1", "approved", REVIEWER, [REVIEWER_ROLE], TENANT);

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: EDITOR._id,
        kind: "notification",
        body: expect.stringContaining("/en/collection/posts?edit=entry-1"),
        metadata: expect.objectContaining({
          outcome: "approved",
          url: "/en/collection/posts?edit=entry-1",
        }),
      }),
    );
  });

  it("blocks self-approval on intermediate forward transitions with requiredRole", async () => {
    const multiStage: WorkflowDefinition = {
      _id: "wf-multi",
      name: "Multi-stage",
      collectionId: "posts",
      gatePublication: false,
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "Review", color: "#fbbf24" },
        { id: "legal", label: "Legal", color: "#38bdf8" },
        { id: "approved", label: "Approved", color: "#22c55e", isFinal: true },
      ],
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit" },
        {
          id: "t2",
          from: "review",
          to: "legal",
          label: "Advance to Legal",
          requiredRole: "reviewer",
        },
        { id: "t3", from: "legal", to: "approved", label: "Approve", requiredRole: "reviewer" },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.workflow_definitions.push(multiStage);
    const instance = seedInstance({
      currentState: "review",
      history: [{ fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 1 }],
    });

    // Dual-role author who also holds the reviewer role — passes role check, must be blocked by four-eyes.
    const dualRoleAuthor: User = {
      ...EDITOR,
      roleIds: ["editor" as DatabaseId, "reviewer" as DatabaseId],
    };
    const options = workflowService.getTransitionOptions(
      multiStage,
      instance,
      dualRoleAuthor,
      [REVIEWER_ROLE],
      EDITOR._id,
    );
    const toLegal = options.find((o) => o.to === "legal");
    expect(toLegal?.allowed).toBe(false);
    expect(toLegal?.reason).toContain("cannot approve your own content");

    await expectRejected(
      workflowService.transition("entry-1", "legal", dualRoleAuthor, [REVIEWER_ROLE], TENANT),
      "SELF_APPROVAL",
    );
  });
});

describe("post-approval re-review (A5): reopen on edit + staged draft promotion", () => {
  const REVIEWER_ROLE: Role = {
    _id: "reviewer" as DatabaseId,
    name: "reviewer",
    permissions: ["workflow:transition"],
  };

  const POSTS_SCHEMA = {
    _id: "posts",
    name: "Posts",
    slug: "posts",
    fields: [
      { db_fieldName: "title", name: "Title", widget: { Name: "Input" } },
      { db_fieldName: "body", name: "Body", widget: { Name: "Input" } },
    ],
  } as unknown as Schema;

  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    store.content_drafts.length = 0;
    store.collection_posts = [
      {
        _id: "entry-1",
        title: "Published Title",
        body: "Published Body",
        status: "publish",
        createdBy: EDITOR._id,
        tenantId: TENANT,
      },
    ];
    workflowService.invalidateWorkflowCache();
    CollectionsNamespace.evictRequestCache();
    vi.mocked(deliver).mockClear();
  });

  it("reopenPublishedOnEdit moves a gated final-state instance back to the first review stage and notifies reviewers", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({
      currentState: "approved",
      assigneeId: REVIEWER._id,
      history: [{ fromState: "review", toState: "approved", userId: REVIEWER._id, timestamp: 100 }],
    });

    const reopened = await workflowService.reopenPublishedOnEdit(
      "posts",
      "entry-1",
      EDITOR,
      TENANT,
    );

    expect(reopened).not.toBeNull();
    expect(reopened?.currentState).toBe("review");
    expect(reopened?.assigneeId).toBeUndefined();
    expect(reopened?.history).toHaveLength(2);
    expect(reopened?.history[1]).toMatchObject({
      fromState: "approved",
      toState: "review",
      userId: EDITOR._id,
      comment: "Edited after approval — requires re-review",
    });
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientRoleId: "reviewer",
        kind: "notification",
        metadata: expect.objectContaining({
          collectionId: "posts",
          entryId: "entry-1",
          stateId: "review",
        }),
      }),
    );
  });

  it("reopenPublishedOnEdit is a no-op when ungated or not in a final state", async () => {
    store.workflow_definitions.push(makeDefinition(false));
    seedInstance({ currentState: "approved" });
    expect(
      await workflowService.reopenPublishedOnEdit("posts", "entry-1", EDITOR, TENANT),
    ).toBeNull();

    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    workflowService.invalidateWorkflowCache();
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({ currentState: "review" });
    expect(
      await workflowService.reopenPublishedOnEdit("posts", "entry-1", EDITOR, TENANT),
    ).toBeNull();
  });

  it("stages non-admin edits to published gated entries in content_drafts, keeps live row untouched, and promotes draft on final approval", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({
      currentState: "approved",
      history: [{ fromState: "review", toState: "approved", userId: REVIEWER._id, timestamp: 100 }],
    });

    const ns = new CollectionsNamespace(fakeAdapter as unknown as IDBAdapter);
    await ns.registerSchema("posts", POSTS_SCHEMA, TENANT as DatabaseId);

    const updateRes = await ns.update(
      "posts",
      "entry-1",
      { title: "Unreviewed Title v2" },
      { user: EDITOR, tenantId: TENANT as DatabaseId },
    );

    expect(updateRes).toMatchObject({
      success: true,
      data: expect.objectContaining({
        _id: "entry-1",
        title: "Published Title",
        status: "publish",
      }),
      meta: { pendingReview: true },
    });

    // Live published row must remain completely untouched.
    expect(store.collection_posts[0]).toMatchObject({
      _id: "entry-1",
      title: "Published Title",
      body: "Published Body",
      status: "publish",
    });

    // Staged edit lives in content_drafts and workflow reopened to "review".
    expect(store.content_drafts).toHaveLength(1);
    expect(store.content_drafts[0]).toMatchObject({
      contentId: "entry-1",
      collectionId: "posts",
      status: "review",
      data: expect.objectContaining({ title: "Unreviewed Title v2" }),
    });
    expect(store.workflow_instances[0]?.currentState).toBe("review");

    // Reviewer claims and approves → staged draft promotes onto the live row and is deleted.
    await workflowService.assign("entry-1", REVIEWER._id, REVIEWER, TENANT, [REVIEWER_ROLE]);
    const approved = await workflowService.transition(
      "entry-1",
      "approved",
      REVIEWER,
      [REVIEWER_ROLE],
      TENANT,
    );

    expect(approved.currentState).toBe("approved");
    expect(store.collection_posts[0]).toMatchObject({
      _id: "entry-1",
      title: "Unreviewed Title v2",
      body: "Published Body",
      status: "publish",
      // Round-1: a workflow publish must attribute the row to the reviewer who
      // approved it, not to whoever saved the draft.
      updatedBy: REVIEWER._id,
    });
    expect(store.content_drafts).toHaveLength(0);
  });

  it("allows admins and explicit unpublish requests to update the live row directly", async () => {
    store.workflow_definitions.push(makeDefinition(true));
    seedInstance({ currentState: "approved" });

    const ns = new CollectionsNamespace(fakeAdapter as unknown as IDBAdapter);
    await ns.registerSchema("posts", POSTS_SCHEMA, TENANT as DatabaseId);

    const adminRes = await ns.update(
      "posts",
      "entry-1",
      { title: "Admin Hotfix" },
      { user: ADMIN, tenantId: TENANT as DatabaseId },
    );
    expect(adminRes.success).toBe(true);
    expect(
      (adminRes as { meta?: { pendingReview?: boolean } }).meta?.pendingReview,
    ).toBeUndefined();
    expect(store.collection_posts[0]?.title).toBe("Admin Hotfix");
    expect(store.workflow_instances[0]?.currentState).toBe("approved");
    expect(store.content_drafts).toHaveLength(0);

    // Explicit unpublish by non-admin also updates live row directly without staging.
    const unpubRes = await ns.update(
      "posts",
      "entry-1",
      { status: "unpublish" },
      { user: EDITOR, tenantId: TENANT as DatabaseId },
    );
    expect(unpubRes.success).toBe(true);
    expect(store.collection_posts[0]?.status).toBe("unpublish");
    expect(store.workflow_instances[0]?.currentState).toBe("approved");
  });
});

describe("workflow pending review queue (A9: getPendingQueue)", () => {
  const REVIEWER_ROLE: Role = {
    _id: "reviewer" as DatabaseId,
    name: "reviewer",
    permissions: ["workflow:transition"],
  };
  const EDITOR_ROLE: Role = {
    _id: "editor" as DatabaseId,
    name: "editor",
    permissions: ["workflow:transition"],
  };

  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    store.collection_posts = [
      { _id: "entry-title", title: { en: "Localized Launch Post" }, createdBy: EDITOR._id },
      { _id: "entry-slug", slug: "fallback-slug", createdBy: EDITOR._id },
      { _id: "entry-self", title: "Reviewer Own Post", createdBy: REVIEWER._id },
      { _id: "entry-final", title: "Already Approved", createdBy: EDITOR._id },
    ];
    workflowService.invalidateWorkflowCache();
  });

  it("returns only non-final tenant instances with at least one allowed transition and resolves entryTitle", async () => {
    store.workflow_definitions.push({
      ...makeDefinition(true),
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit" },
        {
          id: "t2",
          from: "review",
          to: "approved",
          label: "Approve",
          requiredRole: "reviewer",
        },
        { id: "t3", from: "review", to: "draft", label: "Send back", requiredRole: "reviewer" },
      ],
    });

    // Actionable by REVIEWER (assigned to REVIEWER, authored by EDITOR)
    seedInstance({
      _id: "inst-1",
      entryId: "entry-title",
      currentState: "review",
      assigneeId: REVIEWER._id,
      history: [{ fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 2000 }],
    });
    // Actionable by REVIEWER (slug fallback, newer timestamp)
    seedInstance({
      _id: "inst-2",
      entryId: "entry-slug",
      currentState: "review",
      assigneeId: REVIEWER._id,
      history: [{ fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 3000 }],
    });
    // Blocked for REVIEWER (assigned to another reviewer)
    seedInstance({
      _id: "inst-3",
      entryId: "entry-other-assignee",
      currentState: "review",
      assigneeId: "u-other-reviewer",
      history: [{ fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 4000 }],
    });
    // Final state → excluded
    seedInstance({
      _id: "inst-4",
      entryId: "entry-final",
      currentState: "approved",
      history: [
        { fromState: "review", toState: "approved", userId: REVIEWER._id, timestamp: 5000 },
      ],
    });
    // Other tenant → excluded
    seedInstance({
      _id: "inst-5",
      tenantId: "t-other",
      entryId: "entry-other-tenant",
      currentState: "review",
      assigneeId: REVIEWER._id,
      history: [{ fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 6000 }],
    });

    const reviewerQueue = await workflowService.getPendingQueue(REVIEWER, [REVIEWER_ROLE], TENANT);
    expect(reviewerQueue).toHaveLength(2);
    expect(reviewerQueue[0]).toEqual({
      entryId: "entry-slug",
      collectionId: "posts",
      entryTitle: "fallback-slug",
      currentState: "review",
      stateLabel: "In Review",
      assigneeId: REVIEWER._id,
      updatedAt: 3000,
      editUrl: "/en/collection/posts?edit=entry-slug",
    });
    expect(reviewerQueue[1]).toEqual({
      entryId: "entry-title",
      collectionId: "posts",
      entryTitle: "Localized Launch Post",
      currentState: "review",
      stateLabel: "In Review",
      assigneeId: REVIEWER._id,
      updatedAt: 2000,
      editUrl: "/en/collection/posts?edit=entry-title",
    });

    // EDITOR cannot advance reviewer-assigned entries → empty queue
    const editorQueue = await workflowService.getPendingQueue(EDITOR, [EDITOR_ROLE], TENANT);
    expect(editorQueue).toHaveLength(0);
  });

  it("excludes self-authored entries when the only available transition is an approval step", async () => {
    store.workflow_definitions.push({
      ...makeDefinition(true),
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit" },
        { id: "t2", from: "review", to: "approved", label: "Approve", requiredRole: "reviewer" },
      ],
    });
    seedInstance({
      _id: "inst-self",
      entryId: "entry-self",
      currentState: "review",
      assigneeId: REVIEWER._id,
      history: [{ fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 1000 }],
    });

    const queue = await workflowService.getPendingQueue(REVIEWER, [REVIEWER_ROLE], TENANT);
    expect(queue).toHaveLength(0);
  });

  it("includes unclaimed requiresAssignee steps for eligible reviewers, and hides them once claimed by another reviewer", async () => {
    store.workflow_definitions.push({
      ...makeDefinition(true),
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "In Review", color: "#fbbf24", requiresAssignee: true },
        { id: "approved", label: "Approved", color: "#22c55e", isFinal: true },
      ],
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit" },
        {
          id: "t2",
          from: "review",
          to: "approved",
          label: "Approve",
          requiredRole: "reviewer",
        },
      ],
    });
    seedInstance({
      _id: "inst-unclaimed",
      entryId: "entry-title",
      currentState: "review",
      history: [{ fromState: "draft", toState: "review", userId: EDITOR._id, timestamp: 1000 }],
    });

    const reviewerQueue = await workflowService.getPendingQueue(REVIEWER, [REVIEWER_ROLE], TENANT);
    expect(reviewerQueue.map((item) => item.entryId)).toEqual(["entry-title"]);

    const editorQueue = await workflowService.getPendingQueue(EDITOR, [EDITOR_ROLE], TENANT);
    expect(editorQueue).toHaveLength(0);

    // Once claimed by another reviewer, REVIEWER no longer sees it in their queue.
    store.workflow_instances[0]!.assigneeId = "u-other-reviewer";
    const afterClaim = await workflowService.getPendingQueue(REVIEWER, [REVIEWER_ROLE], TENANT);
    expect(afterClaim).toHaveLength(0);
  });

  it("narrows full tenant role catalog to caller's own roles so an editor cannot satisfy requiredRole=reviewer", async () => {
    const def = {
      ...makeDefinition(true),
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "In Review", color: "#fbbf24" },
        { id: "approved", label: "Approved", color: "#22c55e", isFinal: true },
      ],
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit" },
        {
          id: "t2",
          from: "review",
          to: "approved",
          label: "Approve",
          requiredRole: "reviewer",
        },
      ],
    };
    store.workflow_definitions.push(def);
    const inst = seedInstance({
      _id: "inst-catalog",
      entryId: "entry-title",
      currentState: "review",
      history: [
        { fromState: "draft", toState: "review", userId: "u-someone-else", timestamp: 1000 },
      ],
    });
    const fullTenantCatalog: Role[] = [
      { _id: "admin" as DatabaseId, name: "Administrator", isAdmin: true, permissions: ["*"] },
      EDITOR_ROLE,
      REVIEWER_ROLE,
    ];

    const opts = workflowService.getTransitionOptions(def, inst, EDITOR, fullTenantCatalog);
    expect(opts[0]?.allowed).toBe(false);

    const queue = await workflowService.getPendingQueue(EDITOR, fullTenantCatalog, TENANT);
    expect(queue).toHaveLength(0);

    await expect(
      workflowService.transition("entry-title", "approved", EDITOR, fullTenantCatalog, TENANT),
    ).rejects.toThrow(/requires the role: reviewer/i);
  });
});

describe("workflow actor name resolution (A10: resolveActorNames)", () => {
  beforeEach(() => {
    authUsers.clear();
    getUserByIdSpy.mockClear();
  });

  it("resolves distinct history + assignee user IDs to username || email || id", async () => {
    authUsers.set("u-alice", {
      _id: "u-alice" as DatabaseId,
      username: "alice",
      email: "a@test.dev",
    });
    authUsers.set("u-bob", { _id: "u-bob" as DatabaseId, email: "bob@test.dev" });

    const instance: WorkflowInstance = {
      _id: "inst-names",
      tenantId: TENANT,
      entryId: "entry-1",
      collectionId: "posts",
      currentState: "review",
      assigneeId: "u-bob",
      history: [
        { fromState: "draft", toState: "review", userId: "u-alice", timestamp: 1 },
        { fromState: "review", toState: "draft", userId: "u-bob", timestamp: 2 },
        { fromState: "draft", toState: "review", userId: "u-alice", timestamp: 3 },
        { fromState: "review", toState: "review", userId: "u-missing", timestamp: 4 },
      ],
    };

    const names = await workflowService.resolveActorNames(instance, TENANT);

    expect(names).toEqual({
      "u-alice": "alice",
      "u-bob": "bob@test.dev",
      "u-missing": "u-missing",
    });
    // Distinct IDs only: u-alice, u-bob, u-missing (3 lookups, not 5).
    expect(getUserByIdSpy).toHaveBeenCalledTimes(3);
  });
});

describe("pending review notification resolution on state exit (F-014)", () => {
  const REVIEWER_ROLE: Role = {
    _id: "reviewer" as DatabaseId,
    name: "reviewer",
    permissions: ["workflow:transition"],
  };

  beforeEach(() => {
    store.workflow_definitions.length = 0;
    store.workflow_instances.length = 0;
    store.collection_posts = [{ _id: "entry-f014", status: "draft", createdBy: "u-author" }];
    vi.mocked(deliver).mockClear();
    vi.mocked(resolvePendingReviewNotifications).mockClear();
  });

  function seedDef(gatePublication = true) {
    store.workflow_definitions.push({
      _id: "wf-f014",
      tenantId: TENANT,
      collectionId: "posts",
      name: "Editorial",
      gatePublication,
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "Review", color: "#fbbf24" },
        { id: "approved", label: "Approved", color: "#22c55e", isFinal: true },
      ],
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit", requiredRole: "editor" },
        { id: "t2", from: "review", to: "approved", label: "Approve", requiredRole: "reviewer" },
        { id: "t3", from: "review", to: "draft", label: "Send back", requiredRole: "reviewer" },
      ],
    });
  }

  it("resolves pending review notifications before notifying next stage on transition / approval", async () => {
    seedDef();
    store.workflow_instances.push({
      _id: "inst-f014",
      tenantId: TENANT,
      collectionId: "posts",
      entryId: "entry-f014",
      currentState: "review",
      history: [{ fromState: "draft", toState: "review", userId: "u-author", timestamp: 1 }],
    });

    await workflowService.transition("entry-f014", "approved", REVIEWER, [REVIEWER_ROLE], TENANT);

    expect(resolvePendingReviewNotifications).toHaveBeenCalledWith({
      tenantId: TENANT,
      collectionId: "posts",
      entryId: "entry-f014",
      resolvedToState: "approved",
      resolvedByUserId: String(REVIEWER._id),
    });
  });

  it("resolves pending review notifications when an admin overrides publication directly", async () => {
    seedDef(true);
    store.workflow_instances.push({
      _id: "inst-f014-override",
      tenantId: TENANT,
      collectionId: "posts",
      entryId: "entry-f014",
      currentState: "review",
      history: [{ fromState: "draft", toState: "review", userId: "u-author", timestamp: 1 }],
    });

    await workflowService.assertPublishAllowed("posts", TENANT, ADMIN, "entry-f014");

    expect(resolvePendingReviewNotifications).toHaveBeenCalledWith({
      tenantId: TENANT,
      collectionId: "posts",
      entryId: "entry-f014",
      resolvedToState: "approved",
      resolvedByUserId: String(ADMIN._id),
    });
  });
});

describe("per-round self-approval & multi-approver quorum", () => {
  const TENANT = "tenant-round";
  const REVIEWER_ROLE = {
    _id: "reviewer",
    name: "reviewer",
    permissions: ["workflow:transition"],
  } as unknown as Role;
  const REVIEWER = {
    _id: "u-reviewer-1" as DatabaseId,
    email: "reviewer1@test.local",
    role: "reviewer",
    isAdmin: false,
  } as unknown as User;
  const REVIEWER_2 = {
    _id: "u-reviewer-2" as DatabaseId,
    email: "reviewer2@test.local",
    role: "reviewer",
    isAdmin: false,
  } as unknown as User;

  const seedRoundDef = () => {
    store.workflow_definitions.push({
      _id: "wf-round",
      tenantId: TENANT,
      collectionId: "posts",
      name: "Round Workflow",
      gatePublication: true,
      states: [
        { id: "draft", label: "Draft", color: "#888", isInitial: true },
        { id: "review", label: "In Review", color: "#00f" },
        { id: "approved", label: "Approved", color: "#0a0", isFinal: true },
      ],
      transitions: [
        { id: "t-submit", from: "draft", to: "review", label: "Submit" },
        { id: "t-reject", from: "review", to: "draft", label: "Reject" },
        {
          id: "t-approve",
          from: "review",
          to: "approved",
          label: "Approve",
          requiredRole: "reviewer",
        },
      ],
    });
  };

  it("allows an actor who submitted in round 1 to approve in round 2 after a reset to draft", async () => {
    seedRoundDef();
    store.workflow_instances.push({
      _id: "inst-round-2",
      tenantId: TENANT,
      collectionId: "posts",
      entryId: "entry-round-2",
      currentState: "review",
      history: [
        { fromState: "draft", toState: "review", userId: String(REVIEWER._id), timestamp: 1 },
        { fromState: "review", toState: "draft", userId: String(REVIEWER_2._id), timestamp: 2 },
        { fromState: "draft", toState: "review", userId: String(REVIEWER_2._id), timestamp: 3 },
      ],
    });

    const updated = await workflowService.transition(
      "entry-round-2",
      "approved",
      REVIEWER,
      [REVIEWER_ROLE],
      TENANT,
    );
    expect(updated.currentState).toBe("approved");
  });

  it("still blocks the actor who submitted in the current round with SELF_APPROVAL", async () => {
    seedRoundDef();
    store.workflow_instances.push({
      _id: "inst-round-curr",
      tenantId: TENANT,
      collectionId: "posts",
      entryId: "entry-round-curr",
      currentState: "review",
      history: [
        { fromState: "draft", toState: "review", userId: String(REVIEWER_2._id), timestamp: 1 },
        { fromState: "review", toState: "draft", userId: String(REVIEWER._id), timestamp: 2 },
        { fromState: "draft", toState: "review", userId: String(REVIEWER._id), timestamp: 3 },
      ],
    });

    await expect(
      workflowService.transition("entry-round-curr", "approved", REVIEWER, [REVIEWER_ROLE], TENANT),
    ).rejects.toMatchObject({ status: 403, code: "SELF_APPROVAL" });
  });

  it("requires N distinct non-self approvers when requiredApprovals > 1 and rejects duplicate sign-off", async () => {
    store.workflow_definitions.push({
      _id: "wf-quorum",
      tenantId: TENANT,
      collectionId: "quorum-posts",
      name: "Quorum Workflow",
      gatePublication: true,
      states: [
        { id: "draft", label: "Draft", color: "#888", isInitial: true },
        { id: "review", label: "In Review", color: "#00f" },
        { id: "approved", label: "Approved", color: "#0a0", isFinal: true },
      ],
      transitions: [
        { id: "t-submit", from: "draft", to: "review", label: "Submit" },
        {
          id: "t-approve",
          from: "review",
          to: "approved",
          label: "Approve",
          requiredRole: "reviewer",
          requiredApprovals: 2,
        },
      ],
    });
    store.workflow_instances.push({
      _id: "inst-quorum",
      tenantId: TENANT,
      collectionId: "quorum-posts",
      entryId: "entry-quorum",
      currentState: "review",
      history: [{ fromState: "draft", toState: "review", userId: "u-author", timestamp: 1 }],
    });

    const afterFirst = await workflowService.transition(
      "entry-quorum",
      "approved",
      REVIEWER,
      [REVIEWER_ROLE],
      TENANT,
    );
    expect(afterFirst.currentState).toBe("review");
    expect(afterFirst.history.at(-1)?.partialApproval).toBe(true);

    await expect(
      workflowService.transition("entry-quorum", "approved", REVIEWER, [REVIEWER_ROLE], TENANT),
    ).rejects.toMatchObject({ status: 409, code: "DUPLICATE_APPROVAL" });

    const afterSecond = await workflowService.transition(
      "entry-quorum",
      "approved",
      REVIEWER_2,
      [REVIEWER_ROLE],
      TENANT,
    );
    expect(afterSecond.currentState).toBe("approved");
    expect(afterSecond.history.at(-1)?.partialApproval).toBeUndefined();
  });
});
