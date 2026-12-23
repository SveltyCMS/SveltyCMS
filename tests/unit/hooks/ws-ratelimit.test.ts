/**
 * @file tests/unit/hooks/ws-ratelimit.test.ts
 * @description Unit tests for WebSocket rate limiting and peer address resolution.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { upgrade, open, close, closeAllConnections, type WsUpgradeContext } from "@src/hooks.ws";

vi.mock("@src/databases/db", () => ({
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/services/core/settings-service", () => ({
  loadSettingsCache: vi.fn().mockResolvedValue(undefined),
  getPrivateSettingSync: vi.fn().mockImplementation((key) => {
    if (key === "RATE_LIMITER_WEBSOCKETS_MAX_CONNECTIONS") return "2";
    if (key === "TEST_API_SECRET") return "secret-123";
    return undefined;
  }),
}));

vi.mock("@src/hooks/handle-authentication", () => ({
  resolveSessionForWebSocket: vi.fn().mockResolvedValue({
    ok: true,
    user: { _id: "user-1", email: "u@example.com", role: "admin", isAdmin: true },
    isSecure: false,
  }),
  resolveBearerTokenForWebSocket: vi.fn().mockResolvedValue({ ok: false }),
}));

vi.mock("@utils/server/mfa-policy.server", () => ({
  resolveRoleMfaRequirement: vi.fn().mockResolvedValue({ mfaRequired: false, roles: [] }),
}));

// Single-tenant by default: the hostname cannot select a tenant, so any tenant
// chosen by an upgrade must come from the resolved session or the test bypass.
vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn().mockReturnValue(false),
}));

describe("WebSocket IP Resolution & Rate Limiting", () => {
  beforeEach(() => {
    closeAllConnections();
    process.env.RATE_LIMITER_WEBSOCKETS_MAX_CONNECTIONS = "2";
    process.env.TEST_MODE = "false";
    process.env.NODE_ENV = "production";
  });

  afterEach(() => {
    closeAllConnections();
    process.env.TEST_MODE = "false";
  });

  it("prefers a transport-supplied clientIp over other address sources", async () => {
    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        origin: "http://localhost",
        cookie: "auth_sessions=valid-session",
      },
      clientIp: "203.0.113.7",
      getClientAddress: () => "198.51.100.5",
      socket: { remoteAddress: "198.51.100.6" },
    };

    const result = await upgrade(ctx);
    expect(result).not.toBe(false);
    if (result) {
      expect(result.clientIp).toBe("203.0.113.7");
    }
  });

  it("ignores the x-tenant-id header outside the authorized test bypass", async () => {
    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        origin: "http://localhost",
        cookie: "auth_sessions=valid-session",
        "x-tenant-id": "attacker-tenant",
      },
      clientIp: "203.0.113.8",
    };

    const result = await upgrade(ctx);
    expect(result).not.toBe(false);
    if (result) {
      expect(result.tenantId).toBe("default");
      expect(result.tenantId).not.toBe("attacker-tenant");
    }
  });

  it("still honours the x-tenant-id header with a valid test secret", async () => {
    process.env.TEST_MODE = "true";

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        origin: "http://localhost",
        cookie: "auth_sessions=valid-session",
        "x-tenant-id": "tenant-a",
        "x-test-secret": "secret-123",
      },
      clientIp: "203.0.113.9",
    };

    const result = await upgrade(ctx);
    expect(result).not.toBe(false);
    if (result) {
      expect(result.tenantId).toBe("tenant-a");
    }
  });

  it("does not trust spoofed x-forwarded-for header and uses transport address", async () => {
    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        origin: "http://localhost",
        "x-forwarded-for": "1.2.3.4, 5.6.7.8",
        cookie: "auth_sessions=valid-session",
      },
      getClientAddress: () => "198.51.100.5",
    };

    const result = await upgrade(ctx);
    expect(result).not.toBe(false);
    if (result) {
      expect(result.clientIp).toBe("198.51.100.5");
      expect(result.clientIp).not.toBe("1.2.3.4");
    }
  });

  it("does not default missing header to 127.0.0.1 (defaults to unknown)", async () => {
    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        origin: "http://localhost",
        cookie: "auth_sessions=valid-session",
      },
    };

    const result = await upgrade(ctx);
    expect(result).not.toBe(false);
    if (result) {
      expect(result.clientIp).toBe("unknown");
      expect(result.clientIp).not.toBe("127.0.0.1");
    }
  });

  it("enforces max connections per IP using verified peer address", async () => {
    const ip = "198.51.100.42";
    const fakeSocket1 = { close: vi.fn() };
    const fakeSocket2 = { close: vi.fn() };

    open(fakeSocket1, ip);
    open(fakeSocket2, ip);

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        origin: "http://localhost",
        cookie: "auth_sessions=valid-session",
      },
      getClientAddress: () => ip,
    };

    const result = await upgrade(ctx);
    expect(result).toBe(false);
  });

  it("frees a per-IP slot when a tracked socket closes", async () => {
    const ip = "198.51.100.43";
    const first = { close: vi.fn() };
    const second = { close: vi.fn() };
    open(first, ip);
    open(second, ip);

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: { origin: "http://localhost", cookie: "auth_sessions=valid-session" },
      getClientAddress: () => ip,
    };

    expect(await upgrade(ctx)).toBe(false);
    close(first);
    expect(await upgrade(ctx)).not.toBe(false);
  });

  it("counts a socket once even if open() is repeated, and ignores untracked close()", async () => {
    const ip = "198.51.100.44";
    const socket = { close: vi.fn() };
    open(socket, ip);
    open(socket, ip);
    close({ close: vi.fn(), clientIp: ip } as never);

    const other = { close: vi.fn() };
    open(other, ip);

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: { origin: "http://localhost", cookie: "auth_sessions=valid-session" },
      getClientAddress: () => ip,
    };
    // Two distinct tracked sockets == the configured maximum of 2.
    expect(await upgrade(ctx)).toBe(false);
  });

  it("does not accept the test secret from the query string", async () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "secret-123";
    const authMod = await import("@src/hooks/handle-authentication");
    vi.mocked(authMod.resolveSessionForWebSocket).mockResolvedValueOnce({ ok: false } as never);

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws?secret=secret-123&tenantId=tenant-a",
      headers: { origin: "http://localhost" },
      clientIp: "203.0.113.50",
    };

    // No session and no header secret: the query-string secret must not mint a system profile.
    expect(await upgrade(ctx)).toBe(false);
    delete process.env.TEST_API_SECRET;
  });

  it("rejects cookie authentication when Origin header is empty", async () => {
    const authMod = await import("@src/hooks/handle-authentication");
    vi.mocked(authMod.resolveSessionForWebSocket).mockClear();

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        cookie: "auth_sessions=valid-session",
      },
      getClientAddress: () => "198.51.100.20",
    };

    const result = await upgrade(ctx);
    expect(result).toBe(false);
    expect(authMod.resolveSessionForWebSocket).not.toHaveBeenCalled();
  });

  it("accepts Authorization: Bearer authentication when Origin header is empty", async () => {
    const authMod = await import("@src/hooks/handle-authentication");
    vi.mocked(authMod.resolveSessionForWebSocket).mockClear();
    vi.mocked(authMod.resolveBearerTokenForWebSocket).mockResolvedValueOnce({
      ok: true,
      user: {
        _id: "apikey:k1",
        email: "apikey:sck_test@system.internal",
        role: "guest",
        permissions: ["read:collection:posts"],
      } as never,
      tenantId: "t1",
    });

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        authorization: "Bearer sck_non_browser_machine_token_1234567890123456",
      },
      getClientAddress: () => "198.51.100.21",
    };

    const result = await upgrade(ctx);
    expect(result).not.toBe(false);
    expect(authMod.resolveSessionForWebSocket).not.toHaveBeenCalled();
    expect(authMod.resolveBearerTokenForWebSocket).toHaveBeenCalledTimes(1);
    if (result) {
      expect(result.profile._id).toBe("apikey:k1");
      expect(result.tenantId).toBe("t1");
    }
  });

  it("rejects invalid Authorization: Bearer authentication when Origin header is empty", async () => {
    const authMod = await import("@src/hooks/handle-authentication");
    vi.mocked(authMod.resolveBearerTokenForWebSocket).mockResolvedValueOnce({ ok: false });

    const ctx: WsUpgradeContext = {
      url: "http://localhost/ws",
      headers: {
        authorization: "Bearer invalid-token",
      },
      getClientAddress: () => "198.51.100.22",
    };

    const result = await upgrade(ctx);
    expect(result).toBe(false);
  });
});
