/**
 * @file tests/unit/auth/utils/auth-test-utils.ts
 * @description Shared auth test utilities — single source for user/session/token
 * fixtures and request-event doubles.
 *
 * Features:
 * - User/session/token fixture builders (`createLockedUser`, `createValidSession`, …)
 * - `createAuthTestUser` for the canonical editor fixture used by hook/store tests
 * - `createAuthTestEvent` builds the minimal SvelteKit `RequestEvent` the auth hooks read
 * - `createInMemorySessionStore` for real-`Auth` suites that only mock the DB edge
 */

import { vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { dateToISODateString } from "@utils/date";
import type { DatabaseId } from "@src/databases/db-interface";
import type { SessionStore, User } from "@src/databases/auth/types";

export function createLockedUser(attempts = 5, lockoutMinutes = 15) {
  return {
    _id: "locked_user_1",
    email: "locked@test.com",
    role: "editor",
    failedAttempts: attempts,
    blocked: true,
    lockoutUntil: new Date(Date.now() + lockoutMinutes * 60_000),
  };
}

export function createValidSession() {
  return {
    _id: "sess_valid_123",
    userId: "u1",
    token: "valid_token_abc",
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: new Date(),
    tenantId: "tenant_1",
    ipAddress: "127.0.0.1",
    userAgent: "test-agent",
  };
}

export function createExpiredSession() {
  return {
    _id: "sess_expired_456",
    userId: "u1",
    token: "expired_token_def",
    expiresAt: new Date(Date.now() - 3_600_000),
    createdAt: new Date(Date.now() - 7_200_000),
    tenantId: "tenant_1",
    ipAddress: "127.0.0.1",
    userAgent: "test-agent",
  };
}

export function createTotpData(secret = "JBSWY3DPEHPK3PXP") {
  return {
    secret,
    uri: `otpauth://totp/SveltyCMS:admin@test.com?secret=${secret}&issuer=SveltyCMS`,
    code: "123456",
    windowStart: Date.now() - 30_000,
    windowEnd: Date.now() + 30_000,
  };
}

/** Minimal in-memory SessionStore double (no expiry assertions; identity only). */
export function createInMemorySessionStore(): SessionStore {
  const sessions = new Map<string, User>();
  return {
    async close() {
      sessions.clear();
    },
    async delete(sessionId) {
      sessions.delete(String(sessionId));
    },
    async deletePattern() {
      return 0;
    },
    async get(sessionId) {
      return sessions.get(String(sessionId)) ?? null;
    },
    async set(sessionId, user) {
      sessions.set(String(sessionId), user);
    },
    async validateWithDB(sessionId, dbValidationFn) {
      return (await dbValidationFn(sessionId)) ?? sessions.get(String(sessionId)) ?? null;
    },
  };
}

/** Canonical editor user fixture for auth hook/store tests. */
export function createAuthTestUser(overrides: Partial<User> = {}): User {
  const now = dateToISODateString(new Date());
  return {
    _id: "user-1" as DatabaseId,
    email: "editor@example.com",
    role: "editor",
    permissions: [],
    tenantId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export interface AuthTestEventOptions {
  pathname?: string;
  sessionId: string;
  tenantId?: string | null;
  cookieName?: string;
}

/** Minimal `RequestEvent` double carrying a session cookie and mutable locals. */
export function createAuthTestEvent({
  pathname = "/dashboard",
  sessionId,
  tenantId = null,
  cookieName = SESSION_COOKIE_NAME,
}: AuthTestEventOptions): RequestEvent {
  const url = new URL(pathname, "http://localhost");
  return {
    url,
    request: new Request(url.toString()),
    cookies: {
      get: vi.fn((name: string) => (name === cookieName ? sessionId : null)),
      set: vi.fn(),
      delete: vi.fn(),
    },
    locals: { user: null, tenantId },
    route: { id: pathname },
    params: {},
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent;
}
