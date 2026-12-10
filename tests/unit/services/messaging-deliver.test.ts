/**
 * @file tests/unit/services/messaging-deliver.test.ts
 * @description Addressing and idempotency contract of the single messaging entry
 * point.
 *
 * Two defects lived here:
 * - a role NAME (`requiredRole` accepts names) was stored verbatim as
 *   `recipientRoleId`, a varchar(36) id column — so the row was addressed to a
 *   key the role table never matches under that spelling and long enough to
 *   overflow;
 * - the 24h dedupe was a find-then-insert, so two concurrent callers both saw
 *   "no row" and both inserted. The unique index on (tenantId, dedupeKey) is the
 *   arbiter; the loser of the race must reuse the winner's row, not fail.
 *
 * Features:
 * - role name resolves to the role `_id` before it is stored
 * - an unknown role key is preserved (fail-soft, still reachable by name)
 * - a unique-violation on insert re-reads the winner and reports `deduped`
 * - the same race reported as `{ success: false, message }` is settled the same way
 * - role-addressed notifications track per-user read state in `metadata.readBy`
 * - JSON-stringified `metadata` (SQLite/MariaDB) is handled defensively
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as any[],
  roles: [] as any[],
  /** Injected failure for the next insert call (throwing adapters). */
  insertError: null as null | (() => never),
  /** Injected result for the next insert call (adapters that return a failure). */
  insertResult: null as null | (() => { success: boolean; message?: string }),
}));

