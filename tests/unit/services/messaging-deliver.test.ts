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

const adapter = vi.hoisted(() => ({
  auth: {
    getAllRoles: vi.fn(async () => state.roles),
  },
  crud: {
    findMany: vi.fn(async (_collection: string, filter: any) => ({
      success: true,
      data: state.rows.filter(
        (row) =>
          (filter.dedupeKey === undefined || row.dedupeKey === filter.dedupeKey) &&
          (filter.tenantId === undefined || row.tenantId === filter.tenantId),
      ),
    })),
    insert: vi.fn(async (_collection: string, row: any) => {
      if (state.insertError) state.insertError();
      if (state.insertResult) return state.insertResult();
      state.rows.push({ ...row, createdAt: new Date() });
      return { success: true, data: row };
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
