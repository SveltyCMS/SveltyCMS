/**
 * @file tests/unit/auth/ws-mfa-amr.test.ts
 * @description Regression tests for WebSocket upgrade AMR enforcement: session-cookie
 * upgrades must satisfy role-mandated MFA with an interactive AMR factor.
 *
 * ### Features:
 * - Rejects session upgrades when the role mandates MFA and the session AMR is non-interactive
 * - Accepts session upgrades with `mfa` / `webauthn` AMR
 * - Fails closed when the role MFA policy lookup throws
 * - Leaves bearer/API-key (machine credential) upgrades unaffected
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAllConnections, upgrade, type WsUpgradeContext } from "@src/hooks.ws";

const authMocks = vi.hoisted(() => ({
  resolveSessionForWebSocket: vi.fn(),
  resolveBearerTokenForWebSocket: vi.fn(),
}));

const mfaMocks = vi.hoisted(() => ({
  resolveRoleMfaRequirement: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/services/core/settings-service", () => ({
  loadSettingsCache: vi.fn().mockResolvedValue(undefined),
  getPrivateSettingSync: vi.fn().mockReturnValue(undefined),
}));

vi.mock("@src/hooks/handle-authentication", () => authMocks);

vi.mock("@utils/server/mfa-policy.server", () => mfaMocks);

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn().mockReturnValue(false),
}));

const SESSION_USER = {
  _id: "u-ws-mfa",
  email: "ws-mfa@test.com",
  role: "admin",
  isAdmin: true,
  tenantId: "t1",
};

const ROLE_REQUIRES_MFA = {
  mfaRequired: true,
  roles: [{ _id: "admin", name: "Administrator", permissions: [], mfaRequired: true }],
};

function sessionCtx(): WsUpgradeContext {
  return {
    url: "http://localhost/ws",
    headers: {
      origin: "http://localhost",
      cookie: "auth_sessions=valid-session",
    },
    clientIp: "203.0.113.77",
  };
}

describe("WebSocket upgrade role-mandated MFA enforcement", () => {
  beforeEach(() => {
    closeAllConnections();
    process.env.RATE_LIMITER_WEBSOCKETS_MAX_CONNECTIONS = "100";
    process.env.TEST_MODE = "false";
    process.env.NODE_ENV = "production";

    authMocks.resolveSessionForWebSocket.mockReset();
    authMocks.resolveBearerTokenForWebSocket.mockReset();
    mfaMocks.resolveRoleMfaRequirement.mockReset();

    authMocks.resolveSessionForWebSocket.mockResolvedValue({
      ok: true,
      user: SESSION_USER,
      tenantId: "t1",
      amr: ["pwd"],
    });
    authMocks.resolveBearerTokenForWebSocket.mockResolvedValue({ ok: false });
    mfaMocks.resolveRoleMfaRequirement.mockResolvedValue(ROLE_REQUIRES_MFA);
  });

  afterEach(() => {
    closeAllConnections();
    process.env.TEST_MODE = "false";
  });

  it("rejects a session upgrade when the role mandates MFA and AMR lacks an interactive factor", async () => {
    const result = await upgrade(sessionCtx());

    expect(result).toBe(false);
    expect(mfaMocks.resolveRoleMfaRequirement).toHaveBeenCalledWith(SESSION_USER, {
      tenantId: "t1",
    });
  });

  it("rejects non-interactive AMR markers (pwd/otp/trusted_device)", async () => {
    authMocks.resolveSessionForWebSocket.mockResolvedValueOnce({
      ok: true,
      user: SESSION_USER,
      tenantId: "t1",
      amr: ["pwd", "otp", "trusted_device"],
    });

    await expect(upgrade(sessionCtx())).resolves.toBe(false);
  });

  it("accepts a session upgrade when role-mandated MFA is satisfied by the mfa AMR", async () => {
    authMocks.resolveSessionForWebSocket.mockResolvedValueOnce({
      ok: true,
      user: SESSION_USER,
      tenantId: "t1",
      amr: ["pwd", "mfa"],
    });

    const result = await upgrade(sessionCtx());
    expect(result).not.toBe(false);
    if (result) {
      expect(result.profile._id).toBe("u-ws-mfa");
      expect(result.tenantId).toBe("t1");
    }
  });

  it("accepts a session upgrade when role-mandated MFA is satisfied by the webauthn AMR", async () => {
    authMocks.resolveSessionForWebSocket.mockResolvedValueOnce({
      ok: true,
      user: SESSION_USER,
      tenantId: "t1",
      amr: ["webauthn"],
    });

    await expect(upgrade(sessionCtx())).resolves.not.toBe(false);
  });

  it("accepts a session upgrade without AMR when the role does not mandate MFA", async () => {
    mfaMocks.resolveRoleMfaRequirement.mockResolvedValueOnce({
      mfaRequired: false,
      roles: [{ _id: "editor", name: "Editor", permissions: [], mfaRequired: false }],
    });

    await expect(upgrade(sessionCtx())).resolves.not.toBe(false);
  });

  it("fails closed when the role MFA policy lookup throws", async () => {
    mfaMocks.resolveRoleMfaRequirement.mockRejectedValueOnce(new Error("role catalog unavailable"));

    await expect(upgrade(sessionCtx())).resolves.toBe(false);
  });

  it("does not apply role MFA checks to bearer/API-key upgrades", async () => {
    authMocks.resolveBearerTokenForWebSocket.mockResolvedValueOnce({
      ok: true,
      user: {
        _id: "apikey:k1",
        email: "apikey:sck_test@system.internal",
        role: "admin",
        isAdmin: true,
      },
      tenantId: "t1",
    });

    const result = await upgrade({
      url: "http://localhost/ws",
      headers: {
        authorization: "Bearer sck_machine_token_1234567890123456",
      },
      clientIp: "203.0.113.78",
    });

    expect(result).not.toBe(false);
    expect(authMocks.resolveSessionForWebSocket).not.toHaveBeenCalled();
    expect(mfaMocks.resolveRoleMfaRequirement).not.toHaveBeenCalled();
  });
});
