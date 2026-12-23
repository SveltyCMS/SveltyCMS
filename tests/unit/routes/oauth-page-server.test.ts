/**
 * @file tests/unit/routes/oauth-page-server.test.ts
 * @description OAuth callback page rejects an existing MFA-required user
 * before creating a session or setting a session cookie.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: {
    getUserCount: vi.fn(async () => 1),
    checkUser: vi.fn(async () => ({
      _id: "oauth-user-1",
      email: "mfa@example.com",
      username: "mfa-user",
      role: "editor",
      blocked: false,
    })),
    updateUserAttributes: vi.fn(async () => ({ success: true })),
    getAllRoles: vi.fn(async () => []),
    createUser: vi.fn(),
    validateRegistrationToken: vi.fn(),
    consumeRegistrationToken: vi.fn(),
    createSession: vi.fn(async () => ({ _id: "session-1" })),
    createSessionCookie: vi.fn(() => ({
      name: "session_id",
      value: "cookie-value",
      attributes: {},
    })),
  },
  resolveLoginMfaPolicy: vi.fn(),
  runAuthHooks: vi.fn(),
}));

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: mocks.runAuthHooks },
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: { getFirstCollectionRedirectUrl: vi.fn(async () => "/") },
}));
vi.mock("@src/databases/db", () => ({
  auth: mocks.auth,
  dbInitPromise: Promise.resolve(),
  dbAdapter: {},
}));
vi.mock("@src/databases/auth/google-auth", () => ({
  verifyOAuthState: vi.fn(() => null),
  getOAuthRedirectUri: vi.fn(() => "http://localhost/login/oauth"),
  generateGoogleAuthUrl: vi.fn(async () => "https://accounts.google.com/auth"),
  generateGithubAuthUrl: vi.fn(async () => "https://github.com/login/oauth"),
}));
vi.mock("@src/hooks/handle-authorization", () => ({
  invalidateUserCountCache: vi.fn(),
}));
vi.mock("@utils/server/setup-check", () => ({
  getTestSecret: vi.fn(() => "test-secret"),
  isSetupCompleteAsync: vi.fn(async () => true),
  invalidateSetupCache: vi.fn(),
}));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) =>
    key === "JWT_SECRET_KEY" ? "oauth-page-test-secret-0123456789" : "value",
  ),
}));
vi.mock("@src/stores/global-settings.svelte", () => ({
  publicEnv: {
    LOCALES: ["en"],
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
  isSecureCookieContext: vi.fn(() => false),
}));
vi.mock("@utils/media/media-storage.server", () => ({
  saveAvatarImage: vi.fn(async () => "/avatars/avatar.png"),
}));
vi.mock("@utils/security/csrf-utils", () => ({
  bindCsrfToSession: vi.fn(),
}));

import { load } from "@src/routes/login/oauth/+page.server";

const originalTestMode = process.env.TEST_MODE;
const originalNodeEnv = process.env.NODE_ENV;

function makeCookies() {
  return {
    get: vi.fn(() => undefined),
    set: vi.fn(),
    delete: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TEST_MODE = "true";
  process.env.NODE_ENV = "test";
  mocks.resolveLoginMfaPolicy.mockResolvedValue({
    requires2FA: true,
    roleMfaRequired: false,
    totpRequired: false,
    webauthnRequired: false,
  });
  mocks.runAuthHooks.mockReset();
  mocks.runAuthHooks.mockResolvedValue(null);
});

afterEach(() => {
  if (originalTestMode === undefined) delete process.env.TEST_MODE;
  else process.env.TEST_MODE = originalTestMode;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

describe("OAuth callback page MFA enforcement", () => {
  it("rejects an existing MFA-enrolled user before issuing a session", async () => {
    const cookies = makeCookies();
    const url = new URL(
      "http://localhost/login/oauth?code=mock-code&__test_oauth_mock__=true&__test_email=mfa%40example.com&__test_name=MFA%20User",
    );

    let thrown: unknown;
    try {
      await load({
        url,
        cookies,
        fetch: vi.fn(),
        request: new Request(url),
      } as never);
    } catch (error) {
      thrown = error;
    }

    expect(mocks.resolveLoginMfaPolicy).toHaveBeenCalled();
    expect(mocks.auth.checkUser).toHaveBeenCalledWith({ email: "mfa@example.com" });
    expect(mocks.auth.createSession).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect(thrown).toBeTruthy();
    expect((thrown as { status?: number }).status).toBeGreaterThanOrEqual(400);
  });

  it("blocks OAuth login when a plugin denies before creating a session", async () => {
    const cookies = makeCookies();
    const url = new URL(
      "http://localhost/login/oauth?code=mock-code&__test_oauth_mock__=true&__test_email=denied%40example.com&__test_name=Denied%20User",
    );
    mocks.resolveLoginMfaPolicy.mockResolvedValueOnce({
      requires2FA: false,
      roleMfaRequired: false,
      totpRequired: false,
      webauthnRequired: false,
    });
    mocks.runAuthHooks.mockResolvedValueOnce({ deny: true, message: "OAuth blocked by plugin" });

    let thrown: unknown;
    try {
      await load({
        url,
        cookies,
        fetch: vi.fn(),
        request: new Request(url),
      } as never);
    } catch (error) {
      thrown = error;
    }

    expect(mocks.runAuthHooks).toHaveBeenCalledWith(expect.objectContaining({ method: "oauth" }));
    expect(mocks.auth.createSession).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect((thrown as { status?: number }).status).toBe(403);
  });
});
