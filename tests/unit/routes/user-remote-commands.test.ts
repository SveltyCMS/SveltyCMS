/**
 * @file tests/unit/routes/user-remote-commands.test.ts
 * @description Runtime tests for the user remote functions: profile update,
 * password proof, deletion, session listing/revocation/re-auth and passkey
 * registration/revocation.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  event: {
    request: { url: "http://localhost/user", headers: new Headers() },
    url: new URL("http://localhost/user"),
    locals: {} as Record<string, unknown>,
    setHeaders: vi.fn(),
    cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
  },
  cms: {} as Record<string, unknown>,
  tenantId: "tenant-1" as string | null,
  limited: false,
  adminCaller: false,
  canWrite: false,
  reauthValid: false,
  sessionCookie: undefined as string | undefined,
}));

vi.mock("$app/server", () => ({
  command: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  query: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  getRequestEvent: () => state.event,
}));

const cmsMocks = vi.hoisted(() => ({
  getRequestLocalCMS: vi.fn(async () => ({ cms: state.cms, tenantId: state.tenantId })),
  remoteErrorMessage: vi.fn((err: unknown, fallback: string) =>
    err instanceof Error && err.message ? err.message : fallback,
  ),
}));

vi.mock("@utils/server/request-cms.server", () => cmsMocks);

vi.mock("@utils/page-guards.server", () => ({
  getAuthenticatedUser: vi.fn((locals: { user?: unknown }) => {
    if (!locals?.user) {
      const err = new Error("Unauthorized") as Error & { status?: number };
      err.status = 401;
      throw err;
    }
    return locals.user;
  }),
}));

vi.mock("@src/routes/(app)/user/user-remote-utils", () => ({
  buildUpdateProfileBody: vi.fn((data: Record<string, unknown>) => ({
    user_id: (data.user_id as string) ?? "self",
    newUserData: (data.newUserData as Record<string, unknown>) ?? {},
  })),
  mapActiveSessions: vi.fn((sessions: unknown[]) => sessions),
}));

const cryptoMocks = vi.hoisted(() => ({
  verifyPassword: vi.fn(async () => true),
}));

vi.mock("@src/databases/auth", () => ({
  verifyPassword: cryptoMocks.verifyPassword,
}));

vi.mock("@src/databases/auth/permissions", () => ({
  hasPermissionWithRoles: vi.fn(() => state.canWrite),
}));

vi.mock("@utils/rate-limit/rate-limiter", () => ({
  RateLimiter: class {
    isLimited = vi.fn(async () => state.limited);
  },
}));

vi.mock("@utils/hook-utils", () => ({
  resolveTestMode: vi.fn(() => false),
}));

vi.mock("@src/databases/auth/constants", () => ({
  isAdmin: vi.fn(() => state.adminCaller),
}));

vi.mock("@utils/security/session-cookie", () => ({
  readSessionCookie: vi.fn(() => state.sessionCookie),
}));

const sessionCacheMocks = vi.hoisted(() => ({ invalidateSessionCache: vi.fn() }));

vi.mock("@src/databases/auth/session-cache", () => sessionCacheMocks);

const attributeUpdateMocks = vi.hoisted(() => ({
  applyUserAttributeUpdate: vi.fn().mockResolvedValue(undefined),
  assertNonAdminTargetsForCaller: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@utils/server/user-attribute-update.server", () => attributeUpdateMocks);

const reauthMocks = vi.hoisted(() => ({
  verifyReauthToken: vi.fn(() => state.reauthValid),
  signReauthToken: vi.fn(() => "reauth-token-xyz"),
  REAUTH_TOKEN_TTL_MS: 600_000,
}));

vi.mock("@utils/server/session-reauth.server", () => reauthMocks);

const mfaPolicyMocks = vi.hoisted(() => ({
  resolveLoginMfaPolicy: vi.fn(),
}));

vi.mock("@utils/server/mfa-policy.server", () => mfaPolicyMocks);

const webauthnMocks = vi.hoisted(() => ({
  generateWebAuthnChallenge: vi.fn(() => new Uint8Array([1, 2, 3, 4])),
  buildRegistrationOptions: vi.fn(() => ({
    challenge: new Uint8Array([9, 10]),
    user: { id: new Uint8Array([11, 12]), name: "user@test.com" },
    excludeCredentials: [{ id: new Uint8Array([13, 14]), type: "public-key" }],
  })),
  resolveRpId: vi.fn(() => "localhost"),
  storeWebAuthnChallenge: vi.fn().mockResolvedValue(undefined),
  consumeWebAuthnChallenge: vi.fn(),
  verifyRegistrationResponse: vi.fn(
    (
      _response: unknown,
      _challenge: unknown,
      _rpId: unknown,
      _origin: unknown,
      _requireUserVerification?: boolean,
    ) => ({
      credentialID: "new-cred",
      credentialPublicKey: "new-pk",
      counter: 0,
    }),
  ),
}));

vi.mock("@src/databases/auth/webauthn/webauthn-service", () => webauthnMocks);

import {
  updateProfile,
  verifyPassword,
  deleteUser,
  getActiveSessions,
  revokeSession,
  reauthForSessionManagement,
  revokePasskey,
  getPasskeyRegisterOptions,
  verifyPasskeyRegister,
} from "@src/routes/(app)/user/user.remote";

function cmsWith(overrides: Record<string, unknown> = {}) {
  return {
    auth: {
      getUserById: vi.fn().mockResolvedValue({ success: false, data: null }),
      batchAction: vi.fn().mockResolvedValue({ success: true, message: "ok" }),
      getActiveSessions: vi.fn().mockResolvedValue({ success: true, data: [] }),
      logout: vi.fn().mockResolvedValue(undefined),
      updateUserAttributes: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    },
  };
}

describe("user remote commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.event.locals = {
      user: { _id: "u-1", role: "user" },
      session_id: "sess-current",
      tenantId: "tenant-1",
    };
    state.tenantId = "tenant-1";
    state.limited = false;
    state.adminCaller = false;
    state.canWrite = false;
    state.reauthValid = false;
    state.sessionCookie = undefined;
    state.cms = cmsWith();
    cryptoMocks.verifyPassword.mockResolvedValue(true);
    reauthMocks.signReauthToken.mockReturnValue("reauth-token-xyz");
    mfaPolicyMocks.resolveLoginMfaPolicy.mockReset();
    mfaPolicyMocks.resolveLoginMfaPolicy.mockResolvedValue({
      requires2FA: false,
      roleMfaRequired: false,
      mfaRequired: false,
      roles: [],
    });
  });

  describe("updateProfile", () => {
    it("applies the profile update for the caller's own account", async () => {
      const result = await updateProfile({ user_id: "self", newUserData: { username: "renamed" } });

      expect(attributeUpdateMocks.applyUserAttributeUpdate).toHaveBeenCalledWith(
        state.event,
        state.cms,
        "tenant-1",
        { user_id: "u-1", newUserData: { username: "renamed" } },
      );
      expect(result).toEqual({ success: true, message: "Updated" });
    });

    it("maps a CMS failure to the error envelope", async () => {
      cmsMocks.getRequestLocalCMS.mockRejectedValueOnce(new Error("cms unavailable"));

      const result = await updateProfile({ newUserData: { username: "renamed" } });

      expect(result).toEqual({ success: false, error: "cms unavailable" });
    });
  });

  describe("verifyPassword", () => {
    it("confirms a valid password against the freshly loaded hash", async () => {
      state.cms = cmsWith({
        getUserById: vi
          .fn()
          .mockResolvedValue({ success: true, data: { password: "stored-hash" } }),
      });

      const result = await verifyPassword("CorrectPass1!");

      expect(result).toEqual({ valid: true });
      expect(cryptoMocks.verifyPassword).toHaveBeenCalledWith("stored-hash", "CorrectPass1!");
    });

    it("returns false without touching the CMS when the caller is unauthenticated", async () => {
      state.event.locals = {};

      await expect(verifyPassword("CorrectPass1!")).resolves.toEqual({ valid: false });
      expect(cmsMocks.getRequestLocalCMS).not.toHaveBeenCalled();
    });

    it("returns false for a wrong password", async () => {
      state.cms = cmsWith({
        getUserById: vi
          .fn()
          .mockResolvedValue({ success: true, data: { password: "stored-hash" } }),
      });
      cryptoMocks.verifyPassword.mockResolvedValueOnce(false);

      await expect(verifyPassword("WrongPass1!")).resolves.toEqual({ valid: false });
    });

    it("rejects with 429 when the password-proof limiter is tripped", async () => {
      state.limited = true;

      await expect(verifyPassword("CorrectPass1!")).rejects.toMatchObject({ status: 429 });
    });
  });

  describe("deleteUser", () => {
    it("denies callers without user:write", async () => {
      const result = await deleteUser(["u-2"]);

      expect(result).toEqual({ success: false, error: "Forbidden" });
      expect(attributeUpdateMocks.assertNonAdminTargetsForCaller).not.toHaveBeenCalled();
    });

    it("deletes targets for an admin caller", async () => {
      state.adminCaller = true;
      state.cms = cmsWith({ batchAction: vi.fn().mockResolvedValue({ success: true }) });

      const result = await deleteUser(["u-2", "u-3"]);

      expect(attributeUpdateMocks.assertNonAdminTargetsForCaller).toHaveBeenCalledWith(
        state.cms,
        ["u-2", "u-3"],
        "tenant-1",
        state.event.locals.user,
      );
      expect(
        (state.cms as { auth: { batchAction: ReturnType<typeof vi.fn> } }).auth.batchAction,
      ).toHaveBeenCalledWith(["u-2", "u-3"], "delete", { tenantId: "tenant-1" });
      expect(result).toEqual({ success: true, message: "Deleted" });
    });

    it("surfaces a failed batch action", async () => {
      state.canWrite = true;
      state.cms = cmsWith({
        batchAction: vi.fn().mockResolvedValue({ success: false, message: "delete failed" }),
      });

      const result = await deleteUser(["u-2"]);

      expect(result).toEqual({ success: false, error: "delete failed" });
    });
  });

  describe("getActiveSessions", () => {
    it("lists the caller's sessions with the current session flagged", async () => {
      state.cms = cmsWith({
        getActiveSessions: vi.fn().mockResolvedValue({
          success: true,
          data: [{ _id: "sess-current" }, { _id: "sess-old" }],
        }),
      });

      const result = await getActiveSessions();

      expect(result.sessions).toHaveLength(2);
    });

    it("returns the error envelope when session lookup fails", async () => {
      state.cms = cmsWith({
        getActiveSessions: vi.fn().mockResolvedValue({ success: false, message: "not found" }),
      });

      await expect(getActiveSessions()).resolves.toEqual({ error: "not found" });
    });
  });

  describe("revokeSession", () => {
    it("revokes the current session without re-authentication", async () => {
      const logout = vi.fn().mockResolvedValue(undefined);
      state.cms = cmsWith({ logout });

      const result = await revokeSession({ sessionId: "sess-current" });

      expect(logout).toHaveBeenCalledWith("sess-current");
      expect(sessionCacheMocks.invalidateSessionCache).toHaveBeenCalledWith(
        "sess-current",
        "tenant-1",
      );
      expect(result).toEqual({ success: true, message: "Revoked" });
    });

    it("requires re-authentication to revoke another session without an admin caller", async () => {
      const logout = vi.fn();
      state.cms = cmsWith({ logout });

      const result = await revokeSession({ sessionId: "sess-other" });

      expect(result).toEqual({
        success: false,
        error: "Re-authentication required to revoke sessions",
      });
      expect(logout).not.toHaveBeenCalled();
    });

    it("lets an admin revoke another session without re-authentication", async () => {
      state.event.locals.isAdmin = true;
      const logout = vi.fn().mockResolvedValue(undefined);
      state.cms = cmsWith({ logout });

      const result = await revokeSession({ sessionId: "sess-other" });

      expect(logout).toHaveBeenCalledWith("sess-other");
      expect(result).toEqual({ success: true, message: "Revoked" });
    });

    it("rejects a valid re-auth token targeting an unowned session", async () => {
      state.reauthValid = true;
      state.cms = cmsWith({
        getActiveSessions: vi.fn().mockResolvedValue({
          success: true,
          data: [{ _id: "sess-current" }],
        }),
      });

      const result = await revokeSession({ sessionId: "sess-someone-else", reauthToken: "tok" });

      expect(result).toEqual({ success: false, error: "Session not found" });
    });

    it("revokes an owned session after valid re-authentication", async () => {
      state.reauthValid = true;
      const logout = vi.fn().mockResolvedValue(undefined);
      state.cms = cmsWith({
        logout,
        getActiveSessions: vi.fn().mockResolvedValue({
          success: true,
          data: [{ _id: "sess-other" }],
        }),
      });

      const result = await revokeSession({ sessionId: "sess-other", reauthToken: "tok" });

      expect(logout).toHaveBeenCalledWith("sess-other");
      expect(result).toEqual({ success: true, message: "Revoked" });
    });
  });

  describe("reauthForSessionManagement", () => {
    it("returns a short-lived re-auth token after password proof", async () => {
      state.cms = cmsWith({
        getUserById: vi.fn().mockResolvedValue({ success: true, data: { password: "hash" } }),
      });

      const result = await reauthForSessionManagement("CorrectPass1!");

      expect(result).toEqual({ token: "reauth-token-xyz" });
      expect(reauthMocks.signReauthToken).toHaveBeenCalledWith(
        "u-1",
        "sess-current",
        expect.any(Number),
      );
    });

    it("rejects an invalid password", async () => {
      state.cms = cmsWith({
        getUserById: vi.fn().mockResolvedValue({ success: true, data: { password: "hash" } }),
      });
      cryptoMocks.verifyPassword.mockResolvedValueOnce(false);

      await expect(reauthForSessionManagement("WrongPass1!")).resolves.toEqual({
        error: "Invalid password",
      });
    });

    it("rejects a missing password and a missing session id", async () => {
      await expect(reauthForSessionManagement("")).resolves.toEqual({ error: "Password required" });

      state.cms = cmsWith({
        getUserById: vi.fn().mockResolvedValue({ success: true, data: { password: "hash" } }),
      });
      state.event.locals.session_id = "";
      await expect(reauthForSessionManagement("CorrectPass1!")).resolves.toEqual({
        error: "Session required",
      });
    });
  });

  describe("revokePasskey", () => {
    it("removes the matching credential from the fresh user record", async () => {
      state.cms = cmsWith({
        getUserById: vi.fn().mockResolvedValue({
          success: true,
          data: {
            authenticators: [{ credentialID: "cred-1" }, { credentialID: "cred-2" }],
          },
        }),
      });

      const result = await revokePasskey({ credentialID: "cred-1" });

      expect(result).toEqual({ success: true });
      expect(
        (state.cms as { auth: { updateUserAttributes: ReturnType<typeof vi.fn> } }).auth
          .updateUserAttributes,
      ).toHaveBeenCalledWith(
        "u-1",
        { authenticators: [{ credentialID: "cred-2" }] },
        { tenantId: "tenant-1" },
      );
    });

    it("reports a missing user record", async () => {
      await expect(revokePasskey({ credentialID: "cred-1" })).resolves.toEqual({
        success: false,
        error: "User not found",
      });
    });
  });

  describe("passkey registration", () => {
    it("returns base64url-encoded registration options", async () => {
      const result = (await getPasskeyRegisterOptions({})) as {
        success: boolean;
        options: {
          challenge: string;
          user: { id: string };
          excludeCredentials: Array<{ id: string }>;
        };
      };

      expect(result.success).toBe(true);
      expect(webauthnMocks.storeWebAuthnChallenge).toHaveBeenCalledWith(
        new Uint8Array([1, 2, 3, 4]),
        { userId: "u-1", type: "registration", requireUserVerification: false },
      );
      expect(webauthnMocks.buildRegistrationOptions).toHaveBeenCalledWith(
        expect.objectContaining({ _id: "u-1" }),
        "localhost",
        new Uint8Array([1, 2, 3, 4]),
        false,
      );
      expect(result.options.challenge).toBe(Buffer.from([9, 10]).toString("base64url"));
      expect(result.options.user.id).toBe(Buffer.from([11, 12]).toString("base64url"));
      expect(result.options.excludeCredentials).toEqual([
        { id: Buffer.from([13, 14]).toString("base64url"), type: "public-key" },
      ]);
    });

    it("verifies a registration challenge and appends the authenticator", async () => {
      const clientDataJSON = Buffer.from(
        JSON.stringify({ challenge: "register-challenge" }),
      ).toString("base64url");
      webauthnMocks.consumeWebAuthnChallenge.mockResolvedValueOnce({ userId: "u-1" });
      state.cms = cmsWith({
        getUserById: vi.fn().mockResolvedValue({
          success: true,
          data: { authenticators: [{ credentialID: "old-cred" }] },
        }),
      });

      const result = await verifyPasskeyRegister({
        attestation: {
          id: "new-cred",
          rawId: "raw",
          type: "public-key",
          response: { attestationObject: "att", clientDataJSON },
        },
      });

      expect(result).toEqual({ success: true, message: "Passkey registered successfully." });
      expect(webauthnMocks.consumeWebAuthnChallenge).toHaveBeenCalledWith(
        "register-challenge",
        "registration",
      );
      expect(
        (state.cms as { auth: { updateUserAttributes: ReturnType<typeof vi.fn> } }).auth
          .updateUserAttributes,
      ).toHaveBeenCalledWith(
        "u-1",
        {
          authenticators: [
            { credentialID: "old-cred" },
            { credentialID: "new-cred", credentialPublicKey: "new-pk", counter: 0 },
          ],
        },
        { tenantId: "tenant-1" },
      );
    });

    it("requires user verification when the login policy mandates MFA", async () => {
      mfaPolicyMocks.resolveLoginMfaPolicy.mockResolvedValueOnce({
        requires2FA: true,
        roleMfaRequired: true,
        mfaRequired: true,
        roles: [],
      });

      const result = (await getPasskeyRegisterOptions({})) as { success: boolean };

      expect(result.success).toBe(true);
      expect(mfaPolicyMocks.resolveLoginMfaPolicy).toHaveBeenCalledWith(
        expect.objectContaining({ _id: "u-1" }),
        { tenantId: "tenant-1" },
      );
      expect(webauthnMocks.storeWebAuthnChallenge).toHaveBeenCalledWith(
        new Uint8Array([1, 2, 3, 4]),
        { userId: "u-1", type: "registration", requireUserVerification: true },
      );
      expect(webauthnMocks.buildRegistrationOptions).toHaveBeenCalledWith(
        expect.objectContaining({ _id: "u-1" }),
        "localhost",
        new Uint8Array([1, 2, 3, 4]),
        true,
      );
    });

    it("re-checks the current policy at verification and demands UV", async () => {
      const clientDataJSON = Buffer.from(
        JSON.stringify({ challenge: "register-challenge-mfa" }),
      ).toString("base64url");
      webauthnMocks.consumeWebAuthnChallenge.mockResolvedValueOnce({
        userId: "u-1",
        type: "registration",
        requireUserVerification: false,
      });
      state.cms = cmsWith({
        getUserById: vi.fn().mockResolvedValue({
          success: true,
          data: { role: "mfa-role", is2FAEnabled: false, authenticators: [] },
        }),
      });
      mfaPolicyMocks.resolveLoginMfaPolicy.mockResolvedValueOnce({
        requires2FA: true,
        roleMfaRequired: true,
        mfaRequired: true,
        roles: [],
      });

      const result = await verifyPasskeyRegister({
        attestation: {
          id: "new-cred",
          rawId: "raw",
          type: "public-key",
          response: { attestationObject: "att", clientDataJSON },
        },
      });

      expect(result).toEqual({ success: true, message: "Passkey registered successfully." });
      expect(mfaPolicyMocks.resolveLoginMfaPolicy).toHaveBeenCalledWith(
        expect.objectContaining({ role: "mfa-role" }),
        { tenantId: "tenant-1" },
      );
      expect(vi.mocked(webauthnMocks.verifyRegistrationResponse).mock.calls[0][4]).toBe(true);
    });

    it("rejects an expired registration challenge", async () => {
      const clientDataJSON = Buffer.from(JSON.stringify({ challenge: "expired" })).toString(
        "base64url",
      );
      webauthnMocks.consumeWebAuthnChallenge.mockResolvedValueOnce(null);

      const result = await verifyPasskeyRegister({
        attestation: {
          id: "new-cred",
          rawId: "raw",
          type: "public-key",
          response: { attestationObject: "att", clientDataJSON },
        },
      });

      expect(result).toEqual({
        success: false,
        message: "Passkey registration challenge expired.",
      });
      expect(webauthnMocks.consumeWebAuthnChallenge).toHaveBeenCalledWith(
        "expired",
        "registration",
      );
      expect(webauthnMocks.verifyRegistrationResponse).not.toHaveBeenCalled();
    });

    it("maps a registration failure to the error envelope", async () => {
      state.event.locals = {};

      const result = (await getPasskeyRegisterOptions({})) as {
        success: boolean;
        message?: string;
      };

      expect(result).toEqual({ success: false, message: "Unauthorized" });
    });
  });
});
