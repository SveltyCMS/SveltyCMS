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
import { signIn, verify2FA, verifyPasskeyAuth } from "@src/routes/login/auth.remote";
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
} from "@src/databases/auth/webauthn/webauthn-service";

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

vi.mock("@src/databases/auth/webauthn/webauthn-service", () => ({
  consumeWebAuthnChallenge: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
  findAuthenticatorByCredentialId: vi.fn(),
  resolveRpId: vi.fn(() => "localhost"),
}));

const verify2FAMock = vi.hoisted(() => vi.fn());
const getTwoFactorServiceMock = vi.hoisted(() => vi.fn(() => ({ verify2FA: verify2FAMock })));

vi.mock("@src/databases/auth/two-factor-auth", () => ({
  getDefaultTwoFactorAuthService: getTwoFactorServiceMock,
}));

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
    (consumeWebAuthnChallenge as any).mockResolvedValue({ userId: "user-passkey" });
    (findAuthenticatorByCredentialId as any).mockReturnValue(stored);
    (verifyAuthenticationResponse as any).mockReturnValue({ verified: true, newCounter: 2 });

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
    (consumeWebAuthnChallenge as any).mockResolvedValue({ userId: "user-passkey-prime" });
    (findAuthenticatorByCredentialId as any).mockReturnValue(user.authenticators[0]);
    (verifyAuthenticationResponse as any).mockReturnValue({ verified: true, newCounter: 2 });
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
