/**
 * @file tests/unit/auth/mfa-login-paths.test.ts
 * @description Regression tests for role-mandated MFA enforcement and truthful
 * session AMR on the non-magic-link login paths: the API `handleLogin` route
 * and `AuthNamespace.login`.
 *
 * Covers:
 * - API login returns `requires2FA` + pending token and no session cookie for
 *   enrolled users AND for role-mandated users who are not enrolled
 * - API login primes the session cache with the truthful `["pwd"]` AMR
 * - `AuthNamespace.login` returns `{ session: null }` for role-mandated MFA
 *   users (no harness exception) and creates plain sessions with `amr: ["pwd"]`
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  primeSessionMemoryCache: vi.fn(),
  invalidateSessionCache: vi.fn(),
  getAllRoles: vi.fn(),
  cmsLogin: vi.fn(),
  cmsLogout: vi.fn(),
  runAuthHooks: vi.fn(),
}));

vi.mock("@src/databases/db", () => {
  const auth = { getAllRoles: mocks.getAllRoles };
  return {
    auth,
    dbAdapter: { auth },
    getDb: vi.fn(() => null),
    getAuth: vi.fn(() => auth),
    getDbInitPromise: vi.fn(async () => null),
    dbInitPromise: Promise.resolve(null),
    isDbConnected: vi.fn(() => false),
  };
});

vi.mock("@src/databases/auth/session-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/session-cache")>();
  return {
    ...actual,
    primeSessionMemoryCache: mocks.primeSessionMemoryCache,
    invalidateSessionCache: mocks.invalidateSessionCache,
  };
});

vi.mock("@utils/security/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/security/crypto")>();
  return {
    ...actual,
    verifyPassword: vi.fn(async () => true),
    verifyDummyPassword: vi.fn(async () => true),
  };
});

vi.mock("@src/plugins", () => ({
  pluginRegistry: { runAuthHooks: mocks.runAuthHooks },
}));

vi.mock("@utils/tenant-isolation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/tenant-isolation.server")>();
  return {
    ...actual,
    isMultiTenantEnabled: vi.fn(() => false),
    withTenant: vi.fn(async (_tenant: unknown, fn: () => unknown) => fn()),
  };
});

import { handleLogin } from "@src/routes/api/[...path]/handlers/auth-session";
import { AuthNamespace } from "@src/services/sdk/namespaces/auth-namespace";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";

const TENANT_ID = "tenant-mfa" as DatabaseId;

function makeLoginEvent(email: string, password: string, ip: string) {
  const jar = new Map<string, string>();
  const cookies = {
    get: vi.fn((name: string) => jar.get(name)),
    set: vi.fn((name: string, value: string) => {
      jar.set(name, value);
    }),
    delete: vi.fn((name: string) => jar.delete(name)),
  };
  const event = {
    url: new URL("https://cms.example.com/api/auth/login"),
    request: new Request("https://cms.example.com/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "mfa-login-test" },
      body: JSON.stringify({ email, password }),
    }),
    locals: { __testBypass: false },
    cookies,
    getClientAddress: () => ip,
    setHeaders: vi.fn(),
  };
  return { event, cookies, jar };
}

function makeCms() {
  return {
    auth: {
      login: mocks.cmsLogin,
      logout: mocks.cmsLogout,
    },
  };
}

function makeNamespace(user: User, roles: Role[]) {
  const auth = {
    getUserByEmail: vi.fn(async () => ({ success: true, data: user })),
    getAllRoles: vi.fn(async () => roles),
    updateUserAttributes: vi.fn(async () => ({ success: true })),
    getActiveSessions: vi.fn(async () => ({ success: true, data: [] })),
    createSession: vi.fn(async (sessionData: { amr?: string[] }) => ({
      success: true,
      data: { _id: "session-created", amr: sessionData.amr },
    })),
  };
  const namespace = new AuthNamespace({ auth } as unknown as IDBAdapter);
  return { auth, namespace };
}

describe("API handleLogin MFA and AMR", () => {
  const prevSecret = process.env.JWT_SECRET_KEY;

  beforeEach(() => {
    process.env.JWT_SECRET_KEY = "mfa-login-paths-test-secret-0123456789abcdef";
    mocks.primeSessionMemoryCache.mockReset();
    mocks.invalidateSessionCache.mockReset();
    mocks.getAllRoles.mockReset();
    mocks.getAllRoles.mockResolvedValue([
      { _id: "editor", name: "Editor", permissions: [] },
    ] as unknown as Role[]);
    mocks.cmsLogin.mockReset();
    mocks.cmsLogout.mockReset();
    mocks.cmsLogout.mockResolvedValue({ success: true });
    mocks.runAuthHooks.mockReset();
    mocks.runAuthHooks.mockResolvedValue(null);
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.JWT_SECRET_KEY;
    else process.env.JWT_SECRET_KEY = prevSecret;
  });

  it("requires 2FA for an enrolled user without setting a session cookie", async () => {
    const user = {
      _id: "u-enrolled",
      email: "enrolled@example.com",
      role: "editor",
      is2FAEnabled: true,
    };
    mocks.cmsLogin.mockResolvedValueOnce({
      success: true,
      data: { user, session: null },
    });
    const { event, cookies } = makeLoginEvent("enrolled@example.com", "pw", "10.1.0.1");

    const response = (await handleLogin(
      event as never,
      makeCms() as never,
      TENANT_ID,
      cookies as never,
    )) as Response;
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.requires2FA).toBe(true);
    expect(body.userId).toBe("u-enrolled");
    expect(typeof body.pending2faToken).toBe("string");
    expect(body.pending2faToken.length).toBeGreaterThan(0);
    expect(cookies.set).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("requires 2FA for a role-mandated user who is not enrolled", async () => {
    mocks.getAllRoles.mockResolvedValueOnce([
      { _id: "auditor", name: "Auditor", permissions: [], mfaRequired: true },
    ] as unknown as Role[]);
    const user = {
      _id: "u-role-mfa",
      email: "auditor@example.com",
      role: "auditor",
    };
    mocks.cmsLogin.mockResolvedValueOnce({
      success: true,
      data: { user, session: null },
    });
    const { event, cookies } = makeLoginEvent("auditor@example.com", "pw", "10.1.0.2");

    const response = (await handleLogin(
      event as never,
      makeCms() as never,
      TENANT_ID,
      cookies as never,
    )) as Response;
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.requires2FA).toBe(true);
    expect(body.userId).toBe("u-role-mfa");
    expect(typeof body.pending2faToken).toBe("string");
    expect(cookies.set).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("cleans up an unexpectedly minted session when 2FA is required", async () => {
    const user = {
      _id: "u-cleanup",
      email: "cleanup@example.com",
      role: "editor",
      is2FAEnabled: true,
    };
    mocks.cmsLogin.mockResolvedValueOnce({
      success: true,
      data: { user, session: { _id: "session-leaked" } },
    });
    mocks.invalidateSessionCache.mockImplementationOnce(() => {
      throw new Error("cache invalidation failed");
    });
    const { event, cookies } = makeLoginEvent("cleanup@example.com", "pw", "10.1.0.4");

    const response = (await handleLogin(
      event as never,
      makeCms() as never,
      TENANT_ID,
      cookies as never,
    )) as Response;
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.requires2FA).toBe(true);
    expect(mocks.cmsLogout).toHaveBeenCalledWith("session-leaked");
    expect(mocks.invalidateSessionCache).toHaveBeenCalledWith("session-leaked", TENANT_ID);
    expect(cookies.set).not.toHaveBeenCalled();
  });

  it("blocks API login when a plugin denies without setting a cookie", async () => {
    const user = {
      _id: "u-denied",
      email: "denied@example.com",
      role: "editor",
    };
    mocks.cmsLogin.mockResolvedValueOnce({
      success: true,
      data: { user, session: { _id: "session-denied" } },
    });
    mocks.runAuthHooks.mockResolvedValueOnce({ deny: true, message: "Blocked by policy" });
    const { event, cookies } = makeLoginEvent("denied@example.com", "pw", "10.1.0.5");

    await expect(
      handleLogin(event as never, makeCms() as never, TENANT_ID, cookies as never),
    ).rejects.toMatchObject({ status: 403, code: "ACCESS_DENIED", message: "Blocked by policy" });

    expect(mocks.runAuthHooks).toHaveBeenCalledWith(
      expect.objectContaining({ method: "password", userHas2FA: false }),
    );
    expect(mocks.cmsLogout).toHaveBeenCalledWith("session-denied");
    expect(mocks.invalidateSessionCache).toHaveBeenCalledWith("session-denied", TENANT_ID);
    expect(cookies.set).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("challenges API login when a plugin requires 2FA without setting a cookie", async () => {
    const user = {
      _id: "u-hook-2fa",
      email: "hook2fa@example.com",
      role: "editor",
    };
    mocks.cmsLogin.mockResolvedValueOnce({
      success: true,
      data: { user, session: { _id: "session-hook-2fa" } },
    });
    mocks.runAuthHooks.mockResolvedValueOnce({ requires2FA: true });
    const { event, cookies } = makeLoginEvent("hook2fa@example.com", "pw", "10.1.0.6");

    const response = (await handleLogin(
      event as never,
      makeCms() as never,
      TENANT_ID,
      cookies as never,
    )) as Response;
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({
      requires2FA: true,
      userId: "u-hook-2fa",
      pending2faToken: expect.any(String),
      message: "2FA required",
    });
    expect(mocks.cmsLogout).toHaveBeenCalledWith("session-hook-2fa");
    expect(cookies.set).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("destroys the pre-MFA session when MFA policy resolution throws", async () => {
    const user = {
      _id: "u-policy-throw",
      email: "policy-throw@example.com",
      role: "editor",
    };
    mocks.getAllRoles.mockRejectedValueOnce(new Error("role catalog unavailable"));
    mocks.cmsLogin.mockResolvedValueOnce({
      success: true,
      data: { user, session: { _id: "session-policy-throw" } },
    });
    const { event, cookies } = makeLoginEvent("policy-throw@example.com", "pw", "10.1.0.7");

    await expect(
      handleLogin(event as never, makeCms() as never, TENANT_ID, cookies as never),
    ).rejects.toMatchObject({ status: 503, code: "MFA_POLICY_UNAVAILABLE" });

    expect(mocks.cmsLogout).toHaveBeenCalledWith("session-policy-throw");
    expect(mocks.invalidateSessionCache).toHaveBeenCalledWith("session-policy-throw", TENANT_ID);
    expect(cookies.set).not.toHaveBeenCalled();
    expect(mocks.primeSessionMemoryCache).not.toHaveBeenCalled();
  });

  it("establishes a cookie and primes with the truthful pwd AMR for a non-MFA user", async () => {
    const user = {
      _id: "u-plain",
      email: "plain@example.com",
      role: "editor",
    };
    const session = { _id: "session-plain" };
    mocks.cmsLogin.mockResolvedValueOnce({
      success: true,
      data: { user, session },
    });
    const { event, cookies } = makeLoginEvent("plain@example.com", "pw", "10.1.0.3");

    const response = (await handleLogin(
      event as never,
      makeCms() as never,
      TENANT_ID,
      cookies as never,
    )) as Response;
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.user._id).toBe("u-plain");
    expect(cookies.set.mock.calls.some(([, value]) => value === "session-plain")).toBe(true);
    expect(mocks.primeSessionMemoryCache).toHaveBeenCalledWith("session-plain", user, TENANT_ID, [
      "pwd",
    ]);
  });
});

describe("AuthNamespace.login MFA and AMR", () => {
  const plainRoles = [{ _id: "editor", name: "Editor", permissions: [] }] as unknown as Role[];

  it("returns session: null for a role-mandated MFA user without calling createSession", async () => {
    const user = {
      _id: "u-role",
      email: "role@example.com",
      password: "stored-hash",
      role: "auditor",
      is2FAEnabled: false,
    } as User;
    const roles = [
      { _id: "auditor", name: "Auditor", permissions: [], mfaRequired: true },
    ] as unknown as Role[];
    const { auth, namespace } = makeNamespace(user, roles);

    const result = await namespace.login({ email: user.email, password: "pw" });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error("expected login to succeed");
    expect(result.data.session).toBeNull();
    expect(result.data.user._id).toBe("u-role");
    expect(auth.createSession).not.toHaveBeenCalled();
  });

  it("creates a plain session with amr: [pwd]", async () => {
    const user = {
      _id: "u-plain",
      email: "plain@example.com",
      password: "stored-hash",
      role: "editor",
      is2FAEnabled: false,
    } as User;
    const { auth, namespace } = makeNamespace(user, plainRoles);

    const result = await namespace.login({ email: user.email, password: "pw" });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error("expected login to succeed");
    expect(result.data.session).toEqual(
      expect.objectContaining({ _id: "session-created", amr: ["pwd"] }),
    );
    expect(auth.createSession).toHaveBeenCalledWith(expect.objectContaining({ amr: ["pwd"] }));
  });
});
