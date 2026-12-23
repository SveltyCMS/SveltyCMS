/**
 * @file tests/unit/routes/inbox-page-server.test.ts
 * @description The inbox page must scope a message by the caller's OWN roles, not
 * by the tenant role table.
 *
 * `handleAuthorization` puts EVERY role of the tenant into `locals.roles` (the
 * access-management matrix renders from that table). The inbox loader used that
 * whole table as its recipient keys, so an author's inbox listed — and could mark
 * read — notifications addressed to `reviewer`. The role table is only a lookup
 * here: the scope may contain the roles the caller actually holds.
 *
 * Features:
 * - an author neither sees nor marks read a reviewer-addressed row
 * - a reviewer sees and marks read that same row without marking it read for another reviewer
 * - a directly addressed user still gets their own row (the inbox still works)
 * - safe internal `metadata.url` paths are projected to DTOs; external/protocol-relative URLs are stripped
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Role, User } from "@src/databases/auth/types";

/** In-memory `messages` store shared by the mocked adapter. */
const store = vi.hoisted(() => ({ rows: [] as any[] }));

function matches(row: any, filter: Record<string, any>): boolean {
  for (const [key, expected] of Object.entries(filter)) {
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
  crud: {
    findMany: vi.fn(async (_collection: string, filter: any, options?: any) => {
      const rows = store.rows.filter((row) => matches(row, filter));
      const sorted = [...rows].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      const limit = options?.limit ?? sorted.length;
      return { success: true, data: sorted.slice(0, limit) };
    }),
    count: vi.fn(async (_collection: string, filter: any) => ({
      success: true,
      data: store.rows.filter((row) => matches(row, filter)).length,
    })),
    findOne: vi.fn(async (_collection: string, filter: any) => ({
      success: true,
      data: store.rows.find((row) => matches(row, filter)) ?? null,
    })),
    insert: vi.fn(async (_collection: string, row: any) => {
      store.rows.push({ ...row, createdAt: new Date() });
      return { success: true, data: row };
    }),
    update: vi.fn(async (_collection: string, id: any, patch: any) => {
      const row = store.rows.find((entry) => String(entry._id) === String(id));
      if (!row) return { success: false, message: "not found" };
      Object.assign(row, patch);
      return { success: true, data: row };
    }),
  },
  system: {
    preferences: {
      get: vi.fn(async () => ({ success: false, data: null })),
      set: vi.fn(async () => ({ success: true })),
    },
  },
}));

const settingsMocks = vi.hoisted(() => ({
  getUntypedSetting: vi.fn(async () => undefined as unknown),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getUntypedSetting: settingsMocks.getUntypedSetting,
}));

vi.mock("@src/databases/db", () => ({
  getDb: vi.fn(() => adapter),
  dbAdapter: adapter,
  isDbConnected: vi.fn(() => true),
}));

import { load, actions } from "../../../src/routes/(app)/inbox/+page.server";

const TENANT_ROLES: Role[] = [
  { _id: "author", name: "Author", permissions: ["collections:read"] },
  { _id: "editor", name: "Editor", permissions: ["collections:read", "content:editor"] },
  {
    _id: "reviewer",
    name: "Reviewer",
    permissions: ["collections:read", "workflow:transition"],
  },
] as unknown as Role[];

const author = {
  _id: "u-author",
  email: "author@example.test",
  role: "author",
  roleIds: ["author"],
  permissions: ["collections:read"],
} as unknown as User;

const reviewer = {
  _id: "u-reviewer",
  email: "reviewer@example.test",
  role: "reviewer",
  roleIds: ["reviewer"],
  permissions: ["collections:read", "workflow:transition"],
} as unknown as User;

const secondReviewer = {
  _id: "u-reviewer-2",
  email: "reviewer2@example.test",
  role: "reviewer",
  roleIds: ["reviewer"],
  permissions: ["collections:read", "workflow:transition"],
} as unknown as User;

/** A full-tenant `locals`: the role table is NOT the caller's role list. */
const localsFor = (user: User) =>
  ({ user, roles: TENANT_ROLES, tenantId: null, isAdmin: false }) as unknown as App.Locals;

const REVIEWER_ROW = {
  _id: "msg-reviewer-1",
  tenantId: null,
  senderUserId: "u-author",
  recipientUserId: null,
  recipientRoleId: "reviewer",
  kind: "notification",
  subject: "Review required: In review",
  body: "Entry e-1 is waiting for reviewer",
  threadId: "e-1",
  dedupeKey: null,
  readAt: null,
  metadata: {},
  createdAt: new Date("2026-01-01T10:00:00Z"),
};

const DIRECT_ROW = {
  ...REVIEWER_ROW,
  _id: "msg-direct-1",
  recipientRoleId: null,
  recipientUserId: "u-author",
  subject: "Your entry was approved",
};

interface InboxMessageDto {
  id: string;
  subject: string;
  body: string;
  readAt: string | null;
  resolvedAt: string | null;
  url: string | null;
}

interface InboxLoadResult {
  messages: InboxMessageDto[];
  unread: number;
  smtpConfigured: boolean;
  unavailable: boolean;
}

async function callLoad(user: User): Promise<InboxLoadResult> {
  const data = await load({ locals: localsFor(user) } as never);
  return data as unknown as InboxLoadResult;
}

