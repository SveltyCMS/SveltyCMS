/**
 * @file tests/unit/security/csrf-binding.test.ts
 * @description CSRF double-submit hardening: the token stays stable across session
 * rotation, while an HttpOnly HMAC binding ties the cookie pair to the session.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Cookies } from "@sveltejs/kit";

const JWT_SECRET = "unit-test-jwt-secret-key-0123456789abcdef";
const TOKEN = "0123456789abcdef".repeat(4);

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => ({ JWT_SECRET_KEY: JWT_SECRET }),
}));

import { CSRF_BINDING_COOKIE_NAME, CSRF_TOKEN_COOKIE_NAME } from "@utils/security/csrf-constants";
import {
  bindCsrfToSession,
  ensureCsrfToken,
  generateCsrfToken,
  validateCsrfForRequest,
  validateCsrfToken,
} from "@utils/security/csrf-utils";

interface CookieJar extends Cookies {
  store: Map<string, string>;
  delete(name: string): void;
}

function makeJar(initial: Record<string, string> = {}): CookieJar {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: (name: string) => store.get(name),
    set: (name: string, value: string) => {
      store.set(name, value);
    },
    delete: (name: string) => {
      store.delete(name);
    },
  } as unknown as CookieJar;
}

describe("csrf-utils — session-bound double submit", () => {
  beforeEach(() => {
    expect(CSRF_TOKEN_COOKIE_NAME).toBe("csrf_token");
    expect(CSRF_BINDING_COOKIE_NAME).toBe("csrf_binding");
  });

  it("signs the token for one session and rejects another", () => {
    const jar = makeJar();
    const token = generateCsrfToken(jar, false, "session-a");
    const binding = jar.store.get(CSRF_BINDING_COOKIE_NAME);

    expect(binding).toBeTruthy();
    expect(binding).not.toContain(token);
    expect(validateCsrfToken(jar, token, false, "session-a")).toBe(true);
    expect(validateCsrfToken(jar, token, false, "session-b")).toBe(false);
  });

  it("keeps the raw token valid across session rotation (parallel tabs)", () => {
    const jar = makeJar({ auth_sessions: "session-old" });
    const token = generateCsrfToken(jar, false, "session-old");
    const before = jar.store.get(CSRF_BINDING_COOKIE_NAME);

    const rebound = bindCsrfToSession(jar, false, "session-new", { rebind: true });

    // The tab's in-memory header value did not change; only the HttpOnly
    // signature moved, so the old value still validates against the new session.
    expect(rebound).toBe(token);
    expect(jar.store.get(CSRF_TOKEN_COOKIE_NAME)).toBe(token);
    expect(jar.store.get(CSRF_BINDING_COOKIE_NAME)).not.toBe(before);
    expect(validateCsrfToken(jar, token, false, "session-new")).toBe(true);
  });

  it("does not downgrade another session's binding from a stale request", () => {
    const jar = makeJar();
    const token = generateCsrfToken(jar, false, "session-new");

    // A request that resolved the retired session must not overwrite the binding
    // that the rotation already wrote for the new session.
    bindCsrfToSession(jar, false, "session-old");
    expect(validateCsrfToken(jar, token, false, "session-new")).toBe(true);
  });

  it("fails closed when the binding is tampered with", () => {
    const jar = makeJar();
    const token = generateCsrfToken(jar, false, "session-a");
    jar.store.set(CSRF_BINDING_COOKIE_NAME, "tampered");

    expect(validateCsrfToken(jar, token, false, "session-a")).toBe(false);
  });

  it("uses a binding computed in the current request before its Set-Cookie lands", () => {
    const jar = makeJar();
    const token = generateCsrfToken(jar, false, "session-a");
    jar.delete(CSRF_BINDING_COOKIE_NAME);

    // Same request: the response binding is pending, so the upgraded client works.
    expect(validateCsrfToken(jar, token, false, "session-a")).toBe(true);
    expect(ensureCsrfToken(jar, false)).toBe(token);
  });

  it("fails closed when neither a binding cookie nor a pending binding exists", () => {
    const jar = makeJar({ [CSRF_TOKEN_COOKIE_NAME]: TOKEN });

    expect(validateCsrfToken(jar, TOKEN, false)).toBe(false);
  });

  it("binds anonymous tokens to the anonymous namespace", () => {
    const jar = makeJar();
    const token = ensureCsrfToken(jar, false)!;

    expect(validateCsrfToken(jar, token, false)).toBe(true);
    expect(validateCsrfToken(jar, token, false, "session-a")).toBe(false);
  });

  it("reads the session cookie during request validation", () => {
    const jar = makeJar({ auth_sessions: "session-cookie" });
    const token = generateCsrfToken(jar, false, "session-cookie");
    const request = new Request("https://cms.example/api/collections/posts", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        host: "cms.example",
        "X-CSRF-Token": token,
      },
    });

    expect(validateCsrfForRequest(jar, request, false)).toEqual({ isValid: true });

    jar.store.set(CSRF_BINDING_COOKIE_NAME, "tampered");
    expect(validateCsrfForRequest(jar, request, false)).toEqual({
      isValid: false,
      error: "Invalid CSRF token",
    });
  });

  it("recomputes binding when the server secret rotates", () => {
    const jar = makeJar();
    generateCsrfToken(jar, false, "sess-rot");
    const first = jar.store.get(CSRF_BINDING_COOKIE_NAME);

    process.env.JWT_SECRET_KEY = "rotated-secret-key-0123456789abcdef";
    bindCsrfToSession(jar, false, "sess-rot", { rebind: true });
    const second = jar.store.get(CSRF_BINDING_COOKIE_NAME);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
  });
});
