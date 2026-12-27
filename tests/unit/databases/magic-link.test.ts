/**
 * @file tests/unit/databases/magic-link.test.ts
 * @description Unit tests for magic-link service module.
 *
 * Covers successful token creation and user-not-found privacy
 * (always returns sent=true — do not reveal account existence).
 *
 * Mocks are intentionally complete so this file stays green when run in the
 * full databases suite (prevents vi.mock leakage from siblings like
 * cache-service.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/databases/db", () => ({
  auth: {
    checkUser: vi.fn(),
    createToken: vi.fn().mockResolvedValue("magic-token-abc"),
    consumeToken: vi.fn(),
    createSession: vi.fn(),
    createSessionCookie: vi.fn(),
    updateUserAttributes: vi.fn(),
    getAllRoles: vi.fn().mockResolvedValue([]),
  },
  dbAdapter: {
    system: {
      preferences: {
        get: vi.fn().mockResolvedValue({ success: false, data: null }),
      },
    },
  },
  dbInitPromise: Promise.resolve(),
  getDb: vi.fn(),
  getAuth: vi.fn(),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

// Full settings export surface — incomplete mocks from other files can omit
// getPublicSettingSync and break the publicEnv import chain under full suite.
vi.mock("@src/services/core/settings-service", async () => {
  const { createSettingsServiceMock } = await import("./helpers/settings-service-mock");
  return createSettingsServiceMock((key: string) =>
    key === "JWT_SECRET_KEY" ? "test-jwt-secret-key-at-least-32-chars!" : false,
  );
});

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: vi.fn().mockResolvedValue(null) },
}));

vi.mock("@utils/email.server", () => ({
  sendMail: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { log: vi.fn().mockResolvedValue(true) },
  AuditEventType: {
    MAGIC_LINK_REQUESTED: "magic_link_requested",
    MAGIC_LINK_SUCCESS: "magic_link_success",
  },
}));

describe("magic-link service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sendMagicLinkForEmail should create token when user exists", async () => {
    const { auth } = await import("@src/databases/db");
    (auth.checkUser as any).mockResolvedValue({
      _id: "u1",
      email: "user@test.com",
    });

    const { sendMagicLinkForEmail } = await import("@src/databases/auth/magic-link");
    const event = {
      request: { url: "http://localhost:5173/login" },
    } as any;

    const result = await sendMagicLinkForEmail(event, "user@test.com");
    expect(result.sent).toBe(true);
    expect(auth.createToken).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: "u1", type: "magic_link" }),
    );
  });

  it("returns sent=true even when user not found (don't reveal existence)", async () => {
    const { auth } = await import("@src/databases/db");
    (auth.checkUser as any).mockResolvedValue(null);

    const { sendMagicLinkForEmail } = await import("@src/databases/auth/magic-link");
    const event = {
      request: { url: "http://localhost:5173/login" },
    } as any;

    const result = await sendMagicLinkForEmail(event, "unknown@test.com");
    expect(result.sent).toBe(true);
    expect(auth.createToken).not.toHaveBeenCalled();
  });

  describe("dev link exposure (opt-in only)", () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env.NODE_ENV = originalEnv.NODE_ENV;
      if (originalEnv.ALLOW_MAGIC_LINK_IN_RESPONSE === undefined) {
        delete process.env.ALLOW_MAGIC_LINK_IN_RESPONSE;
      } else {
        process.env.ALLOW_MAGIC_LINK_IN_RESPONSE = originalEnv.ALLOW_MAGIC_LINK_IN_RESPONSE;
      }
    });

    async function sendToExistingUser() {
      const { auth } = await import("@src/databases/db");
      (auth.checkUser as any).mockResolvedValue({ _id: "u1", email: "user@test.com" });
      const { sendMagicLinkForEmail } = await import("@src/databases/auth/magic-link");
      const event = { request: { url: "http://localhost:5173/login" } } as any;
      return sendMagicLinkForEmail(event, "user@test.com");
    }

    it("omits devLink by default — the sign-in URL never rides in the result", async () => {
      delete process.env.ALLOW_MAGIC_LINK_IN_RESPONSE;
      process.env.NODE_ENV = "test";

      const result = await sendToExistingUser();
      expect(result.sent).toBe(true);
      expect(result).not.toHaveProperty("devLink");
      expect(JSON.stringify(result)).not.toContain("magic_token=");
    });

    it("returns devLink only with ALLOW_MAGIC_LINK_IN_RESPONSE=true", async () => {
      process.env.NODE_ENV = "test";
      process.env.ALLOW_MAGIC_LINK_IN_RESPONSE = "true";

      const result = await sendToExistingUser();
      expect(result).toHaveProperty("devLink");
      expect(String(result.devLink)).toContain("magic_token=");
    });

    it("never returns devLink in production, even with the flag set", async () => {
      process.env.NODE_ENV = "production";
      process.env.ALLOW_MAGIC_LINK_IN_RESPONSE = "true";

      const result = await sendToExistingUser();
      expect(result).not.toHaveProperty("devLink");
    });
  });

  describe("verifyMagicLink token consumption ordering", () => {
    function createMockCookies() {
      const jar = new Map<string, string>();
      return {
        get: vi.fn((name: string) => jar.get(name)),
        set: vi.fn((name: string, value: string) => {
          jar.set(name, value);
        }),
      };
    }

    it("consumes the one-time token before returning requires2FA for an MFA-enrolled user", async () => {
      const { auth } = await import("@src/databases/db");
      const { pluginRegistry } = await import("@src/plugins");
      const { verifyMagicLink } = await import("@src/databases/auth/magic-link");

      vi.mocked(pluginRegistry.runAuthHooks).mockResolvedValueOnce(null);
      vi.mocked(auth.checkUser).mockResolvedValue({
        _id: "u-mfa",
        email: "mfa@test.com",
        is2FAEnabled: true,
      } as never);
      vi.mocked(auth.consumeToken)
        .mockResolvedValueOnce({ status: true } as never)
        .mockResolvedValueOnce({ status: false, message: "Token already used." } as never);

      const cookies = createMockCookies();
      const first = await verifyMagicLink({
        token: "one-time-magic-token",
        email: "mfa@test.com",
        cookies,
        request: { headers: new Headers({ "user-agent": "vitest" }) },
        getClientAddress: () => "203.0.113.10",
      });

      expect(first.success).toBe(false);
      expect(first.requires2FA).toBe(true);
      if (first.requires2FA) {
        expect(first.userId).toBe("u-mfa");
        expect(first.pending2faToken).toBeTruthy();
      }
      expect(auth.consumeToken).toHaveBeenCalledWith("one-time-magic-token", "u-mfa", "magic_link");
      expect(auth.consumeToken.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(pluginRegistry.runAuthHooks).mock.invocationCallOrder[0],
      );
      expect(auth.createSession).not.toHaveBeenCalled();

      // Replaying the same magic link after MFA challenge fails immediately.
      const replay = await verifyMagicLink({
        token: "one-time-magic-token",
        email: "mfa@test.com",
        cookies,
        request: { headers: new Headers({ "user-agent": "vitest" }) },
        getClientAddress: () => "203.0.113.10",
      });
      expect(replay).toEqual({
        success: false,
        message: "Token already used.",
      });
      expect(auth.createSession).not.toHaveBeenCalled();
    });

    it("consumes the one-time token before plugin afterAuthenticate denies login", async () => {
      const { auth } = await import("@src/databases/db");
      const { pluginRegistry } = await import("@src/plugins");
      const { verifyMagicLink } = await import("@src/databases/auth/magic-link");

      vi.mocked(auth.checkUser).mockResolvedValue({
        _id: "u-denied",
        email: "denied@test.com",
      } as never);
      vi.mocked(auth.consumeToken).mockResolvedValueOnce({ status: true } as never);
      vi.mocked(pluginRegistry.runAuthHooks).mockResolvedValueOnce({
        deny: true,
        message: "Blocked by policy plugin",
      });

      const result = await verifyMagicLink({
        token: "one-time-denied-token",
        email: "denied@test.com",
        cookies: createMockCookies(),
        request: { headers: new Headers({ "user-agent": "vitest" }) },
        getClientAddress: () => "203.0.113.11",
      });

      expect(result).toEqual({
        success: false,
        message: "Blocked by policy plugin",
      });
      expect(auth.consumeToken).toHaveBeenCalledWith(
        "one-time-denied-token",
        "u-denied",
        "magic_link",
      );
      expect(auth.consumeToken.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(pluginRegistry.runAuthHooks).mock.invocationCallOrder[0],
      );
      expect(auth.createSession).not.toHaveBeenCalled();
    });

    it("consumes the one-time token before plugin afterAuthenticate forces 2FA", async () => {
      const { auth } = await import("@src/databases/db");
      const { pluginRegistry } = await import("@src/plugins");
      const { verifyMagicLink } = await import("@src/databases/auth/magic-link");

      vi.mocked(auth.checkUser).mockResolvedValue({
        _id: "u-hook-2fa",
        email: "hook2fa@test.com",
      } as never);
      vi.mocked(auth.consumeToken).mockResolvedValueOnce({ status: true } as never);
      vi.mocked(pluginRegistry.runAuthHooks).mockResolvedValueOnce({
        requires2FA: true,
      });

      const result = await verifyMagicLink({
        token: "one-time-hook-2fa-token",
        email: "hook2fa@test.com",
        cookies: createMockCookies(),
        request: { headers: new Headers({ "user-agent": "vitest" }) },
        getClientAddress: () => "203.0.113.12",
      });

      expect(result.success).toBe(false);
      expect(result.requires2FA).toBe(true);
      expect(auth.consumeToken).toHaveBeenCalledWith(
        "one-time-hook-2fa-token",
        "u-hook-2fa",
        "magic_link",
      );
      expect(auth.consumeToken.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(pluginRegistry.runAuthHooks).mock.invocationCallOrder[0],
      );
      expect(auth.createSession).not.toHaveBeenCalled();
    });
  });
});
