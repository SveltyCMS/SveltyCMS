/**
 * @file tests/unit/routes/setup-page-server.test.ts
 * @description Unit tests for the `/setup` page load (`+page.server.ts`).
 *
 * Setup-state detection, the setup service module and the session-cookie helpers
 * are boundaries and are mocked; the route's redirect, load contract, and form-
 * action access/token gate run for real.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getSetupState: vi.fn<() => Promise<string>>(),
  invalidateSetupCache: vi.fn<(isSetup?: boolean, isComplete?: boolean) => void>(),
  clearAllSessionCookies: vi.fn<(cookies: unknown, path?: string) => void>(),
  testDatabaseConnection: vi.fn(),
  seedDatabase: vi.fn(),
  completeSetup: vi.fn(),
  testEmailConnection: vi.fn(),
  testRedisConnection: vi.fn(),
}));

vi.mock("@utils/server/setup-check", () => ({
  SetupState: {
    MISSING_CONFIG: "MISSING_CONFIG",
    MISSING_ADMIN: "MISSING_ADMIN",
    COMPLETE: "COMPLETE",
  },
  getSetupState: () => h.getSetupState(),
  invalidateSetupCache: (a?: boolean, b?: boolean) => h.invalidateSetupCache(a, b),
}));

vi.mock("@src/services/setup/setup.server", () => ({
  testDatabaseConnection: (...args: unknown[]) => h.testDatabaseConnection(...args),
  seedDatabase: (...args: unknown[]) => h.seedDatabase(...args),
  completeSetup: (...args: unknown[]) => h.completeSetup(...args),
  testEmailConnection: (...args: unknown[]) => h.testEmailConnection(...args),
  testRedisConnection: (...args: unknown[]) => h.testRedisConnection(...args),
}));

vi.mock("@utils/security/session-cookie", () => ({
  clearAllSessionCookies: (cookies: unknown, path?: string) =>
    h.clearAllSessionCookies(cookies, path),
}));

vi.mock("@src/databases/auth/constants", () => ({
  getSessionCookieName: (isSecure: boolean) =>
    isSecure ? "__Host-auth_sessions" : "auth_sessions",
  isSecureCookieContext: (protocol: string, hostname: string) =>
    protocol === "https:" && hostname !== "localhost",
}));

import { load, actions } from "../../../src/routes/setup/+page.server";
import { createSetupTokenProof } from "../../../src/services/setup/setup-token.server";

type SetupLoadEvent = Parameters<typeof load>[0];

function makeLoadEvent(): SetupLoadEvent {
  return {
    locals: { theme: "dark", darkMode: true },
    cookies: { get: () => undefined, set: vi.fn() },
    url: new URL("https://cms.example.test/setup"),
    getClientAddress: () => "127.0.0.1",
  } as unknown as SetupLoadEvent;
}

const ORIGINAL_SETUP_TOKEN = process.env.SETUP_TOKEN;
const ORIGINAL_ALLOW_REMOTE_SETUP = process.env.ALLOW_REMOTE_SETUP;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.SETUP_TOKEN;
  delete process.env.ALLOW_REMOTE_SETUP;
  h.getSetupState.mockResolvedValue("MISSING_ADMIN");
});

afterEach(() => {
  if (ORIGINAL_SETUP_TOKEN === undefined) delete process.env.SETUP_TOKEN;
  else process.env.SETUP_TOKEN = ORIGINAL_SETUP_TOKEN;
  if (ORIGINAL_ALLOW_REMOTE_SETUP === undefined) delete process.env.ALLOW_REMOTE_SETUP;
  else process.env.ALLOW_REMOTE_SETUP = ORIGINAL_ALLOW_REMOTE_SETUP;
});

describe("/setup +page.server load", () => {
  it("redirects to /login when setup is already complete", async () => {
    h.getSetupState.mockResolvedValue("COMPLETE");

    await expect(load(makeLoadEvent())).rejects.toMatchObject({
      status: 302,
      location: "/login",
    });
    expect(h.clearAllSessionCookies).not.toHaveBeenCalled();
  });

  it("exchanges a valid setup token for a proof cookie and strips it from the URL", async () => {
    process.env.SETUP_TOKEN = "a".repeat(32);
    const set = vi.fn();
    try {
      const event = {
        ...makeLoadEvent(),
        cookies: { set },
        url: new URL(`https://cms.example.test/setup?setup_token=${process.env.SETUP_TOKEN}`),
      } as unknown as SetupLoadEvent;

      await expect(load(event)).rejects.toMatchObject({ status: 303, location: "/setup" });
      expect(set).toHaveBeenCalledWith(
        "setup_token",
        expect.any(String),
        expect.objectContaining({
          path: "/",
          httpOnly: true,
          sameSite: "strict",
          secure: true,
        }),
      );
    } finally {
      delete process.env.SETUP_TOKEN;
    }
  });

  it("opens the token exchange from loopback when SETUP_TOKEN is configured", async () => {
    process.env.SETUP_TOKEN = "a".repeat(32);
    const set = vi.fn();
    const event = {
      ...makeLoadEvent(),
      cookies: { set },
      url: new URL(`https://cms.example.test/setup?setup_token=${process.env.SETUP_TOKEN}`),
    } as unknown as SetupLoadEvent;

    await expect(load(event)).rejects.toMatchObject({ status: 303, location: "/setup" });
    expect(set).toHaveBeenCalledWith("setup_token", expect.any(String), expect.any(Object));
  });

  it("fails closed on a remote wizard load with no SETUP_TOKEN, before token exchange", async () => {
    const set = vi.fn();
    const event = {
      ...makeLoadEvent(),
      cookies: { set },
      getClientAddress: () => "203.0.113.10",
      url: new URL("https://cms.example.test/setup?setup_token=attacker-supplied"),
    } as unknown as SetupLoadEvent;

    await expect(load(event)).rejects.toMatchObject({
      status: 403,
      code: "SETUP_REMOTE_BLOCKED",
    });
    expect(set).not.toHaveBeenCalled();
  });

  it("returns the setup page contract while setup is incomplete", async () => {
    const data = (await load(makeLoadEvent())) as {
      theme: string;
      darkMode: boolean;
      origin: string;
      availableLanguages: string[];
      settings: { PKG_VERSION: string };
    };

    expect(data).toMatchObject({
      theme: "dark",
      darkMode: true,
      // The wizard seeds its production URL from this value.
      origin: "https://cms.example.test",
      settings: { PKG_VERSION: expect.any(String) },
    });
    expect(Array.isArray(data.availableLanguages)).toBe(true);
    expect(data.availableLanguages).toEqual(expect.arrayContaining(["en", "de"]));
    expect(h.clearAllSessionCookies).toHaveBeenCalledWith(expect.anything(), "/");
  });

  it("reports the token gate closed and the rejection for a wrong token", async () => {
    process.env.SETUP_TOKEN = "a".repeat(32);
    const event = {
      ...makeLoadEvent(),
      url: new URL("https://cms.example.test/setup?setup_token=wrong-token-value"),
    } as unknown as SetupLoadEvent;

    const data = (await load(event)) as {
      setupTokenRequired: boolean;
      setupUnlocked: boolean;
      setupTokenRejected: boolean;
    };

    expect(data.setupTokenRequired).toBe(true);
    expect(data.setupUnlocked).toBe(false);
    expect(data.setupTokenRejected).toBe(true);
  });

  it("reports the gate open when the request carries a valid proof cookie", async () => {
    process.env.SETUP_TOKEN = "a".repeat(32);
    const proof = createSetupTokenProof(process.env.SETUP_TOKEN);
    const event = {
      ...makeLoadEvent(),
      cookies: { get: () => proof, set: vi.fn() },
    } as unknown as SetupLoadEvent;

    const data = (await load(event)) as {
      setupTokenRequired: boolean;
      setupUnlocked: boolean;
      setupTokenRejected: boolean;
    };

    expect(data.setupTokenRequired).toBe(true);
    expect(data.setupUnlocked).toBe(true);
    expect(data.setupTokenRejected).toBe(false);
  });

  it("reports the gate closed without a rejection when no token was supplied", async () => {
    process.env.SETUP_TOKEN = "a".repeat(32);

    const data = (await load(makeLoadEvent())) as {
      setupTokenRequired: boolean;
      setupUnlocked: boolean;
      setupTokenRejected: boolean;
    };

    expect(data.setupTokenRequired).toBe(true);
    expect(data.setupUnlocked).toBe(false);
    expect(data.setupTokenRejected).toBe(false);
  });

  it("keeps the gate open when no SETUP_TOKEN is configured", async () => {
    const data = (await load(makeLoadEvent())) as {
      setupTokenRequired: boolean;
      setupUnlocked: boolean;
      setupTokenRejected: boolean;
    };

    expect(data.setupTokenRequired).toBe(false);
    expect(data.setupUnlocked).toBe(true);
    expect(data.setupTokenRejected).toBe(false);
  });
});

describe("/setup +page.server actions hardening", () => {
  it("returns fail(400) when JSON form fields are missing or malformed", async () => {
    const badFd = new FormData();
    badFd.set("config", "{broken");

    const res = (await actions.testDatabase({
      request: { formData: async () => badFd },
      getClientAddress: () => "127.0.0.1",
    } as any)) as { status?: number; data?: { success?: boolean; error?: string } };

    expect(res.status).toBe(400);
    expect(res.data?.success).toBe(false);
    expect(h.testDatabaseConnection).not.toHaveBeenCalled();
  });

  it("reads password (with fallback to legacy security field) in testRedis", async () => {
    h.testRedisConnection.mockResolvedValue({ success: true });
    const fd = new FormData();
    fd.set("host", "redis.internal");
    fd.set("port", "6380");
    fd.set("password", "secret-pass");

    await actions.testRedis({
      request: { formData: async () => fd },
      getClientAddress: () => "127.0.0.1",
    } as any);
    expect(h.testRedisConnection).toHaveBeenCalledWith("redis.internal", 6380, "secret-pass");
  });

  it("blocks a direct form-action POST from a remote address", async () => {
    // Actions run before `load`: a direct POST /setup?/completeSetup must not
    // bypass the loopback gate and claim the first administrator.
    const fd = new FormData();
    fd.set("data", JSON.stringify({ database: {}, admin: {} }));

    await expect(
      actions.completeSetup({
        request: { formData: async () => fd },
        cookies: { get: () => undefined, set: vi.fn() },
        url: new URL("https://cms.example.test/setup"),
        getClientAddress: () => "203.0.113.10",
      } as any),
    ).rejects.toMatchObject({ status: 403, code: "SETUP_REMOTE_BLOCKED" });
    expect(h.completeSetup).not.toHaveBeenCalled();
  });

  it("requires the configured setup token for testEmail, testRedis, and installDriver", async () => {
    process.env.SETUP_TOKEN = "a".repeat(32);
    const fd = new FormData();
    const event = {
      request: { formData: async () => fd },
      cookies: { get: () => undefined },
      getClientAddress: () => "127.0.0.1",
    } as any;

    for (const action of [actions.testEmail, actions.testRedis, actions.installDriver]) {
      const res = (await action(event)) as { status?: number };
      expect(res.status).toBe(403);
    }
    expect(h.testEmailConnection).not.toHaveBeenCalled();
    expect(h.testRedisConnection).not.toHaveBeenCalled();
  });

  it("sets path: '/' on the session cookie and invalidates setup cache in completeSetup", async () => {
    h.completeSetup.mockResolvedValue({
      success: true,
      sessionCookie: { value: "tok-123", attributes: { httpOnly: true } },
    });
    const fd = new FormData();
    fd.set("data", JSON.stringify({ database: { type: "sqlite" }, admin: { email: "a@b.co" } }));
    const setCookie = vi.fn();

    await actions.completeSetup({
      request: { formData: async () => fd },
      cookies: { set: setCookie },
      url: new URL("https://cms.example.test/setup"),
      getClientAddress: () => "127.0.0.1",
    } as any);

    expect(setCookie).toHaveBeenCalledWith(
      "__Host-auth_sessions",
      "tok-123",
      expect.objectContaining({ path: "/", secure: true, sameSite: "strict" }),
    );
    expect(h.invalidateSetupCache).toHaveBeenCalledWith(false, true);
  });
});
