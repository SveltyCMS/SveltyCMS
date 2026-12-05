/**
 * @file tests/unit/security/csrf-utils.test.ts
 * @description Unit tests for the double-submit CSRF utilities: token issuance,
 * constant-time validation, cookie mutation behavior, and request gating.
 *
 * Features:
 * - Token reuse across validations (no single-use rotation)
 * - Wrong/absent token rejection
 * - `__Host-` cookie on secure contexts, plain name on HTTP
 * - Validation never writes cookies
 * - Same-origin fast path and cross-origin double-submit acceptance
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Cookies } from "@sveltejs/kit";

// This suite pins the legacy (unbound) fallback used before a server secret is
// loaded. Session-bound behavior lives in `csrf-binding.test.ts`.
vi.mock("@src/databases/config-state", () => ({ getPrivateEnv: () => null }));

import { CSRF_TOKEN_COOKIE_NAME, CSRF_TOKEN_HEADER } from "@utils/security/csrf-constants";
import {
  ensureCsrfToken,
  generateCsrfToken,
  validateCsrfForRequest,
  validateCsrfToken,
} from "@src/utils/security/csrf-utils";

const SECURE_COOKIE_NAME = `__Host-${CSRF_TOKEN_COOKIE_NAME}`;
const TOKEN = "0123456789abcdef".repeat(4);

beforeEach(() => {
  vi.stubEnv("JWT_SECRET_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function createCookieJar(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const set = vi.fn((name: string, value: string, _opts?: Record<string, unknown>) => {
    values.set(name, value);
  });
  const get = vi.fn((name: string) => values.get(name));
  const cookies = {
    get,
    set,
    delete: vi.fn(),
    getAll: vi.fn(() => []),
    serialize: vi.fn(() => ""),
  } as unknown as Cookies;

  return { cookies, values, set };
}

function createRequest(method: string, headers: Record<string, string> = {}): Request {
  return new Request("https://cms.example/api/collections", { method, headers });
}

describe("generateCsrfToken", () => {
  it("issues a 256-bit hex token in the __Host- cookie on secure contexts", () => {
    const { cookies, set } = createCookieJar();

    const token = generateCsrfToken(cookies, true);

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(set).toHaveBeenCalledTimes(1);

    const [name, value, opts] = set.mock.calls[0]!;
    expect(name).toBe(SECURE_COOKIE_NAME);
    expect(value).toBe(token);
    expect(opts).toMatchObject({
      path: "/",
      httpOnly: false,
      secure: true,
      sameSite: "strict",
      maxAge: 60 * 60 * 24,
    });
  });

  it("uses the plain cookie name on HTTP because browsers reject __Host- without Secure", () => {
    const { cookies, set } = createCookieJar();

    const token = generateCsrfToken(cookies, false);

    const [name, value, opts] = set.mock.calls[0]!;
    expect(name).toBe(CSRF_TOKEN_COOKIE_NAME);
    expect(value).toBe(token);
    expect(opts).toMatchObject({
      path: "/",
      httpOnly: false,
      secure: false,
      sameSite: "strict",
    });
  });
});

describe("ensureCsrfToken", () => {
  it("reuses an existing token without writing cookies", () => {
    const { cookies, set } = createCookieJar({ [SECURE_COOKIE_NAME]: TOKEN });

    expect(ensureCsrfToken(cookies, true)).toBe(TOKEN);
    expect(set).not.toHaveBeenCalled();
  });

  it("generates a token when the cookie is missing", () => {
    const { cookies, set } = createCookieJar();

    const token = ensureCsrfToken(cookies, false);

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(set).toHaveBeenCalledTimes(1);
    expect(cookies.get(CSRF_TOKEN_COOKIE_NAME)).toBe(token);
  });
});

describe("validateCsrfToken", () => {
  it("accepts the same token twice and never rotates the cookie", () => {
    const { cookies, set } = createCookieJar({ [SECURE_COOKIE_NAME]: TOKEN });

    expect(validateCsrfToken(cookies, TOKEN, true)).toBe(true);
    expect(validateCsrfToken(cookies, TOKEN, true)).toBe(true);

    expect(cookies.get(SECURE_COOKIE_NAME)).toBe(TOKEN);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects a wrong token without mutating cookies", () => {
    const { cookies, set } = createCookieJar({ [SECURE_COOKIE_NAME]: TOKEN });

    expect(validateCsrfToken(cookies, `b${TOKEN.slice(1)}`, true)).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects absent or empty tokens", () => {
    const { cookies } = createCookieJar({ [SECURE_COOKIE_NAME]: TOKEN });

    expect(validateCsrfToken(cookies, undefined, true)).toBe(false);
    expect(validateCsrfToken(cookies, "", true)).toBe(false);
  });

  it("rejects when the matching cookie is absent", () => {
    const { cookies } = createCookieJar({ [CSRF_TOKEN_COOKIE_NAME]: TOKEN });

    expect(validateCsrfToken(cookies, TOKEN, true)).toBe(false);
  });

  it("defaults to the insecure cookie name when isSecure is omitted", () => {
    const { cookies } = createCookieJar({ [CSRF_TOKEN_COOKIE_NAME]: TOKEN });

    expect(validateCsrfToken(cookies, TOKEN)).toBe(true);
  });
});

describe("validateCsrfForRequest", () => {
  it("skips safe methods without a token", () => {
    const { cookies } = createCookieJar();

    expect(validateCsrfForRequest(cookies, createRequest("GET"), true)).toEqual({ isValid: true });
    expect(validateCsrfForRequest(cookies, createRequest("HEAD"), true)).toEqual({
      isValid: true,
    });
    expect(validateCsrfForRequest(cookies, createRequest("OPTIONS"), true)).toEqual({
      isValid: true,
    });
  });

  it("accepts a same-origin POST via the Origin fast path without a token", () => {
    const { cookies } = createCookieJar();
    const request = createRequest("POST", {
      host: "cms.example",
      origin: "https://cms.example",
    });

    expect(validateCsrfForRequest(cookies, request, true)).toEqual({ isValid: true });
  });

  it("accepts a same-origin POST via the Referer fallback when Origin is absent", () => {
    const { cookies } = createCookieJar();
    const request = createRequest("POST", {
      host: "cms.example",
      referer: "https://cms.example/admin/collections",
    });

    expect(validateCsrfForRequest(cookies, request, true)).toEqual({ isValid: true });
  });

  it("accepts cross-origin POSTs with the same valid token repeatedly (parallel tabs)", () => {
    const { cookies, set } = createCookieJar({ [SECURE_COOKIE_NAME]: TOKEN });
    const headers = {
      host: "cms.example",
      origin: "https://evil.example",
      [CSRF_TOKEN_HEADER]: TOKEN,
    };

    expect(validateCsrfForRequest(cookies, createRequest("POST", headers), true)).toEqual({
      isValid: true,
    });
    expect(validateCsrfForRequest(cookies, createRequest("POST", headers), true)).toEqual({
      isValid: true,
    });

    expect(cookies.get(SECURE_COOKIE_NAME)).toBe(TOKEN);
    expect(set).not.toHaveBeenCalled();
  });

  it("accepts a cross-origin POST on HTTP via the plain cookie", () => {
    const { cookies } = createCookieJar({ [CSRF_TOKEN_COOKIE_NAME]: TOKEN });
    const request = createRequest("POST", {
      host: "localhost:5173",
      origin: "https://evil.example",
      [CSRF_TOKEN_HEADER]: TOKEN,
    });

    expect(validateCsrfForRequest(cookies, request, false)).toEqual({ isValid: true });
  });

  it("requires the header token on a cross-origin request", () => {
    const { cookies } = createCookieJar({ [SECURE_COOKIE_NAME]: TOKEN });
    const request = createRequest("POST", {
      host: "cms.example",
      origin: "https://evil.example",
    });

    expect(validateCsrfForRequest(cookies, request, true)).toEqual({
      isValid: false,
      error: "CSRF token required",
    });
  });

  it("rejects a cross-origin request whose header token does not match the cookie", () => {
    const { cookies } = createCookieJar({ [SECURE_COOKIE_NAME]: TOKEN });
    const request = createRequest("POST", {
      host: "cms.example",
      origin: "https://evil.example",
      [CSRF_TOKEN_HEADER]: `b${TOKEN.slice(1)}`,
    });

    expect(validateCsrfForRequest(cookies, request, true)).toEqual({
      isValid: false,
      error: "Invalid CSRF token",
    });
  });

  it("rejects a cross-origin request when the cookie is absent", () => {
    const { cookies } = createCookieJar();
    const request = createRequest("POST", {
      host: "cms.example",
      origin: "https://evil.example",
      [CSRF_TOKEN_HEADER]: TOKEN,
    });

    expect(validateCsrfForRequest(cookies, request, true)).toEqual({
      isValid: false,
      error: "Invalid CSRF token",
    });
  });
});