async function callMarkRead(user: User, id: string): Promise<{ updated: number }> {
  const request = new Request("http://localhost/inbox?/markRead", {
    method: "POST",
    body: new URLSearchParams({ id }),
  });
  const result = await actions.markRead({ request, locals: localsFor(user) } as never);
  return result as unknown as { updated: number };
}

describe("inbox scope is the caller's own roles", () => {
  beforeEach(() => {
    store.rows = [{ ...REVIEWER_ROW }, { ...DIRECT_ROW }];
    vi.clearAllMocks();
  });

  it("an author neither lists nor marks read a reviewer-addressed row", async () => {
    const data = await callLoad(author);
    const ids = (data.messages ?? []).map((row: any) => row.id);

    expect(ids).toEqual(["msg-direct-1"]);
    expect(ids).not.toContain("msg-reviewer-1");
    // Unread count is built from the same scope, so the badge cannot lie either.
    expect(data.unread).toBe(1);

    // The exact move the review found: mark-read by id, from another role's inbox.
    const result = await callMarkRead(author, "msg-reviewer-1");
    expect(result.updated).toBe(0);
    const row = store.rows.find((entry) => entry._id === "msg-reviewer-1");
    expect(row?.readAt).toBeNull();
  });

  it("a reviewer lists and marks read the row addressed to reviewer without affecting another reviewer", async () => {
    const data = await callLoad(reviewer);
    expect((data.messages ?? []).map((row: any) => row.id)).toEqual(["msg-reviewer-1"]);
    expect(data.unread).toBe(1);

    const result = await callMarkRead(reviewer, "msg-reviewer-1");
    expect(result.updated).toBe(1);

    // Role-addressed row keeps shared readAt NULL and records per-user readBy.
    const row = store.rows.find((entry) => entry._id === "msg-reviewer-1");
    expect(row?.readAt).toBeNull();
    expect(row?.metadata?.readBy?.["u-reviewer"]).toEqual(expect.any(String));

    // Reloading shows read for reviewer 1, still unread for reviewer 2.
    const afterReviewer1 = await callLoad(reviewer);
    expect(afterReviewer1.unread).toBe(0);
    expect(afterReviewer1.messages[0]?.readAt).toEqual(expect.any(String));

    const forReviewer2 = await callLoad(secondReviewer);
    expect(forReviewer2.unread).toBe(1);
    expect(forReviewer2.messages[0]?.readAt).toBeNull();
  });

  it("presents a resolved review request as resolved, not still waiting (F-014)", async () => {
    store.rows = [
      {
        ...REVIEWER_ROW,
        metadata: { resolvedAt: "2026-01-02T09:00:00Z", resolvedToState: "published" },
      },
    ];

    const data = await callLoad(reviewer);
    const message = data.messages[0];

    expect(message.resolvedAt).toBe("2026-01-02T09:00:00.000Z");
    expect(message.body).not.toMatch(/is waiting/i);
    expect(message.subject).toMatch(/resolved/i);
  });

  it("projects validated internal metadata.url paths and strips unsafe external URLs", async () => {
    store.rows = [
      {
        ...DIRECT_ROW,
        _id: "msg-safe-url",
        metadata: { url: "/en/collection/posts?edit=e-1" },
        createdAt: new Date("2026-01-01T10:05:00Z"),
      },
      {
        ...DIRECT_ROW,
        _id: "msg-stringified-safe-url",
        metadata: JSON.stringify({ url: "/en/collection/articles?edit=e-2" }),
        createdAt: new Date("2026-01-01T10:04:00Z"),
      },
      {
        ...DIRECT_ROW,
        _id: "msg-external-url",
        metadata: { url: "https://evil.com/phish" },
        createdAt: new Date("2026-01-01T10:03:00Z"),
      },
      {
        ...DIRECT_ROW,
        _id: "msg-proto-relative-url",
        metadata: { url: "//evil.com/phish" },
        createdAt: new Date("2026-01-01T10:02:00Z"),
      },
      {
        ...DIRECT_ROW,
        _id: "msg-js-url",
        metadata: { url: "javascript:alert(1)" },
        createdAt: new Date("2026-01-01T10:01:00Z"),
      },
      {
        ...DIRECT_ROW,
        _id: "msg-no-url",
        metadata: {},
        createdAt: new Date("2026-01-01T10:00:00Z"),
      },
    ];

    const data = await callLoad(author);
    const byId = Object.fromEntries((data.messages ?? []).map((m: any) => [m.id, m.url]));

    expect(byId).toEqual({
      "msg-safe-url": "/en/collection/posts?edit=e-1",
      "msg-stringified-safe-url": "/en/collection/articles?edit=e-2",
      "msg-external-url": null,
      "msg-proto-relative-url": null,
      "msg-js-url": null,
      "msg-no-url": null,
    });
  });

  it("fails the SMTP host lookup closed when the settings store throws (smtpConfigured=false)", async () => {
    settingsMocks.getUntypedSetting.mockRejectedValueOnce(new Error("preferences unavailable"));

    const data = await callLoad(author);

    expect(data.smtpConfigured).toBe(false);
    expect(data.unavailable).toBe(false);
  });
});
