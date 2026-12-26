/**
 * @file tests/unit/hooks/turbo-mfa.test.ts
 * @description Turbo fast paths honor role MFA requirements and API-key scopes.
 *
 * ### Features:
 * - MFA-mandating roles are never served from a turbo context whose AMR lacks a second factor
 * - A session that completed MFA keeps the turbo fast path
 * - A changed browser falls through instead of serving the cached response
 * - API-key scopes gate read/write actions on the DB-hit authentication path
 * - `primeSessionMemoryCache`/`setTurboAuthContext` carry MFA policy state
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { handleAuthentication } from "@src/hooks/handle-authentication";
import { clearAllSessionCaches, primeSessionMemoryCache } from "@src/databases/auth/session-cache";
import { handleTurboGet } from "@src/hooks/handle-turbo-get";
import {
  clearTurboAuthCache,
  getTurboAuthContext,
  rememberTurboSessionSurface,
  setTurboAuthContext,
} from "@src/databases/auth/turbo-auth-cache";
import { dbAdapter } from "@src/databases/db";
import { cacheService } from "@src/databases/cache/cache-service";
import { createMockEvent } from "./hooks-fixtures";

const mockPrivateSettings = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@src/databases/db", () => {
  const mockAdapter = {
    auth: {
      getSessionTokenData: vi.fn(),
      getUserById: vi.fn(),
      getApiKey: vi.fn(),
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
    clearByTags: vi.fn().mockResolvedValue(undefined),
  },
}));

const MFA_USER = {
  _id: "user-mfa",
  email: "mfa@test.local",
  role: "admin",
  tenantId: "tenant-a",
};
const MFA_ROLE = {
  _id: "admin",
  name: "Administrator",
  isAdmin: true,
  mfaRequired: true,
  permissions: [],
};

function createEvent(
  pathname: string,
  options: {
    method?: string;
    sessionCookie?: string | null;
    userAgent?: string;
    headers?: Record<string, string>;
    tenantId?: string;
  } = {},
): RequestEvent {
  return createMockEvent(pathname, {
    method: options.method ?? "GET",
    sessionCookie: options.sessionCookie ?? null,
    userAgent: options.userAgent,
    headers: options.headers,
    tenantId: options.tenantId ?? "tenant-a",
  });
}

function warmTurbo(sessionId: string, amr?: string[], mfaVerifiedAt?: string): void {
  setTurboAuthContext(
    sessionId,
    MFA_USER as never,
    [MFA_ROLE] as never,
    "tenant-a" as never,
    undefined,
    undefined,
    { amr, mfaVerifiedAt },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAllSessionCaches();
  clearTurboAuthCache();
  mockPrivateSettings.clear();
  mockPrivateSettings.set("JWT_SECRET_KEY", "unit-test-secret");
  vi.mocked(cacheService.getSync).mockReturnValue(null);
  vi.mocked(cacheService.isNegativeHit).mockReturnValue(false);
  (dbAdapter as any).auth = {
    getSessionTokenData: vi.fn(),
    getUserById: vi.fn(),
    getApiKey: vi.fn(),
  };
});

describe("turbo GET MFA gating", () => {
  it("does not apply the turbo context when the role mandates MFA and AMR has no second factor", async () => {
    warmTurbo("turbo-mfa-missing", ["pwd"]);
    const event = createEvent("/api/collections/posts", { sessionCookie: "turbo-mfa-missing" });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleTurboGet({ event, resolve } as any);

    expect(resolve).toHaveBeenCalledWith(event);
    expect((event.locals as any).__turboAuth).toBeUndefined();
    expect(event.locals.user).toBeNull();
  });

  it("applies the turbo context when the session AMR proves MFA", async () => {
    warmTurbo("turbo-mfa-ok", ["pwd", "mfa"], new Date().toISOString());
    const event = createEvent("/api/collections/posts", { sessionCookie: "turbo-mfa-ok" });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleTurboGet({ event, resolve } as any);

    expect((event.locals as any).__turboAuth).toBe(true);
    expect(event.locals.user?._id).toBe(MFA_USER._id);
  });

  it("falls through when the request browser differs from the session surface", async () => {
    warmTurbo("turbo-risk", ["pwd", "mfa"], new Date().toISOString());
    rememberTurboSessionSurface("turbo-risk", "127.0.0.1", "UA-Stored");
    const event = createEvent("/api/collections/posts", {
      sessionCookie: "turbo-risk",
      userAgent: "UA-Other",
    });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleTurboGet({ event, resolve } as any);

    expect((event.locals as any).__turboAuth).toBeUndefined();
    expect(event.locals.user).toBeNull();
  });
});

describe("handleAuthentication turbo branches MFA gating", () => {
  it("falls through the safe-method turbo branch when MFA is unmet", async () => {
    warmTurbo("auth-mfa-missing", ["pwd"]);
    const event = createEvent("/api/collections/posts", {
      sessionCookie: "auth-mfa-missing",
    });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleAuthentication({ event, resolve } as any);

    // The full pipeline (authorization) still sees the AMR and enforces MFA.
    expect((event.locals as any).__turboAuth).toBeUndefined();
    expect((event.locals as any).sessionAmr).toEqual(["pwd"]);
  });

  it("serves the safe-method turbo branch when MFA is satisfied", async () => {
    warmTurbo("auth-mfa-ok", ["pwd", "mfa"], new Date().toISOString());
    const event = createEvent("/api/collections/posts", { sessionCookie: "auth-mfa-ok" });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleAuthentication({ event, resolve } as any);

    expect((event.locals as any).__turboAuth).toBe(true);
    expect(event.locals.user?._id).toBe(MFA_USER._id);
    expect(dbAdapter.auth.getSessionTokenData).not.toHaveBeenCalled();
  });

  it("falls through the mutation turbo branch when the browser changed", async () => {
    warmTurbo("auth-risk", ["pwd", "mfa"], new Date().toISOString());
    rememberTurboSessionSurface("auth-risk", "127.0.0.1", "UA-Stored");
    const event = createEvent("/api/collections/posts", {
      method: "POST",
      sessionCookie: "auth-risk",
      userAgent: "UA-Other",
      headers: { "x-csrf-token": "unit-csrf-token" },
    });
    (event.cookies as any).get = vi.fn((name: string) =>
      name === SESSION_COOKIE_NAME ? "auth-risk" : name === "csrf_token" ? "unit-csrf-token" : null,
    );
    const resolve = vi.fn(async () => new Response("OK"));

    await handleAuthentication({ event, resolve } as any);

    expect((event.locals as any).__turboAuth).toBeUndefined();
    expect((event.locals as any).sessionRisk).toBe("step-up");
  });
});

describe("primeSessionMemoryCache AMR write-through", () => {
  it("stores the session AMR on the turbo context", () => {
    const verifiedAt = new Date().toISOString();
    primeSessionMemoryCache(
      "primed-session",
      { _id: "user-primed", role: "admin" } as never,
      null,
      ["pwd", "mfa"],
      verifiedAt,
    );

    const turbo = getTurboAuthContext("primed-session");
    expect(turbo?.amr).toEqual(["pwd", "mfa"]);
    expect(turbo?.mfaVerifiedAt).toBe(verifiedAt);
  });

  it("warms the turbo context with a stripped user snapshot and tenant", () => {
    primeSessionMemoryCache(
      "login-session-1",
      {
        _id: "user-1",
        email: "admin@example.com",
        role: "admin",
        password: "argon2-hash-must-not-cache",
      } as never,
      "tenant-a" as never,
    );

    const turbo = getTurboAuthContext("login-session-1");
    expect(turbo).not.toBeNull();
    if (!turbo) return;
    expect(turbo.user._id).toBe("user-1");
    expect(turbo.user.role).toBe("admin");
    expect((turbo.user as { password?: string }).password).toBeUndefined();
    expect(turbo.tenantId).toBe("tenant-a");
  });
});

describe("API-key scope enforcement on authentication", () => {
  const rawKey = `sck_${"a".repeat(40)}`;

  function apiKeyData(overrides: Record<string, unknown> = {}) {
    return {
      _id: "key-1",
      name: "unit-key",
      permissions: ["collections:read"],
      scopes: ["read"],
      tenantId: undefined,
      revoked: false,
      expiresAt: undefined,
      ...overrides,
    };
  }

  it("authenticates a read-scoped key on GET", async () => {
    (dbAdapter as any).auth.getApiKey = vi
      .fn()
      .mockResolvedValue({ success: true, data: apiKeyData() });
    const event = createEvent("/api/collections/posts", {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleAuthentication({ event, resolve } as any);

    expect((event.locals.user as any)?.isApiKey).toBe(true);
    expect(resolve).toHaveBeenCalled();
  });

  it("rejects a read-scoped key on POST with API_KEY_SCOPE_DENIED", async () => {
    (dbAdapter as any).auth.getApiKey = vi
      .fn()
      .mockResolvedValue({ success: true, data: apiKeyData() });
    const event = createEvent("/api/collections/posts", {
      method: "POST",
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    const resolve = vi.fn(async () => new Response("OK"));

    const res = await handleAuthentication({ event, resolve } as any);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "API_KEY_SCOPE_DENIED" });
    expect(event.locals.user).toBeNull();
  });

  it("authenticates a write-scoped key on POST", async () => {
    (dbAdapter as any).auth.getApiKey = vi.fn().mockResolvedValue({
      success: true,
      data: apiKeyData({ scopes: ["write"], permissions: ["collections:write"] }),
    });
    const event = createEvent("/api/collections/posts", {
      method: "POST",
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleAuthentication({ event, resolve } as any);

    expect((event.locals.user as any)?.isApiKey).toBe(true);
  });

  it("rejects a write-scoped key on GET", async () => {
    (dbAdapter as any).auth.getApiKey = vi.fn().mockResolvedValue({
      success: true,
      data: apiKeyData({ scopes: ["write"] }),
    });
    const event = createEvent("/api/collections/posts", {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    const resolve = vi.fn(async () => new Response("OK"));

    const res = await handleAuthentication({ event, resolve } as any);

    expect(res.status).toBe(403);
    expect(event.locals.user).toBeNull();
  });
});

describe("primeSessionMemoryCache MFA policy defaults", () => {
  it("defaults the turbo AMR to [pwd] and leaves the policy unknown without roles", () => {
    primeSessionMemoryCache(
      "primed-default-amr",
      { _id: "user-primed-default", role: "editor" } as never,
      null,
    );

    const turbo = getTurboAuthContext("primed-default-amr");
    expect(turbo?.amr).toEqual(["pwd"]);
    expect(turbo?.mfaPolicyKnown).toBe(false);
    expect(turbo?.mfaSatisfied).toBe(false);
  });

  it("marks the MFA policy known and evaluates satisfaction when roles are supplied", () => {
    const verifiedAt = "2026-01-04T00:00:00.000Z";
    primeSessionMemoryCache(
      "primed-with-roles",
      MFA_USER as never,
      null,
      ["pwd", "mfa"],
      verifiedAt,
      [MFA_ROLE] as never,
    );

    const turbo = getTurboAuthContext("primed-with-roles");
    expect(turbo?.mfaPolicyKnown).toBe(true);
    expect(turbo?.mfaSatisfied).toBe(true);
    expect(turbo?.amr).toEqual(["pwd", "mfa"]);
    expect(turbo?.mfaVerifiedAt).toBe(verifiedAt);
  });

  it("preserves an existing cached interactive MFA AMR when re-primed without AMR", () => {
    const verifiedAt = "2026-01-04T01:02:03.000Z";
    primeSessionMemoryCache(
      "primed-preserve-amr",
      MFA_USER as never,
      null,
      ["pwd", "mfa"],
      verifiedAt,
    );
    primeSessionMemoryCache("primed-preserve-amr", MFA_USER as never, null);

    const turbo = getTurboAuthContext("primed-preserve-amr");
    expect(turbo?.amr).toEqual(["pwd", "mfa"]);
    expect(turbo?.mfaVerifiedAt).toBe(verifiedAt);
  });
});

describe("setTurboAuthContext MFA satisfaction computation", () => {
  it("computes mfaSatisfied from the role policy when mfaPolicyKnown is omitted", () => {
    setTurboAuthContext(
      "turbo-satisfied-false",
      MFA_USER as never,
      [MFA_ROLE] as never,
      "tenant-a" as never,
      undefined,
      undefined,
      { amr: ["pwd"] },
    );
    const unsatisfied = getTurboAuthContext("turbo-satisfied-false");
    expect(unsatisfied?.mfaPolicyKnown).toBe(true);
    expect(unsatisfied?.mfaSatisfied).toBe(false);

    setTurboAuthContext(
      "turbo-satisfied-true",
      MFA_USER as never,
      [MFA_ROLE] as never,
      "tenant-a" as never,
      undefined,
      undefined,
      { amr: ["pwd", "mfa"] },
    );
    const satisfied = getTurboAuthContext("turbo-satisfied-true");
    expect(satisfied?.mfaPolicyKnown).toBe(true);
    expect(satisfied?.mfaSatisfied).toBe(true);
  });
});

describe("warm turbo hydration of session AMR", () => {
  it("copies turbo AMR and verification time onto locals in handleTurboGet", async () => {
    const verifiedAt = "2026-01-06T12:00:00.000Z";
    warmTurbo("turbo-amr-hydrate", ["pwd", "mfa"], verifiedAt);
    const event = createEvent("/api/collections/posts", { sessionCookie: "turbo-amr-hydrate" });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleTurboGet({ event, resolve } as any);

    expect((event.locals as any).__turboAuth).toBe(true);
    expect((event.locals as any).sessionAmr).toEqual(["pwd", "mfa"]);
    expect((event.locals as any).mfaVerifiedAt).toBe(verifiedAt);
  });

  it("copies primed turbo AMR and verification time onto locals in handleAuthentication", async () => {
    const verifiedAt = "2026-01-07T08:09:10.000Z";
    primeSessionMemoryCache(
      "auth-amr-hydrate",
      MFA_USER as never,
      "tenant-a" as never,
      ["pwd", "mfa"],
      verifiedAt,
      [MFA_ROLE] as never,
    );
    const event = createEvent("/api/collections/posts", { sessionCookie: "auth-amr-hydrate" });
    const resolve = vi.fn(async () => new Response("OK"));

    await handleAuthentication({ event, resolve } as any);

    expect((event.locals as any).__turboAuth).toBe(true);
    expect((event.locals as any).sessionAmr).toEqual(["pwd", "mfa"]);
    expect((event.locals as any).mfaVerifiedAt).toBe(verifiedAt);
    expect(event.locals.user?._id).toBe(MFA_USER._id);
  });
});
