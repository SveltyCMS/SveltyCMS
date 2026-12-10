/**
 * @file tests/integration/messaging-backbone.test.ts
 * @description The messaging backbone on a provisioned SQLite adapter.
 *
 * Four promises the rest of the system now relies on:
 * 1. `deliver()` de-dupes on `dedupeKey` inside 24h (one announcement per event);
 * 2. a role-addressed row is ONE row that every holder of that role reads;
 * 3. an inbox can never see another tenant's rows (and cannot mark them read);
 * 4. a workflow transition that hands work to a required role produces exactly
 *    one message, addressed to that role.
 *
 * Uses the same zero-mock global-adapter slot as
 * `tests/integration/workflow-transition-concurrency.test.ts`, so the real
 * service + real adapter + real schema are exercised.
 */
import "../../src/utils/v8-shim";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, unlinkSync } from "node:fs";
import { setGlobal } from "@utils/native-utils";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import {
  deliver,
  getEmailNotificationPreference,
  listInbox,
  markAllRead,
  markRead,
  MESSAGES_COLLECTION,
  pruneMessages,
  setEmailNotificationPreference,
  unreadCount,
} from "@src/services/messaging/deliver";
import { workflowService } from "@src/services/background/workflow-service";

const GLOBAL_ADAPTER_KEY = "__DB_ADAPTER_INSTANCE__";
const GLOBAL_BOOT_PHASE_KEY = "__BOOT_PHASE__";
const GLOBAL_INIT_PROMISE_KEY = "__DB_INIT_PROMISE__";

const DB_DIR = "config/test-database";
const DB_PATH = `${DB_DIR}/messaging-backbone.sqlite`;
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

let db: IDBAdapter | null = null;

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

const actor = (id: string, role: Role): User =>
  ({
    _id: id as unknown as DatabaseId,
    role: String(role._id),
    roleIds: [role._id],
    isAdmin: false,
    email: `${id}@messages.test`,
    permissions: [...(role.permissions ?? [])],
  }) as unknown as User;

const AUTHOR = actor("u-author", ROLE_EDITOR);
const REVIEWER = actor("u-reviewer", ROLE_REVIEWER);

const DEFINITION = {
  _id: "3f1c2b3a-4d5e-4f60-8a7b-1c2d3e4f5a6b",
  tenantId: TENANT_A,
  collectionId: "posts",
  name: "Messaging workflow",
  gatePublication: false,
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
    {
      id: "t-send-back",
      from: "review",
      to: "draft",
      label: "Send back",
      requiredRole: ["reviewer"],
    },
    { id: "t-publish", from: "approved", to: "published", label: "Publish" },
  ],
};

async function allMessages(tenantId: string) {
  const adapter = db as IDBAdapter;
  const result = await adapter.crud.findMany(
    MESSAGES_COLLECTION,
    { tenantId } as any,
    { tenantId: tenantId as unknown as DatabaseId, bypassCache: true } as any,
  );
  if (!result.success) throw new Error(`messages read failed: ${result.message}`);
  return result.data as any[];
}

beforeAll(async () => {
  mkdirSync(DB_DIR, { recursive: true });
  try {
    unlinkSync(DB_PATH);
  } catch {}

  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  const adapter = new SQLiteAdapter() as unknown as IDBAdapter & { provision: () => Promise<void> };
  const connected = await adapter.connect(DB_PATH);
  if (!(connected as any).success) {
    throw new Error(`messaging test DB connect failed: ${(connected as any).message}`);
  }
  await adapter.provision();
  db = adapter;
  setGlobal(GLOBAL_ADAPTER_KEY, adapter);
  setGlobal(GLOBAL_BOOT_PHASE_KEY, "READY");
  setGlobal(GLOBAL_INIT_PROMISE_KEY, Promise.resolve({ adapter, auth: null }));

  const seeded = await adapter.crud.insert(
    "workflow_definitions",
    { ...DEFINITION } as any,
    { tenantId: TENANT_A as unknown as DatabaseId } as any,
  );
  if (!(seeded as any).success) {
    throw new Error(`seed workflow definition failed: ${(seeded as any).error?.message}`);
  }
  workflowService.invalidateWorkflowCache();
}, 120_000);

afterAll(async () => {
  if (db?.isConnected?.()) await db.disconnect();
  try {
    unlinkSync(DB_PATH);
  } catch {}
});

