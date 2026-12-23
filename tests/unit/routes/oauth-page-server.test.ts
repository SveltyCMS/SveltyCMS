/**
 * @file tests/unit/routes/oauth-page-server.test.ts
 * @description OAuth callback page contract: MFA enforcement, plugin denial,
 * successful login with audit logging (and its non-fatal failure), auth-hook
 * 2FA enforcement, and the open-signup demo tenant path.
 *
 * Features:
 * - Rejects an existing MFA-enrolled user before creating a session/cookie
 * - Blocks login when a plugin hook denies before session creation
 * - Completes login, creates a session, and records a non-fatal audit event
 * - Issues a demo tenant cookie and creates the tenant for open signup
 *
 * Boundaries mocked: auth adapter, plugin registry, google-auth helpers, MFA
 * policy, media storage, CSRF, tenant isolation/creation, and the audit service.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: {
    getUserCount: vi.fn(async () => 1),
    checkUser: vi.fn(async () => null as null | Record<string, unknown>),
    updateUserAttributes: vi.fn(async () => ({ success: true })),
    getAllRoles: vi.fn(async () => [{ _id: "admin", isAdmin: true }]),
    createUser: vi.fn(async (data: Record<string, unknown>) => ({
      _id: "new-user",
      email: data.email,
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
  },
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
}));

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: mocks.runAuthHooks },
}));
vi.mock("@src/content/index.server", () => ({
  contentSystem: { getFirstCollectionRedirectUrl: vi.fn(async () => "/en/posts") },
}));
vi.mock("@src/databases/db", () => ({
  auth: mocks.auth,
  dbInitPromise: Promise.resolve(),
  dbAdapter: {},
}));
vi.mock("@src/databases/auth/google-auth", () => ({
  verifyOAuthState: mocks.verifyOAuthState,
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

function makeEvent(url: URL, cookies = makeCookies()) {
  return {
    url,
    cookies,
    fetch: vi.fn(async () => new Response("{}", { status: 200 })),
    request: new Request(url),
    getClientAddress: () => "127.0.0.1",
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

async function captureThrown(loadPromise: unknown): Promise<unknown> {
  try {
    await loadPromise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the OAuth callback to throw");
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TEST_MODE = "true";
  process.env.NODE_ENV = "test";
  mocks.resolveLoginMfaPolicy.mockResolvedValue({
    requires2FA: false,
    roleMfaRequired: false,
    totpRequired: false,
    webauthnRequired: false,
  });
  mocks.runAuthHooks.mockResolvedValue(null);
  mocks.verifyOAuthState.mockReturnValue(null);
  mocks.isMultiTenantEnabled.mockReturnValue(false);
  mocks.auth.getUserCount.mockResolvedValue(1);
  mocks.auth.getAllRoles.mockResolvedValue([{ _id: "admin", isAdmin: true }]);
  mocks.auth.checkUser.mockResolvedValue({
    _id: "oauth-user-1",
    email: "user@example.com",
    username: "test-user",
    role: "editor",
    blocked: false,
  });
});

afterEach(() => {
  if (originalTestMode === undefined) delete process.env.TEST_MODE;
  else process.env.TEST_MODE = originalTestMode;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

describe("OAuth callback page MFA enforcement", () => {
  it("rejects an existing MFA-enrolled user before issuing a session", async () => {
    mocks.resolveLoginMfaPolicy.mockResolvedValue({
      requires2FA: true,
      roleMfaRequired: false,
      totpRequired: false,
      webauthnRequired: false,
    });
    mocks.auth.checkUser.mockResolvedValue({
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
    expect(mocks.auth.checkUser).toHaveBeenCalledWith({ email: "mfa@example.com" });
    expect(mocks.auth.createSession).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect(thrown).toBeTruthy();
    expect((thrown as { status?: number }).status).toBeGreaterThanOrEqual(400);
  });

  it("blocks OAuth login when a plugin denies before creating a session", async () => {
    const cookies = makeCookies();
    const url = callbackUrl({
      __test_email: "denied@example.com",
      __test_name: "Denied User",
    });
    mocks.resolveLoginMfaPolicy.mockResolvedValueOnce({
      requires2FA: false,
      roleMfaRequired: false,
      totpRequired: false,
      webauthnRequired: false,
    });
    mocks.runAuthHooks.mockResolvedValueOnce({ deny: true, message: "OAuth blocked by plugin" });

    const thrown = await captureThrown(load(makeEvent(url, cookies)));

    expect(mocks.runAuthHooks).toHaveBeenCalledWith(expect.objectContaining({ method: "oauth" }));
    expect(mocks.auth.createSession).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect((thrown as { status?: number }).status).toBe(403);
  });
});

describe("OAuth callback success paths", () => {
  it("completes login, creates a session, and records an audit event", async () => {
    const cookies = makeCookies();

    await expect(load(makeEvent(callbackUrl(), cookies))).rejects.toMatchObject({ status: 302 });

    expect(mocks.auth.createSession).toHaveBeenCalled();
    expect(cookies.set).toHaveBeenCalled();
    expect(mocks.auditLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "sso_oauth_login", result: "success" }),
    );
  });

  it("still redirects when audit logging fails (non-fatal)", async () => {
    mocks.auditLogEvent.mockRejectedValueOnce(new Error("audit service down"));

    await expect(load(makeEvent(callbackUrl()))).rejects.toMatchObject({ status: 302 });
  });

  it("rejects the login when an auth hook demands a second factor", async () => {
    mocks.runAuthHooks.mockResolvedValueOnce({ requires2FA: true });

    await expect(load(makeEvent(callbackUrl()))).rejects.toMatchObject({ status: 403 });
    expect(mocks.auth.createSession).not.toHaveBeenCalled();
  });
});

describe("OAuth open-signup demo path", () => {
  it("issues a demo tenant cookie and creates the tenant for open signup", async () => {
    mocks.isMultiTenantEnabled.mockReturnValue(true);
    mocks.auth.checkUser.mockResolvedValue(null);
    mocks.auth.getAllRoles.mockResolvedValue([{ _id: "admin", isAdmin: true }]);
    mocks.verifyOAuthState.mockReturnValue("no-token");
    const cookies = makeCookies();

    const url = callbackUrl({ state: "no-token" });
    await expect(load(makeEvent(url, cookies))).rejects.toMatchObject({ status: 302 });

    expect(cookies.get).toHaveBeenCalledWith("demo_tenant_id");
    expect(mocks.auth.createUser).toHaveBeenCalled();
    expect(mocks.createTenant).toHaveBeenCalled();
  });
});
