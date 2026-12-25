/**
 * @file tests/unit/auth/auth-remote-commands.test.ts
 * @description Coverage for the previously unexercised auth remote commands and
 * token-type negative paths:
 *
 * ### Features:
 * - `signUp` open/invited flows and invitation guards
 * - `checkAuthMethods` method discovery (and lookup failure fallback)
 * - `prefetchFirstCollection` success/empty/error branches
 * - `getPasskeyAuthOptions` challenge issuance and base64url wire encoding
 * - `resetSetup` permission gate and filesystem cleanup (mocked fs)
 * - `signIn` / `resetPW` reject tokens that fail the explicit type filter
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  signIn,
  signUp,
  resetPW,
  checkAuthMethods,
  prefetchFirstCollection,
  resetSetup,
  getPasskeyAuthOptions,
} from "@src/routes/login/auth.remote";
import { auth } from "@src/databases/db";
import { getCachedFirstCollectionPath } from "@utils/server/collection-utils.server";
import {
  buildAuthenticationOptions,
  generateWebAuthnChallenge,
  storeWebAuthnChallenge,
} from "@src/databases/auth/webauthn/webauthn-service";

const state = vi.hoisted(() => ({
  demo: false,
  systemOverallState: "IDLE",
  admin: false,
  automatedHarness: false,
  cookies: {
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
  },
  event: {
    request: { url: "http://localhost/login", headers: new Headers() },
    url: new URL("http://localhost/login"),
    cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
    locals: {} as Record<string, unknown>,
    setHeaders: vi.fn(),
  },
}));

vi.mock("$app/environment", () => ({ dev: true, browser: false }));

vi.mock("$app/server", () => ({
  command: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  query: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  getRequestEvent: () => state.event,
}));

vi.mock("@src/databases/db", () => ({
  auth: {
    checkUser: vi.fn(),
    checkAuthMethods: vi.fn(),
    authenticate: vi.fn(),
    createToken: vi.fn(),
    consumeToken: vi.fn(),
    createSession: vi.fn(),
    createUserAndSession: vi.fn(),
    createSessionCookie: vi.fn(),
    updateUserAttributes: vi.fn().mockResolvedValue({ success: true }),
    updateUserPassword: vi.fn(),
    assertPasswordStrength: vi.fn(),
    getUserCount: vi.fn().mockResolvedValue(0),
    getUserByEmail: vi.fn(),
    getUserById: vi.fn(),
    validateRegistrationToken: vi.fn(),
    consumeRegistrationToken: vi.fn().mockResolvedValue({ status: true }),
    getAllRoles: vi.fn().mockResolvedValue([]),
  },
  dbAdapter: {
    system: {
      preferences: {
        get: vi.fn().mockResolvedValue({ success: false, data: null }),
      },
    },
    auth: {},
  },
  dbInitPromise: Promise.resolve(),
  getDb: vi.fn(),
  getDbInitPromise: vi.fn().mockResolvedValue(null),
  isDbConnected: vi.fn().mockReturnValue(true),
  shutdownSystem: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/databases/auth/session-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/session-cache")>();
  return { ...actual, primeSessionMemoryCache: vi.fn(), invalidateSessionCache: vi.fn() };
});

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: vi.fn().mockResolvedValue(null) },
}));

vi.mock("@src/databases/auth/webauthn/webauthn-service", () => ({
  generateWebAuthnChallenge: vi.fn(() => new Uint8Array([1, 2, 3, 4])),
  buildAuthenticationOptions: vi.fn(() => ({
    challenge: new Uint8Array([5, 6]),
    rpId: "localhost",
    allowCredentials: [{ id: new Uint8Array([7, 8]), type: "public-key" }],
    timeout: 60_000,
  })),
  resolveRpId: vi.fn(() => "localhost"),
  storeWebAuthnChallenge: vi.fn().mockResolvedValue(undefined),
  consumeWebAuthnChallenge: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
  findAuthenticatorByCredentialId: vi.fn(),
}));

vi.mock("@src/services/core/tenant-service", () => ({
  tenantService: { createTenant: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("@src/databases/auth/authorization-cache", () => ({
  invalidateUserCountCache: vi.fn(),
}));

vi.mock("@utils/auth/post-auth-landing.server", () => ({
  resolveUserPostAuthLanding: vi.fn(() => "/dashboard"),
}));

vi.mock("@utils/server/mfa-policy.server", () => ({
  resolveLoginMfaPolicy: vi.fn(async () => ({
    requires2FA: false,
    roleMfaRequired: false,
    mfaRequired: false,
    roles: [],
  })),
  hasInteractiveMfaAmr: vi.fn(() => false),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => {
    if (key === "DEMO") return state.demo;
    if (key === "JWT_SECRET_KEY") return "test-jwt-secret";
    if (key === "SESSION_TTL_HOURS") return 24;
    return false;
  }),
  getPublicSetting: vi.fn().mockResolvedValue("SveltyCMS Test"),
  getUntypedSetting: vi.fn().mockResolvedValue(null),
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { log: vi.fn().mockResolvedValue(undefined) },
  AuditEventType: {
    USER_LOGIN: "user_login",
    PASSWORD_RESET_REQUESTED: "password_reset_requested",
    PASSWORD_RESET_SUCCESS: "password_reset_success",
    MAGIC_LINK_REQUESTED: "magic_link_requested",
    MAGIC_LINK_SUCCESS: "magic_link_success",
  },
}));

vi.mock("@src/services/observability/telemetry-service", () => ({
  telemetryService: { checkUpdateStatus: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: {
    SITE_NAME: "SveltyCMS Test",
    HOST_PROD: "https://test.sveltycms.com",
    PASSWORD_MIN_LENGTH: 8,
  },
}));

vi.mock("@utils/email.server", () => ({
  sendMail: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@utils/hook-utils", () => ({
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
  isAdmin: vi.fn(() => state.admin),
}));

vi.mock("@utils/tenant-isolation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/tenant-isolation.server")>();
  return { ...actual, isMultiTenantEnabled: vi.fn(() => false) };
});

vi.mock("@utils/server/collection-utils.server", () => ({
  getCachedFirstCollectionPath: vi.fn(),
}));

vi.mock("@utils/private-config-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/private-config-policy")>();
  return {
    ...actual,
    resolvePrivateConfigFileName: vi.fn(() => "private.test.ts"),
    isAutomatedTestHarness: vi.fn(() => state.automatedHarness),
  };
});

vi.mock("@utils/security/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/security/crypto")>();
  return {
    ...actual,
    verifyDummyPassword: vi.fn().mockResolvedValue(true),
  };
});

const fsMock = vi.hoisted(() => ({
  unlink: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("node:fs/promises", () => fsMock);

vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  return { ...actual, join: (...parts: string[]) => parts.join("/") };
});

const stateMock = vi.hoisted(() => ({
  getSystemState: vi.fn(),
}));

vi.mock("@src/stores/system/state.svelte.ts", () => ({
  getSystemState: stateMock.getSystemState,
}));

const setupCheckMock = vi.hoisted(() => ({ invalidateSetupCache: vi.fn() }));

vi.mock("@src/utils/server/setup-check", () => setupCheckMock);

const authMock = auth as unknown as Record<string, ReturnType<typeof vi.fn>>;
const originalTestMode = process.env.TEST_MODE;

function resetAuthMocks() {
  authMock.checkUser.mockReset();
  authMock.consumeToken.mockReset();
  authMock.consumeToken.mockResolvedValue({ status: true, message: "Consumed" });
  authMock.createSession.mockReset();
  authMock.createSessionCookie.mockReset();
  authMock.createSessionCookie.mockReturnValue({
    name: "session_id",
    value: "sess-value",
    attributes: {},
  });
  authMock.getUserCount.mockReset();
  authMock.getUserCount.mockResolvedValue(0);
  authMock.getUserByEmail.mockReset();
  authMock.getUserByEmail.mockResolvedValue(null);
  authMock.createUserAndSession.mockReset();
  authMock.validateRegistrationToken.mockReset();
  authMock.consumeRegistrationToken.mockClear();
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TEST_MODE = "true";
  state.demo = false;
  state.systemOverallState = "IDLE";
  state.admin = false;
  state.automatedHarness = false;
  state.event.locals = {};
  state.event.cookies = state.cookies;
  resetAuthMocks();
  fsMock.unlink.mockResolvedValue(undefined);
  fsMock.writeFile.mockResolvedValue(undefined);
  stateMock.getSystemState.mockReturnValue({ overallState: "IDLE" });
  (authMock.assertPasswordStrength as ReturnType<typeof vi.fn>).mockReset();
  (authMock.updateUserPassword as ReturnType<typeof vi.fn>).mockReset();
  (authMock.updateUserPassword as ReturnType<typeof vi.fn>).mockResolvedValue({
    status: true,
    message: "ok",
  });
});

afterEach(() => {
  if (originalTestMode === undefined) delete process.env.TEST_MODE;
  else process.env.TEST_MODE = originalTestMode;
});

describe("signUp remote command", () => {
  it("requires an invitation when open signup is disabled", async () => {
    const result = (await signUp({
      username: "newuser",
      email: "new@test.com",
      password: "ValidPass1!",
      confirm_password: "ValidPass1!",
    })) as { success: boolean; message?: string };

    expect(result).toMatchObject({ success: false, message: "Invitation required." });
    expect(authMock.createUserAndSession).not.toHaveBeenCalled();
  });

  it("rejects mismatched invitation emails", async () => {
    authMock.validateRegistrationToken.mockResolvedValue({
      isValid: true,
      details: { email: "invited@test.com", role: "editor", tenantId: null },
    });

    const result = (await signUp({
      username: "newuser",
      email: "someone-else@test.com",
      password: "ValidPass1!",
      confirm_password: "ValidPass1!",
      token: "i".repeat(40),
    })) as { success: boolean; message?: string };

    expect(result).toMatchObject({ success: false, message: "Email mismatch." });
    expect(authMock.createUserAndSession).not.toHaveBeenCalled();
  });

  it("creates the invited account, sets the session cookie, and consumes the invite", async () => {
    authMock.validateRegistrationToken.mockResolvedValue({
      isValid: true,
      details: { email: "invited@test.com", role: "editor", tenantId: null },
    });
    authMock.createUserAndSession.mockResolvedValue({
      success: true,
      data: { user: { _id: "u-invited", role: "editor" }, session: { _id: "sess-invited" } },
    });

    const result = (await signUp({
      username: "inviteduser",
      email: "invited@test.com",
      password: "ValidPass1!",
      confirm_password: "ValidPass1!",
      token: "i".repeat(40),
    })) as { success: boolean; redirectPath?: string };

    expect(result).toMatchObject({ success: true, redirectPath: "/dashboard" });
    expect(authMock.createUserAndSession).toHaveBeenCalledTimes(1);
    expect(state.cookies.set).toHaveBeenCalledWith(
      "session_id",
      "sess-value",
      expect.objectContaining({ path: "/" }),
    );
    expect(authMock.consumeRegistrationToken).toHaveBeenCalledWith("i".repeat(40));
  });

  it("rejects open signup when demo capacity is reached", async () => {
    state.demo = true;
    authMock.getUserCount.mockResolvedValue(100);

    const result = (await signUp({
      username: "newuser",
      email: "new@test.com",
      password: "ValidPass1!",
      confirm_password: "ValidPass1!",
    })) as { success: boolean; message?: string };

    expect(result).toMatchObject({ success: false, message: "Demo capacity reached." });
    expect(authMock.createUserAndSession).not.toHaveBeenCalled();
  });

  it("returns schema errors for invalid input", async () => {
    const result = (await signUp({
      username: "newuser",
      email: "not-an-email",
      password: "ValidPass1!",
      confirm_password: "Different1!",
    })) as { success: boolean; errors?: unknown };

    expect(result.success).toBe(false);
    expect(result.errors).toBeDefined();
  });
});

describe("checkAuthMethods query", () => {
  it("returns safe defaults for an unknown account", async () => {
    authMock.checkUser.mockResolvedValue(null);

    const result = (await checkAuthMethods("Unknown@Test.com")) as Record<string, unknown>;

    expect(result).toEqual({
      success: true,
      hasPassword: true,
      hasPasskey: false,
      hasMagicLink: false,
      hasOAuth: false,
    });
    expect(authMock.checkUser).toHaveBeenCalledWith(
      { email: "unknown@test.com" },
      expect.anything(),
    );
  });

  it("reports password, passkey and email-link availability for a known account", async () => {
    authMock.checkUser.mockResolvedValue({
      _id: "u-methods",
      email: "known@test.com",
      password: "hash",
      authenticators: [{ credentialID: "cred-1" }],
    });

    const result = (await checkAuthMethods("known@test.com")) as Record<string, unknown>;

    expect(result).toMatchObject({
      success: true,
      hasPassword: true,
      hasPasskey: true,
      hasMagicLink: true,
      hasOAuth: false,
    });
  });

  it("fails closed with defaults when the lookup throws", async () => {
    authMock.checkUser.mockRejectedValue(new Error("db down"));

    const result = (await checkAuthMethods("known@test.com")) as Record<string, unknown>;

    expect(result).toMatchObject({
      success: false,
      hasPassword: true,
      hasPasskey: false,
      hasMagicLink: false,
      hasOAuth: false,
    });
  });
});

describe("prefetchFirstCollection query", () => {
  it("returns the resolved collection path", async () => {
    vi.mocked(getCachedFirstCollectionPath).mockResolvedValueOnce("/dashboard");

    const result = (await prefetchFirstCollection()) as Record<string, unknown>;

    expect(result).toEqual({
      success: true,
      collection: { collectionId: "", name: "", path: "/dashboard" },
    });
  });

  it("reports no collections when the resolver returns null", async () => {
    vi.mocked(getCachedFirstCollectionPath).mockResolvedValueOnce(null);

    const result = (await prefetchFirstCollection()) as Record<string, unknown>;

    expect(result).toEqual({ success: false, error: "No collections found" });
  });

  it("returns a generic error when the resolver throws", async () => {
    vi.mocked(getCachedFirstCollectionPath).mockRejectedValueOnce(new Error("boom"));

    const result = (await prefetchFirstCollection()) as Record<string, unknown>;

    expect(result).toEqual({ success: false, error: "Failed to prefetch" });
  });
});

describe("getPasskeyAuthOptions remote command", () => {
  it("rejects accounts without a registered passkey", async () => {
    authMock.checkUser.mockResolvedValue({ _id: "u-plain", email: "plain@test.com" });

    const result = (await getPasskeyAuthOptions({ email: "Plain@Test.com" })) as Record<
      string,
      unknown
    >;

    expect(result).toEqual({
      success: false,
      message: "No passkey registered for this account.",
    });
    expect(storeWebAuthnChallenge).not.toHaveBeenCalled();
  });

  it("stores a challenge and returns base64url-encoded authentication options", async () => {
    authMock.checkUser.mockResolvedValue({
      _id: "u-passkey",
      email: "passkey@test.com",
      authenticators: [
        {
          credentialID: "cred-1",
          credentialPublicKey: "pk",
          counter: 0,
          transports: ["internal"],
        },
      ],
    });

    const result = (await getPasskeyAuthOptions({ email: "passkey@test.com" })) as {
      success: boolean;
      options: {
        challenge: string;
        allowCredentials: Array<{ id: string; type: string }>;
      };
    };

    expect(result.success).toBe(true);
    expect(generateWebAuthnChallenge).toHaveBeenCalledTimes(1);
    expect(storeWebAuthnChallenge).toHaveBeenCalledWith(new Uint8Array([1, 2, 3, 4]), {
      userId: "u-passkey",
      type: "authentication",
      requireUserVerification: false,
    });
    expect(buildAuthenticationOptions).toHaveBeenCalledWith(
      "localhost",
      new Uint8Array([1, 2, 3, 4]),
      [{ id: "cred-1", type: "public-key", transports: ["internal"] }],
      false,
    );
    expect(result.options.challenge).toBe(Buffer.from([5, 6]).toString("base64url"));
    expect(result.options.allowCredentials).toEqual([
      { id: Buffer.from([7, 8]).toString("base64url"), type: "public-key" },
    ]);
  });
});

describe("token-type negative paths", () => {
  it("rejects an isToken login when the token is not an access token", async () => {
    authMock.checkUser.mockResolvedValue({
      _id: "u-token",
      email: "token@test.com",
      role: "user",
      is2FAEnabled: false,
      tenantId: null,
    });
    authMock.consumeToken.mockResolvedValue({
      status: false,
      message: "Invalid token.",
      code: "TOKEN_TYPE_REQUIRED",
    });

    const result = (await signIn({
      email: "token@test.com",
      password: "password-reset-token-value",
      isToken: true,
    })) as { success: boolean; message?: string };

    expect(result).toMatchObject({ success: false, message: "Invalid token." });
    expect(authMock.consumeToken).toHaveBeenCalledWith(
      "password-reset-token-value",
      "u-token",
      "access",
    );
    expect(authMock.createSession).not.toHaveBeenCalled();
    expect(state.cookies.set).not.toHaveBeenCalled();
  });

  it("resetPW only consumes a password_reset token and stops when it is rejected", async () => {
    authMock.checkUser.mockResolvedValue({
      _id: "u-reset",
      email: "reset@test.com",
      blocked: false,
    });
    authMock.consumeToken.mockResolvedValue({
      status: false,
      message: "Token type mismatch",
      code: "TOKEN_NOT_FOUND",
    });

    const result = (await resetPW({
      email: "reset@test.com",
      token: "t".repeat(40),
      password: "ValidPass1!",
      confirm_password: "ValidPass1!",
    })) as { success: boolean; code?: string };

    expect(result).toMatchObject({ success: false, code: "TOKEN_NOT_FOUND" });
    expect(authMock.consumeToken).toHaveBeenCalledWith("t".repeat(40), "u-reset", "password_reset");
    expect(authMock.updateUserPassword).not.toHaveBeenCalled();
  });
});

describe("resetSetup command guards", () => {
  it("denies non-admin callers while the system is healthy", async () => {
    const result = (await resetSetup({})) as { success: boolean; message?: string };

    expect(result).toMatchObject({
      success: false,
      message: "You do not have permission to reset the setup.",
    });
    expect(fsMock.unlink).not.toHaveBeenCalled();
  });

  it("allows an admin to reset setup and clears the config file", async () => {
    state.admin = true;

    const result = (await resetSetup({})) as { success: boolean; message?: string };

    expect(result).toMatchObject({ success: true, message: "Setup has been reset." });
    expect(fsMock.unlink).toHaveBeenCalledWith(expect.stringContaining("config/private.test.ts"));
    expect(setupCheckMock.invalidateSetupCache).toHaveBeenCalledWith(true);
  });

  it("allows a FAILED system state and falls back to truncating on unlink error", async () => {
    stateMock.getSystemState.mockReturnValue({ overallState: "FAILED" });
    fsMock.unlink.mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));

    const result = (await resetSetup({})) as { success: boolean };

    expect(result.success).toBe(true);
    expect(fsMock.writeFile).toHaveBeenCalledWith(
      expect.stringContaining("config/private.test.ts"),
      "",
    );
  });
});
