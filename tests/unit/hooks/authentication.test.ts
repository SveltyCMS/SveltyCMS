/**
 * @file tests/unit/hooks/authentication.test.ts
 * @description Cookie-prefix and cookie-path contracts for handleAuthentication.
 *
 * Features:
 * - `__Host-` session cookie prefix on secure connections, non-prefixed in dev/insecure
 * - __Host- fallback acceptance for local/test traffic and secure requests
 * - Distinct cookie names between secure and insecure contexts
 * - COOKIE_PATH configuration for session cookie deletion
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { handleAuthentication } from "@src/hooks/handle-authentication";
import { clearAllSessionCaches } from "@src/databases/auth/session-cache";
import { dbAdapter } from "@src/databases/db";
import { createMockEvent } from "./hooks-fixtures";

// Mock @src/databases/db — getDb() must return same reference as dbAdapter
vi.mock("@src/databases/db", () => {
  const mockAdapter = {
    auth: {
      getSessionTokenData: vi.fn(),
      getUserById: vi.fn(),
    },
  };
  return {
    dbAdapter: mockAdapter,
    auth: { validateSession: vi.fn(), getUserById: vi.fn() },
    getDbInitPromise: vi.fn(() => Promise.resolve()),
    getDb: vi.fn(() => mockAdapter),
    isDbConnected: vi.fn(() => true),
  };
});

const mockPrivateSettings = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => mockPrivateSettings.get(key)),
  getPublicSettingSync: vi.fn(() => undefined),
}));

vi.mock("$app/environment", () => ({ dev: true, browser: false }));
vi.mock("$app/navigation", () => ({
  goto: vi.fn(),
  invalidate: vi.fn(),
  invalidateAll: vi.fn(),
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
}));

// Match sibling hook suites: keep the session-cache LRU usable for full-TTL
// tests (the global unit setup lowers SESSION_CACHE_TTL_MS to 1h).
vi.mock("@src/databases/cache/cache-service", () => ({
  SESSION_CACHE_TTL_MS: 86400000,
  cacheService: {
    get: vi.fn().mockResolvedValue(null),
    getSync: vi.fn().mockReturnValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(true),
    isNegativeHit: vi.fn().mockReturnValue(false),
    recordMiss: vi.fn(),
    invalidateAll: vi.fn(),
  },
}));

const futureExpiry = new Date(Date.now() + 86400000).toISOString();

function setupSessionMock(userData: Record<string, unknown>) {
  const normalizedUser: Record<string, unknown> = {
    isAdmin: userData.role === "admin",
    ...userData,
  };
  (dbAdapter as any).auth = {
    getSessionTokenData: vi.fn().mockResolvedValue({
      success: true,
      data: {
        user_id: normalizedUser._id,
        expiresAt: futureExpiry,
      },
    }),
    getUserById: vi.fn().mockResolvedValue({ success: true, data: normalizedUser }),
  };
}

function setupInvalidSession() {
  (dbAdapter as any).auth = {
    // success:true + data:null = session row definitively does not exist
    getSessionTokenData: vi.fn().mockResolvedValue({ success: true, data: null }),
  };
}

describe("handleAuthentication Middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllSessionCaches();
  });

  describe("Session Fixation Prevention", () => {
    it("should use __Host- prefix for session cookie name in secure mode", async () => {
      const event = createMockEvent("/dashboard", {
        protocol: "https:",
        hostname: "localhost",
        cookies: { [`__Host-${SESSION_COOKIE_NAME}`]: "valid-session" },
      });
      setupSessionMock({ _id: "user1", email: "test@test.com", role: "admin" });
      const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
      await handleAuthentication({ event, resolve });
      expect(event.cookies.set).toHaveBeenCalledWith(
        expect.stringContaining("__Host-"),
        expect.any(String),
        expect.any(Object),
      );
    });

    it("should use non-prefixed cookie name in dev/insecure mode", async () => {
      const event = createMockEvent("/dashboard", { sessionCookie: "valid-session" });
      setupSessionMock({ _id: "user1", email: "test@test.com", role: "admin" });
      const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
      await handleAuthentication({ event, resolve });
      expect(event.cookies.set).toHaveBeenCalledWith(
        expect.not.stringContaining("__Host-"),
        expect.any(String),
        expect.any(Object),
      );
    });

    it("should accept __Host- cookie fallback during local/test traffic", async () => {
      const event = createMockEvent("/dashboard", {
        cookies: { [`__Host-${SESSION_COOKIE_NAME}`]: "valid-session" },
      });
      setupSessionMock({ _id: "user1", email: "test@test.com", role: "admin" });
      const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
      await handleAuthentication({ event, resolve });
      expect(resolve).toHaveBeenCalled();
    });

    it("should accept __Host- cookie on secure connection", async () => {
      const event = createMockEvent("/dashboard", {
        protocol: "https:",
        hostname: "localhost",
        cookies: { [`__Host-${SESSION_COOKIE_NAME}`]: "valid-session" },
      });
      setupSessionMock({ _id: "user1", email: "test@test.com", role: "admin" });
      const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
      await handleAuthentication({ event, resolve });
      expect(resolve).toHaveBeenCalled();
    });

    it("should have distinct cookie names for secure vs insecure", async () => {
      const httpEvent = createMockEvent("/dashboard", { sessionCookie: "valid" });
      const httpsEvent = createMockEvent("/dashboard", {
        protocol: "https:",
        hostname: "localhost",
        sessionCookie: "valid",
      });
      setupSessionMock({ _id: "user1", email: "test@test.com", role: "admin" });
      const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
      await handleAuthentication({ event: httpEvent, resolve });
      const httpCookieName = (httpEvent.cookies.set as any).mock.calls[0]?.[0];
      await handleAuthentication({ event: httpsEvent, resolve });
      const httpsCookieName = (httpsEvent.cookies.set as any).mock.calls[0]?.[0];
      expect(httpCookieName).not.toBe(httpsCookieName);
    });
  });
});

describe("Cookie Path Configuration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllSessionCaches();
    mockPrivateSettings.clear();
  });

  it("should delete cookie with path '/' when COOKIE_PATH is not configured", async () => {
    const event = createMockEvent("/dashboard", { sessionCookie: "invalid" });
    setupInvalidSession();
    const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
    await handleAuthentication({ event, resolve });

    // Cookie deletion uses getCookiePath() which defaults to "/"
    expect(event.cookies.delete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ path: "/" }),
    );
  });

  it("should delete cookie with configured path when COOKIE_PATH is set", async () => {
    mockPrivateSettings.set("COOKIE_PATH", "/admin");

    const event = createMockEvent("/dashboard", { sessionCookie: "invalid" });
    setupInvalidSession();
    const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
    await handleAuthentication({ event, resolve });

    expect(event.cookies.delete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ path: "/admin" }),
    );
  });

  it("should delete cookie with path '/' when COOKIE_PATH is an empty string", async () => {
    mockPrivateSettings.set("COOKIE_PATH", "");

    const event = createMockEvent("/dashboard", { sessionCookie: "invalid" });
    setupInvalidSession();
    const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
    await handleAuthentication({ event, resolve });

    expect(event.cookies.delete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ path: "/" }),
    );
  });

  it("should delete cookie with path '/' when COOKIE_PATH returns null", async () => {
    mockPrivateSettings.set("COOKIE_PATH", null);

    const event = createMockEvent("/dashboard", { sessionCookie: "invalid" });
    setupInvalidSession();
    const resolve = vi.fn(() => Promise.resolve(new Response("OK")));
    await handleAuthentication({ event, resolve });

    expect(event.cookies.delete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ path: "/" }),
    );
  });
});
