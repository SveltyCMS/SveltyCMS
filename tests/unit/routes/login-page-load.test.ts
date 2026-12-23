/**
 * @file tests/unit/routes/login-page-load.test.ts
 * @description Login page loader branches: magic-link success/challenge/error
 * outcomes and the Google OAuth callback MFA challenge for existing users.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  publicEnv: {
    SITE_NAME: "SveltyCMS",
    HOST_PROD: "https://cms.example",
    USE_GOOGLE_OAUTH: false,
    LOCALES: ["en"],
    BASE_LOCALE: "en",
  },
  auth: {
    getUserCount: vi.fn(async () => 1),
    validateRegistrationToken: vi.fn(),
    checkUser: vi.fn(),
    createUser: vi.fn(),
    consumeRegistrationToken: vi.fn(),
    createSession: vi.fn(),
    createSessionCookie: vi.fn(),
    updateUserAttributes: vi.fn(),
    getAllRoles: vi.fn(async () => []),
  },
  verifyMagicLink: vi.fn(),
  resolveLoginMfaPolicy: vi.fn(),
  googleAuth: vi.fn(),
}));

vi.mock("$app/environment", () => ({ dev: true, browser: false }));
vi.mock("$app/server", () => ({
  command: (_access: string, fn: Function) => fn,
  query: (_access: string, fn: Function) => fn,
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
  auth: mocks.auth,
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
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => {
    if (key === "JWT_SECRET_KEY") return "login-page-load-test-secret-0123456789";
    return false;
  }),
  getPublicSetting: vi.fn(async () => "SveltyCMS"),
  getUntypedSetting: vi.fn(async () => null),
}));
vi.mock("@src/services/core/admin-theme-service", () => ({
  adminThemeService: { getAdminTheme: vi.fn(async () => null) },
}));
vi.mock("@utils/theme-merge", () => ({
  resolveLoginBranding: vi.fn((_theme: unknown, siteName: string) => ({ siteName })),
}));
vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: mocks.publicEnv,
}));
vi.mock("@src/stores/system/state.svelte.ts", () => ({
  getSystemState: vi.fn(() => ({
    overallState: "READY",
    performanceMetrics: { stateTransitions: [] },
  })),
}));
vi.mock("@utils/server/mfa-policy.server", () => ({
  resolveLoginMfaPolicy: mocks.resolveLoginMfaPolicy,
}));
vi.mock("@src/utils/server/pending-2fa-token.server", () => ({
  signPending2faToken: vi.fn(() => "pending-2fa-token"),
}));
vi.mock("@utils/security/session-cookie", () => ({
  readSessionCookie: vi.fn(() => null),
}));
vi.mock("@utils/security/csrf-utils", () => ({
  bindCsrfToSession: vi.fn(),
}));
vi.mock("@utils/auth/post-auth-landing.server", () => ({
  resolveUserPostAuthLanding: vi.fn(() => "/dashboard"),
}));
vi.mock("@utils/email.server", () => ({
  sendMail: vi.fn(async () => ({ success: true })),
}));
vi.mock("@src/hooks/handle-rate-limit", () => ({
  RateLimiter: class {
    async isLimited(): Promise<boolean> {
      return false;
    }
  },
}));

import { load, actions } from "@src/routes/login/+page.server";
import { signIn, signUp, forgotPW, resetPW, prefetch } from "@src/routes/login/auth.remote";
import { generateGithubAuthUrl, generateGoogleAuthUrl } from "@src/databases/auth/google-auth";

function makeCookies() {
  return {
    get: vi.fn(() => undefined),
    set: vi.fn(),
    delete: vi.fn(),
  };
}

function makeEvent(url: string, fetchImpl?: ReturnType<typeof vi.fn>) {
  return {
    url: new URL(url),
    cookies: makeCookies(),
    fetch: fetchImpl ?? vi.fn(),
    request: new Request("http://localhost/login"),
    locals: { tenantId: null },
    getClientAddress: () => "127.0.0.1",
    setHeaders: vi.fn(),
  } as never;
}

function makeActionRequest(fields: Record<string, string>) {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return new Request("http://localhost/login", { method: "POST", body: formData });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.publicEnv.USE_GOOGLE_OAUTH = false;
  mocks.auth.getUserCount.mockResolvedValue(1);
  mocks.resolveLoginMfaPolicy.mockResolvedValue({
    requires2FA: false,
    roleMfaRequired: false,
    totpRequired: false,
    webauthnRequired: false,
  });
});

afterEach(() => {
  mocks.publicEnv.USE_GOOGLE_OAUTH = false;
});

describe("login page magic-link verification", () => {
  it("redirects to the verified magic-link destination", async () => {
    mocks.verifyMagicLink.mockResolvedValueOnce({
      success: true,
      redirectPath: "/admin",
    });

    let thrown: unknown;
    try {
      await load(makeEvent("http://localhost/login?magic_token=tok&email=user%40example.com"));
    } catch (error) {
      thrown = error;
    }

    expect(mocks.verifyMagicLink).toHaveBeenCalledWith(
      expect.objectContaining({ token: "tok", email: "user@example.com" }),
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
});

describe("login page Google OAuth callback", () => {
  it("redirects legacy /login?code= callbacks to the hardened /login/oauth handler", async () => {
    mocks.publicEnv.USE_GOOGLE_OAUTH = true;

    let thrown: unknown;
    try {
      await load(makeEvent("http://localhost/login?code=oauth-code&state=abc"));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      status: 302,
      location: "/login/oauth?code=oauth-code&state=abc",
    });
    expect(mocks.googleAuth).not.toHaveBeenCalled();
    expect(mocks.auth.createSession).not.toHaveBeenCalled();
  });
});

describe("login page form actions", () => {
  it("redirects with 303 on a successful signIn result", async () => {
    vi.mocked(signIn).mockResolvedValueOnce({ success: true, redirectPath: "/dashboard" });

    let thrown: unknown;
    try {
      await actions.signIn?.({
        request: makeActionRequest({ email: "a@test.com", password: "pw" }),
      } as never);
    } catch (error) {
      thrown = error;
    }

    expect(signIn).toHaveBeenCalledWith({ email: "a@test.com", password: "pw" });
    expect(thrown).toMatchObject({ status: 303, location: "/dashboard" });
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

  it("returns a 400 failure envelope when an auth action returns no success flag", async () => {
    vi.mocked(signUp).mockResolvedValueOnce(undefined as never);

    const result = (await actions.signUp?.({
      request: makeActionRequest({ email: "new@test.com" }),
    } as never)) as { status: number; data: Record<string, unknown> };

    expect(result.status).toBe(400);
    expect(result.data).toMatchObject({ success: false, message: "Sign up failed" });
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

    let googleThrown: unknown;
    try {
      await actions.signInOAuth?.(makeEvent("http://localhost/login?invite_token=inv"));
    } catch (error) {
      googleThrown = error;
    }
    expect(generateGoogleAuthUrl).toHaveBeenCalledWith("inv", undefined);
    expect(googleThrown).toMatchObject({
      status: 303,
      location: "https://accounts.google.com/o/oauth2/auth",
    });

    let githubThrown: unknown;
    try {
      await actions.signInOAuthGithub?.(makeEvent("http://localhost/login?invite_token=inv"));
    } catch (error) {
      githubThrown = error;
    }
    expect(generateGithubAuthUrl).toHaveBeenCalledWith("inv", undefined);
    expect(githubThrown).toMatchObject({
      status: 303,
      location: "https://github.com/login/oauth/authorize",
    });
  });
});
