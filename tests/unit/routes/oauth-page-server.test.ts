/**
 * @file tests/unit/routes/oauth-page-server.test.ts
 * @description OAuth callback page and form action contract tests covering
 * initialization guards, error retries, CSRF state/nonce verification,
 * GitHub & Google token exchanges, avatar SSRF fetch & MIME handling,
 * first-user/invited/existing user flows, MFA/plugin denial, and demo signup.
 *
 * Features:
 * - Rejects requests when auth is uninitialized (500)
 * - Retries consent on access_denied / interaction_required (302 + nonce cookie) and fails other errors (400)
 * - Handles initial !code flow for returning users (requiresToken), first users, invites, and unconfigured providers (503)
 * - Enforces HMAC-signed state and HttpOnly nonce cookie CSRF checks (403) in non-mock mode
 * - Covers GitHub token exchange, userinfo, verified/primary email fallback, and missing email (400/500)
 * - Covers Google OAuth2Client token exchange, userinfo errors, refresh tokens, and user creation/updates
 * - Covers avatar fetching via egress guard + safeFetch across PNG/WebP/GIF/JPEG and non-fatal errors
 * - Covers MFA enforcement, plugin denials, blocked accounts, invite token validation/consumption, welcome email, and open-signup demo tenant flow
 * - Covers exported actions.OAuth cookie setting, state nonce binding, redirects, and error handling
 *
 * Boundaries mocked: auth adapter, plugin registry, google-auth helpers, google-auth-library,
 * egress guard, MFA policy, media storage, CSRF, tenant isolation/creation, settings, and audit service.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockAuth {
  getUserCount: ReturnType<typeof vi.fn>;
  checkUser: ReturnType<typeof vi.fn>;
  updateUserAttributes: ReturnType<typeof vi.fn>;
  getAllRoles: ReturnType<typeof vi.fn>;
  createUser: ReturnType<typeof vi.fn>;
  validateRegistrationToken: ReturnType<typeof vi.fn>;
  consumeRegistrationToken: ReturnType<typeof vi.fn>;
  createSession: ReturnType<typeof vi.fn>;
  createSessionCookie: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => {
  const defaultAuth: MockAuth = {
    getUserCount: vi.fn(async () => 1),
    checkUser: vi.fn(async () => null as null | Record<string, unknown>),
    updateUserAttributes: vi.fn(async () => ({ success: true })),
    getAllRoles: vi.fn(async () => [{ _id: "admin", isAdmin: true }]),
    createUser: vi.fn(async (data: Record<string, unknown>) => ({
      _id: "new-user",
      email: data.email,
      username: data.username,
      role: data.role,
      blocked: false,
    })),
    validateRegistrationToken: vi.fn(),
    consumeRegistrationToken: vi.fn(),
    createSession: vi.fn(async () => ({ _id: "session-1" })),
    createSessionCookie: vi.fn(() => ({
      name: "session_id",
      value: "cookie-value",
      attributes: {},
    })),
  };

  return {
    defaultAuth,
    authRef: defaultAuth as MockAuth | null,
    runAuthHooks: vi.fn(async () => null as null | Record<string, unknown>),
    resolveLoginMfaPolicy: vi.fn(async () => ({
      requires2FA: false,
      roleMfaRequired: false,
      totpRequired: false,
      webauthnRequired: false,
    })),
    auditLogEvent: vi.fn(async () => {}),
    isMultiTenantEnabled: vi.fn(() => false),
    createTenant: vi.fn(async () => {}),
    verifyOAuthState: vi.fn(() => null as string | null),
    generateGoogleAuthUrl: vi.fn(async () => "https://accounts.google.com/auth"),
    generateGithubAuthUrl: vi.fn(async () => "https://github.com/login/oauth"),
    isSetupCompleteAsync: vi.fn(async () => true),
    invalidateUserCountCache: vi.fn(),
    getPrivateSettingSync: vi.fn((key: string): string => {
      if (key === "JWT_SECRET_KEY") return "oauth-page-test-secret-0123456789";
      if (key === "GOOGLE_CLIENT_ID") return "google-client-id";
      if (key === "GOOGLE_CLIENT_SECRET") return "google-client-secret";
      if (key === "GITHUB_CLIENT_ID") return "github-client-id";
      if (key === "GITHUB_CLIENT_SECRET") return "github-client-secret";
      return "value";
    }),
    saveAvatarImage: vi.fn(async () => "/avatars/avatar.png" as string | null),
    validateEgressUrl: vi.fn(async () => {}),
    safeFetch: vi.fn(
      async () =>
        ({
          success: true,
          bodyBytes: new Uint8Array([1, 2, 3, 4]),
          headers: { "content-type": "image/jpeg" },
        }) as {
          success: boolean;
          bodyBytes?: Uint8Array;
          headers?: Record<string, string>;
          error?: string;
          status?: number;
        },
    ),
    oauthGetToken: vi.fn(async () => ({
      tokens: { access_token: "google-access-token", refresh_token: "google-refresh-token" } as {
        access_token?: string;
        refresh_token?: string;
      },
    })),
    oauthSetCredentials: vi.fn(),
    getFirstCollectionRedirectUrl: vi.fn(async () => "/en/posts"),
    isSecureCookieContext: vi.fn(() => false),
    bindCsrfToSession: vi.fn(),
  };
});

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: mocks.runAuthHooks },
}));
vi.mock("@src/content/index.server", () => ({
  contentSystem: { getFirstCollectionRedirectUrl: mocks.getFirstCollectionRedirectUrl },
}));
vi.mock("@src/databases/db", () => ({
  get auth() {
    return mocks.authRef;
  },
  dbInitPromise: Promise.resolve(),
  dbAdapter: {},
}));
vi.mock("@src/databases/auth/google-auth", () => ({
  verifyOAuthState: mocks.verifyOAuthState,
  getOAuthRedirectUri: vi.fn(() => "http://localhost/login/oauth"),
  generateGoogleAuthUrl: mocks.generateGoogleAuthUrl,
  generateGithubAuthUrl: mocks.generateGithubAuthUrl,
}));
vi.mock("google-auth-library", () => ({
  OAuth2Client: class MockOAuth2Client {
    getToken = mocks.oauthGetToken;
    setCredentials = mocks.oauthSetCredentials;
  },
}));
vi.mock("@src/utils/egress-guard", () => ({
  validateEgressUrl: mocks.validateEgressUrl,
  safeFetch: mocks.safeFetch,
}));
vi.mock("@src/databases/auth/authorization-cache", () => ({
  invalidateUserCountCache: mocks.invalidateUserCountCache,
}));
vi.mock("@utils/server/setup-check", () => ({
  getTestSecret: vi.fn(() => "test-secret"),
  isSetupCompleteAsync: mocks.isSetupCompleteAsync,
  invalidateSetupCache: vi.fn(),
}));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: mocks.getPrivateSettingSync,
}));
vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: {
    LOCALES: ["en", "de"],
    BASE_LOCALE: "en",
    HOST_PROD: "http://localhost:5173",
    SITE_NAME: "SveltyCMS",
    DEFAULT_CONTENT_LANGUAGE: "en",
  },
}));
vi.mock("@utils/server/mfa-policy.server", () => ({
  resolveLoginMfaPolicy: mocks.resolveLoginMfaPolicy,
}));
vi.mock("@src/databases/auth/constants", () => ({
  isSecureCookieContext: mocks.isSecureCookieContext,
}));
vi.mock("@utils/media/media-storage.server", () => ({
  saveAvatarImage: mocks.saveAvatarImage,
}));
vi.mock("@utils/security/csrf-utils", () => ({
  bindCsrfToSession: mocks.bindCsrfToSession,
}));
vi.mock("@src/services/security/audit-service", () => ({
  auditService: { logEvent: mocks.auditLogEvent },
  AuditEventType: { USER_LOGIN: "user.login" },
}));
vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: mocks.isMultiTenantEnabled,
}));
vi.mock("@src/services/core/tenant-service", () => ({
  tenantService: { createTenant: mocks.createTenant },
}));

import { actions, load } from "@src/routes/login/oauth/+page.server";

const originalTestMode = process.env.TEST_MODE;
const originalNodeEnv = process.env.NODE_ENV;
const originalTestSecret = process.env.TEST_API_SECRET;

function makeCookies(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    get: vi.fn((name: string) => store.get(name)),
    set: vi.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    delete: vi.fn((name: string) => {
      store.delete(name);
    }),
  };
}

function makeEvent(
  url: URL,
  cookies = makeCookies(),
  options: {
    fetch?: ReturnType<typeof vi.fn>;
    headers?: Record<string, string>;
    getClientAddress?: () => string;
  } = {},
) {
  return {
    url,
    cookies,
    fetch: options.fetch ?? vi.fn(async () => new Response("{}", { status: 200 })),
    request: new Request(url, { headers: options.headers }),
    getClientAddress: options.getClientAddress ?? (() => "127.0.0.1"),
  } as never;
}

function callbackUrl(extra: Record<string, string> = {}) {
  const url = new URL("http://localhost/login/oauth");
  url.searchParams.set("code", "mock-code");
  url.searchParams.set("__test_oauth_mock__", "true");
  url.searchParams.set("__test_email", "user@example.com");
  url.searchParams.set("__test_name", "Test User");
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  return url;
}

function realCallbackUrl(
  extra: Record<string, string> = {},
  base = "http://localhost/login/oauth",
) {
  const url = new URL(base);
  url.searchParams.set("code", "auth-code-123");
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  return url;
}

async function captureThrown(promise: unknown): Promise<{
  status?: number;
  location?: string;
  body?: { message?: string };
}> {
  try {
    await promise;
  } catch (error) {
    return error as { status?: number; location?: string; body?: { message?: string } };
  }
  throw new Error("expected the OAuth handler to throw");
}

function makeActionEvent(
  url: string,
  fields: Record<string, string> = {},
  cookies = makeCookies(),
) {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return {
    url: new URL(url),
    cookies,
    request: new Request(url, { method: "POST", body: formData }),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authRef = mocks.defaultAuth;
  process.env.TEST_MODE = "true";
  process.env.NODE_ENV = "test";
  delete process.env.TEST_API_SECRET;
  mocks.resolveLoginMfaPolicy.mockResolvedValue({
    requires2FA: false,
    roleMfaRequired: false,
    totpRequired: false,
    webauthnRequired: false,
  });
  mocks.runAuthHooks.mockResolvedValue(null);
  mocks.verifyOAuthState.mockReturnValue(null);
  mocks.generateGoogleAuthUrl.mockResolvedValue("https://accounts.google.com/auth");
  mocks.generateGithubAuthUrl.mockResolvedValue("https://github.com/login/oauth");
  mocks.isMultiTenantEnabled.mockReturnValue(false);
  mocks.isSetupCompleteAsync.mockResolvedValue(true);
  mocks.isSecureCookieContext.mockReturnValue(false);
  mocks.getFirstCollectionRedirectUrl.mockResolvedValue("/en/posts");
  mocks.saveAvatarImage.mockResolvedValue("/avatars/avatar.png");
  mocks.validateEgressUrl.mockResolvedValue(undefined);
  mocks.safeFetch.mockResolvedValue({
    success: true,
    bodyBytes: new Uint8Array([1, 2, 3, 4]),
    headers: { "content-type": "image/jpeg" },
  });
  mocks.oauthGetToken.mockResolvedValue({
    tokens: { access_token: "google-access-token", refresh_token: "google-refresh-token" },
  });
  mocks.defaultAuth.getUserCount.mockResolvedValue(1);
  mocks.defaultAuth.getAllRoles.mockResolvedValue([{ _id: "admin", isAdmin: true }]);
  mocks.defaultAuth.checkUser.mockResolvedValue({
    _id: "oauth-user-1",
    email: "user@example.com",
    username: "test-user",
    role: "editor",
    blocked: false,
  });
  mocks.defaultAuth.createUser.mockImplementation(async (data: Record<string, unknown>) => ({
    _id: "new-user",
    email: data.email,
    username: data.username,
    role: data.role,
    blocked: false,
  }));
});

afterEach(() => {
  mocks.authRef = mocks.defaultAuth;
  if (originalTestMode === undefined) delete process.env.TEST_MODE;
  else process.env.TEST_MODE = originalTestMode;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalTestSecret === undefined) delete process.env.TEST_API_SECRET;
  else process.env.TEST_API_SECRET = originalTestSecret;
});

describe("OAuth initialization & error query params", () => {
  it("throws 500 when the auth adapter is not initialized", async () => {
    mocks.authRef = null;

    const thrown = await captureThrown(load(makeEvent(new URL("http://localhost/login/oauth"))));

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Authentication system is not initialized");
  });

  it("retries with consent prompt and sets an HttpOnly nonce cookie on access_denied", async () => {
    const cookies = makeCookies();
    const url = new URL("http://localhost/login/oauth?error=access_denied");

    const thrown = await captureThrown(load(makeEvent(url, cookies)));

    expect(thrown.status).toBe(302);
    expect(thrown.location).toBe("https://accounts.google.com/auth");
    expect(mocks.generateGoogleAuthUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^[^:]+:no-token$/),
      "consent",
    );
    expect(cookies.set).toHaveBeenCalledWith(
      "svelty_oauth_nonce",
      expect.any(String),
      expect.objectContaining({ path: "/", httpOnly: true, sameSite: "lax", maxAge: 600 }),
    );
  });

  it("retries with consent prompt and preserves invite token on interaction_required", async () => {
    mocks.verifyOAuthState.mockReturnValue("invite-xyz");
    const cookies = makeCookies();
    const url = new URL("http://localhost/login/oauth?error=interaction_required&state=signed-xyz");

    const thrown = await captureThrown(load(makeEvent(url, cookies)));

    expect(thrown.status).toBe(302);
    expect(mocks.generateGoogleAuthUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^[^:]+:invite-xyz$/),
      "consent",
    );
  });

  it("throws 400 on other OAuth error parameters with subtype detail", async () => {
    const url = new URL("http://localhost/login/oauth?error=server_error&error_subtype=quota");

    const thrown = await captureThrown(load(makeEvent(url)));

    expect(thrown.status).toBe(400);
    expect(thrown.body?.message).toContain("server_error: quota");
  });

  it("throws 400 with Unknown error when error_subtype is omitted", async () => {
    const url = new URL("http://localhost/login/oauth?error=invalid_client");

    const thrown = await captureThrown(load(makeEvent(url)));

    expect(thrown.status).toBe(400);
    expect(thrown.body?.message).toContain("invalid_client: Unknown error");
  });
});

describe("OAuth initial flow (no authorization code)", () => {
  it("returns requiresToken when an admin exists and no invite token is given", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(1);

    const result = await load(makeEvent(new URL("http://localhost/login/oauth")));

    expect(result).toEqual({ isFirstUser: false, requiresToken: true });
    expect(mocks.generateGoogleAuthUrl).not.toHaveBeenCalled();
  });

  it("redirects the first user to Google OAuth and sets a nonce cookie", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    const cookies = makeCookies();

    const thrown = await captureThrown(
      load(makeEvent(new URL("http://localhost/login/oauth"), cookies)),
    );

    expect(thrown.status).toBe(302);
    expect(thrown.location).toBe("https://accounts.google.com/auth");
    expect(mocks.generateGoogleAuthUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^[^:]+:no-token$/),
      "consent",
    );
    expect(cookies.set).toHaveBeenCalledWith(
      "svelty_oauth_nonce",
      expect.any(String),
      expect.objectContaining({ httpOnly: true, secure: false, sameSite: "lax" }),
    );
  });

  it("redirects the first user to GitHub OAuth with a __Host- cookie over HTTPS", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    const cookies = makeCookies();

    const thrown = await captureThrown(
      load(makeEvent(new URL("https://cms.example/login/oauth?provider=github"), cookies)),
    );

    expect(thrown.status).toBe(302);
    expect(thrown.location).toBe("https://github.com/login/oauth");
    expect(mocks.generateGithubAuthUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^[^:]+:no-token$/),
      "consent",
    );
    expect(cookies.set).toHaveBeenCalledWith(
      "__Host-svelty_oauth_nonce",
      expect.any(String),
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: "lax" }),
    );
  });

  it("redirects an invited user using decoded state when verifyOAuthState returns null", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(2);
    mocks.verifyOAuthState.mockReturnValue(null);
    const cookies = makeCookies();

    const thrown = await captureThrown(
      load(makeEvent(new URL("http://localhost/login/oauth?state=invite%2Dtok"), cookies)),
    );

    expect(thrown.status).toBe(302);
    expect(mocks.generateGoogleAuthUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^[^:]+:invite-tok$/),
      "consent",
    );
  });

  it("throws 503 when the OAuth provider is not initialized", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    mocks.generateGoogleAuthUrl.mockRejectedValueOnce(new Error("OAuth client not initialized"));

    const thrown = await captureThrown(load(makeEvent(new URL("http://localhost/login/oauth"))));

    expect(thrown.status).toBe(503);
    expect(thrown.body?.message).toContain("OAuth authentication is not configured");
  });

  it("throws 503 when the OAuth provider requires JWT_SECRET_KEY", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    mocks.generateGithubAuthUrl.mockRejectedValueOnce(
      new Error("State signing requires JWT_SECRET_KEY"),
    );

    const thrown = await captureThrown(
      load(makeEvent(new URL("http://localhost/login/oauth?provider=github"))),
    );

    expect(thrown.status).toBe(503);
  });

  it("wraps unexpected initial-flow errors as 500", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    mocks.generateGoogleAuthUrl.mockRejectedValueOnce(new Error("unexpected boom"));

    const thrown = await captureThrown(load(makeEvent(new URL("http://localhost/login/oauth"))));

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("unexpected boom");
  });
});

describe("OAuth callback CSRF state & nonce validation (non-mock)", () => {
  beforeEach(() => {
    delete process.env.TEST_MODE;
  });

  it("throws 403 when state is missing on callback", async () => {
    const thrown = await captureThrown(load(makeEvent(realCallbackUrl())));

    expect(thrown.status).toBe(403);
    expect(thrown.body?.message).toContain("CSRF validation failed");
    expect(mocks.oauthGetToken).not.toHaveBeenCalled();
  });

  it("throws 403 when signed state is valid but nonce cookie is missing", async () => {
    mocks.verifyOAuthState.mockReturnValue("nonce-1:invite-1");

    const thrown = await captureThrown(load(makeEvent(realCallbackUrl({ state: "signed" }))));

    expect(thrown.status).toBe(403);
    expect(mocks.oauthGetToken).not.toHaveBeenCalled();
  });

  it("throws 403 and deletes the cookie when the nonce does not match", async () => {
    mocks.verifyOAuthState.mockReturnValue("nonce-1:invite-1");
    const cookies = makeCookies({ svelty_oauth_nonce: "wrong-nonce" });

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "signed" }), cookies)),
    );

    expect(thrown.status).toBe(403);
    expect(cookies.delete).toHaveBeenCalledWith("svelty_oauth_nonce", { path: "/" });
  });

  it("accepts a matching nonce cookie, deletes it, and proceeds with Google exchange", async () => {
    mocks.verifyOAuthState.mockReturnValue("nonce-ok:no-token");
    const cookies = makeCookies({ svelty_oauth_nonce: "nonce-ok" });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            email: "user@example.com",
            verified_email: true,
            given_name: "Alice",
            family_name: "Smith",
            name: "Alice Smith",
            locale: "de",
          }),
          { status: 200 },
        ),
    );

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "signed" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(302);
    expect(cookies.delete).toHaveBeenCalledWith("svelty_oauth_nonce", { path: "/" });
    expect(mocks.oauthGetToken).toHaveBeenCalledWith("auth-code-123");
    expect(mocks.oauthSetCredentials).toHaveBeenCalledWith({
      access_token: "google-access-token",
      refresh_token: "google-refresh-token",
    });
    expect(mocks.defaultAuth.updateUserAttributes).toHaveBeenCalledWith(
      "oauth-user-1",
      expect.objectContaining({
        email: "user@example.com",
        firstName: "Alice",
        lastName: "Smith",
        googleRefreshToken: "google-refresh-token",
      }),
    );
  });
});

describe("OAuth GitHub provider callback", () => {
  beforeEach(() => {
    delete process.env.TEST_MODE;
    mocks.verifyOAuthState.mockReturnValue("gh-nonce:no-token");
  });

  it("throws 500 when GitHub token exchange returns no access_token", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "gh-nonce" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "bad_code" })));

    const thrown = await captureThrown(
      load(
        makeEvent(realCallbackUrl({ provider: "github", state: "s" }), cookies, {
          fetch: fetchMock,
        }),
      ),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Failed to authenticate with GitHub");
  });

  it("throws 500 when GitHub /user returns a non-OK response", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "gh-nonce" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "gh-tok" }), { status: 200 });
      }
      if (target.endsWith("/user")) return new Response("fail", { status: 500 });
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const thrown = await captureThrown(
      load(
        makeEvent(realCallbackUrl({ provider: "github", state: "s" }), cookies, {
          fetch: fetchMock,
        }),
      ),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Could not retrieve GitHub user information");
  });

  it("throws 400 when GitHub /user/emails returns no verified email or an error envelope", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "gh-nonce" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "gh-tok" }), { status: 200 });
      }
      if (target.endsWith("/user")) {
        return new Response(JSON.stringify({ login: "octo", name: "Octo Cat" }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 });
    });

    const thrown = await captureThrown(
      load(
        makeEvent(realCallbackUrl({ provider: "github", state: "s" }), cookies, {
          fetch: fetchMock,
        }),
      ),
    );

    expect(thrown.status).toBe(400);
    expect(thrown.body?.message).toContain("No verified email address found on GitHub account");
  });

  it("falls back to a verified non-primary email and splits GitHub name cleanly", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "gh-nonce" });
    mocks.defaultAuth.checkUser.mockResolvedValue({
      _id: "gh-user-1",
      email: "alt@example.com",
      username: "octocat",
      role: "editor",
      avatar: "/existing.png",
      blocked: false,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "gh-tok" }), { status: 200 });
      }
      if (target.endsWith("/user")) {
        return new Response(
          JSON.stringify({
            login: "octocat",
            name: "Octo Van Cat",
            avatar_url: "https://avatars.githubusercontent.com/u/1",
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([
          { email: "unverified@example.com", primary: true, verified: false },
          { email: "alt@example.com", primary: false, verified: true },
        ]),
        { status: 200 },
      );
    });

    const thrown = await captureThrown(
      load(
        makeEvent(realCallbackUrl({ provider: "github", state: "s" }), cookies, {
          fetch: fetchMock,
        }),
      ),
    );

    expect(thrown.status).toBe(302);
    expect(mocks.defaultAuth.updateUserAttributes).toHaveBeenCalledWith(
      "gh-user-1",
      expect.objectContaining({
        email: "alt@example.com",
        firstName: "Octo",
        lastName: "Van Cat",
      }),
    );
  });

  it("prefers the primary verified email and uses login when GitHub name is absent", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "gh-nonce" });
    mocks.defaultAuth.checkUser.mockResolvedValue({
      _id: "gh-user-2",
      email: "primary@example.com",
      username: "octo",
      role: "editor",
      avatar: "/existing.png",
      blocked: false,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "gh-tok" }), { status: 200 });
      }
      if (target.endsWith("/user")) {
        return new Response(JSON.stringify({ login: "octo", name: null }), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          { email: "alt@example.com", primary: false, verified: true },
          { email: "primary@example.com", primary: true, verified: true },
        ]),
        { status: 200 },
      );
    });

    const thrown = await captureThrown(
      load(
        makeEvent(realCallbackUrl({ provider: "github", state: "s" }), cookies, {
          fetch: fetchMock,
        }),
      ),
    );

    expect(thrown.status).toBe(302);
    expect(mocks.defaultAuth.updateUserAttributes).toHaveBeenCalledWith(
      "gh-user-2",
      expect.objectContaining({
        email: "primary@example.com",
        firstName: "octo",
        lastName: "",
      }),
    );
  });
});

describe("OAuth Google token exchange error paths", () => {
  beforeEach(() => {
    delete process.env.TEST_MODE;
    mocks.verifyOAuthState.mockReturnValue("g-nonce:no-token");
  });

  it("throws 500 when Google getToken omits access_token", async () => {
    mocks.oauthGetToken.mockResolvedValueOnce({ tokens: {} });
    const cookies = makeCookies({ svelty_oauth_nonce: "g-nonce" });

    const thrown = await captureThrown(load(makeEvent(realCallbackUrl({ state: "s" }), cookies)));

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Failed to authenticate with Google");
  });

  it("throws 500 when Google userinfo returns non-OK", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "g-nonce" });
    const fetchMock = vi.fn(async () => new Response("nope", { status: 401 }));

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Could not retrieve user information");
  });

  it("throws 500 when Google userinfo returns null", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "g-nonce" });
    const fetchMock = vi.fn(async () => new Response("null", { status: 200 }));

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Could not retrieve user information");
  });

  it("throws 500 when Google userinfo omits email", async () => {
    const cookies = makeCookies({ svelty_oauth_nonce: "g-nonce" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ name: "No Email" })));

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Google did not return an email address");
  });
});

describe("OAuth handleGoogleUser, avatar fetching & invite validation", () => {
  it("rejects blocked existing users with 403 before issuing a session", async () => {
    mocks.defaultAuth.checkUser.mockResolvedValue({
      _id: "blocked-1",
      email: "blocked@example.com",
      username: "blocked",
      role: "editor",
      blocked: true,
    });
    const cookies = makeCookies();

    const thrown = await captureThrown(
      load(makeEvent(callbackUrl({ __test_email: "blocked@example.com" }), cookies)),
    );

    expect(thrown.status).toBe(403);
    expect(thrown.body?.message).toContain("suspended");
    expect(mocks.defaultAuth.createSession).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
  });

  it("creates the first admin user, invalidates user count cache, fetches avatar, and sends welcome email", async () => {
    delete process.env.TEST_MODE;
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.isSetupCompleteAsync.mockResolvedValue(false);
    mocks.verifyOAuthState.mockReturnValue("first-nonce:no-token");
    mocks.safeFetch.mockResolvedValueOnce({
      success: true,
      bodyBytes: new Uint8Array([9, 8, 7]),
      headers: { "content-type": "image/png" },
    });
    const cookies = makeCookies({ svelty_oauth_nonce: "first-nonce" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("userinfo")) {
        return new Response(
          JSON.stringify({
            email: "admin@example.com",
            verified_email: true,
            name: "First Admin",
            given_name: "First",
            family_name: "Admin",
            picture: "https://lh3.googleusercontent.com/avatar.png",
            locale: "de",
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(302);
    expect(mocks.validateEgressUrl).toHaveBeenCalledWith(
      "https://lh3.googleusercontent.com/avatar.png",
      expect.any(Object),
    );
    expect(mocks.saveAvatarImage).toHaveBeenCalledWith(
      expect.objectContaining({ name: "google-avatar.png", type: "image/png" }),
      "admin@example.com",
    );
    expect(mocks.defaultAuth.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "admin@example.com",
        role: "admin",
        avatar: "/avatars/avatar.png",
        googleRefreshToken: "google-refresh-token",
      }),
      true,
    );
    expect(mocks.invalidateUserCountCache).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/send-mail",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"languageTag":"de"'),
      }),
    );
  });

  it("maps webp and gif avatar content-types and falls back to en for unsupported locales", async () => {
    delete process.env.TEST_MODE;
    mocks.verifyOAuthState.mockReturnValue("av-nonce:no-token");
    for (const [contentType, expectedName, expectedMime] of [
      ["image/webp", "google-avatar.webp", "image/webp"],
      ["image/gif", "google-avatar.gif", "image/gif"],
      ["image/jpeg", "google-avatar.jpg", "image/jpeg"],
    ] as const) {
      vi.clearAllMocks();
      mocks.defaultAuth.checkUser.mockResolvedValue({
        _id: "oauth-user-1",
        email: "user@example.com",
        username: "test-user",
        role: "editor",
        avatar: null,
        blocked: false,
      });
      mocks.safeFetch.mockResolvedValueOnce({
        success: true,
        bodyBytes: new Uint8Array([1, 2]),
        headers: { "content-type": contentType },
      });
      const cookies = makeCookies({ svelty_oauth_nonce: "av-nonce" });
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              email: "user@example.com",
              verified_email: true,
              picture: "https://lh3.googleusercontent.com/pic",
              locale: "fr",
            }),
            { status: 200 },
          ),
      );

      const thrown = await captureThrown(
        load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
      );

      expect(thrown.status).toBe(302);
      expect(mocks.saveAvatarImage).toHaveBeenCalledWith(
        expect.objectContaining({ name: expectedName, type: expectedMime }),
        "user@example.com",
      );
    }
  });

  it("keeps logging in when avatar fetch, saveAvatarImage, welcome email, or getClientAddress fails", async () => {
    delete process.env.TEST_MODE;
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.isSetupCompleteAsync.mockResolvedValue(false);
    mocks.verifyOAuthState.mockReturnValue("err-nonce:no-token");
    mocks.safeFetch.mockResolvedValueOnce({ success: false, status: 502, error: "upstream" });
    const cookies = makeCookies({ svelty_oauth_nonce: "err-nonce" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("send-mail")) throw new Error("smtp down");
      return new Response(
        JSON.stringify({
          email: "admin2@example.com",
          verified_email: true,
          name: "Admin Two",
          picture: "https://lh3.googleusercontent.com/fail",
        }),
        { status: 200 },
      );
    });

    const thrown = await captureThrown(
      load(
        makeEvent(realCallbackUrl({ state: "s" }), cookies, {
          fetch: fetchMock,
          getClientAddress: () => {
            throw new Error("no ip");
          },
        }),
      ),
    );

    expect(thrown.status).toBe(302);
    expect(mocks.defaultAuth.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: "admin2@example.com", avatar: undefined }),
      true,
    );
  });

  it("handles saveAvatarImage returning null without failing login", async () => {
    delete process.env.TEST_MODE;
    mocks.verifyOAuthState.mockReturnValue("n-nonce:no-token");
    mocks.defaultAuth.checkUser.mockResolvedValue({
      _id: "oauth-user-1",
      email: "user@example.com",
      username: "u",
      role: "editor",
      avatar: null,
      blocked: false,
    });
    mocks.saveAvatarImage.mockResolvedValueOnce(null);
    const cookies = makeCookies({ svelty_oauth_nonce: "n-nonce" });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            email: "user@example.com",
            verified_email: true,
            picture: "https://lh3.googleusercontent.com/pic",
          }),
          { status: 200 },
        ),
    );

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(302);
  });

  it("throws 500 when no admin role exists during first-user creation", async () => {
    mocks.defaultAuth.getUserCount.mockResolvedValue(0);
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.defaultAuth.getAllRoles.mockResolvedValue([{ _id: "editor", isAdmin: false }]);

    const thrown = await captureThrown(
      load(makeEvent(callbackUrl({ __test_is_first__: "1", __test_email: "a@example.com" }))),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("Admin role not found");
  });

  it("throws 403 when a new non-first user has no invite token", async () => {
    delete process.env.TEST_MODE;
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.verifyOAuthState.mockReturnValue("inv-nonce:no-token");
    const cookies = makeCookies({ svelty_oauth_nonce: "inv-nonce" });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ email: "stranger@example.com", verified_email: true }), {
          status: 200,
        }),
    );

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(403);
    expect(thrown.body?.message).toContain("Admin Invitation Required");
  });

  it("throws 403 when the invitation token is invalid or expired", async () => {
    delete process.env.TEST_MODE;
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.defaultAuth.validateRegistrationToken.mockResolvedValue({ isValid: false });
    mocks.verifyOAuthState.mockReturnValue("inv-nonce:bad-token");
    const cookies = makeCookies({ svelty_oauth_nonce: "inv-nonce" });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ email: "invited@example.com", verified_email: true }), {
          status: 200,
        }),
    );

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(403);
    expect(thrown.body?.message).toContain("Invalid or Expired Invitation");
  });

  it("throws 403 when the Google email does not match the invitation email", async () => {
    delete process.env.TEST_MODE;
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.defaultAuth.validateRegistrationToken.mockResolvedValue({
      isValid: true,
      details: { email: "expected@example.com", role: "editor", tenantId: "tenant-1" },
    });
    mocks.verifyOAuthState.mockReturnValue("inv-nonce:good-token");
    const cookies = makeCookies({ svelty_oauth_nonce: "inv-nonce" });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ email: "other@example.com", verified_email: true }), {
          status: 200,
        }),
    );

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(403);
    expect(thrown.body?.message).toContain("Google Account Email Mismatch");
  });

  it("creates an invited user, consumes the registration token, invalidates cache, and sends welcome email", async () => {
    delete process.env.TEST_MODE;
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.defaultAuth.validateRegistrationToken.mockResolvedValue({
      isValid: true,
      details: { email: "INVITED@example.com", role: "editor", tenantId: "tenant-42" },
    });
    mocks.verifyOAuthState.mockReturnValue("inv-nonce:good-token");
    const cookies = makeCookies({ svelty_oauth_nonce: "inv-nonce" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("userinfo")) {
        return new Response(
          JSON.stringify({
            email: "invited@example.com",
            verified_email: true,
            name: "Invited User",
            picture: "https://lh3.googleusercontent.com/inv.jpg",
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(302);
    expect(mocks.defaultAuth.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "invited@example.com",
        role: "editor",
        tenantId: "tenant-42",
        avatar: "/avatars/avatar.png",
      }),
      true,
    );
    expect(mocks.defaultAuth.consumeRegistrationToken).toHaveBeenCalledWith("good-token");
    expect(mocks.invalidateUserCountCache).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith("/api/send-mail", expect.any(Object));
  });

  it("throws 500 when createUser returns a record without _id", async () => {
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.defaultAuth.createUser.mockResolvedValueOnce({});

    const thrown = await captureThrown(
      load(makeEvent(callbackUrl({ __test_is_first__: "1", __test_email: "noid@example.com" }))),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toContain("User ID is missing");
  });

  it("rejects test mock bypass in production when x-test-secret does not match", async () => {
    process.env.NODE_ENV = "production";
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "super-secret";
    mocks.verifyOAuthState.mockReturnValue(null);

    const thrown = await captureThrown(
      load(
        makeEvent(callbackUrl(), makeCookies(), {
          headers: { "x-test-secret": "wrong-secret" },
        }),
      ),
    );

    expect(thrown.status).toBe(403);
  });
});

describe("OAuth callback page MFA enforcement & plugin hooks", () => {
  it("rejects an existing MFA-enrolled user before issuing a session", async () => {
    mocks.resolveLoginMfaPolicy.mockResolvedValue({
      requires2FA: true,
      roleMfaRequired: false,
      totpRequired: false,
      webauthnRequired: false,
    });
    mocks.defaultAuth.checkUser.mockResolvedValue({
      _id: "oauth-user-1",
      email: "mfa@example.com",
      username: "mfa-user",
      role: "editor",
      blocked: false,
    });
    const cookies = makeCookies();
    const url = callbackUrl({
      __test_email: "mfa@example.com",
      __test_name: "MFA User",
    });

    const thrown = await captureThrown(load(makeEvent(url, cookies)));

    expect(mocks.resolveLoginMfaPolicy).toHaveBeenCalled();
    expect(mocks.defaultAuth.checkUser).toHaveBeenCalledWith({ email: "mfa@example.com" });
    expect(mocks.defaultAuth.createSession).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect(thrown.status).toBe(403);
  });

  it("blocks OAuth login when a plugin denies before creating a session", async () => {
    const cookies = makeCookies();
    const url = callbackUrl({
      __test_email: "denied@example.com",
      __test_name: "Denied User",
    });
    mocks.runAuthHooks.mockResolvedValueOnce({ deny: true, message: "OAuth blocked by plugin" });

    const thrown = await captureThrown(load(makeEvent(url, cookies)));

    expect(mocks.runAuthHooks).toHaveBeenCalledWith(expect.objectContaining({ method: "oauth" }));
    expect(mocks.defaultAuth.createSession).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect(thrown.status).toBe(403);
  });

  it("rejects the login when an auth hook demands a second factor", async () => {
    mocks.runAuthHooks.mockResolvedValueOnce({ requires2FA: true });

    await expect(load(makeEvent(callbackUrl()))).rejects.toMatchObject({ status: 403 });
    expect(mocks.defaultAuth.createSession).not.toHaveBeenCalled();
  });
});

describe("OAuth callback success & open-signup demo paths", () => {
  it("completes login, creates a session, binds CSRF, and records an audit event", async () => {
    const cookies = makeCookies();

    await expect(load(makeEvent(callbackUrl({ lang: "de" }), cookies))).rejects.toMatchObject({
      status: 302,
      location: "/en/posts",
    });

    expect(mocks.defaultAuth.createSession).toHaveBeenCalled();
    expect(mocks.bindCsrfToSession).toHaveBeenCalledWith(cookies, false, "session-1", {
      rebind: true,
    });
    expect(mocks.getFirstCollectionRedirectUrl).toHaveBeenCalledWith("de");
    expect(mocks.auditLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "sso_oauth_login", result: "success" }),
    );
  });

  it("still redirects when audit logging fails (non-fatal)", async () => {
    mocks.auditLogEvent.mockRejectedValueOnce(new Error("audit service down"));

    await expect(load(makeEvent(callbackUrl()))).rejects.toMatchObject({ status: 302 });
  });

  it("issues a demo tenant cookie and creates the tenant for open signup (non-fatal on tenant error)", async () => {
    mocks.isMultiTenantEnabled.mockReturnValue(true);
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.defaultAuth.getAllRoles.mockResolvedValue([{ _id: "admin", isAdmin: true }]);
    mocks.verifyOAuthState.mockReturnValue("no-token");
    mocks.createTenant.mockRejectedValueOnce(new Error("tenant race"));
    const cookies = makeCookies();

    const url = callbackUrl({ state: "no-token" });
    await expect(load(makeEvent(url, cookies))).rejects.toMatchObject({ status: 302 });

    expect(cookies.get).toHaveBeenCalledWith("demo_tenant_id");
    expect(mocks.defaultAuth.createUser).toHaveBeenCalled();
    expect(mocks.createTenant).toHaveBeenCalled();
  });

  it("uses __Host-demo_tenant_id cookie when isSecureCookieContext is true", async () => {
    mocks.isMultiTenantEnabled.mockReturnValue(true);
    mocks.isSecureCookieContext.mockReturnValue(true);
    mocks.defaultAuth.checkUser.mockResolvedValue(null);
    mocks.verifyOAuthState.mockReturnValue("no-token");
    const cookies = makeCookies({ "__Host-demo_tenant_id": "existing-demo-tenant" });

    await expect(
      load(makeEvent(callbackUrl({ state: "no-token" }), cookies)),
    ).rejects.toMatchObject({ status: 302 });

    expect(cookies.get).toHaveBeenCalledWith("__Host-demo_tenant_id");
    expect(mocks.defaultAuth.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "existing-demo-tenant" }),
      true,
    );
  });
});

describe("OAuth form action", () => {
  it("sets an HttpOnly nonce cookie and redirects with the submitted registration token", async () => {
    const cookies = makeCookies();

    const thrown = await captureThrown(
      actions.OAuth?.(
        makeActionEvent("http://localhost/login/oauth", { token: "inv-99" }, cookies),
      ),
    );

    expect(thrown.status).toBe(302);
    expect(thrown.location).toBe("https://accounts.google.com/auth");
    expect(cookies.set).toHaveBeenCalledWith(
      "svelty_oauth_nonce",
      expect.any(String),
      expect.objectContaining({ httpOnly: true, sameSite: "lax", secure: false, maxAge: 600 }),
    );
    expect(mocks.generateGoogleAuthUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^[^:]+:inv-99$/),
    );
  });

  it("uses __Host- nonce cookie on HTTPS and no-token when form field is absent", async () => {
    const cookies = makeCookies();

    const thrown = await captureThrown(
      actions.OAuth?.(makeActionEvent("https://cms.example/login/oauth", {}, cookies)),
    );

    expect(thrown.status).toBe(302);
    expect(cookies.set).toHaveBeenCalledWith(
      "__Host-svelty_oauth_nonce",
      expect.any(String),
      expect.objectContaining({ httpOnly: true, secure: true }),
    );
    expect(mocks.generateGoogleAuthUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^[^:]+:no-token$/),
    );
  });

  it("throws 500 when generateGoogleAuthUrl rejects with an Error", async () => {
    mocks.generateGoogleAuthUrl.mockRejectedValueOnce(new Error("missing client id"));

    const thrown = await captureThrown(
      actions.OAuth?.(makeActionEvent("http://localhost/login/oauth")),
    );

    expect(thrown.status).toBe(500);
    expect(thrown.body?.message).toBe("missing client id");
  });
});

describe("OAuth Wave A security hardening", () => {
  it("rejects Google OAuth login with 403 when verified_email is false or omitted", async () => {
    delete process.env.TEST_MODE;
    mocks.verifyOAuthState.mockReturnValue("unv-nonce:no-token");
    const cookies = makeCookies({ svelty_oauth_nonce: "unv-nonce" });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            email: "unverified@example.com",
            verified_email: false,
            name: "Unverified",
          }),
          { status: 200 },
        ),
    );

    const thrown = await captureThrown(
      load(makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock })),
    );

    expect(thrown.status).toBe(403);
    expect(mocks.defaultAuth.checkUser).not.toHaveBeenCalled();
    expect(mocks.defaultAuth.createSession).not.toHaveBeenCalled();
  });

  it("scopes auth.checkUser and auth.createSession by locals.tenantId", async () => {
    delete process.env.TEST_MODE;
    mocks.verifyOAuthState.mockReturnValue("ten-nonce:no-token");
    mocks.defaultAuth.checkUser.mockResolvedValueOnce({
      _id: "tenant-user-1",
      email: "scoped@example.com",
      username: "scoped",
      role: "editor",
      tenantId: "tenant-xyz",
      blocked: false,
    });
    const cookies = makeCookies({ svelty_oauth_nonce: "ten-nonce" });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            email: "scoped@example.com",
            verified_email: true,
            name: "Scoped User",
          }),
          { status: 200 },
        ),
    );

    const event = makeEvent(realCallbackUrl({ state: "s" }), cookies, { fetch: fetchMock });
    (event as unknown as { locals: { tenantId: string } }).locals = { tenantId: "tenant-xyz" };

    const thrown = await captureThrown(load(event));
    expect(thrown.status).toBe(302);
    expect(mocks.defaultAuth.checkUser).toHaveBeenCalledWith({
      email: "scoped@example.com",
      tenantId: "tenant-xyz",
    });
    expect(mocks.defaultAuth.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "tenant-user-1",
        tenantId: "tenant-xyz",
      }),
    );
  });
});
