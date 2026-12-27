/**
 * @file tests/unit/auth/magic-link-mfa-bypass.test.ts
 * @description Regression tests for CWE-288/287 login MFA gating.
 *
 * ### Features:
 * - Token (`isToken`) login issues a pending-2FA challenge instead of a session
 *   for MFA-enrolled and role-mandated users
 * - Token login for a plain user mints an explicit non-MFA `["otp"]` session
 * - Passkey login mints a `["webauthn"]` session with `mfaVerifiedAt`
 * - `verify2FA` resolves the adapter auth interface, forwards the request
 *   tenant, and mints a `["pwd", "mfa"]` session on success
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  signIn,
  verify2FA,
  verifyPasskeyAuth,
  getPasskeyAuthOptions,
} from "@src/routes/login/auth.remote";
import { verifyMagicLink } from "@src/databases/auth/magic-link";
import { auth } from "@src/databases/db";
import { invalidateSessionCache, primeSessionMemoryCache } from "@src/databases/auth/session-cache";
import { pluginRegistry } from "@src/plugins";
import {
  signPending2faToken,
  verifyPending2faToken,
} from "@src/utils/server/pending-2fa-token.server";
import {
  consumeWebAuthnChallenge,
  verifyAuthenticationResponse,
  findAuthenticatorByCredentialId,
  buildAuthenticationOptions,
  storeWebAuthnChallenge,
} from "@src/databases/auth/webauthn";

const testEnv = vi.hoisted(() => {
  const cookies = {
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
  };
  return {
    cookies,
    event: {
      request: { url: "http://localhost/login", headers: new Headers() },
      url: new URL("http://localhost/login"),
      cookies,
      locals: {} as Record<string, unknown>,
      setHeaders: vi.fn(),
    },
  };
});

vi.mock("$app/environment", () => ({ dev: true, browser: false }));

vi.mock("$app/server", () => ({
  command: (_access: string, fn: Function) => fn,
  query: (_access: string, fn: Function) => fn,
  getRequestEvent: () => testEnv.event,
}));

vi.mock("@src/databases/auth/session-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/session-cache")>();
  return { ...actual, primeSessionMemoryCache: vi.fn(), invalidateSessionCache: vi.fn() };
});

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: vi.fn().mockResolvedValue(null) },
}));

vi.mock("@src/databases/db", () => ({
  auth: {
    authenticate: vi.fn(),
    checkUser: vi.fn(),
    createToken: vi.fn(),
    consumeToken: vi.fn(),
    createSession: vi.fn(),
    createSessionCookie: vi.fn(),
    updateUserAttributes: vi.fn().mockResolvedValue({ success: true }),
    updateSessionAmr: vi.fn().mockResolvedValue(undefined),
    getAllRoles: vi.fn().mockResolvedValue([]),
    getUserById: vi.fn(),
    logOut: vi.fn().mockResolvedValue(undefined),
  },
  dbInitPromise: Promise.resolve(),
  dbAdapter: {
    system: {
      preferences: {
        get: vi.fn().mockResolvedValue({ success: false, data: null }),
      },
    },
    auth: {},
  },
  getDb: vi.fn(),
  getDbInitPromise: vi.fn().mockResolvedValue(null),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock("@src/databases/auth/webauthn", () => ({
  generateWebAuthnChallenge: vi.fn(() => "challenge-options"),
  buildAuthenticationOptions: vi.fn(() => ({
    challenge: Buffer.from("challenge-options"),
    allowCredentials: [],
    userVerification: "preferred",
  })),
  storeWebAuthnChallenge: vi.fn().mockResolvedValue(undefined),
  consumeWebAuthnChallenge: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
  findAuthenticatorByCredentialId: vi.fn(),
  resolveRpId: vi.fn(() => "localhost"),
}));

const verify2FAMock = vi.hoisted(() => vi.fn());
const getTwoFactorServiceMock = vi.hoisted(() => vi.fn(() => ({ verify2FA: verify2FAMock })));

vi.mock("@src/databases/auth/two-factor-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/two-factor-auth")>();
  return {
    ...actual,
    getDefaultTwoFactorAuthService: getTwoFactorServiceMock,
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => {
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
  },
}));

vi.mock("@utils/email.server", () => ({
  sendMail: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@utils/hook-utils", () => ({
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
  isAdmin: vi.fn().mockReturnValue(false),
}));

vi.mock("@utils/server/collection-utils.server", () => ({
  getCachedFirstCollectionPath: vi.fn().mockResolvedValue("/config/collectionbuilder"),
}));

const originalTestMode = process.env.TEST_MODE;

describe("isToken login MFA gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TEST_MODE = "true";
    testEnv.event.locals = {};
    (auth.getAllRoles as any).mockResolvedValue([]);
    (auth.consumeToken as any).mockResolvedValue({ status: true });
    (auth.createSessionCookie as any).mockReturnValue({
      name: "session_id",
      value: "sess-token",
      attributes: {},
    });
  });

  afterEach(() => {
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
  });

  it("challenges instead of minting a session for an enrolled 2FA user", async () => {
    const user = {
      _id: "user-token-2fa",
      email: "token-2fa@test.com",
      role: "user",
      is2FAEnabled: true,
      tenantId: null,
    };
    (auth.checkUser as any).mockResolvedValue(user);

    const result = (await signIn({
      email: "token-2fa@test.com",
      password: "magic-token",
      isToken: true,
    })) as any;

    expect(result).toMatchObject({
      success: false,
      requires2FA: true,
      userId: "user-token-2fa",
      pending2faToken: expect.any(String),
      message: "2FA required",
    });
    expect(verifyPending2faToken(result.pending2faToken, "user-token-2fa")).toBe(true);
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("challenges instead of minting a session when the role mandates MFA", async () => {
    const user = {
      _id: "user-token-role",
      email: "token-role@test.com",
      role: "editor-mfa",
      is2FAEnabled: false,
      tenantId: null,
    };
    (auth.checkUser as any).mockResolvedValue(user);
    (auth.getAllRoles as any).mockResolvedValue([
      { _id: "editor-mfa", name: "Editor", permissions: [], mfaRequired: true },
    ]);

    const result = (await signIn({
      email: "token-role@test.com",
      password: "magic-token",
      isToken: true,
    })) as any;

    expect(result).toMatchObject({
      success: false,
      requires2FA: true,
      userId: "user-token-role",
      pending2faToken: expect.any(String),
      message: "2FA required",
    });
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("mints an explicit non-MFA otp session for a plain user", async () => {
    const user = {
      _id: "user-token-plain",
      email: "token-plain@test.com",
      role: "user",
      is2FAEnabled: false,
      tenantId: null,
    };
    (auth.checkUser as any).mockResolvedValue(user);
    (auth.createSession as any).mockResolvedValue({ _id: "sess-token-plain" });

    const result = (await signIn({
      email: "token-plain@test.com",
      password: "magic-token",
      isToken: true,
    })) as any;

    expect(result.success).toBe(true);
    expect(auth.consumeToken).toHaveBeenCalledWith("magic-token", "user-token-plain", "access");
    expect(auth.createSession).toHaveBeenCalledTimes(1);
    const sessionArgs = (auth.createSession as any).mock.calls[0][0];
    expect(sessionArgs.amr).toEqual(["otp"]);
    expect(sessionArgs.amr).not.toContain("mfa");
    expect(sessionArgs.tenantId).toBeNull();
  });

  it("rejects a blocked user even with a valid token", async () => {
    const user = {
      _id: "user-token-blocked",
      email: "blocked@test.com",
      role: "user",
      is2FAEnabled: false,
      tenantId: null,
      blocked: true,
    };
    (auth.checkUser as any).mockResolvedValue(user);

    const result = (await signIn({
      email: "blocked@test.com",
      password: "magic-token",
      isToken: true,
    })) as any;

    expect(result).toMatchObject({
      success: false,
      message: "Your account has been suspended. Please contact an administrator.",
    });
    expect(auth.consumeToken).not.toHaveBeenCalled();
    expect(auth.createSession).not.toHaveBeenCalled();
  });
});

describe("password login MFA gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TEST_MODE = "true";
    testEnv.event.locals = {};
    testEnv.event.cookies.get.mockReset();
    (auth.getAllRoles as any).mockResolvedValue([]);
    (auth.createSessionCookie as any).mockReturnValue({
      name: "session_id",
      value: "sess-pwd",
      attributes: {},
    });
  });

  afterEach(() => {
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
  });

  it("challenges password login for an enrolled 2FA user", async () => {
    const user = {
      _id: "user-pwd-2fa",
      email: "pwd-2fa@test.com",
      role: "user",
      is2FAEnabled: true,
      tenantId: null,
    };
    (auth.authenticate as any).mockResolvedValue({ user, sessionId: "sess-pwd" });

    const result = (await signIn({
      email: "pwd-2fa@test.com",
      password: "Password123!",
    })) as any;

    expect(result).toMatchObject({
      success: false,
      requires2FA: true,
      userId: "user-pwd-2fa",
      pending2faToken: expect.any(String),
      message: "2FA required",
    });
    expect(auth.createSessionCookie).not.toHaveBeenCalled();
    // The session minted by authenticate() must be destroyed before the challenge.
    expect(auth.logOut).toHaveBeenCalledWith("sess-pwd");
    expect(invalidateSessionCache).toHaveBeenCalledWith("sess-pwd", null);
  });

  it("destroys the pre-MFA session for a role-mandated challenge", async () => {
    const user = {
      _id: "user-pwd-role",
      email: "pwd-role@test.com",
      role: "editor-mfa",
      is2FAEnabled: true,
      tenantId: "tenant-1",
    };
    (auth.getAllRoles as any).mockResolvedValue([
      { _id: "editor-mfa", name: "Editor", permissions: [], mfaRequired: true },
    ]);
    (auth.authenticate as any).mockResolvedValue({ user, sessionId: "sess-role" });

    const result = (await signIn({
      email: "pwd-role@test.com",
      password: "Password123!",
    })) as any;

    expect(result).toMatchObject({ success: false, requires2FA: true });
    expect(auth.logOut).toHaveBeenCalledWith("sess-role");
    expect(invalidateSessionCache).toHaveBeenCalledWith("sess-role", "tenant-1");
  });

  it("destroys the pre-MFA session when the trusted-device cookie does not verify", async () => {
    const user = {
      _id: "user-pwd-trusted",
      email: "pwd-trusted@test.com",
      role: "user",
      is2FAEnabled: true,
      tenantId: null,
    };
    testEnv.cookies.get.mockReturnValue("invalid-trusted-cookie");
    (auth.authenticate as any).mockResolvedValue({ user, sessionId: "sess-trusted" });

    const result = (await signIn({
      email: "pwd-trusted@test.com",
      password: "Password123!",
    })) as any;

    expect(result).toMatchObject({ success: false, requires2FA: true });
    expect(auth.logOut).toHaveBeenCalledWith("sess-trusted");
  });

  it("destroys the pre-MFA session when a plugin denies the login", async () => {
    const user = {
      _id: "user-pwd-deny",
      email: "pwd-deny@test.com",
      role: "user",
      is2FAEnabled: false,
      tenantId: null,
    };
    (auth.authenticate as any).mockResolvedValue({ user, sessionId: "sess-deny" });
    vi.mocked(pluginRegistry.runAuthHooks).mockResolvedValueOnce({
      deny: true,
      message: "Denied by plugin",
    } as any);

    const result = (await signIn({
      email: "pwd-deny@test.com",
      password: "Password123!",
    })) as any;

    expect(result).toEqual({ success: false, message: "Denied by plugin" });
    expect(auth.logOut).toHaveBeenCalledWith("sess-deny");
  });
});

describe("verify2FA completion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TEST_MODE = "true";
    testEnv.event.locals = { tenantId: "tenant-1" };
    testEnv.cookies.get.mockReturnValue(undefined);
    getTwoFactorServiceMock.mockReturnValue({ verify2FA: verify2FAMock });
    verify2FAMock.mockResolvedValue({ success: true, message: "ok" });
    (auth.getUserById as any).mockResolvedValue({
      _id: "user-2fa",
      email: "u@test.com",
      role: "user",
      permissions: [],
      tenantId: "tenant-1",
      blocked: false,
    });
    (auth.createSession as any).mockResolvedValue({ _id: "sess-2fa" });
    (auth.createSessionCookie as any).mockReturnValue({
      name: "session_id",
      value: "sess-2fa",
      attributes: {},
    });
    (auth.updateUserAttributes as any).mockResolvedValue({ success: true });
  });

  afterEach(() => {
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
  });

  it("mints a pwd+mfa session bound to the request tenant", async () => {
    const pending2faToken = signPending2faToken("user-2fa");

    const result = (await verify2FA({
      userId: "user-2fa",
      code: "123456",
      trustDevice: false,
      pending2faToken,
    })) as any;

    expect(result.success).toBe(true);
    expect(typeof result.redirectPath).toBe("string");
    expect(getTwoFactorServiceMock).toHaveBeenCalledWith(auth);
    expect(verify2FAMock).toHaveBeenCalledWith("user-2fa", "123456", "tenant-1", undefined);
    expect(auth.getUserById).toHaveBeenCalledWith("user-2fa", { tenantId: "tenant-1" });
    expect(auth.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "user-2fa",
        tenantId: "tenant-1",
        amr: ["pwd", "mfa"],
      }),
    );
    expect(testEnv.cookies.set).toHaveBeenCalledWith(
      "session_id",
      "sess-2fa",
      expect.objectContaining({ path: "/" }),
    );
  });

  it("rejects an invalid or expired pending-2FA token", async () => {
    const result = (await verify2FA({
      userId: "user-2fa",
      code: "123456",
      trustDevice: false,
      pending2faToken: "tampered-token",
    })) as any;

    expect(result).toMatchObject({
      success: false,
      message: "Session expired. Please sign in again.",
    });
    expect(auth.createSession).not.toHaveBeenCalled();
  });

  it("prefers the adapter authInterface when the facade exposes one", async () => {
    const adapterAuthInterface = { kind: "adapter-auth-interface" };
    (auth as any).authInterface = adapterAuthInterface;
    try {
      const pending2faToken = signPending2faToken("user-2fa");

      const result = (await verify2FA({
        userId: "user-2fa",
        code: "123456",
        trustDevice: false,
        pending2faToken,
      })) as any;

      expect(result.success).toBe(true);
      expect(getTwoFactorServiceMock).toHaveBeenCalledWith(adapterAuthInterface);
    } finally {
      delete (auth as any).authInterface;
    }
  });
});

describe("verifyPasskeyAuth session AMR", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TEST_MODE = "true";
    testEnv.event.locals = {};
    (auth.getAllRoles as any).mockResolvedValue([]);
    (auth.createSessionCookie as any).mockReturnValue({
      name: "session_id",
      value: "sess-passkey",
      attributes: {},
    });
    (auth.createSession as any).mockResolvedValue({ _id: "sess-passkey" });
  });

  afterEach(() => {
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
  });

  it("mints a webauthn session with mfaVerifiedAt", async () => {
    const user = {
      _id: "user-passkey",
      email: "passkey@test.com",
      role: "user",
      permissions: [],
      is2FAEnabled: false,
      tenantId: "tenant-1",
      authenticators: [
        {
          credentialID: "cred-1",
          credentialPublicKey: "key",
          counter: 1,
          credentialDeviceType: "singleDevice",
          credentialBackedUp: false,
          createdAt: new Date().toISOString(),
        },
      ],
    };
    const stored = user.authenticators[0];
    (auth.checkUser as any).mockResolvedValue(user);
    (consumeWebAuthnChallenge as any).mockResolvedValue({
      userId: "user-passkey",
      type: "authentication",
      requireUserVerification: false,
    });
    (findAuthenticatorByCredentialId as any).mockReturnValue(stored);
    (verifyAuthenticationResponse as any).mockReturnValue({
      verified: true,
      newCounter: 2,
      userVerified: true,
    });

    const clientDataJSON = Buffer.from(
      JSON.stringify({ challenge: "challenge-abc", type: "webauthn.get" }),
    ).toString("base64url");

    const result = (await verifyPasskeyAuth({
      email: "passkey@test.com",
      assertion: {
        id: "cred-1",
        rawId: "cred-1",
        type: "public-key",
        response: {
          authenticatorData: "AAAA",
          clientDataJSON,
          signature: "sig",
        },
      },
    })) as any;

    expect(result.success).toBe(true);
    expect(consumeWebAuthnChallenge).toHaveBeenCalledWith("challenge-abc", "authentication");
    expect(auth.createSession).toHaveBeenCalledTimes(1);
    const sessionArgs = (auth.createSession as any).mock.calls[0][0];
    expect(sessionArgs.amr).toEqual(["webauthn"]);
    expect(typeof sessionArgs.mfaVerifiedAt).toBe("string");
  });

  it("does not mint a session when the challenge is rejected (wrong type or expired)", async () => {
    (auth.checkUser as any).mockResolvedValue({
      _id: "user-passkey-wrong-type",
      email: "wrong-type@test.com",
      role: "user",
      permissions: [],
      blocked: false,
      authenticators: [
        {
          credentialID: "cred-3",
          credentialPublicKey: "key",
          counter: 1,
          credentialDeviceType: "singleDevice",
          credentialBackedUp: false,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    (consumeWebAuthnChallenge as any).mockResolvedValue(null);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ challenge: "challenge-wrong-type", type: "webauthn.get" }),
    ).toString("base64url");

    const result = (await verifyPasskeyAuth({
      email: "wrong-type@test.com",
      assertion: {
        id: "cred-3",
        rawId: "cred-3",
        type: "public-key",
        response: {
          authenticatorData: "AAAA",
          clientDataJSON,
          signature: "sig",
        },
      },
    })) as any;

    expect(result).toEqual({
      success: false,
      message: "Passkey challenge expired or invalid.",
    });
    expect(consumeWebAuthnChallenge).toHaveBeenCalledWith("challenge-wrong-type", "authentication");
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(auth.createSession).not.toHaveBeenCalled();
  });

  it("still succeeds when priming the session memory cache throws", async () => {
    const user = {
      _id: "user-passkey-prime",
      email: "passkey-prime@test.com",
      role: "user",
      permissions: [],
      is2FAEnabled: false,
      tenantId: "tenant-1",
      authenticators: [
        {
          credentialID: "cred-2",
          credentialPublicKey: "key",
          counter: 1,
          credentialDeviceType: "singleDevice",
          credentialBackedUp: false,
          createdAt: new Date().toISOString(),
        },
      ],
    };
    (auth.checkUser as any).mockResolvedValue(user);
    (consumeWebAuthnChallenge as any).mockResolvedValue({
      userId: "user-passkey-prime",
      type: "authentication",
      requireUserVerification: false,
    });
    (findAuthenticatorByCredentialId as any).mockReturnValue(user.authenticators[0]);
    (verifyAuthenticationResponse as any).mockReturnValue({
      verified: true,
      newCounter: 2,
      userVerified: true,
    });
    vi.mocked(primeSessionMemoryCache).mockImplementationOnce(() => {
      throw new Error("session cache unavailable");
    });
    const clientDataJSON = Buffer.from(
      JSON.stringify({ challenge: "challenge-prime", type: "webauthn.get" }),
    ).toString("base64url");

    const result = (await verifyPasskeyAuth({
      email: "passkey-prime@test.com",
      assertion: {
        id: "cred-2",
        rawId: "cred-2",
        type: "public-key",
        response: {
          authenticatorData: "AAAA",
          clientDataJSON,
          signature: "sig",
        },
      },
    })) as any;

    expect(result.success).toBe(true);
    expect(auth.createSession).toHaveBeenCalledTimes(1);
  });
});

describe("afterAuthenticate hooks across login methods", () => {
  const makeUser = (overrides: Record<string, unknown> = {}) => ({
    _id: "user-hooks",
    email: "hooks@test.com",
    role: "user",
    permissions: [],
    is2FAEnabled: false,
    tenantId: "tenant-1",
    authenticators: [
      {
        credentialID: "cred-hooks",
        credentialPublicKey: "key",
        counter: 1,
        credentialDeviceType: "singleDevice",
        credentialBackedUp: false,
        createdAt: new Date().toISOString(),
      },
    ],
    ...overrides,
  });

  const passkeyAssertion = (clientDataJSON: string) => ({
    email: "hooks@test.com",
    assertion: {
      id: "cred-hooks",
      rawId: "cred-hooks",
      type: "public-key",
      response: {
        authenticatorData: "AAAA",
        clientDataJSON,
        signature: "sig",
      },
    },
  });

  const challengeClientData = (challenge = "challenge-hooks") =>
    Buffer.from(JSON.stringify({ challenge, type: "webauthn.get" })).toString("base64url");

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TEST_MODE = "true";
    testEnv.event.locals = {};
    vi.mocked(pluginRegistry.runAuthHooks).mockReset();
    vi.mocked(pluginRegistry.runAuthHooks).mockResolvedValue(null);
    (auth.getAllRoles as any).mockReset();
    (auth.getAllRoles as any).mockResolvedValue([]);
    (auth.checkUser as any).mockReset();
    (auth.consumeToken as any).mockReset();
    (auth.consumeToken as any).mockResolvedValue({ status: true });
    (auth.createSession as any).mockReset();
    (auth.createSession as any).mockResolvedValue({ _id: "sess-hooks" });
    (auth.createSessionCookie as any).mockReset();
    (auth.createSessionCookie as any).mockReturnValue({
      name: "session_id",
      value: "sess-hooks-cookie",
      attributes: {},
    });
    (auth.logOut as any).mockReset();
    (auth.logOut as any).mockResolvedValue(undefined);
    testEnv.cookies.set.mockReset();
    vi.mocked(consumeWebAuthnChallenge).mockReset();
    vi.mocked(verifyAuthenticationResponse).mockReset();
    vi.mocked(findAuthenticatorByCredentialId).mockReset();
    vi.mocked(storeWebAuthnChallenge).mockReset();
    vi.mocked(buildAuthenticationOptions).mockClear();
  });

  afterEach(() => {
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
  });

  it("runs the hook exactly once with method password on form sign-in", async () => {
    const user = makeUser();
    (auth.authenticate as any).mockResolvedValue({ user, sessionId: "sess-pwd-once" });

    const result = (await signIn({ email: user.email, password: "Password123!" })) as any;

    expect(result.success).toBe(true);
    expect(pluginRegistry.runAuthHooks).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pluginRegistry.runAuthHooks).mock.calls[0][0]).toMatchObject({
      method: "password",
      userHas2FA: false,
      tenantId: "tenant-1",
    });
  });

  it("destroys the pre-MFA session and sets no cookie when policy resolution throws", async () => {
    const user = makeUser({ tenantId: "tenant-policy" });
    (auth.authenticate as any).mockResolvedValue({ user, sessionId: "sess-policy-throw" });
    (auth.getAllRoles as any).mockRejectedValueOnce(new Error("role catalog offline"));

    const result = (await signIn({ email: user.email, password: "Password123!" })) as any;

    expect(result.success).toBe(false);
    expect(result.message).toContain("policy unavailable");
    expect(auth.logOut).toHaveBeenCalledWith("sess-policy-throw");
    expect(invalidateSessionCache).toHaveBeenCalledWith("sess-policy-throw", "tenant-policy");
    expect(auth.createSessionCookie).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("blocks token login when a plugin denies without minting a session or cookie", async () => {
    const user = makeUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (pluginRegistry.runAuthHooks as any).mockResolvedValueOnce({
      deny: true,
      message: "Token login blocked",
    });

    const result = (await signIn({
      email: user.email,
      password: "access-token",
      isToken: true,
    })) as any;

    expect(result).toEqual({ success: false, message: "Token login blocked" });
    expect(pluginRegistry.runAuthHooks).toHaveBeenCalledWith(
      expect.objectContaining({ method: "token" }),
    );
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(auth.createSessionCookie).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("fails closed with a 2FA challenge when a plugin requires 2FA on token login", async () => {
    const user = makeUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (pluginRegistry.runAuthHooks as any).mockResolvedValueOnce({ requires2FA: true });

    const result = (await signIn({
      email: user.email,
      password: "access-token",
      isToken: true,
    })) as any;

    expect(result).toMatchObject({
      success: false,
      requires2FA: true,
      userId: user._id,
      pending2faToken: expect.any(String),
      message: "2FA required",
    });
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("blocks magic-link login when a plugin denies without minting a session or cookie", async () => {
    const user = makeUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (pluginRegistry.runAuthHooks as any).mockResolvedValueOnce({
      deny: true,
      message: "Magic link blocked",
    });

    const result = await verifyMagicLink({
      token: "magic-token",
      email: user.email,
      cookies: testEnv.cookies,
      request: testEnv.event.request,
      getClientAddress: () => "127.0.0.1",
    });

    expect(result).toEqual({ success: false, message: "Magic link blocked" });
    expect(pluginRegistry.runAuthHooks).toHaveBeenCalledWith(
      expect.objectContaining({ method: "magic_link" }),
    );
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("fails closed with a 2FA challenge when a plugin requires 2FA on magic-link login", async () => {
    const user = makeUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (pluginRegistry.runAuthHooks as any).mockResolvedValueOnce({ requires2FA: true });

    const result = await verifyMagicLink({
      token: "magic-token",
      email: user.email,
      cookies: testEnv.cookies,
      request: testEnv.event.request,
      getClientAddress: () => "127.0.0.1",
    });

    expect(result).toMatchObject({
      success: false,
      requires2FA: true,
      userId: user._id,
      pending2faToken: expect.any(String),
      message: "2FA required",
    });
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("blocks passkey login when a plugin denies without minting a session or cookie", async () => {
    const user = makeUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (consumeWebAuthnChallenge as any).mockResolvedValue({
      userId: user._id,
      type: "authentication",
      requireUserVerification: false,
    });
    (findAuthenticatorByCredentialId as any).mockReturnValue(user.authenticators[0]);
    (verifyAuthenticationResponse as any).mockReturnValue({
      verified: true,
      newCounter: 2,
      userVerified: true,
    });
    (pluginRegistry.runAuthHooks as any).mockResolvedValueOnce({
      deny: true,
      message: "Passkey blocked",
    });

    const result = (await verifyPasskeyAuth(
      passkeyAssertion(challengeClientData("challenge-hooks")),
    )) as any;

    expect(result).toEqual({ success: false, message: "Passkey blocked" });
    expect(pluginRegistry.runAuthHooks).toHaveBeenCalledWith(
      expect.objectContaining({ method: "passkey" }),
    );
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });

  it("fails closed when a plugin requires 2FA on passkey login", async () => {
    const user = makeUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (consumeWebAuthnChallenge as any).mockResolvedValue({
      userId: user._id,
      type: "authentication",
      requireUserVerification: false,
    });
    (findAuthenticatorByCredentialId as any).mockReturnValue(user.authenticators[0]);
    (verifyAuthenticationResponse as any).mockReturnValue({
      verified: true,
      newCounter: 2,
      userVerified: true,
    });
    (pluginRegistry.runAuthHooks as any).mockResolvedValueOnce({ requires2FA: true });

    const result = (await verifyPasskeyAuth(
      passkeyAssertion(challengeClientData("challenge-hooks")),
    )) as any;

    expect(result.success).toBe(false);
    expect(result.message).toContain("Multi-factor authentication is required");
    expect(auth.createSession).not.toHaveBeenCalled();
    expect(testEnv.cookies.set).not.toHaveBeenCalled();
  });
});

describe("passkey user-verification policy", () => {
  const makePasskeyUser = (overrides: Record<string, unknown> = {}) => ({
    _id: "user-passkey-policy",
    email: "policy@test.com",
    role: "user",
    permissions: [],
    is2FAEnabled: false,
    tenantId: "tenant-1",
    authenticators: [
      {
        credentialID: "cred-policy",
        credentialPublicKey: "key",
        counter: 1,
        credentialDeviceType: "singleDevice",
        credentialBackedUp: false,
        createdAt: new Date().toISOString(),
      },
    ],
    ...overrides,
  });

  const assertionFor = (user: { email: string }, challenge = "challenge-policy") => ({
    email: user.email,
    assertion: {
      id: "cred-policy",
      rawId: "cred-policy",
      type: "public-key",
      response: {
        authenticatorData: "AAAA",
        clientDataJSON: Buffer.from(JSON.stringify({ challenge, type: "webauthn.get" })).toString(
          "base64url",
        ),
        signature: "sig",
      },
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TEST_MODE = "true";
    testEnv.event.locals = {};
    vi.mocked(pluginRegistry.runAuthHooks).mockReset();
    vi.mocked(pluginRegistry.runAuthHooks).mockResolvedValue(null);
    (auth.getAllRoles as any).mockReset();
    (auth.getAllRoles as any).mockResolvedValue([]);
    (auth.checkUser as any).mockReset();
    (auth.createSession as any).mockReset();
    (auth.createSession as any).mockResolvedValue({ _id: "sess-policy" });
    (auth.createSessionCookie as any).mockReset();
    (auth.createSessionCookie as any).mockReturnValue({
      name: "session_id",
      value: "sess-policy-cookie",
      attributes: {},
    });
    vi.mocked(consumeWebAuthnChallenge).mockReset();
    vi.mocked(verifyAuthenticationResponse).mockReset();
    vi.mocked(findAuthenticatorByCredentialId).mockReset();
    vi.mocked(storeWebAuthnChallenge).mockReset();
    vi.mocked(buildAuthenticationOptions).mockClear();
  });

  afterEach(() => {
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
  });

  it("accepts a UV-less assertion for an ordinary user and records non-interactive AMR", async () => {
    const user = makePasskeyUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (consumeWebAuthnChallenge as any).mockResolvedValue({
      userId: user._id,
      type: "authentication",
      requireUserVerification: false,
    });
    (findAuthenticatorByCredentialId as any).mockReturnValue(user.authenticators[0]);
    (verifyAuthenticationResponse as any).mockReturnValue({
      verified: true,
      newCounter: 2,
      userVerified: false,
    });

    const result = (await verifyPasskeyAuth(assertionFor(user))) as any;

    expect(result.success).toBe(true);
    expect(vi.mocked(verifyAuthenticationResponse).mock.calls[0][5]).toBe(false);
    const sessionArgs = (auth.createSession as any).mock.calls[0][0];
    expect(sessionArgs.amr).toEqual(["webauthn_up"]);
    expect(sessionArgs.mfaVerifiedAt).toBeUndefined();
  });

  it("rejects a UV-less assertion when the role mandates MFA (role change after challenge)", async () => {
    const mfaRole = { _id: "mfa-role", name: "MFA", permissions: [], mfaRequired: true };
    const user = makePasskeyUser({ role: "mfa-role" });
    (auth.getAllRoles as any).mockResolvedValue([mfaRole]);
    (auth.checkUser as any).mockResolvedValue(user);
    (consumeWebAuthnChallenge as any).mockResolvedValue({
      userId: user._id,
      type: "authentication",
      requireUserVerification: false,
    });
    (findAuthenticatorByCredentialId as any).mockReturnValue(user.authenticators[0]);
    (verifyAuthenticationResponse as any).mockImplementation(
      (
        _response: unknown,
        _challenge: unknown,
        _rpId: unknown,
        _stored: unknown,
        _origin: unknown,
        requireUv?: boolean,
      ) => {
        if (requireUv) throw new Error("WebAuthn user verification flag missing");
        return { verified: true, newCounter: 2, userVerified: false };
      },
    );

    const result = (await verifyPasskeyAuth(assertionFor(user))) as any;

    expect(vi.mocked(verifyAuthenticationResponse).mock.calls[0][5]).toBe(true);
    expect(result).toEqual({ success: false, message: "Passkey authentication failed." });
    expect(auth.createSession).not.toHaveBeenCalled();
  });

  it("requests UV in challenge options only when the login policy requires MFA", async () => {
    const mfaRole = { _id: "mfa-role", name: "MFA", permissions: [], mfaRequired: true };
    const plainUser = makePasskeyUser({ email: "plain@test.com" });
    (auth.checkUser as any).mockResolvedValueOnce(plainUser);

    await getPasskeyAuthOptions({ email: plainUser.email });

    expect(storeWebAuthnChallenge).toHaveBeenCalledWith("challenge-options", {
      userId: plainUser._id,
      type: "authentication",
      requireUserVerification: false,
    });
    expect(vi.mocked(buildAuthenticationOptions).mock.calls[0][3]).toBe(false);

    vi.mocked(storeWebAuthnChallenge).mockClear();
    vi.mocked(buildAuthenticationOptions).mockClear();
    (auth.getAllRoles as any).mockResolvedValue([mfaRole]);
    const mfaUser = makePasskeyUser({ email: "mfa@test.com", role: "mfa-role" });
    (auth.checkUser as any).mockResolvedValueOnce(mfaUser);

    await getPasskeyAuthOptions({ email: mfaUser.email });

    expect(storeWebAuthnChallenge).toHaveBeenCalledWith("challenge-options", {
      userId: mfaUser._id,
      type: "authentication",
      requireUserVerification: true,
    });
    expect(vi.mocked(buildAuthenticationOptions).mock.calls[0][3]).toBe(true);
  });

  it("requests and enforces UV for an enrolled 2FA user", async () => {
    const user = makePasskeyUser({ is2FAEnabled: true });
    (auth.checkUser as any).mockResolvedValue(user);
    (consumeWebAuthnChallenge as any).mockResolvedValue({
      userId: user._id,
      type: "authentication",
      requireUserVerification: false,
    });
    (findAuthenticatorByCredentialId as any).mockReturnValue(user.authenticators[0]);
    (verifyAuthenticationResponse as any).mockImplementation(
      (
        _response: unknown,
        _challenge: unknown,
        _rpId: unknown,
        _stored: unknown,
        _origin: unknown,
        requireUv?: boolean,
      ) => {
        if (requireUv) throw new Error("WebAuthn user verification flag missing");
        return { verified: true, newCounter: 2, userVerified: false };
      },
    );

    const result = (await verifyPasskeyAuth(assertionFor(user))) as any;

    expect(vi.mocked(verifyAuthenticationResponse).mock.calls[0][5]).toBe(true);
    expect(result).toEqual({ success: false, message: "Passkey authentication failed." });
    expect(auth.createSession).not.toHaveBeenCalled();

    vi.mocked(storeWebAuthnChallenge).mockClear();
    vi.mocked(buildAuthenticationOptions).mockClear();
    await getPasskeyAuthOptions({ email: user.email });
    expect(storeWebAuthnChallenge).toHaveBeenCalledWith("challenge-options", {
      userId: user._id,
      type: "authentication",
      requireUserVerification: true,
    });
    expect(vi.mocked(buildAuthenticationOptions).mock.calls[0][3]).toBe(true);
  });

  it("fails closed when the login MFA policy cannot be resolved", async () => {
    const user = makePasskeyUser();
    (auth.checkUser as any).mockResolvedValue(user);
    (auth.getAllRoles as any).mockRejectedValue(new Error("role catalog offline"));

    await expect(getPasskeyAuthOptions({ email: user.email })).rejects.toMatchObject({
      status: 503,
      code: "MFA_POLICY_UNAVAILABLE",
    });
    expect(storeWebAuthnChallenge).not.toHaveBeenCalled();
  });
});