// isolation: shared — own SQLite adapter, in-process Request objects, never the shared server
describe("messages schema", () => {
  it("provisions the messages table with the three lookup indexes", async () => {
    const adapter = db as IDBAdapter & { sqlite?: any };
    const sqlite = (adapter as any).sqlite;
    const columns = (sqlite.prepare(`PRAGMA table_info("messages")`).all() as any[]).map(
      (row) => row.name,
    );
    expect(columns).toEqual(
      expect.arrayContaining([
        "_id",
        "tenantId",
        "senderUserId",
        "recipientUserId",
        "recipientRoleId",
        "kind",
        "subject",
        "body",
        "threadId",
        "dedupeKey",
        "readAt",
        "createdAt",
      ]),
    );

    const indexes = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='messages'`)
        .all() as any[]
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "idx_messages_recipient_user_read",
        "idx_messages_recipient_role_read",
        "idx_messages_tenant_created",
        // (tenant, dedupeKey) is unique — the constraint that settles the
        // find-then-insert race below. Two partial indexes: SQLite treats a NULL
        // tenantId as distinct in a plain unique index.
        "idx_messages_dedupe_global",
        "idx_messages_dedupe_tenant",
      ]),
    );
  });
});

describe("deliver()", () => {
  it("writes one row and reuses it for the same dedupeKey inside 24h", async () => {
    const first = await deliver({
      tenantId: TENANT_A,
      recipientUserId: "u-dedupe",
      subject: "One announcement",
      body: "Waiting for you",
      dedupeKey: "dedupe-1",
    });
    expect(first.success).toBe(true);
    expect(first.created).toBe(true);

    const second = await deliver({
      tenantId: TENANT_A,
      recipientUserId: "u-dedupe",
      subject: "One announcement",
      body: "Waiting for you",
      dedupeKey: "dedupe-1",
    });
    expect(second.created).toBe(false);
    expect(second.deduped).toBe(true);
    expect(String(second.message?._id)).toBe(String(first.message?._id));

    const rows = (await allMessages(TENANT_A)).filter((row) => row.dedupeKey === "dedupe-1");
    expect(rows).toHaveLength(1);

    const other = await deliver({
      tenantId: TENANT_A,
      recipientUserId: "u-dedupe",
      subject: "A different announcement",
      body: "Still waiting",
      dedupeKey: "dedupe-2",
    });
    expect(other.created).toBe(true);
  });

  it("concurrent deliveries of one dedupeKey leave exactly one row", async () => {
    // The race the old find-then-insert could not prevent: both callers read
    // "no fresh row" before either inserts. The unique index makes one of them
    // lose the insert and reuse the winner's row.
    const [first, second] = await Promise.all([
      deliver({
        tenantId: TENANT_A,
        recipientRoleId: "reviewer",
        subject: "Race",
        body: "one announcement",
        dedupeKey: "race-1",
      }),
      deliver({
        tenantId: TENANT_A,
        recipientRoleId: "reviewer",
        subject: "Race",
        body: "one announcement",
        dedupeKey: "race-1",
      }),
    ]);

    expect(first.success && second.success).toBe(true);
    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
    expect(String(first.message?._id)).toBe(String(second.message?._id));

    const rows = (await allMessages(TENANT_A)).filter((row) => row.dedupeKey === "race-1");
    expect(rows).toHaveLength(1);
  });

  it("rejects an ambiguous or missing recipient instead of guessing", async () => {
    await expect(deliver({ tenantId: TENANT_A, subject: "x", body: "y" } as any)).rejects.toThrow(
      /recipientUserId or recipientRoleId/,
    );
    await expect(
      deliver({
        tenantId: TENANT_A,
        recipientUserId: "u1",
        recipientRoleId: "reviewer",
        subject: "x",
        body: "y",
      }),
    ).rejects.toThrow(/exactly one recipient/);
  });
});

describe("role-addressed delivery", () => {
  it("is one row that every holder of the role reads", async () => {
    const delivered = await deliver({
      tenantId: TENANT_A,
      recipientRoleId: "reviewer",
      subject: "Review required",
      body: "Entry e-role is waiting",
      threadId: "e-role",
    });
    expect(delivered.created).toBe(true);

    const holderA = await listInbox({
      tenantId: TENANT_A,
      userId: "u-reviewer-a",
      roleIds: ["reviewer"],
    });
    const holderB = await listInbox({
      tenantId: TENANT_A,
      userId: "u-reviewer-b",
      roleIds: ["editor", "reviewer"],
    });
    const outsider = await listInbox({
      tenantId: TENANT_A,
      userId: "u-editor",
      roleIds: ["editor"],
    });

    const matchA = holderA.find((row) => row.threadId === "e-role");
    const matchB = holderB.find((row) => row.threadId === "e-role");
    expect(matchA).toBeTruthy();
    expect(String(matchB?._id)).toBe(String(matchA?._id));
    expect(outsider.some((row) => row.threadId === "e-role")).toBe(false);
    expect(
      await unreadCount({ tenantId: TENANT_A, userId: "u-reviewer-a", roleIds: ["reviewer"] }),
    ).toBeGreaterThanOrEqual(1);
  });
});

describe("cross-tenant isolation", () => {
  it("never lists or marks another tenant's rows", async () => {
    const delivered = await deliver({
      tenantId: TENANT_A,
      recipientUserId: "u-shared",
      subject: "Tenant A only",
      body: "secret",
      dedupeKey: "iso-1",
    });
    const id = String(delivered.message?._id);

    const foreignInbox = await listInbox({ tenantId: TENANT_B, userId: "u-shared", roleIds: [] });
    expect(foreignInbox).toHaveLength(0);
    expect(await unreadCount({ tenantId: TENANT_B, userId: "u-shared" })).toBe(0);

    const stolen = await markRead([id], { tenantId: TENANT_B, userId: "u-shared" });
    expect(stolen).toBe(0);

    const own = await listInbox({ tenantId: TENANT_A, userId: "u-shared", roleIds: [] });
    expect(own.some((row) => String(row._id) === id && row.readAt == null)).toBe(true);
  });
});

describe("workflow transitions", () => {
  it("produce exactly one message to the required role", async () => {
    const entryId = "entry-messaging-1";
    await workflowService.transition(
      entryId,
      "draft",
      AUTHOR,
      [ROLE_EDITOR],
      TENANT_A,
      undefined,
      undefined,
      "posts",
    );
    // Start state has no required-role transitions: no message yet.
    expect((await allMessages(TENANT_A)).filter((row) => row.threadId === entryId)).toHaveLength(0);

    await workflowService.transition(entryId, "review", AUTHOR, [ROLE_EDITOR], TENANT_A);

    const rows = (await allMessages(TENANT_A)).filter((row) => row.threadId === entryId);
    expect(rows).toHaveLength(1);
    expect(rows[0].recipientRoleId).toBe("reviewer");
    expect(rows[0].kind).toBe("notification");
    expect(String(rows[0].subject)).toContain("In review");
    expect(rows[0].readAt).toBeNull();

    const reviewerInbox = await listInbox({
      tenantId: TENANT_A,
      userId: String(REVIEWER._id),
      roleIds: ["reviewer"],
    });
    expect(reviewerInbox.filter((row) => row.threadId === entryId)).toHaveLength(1);

    // Transitioning out of "review" -> "approved" resolves "Review required: In review",
    // then announces the next non-final gate ("Review required: Approved").
    await workflowService.transition(entryId, "approved", REVIEWER, [ROLE_REVIEWER], TENANT_A);
    const afterApproveUnread = await listInbox({
      tenantId: TENANT_A,
      userId: "u-reviewer-b",
      roleIds: ["reviewer"],
      unreadOnly: true,
    });
    expect(
      afterApproveUnread.some(
        (row) => row.threadId === entryId && row.subject === "Review required: In review",
      ),
    ).toBe(false);

    // A second reviewer transitioning to the final state ("published") resolves "Review required: Approved",
    // leaving zero unread review notices for any reviewer.
    const SECOND_REVIEWER = actor("u-reviewer-b", ROLE_REVIEWER);
    await workflowService.transition(
      entryId,
      "published",
      SECOND_REVIEWER,
      [ROLE_REVIEWER],
      TENANT_A,
    );
    const afterPublishUnread = await listInbox({
      tenantId: TENANT_A,
      userId: "u-reviewer-b",
      roleIds: ["reviewer"],
      unreadOnly: true,
    });
    expect(
      afterPublishUnread.some(
        (row) => row.threadId === entryId && String(row.subject).startsWith("Review required:"),
      ),
    ).toBe(false);
  });
});

describe("inbox state", () => {
  it("marks one and then all messages read", async () => {
    const scope = { tenantId: TENANT_A, userId: "u-mark", roleIds: [] as string[] };
    const first = await deliver({
      tenantId: TENANT_A,
      recipientUserId: "u-mark",
      subject: "first",
      body: "1",
    });
    await deliver({ tenantId: TENANT_A, recipientUserId: "u-mark", subject: "second", body: "2" });

    expect(await unreadCount(scope)).toBe(2);
    expect(await markRead([String(first.message?._id)], scope)).toBe(1);
    expect(await unreadCount(scope)).toBe(1);
    expect(await markAllRead(scope)).toBe(1);
    expect(await unreadCount(scope)).toBe(0);
    expect(await markAllRead(scope)).toBe(0);
  });

  it("keeps the email preference off by default and per user", async () => {
    expect(await getEmailNotificationPreference({ userId: "u-pref", tenantId: TENANT_A })).toBe(
      false,
    );
    expect(
      await setEmailNotificationPreference({ userId: "u-pref", tenantId: TENANT_A }, true),
    ).toBe(true);
    expect(await getEmailNotificationPreference({ userId: "u-pref", tenantId: TENANT_A })).toBe(
      true,
    );
    expect(
      await getEmailNotificationPreference({ userId: "u-other-pref", tenantId: TENANT_A }),
    ).toBe(false);
  });
});

describe("pruneMessages()", () => {
  it("removes read rows past retention and keeps fresh ones", async () => {
    const adapter = db as IDBAdapter;
    const old = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    const tenants = [TENANT_B];
    const inserted = await adapter.crud.insert(
      MESSAGES_COLLECTION,
      {
        _id: "4f1c2b3a-4d5e-4f60-8a7b-1c2d3e4f5a6b",
        tenantId: tenants[0],
        recipientUserId: "u-prune",
        kind: "notification",
        subject: "old",
        body: "old",
        readAt: old,
        metadata: {},
        // Back-dated at insert: `createdAt` is what the prune candidate query
        // filters on (index-backed), and updates do not own that column.
        createdAt: old,
        updatedAt: old,
      } as any,
      { tenantId: tenants[0] as unknown as DatabaseId } as any,
    );
    expect((inserted as any).success).toBe(true);

    await deliver({
      tenantId: TENANT_B,
      recipientUserId: "u-prune",
      subject: "fresh",
      body: "fresh",
    });

    const result = await pruneMessages({ tenantId: TENANT_B });
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    const remaining = await allMessages(TENANT_B);
    expect(
      remaining.some((row) => String(row._id) === "4f1c2b3a-4d5e-4f60-8a7b-1c2d3e4f5a6b"),
    ).toBe(false);
    expect(remaining.filter((row) => row.subject === "fresh")).toHaveLength(1);
  });
});

describe("inbox route", () => {
  const INBOX_ROUTE = "../../src/routes/(app)/inbox/+page.server";

  function locals(user: User | null) {
    return {
      user,
      tenantId: TENANT_A,
      roles: [ROLE_REVIEWER],
    } as unknown as App.Locals;
  }

  it("load returns the caller's unread count and inbox rows", async () => {
    const { load } = await import(INBOX_ROUTE);
    const data = (await load({ locals: locals(REVIEWER) } as any)) as any;
    expect(typeof data.unread).toBe("number");
    expect(Array.isArray(data.messages)).toBe(true);
    expect(data.unavailable).toBe(false);
  });

  it("load rejects an anonymous visitor with a login redirect", async () => {
    const { load } = await import(INBOX_ROUTE);
    await expect(load({ locals: locals(null) } as any)).rejects.toMatchObject({ status: 302 });
  });

  it("markRead action persists readAt and the reload shows it read", async () => {
    const { actions, load } = await import(INBOX_ROUTE);
    const delivered = await deliver({
      tenantId: TENANT_A,
      recipientUserId: String(REVIEWER._id),
      subject: "route persistence",
      body: "mark me",
      dedupeKey: "route-persistence-1",
    });
    const id = String(delivered.message?._id);

    const form = new FormData();
    form.set("id", id);
    const result = (await actions.markRead({
      request: new Request("http://localhost/inbox", { method: "POST", body: form }),
      locals: locals(REVIEWER),
    } as any)) as any;
    expect(result.updated).toBe(1);

    const reloaded = (await load({ locals: locals(REVIEWER) } as any)) as any;
    const row = reloaded.messages.find((message: any) => message.id === id);
    expect(row.readAt).toEqual(expect.any(String));
  });
});

describe("inbox route validation", () => {
  it("markRead action rejects a missing message id with 400", async () => {
    const { actions } = await import("../../src/routes/(app)/inbox/+page.server");
    const result = (await actions.markRead({
      request: new Request("http://localhost/inbox", { method: "POST", body: new FormData() }),
      locals: {
        user: REVIEWER,
        tenantId: TENANT_A,
        roles: [ROLE_REVIEWER],
      } as unknown as App.Locals,
    } as any)) as any;
    expect(result.status).toBe(400);
    expect(result.data.success).toBe(false);
  });
});

describe("inbox route concurrency", () => {
  it("serves two parallel inbox loads with the same counts", async () => {
    const { load } = await import("../../src/routes/(app)/inbox/+page.server");
    const forReviewer = {
      user: REVIEWER,
      tenantId: TENANT_A,
      roles: [ROLE_REVIEWER],
    } as unknown as App.Locals;
    const [first, second] = await Promise.all([
      load({ locals: forReviewer } as any) as any,
      load({ locals: forReviewer } as any) as any,
    ]);
    expect(first.unread).toBe(second.unread);
    expect(first.messages.length).toBe(second.messages.length);
  });
});
