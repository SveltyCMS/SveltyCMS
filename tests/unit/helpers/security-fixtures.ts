/**
 * @file tests/unit/helpers/security-fixtures.ts
 * @description Shared security-suite fixtures: CSRF cookie jars, env patch/restore
 * helpers, and JSON POST request-event / user builders for handler tests.
 *
 * Features:
 * - One cookie-jar contract for both CSRF suites (`csrf-utils`, `csrf-binding`)
 * - Env snapshot/patch/restore so production-gate tests never leak process.env
 * - Deterministic RequestEvent factory for authenticated handler tests
 */

import { vi, type Mock } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { Cookies } from "@sveltejs/kit";

/** Cookie jar that is itself a Cookies object and exposes its backing map + spies. */
export type CsrfCookieJar = Cookies & {
  store: Map<string, string>;
  /** Same object typed as Cookies, for call sites that keep `{ cookies }` destructuring. */
  cookies: Cookies;
  get: Mock;
  set: Mock;
  delete: Mock;
  getAll: Mock;
  serialize: Mock;
};

/**
 * Builds an in-memory cookie jar backed by a Map. `get`/`set`/`delete` are vi.fn
 * spies so tests can assert both the writes and the resulting jar contents.
 */
export function createCsrfCookieJar(initial: Record<string, string> = {}): CsrfCookieJar {
  const store = new Map(Object.entries(initial));
  const jar = {
    store,
    get: vi.fn((name: string) => store.get(name)),
    set: vi.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    delete: vi.fn((name: string) => {
      store.delete(name);
    }),
    getAll: vi.fn(() => Array.from(store, ([name, value]) => ({ name, value }))),
    serialize: vi.fn((name: string, value: string) => `${name}=${value}`),
  };
  return {
    ...jar,
    cookies: jar as unknown as Cookies,
  } as unknown as CsrfCookieJar;
}

export const SECURITY_ENV_KEYS = [
  "NODE_ENV",
  "TEST_MODE",
  "VITE_TEST_MODE",
  "PLAYWRIGHT_TEST",
  "TEST_API_SECRET",
  "ALLOW_TEST_MODE_IN_PROD",
] as const;

export type SecurityEnvKey = (typeof SECURITY_ENV_KEYS)[number];
export type SecurityEnvPatch = Partial<Record<SecurityEnvKey, string | undefined>>;

export function snapshotSecurityEnv(): Record<SecurityEnvKey, string | undefined> {
  const saved = {} as Record<SecurityEnvKey, string | undefined>;
  for (const key of SECURITY_ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

export function applySecurityEnv(patch: SecurityEnvPatch): void {
  for (const key of SECURITY_ENV_KEYS) {
    const value = patch[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export function restoreSecurityEnv(saved: Record<SecurityEnvKey, string | undefined>): void {
  applySecurityEnv(saved);
}

/** Runs `fn` with exactly the given env patch, restoring the previous values afterwards. */
export function withSecurityEnv<T>(patch: SecurityEnvPatch, fn: () => T): T {
  const saved = snapshotSecurityEnv();
  applySecurityEnv(patch);
  try {
    return fn();
  } finally {
    restoreSecurityEnv(saved);
  }
}

export interface SecurityJsonEventOptions {
  path?: string;
  method?: string;
  body?: unknown;
  user?: Record<string, unknown> | null;
  roles?: readonly Record<string, unknown>[];
  extraLocals?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/** RequestEvent for JSON API handler tests; defaults to an admin POST /api/user/create-user. */
export function createSecurityJsonEvent(options: SecurityJsonEventOptions = {}): RequestEvent {
  const path = options.path ?? "/api/user/create-user";
  const method = options.method ?? "POST";
  const url = new URL(`http://localhost${path}`);
  const hasBody = method !== "GET" && method !== "HEAD";
  return {
    request: new Request(url.toString(), {
      method,
      headers: { "content-type": "application/json", ...options.headers },
      body: hasBody ? JSON.stringify(options.body ?? {}) : undefined,
    }),
    locals: {
      user: options.user ?? null,
      roles: options.roles ?? [],
      ...options.extraLocals,
    },
    url,
    params: {},
    cookies: { get: () => undefined, set: vi.fn(), delete: vi.fn() },
    getClientAddress: () => "127.0.0.1",
    fetch: vi.fn(),
    platform: undefined,
    route: { id: "/api/[...path]" },
    setHeaders: vi.fn(),
    isDataRequest: false,
    isSubRequest: false,
  } as unknown as RequestEvent;
}

/** Tenant admin fixture used by privilege-escalation matrix tests. */
export function createTenantAdmin(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    _id: "user-tenant-admin",
    email: "tenant-admin@example.com",
    role: "admin",
    isAdmin: true,
    tenantId: "tenant-a",
    ...overrides,
  };
}

/** Non-admin editor fixture for authorization/demotion matrix tests. */
export function createEditorUser(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _id: "user-editor",
    email: "editor@example.com",
    role: "editor",
    isAdmin: false,
    ...overrides,
  };
}
