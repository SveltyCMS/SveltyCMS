/**
 * @file tests/unit/auth/oidc-callback-security.test.ts
 * @description Security regression tests for OIDC state cookie integrity, email_verified
 * enforcement, preferred_username exclusion, blocked-user session denial, and the
 * same-origin `redirect_uri` guard on the login start.
 *
 * Features:
 * - Rejects unsigned/tampered state cookies, unverified emails, preferred_username fallback
 * - Rejects blocked users, role-mandated MFA, and plugin denials before session minting
 * - Login start rejects foreign/protocol-relative/non-http redirect targets
 * - Login start accepts same-origin targets and falls back to the callback path
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  exchangeOidcCode: vi.fn(),
  createSession: vi.fn(),
  getUserByEmail: vi.fn(),
  getAllRoles: vi.fn(),
  getActiveSessions: vi.fn(),
  primeSessionMemoryCache: vi.fn(),
  runAuthHooks: vi.fn(),
  samlModule: { assertEmailDomainAllowed: vi.fn() },
}));

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: mocks.runAuthHooks },
}));

vi.mock("@src/databases/auth/sso-session", () => ({
  loadSsoProvidersFromSettings: vi.fn(async () => undefined),
  getSsoProvider: vi.fn(() => ({ id: "okta", type: "oidc", jitProvisioning: false })),
  generatePkce: vi.fn(() => ({ codeVerifier: "verifier-1", codeChallenge: "challenge-1" })),
  buildOidcAuthorizationUrl: vi.fn(async (_id: string, params: { redirectUri: string }) => ({
    success: true,
    url: `https://op.example.com/authorize?redirect_uri=${encodeURIComponent(params.redirectUri)}`,
  })),
  exchangeOidcCode: mocks.exchangeOidcCode,
  resolveJitRole: vi.fn(() => "admin"),
  setSsoSessionMetadata: vi.fn(async () => undefined),
}));

vi.mock("@src/databases/auth/saml-auth", () => mocks.samlModule);

vi.mock("@src/databases/db", () => ({
  getDb: () => ({
    auth: {
      getAllRoles: mocks.getAllRoles,
      createSession: mocks.createSession,
      getActiveSessions: mocks.getActiveSessions,
    },
  }),
}));

vi.mock("@src/databases/auth/session-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/session-cache")>();
  return {
    ...actual,
    primeSessionMemoryCache: mocks.primeSessionMemoryCache,
  };
});

import {
  handleOidcLoginStart,
  handleOidcLoginCallback,
} from "@src/routes/api/[...path]/handlers/auth-oidc";

function makeCookieJar(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  return {
    get: vi.fn((k: string) => jar.get(k)),
    set: vi.fn((k: string, v: string) => jar.set(k, v)),
    delete: vi.fn((k: string) => jar.delete(k)),
  };
}

describe("OIDC callback security", () => {
  const prevSecret = process.env.JWT_SECRET_KEY;

  beforeEach(() => {
    process.env.JWT_SECRET_KEY = "oidc-callback-test-secret-0123456789abcdef";
    mocks.exchangeOidcCode.mockReset();
    mocks.createSession.mockReset();
    mocks.getUserByEmail.mockReset();
    mocks.getAllRoles.mockReset();
    mocks.getAllRoles.mockResolvedValue([{ _id: "admin", name: "admin", isAdmin: true }]);
    mocks.getActiveSessions.mockReset();
    mocks.getActiveSessions.mockResolvedValue({ success: true, data: [] });
    mocks.primeSessionMemoryCache.mockReset();
    mocks.runAuthHooks.mockReset();
    mocks.runAuthHooks.mockResolvedValue(null);
    mocks.samlModule.assertEmailDomainAllowed.mockReset();
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.JWT_SECRET_KEY;
    else process.env.JWT_SECRET_KEY = prevSecret;
  });

  async function startFlowAndGetStateCookie() {
    const cookies = makeCookieJar();
    const startRes = (await handleOidcLoginStart({
      url: new URL("https://cms.example.com/api/auth/oidc-login?provider=okta"),
      cookies,
      locals: {},
    } as never)) as Response;
    expect(startRes.status).toBe(302);
    const cookieVal = cookies.get("oidc_login_state")!;
    const decodedPayload = JSON.parse(
      Buffer.from(cookieVal.split(".")[0], "base64url").toString("utf8"),
    ) as { state: string; nonce: string };
    return { cookieVal, state: decodedPayload.state, nonce: decodedPayload.nonce };
  }

  it("rejects unsigned or tampered oidc_login_state cookies", async () => {
    const unsigned = JSON.stringify({
      state: "attacker-state",
      nonce: "n1",
      providerId: "okta",
      redirectUri: "https://cms.example.com/api/auth/oidc-callback",
    });
    const cookies = makeCookieJar({ oidc_login_state: unsigned });
    await expect(
      handleOidcLoginCallback(
        {
          url: new URL(
            "https://cms.example.com/api/auth/oidc-callback?code=c1&state=attacker-state",
          ),
          request: { headers: new Headers() },
          locals: {},
          getClientAddress: () => "127.0.0.1",
        } as never,
        { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
        "default" as never,
        cookies,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("rejects unverified email claims and ignores preferred_username fallback", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    const cms = { auth: { getUserByEmail: mocks.getUserByEmail } } as never;

    // 1. email_verified: false -> 403 EMAIL_NOT_VERIFIED
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "victim@example.com", email_verified: false, nonce },
    });
    await expect(
      handleOidcLoginCallback(
        {
          url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
          request: { headers: new Headers() },
          locals: {},
          getClientAddress: () => "127.0.0.1",
        } as never,
        cms,
        "default" as never,
        makeCookieJar({ oidc_login_state: cookieVal }),
      ),
    ).rejects.toMatchObject({ status: 403, code: "EMAIL_NOT_VERIFIED" });
    expect(mocks.getUserByEmail).not.toHaveBeenCalled();

    // 2. preferred_username only (no email) -> never resolves local user via getUserByEmail
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { preferred_username: "victim@example.com", email_verified: true, nonce },
    });
    const noEmailRes = (await handleOidcLoginCallback(
      {
        url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
        request: { headers: new Headers() },
        locals: {},
        getClientAddress: () => "127.0.0.1",
      } as never,
      cms,
      "default" as never,
      makeCookieJar({ oidc_login_state: cookieVal }),
    )) as Response;
    expect(noEmailRes.status).toBe(200);
    expect(mocks.getUserByEmail).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("rejects blocked users before creating a session or priming memory cache", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "blocked@example.com", email_verified: true, nonce },
    });
    mocks.getUserByEmail.mockResolvedValueOnce({
      success: true,
      data: { _id: "u-blocked", email: "blocked@example.com", role: "admin", blocked: true },
    });

    await expect(
      handleOidcLoginCallback(
        {
          url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
          request: { headers: new Headers() },
          locals: {},
          getClientAddress: () => "127.0.0.1",
        } as never,
        { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
        "default" as never,
        makeCookieJar({ oidc_login_state: cookieVal }),
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACCOUNT_BLOCKED" });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("refuses a role-mandated MFA user without reusing or creating a session", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    mocks.getAllRoles.mockResolvedValueOnce([
      { _id: "admin", name: "admin", isAdmin: true, mfaRequired: true, permissions: [] },
    ]);
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "mfa@example.com", email_verified: true, nonce },
    });
    mocks.getUserByEmail.mockResolvedValueOnce({
      success: true,
      data: {
        _id: "u-mfa",
        email: "mfa@example.com",
        role: "admin",
        is2FAEnabled: false,
      },
    });

    await expect(
      handleOidcLoginCallback(
        {
          url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
          request: { headers: new Headers({ "user-agent": "vitest-device" }) },
          locals: {},
          getClientAddress: () => "127.0.0.1",
        } as never,
        { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
        "default" as never,
        makeCookieJar({ oidc_login_state: cookieVal }),
      ),
    ).rejects.toMatchObject({ status: 403, code: "MFA_REQUIRED" });
    expect(mocks.getActiveSessions).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("blocks OIDC login when a plugin denies without minting a session", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "denied@example.com", email_verified: true, nonce },
    });
    mocks.getUserByEmail.mockResolvedValueOnce({
      success: true,
      data: { _id: "u-denied", email: "denied@example.com", role: "admin" },
    });
    mocks.runAuthHooks.mockResolvedValueOnce({ deny: true, message: "Blocked by plugin" });

    await expect(
      handleOidcLoginCallback(
        {
          url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
          request: { headers: new Headers({ "user-agent": "vitest-device" }) },
          locals: {},
          getClientAddress: () => "127.0.0.1",
        } as never,
        { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
        "default" as never,
        makeCookieJar({ oidc_login_state: cookieVal }),
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACCESS_DENIED", message: "Blocked by plugin" });
    expect(mocks.runAuthHooks).toHaveBeenCalledWith(expect.objectContaining({ method: "oidc" }));
    expect(mocks.getActiveSessions).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("fails closed when a plugin requires 2FA on OIDC login", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "hook-mfa@example.com", email_verified: true, nonce },
    });
    mocks.getUserByEmail.mockResolvedValueOnce({
      success: true,
      data: { _id: "u-hook-mfa", email: "hook-mfa@example.com", role: "admin" },
    });
    mocks.runAuthHooks.mockResolvedValueOnce({ requires2FA: true });

    await expect(
      handleOidcLoginCallback(
        {
          url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
          request: { headers: new Headers({ "user-agent": "vitest-device" }) },
          locals: {},
          getClientAddress: () => "127.0.0.1",
        } as never,
        { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
        "default" as never,
        makeCookieJar({ oidc_login_state: cookieVal }),
      ),
    ).rejects.toMatchObject({ status: 403, code: "MFA_REQUIRED" });
    expect(mocks.getActiveSessions).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("creates a new OIDC session with amr: [oidc] and primes with that AMR", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    const user = { _id: "u-plain", email: "plain@example.com", role: "admin" };
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "plain@example.com", email_verified: true, nonce },
    });
    mocks.getUserByEmail.mockResolvedValueOnce({ success: true, data: user });
    mocks.createSession.mockResolvedValueOnce({ success: true, data: { _id: "sess-oidc" } });

    const response = (await handleOidcLoginCallback(
      {
        url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
        request: { headers: new Headers() },
        locals: {},
        getClientAddress: () => "127.0.0.1",
      } as never,
      { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
      "default" as never,
      makeCookieJar({ oidc_login_state: cookieVal }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ amr: ["oidc"] }));
    expect(mocks.primeSessionMemoryCache).toHaveBeenCalledWith(
      "sess-oidc",
      expect.objectContaining({ _id: "u-plain" }),
      "default",
      ["oidc"],
    );
  });

  it("reuses an existing device session and primes with its stored AMR", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    const user = { _id: "u-reuse", email: "reuse@example.com", role: "admin" };
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "reuse@example.com", email_verified: true, nonce },
    });
    mocks.getUserByEmail.mockResolvedValueOnce({ success: true, data: user });
    mocks.getActiveSessions.mockResolvedValueOnce({
      success: true,
      data: [
        {
          _id: "sess-existing",
          rotated: false,
          userAgent: "vitest-device",
          amr: ["pwd", "webauthn"],
        },
      ],
    });

    const response = (await handleOidcLoginCallback(
      {
        url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
        request: { headers: new Headers({ "user-agent": "vitest-device" }) },
        locals: {},
        getClientAddress: () => "127.0.0.1",
      } as never,
      { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
      "default" as never,
      makeCookieJar({ oidc_login_state: cookieVal }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).toHaveBeenCalledWith(
      "sess-existing",
      expect.objectContaining({ _id: "u-reuse" }),
      "default",
      ["pwd", "webauthn"],
    );
  });

  it("falls back to [pwd] when a reused device session has no stored AMR", async () => {
    const { cookieVal, state, nonce } = await startFlowAndGetStateCookie();
    const user = { _id: "u-no-amr", email: "noamr@example.com", role: "admin" };
    mocks.exchangeOidcCode.mockResolvedValueOnce({
      success: true,
      payload: { email: "noamr@example.com", email_verified: true, nonce },
    });
    mocks.getUserByEmail.mockResolvedValueOnce({ success: true, data: user });
    mocks.getActiveSessions.mockResolvedValueOnce({
      success: true,
      data: [{ _id: "sess-legacy", rotated: false, userAgent: "vitest-device" }],
    });

    const response = (await handleOidcLoginCallback(
      {
        url: new URL(`https://cms.example.com/api/auth/oidc-callback?code=c1&state=${state}`),
        request: { headers: new Headers({ "user-agent": "vitest-device" }) },
        locals: {},
        getClientAddress: () => "127.0.0.1",
      } as never,
      { auth: { getUserByEmail: mocks.getUserByEmail } } as never,
      "default" as never,
      makeCookieJar({ oidc_login_state: cookieVal }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).toHaveBeenCalledWith(
      "sess-legacy",
      expect.objectContaining({ _id: "u-no-amr" }),
      "default",
      ["pwd"],
    );
  });
});

function mkLoginEvent(search: string) {
  const url = new URL(`https://cms.example.com/api/auth/oidc-login${search}`);
  return {
    url,
    cookies: { set: vi.fn(), get: vi.fn(), delete: vi.fn() },
    locals: {},
  } as never;
}

describe("OIDC login start redirect_uri", () => {
  const prevJwtSecret = process.env.JWT_SECRET_KEY;

  beforeEach(() => {
    process.env.JWT_SECRET_KEY = "test-oidc-state-signing-secret-0123456789";
  });

  afterEach(() => {
    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET_KEY;
    else process.env.JWT_SECRET_KEY = prevJwtSecret;
  });

  it("rejects a foreign origin", async () => {
    await expect(
      handleOidcLoginStart(mkLoginEvent("?provider=okta&redirect_uri=https://evil.example/cb")),
    ).rejects.toThrow(/same-origin/i);
  });

  it("rejects a protocol-relative or non-http target", async () => {
    await expect(
      handleOidcLoginStart(mkLoginEvent("?provider=okta&redirect_uri=javascript:alert(1)")),
    ).rejects.toThrow();
  });

  it("accepts a same-origin path and uses it", async () => {
    const res = (await handleOidcLoginStart(
      mkLoginEvent("?provider=okta&redirect_uri=/dashboard"),
    )) as Response;

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain(
      encodeURIComponent("https://cms.example.com/dashboard"),
    );
  });

  it("falls back to the callback path when no redirect_uri is given", async () => {
    const res = (await handleOidcLoginStart(mkLoginEvent("?provider=okta"))) as Response;

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain(
      encodeURIComponent("https://cms.example.com/api/auth/oidc-callback"),
    );
  });
});
