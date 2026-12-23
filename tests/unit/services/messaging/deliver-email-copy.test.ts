/**
 * @file tests/unit/services/messaging/deliver-email-copy.test.ts
 * @description Opt-in email copy path of `deliver`: a direct user-addressed
 * message triggers a best-effort SMTP copy only when the recipient opted into
 * `messages.emailNotifications` AND SMTP is configured AND the user has an
 * email address.
 *
 * `sendOptionalEmailCopy` is fire-and-forget (a mail failure must never block
 * inbox delivery), so the delivery entry point returns immediately and the
 * copy is asserted after the async chain settles.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as any[],
  roles: [] as any[],
  /** Preferences keyed by name, resolved by the mocked adapter. */
  prefs: {} as Record<string, unknown>,
  /** Recipient user returned by `auth.getUserById`. */
  user: null as { email?: string } | null,
}));

const sendMailMock = vi.hoisted(() => vi.fn(async () => ({ success: true })));

vi.mock("@utils/email.server", () => ({
  sendMail: sendMailMock,
}));

const adapter = vi.hoisted(() => ({
  auth: {
    getAllRoles: vi.fn(async () => state.roles),
    getUserById: vi.fn(async () => ({ success: true, data: state.user })),
  },
  system: {
    preferences: {
      get: vi.fn(async (key: string) => {
        if (Object.prototype.hasOwnProperty.call(state.prefs, key)) {
          return { success: true, data: state.prefs[key] };
        }
        return { success: true, data: undefined };
      }),
    },
  },
  crud: {
    findMany: vi.fn(async () => ({ success: true, data: [] })),
    findOne: vi.fn(async () => ({ success: true, data: null })),
    count: vi.fn(async () => ({ success: true, data: 0 })),
    insert: vi.fn(async (_collection: string, row: any) => {
      const stored = { ...row, createdAt: new Date() };
      state.rows.push(stored);
      return { success: true, data: stored };
    }),
    update: vi.fn(async () => ({ success: true, data: null })),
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

describe("deliver(): opt-in email copy", () => {
  beforeEach(() => {
    state.rows = [];
    state.roles = [];
    state.prefs = {};
    state.user = null;
    sendMailMock.mockClear();
    vi.clearAllMocks();
  });

  it("sends an escaped HTML copy when the user opted in and SMTP is configured", async () => {
    state.prefs = { "messages.emailNotifications": true, SMTP_HOST: "smtp.example.com" };
    state.user = { email: "reviewer@example.com" };
    const { deliver } = await loadDeliver();

    await deliver({
      tenantId: "tenant-1",
      recipientUserId: "u-reviewer",
      subject: "Review required",
      body: "Check <entry> & more",
    });

    await vi.waitFor(() => expect(sendMailMock).toHaveBeenCalledTimes(1));
    expect(sendMailMock).toHaveBeenCalledWith({
      recipientEmail: "reviewer@example.com",
      subject: "Review required",
      templateName: "custom-email",
      props: { body: "Check &lt;entry&gt; &amp; more" },
    });
  });

  it("skips the copy when the user did not opt in", async () => {
    state.prefs = { "messages.emailNotifications": false, SMTP_HOST: "smtp.example.com" };
    state.user = { email: "reviewer@example.com" };
    const { deliver } = await loadDeliver();

    await deliver({ recipientUserId: "u-reviewer", subject: "a", body: "b" });

    await vi.waitFor(() => expect(adapter.system.preferences.get).toHaveBeenCalled());
    expect(sendMailMock).not.toHaveBeenCalled();
    expect(
      adapter.system.preferences.get.mock.calls.map((call: unknown[]) => call[0]),
    ).not.toContain("SMTP_HOST");
  });

  it("skips the copy when SMTP is not configured", async () => {
    state.prefs = { "messages.emailNotifications": true, SMTP_HOST: "" };
    state.user = { email: "reviewer@example.com" };
    const { deliver } = await loadDeliver();

    await deliver({ recipientUserId: "u-reviewer", subject: "a", body: "b" });

    await vi.waitFor(() =>
      expect(adapter.system.preferences.get.mock.calls.map((call: unknown[]) => call[0])).toContain(
        "SMTP_HOST",
      ),
    );
    expect(sendMailMock).not.toHaveBeenCalled();
    expect(adapter.auth.getUserById).not.toHaveBeenCalled();
  });

  it("skips the copy when the recipient has no email address", async () => {
    state.prefs = { "messages.emailNotifications": true, SMTP_HOST: "smtp.example.com" };
    state.user = { email: undefined };
    const { deliver } = await loadDeliver();

    await deliver({ recipientUserId: "u-reviewer", subject: "a", body: "b" });

    await vi.waitFor(() => expect(adapter.auth.getUserById).toHaveBeenCalled());
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("never fails inbox delivery when the email path throws", async () => {
    state.prefs = { "messages.emailNotifications": true, SMTP_HOST: "smtp.example.com" };
    state.user = { email: "reviewer@example.com" };
    sendMailMock.mockRejectedValueOnce(new Error("SMTP down"));
    const { deliver } = await loadDeliver();

    const result = await deliver({ recipientUserId: "u-reviewer", subject: "a", body: "b" });

    expect(result.success).toBe(true);
    expect(result.message?.recipientUserId).toBe("u-reviewer");
  });
});
