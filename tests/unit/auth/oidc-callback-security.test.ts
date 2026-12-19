/**
 * @file tests/unit/auth/oidc-callback-security.test.ts
 * @description Security regression tests for OIDC state cookie integrity, email_verified
 * enforcement, preferred_username exclusion, and blocked-user session denial.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  exchangeOidcCode: vi.fn(),
  createSession: vi.fn(),
  getUserByEmail: vi.fn(),
  primeSessionMemoryCache: vi.fn(),
  samlModule: { assertEmailDomainAllowed: vi.fn() },
}));

vi.mock("@src/databases/auth/sso-session", () => ({
  loadSsoProvidersFromSettings: vi.fn(async () => undefined),
  getSsoProvider: vi.fn(() => ({ id: "okta", type: "oidc", jitProvisioning: false })),
  generatePkce: vi.fn(() => ({ codeVerifier: "verifier-1", codeChallenge: "challenge-1" })),
  buildOidcAuthorizationUrl: vi.fn(async () => ({
    success: true,
    url: "https://op.example.com/authorize",
  })),
  exchangeOidcCode: mocks.exchangeOidcCode,
  resolveJitRole: vi.fn(() => "admin"),
  setSsoSessionMetadata: vi.fn(async () => undefined),
}));

vi.mock("@src/databases/auth/saml-auth", () => mocks.samlModule);

vi.mock("@src/databases/db", () => ({
  getDb: () => ({
    auth: {
      getAllRoles: vi.fn(async () => [{ _id: "admin", name: "admin", isAdmin: true }]),
      createSession: mocks.createSession,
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
    mocks.primeSessionMemoryCache.mockReset();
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
});