function matchesFilter(row: any, filter: Record<string, any>): boolean {
  for (const [key, expected] of Object.entries(filter ?? {})) {
    if (expected === undefined) continue;
    const value = row[key];
    if (expected && typeof expected === "object" && "$in" in expected) {
      if (!(expected.$in as unknown[]).map(String).includes(String(value))) return false;
      continue;
    }
    if (expected === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (String(value) !== String(expected)) return false;
  }
  return true;
}

const adapter = vi.hoisted(() => ({
  auth: {
    getAllRoles: vi.fn(async () => state.roles),
  },
  crud: {
    findMany: vi.fn(async (_collection: string, filter: any, options?: any) => {
      const matched = state.rows.filter((row) => matchesFilter(row, filter));
      const sorted = [...matched].sort(
        (a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime(),
      );
      const limit = options?.limit ?? sorted.length;
      return { success: true, data: sorted.slice(0, limit) };
    }),
    findOne: vi.fn(async (_collection: string, filter: any) => ({
      success: true,
      data: state.rows.find((row) => matchesFilter(row, filter)) ?? null,
    })),
    count: vi.fn(async (_collection: string, filter: any) => ({
      success: true,
      data: state.rows.filter((row) => matchesFilter(row, filter)).length,
    })),
    insert: vi.fn(async (_collection: string, row: any) => {
      if (state.insertError) state.insertError();
      if (state.insertResult) return state.insertResult();
      const stored = { ...row, createdAt: new Date() };
      state.rows.push(stored);
      return { success: true, data: stored };
    }),
    update: vi.fn(async (_collection: string, id: any, patch: any) => {
      const row = state.rows.find((entry) => String(entry._id) === String(id));
      if (!row) return { success: false, message: "not found" };
      Object.assign(row, patch);
      return { success: true, data: row };
    }),
  },
}));

vi.mock("@src/databases/db", () => ({
  getDb: vi.fn(() => adapter),
  dbAdapter: adapter,
  isDbConnected: vi.fn(() => true),
}));

async function loadDeliver() {
  vi.resetModules();
  return await import("@src/services/messaging/deliver");
}

describe("deliver(): role addressing", () => {
  beforeEach(() => {
    state.rows = [];
    state.roles = [];
    state.insertError = null;
    state.insertResult = null;
    adapter.auth.getAllRoles.mockImplementation(async () => state.roles);
    vi.clearAllMocks();
  });

  it("resolves a role NAME to its role _id before storing it", async () => {
    state.roles = [{ _id: "8f14e45f-ceea-467f-a1b2-0c0ffee12345", name: "Content Reviewer" }];
    const { deliver } = await loadDeliver();

    const result = await deliver({
      recipientRoleId: "Content Reviewer",
      subject: "Review required",
      body: "Entry e-1 is waiting",
    });

    expect(result.success).toBe(true);
    expect(result.message?.recipientRoleId).toBe("8f14e45f-ceea-467f-a1b2-0c0ffee12345");
    expect(state.rows[0].recipientRoleId).toBe("8f14e45f-ceea-467f-a1b2-0c0ffee12345");
  });

  it("keeps a role _id untouched and preserves an unknown key", async () => {
    state.roles = [{ _id: "reviewer", name: "Reviewer" }];
    const { deliver } = await loadDeliver();

    await deliver({ recipientRoleId: "reviewer", subject: "a", body: "b" });
    expect(state.rows[0].recipientRoleId).toBe("reviewer");

    await deliver({ recipientRoleId: "ghost-role", subject: "c", body: "d" });
    expect(state.rows[1].recipientRoleId).toBe("ghost-role");
  });
});

describe("deliver(): dedupe is decided by the unique index, not only by the read", () => {
  beforeEach(() => {
    state.rows = [];
    state.roles = [];
    state.insertError = null;
    state.insertResult = null;
    adapter.auth.getAllRoles.mockImplementation(async () => state.roles);
    vi.clearAllMocks();
  });

  it("reuses the winner's row when a concurrent insert trips the unique index", async () => {
    const { deliver } = await loadDeliver();

    // The other caller committed between our findMany and our insert.
    state.insertError = () => {
      state.rows.push({
        _id: "winner-1",
        tenantId: null,
        dedupeKey: "workflow-transition:global:e-1:review",
        subject: "Review required",
        body: "winner",
        readAt: null,
        createdAt: new Date(),
      });
      throw new Error("UNIQUE constraint failed: messages.dedupeKey, messages.tenantId");
    };

    const result = await deliver({
      recipientUserId: "u-reviewer",
      subject: "Review required",
      body: "loser",
      dedupeKey: "workflow-transition:global:e-1:review",
    });

    expect(result.success).toBe(true);
    expect(result.created).toBe(false);
    expect(result.deduped).toBe(true);
    expect(String(result.message?._id)).toBe("winner-1");
    // Exactly one row carries the key.
    expect(
      state.rows.filter((row) => row.dedupeKey === "workflow-transition:global:e-1:review"),
    ).toHaveLength(1);
  });

  it("settles the same race when the adapter reports it as a failed insert", async () => {
    const { deliver } = await loadDeliver();

    // Adapters that return `{ success: false }` instead of throwing. The winner
    // commits inside our insert call — after our dedupe read.
    state.insertResult = () => {
      state.rows.push({
        _id: "winner-2",
        tenantId: null,
        dedupeKey: "dup-2",
        subject: "Review required",
        body: "winner",
        readAt: null,
        createdAt: new Date(),
      });
      return {
        success: false,
        message: 'duplicate key value violates unique constraint "messages_dedupe_unique_idx"',
      };
    };

    const result = await deliver({
      recipientUserId: "u-reviewer",
      subject: "Review required",
      body: "loser",
      dedupeKey: "dup-2",
    });

    expect(result.success).toBe(true);
    expect(result.deduped).toBe(true);
    expect(String(result.message?._id)).toBe("winner-2");
  });

  it("still reports a plain storage failure instead of pretending it deduped", async () => {
    const { deliver } = await loadDeliver();
    state.insertResult = () => ({ success: false, message: "connection reset" });

    const result = await deliver({
      recipientUserId: "u-reviewer",
      subject: "Review required",
      body: "body",
      dedupeKey: "dup-3",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("connection reset");
  });
});

describe("per-user read state on shared role notifications", () => {
  beforeEach(() => {
    state.rows = [];
    state.roles = [{ _id: "reviewer", name: "Reviewer" }];
    state.insertError = null;
    state.insertResult = null;
    adapter.auth.getAllRoles.mockImplementation(async () => state.roles);
    vi.clearAllMocks();
  });

  it("keeps a role message unread for Reviewer B after Reviewer A marks it read, then marks read for both when B reads it", async () => {
    const { deliver, listInbox, markRead, unreadCount } = await loadDeliver();

    const delivered = await deliver({
      tenantId: "tenant-1",
      recipientRoleId: "reviewer",
      subject: "Review required: In review",
      body: "Entry e-42 is waiting",
      threadId: "e-42",
      metadata: {
        source: "workflow",
        url: "/en/collection/posts?edit=e-42",
      },
    });
    expect(delivered.success).toBe(true);
    const id = String(delivered.message?._id);

    const reviewerA = { tenantId: "tenant-1", userId: "u-reviewer-a", roleIds: ["reviewer"] };
    const reviewerB = { tenantId: "tenant-1", userId: "u-reviewer-b", roleIds: ["reviewer"] };

    // Initially unread for both reviewers.
    expect(await unreadCount(reviewerA)).toBe(1);
    expect(await unreadCount(reviewerB)).toBe(1);
    expect((await listInbox(reviewerA))[0]?.readAt).toBeNull();
    expect((await listInbox(reviewerB))[0]?.readAt).toBeNull();

    // Reviewer A marks the shared role message read.
    expect(await markRead([id], reviewerA)).toBe(1);

    // The shared readAt column stays NULL; per-user state lives in metadata.readBy.
    expect(state.rows[0].readAt).toBeNull();
    expect(state.rows[0].metadata).toMatchObject({
      source: "workflow",
      url: "/en/collection/posts?edit=e-42",
      readBy: {
        "u-reviewer-a": expect.any(String),
      },
    });

    // Reviewer A now sees it as read everywhere (and a second markRead is a no-op).
    expect(await unreadCount(reviewerA)).toBe(0);
    expect((await listInbox(reviewerA))[0]?.readAt).toEqual(expect.any(String));
    expect(await listInbox({ ...reviewerA, unreadOnly: true })).toHaveLength(0);
    expect(await markRead([id], reviewerA)).toBe(0);

    // Reviewer B STILL sees the exact same row as unread in both listInbox() and unreadCount().
    expect(await unreadCount(reviewerB)).toBe(1);
    const inboxB = await listInbox(reviewerB);
    expect(inboxB).toHaveLength(1);
    expect(inboxB[0]?.readAt).toBeNull();
    expect(await listInbox({ ...reviewerB, unreadOnly: true })).toHaveLength(1);

    // Reviewer B marks it read: now read for BOTH reviewers, preserving A's timestamp.
    expect(await markRead([id], reviewerB)).toBe(1);
    expect(state.rows[0].readAt).toBeNull();
    expect(state.rows[0].metadata.readBy).toMatchObject({
      "u-reviewer-a": expect.any(String),
      "u-reviewer-b": expect.any(String),
    });

    expect(await unreadCount(reviewerA)).toBe(0);
    expect(await unreadCount(reviewerB)).toBe(0);
    expect((await listInbox(reviewerA))[0]?.readAt).toEqual(expect.any(String));
    expect((await listInbox(reviewerB))[0]?.readAt).toEqual(expect.any(String));
    expect(await listInbox({ ...reviewerB, unreadOnly: true })).toHaveLength(0);
  });

  it("still stamps the row readAt column directly for direct user messages", async () => {
    const { deliver, listInbox, markRead, unreadCount } = await loadDeliver();

    const delivered = await deliver({
      tenantId: "tenant-1",
      recipientUserId: "u-direct",
      subject: "Approved",
      body: "Your entry was approved",
    });
    const id = String(delivered.message?._id);
    const scope = { tenantId: "tenant-1", userId: "u-direct", roleIds: [] };

    expect(await unreadCount(scope)).toBe(1);
    expect(await markRead([id], scope)).toBe(1);
    expect(state.rows[0].readAt).toBeInstanceOf(Date);
    expect(state.rows[0].metadata?.readBy).toBeUndefined();
    expect(await unreadCount(scope)).toBe(0);
    expect((await listInbox(scope))[0]?.readAt).toBeInstanceOf(Date);
  });

  it("handles JSON-stringified metadata defensively (SQLite/MariaDB)", async () => {
    const { listInbox, markRead, readAtForUser, unreadCount } = await loadDeliver();

    state.rows.push({
      _id: "msg-json-str",
      tenantId: null,
      senderUserId: null,
      recipientUserId: null,
      recipientRoleId: "reviewer",
      kind: "notification",
      subject: "Review required",
      body: "Waiting",
      readAt: null,
      metadata: JSON.stringify({
        url: "/en/collection/posts?edit=e-99",
        readBy: { "u-reviewer-a": "2026-06-01T10:00:00.000Z" },
      }),
      createdAt: new Date("2026-06-01T09:00:00.000Z"),
    });

    expect(readAtForUser(state.rows[0], "u-reviewer-a")).toBe("2026-06-01T10:00:00.000Z");
    expect(readAtForUser(state.rows[0], "u-reviewer-b")).toBeNull();

    const reviewerA = { tenantId: null, userId: "u-reviewer-a", roleIds: ["reviewer"] };
    const reviewerB = { tenantId: null, userId: "u-reviewer-b", roleIds: ["reviewer"] };

    expect(await unreadCount(reviewerA)).toBe(0);
    expect(await unreadCount(reviewerB)).toBe(1);
    expect((await listInbox(reviewerA))[0]?.readAt).toBe("2026-06-01T10:00:00.000Z");
    expect((await listInbox(reviewerB))[0]?.readAt).toBeNull();

    // Marking read parses the stringified metadata and preserves existing keys + A's timestamp.
    expect(await markRead(["msg-json-str"], reviewerB)).toBe(1);
    expect(state.rows[0].metadata).toMatchObject({
      url: "/en/collection/posts?edit=e-99",
      readBy: {
        "u-reviewer-a": "2026-06-01T10:00:00.000Z",
        "u-reviewer-b": expect.any(String),
      },
    });
    expect(await unreadCount(reviewerB)).toBe(0);
  });

  it("resolves pending review notifications for all reviewers on state transition without touching author outcome messages", async () => {
    const { deliver, listInbox, resolvePendingReviewNotifications, unreadCount } =
      await loadDeliver();

    await deliver({
      tenantId: "tenant-1",
      recipientRoleId: "reviewer",
      kind: "notification",
      subject: "Review required: In review",
      body: "Waiting for review",
      threadId: "entry-42",
      dedupeKey: "workflow-transition:tenant-1:entry-42:review:reviewer:1",
      metadata: {
        source: "workflow",
        collectionId: "posts",
        entryId: "entry-42",
        stateId: "review",
      },
    });
    await deliver({
      tenantId: "tenant-1",
      recipientUserId: "u-author",
      kind: "notification",
      subject: "Approved: Published",
      body: "Your entry was approved",
      threadId: "entry-42",
      dedupeKey: "workflow-author:tenant-1:entry-42:approved:2",
      metadata: {
        source: "workflow",
        outcome: "approved",
        collectionId: "posts",
        entryId: "entry-42",
        stateId: "approved",
      },
    });

    const reviewerA = { tenantId: "tenant-1", userId: "u-reviewer-a", roleIds: ["reviewer"] };
    const reviewerB = { tenantId: "tenant-1", userId: "u-reviewer-b", roleIds: ["reviewer"] };
    const author = { tenantId: "tenant-1", userId: "u-author", roleIds: [] };

    expect(await unreadCount(reviewerA)).toBe(1);
    expect(await unreadCount(reviewerB)).toBe(1);

    const resolved = await resolvePendingReviewNotifications({
      tenantId: "tenant-1",
      collectionId: "posts",
      entryId: "entry-42",
      resolvedToState: "approved",
      resolvedByUserId: "u-reviewer-a",
    });
    expect(resolved).toBe(1);

    // Pending review notice is now resolved for ALL holders of the reviewer role.
    expect(await unreadCount(reviewerA)).toBe(0);
    expect(await unreadCount(reviewerB)).toBe(0);
    expect(await listInbox({ ...reviewerB, unreadOnly: true })).toHaveLength(0);
    expect(state.rows[0].readAt).toBeInstanceOf(Date);
    expect(state.rows[0].metadata).toMatchObject({
      resolvedAt: expect.any(String),
      resolvedToState: "approved",
      resolvedBy: "u-reviewer-a",
    });

    // Author outcome message remains unread.
    expect(await unreadCount(author)).toBe(1);
  });
});
