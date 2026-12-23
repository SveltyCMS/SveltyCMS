/**
 * @file tests/unit/security/session-cookie-properties.test.ts
 * @description Property-based tests for session-cookie creation, secure-context
 * resolution, header parsing, and multi-variant cleanup using fast-check against
 * the real auth/security helpers (no mocks of the functions under test).
 *
 * ### Features:
 * - `Auth.createSessionCookie`: always HttpOnly, Path=/, 24h lifetime, no Domain,
 *   fixed attribute key set, mode-correct name/secure/sameSite, and env-inferred branch
 * - `isSecureCookieContext` + `getSessionCookieName`: https always secure, loopback
 *   HTTP never secure, production/test-mode matrix, and `__Host-` naming constraints
 * - `readSessionIdFromCookieHeader`: cookie-boundary matching (no substring impostors),
 *   variant precedence independent of header order, secure mode ignores plain/__Secure-
 * - `readSessionCookie`: secure contexts ignore sibling-subdomain-cookietossable variants
 * - `clearAllSessionCookies`: deletes all three variants with correct attributes,
 *   never passes a Domain, and invalidates cached reads (no zombie session)
 */

import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { Auth } from "@src/databases/auth/auth-service";
import {
  HOST_SESSION_COOKIE_NAME,
  SECURE_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  getSessionCookieName,
  isSecureCookieContext,
} from "@src/databases/auth/constants";
import {
  clearAllSessionCookies,
  readSessionCookie,
  readSessionIdFromCookieHeader,
} from "@utils/security/session-cookie";
import { resolveTestMode } from "@utils/security/test-mode";
import type { SessionStore } from "@src/databases/auth/types";
import type { DatabaseAdapter, DatabaseId } from "@src/databases/db-interface";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const auth = new Auth({} as DatabaseAdapter, {} as SessionStore);

interface SessionCookieAttributes {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  maxAge?: number;
  path?: string;
  domain?: string;
}

function cookieAttributes(cookie: { attributes: unknown }): SessionCookieAttributes {
  return cookie.attributes as SessionCookieAttributes;
}

const ENV_KEYS = [
  "NODE_ENV",
  "TEST_MODE",
  "VITE_TEST_MODE",
  "PLAYWRIGHT_TEST",
  "TEST_API_SECRET",
  "ALLOW_TEST_MODE_IN_PROD",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];
type EnvPatch = Record<EnvKey, string | undefined>;

