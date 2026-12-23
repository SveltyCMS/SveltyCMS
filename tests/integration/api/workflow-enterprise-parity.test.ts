/**
 * @file tests/integration/api/workflow-enterprise-parity.test.ts
 * @description Black-box HTTP integration parity test for the enterprise workflow,
 * approval governance, staged draft promotion, and per-user inbox read-state contracts
 * across all four database engines (SQLite, PostgreSQL, MariaDB, MongoDB).
 *
 * Features:
 * - A8: Automatic workflow enrolment on collection entry creation
 * - A1/A2/C3: Assignee spoofing rejection (403 ASSIGNEE_FORBIDDEN), assignee lock
 *   (403 ASSIGNEE_REQUIRED / ASSIGNEE_ONLY), comment-required rejection (400),
 *   and four-eyes self-approval enforcement (403 SELF_APPROVAL) on intermediate
 *   and final stages
 * - A3/A5: Publish-gate refusal, non-admin live-entry edit staging to content_drafts
 *   without overwriting live content, workflow reopening, and staged-draft promotion
 *   with immediate cache invalidation on final approval
 * - A6/A7/C1: Role-addressed inbox notifications with deep links, per-user read-state
 *   isolation across two reviewers (metadata.readBy JSON round-trip on all 4 DBs),
 *   and author outcome notifications on rejection and approval
 * - A9/A10: Reviewer pending queue (?queue=mine) and friendly actorNames resolution
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as devalue from "devalue";
import {
  getApiBaseUrl,
  loginAs,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";

const API = getApiBaseUrl();
const COLLECTION = "wf_enterprise_parity";

const SCHEMA = {
  _id: COLLECTION,
  name: COLLECTION,
  fields: [
    { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
    { db_fieldName: "body", label: "Body", widget: { Name: "Input" }, type: "string" },
  ],
};

const AUTHOR_CREDS = {
  email: "author-parity@example.com",
  password: "AuthorPass123!",
  username: "AuthorParity",
  role: "editor",
};
const REVIEWER_A_CREDS = {
  email: "reviewer-a-parity@example.com",
  password: "ReviewerPass123!",
  username: "ReviewerAlpha",
  role: "reviewer",
};
const REVIEWER_B_CREDS = {
  email: "reviewer-b-parity@example.com",
  password: "ReviewerPass123!",
  username: "ReviewerBeta",
  role: "reviewer",
};
const DUAL_CREDS = {
  email: "dual-parity@example.com",
  password: "DualPass123!",
  username: "DualParity",
  role: "developer",
};

interface InboxMessage {
  id: string;
  subject: string;
  body: string;
  readAt: string | null;
  url: string | null;
  threadId: string | null;
  recipientRoleId: string | null;
}

interface InboxData {
  unread: number;
  messages: InboxMessage[];
  unavailable: boolean;
}

let adminCookie = "";
let authorCookie = "";
let reviewerACookie = "";
let reviewerBCookie = "";
let dualCookie = "";
let reviewerAId = "";
let workflowId = "";
const createdEntryIds: string[] = [];

function unwrapData<T = Record<string, unknown>>(body: unknown): T {
  if (!body || typeof body !== "object") return {} as T;
  const root = body as Record<string, unknown>;
  const data = root.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const inner = data as Record<string, unknown>;
    if (inner.data && typeof inner.data === "object") return inner.data as T;
    return inner as T;
  }
  return (data ?? root) as T;
}

async function apiCall(
  cookie: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const method = (init.method || "GET").toUpperCase();
  const url =
    method === "GET"
      ? `${API}${path}${path.includes("?") ? "&" : "?"}_=${Date.now()}`
      : `${API}${path}`;
  const res = await safeFetch(url, {
    ...init,
    skipTestSecret: true,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: API,
      "Cache-Control": "no-cache",
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, body };
}

async function fetchInbox(cookie: string): Promise<InboxData> {
  const res = await safeFetch(`${API}/inbox/__data.json?_=${Date.now()}`, {
    method: "GET",
    skipTestSecret: true,
    headers: {
      Accept: "application/json",
      Cookie: cookie,
      Origin: API,
    },
  });
  expect(res.status, `GET /inbox/__data.json failed`).toBe(200);
  const payload = (await res.json()) as {
    type?: string;
    nodes?: Array<{ type?: string; data?: unknown[] }>;
  };
  const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (node?.type === "data" && Array.isArray(node.data)) {
      const unpacked = devalue.unflatten(node.data) as Partial<InboxData>;
      if (Array.isArray(unpacked?.messages)) {
        return {
          unread: Number(unpacked.unread ?? 0),
          messages: unpacked.messages,
          unavailable: unpacked.unavailable === true,
        };
      }
    }
  }
  throw new Error(
    `Unexpected /inbox/__data.json payload: ${JSON.stringify(payload).slice(0, 400)}`,
  );
}

async function markInboxMessageRead(cookie: string, messageId: string): Promise<number> {
  const form = new FormData();
  form.set("id", messageId);
  const res = await safeFetch(`${API}/inbox?/markRead`, {
    method: "POST",
    skipTestSecret: true,
    headers: {
      Accept: "application/json",
      Cookie: cookie,
      Origin: API,
    },
    body: form,
  });
  return res.status;
}

async function waitForWorkflowInstance(
  cookie: string,
  entryId: string,
  timeoutMs = 8_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  let lastBody: unknown = null;
  while (Date.now() < deadline) {
    const res = await apiCall(
      cookie,
      `/api/workflows?entryId=${encodeURIComponent(entryId)}&collectionId=${encodeURIComponent(COLLECTION)}`,
    );
    lastStatus = res.status;
    lastBody = res.body;
    if (res.status === 200) {
      const inst = unwrapData<Record<string, unknown>>(res.body);
      if (inst && typeof inst.currentState === "string") {
        return inst;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for auto-enrolled workflow instance for ${entryId} (lastStatus=${lastStatus}, lastBody=${JSON.stringify(lastBody)})`,
  );
}

describe("Enterprise workflow, staging & inbox parity across all DB engines", () => {
  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length).toBeGreaterThan(0);

    const provisioned = await testingAction("bulk-create-collections", {
      schemas: [SCHEMA],
    });
    expect(provisioned?.success, JSON.stringify(provisioned)).toBe(true);

    for (const creds of [AUTHOR_CREDS, REVIEWER_A_CREDS, REVIEWER_B_CREDS, DUAL_CREDS]) {
      const prepared = await testingAction("prepare-test-user", creds);
      expect(prepared?.success, `prepare-test-user ${creds.email}`).toBe(true);
      if (creds.email === REVIEWER_A_CREDS.email) {
        reviewerAId = String(prepared?.user?._id ?? "");
      }
    }
    expect(reviewerAId.length).toBeGreaterThan(0);

    // Log each user in sequentially. The prior implementation fired the four
    // independent password logins through Promise.all — the only multi-login
    // concurrency in the integration suite — and intermittently saw a 401 on one
    // of them. The auth path is sound for sequential logins (lockout→423,
    // rate-limit→429, and createUser/updateUserAttributes both hash correctly);
    // the 401 only appeared under 4-way parallel login POSTs, so the parallel
    // fetch was a needless concurrency hazard rather than a workflow assertion.
    // The users are independent and order-independent, so serializing is
    // deterministic and loses no coverage.
    const authorLogin = await loginAs(AUTHOR_CREDS.email, AUTHOR_CREDS.password);
    const revALogin = await loginAs(REVIEWER_A_CREDS.email, REVIEWER_A_CREDS.password);
    const revBLogin = await loginAs(REVIEWER_B_CREDS.email, REVIEWER_B_CREDS.password);
    const dualLogin = await loginAs(DUAL_CREDS.email, DUAL_CREDS.password);
    expect(authorLogin.status).toBe(200);
    expect(revALogin.status).toBe(200);
    expect(revBLogin.status).toBe(200);
    expect(dualLogin.status).toBe(200);
    authorCookie = authorLogin.cookie;
    reviewerACookie = revALogin.cookie;
    reviewerBCookie = revBLogin.cookie;
    dualCookie = dualLogin.cookie;

    // Create a gated 4-stage workflow covering assignee lock, comment-required
    // rejection, intermediate role-gated four-eyes, and final publication gate.
    const wfRes = await apiCall(adminCookie, "/api/workflows", {
      method: "POST",
      body: JSON.stringify({
        collectionId: COLLECTION,
        name: "Enterprise Editorial Parity Workflow",
        gatePublication: true,
        states: [
          { id: "draft", label: "Draft", isInitial: true },
          { id: "review", label: "In Review", requiresAssignee: true },
          { id: "approved", label: "Approved" },
          { id: "published", label: "Published", isFinal: true },
        ],
        transitions: [
          { id: "t-submit", from: "draft", to: "review", label: "Submit for Review" },
          {
            id: "t-reject",
            from: "review",
            to: "draft",
            label: "Request Changes",
            requiredRole: ["reviewer", "developer"],
            requireComment: true,
          },
          {
            id: "t-approve",
            from: "review",
            to: "approved",
            label: "Approve",
            requiredRole: ["reviewer", "developer"],
          },
          {
            id: "t-publish",
            from: "approved",
            to: "published",
            label: "Publish",
            requiredRole: ["reviewer", "developer"],
          },
        ],
      }),
    });
    expect(wfRes.status, `POST /api/workflows: ${JSON.stringify(wfRes.body)}`).toBe(201);
    workflowId = String(unwrapData(wfRes.body)._id ?? "");
    expect(workflowId.length).toBeGreaterThan(0);
  }, 180_000);

  afterAll(async () => {
    if (!adminCookie) return;
    for (const id of createdEntryIds) {
      await apiCall(adminCookie, `/api/collections/${COLLECTION}/${id}`, {
        method: "DELETE",
      }).catch(() => undefined);
    }
    if (workflowId) {
      await apiCall(adminCookie, `/api/workflows/${encodeURIComponent(workflowId)}?force=true`, {
        method: "DELETE",
      }).catch(() => undefined);
    }
  });

  it("enforces auto-enrolment, assignee guards, four-eyes, per-user inbox read isolation, queue, actorNames, and A5 draft promotion", async () => {
    // 1. Author creates a draft entry -> A8 auto-enrols workflow instance in `draft`
    const createRes = await apiCall(authorCookie, `/api/collections/${COLLECTION}`, {
      method: "POST",
      body: JSON.stringify({ title: "Live v1", body: "Initial approved body", status: "draft" }),
    });
    expect(createRes.status, `create entry: ${JSON.stringify(createRes.body)}`).toBe(201);
    const entryId = String(unwrapData(createRes.body)._id ?? "");
    expect(entryId.length).toBeGreaterThan(0);
    createdEntryIds.push(entryId);

    const enrolled = await waitForWorkflowInstance(authorCookie, entryId);
    expect(enrolled.currentState).toBe("draft");

    // 2. A3/publish-gate: Author cannot bypass workflow to publish directly
    const directPublish = await apiCall(authorCookie, `/api/collections/${COLLECTION}/${entryId}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "publish" }),
    });
    expect(directPublish.status).toBe(403);

    // 3. A2: Non-admin cannot spoof assigneeId during transition
    const spoofAssignee = await apiCall(authorCookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({
        entryId,
        collectionId: COLLECTION,
        targetStateId: "review",
        assigneeId: reviewerAId,
      }),
    });
    expect(spoofAssignee.status).toBe(403);
    expect(JSON.stringify(spoofAssignee.body)).toContain("ASSIGNEE_FORBIDDEN");

    // 4. Author legitimately submits draft -> review (unclaimed)
    const submitRes = await apiCall(authorCookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({
        entryId,
        collectionId: COLLECTION,
        targetStateId: "review",
      }),
    });
    expect(submitRes.status, JSON.stringify(submitRes.body)).toBe(200);
    expect(unwrapData(submitRes.body).currentState).toBe("review");

    // 5. A9: Reviewer sees entry in ?queue=mine; Author does not
    const [reviewerQueueRes, authorQueueRes] = await Promise.all([
      apiCall(reviewerACookie, "/api/workflows?queue=mine"),
      apiCall(authorCookie, "/api/workflows?queue=mine"),
    ]);
    expect(reviewerQueueRes.status).toBe(200);
    const reviewerQueue = (reviewerQueueRes.body?.data ?? []) as Array<{ entryId?: string }>;
    expect(reviewerQueue.some((item) => item.entryId === entryId)).toBe(true);
    const authorQueue = (authorQueueRes.body?.data ?? []) as Array<{ entryId?: string }>;
    expect(authorQueue.some((item) => item.entryId === entryId)).toBe(false);

    // 6. C1 + A7: Both reviewers see the role-addressed inbox notification with a safe deep link;
    //    Reviewer A marking it read must NOT mark it read for Reviewer B!
    const [inboxABefore, inboxBBefore] = await Promise.all([
      fetchInbox(reviewerACookie),
      fetchInbox(reviewerBCookie),
    ]);
    const msgA = inboxABefore.messages.find((m) => m.threadId === entryId && m.readAt === null);
    const msgB = inboxBBefore.messages.find((m) => m.threadId === entryId && m.readAt === null);
    expect(msgA, `Reviewer A should see unread notification for ${entryId}`).toBeTruthy();
    expect(msgB, `Reviewer B should see unread notification for ${entryId}`).toBeTruthy();
    expect(msgA?.id).toBe(msgB?.id);
    expect(msgA?.url).toBeTruthy();
    expect(msgA?.url?.startsWith("/")).toBe(true);

    const markStatus = await markInboxMessageRead(reviewerACookie, msgA!.id);
    expect(markStatus).toBeLessThan(400);

    const [inboxAAfter, inboxBAfter] = await Promise.all([
      fetchInbox(reviewerACookie),
      fetchInbox(reviewerBCookie),
    ]);
    const rowAAfter = inboxAAfter.messages.find((m) => m.id === msgA!.id);
    const rowBAfter = inboxBAfter.messages.find((m) => m.id === msgA!.id);
    expect(rowAAfter?.readAt, "Reviewer A must see the message as read").toBeTruthy();
    expect(
      rowBAfter?.readAt,
      "Reviewer B must STILL see the role message as unread (C1)",
    ).toBeNull();

    // 7. Assignee lock: Reviewer A cannot approve before claiming
    const unclaimedApprove = await apiCall(reviewerACookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({
        entryId,
        collectionId: COLLECTION,
        targetStateId: "approved",
      }),
    });
    expect(unclaimedApprove.status).toBe(403);
    expect(JSON.stringify(unclaimedApprove.body)).toContain("ASSIGNEE_REQUIRED");

    // Reviewer A claims review
    const claimRes = await apiCall(reviewerACookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({ entryId, assigneeId: reviewerAId }),
    });
    expect(claimRes.status, JSON.stringify(claimRes.body)).toBe(200);

    // Reviewer B cannot hijack Reviewer A's claimed step
    const hijackRes = await apiCall(reviewerBCookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({
        entryId,
        collectionId: COLLECTION,
        targetStateId: "approved",
      }),
    });
    expect(hijackRes.status).toBe(403);
    expect(JSON.stringify(hijackRes.body)).toContain("ASSIGNEE_ONLY");

    // 8. Rejection requires comment (400), succeeds with comment -> notifies Author (A6/A7)
    const emptyReject = await apiCall(reviewerACookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({
        entryId,
        collectionId: COLLECTION,
        targetStateId: "draft",
      }),
    });
    expect(emptyReject.status).toBe(400);

    const rejectRes = await apiCall(reviewerACookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({
        entryId,
        collectionId: COLLECTION,
        targetStateId: "draft",
        comment: "Please tighten headline copy",
      }),
    });
    expect(rejectRes.status, JSON.stringify(rejectRes.body)).toBe(200);

    const authorInbox = await fetchInbox(authorCookie);
    const rejectionMsg = authorInbox.messages.find(
      (m) => m.threadId === entryId && m.body.includes("Please tighten headline copy"),
    );
    expect(rejectionMsg, "Author must receive rejection reason in inbox (A6)").toBeTruthy();
    expect(rejectionMsg?.url?.startsWith("/")).toBe(true);

    // 9. Resubmit -> Claim -> Approve -> Publish (auto-publishes entry live)
    expect(
      (
        await apiCall(authorCookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "review" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiCall(reviewerACookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, assigneeId: reviewerAId }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiCall(reviewerACookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "approved" }),
        })
      ).status,
    ).toBe(200);
    // Four-eyes between stages: Reviewer A moved it into `approved`, so Reviewer B
    // must sign off final `approved -> published` (Reviewer A is refused with 403 SELF_APPROVAL).
    const sameReviewerPublish = await apiCall(reviewerACookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "published" }),
    });
    expect(sameReviewerPublish.status).toBe(403);
    expect(JSON.stringify(sameReviewerPublish.body)).toContain("SELF_APPROVAL");

    const publishRes = await apiCall(reviewerBCookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "published" }),
    });
    expect(publishRes.status, JSON.stringify(publishRes.body)).toBe(200);

    // A10: Friendly actorNames present on workflow instance
    const instData = unwrapData<{ actorNames?: Record<string, string> }>(publishRes.body);
    const resolvedNames = Object.values(instData.actorNames ?? {});
    expect(resolvedNames).toContain("AuthorParity");
    expect(resolvedNames).toContain("ReviewerAlpha");
    expect(resolvedNames).toContain("ReviewerBeta");

    // Entry is now live (`status: "publish"`) immediately (verifying cache invalidation too!)
    const liveBeforeEdit = await apiCall(authorCookie, `/api/collections/${COLLECTION}/${entryId}`);
    expect(liveBeforeEdit.status).toBe(200);
    expect(unwrapData(liveBeforeEdit.body).status).toBe("publish");
    expect(unwrapData(liveBeforeEdit.body).title).toBe("Live v1");

    // 10. A5: Non-admin edits live published entry -> stages to content_drafts,
    //     live row stays "Live v1", workflow reopens to `draft`
    const editRes = await apiCall(authorCookie, `/api/collections/${COLLECTION}/${entryId}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "Staged v2" }),
    });
    expect(editRes.status, JSON.stringify(editRes.body)).toBe(200);

    const liveWhileStaged = await apiCall(
      authorCookie,
      `/api/collections/${COLLECTION}/${entryId}`,
    );
    expect(liveWhileStaged.status).toBe(200);
    expect(unwrapData(liveWhileStaged.body).title).toBe("Live v1");

    const reopenedInst = await apiCall(
      authorCookie,
      `/api/workflows?entryId=${encodeURIComponent(entryId)}&collectionId=${encodeURIComponent(COLLECTION)}`,
    );
    expect(reopenedInst.status).toBe(200);
    // A5 reopens directly into the first review stage ("review") so reviewers are notified immediately.
    expect(unwrapData(reopenedInst.body).currentState).toBe("review");

    // 11. Reviewer A claims & approves staged draft to final `published` ->
    //     live row IMMEDIATELY reflects "Staged v2" across all 4 DBs (cache coherence included!)
    expect(
      (
        await apiCall(reviewerACookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, assigneeId: reviewerAId }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiCall(reviewerACookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "approved" }),
        })
      ).status,
    ).toBe(200);
    // Four-eyes final sign-off by Reviewer B promotes staged draft to live
    expect(
      (
        await apiCall(reviewerBCookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "published" }),
        })
      ).status,
    ).toBe(200);

    const liveAfterPromote = await apiCall(
      authorCookie,
      `/api/collections/${COLLECTION}/${entryId}`,
    );
    expect(liveAfterPromote.status).toBe(200);
    expect(unwrapData(liveAfterPromote.body).title).toBe("Staged v2");
    expect(unwrapData(liveAfterPromote.body).status).toBe("publish");
  }, 120_000);

  it("enforces four-eyes self-approval block on intermediate role-gated stages (C3)", async () => {
    // Dual-role user (`developer`) creates an entry AND submits it to `review`.
    // Even though `developer` is in `requiredRole: ["reviewer", "developer"]` for
    // `review -> approved`, four-eyes must block self-approval with 403 SELF_APPROVAL.
    // Also exercise `Prefer: return=representation` alongside Test 1's default
    // `return=minimal` create path so both HTTP response modes verify A8 enrolment
    // and full document projection across all 4 DB engines.
    const createRes = await apiCall(dualCookie, `/api/collections/${COLLECTION}`, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ title: "Self-approval probe", status: "draft" }),
    });
    expect(createRes.status).toBe(201);
    const createdDoc = unwrapData(createRes.body);
    const entryId = String(createdDoc._id ?? "");
    expect(entryId.length).toBeGreaterThan(0);
    expect(createdDoc.title).toBe("Self-approval probe");
    createdEntryIds.push(entryId);

    await waitForWorkflowInstance(dualCookie, entryId);

    const dualMe = await apiCall(dualCookie, "/api/user/me");
    const dualUserId = String(unwrapData(dualMe.body)._id ?? "");
    expect(dualUserId.length).toBeGreaterThan(0);

    expect(
      (
        await apiCall(dualCookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "review" }),
        })
      ).status,
    ).toBe(200);

    // C2: Author/submitter cannot even self-claim their own review step.
    const selfClaim = await apiCall(dualCookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({ entryId, assigneeId: dualUserId }),
    });
    expect(selfClaim.status).toBe(403);
    expect(JSON.stringify(selfClaim.body)).toContain("SELF_APPROVAL");

    // Even if an admin explicitly assigns the author to the review step,
    // C3 four-eyes must still refuse intermediate approval with 403 SELF_APPROVAL.
    expect(
      (
        await apiCall(adminCookie, "/api/workflows", {
          method: "PATCH",
          body: JSON.stringify({ entryId, assigneeId: dualUserId }),
        })
      ).status,
    ).toBe(200);

    const selfApprove = await apiCall(dualCookie, "/api/workflows", {
      method: "PATCH",
      body: JSON.stringify({ entryId, collectionId: COLLECTION, targetStateId: "approved" }),
    });
    expect(selfApprove.status).toBe(403);
    expect(JSON.stringify(selfApprove.body)).toContain("SELF_APPROVAL");
  }, 60_000);

  it("allows non-admin license-status reads and reviewer own-profile updates without 403 noise", async () => {
    // Editor & Reviewer polling extension license booleans must get 200 (not 403)
    const editorLic = await apiCall(
      authorCookie,
      "/api/system/license-status?type=dashboard&id=security",
    );
    expect(editorLic.status).toBe(200);
    expect(typeof editorLic.body?.active).toBe("boolean");

    const reviewerLic = await apiCall(
      reviewerACookie,
      "/api/system/license-status?type=widget&id=seo",
    );
    expect(reviewerLic.status).toBe(200);
    expect(typeof reviewerLic.body?.active).toBe("boolean");

    // Reviewer saving own user settings via /api/user/update-user-attributes must succeed
    const selfUpdate = await apiCall(reviewerACookie, "/api/user/update-user-attributes", {
      method: "PUT",
      body: JSON.stringify({
        user_id: "self",
        newUserData: { preferences: { rtc: { sounds: true } } },
      }),
    });
    expect(
      selfUpdate.status,
      `Reviewer self settings save: ${JSON.stringify(selfUpdate.body)}`,
    ).toBe(200);

    // Reviewer still cannot read/create arbitrary users or mutate another user's profile
    const dirRead = await apiCall(reviewerACookie, "/api/user");
    expect(dirRead.status).toBe(403);

    const otherUpdate = await apiCall(reviewerACookie, "/api/user/update-user-attributes", {
      method: "PUT",
      body: JSON.stringify({
        user_id: "00000000-0000-7000-8000-000000000099",
        newUserData: { username: "Hijacked" },
      }),
    });
    expect(otherUpdate.status).toBe(403);
  }, 60_000);
});
