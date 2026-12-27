/**
 * @file tests/unit/api/auth-shared-coverage.test.ts
 * @description Covers the pure and low-level helpers in the shared auth handler
 * module: rate-limit enforcement, password proof verification, restricted user
 * projection, permission checks, cookie helpers, session resolution, method
 * gates and OIDC login-state signing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";
import { signHmacToken } from "@utils/server/hmac-token.server";

const mocks = vi.hoisted(() => ({
  verifyPassword: vi.fn(async (_hash: string, password: string) => password === "correct"),
  getPrivateSettingSync: vi.fn((key: string) => (key === "JWT_SECRET_KEY" ? "unit-secret" : null)),
  hasPermissionWithRoles: vi.fn(
    (user: { role?: string } | null, permission: string) =>
      user?.role === "editor" && permission === "user:read",
  ),
  generateCsrfToken: vi.fn(),
  readSessionCookie: vi.fn(() => "cookie-sid"),
  clearAllSessionCookies: vi.fn(),
  isTestBypassRequest: vi.fn(() => false),
  adoptSessionSurface: vi.fn(async () => undefined),
  invalidateSessionCache: vi.fn(),
}));

vi.mock("@src/databases/auth", () => ({ verifyPassword: mocks.verifyPassword }));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: mocks.getPrivateSettingSync,
}));
vi.mock("@src/databases/auth/permissions", () => ({
  hasPermissionWithRoles: mocks.hasPermissionWithRoles,
}));
vi.mock("@utils/security/csrf-utils", () => ({ generateCsrfToken: mocks.generateCsrfToken }));
vi.mock("@utils/security/session-cookie", () => ({
  readSessionCookie: mocks.readSessionCookie,
  clearAllSessionCookies: mocks.clearAllSessionCookies,
}));
vi.mock("@utils/hook-utils", () => ({
  getClientIp: vi.fn(() => "127.0.0.1"),
  isTestBypassRequest: mocks.isTestBypassRequest,
}));
vi.mock("@src/databases/auth/session-cache", () => ({
  adoptSessionSurface: mocks.adoptSessionSurface,
  invalidateSessionCache: mocks.invalidateSessionCache,
}));
vi.mock("@utils/rate-limit/rate-limiter", () => ({
  RateLimiter: class {
    isLimited = vi.fn(async () => false);
  },
}));

import {
  callerHasUserPermission,
  clearSessionCookies,
  enforceRateLimit,
  establishSessionCookies,
  getCookieConfig,
  isMethodAllowed,
  notAllowed,
  resolveCurrentSessionId,
  setSessionCookie,
  signOidcLoginState,
  toRestrictedUserListRow,
  verifyCurrentUserPassword,
  verifyOidcLoginState,
} from "@src/routes/api/[...path]/handlers/auth-shared";
import type { LocalCMS } from "@src/services/sdk";

const TENANT = "t1" as never;
const savedJwtSecret = process.env.JWT_SECRET_KEY;

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockClear();
  mocks.verifyPassword.mockImplementation(async (_hash, password) => password === "correct");
  mocks.getPrivateSettingSync.mockImplementation((key: string) =>
    key === "JWT_SECRET_KEY" ? "unit-secret" : null,
  );
  mocks.readSessionCookie.mockReturnValue("cookie-sid");
  mocks.isTestBypassRequest.mockReturnValue(false);
});

afterEach(() => {
  if (savedJwtSecret === undefined) delete process.env.JWT_SECRET_KEY;
  else process.env.JWT_SECRET_KEY = savedJwtSecret;
});

describe("auth-shared helpers", () => {
  it("enforces rate limits and maps a limited caller to 429", async () => {
    const event = createMockRequestEvent({ method: "POST", path: "auth/verify-password" });
    const setHeaders = vi.fn();
    (event as unknown as { setHeaders: typeof setHeaders }).setHeaders = setHeaders;

    const limited = { isLimited: vi.fn(async () => true) };
    await expect(enforceRateLimit(event, limited as never, "slow down")).rejects.toMatchObject({
      status: 429,
      code: "RATE_LIMIT_EXCEEDED",
    });
    expect(setHeaders).toHaveBeenCalledWith({ "Retry-After": "60" });

    const allowed = { isLimited: vi.fn(async () => false) };
    await expect(enforceRateLimit(event, allowed as never, "slow down")).resolves.toBeUndefined();

    mocks.isTestBypassRequest.mockReturnValueOnce(true);
    const bypassed = { isLimited: vi.fn(async () => true) };
    await expect(enforceRateLimit(event, bypassed as never, "slow down")).resolves.toBeUndefined();
    expect(bypassed.isLimited).not.toHaveBeenCalled();
  });

  it("verifies the current user's password against a fresh user read", async () => {
    const getUserById = vi.fn();
    const cms = { auth: { getUserById } } as unknown as LocalCMS;

    await expect(verifyCurrentUserPassword(cms, TENANT, { _id: "u1" }, "")).resolves.toBe(false);
    await expect(verifyCurrentUserPassword(cms, TENANT, { _id: "u1" }, 42)).resolves.toBe(false);
    await expect(verifyCurrentUserPassword(cms, TENANT, null, "pw")).resolves.toBe(false);

    getUserById.mockResolvedValueOnce({ success: false });
    await expect(verifyCurrentUserPassword(cms, TENANT, { _id: "u1" }, "correct")).resolves.toBe(
      false,
    );

    getUserById.mockResolvedValueOnce({ success: true, data: { password: "hash" } });
    await expect(verifyCurrentUserPassword(cms, TENANT, { _id: "u1" }, "correct")).resolves.toBe(
      true,
    );

    getUserById.mockResolvedValueOnce({ success: true, data: { password: "hash" } });
    await expect(verifyCurrentUserPassword(cms, TENANT, { _id: "u1" }, "wrong")).resolves.toBe(
      false,
    );

    mocks.verifyPassword.mockRejectedValueOnce(new Error("bad hash"));
    getUserById.mockResolvedValueOnce({ success: true, data: { password: "hash" } });
    await expect(verifyCurrentUserPassword(cms, TENANT, { _id: "u1" }, "correct")).resolves.toBe(
      false,
    );
  });

  it("projects restricted user-list rows and checks caller permissions", () => {
    expect(toRestrictedUserListRow(null)).toEqual({});
    expect(toRestrictedUserListRow("not-an-object")).toEqual({});
    expect(
      toRestrictedUserListRow({
        _id: "u1",
        username: "alice",
        email: "alice@test.dev",
        role: "admin",
        permissions: ["*"],
      }),
    ).toEqual({ _id: "u1", username: "alice" });

    const event = createMockRequestEvent({ method: "GET", path: "user" });
    expect(callerHasUserPermission(event, null, "user:read")).toBe(false);
    expect(
      callerHasUserPermission(event, { role: "admin", isAdmin: true } as never, "user:write"),
    ).toBe(true);
    expect(callerHasUserPermission(event, { role: "editor" } as never, "user:read")).toBe(true);
    expect(callerHasUserPermission(event, { role: "editor" } as never, "user:write")).toBe(false);
  });

  it("builds secure session cookies and CSRF bindings", () => {
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/login",
      url: "https://cms.example.com/api/auth/login",
    });
    const config = getCookieConfig(event);
    expect(config.isSecure).toBe(true);
    expect(config.name.length).toBeGreaterThan(0);

    expect(setSessionCookie(event, "sid-1")).toBe(true);
    expect(event.cookies.set).toHaveBeenCalledWith(
      config.name,
      "sid-1",
      expect.objectContaining({
        path: "/",
        httpOnly: true,
        sameSite: "strict",
        secure: true,
        maxAge: 86_400,
      }),
    );

    establishSessionCookies(event, "sid-2");
    expect(mocks.generateCsrfToken).toHaveBeenCalledWith(event.cookies, true, "sid-2");

    clearSessionCookies(event);
    expect(mocks.clearAllSessionCookies).toHaveBeenCalledWith(event.cookies, "/");
  });

  it("resolves the current session id from locals or the cookie jar", () => {
    const localEvent = createMockRequestEvent({
      method: "GET",
      path: "user/sessions",
      locals: { session_id: "local-sid" },
    });
    expect(resolveCurrentSessionId(localEvent)).toBe("local-sid");

    const cookieEvent = createMockRequestEvent({ method: "GET", path: "user/sessions" });
    expect(resolveCurrentSessionId(cookieEvent)).toBe("cookie-sid");
  });

  it("handles method allowlists and the shared 405 error", () => {
    expect(isMethodAllowed(undefined, "GET")).toBe(true);
    expect(isMethodAllowed("POST", "POST")).toBe(true);
    expect(isMethodAllowed("POST", "GET")).toBe(false);
    expect(isMethodAllowed(new Set(["GET", "POST"]), "POST")).toBe(true);
    expect(isMethodAllowed(new Set(["GET"]), "DELETE")).toBe(false);
    expect(() => notAllowed()).toThrowError(expect.objectContaining({ status: 405 }));
  });

  it("signs and verifies OIDC login state and rejects malformed tokens", () => {
    const payload = {
      state: "state-1",
      nonce: "nonce-1",
      providerId: "okta",
      redirectUri: "https://cms.example.com/api/auth/oidc-callback",
      codeVerifier: "verifier",
    };
    const raw = signOidcLoginState(payload);
    expect(verifyOidcLoginState(raw)).toEqual(payload);

    expect(verifyOidcLoginState(undefined)).toBeNull();
    expect(verifyOidcLoginState("no-dot")).toBeNull();
    expect(verifyOidcLoginState("encoded.bad-signature")).toBeNull();

    const encoded = Buffer.from("not json", "utf8").toString("base64url");
    const sig = signHmacToken("oidc-state", [encoded], Date.now() + 60_000, "unit-secret");
    expect(verifyOidcLoginState(`${encoded}.${sig}`)).toBeNull();

    delete process.env.JWT_SECRET_KEY;
    mocks.getPrivateSettingSync.mockReturnValueOnce(null);
    expect(() => signOidcLoginState(payload)).toThrowError(
      expect.objectContaining({ status: 500, code: "SECRET_UNAVAILABLE" }),
    );
  });
});