function withProcessEnv<T>(env: EnvPatch, fn: () => T): T {
  const saved: Partial<Record<EnvKey, string | undefined>> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  try {
    for (const key of ENV_KEYS) {
      const value = env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const envValueArb = fc.oneof(
  fc.constantFrom("production", "development", "test", "true", "false", ""),
  fc.constant(undefined),
);
const envPatchArb = fc.record({
  NODE_ENV: envValueArb,
  TEST_MODE: envValueArb,
  VITE_TEST_MODE: envValueArb,
  PLAYWRIGHT_TEST: envValueArb,
  TEST_API_SECRET: envValueArb,
  ALLOW_TEST_MODE_IN_PROD: envValueArb,
});

const cookieValueArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,32}$/);
const optionalCookieValueArb = fc.oneof(cookieValueArb, fc.constant(undefined));

interface DeleteOptions {
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "strict" | "lax" | "none";
}

interface DeletedCookie {
  name: string;
  opts: DeleteOptions;
}

function makeCookieJar(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const deleted: DeletedCookie[] = [];
  const jar = {
    get: (name: string) => store.get(name),
    delete: (name: string, opts?: DeleteOptions) => {
      deleted.push({ name, opts: opts ?? {} });
      store.delete(name);
    },
  };
  return { jar, deleted, store };
}

// ---------------------------------------------------------------------------
// Session cookie creation
// ---------------------------------------------------------------------------

describe("session cookie creation properties", () => {
  it("always sets HttpOnly, Path=/, fixed lifetime, no Domain, and mode-correct naming/attributes", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 128 }),
        fc.oneof(fc.boolean(), fc.constant(undefined)),
        envPatchArb,
        (sessionId, isSecure, env) => {
          const cookie = withProcessEnv(env, () =>
            auth.createSessionCookie(sessionId as DatabaseId, isSecure),
          );
          const attrs = cookieAttributes(cookie);

          expect(cookie.value).toBe(sessionId);
          expect(attrs.httpOnly).toBe(true);
          expect(attrs.path).toBe("/");
          expect(attrs.maxAge).toBe(24 * 60 * 60);
          expect("domain" in attrs).toBe(false);
          expect(Object.keys(attrs).sort()).toEqual([
            "httpOnly",
            "maxAge",
            "path",
            "sameSite",
            "secure",
          ]);
          for (const value of Object.values(attrs)) {
            expect(String(value)).not.toMatch(/[\r\n;]/);
          }

          if (isSecure === true) {
            expect(cookie.name).toBe(HOST_SESSION_COOKIE_NAME);
            expect(cookie.name.startsWith("__Host-")).toBe(true);
            expect(attrs.secure).toBe(true);
            expect(attrs.sameSite).toBe("strict");
          } else if (isSecure === false) {
            expect(cookie.name).toBe(SESSION_COOKIE_NAME);
            expect(cookie.name.startsWith("__Host-")).toBe(false);
            expect(attrs.secure).toBe(false);
            expect(attrs.sameSite).toBe("lax");
          } else {
            const expectedSecure =
              env.NODE_ENV !== "development" && env.NODE_ENV !== "test" && !resolveTestMode(env);
            expect(cookie.name).toBe(SESSION_COOKIE_NAME);
            expect(attrs.secure).toBe(expectedSecure);
            expect(attrs.sameSite).toBe("strict");
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("resolves secure context by https/loopback/production-test-mode rules and honors __Host- naming", () => {
    const contextHosts = [
      { hostname: "cms.example.com", loopback: false },
      { hostname: "CMS.EXAMPLE.COM", loopback: false },
      { hostname: "api.cms.internal", loopback: false },
      { hostname: "localhost", loopback: true },
      { hostname: "app.localhost", loopback: true },
      { hostname: "127.0.0.1", loopback: true },
      { hostname: "::1", loopback: true },
      { hostname: "[::1]", loopback: true },
    ] as const;

    fc.assert(
      fc.property(
        fc.constantFrom("https:", "http:"),
        fc.constantFrom(...contextHosts),
        fc.boolean(),
        envPatchArb,
        (protocol, host, forceInsecure, env) => {
          const secure = withProcessEnv(env, () =>
            isSecureCookieContext(protocol, host.hostname, { forceInsecure }),
          );

          let expected: boolean;
          if (forceInsecure) expected = false;
          else if (protocol === "https:") expected = true;
          else if (host.loopback) expected = false;
          else expected = env.NODE_ENV === "production" && !resolveTestMode(env);
          expect(secure).toBe(expected);

          expect(getSessionCookieName(true)).toBe(HOST_SESSION_COOKIE_NAME);
          expect(getSessionCookieName(true).startsWith("__Host-")).toBe(true);
          expect(getSessionCookieName(false)).toBe(SESSION_COOKIE_NAME);
          expect(getSessionCookieName(false).startsWith("__Host-")).toBe(false);
          expect(getSessionCookieName(false).startsWith("__Secure-")).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Cookie header and jar parsing
// ---------------------------------------------------------------------------

describe("session cookie parsing properties", () => {
  const IMPOSTOR_NAMES = [
    `x${SESSION_COOKIE_NAME}`,
    `${SESSION_COOKIE_NAME}_extra`,
    `not-${SESSION_COOKIE_NAME}`,
    `x${HOST_SESSION_COOKIE_NAME}`,
    `${HOST_SESSION_COOKIE_NAME}_extra`,
    `not-${SECURE_SESSION_COOKIE_NAME}`,
    `${SECURE_SESSION_COOKIE_NAME}_extra`,
  ] as const;

  it("matches cookie names only at a boundary and rejects substring impostors while keeping secure precedence", () => {
    fc.assert(
      fc.property(
        cookieValueArb,
        cookieValueArb,
        fc.constantFrom(...IMPOSTOR_NAMES),
        fc.constantFrom("plain", "host", "secure"),
        fc.boolean(),
        (realValue, attackerValue, impostor, realVariant, isSecure) => {
          const realName =
            realVariant === "plain"
              ? SESSION_COOKIE_NAME
              : realVariant === "host"
                ? HOST_SESSION_COOKIE_NAME
                : SECURE_SESSION_COOKIE_NAME;
          const expected = isSecure && realVariant !== "host" ? undefined : realValue;

          expect(
            readSessionIdFromCookieHeader(`${impostor}=${attackerValue}`, isSecure),
          ).toBeUndefined();
          expect(
            readSessionIdFromCookieHeader(
              `${impostor}=${attackerValue}; ${realName}=${realValue}`,
              isSecure,
            ),
          ).toBe(expected);
          expect(readSessionIdFromCookieHeader(`  ${realName}=${realValue}`, isSecure)).toBe(
            expected,
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it("honors variant precedence independently of header order and rejects other variants in secure mode", () => {
    fc.assert(
      fc.property(
        optionalCookieValueArb,
        optionalCookieValueArb,
        optionalCookieValueArb,
        (plain, host, secureValue) => {
          const entries: Array<[string, string]> = [];
          if (plain !== undefined) entries.push([SESSION_COOKIE_NAME, plain]);
          if (host !== undefined) entries.push([HOST_SESSION_COOKIE_NAME, host]);
          if (secureValue !== undefined) {
            entries.push([SECURE_SESSION_COOKIE_NAME, secureValue]);
          }
          const toHeader = (list: Array<[string, string]>) =>
            list.map(([name, value]) => `${name}=${value}`).join("; ");
          const forward = toHeader(entries);
          const reverse = toHeader([...entries].reverse());

          const insecureExpected = plain ?? host ?? secureValue;
          expect(readSessionIdFromCookieHeader(forward, false)).toBe(insecureExpected);
          expect(readSessionIdFromCookieHeader(reverse, false)).toBe(insecureExpected);
          expect(readSessionIdFromCookieHeader(forward, true)).toBe(host);
          expect(readSessionIdFromCookieHeader(reverse, true)).toBe(host);
          expect(readSessionIdFromCookieHeader("", false)).toBeUndefined();
          expect(readSessionIdFromCookieHeader(null, true)).toBeUndefined();
        },
      ),
      { numRuns: 100 },
    );
  });

  it("makes secure jar reads reject sibling-subdomain variants and preserves insecure precedence", () => {
    fc.assert(
      fc.property(
        optionalCookieValueArb,
        optionalCookieValueArb,
        optionalCookieValueArb,
        (plain, host, secureValue) => {
          const values: Record<string, string> = {};
          if (plain !== undefined) values[SESSION_COOKIE_NAME] = plain;
          if (host !== undefined) values[HOST_SESSION_COOKIE_NAME] = host;
          if (secureValue !== undefined) values[SECURE_SESSION_COOKIE_NAME] = secureValue;
          const newJar = () => ({ get: (name: string) => values[name] });

          expect(readSessionCookie(newJar(), true)).toBe(host);
          expect(readSessionCookie(newJar(), false)).toBe(plain ?? host ?? secureValue);
          expect(readSessionCookie(newJar(), undefined)).toBe(host ?? plain ?? secureValue);
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Cookie cleanup
// ---------------------------------------------------------------------------

describe("session cookie cleanup properties", () => {
  const clearOptionsArb = fc.record({
    path: fc.constantFrom("/", "/admin"),
    isSecure: fc.oneof(fc.boolean(), fc.constant(undefined)),
    httpOnly: fc.oneof(fc.boolean(), fc.constant(undefined)),
    sameSite: fc.oneof(fc.constantFrom("strict", "lax", "none"), fc.constant(undefined)),
  });

  it("deletes every variant with contract attributes, no Domain, and invalidates cached reads", () => {
    fc.assert(
      fc.property(cookieValueArb, clearOptionsArb, (cookieValue, options) => {
        const { jar, deleted } = makeCookieJar({
          [HOST_SESSION_COOKIE_NAME]: cookieValue,
          [SECURE_SESSION_COOKIE_NAME]: `${cookieValue}-secure`,
          [SESSION_COOKIE_NAME]: `${cookieValue}-plain`,
        });

        // Prime the per-request cache so a stale hit would survive deletion.
        expect(readSessionCookie(jar, true)).toBe(cookieValue);

        clearAllSessionCookies(jar, options);

        expect(deleted.map((entry) => entry.name).sort()).toEqual(
          [HOST_SESSION_COOKIE_NAME, SECURE_SESSION_COOKIE_NAME, SESSION_COOKIE_NAME].sort(),
        );

        const cookiePath = options.path ?? "/";
        const expectedHttpOnly = options.httpOnly ?? true;
        const plainSecure = options.isSecure === true;
        for (const entry of deleted) {
          expect("domain" in entry.opts).toBe(false);
          expect(entry.opts.httpOnly).toBe(expectedHttpOnly);
          expect(entry.opts.path).toBe(entry.name === HOST_SESSION_COOKIE_NAME ? "/" : cookiePath);
          if (
            entry.name === HOST_SESSION_COOKIE_NAME ||
            entry.name === SECURE_SESSION_COOKIE_NAME
          ) {
            expect(entry.opts.secure).toBe(true);
            expect(entry.opts.sameSite).toBe(options.sameSite ?? "strict");
          } else {
            expect(entry.opts.secure).toBe(plainSecure);
            expect(entry.opts.sameSite).toBe(options.sameSite ?? (plainSecure ? "strict" : "lax"));
          }
        }

        expect(readSessionCookie(jar, true)).toBeUndefined();
        expect(readSessionCookie(jar, false)).toBeUndefined();
        expect(readSessionCookie(jar, undefined)).toBeUndefined();
      }),
      { numRuns: 100 },
    );
  });
});
