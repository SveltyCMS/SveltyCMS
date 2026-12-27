/**
 * @file tests/unit/routes/login-page-load.test.ts
 * @description Login page server loader and form action tests covering system
 * health/failure states, authenticated redirects, magic-link verification,
 * invite flows, OAuth provider/SSO/branding/theme loading, returning users,
 * action delegation, and OAuth rate-limit 429 enforcement.
 *
 * Features:
 * - Covers FAILED system state, unhealthy DB health probe, and auth readiness timeout (setup vs init)
 * - Covers already-authenticated user redirects (safe target, unsafe fallback, post-auth landing)
 * - Covers magic-link success (303), 2FA challenge, custom error, and default error fallback
 * - Covers valid and invalid invite token flows with OAuth provider visibility flags
 * - Covers full login page load (zero-user first admin, admin exists, branding catch fallback, returningUser, SSO, passkey, magic-link flags, and load error catch)
 * - Covers signIn/signUp/forgotPW/resetPW/prefetch actions including no-redirect success and failure envelopes
 * - Covers signInOAuth / signInOAuthGithub redirects and 429 rate-limit responses with Retry-After
 *
 * Boundaries mocked: auth adapter, auth.remote commands, magic-link, google-auth,
 * settings/theme services, SSO session loader, system state, setup check, MFA policy,
 * session cookie reader, post-auth landing, email, and rate limiter.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockAuth {
  getUserCount: ReturnType<typeof vi.fn>;
  validateRegistrationToken: ReturnType<typeof vi.fn>;
  checkUser: ReturnType<typeof vi.fn>;
  createUser: ReturnType<typeof vi.fn>;
  consumeRegistrationToken: ReturnType<typeof vi.fn>;
  createSession: ReturnType<typeof vi.fn>;
  createSessionCookie: ReturnType<typeof vi.fn>;
  updateUserAttributes: ReturnType<typeof vi.fn>;
  getAllRoles: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => {
  const defaultAuth: MockAuth = {
    getUserCount: vi.fn(async () => 1),
    validateRegistrationToken: vi.fn(),
    checkUser: vi.fn(),
    createUser: vi.fn(),
    consumeRegistrationToken: vi.fn(),
    createSession: vi.fn(),
    createSessionCookie: vi.fn(),
    updateUserAttributes: vi.fn(),
    getAllRoles: vi.fn(async () => []),
  };

  return {
    defaultAuth,
    authRef: defaultAuth as MockAuth | null,
    publicEnv: {
      SITE_NAME: "SveltyCMS",
      HOST_PROD: "https://cms.example",
      USE_GOOGLE_OAUTH: false,
      LOCALES: ["en"],
      BASE_LOCALE: "en",
    },
    verifyMagicLink: vi.fn(),
    resolveLoginMfaPolicy: vi.fn(),
    googleAuth: vi.fn(),
    isSetupCompleteAsync: vi.fn(async () => false),
    getPrivateSettingSync: vi.fn((key: string): unknown => {
      if (key === "JWT_SECRET_KEY") return "login-page-load-test-secret-0123456789";
      return false;
    }),
    getPublicSetting: vi.fn(async (_key: string, ..._args: unknown[]) => "SveltyCMS"),
    getUntypedSetting: vi.fn(async (_key: string, ..._args: unknown[]) => null as unknown),
    getAdminTheme: vi.fn(async () => null as unknown),
    resolveLoginBranding: vi.fn((_theme: unknown, siteName: string) => ({ siteName })),
    getSystemState: vi.fn(() => ({
      overallState: "READY",
      performanceMetrics: {
        stateTransitions: [] as Array<{ to: string; reason?: string }>,
      },
    })),
    readSessionCookie: vi.fn(() => null as string | null),
    resolveUserPostAuthLanding: vi.fn(() => "/dashboard"),
    loadSsoProvidersFromSettings: vi.fn(async () => {}),
    getPublicSsoProviders: vi.fn(() => [] as Array<{ id: string; name: string }>),
    isLimited: vi.fn(async () => false),
  };
});

vi.mock("$app/environment", () => ({ dev: true, browser: false }));
vi.mock("$app/server", () => ({
  command: (_access: string, fn: (...args: unknown[]) => unknown) => fn,
  query: (_access: string, fn: (...args: unknown[]) => unknown) => fn,
  getRequestEvent: () => ({}),
}));
vi.mock("@src/routes/login/auth.remote", () => ({
  signIn: vi.fn(),
  signUp: vi.fn(),
  forgotPW: vi.fn(),
  resetPW: vi.fn(),
  prefetch: vi.fn(),
}));
vi.mock("@src/databases/db", () => ({
  get auth() {
    return mocks.authRef;
  },
  dbInitPromise: Promise.resolve(),
  dbAdapter: {},
  getDb: vi.fn(),
  getDbInitPromise: vi.fn(),
  isDbConnected: vi.fn(() => true),
}));
vi.mock("@src/databases/auth/google-auth", () => ({
  generateGithubAuthUrl: vi.fn(),
  generateGoogleAuthUrl: vi.fn(),
  googleAuth: mocks.googleAuth,
  verifyOAuthState: vi.fn(() => null),
}));
vi.mock("@src/databases/auth/magic-link", () => ({
  verifyMagicLink: mocks.verifyMagicLink,
}));
vi.mock("@src/databases/auth/constants", () => ({
  isSecureCookieContext: vi.fn(() => true),
}));
vi.mock("@src/databases/auth/sso-session", () => ({
  loadSsoProvidersFromSettings: mocks.loadSsoProvidersFromSettings,
  getPublicSsoProviders: mocks.getPublicSsoProviders,
}));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: mocks.getPrivateSettingSync,
  getPublicSetting: mocks.getPublicSetting,
  getUntypedSetting: mocks.getUntypedSetting,
}));
vi.mock("@src/services/core/admin-theme-service", () => ({
  adminThemeService: { getAdminTheme: mocks.getAdminTheme },
}));
vi.mock("@utils/theme-merge", () => ({
  resolveLoginBranding: mocks.resolveLoginBranding,
}));
vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: mocks.publicEnv,
}));
vi.mock("@src/stores/system/state.svelte.ts", () => ({
  getSystemState: mocks.getSystemState,
}));
vi.mock("@utils/server/setup-check", () => ({
  isSetupCompleteAsync: mocks.isSetupCompleteAsync,
}));
vi.mock("@utils/server/mfa-policy.server", () => ({
  resolveLoginMfaPolicy: mocks.resolveLoginMfaPolicy,
}));
vi.mock("@src/utils/server/pending-2fa-token.server", () => ({
  signPending2faToken: vi.fn(() => "pending-2fa-token"),
}));
vi.mock("@utils/security/session-cookie", () => ({
  readSessionCookie: mocks.readSessionCookie,
}));
vi.mock("@utils/security/csrf-utils", () => ({
  bindCsrfToSession: vi.fn(),
}));
vi.mock("@utils/auth/post-auth-landing.server", () => ({
  resolveUserPostAuthLanding: mocks.resolveUserPostAuthLanding,
}));
vi.mock("@utils/email.server", () => ({
  sendMail: vi.fn(async () => ({ success: true })),
}));
vi.mock("@utils/rate-limit/rate-limiter", () => ({
  RateLimiter: class {
    async isLimited(): Promise<boolean> {
      return mocks.isLimited();
    }
  },
}));

import { actions, load } from "@src/routes/login/+page.server";
import { forgotPW, prefetch, resetPW, signIn, signUp } from "@src/routes/login/auth.remote";
import { generateGithubAuthUrl, generateGoogleAuthUrl } from "@src/databases/auth/google-auth";

const originalTestMode = process.env.TEST_MODE;

function makeCookies() {
  return {
    get: vi.fn(() => undefined),
    set: vi.fn(),
    delete: vi.fn(),
  };
}

function makeEvent(
  url: string,
  options: {
    fetchImpl?: ReturnType<typeof vi.fn>;
    locals?: Record<string, unknown>;
    setHeaders?: ReturnType<typeof vi.fn>;
  } = {},
) {
  return {
    url: new URL(url),
    cookies: makeCookies(),
    fetch: options.fetchImpl ?? vi.fn(),
    request: new Request("http://localhost/login"),
    locals: options.locals ?? { tenantId: null },
    getClientAddress: () => "127.0.0.1",
    setHeaders: options.setHeaders ?? vi.fn(),
  } as never;
}

function makeActionRequest(fields: Record<string, string>) {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return new Request("http://localhost/login", { method: "POST", body: formData });
}

async function captureThrown(promise: unknown): Promise<{
  status?: number;
  location?: string;
}> {
  try {
    await promise;
  } catch (error) {
    return error as { status?: number; location?: string };
  }
  throw new Error("expected handler to throw");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authRef = mocks.defaultAuth;
  mocks.publicEnv.USE_GOOGLE_OAUTH = false;
  mocks.defaultAuth.getUserCount.mockResolvedValue(1);
  mocks.resolveLoginMfaPolicy.mockResolvedValue({
    requires2FA: false,
    roleMfaRequired: false,
    totpRequired: false,
    webauthnRequired: false,
  });
  mocks.getPrivateSettingSync.mockImplementation((key: string): unknown => {
    if (key === "JWT_SECRET_KEY") return "login-page-load-test-secret-0123456789";
    return false;
  });
  mocks.getPublicSetting.mockResolvedValue("SveltyCMS");
  mocks.getUntypedSetting.mockResolvedValue(null);
  mocks.getAdminTheme.mockResolvedValue(null);
  mocks.getSystemState.mockReturnValue({
    overallState: "READY",
    performanceMetrics: { stateTransitions: [] },
  });
  mocks.isSetupCompleteAsync.mockResolvedValue(false);
  mocks.readSessionCookie.mockReturnValue(null);
  mocks.resolveUserPostAuthLanding.mockReturnValue("/dashboard");
  mocks.getPublicSsoProviders.mockReturnValue([]);
  mocks.isLimited.mockResolvedValue(false);
});

afterEach(() => {
  mocks.authRef = mocks.defaultAuth;
  mocks.publicEnv.USE_GOOGLE_OAUTH = false;
  delete (globalThis as Record<string, unknown>).__app;
  vi.useRealTimers();
  if (originalTestMode === undefined) delete process.env.TEST_MODE;
  else process.env.TEST_MODE = originalTestMode;
});

describe("login page system failure & readiness states", () => {
  it("returns database error state when checkDatabaseHealth throws", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    mocks.defaultAuth.getUserCount.mockRejectedValueOnce(new Error("connection refused"));

    const result = (await load(makeEvent("http://localhost/login"))) as Record<string, unknown>;

    expect(result.showDatabaseError).toBe(true);
    expect(result.authNotReady).toBe(true);
    expect(result.errorReason).toBe("connection refused");
    expect(result.canReset).toBe(true);
  });

  it("returns FAILED system state with the latest failure transition reason", async () => {
    mocks.getSystemState.mockReturnValueOnce({
      overallState: "FAILED",
      performanceMetrics: {
        stateTransitions: [
          { to: "INITIALIZING" },
          { to: "FAILED", reason: "Migration checksum mismatch" },
        ],
      },
    });

    const result = (await load(makeEvent("http://localhost/login"))) as Record<string, unknown>;

    expect(result.showDatabaseError).toBe(true);
    expect(result.authNotReady).toBe(true);
    expect(result.errorReason).toBe("Migration checksum mismatch");
    expect(result.canReset).toBe(true);
  });

  it("returns default failure message when FAILED state has no transition reason", async () => {
    mocks.getSystemState.mockReturnValueOnce({
      overallState: "FAILED",
      performanceMetrics: { stateTransitions: [] },
    });

    const result = (await load(makeEvent("http://localhost/login"))) as Record<string, unknown>;

    expect(result.errorReason).toBe("System initialisation failed.");
    expect(result.authNotReadyMessage).toBe("System initialisation failed.");
  });

  it("reports empty database setup prompt when auth service times out before setup completes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    mocks.authRef = null;
    mocks.isSetupCompleteAsync.mockResolvedValueOnce(false);

    const promise = load(makeEvent("http://localhost/login"));
    await vi.advanceTimersByTimeAsync(11_000);
    const result = (await promise) as Record<string, unknown>;

    expect(result.authNotReady).toBe(true);
    expect(result.authNotReadyMessage).toBe("Database is empty. Please run setup.");
  });

  it("reports still-initialising message when auth times out after setup completes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:04:00Z"));
    mocks.authRef = null;
    mocks.isSetupCompleteAsync.mockResolvedValueOnce(true);

    const promise = load(makeEvent("http://localhost/login"));
    await vi.advanceTimersByTimeAsync(11_000);
    const result = (await promise) as Record<string, unknown>;

    expect(result.authNotReady).toBe(true);
    expect(result.authNotReadyMessage).toBe("System is still initialising.");
  });

  it("catches unexpected errors in load and returns an error envelope", async () => {
    mocks.getSystemState.mockImplementationOnce(() => {
      throw new Error("state store unavailable");
    });

    const result = (await load(makeEvent("http://localhost/login"))) as Record<string, unknown>;

    expect(result.error).toBe("state store unavailable");
    expect(result.hasAdminUser).toBe(true);
  });
});

describe("login page already-authenticated redirects", () => {
  it("redirects authenticated users to the post-auth landing path", async () => {
    mocks.resolveUserPostAuthLanding.mockReturnValueOnce("/en/articles");

    const thrown = await captureThrown(
      load(
        makeEvent("http://localhost/login", {
          locals: {
            tenantId: null,
            user: { _id: "u1", role: "editor" },
            roles: [],
            isAdmin: false,
          },
        }),
      ),
    );

    expect(mocks.resolveUserPostAuthLanding).toHaveBeenCalledWith(
      { _id: "u1", role: "editor" },
      { roles: [], isAdmin: false },
    );
    expect(thrown).toMatchObject({ status: 302, location: "/en/articles" });
  });

  it("redirects authenticated users to a safe ?redirect= query target", async () => {
    const thrown = await captureThrown(
      load(
        makeEvent("http://localhost/login?redirect=/en/posts", {
          locals: { tenantId: null, user: { _id: "u1" }, isAdmin: true },
        }),
      ),
    );

    expect(thrown).toMatchObject({ status: 302, location: "/en/posts" });
  });

  it("ignores unsafe external ?redirect= values and uses post-auth landing", async () => {
    const thrown = await captureThrown(
      load(
        makeEvent("http://localhost/login?redirect=https://evil.example/phish", {
          locals: { tenantId: null, user: { _id: "u1" }, isAdmin: false },
        }),
      ),
    );

    expect(thrown).toMatchObject({ status: 302, location: "/dashboard" });
  });
});

describe("login page magic-link verification", () => {
  it("redirects to the verified magic-link destination", async () => {
    (globalThis as Record<string, unknown>).__app = { systemLanguage: "de" };
    mocks.verifyMagicLink.mockResolvedValueOnce({
      success: true,
      redirectPath: "/admin",
    });

    const thrown = await captureThrown(
      load(makeEvent("http://localhost/login?magic_token=tok&email=user%40example.com")),
    );

    expect(mocks.verifyMagicLink).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "tok",
        email: "user@example.com",
        userLanguage: "de",
      }),
    );
    expect(thrown).toMatchObject({ status: 303, location: "/admin" });
  });

  it("returns a 2FA challenge when the magic link requires a second factor", async () => {
    mocks.verifyMagicLink.mockResolvedValueOnce({
      success: false,
      requires2FA: true,
      userId: "user-1",
      pending2faToken: "pending-token",
    });

    const result = (await load(
      makeEvent("http://localhost/login?magic_token=tok&email=user%40example.com"),
    )) as Record<string, unknown>;

    expect(result.twoFAChallenge).toEqual({
      userId: "user-1",
      pending2faToken: "pending-token",
    });
  });

  it("returns the failure message for an invalid or expired magic link", async () => {
    mocks.verifyMagicLink.mockResolvedValueOnce({
      success: false,
      message: "This magic link has expired.",
    });

    const result = (await load(
      makeEvent("http://localhost/login?magic_token=tok&email=user%40example.com"),
    )) as Record<string, unknown>;

    expect(result.error).toBe("This magic link has expired.");
    expect(result.twoFAChallenge).toBeNull();
  });

  it("uses a default error message when magic-link failure omits message", async () => {
    mocks.verifyMagicLink.mockResolvedValueOnce({ success: false });

    const result = (await load(
      makeEvent("http://localhost/login?magic_token=tok&email=user%40example.com"),
    )) as Record<string, unknown>;

    expect(result.error).toBe("Invalid or expired magic link.");
  });
});

describe("login page invite flow & Google OAuth legacy redirect", () => {
  it("returns invite details when invite_token is valid", async () => {
    mocks.getPrivateSettingSync.mockImplementation((key: string): unknown => {
      if (key === "GOOGLE_CLIENT_ID") return "g-id";
      if (key === "GITHUB_CLIENT_ID") return "gh-id";
      return false;
    });
    mocks.defaultAuth.validateRegistrationToken.mockResolvedValueOnce({
      isValid: true,
      details: { email: "invitee@example.com", role: "editor" },
    });

    const result = (await load(
      makeEvent("http://localhost/login?invite_token=valid-inv", {
        locals: { tenantId: null, isFirstUser: false },
      }),
    )) as Record<string, unknown>;

    expect(result).toMatchObject({
      isInviteFlow: true,
      token: "valid-inv",
      invitedEmail: "invitee@example.com",
      roleId: "editor",
      hasAdminUser: true,
      showGoogleOAuth: true,
      showGithubOAuth: true,
    });
  });

  it("returns inviteError when invite_token is invalid or expired", async () => {
    mocks.defaultAuth.validateRegistrationToken.mockResolvedValueOnce({ isValid: false });

    const result = (await load(
      makeEvent("http://localhost/login?invite_token=bad-inv", {
        locals: { tenantId: null, isFirstUser: true },
      }),
    )) as Record<string, unknown>;

    expect(result).toMatchObject({
      hasAdminUser: false,
      showGoogleOAuth: false,
      showGithubOAuth: false,
      inviteError: "This invitation token appears to be invalid, expired, or already used.",
      signUpForm: { token: "bad-inv" },
    });
  });

  it("redirects legacy /login?code= callbacks to the hardened /login/oauth handler", async () => {
    mocks.publicEnv.USE_GOOGLE_OAUTH = true;

    const thrown = await captureThrown(
      load(makeEvent("http://localhost/login?code=oauth-code&state=abc")),
    );

    expect(thrown).toMatchObject({
      status: 302,
      location: "/login/oauth?code=oauth-code&state=abc",
    });
    expect(mocks.googleAuth).not.toHaveBeenCalled();
    expect(mocks.defaultAuth.createSession).not.toHaveBeenCalled();
  });
});

describe("login page full configuration load", () => {
  it("loads zero-user first-admin state, feature flags, SSO providers, branding, and returningUser", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    mocks.getPrivateSettingSync.mockImplementation((key: string): unknown => {
      if (key === "DEMO") return true;
      if (key === "GOOGLE_CLIENT_ID") return "g-client";
      if (key === "GITHUB_CLIENT_ID") return "gh-client";
      return false;
    });
    mocks.getUntypedSetting.mockImplementation(async (key: string) => {
      if (key === "PASSKEY_ENABLED") return true;
      if (key === "MAGIC_LINK_ENABLED") return true;
      return null;
    });
    mocks.getPublicSsoProviders.mockReturnValue([{ id: "okta", name: "Okta" }]);
    mocks.readSessionCookie.mockReturnValue("expired-session-cookie");

    const result = (await load(
      makeEvent("http://localhost/login?redirect=/en/media", {
        locals: { tenantId: "tenant-1" },
      }),
    )) as Record<string, unknown>;

    expect(mocks.loadSsoProvidersFromSettings).toHaveBeenCalledWith("tenant-1");
    expect(result).toMatchObject({
      hasAdminUser: false,
      demoMode: true,
      isOpenSignup: true,
      showGoogleOAuth: true,
      showGithubOAuth: true,
      showPasskey: true,
      showMagicLink: true,
      ssoProviders: [{ id: "okta", name: "Okta" }],
      firstCollectionPath: "/config/collectionbuilder",
      redirectTo: "/en/media",
      returningUser: true,
    });
    expect(typeof result.pkgVersion).toBe("string");
  });

  it("falls back to default branding when theme lookup throws and handles failed admin count lookup", async () => {
    mocks.getAdminTheme.mockRejectedValue(new Error("theme store down"));
    mocks.defaultAuth.getUserCount.mockImplementation(async (filter?: Record<string, unknown>) => {
      if (filter && filter.role === "admin") throw new Error("filter unsupported");
      return 1;
    });

    const result = (await load(makeEvent("http://localhost/login"))) as Record<string, unknown>;

    expect(mocks.resolveLoginBranding).toHaveBeenCalledWith(null, "SveltyCMS");
    expect(result.hasAdminUser).toBe(true);
    expect(result.returningUser).toBe(false);
  });
});

describe("login page form actions", () => {
  it("redirects with 303 on a successful signIn result", async () => {
    vi.mocked(signIn).mockResolvedValueOnce({ success: true, redirectPath: "/dashboard" });

    const thrown = await captureThrown(
      actions.signIn?.({
        request: makeActionRequest({ email: "a@test.com", password: "pw" }),
      } as never),
    );

    expect(signIn).toHaveBeenCalledWith({ email: "a@test.com", password: "pw" });
    expect(thrown).toMatchObject({ status: 303, location: "/dashboard" });
  });

  it("returns the signIn result directly when success is true without redirectPath", async () => {
    vi.mocked(signIn).mockResolvedValueOnce({ success: true, requires2FA: true } as never);

    const result = await actions.signIn?.({
      request: makeActionRequest({ email: "a@test.com", password: "pw" }),
    } as never);

    expect(result).toEqual({ success: true, requires2FA: true });
  });

  it("returns a 401 failure on a rejected signIn result", async () => {
    vi.mocked(signIn).mockResolvedValueOnce({ success: false, message: "Invalid credentials." });

    const result = (await actions.signIn?.({
      request: makeActionRequest({ email: "a@test.com", password: "wrong" }),
    } as never)) as { status: number; data: Record<string, unknown> };

    expect(result.status).toBe(401);
    expect(result.data).toMatchObject({ success: false, message: "Invalid credentials." });
  });

  it("delegates signUp, forgotPW and resetPW actions and returns their results", async () => {
    vi.mocked(signUp).mockResolvedValueOnce({ success: true, message: "Account created." });
    vi.mocked(forgotPW).mockResolvedValueOnce({ success: true, message: "Reset link sent." });
    vi.mocked(resetPW).mockResolvedValueOnce({ success: true, message: "Password reset." });

    await expect(
      actions.signUp?.({
        request: makeActionRequest({ email: "new@test.com", username: "newuser" }),
      } as never),
    ).resolves.toEqual({ success: true, message: "Account created." });
    await expect(
      actions.forgotPW?.({
        request: makeActionRequest({ email: "a@test.com" }),
      } as never),
    ).resolves.toEqual({ success: true, message: "Reset link sent." });
    await expect(
      actions.resetPW?.({
        request: makeActionRequest({ email: "a@test.com", token: "tok" }),
      } as never),
    ).resolves.toEqual({ success: true, message: "Password reset." });

    expect(signUp).toHaveBeenCalledWith({
      email: "new@test.com",
      username: "newuser",
    });
    expect(forgotPW).toHaveBeenCalledWith({ email: "a@test.com" });
    expect(resetPW).toHaveBeenCalledWith({ email: "a@test.com", token: "tok" });
  });

  it("returns a 400 failure envelope when auth actions return no success flag", async () => {
    vi.mocked(signUp).mockResolvedValueOnce(undefined as never);
    vi.mocked(forgotPW).mockResolvedValueOnce(undefined as never);
    vi.mocked(resetPW).mockResolvedValueOnce(undefined as never);

    const signUpRes = (await actions.signUp?.({
      request: makeActionRequest({ email: "new@test.com" }),
    } as never)) as { status: number; data: Record<string, unknown> };
    const forgotRes = (await actions.forgotPW?.({
      request: makeActionRequest({ email: "a@test.com" }),
    } as never)) as { status: number; data: Record<string, unknown> };
    const resetRes = (await actions.resetPW?.({
      request: makeActionRequest({ email: "a@test.com" }),
    } as never)) as { status: number; data: Record<string, unknown> };

    expect(signUpRes.status).toBe(400);
    expect(signUpRes.data).toMatchObject({ success: false, message: "Sign up failed" });
    expect(forgotRes.status).toBe(400);
    expect(forgotRes.data).toMatchObject({ success: false, message: "Failed to process request" });
    expect(resetRes.status).toBe(400);
    expect(resetRes.data).toMatchObject({ success: false, message: "Failed to reset password" });
  });

  it("delegates the prefetch action and redirects OAuth actions externally", async () => {
    vi.mocked(prefetch).mockResolvedValueOnce({
      success: true,
      collection: { collectionId: "", name: "", path: "/dashboard" },
    } as never);
    vi.mocked(generateGoogleAuthUrl).mockResolvedValueOnce(
      "https://accounts.google.com/o/oauth2/auth",
    );
    vi.mocked(generateGithubAuthUrl).mockResolvedValueOnce(
      "https://github.com/login/oauth/authorize",
    );

    await expect(actions.prefetch?.({} as never)).resolves.toMatchObject({ success: true });

    const googleThrown = await captureThrown(
      actions.signInOAuth?.(makeEvent("http://localhost/login?invite_token=inv")),
    );
    expect(generateGoogleAuthUrl).toHaveBeenCalledWith("inv", undefined);
    expect(googleThrown).toMatchObject({
      status: 303,
      location: "https://accounts.google.com/o/oauth2/auth",
    });

    const githubThrown = await captureThrown(
      actions.signInOAuthGithub?.(makeEvent("http://localhost/login?invite_token=inv")),
    );
    expect(generateGithubAuthUrl).toHaveBeenCalledWith("inv", undefined);
    expect(githubThrown).toMatchObject({
      status: 303,
      location: "https://github.com/login/oauth/authorize",
    });
  });

  it("returns 429 with Retry-After header when OAuth actions hit the rate limit", async () => {
    delete process.env.TEST_MODE;
    mocks.isLimited.mockResolvedValue(true);
    const setHeadersGoogle = vi.fn();
    const setHeadersGithub = vi.fn();

    const googleRes = (await actions.signInOAuth?.(
      makeEvent("http://localhost/login", { setHeaders: setHeadersGoogle }),
    )) as { status: number; data: Record<string, unknown> };
    const githubRes = (await actions.signInOAuthGithub?.(
      makeEvent("http://localhost/login", { setHeaders: setHeadersGithub }),
    )) as { status: number; data: Record<string, unknown> };

    expect(googleRes.status).toBe(429);
    expect(googleRes.data).toEqual({ message: "Too many requests." });
    expect(setHeadersGoogle).toHaveBeenCalledWith({ "Retry-After": "60" });
    expect(githubRes.status).toBe(429);
    expect(githubRes.data).toEqual({ message: "Too many requests." });
    expect(setHeadersGithub).toHaveBeenCalledWith({ "Retry-After": "60" });
    expect(generateGoogleAuthUrl).not.toHaveBeenCalled();
    expect(generateGithubAuthUrl).not.toHaveBeenCalled();
  });
});
