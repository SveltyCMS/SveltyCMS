/**
 * @file tests/unit/api/auth-2fa-reauth.test.ts
 * @description Hardening contract for the 2FA handler actions:
 * enrollment ignores client-supplied secrets and requires a verification code,
 * and regenerating backup codes requires either a valid session-bound reauth
 * token or the account password.
 *
 * Features:
 * - Enable/verify-setup rejects missing codes and unreadable JSON bodies
 * - complete2FASetup receives the server-stored secret path (empty secret, no client backup codes)
 * - Backup-code regeneration enforces reauth-or-password and maps failures to API errors
 *
 * Boundaries mocked: TwoFactorAuthService, verifyPassword, and the settings secret.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";
import type { LocalCMS } from "@src/services/sdk";
import type { User } from "@src/databases/auth/types";
import { signReauthToken } from "@utils/server/session-reauth.server";

const mocks = vi.hoisted(() => {
  const service = {
    verify2FA: vi.fn(),
    initiate2FASetup: vi.fn(),
    complete2FASetup: vi.fn(),
    disable2FA: vi.fn(),
    get2FAStatus: vi.fn(),
    regenerateBackupCodes: vi.fn(),
  };
  return {
    service,
    verifyPassword: vi.fn(),
    getUserById: vi.fn(),
    getPrivateSettingSync: vi.fn((key: string) =>
      key === "JWT_SECRET_KEY" ? "unit-2fa-secret" : undefined,
    ),
  };
});

vi.mock("@src/databases/auth/two-factor-auth", () => ({
  TwoFactorAuthService: vi.fn().mockImplementation(function () {
    return mocks.service;
  }),
  getDefaultTwoFactorAuthService: vi.fn(() => mocks.service),
}));
vi.mock("@src/databases/auth", () => ({ verifyPassword: mocks.verifyPassword }));
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: mocks.getPrivateSettingSync,
  getPublicSettingSync: vi.fn(() => undefined),
  loadSettingsCache: vi.fn(async () => ({ public: {}, private: {} })),
}));

import { handle2FARoutes } from "@src/routes/api/[...path]/handlers/auth-2fa";

const TENANT = "t1" as never;
const USER = { _id: "user-1", email: "user@test.com" };

function makeCms(passwordHash: string | null): LocalCMS {
  mocks.getUserById.mockResolvedValue(
    passwordHash ? { success: true, data: { password: passwordHash } } : { success: false },
  );
  return { auth: { getUserById: mocks.getUserById }, db: { auth: {} } } as unknown as LocalCMS;
}

async function call2fa(
  event: Parameters<typeof handle2FARoutes>[0],
  cms: LocalCMS,
  action: string,
  user: Record<string, unknown> = USER,
) {
  return handle2FARoutes(event, cms, TENANT, user as unknown as User, ["auth", "2fa", action]);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyPassword.mockResolvedValue(false);
  mocks.service.get2FAStatus.mockResolvedValue({ enabled: true, backupCodesRemaining: 3 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("2FA enable hardening", () => {
  it("rejects enable requests without a verification code", async () => {
    const event = createMockRequestEvent({ method: "POST", path: "auth/2fa/enable", body: {} });

    await expect(call2fa(event, makeCms(null), "enable")).rejects.toMatchObject({
      status: 400,
      code: "VALIDATION_FAILED",
      message: "Verification code is required",
    });
    expect(mocks.service.complete2FASetup).not.toHaveBeenCalled();
  });

  it("treats an unreadable JSON body as an empty body", async () => {
    const event = createMockRequestEvent({ method: "POST", path: "auth/2fa/enable", body: {} });
    (event.request as unknown as { json: ReturnType<typeof vi.fn> }).json = vi
      .fn()
      .mockRejectedValue(new SyntaxError("Unexpected end of JSON input"));

    await expect(call2fa(event, makeCms(null), "enable")).rejects.toMatchObject({
      status: 400,
      code: "VALIDATION_FAILED",
    });
  });

  it("ignores client-supplied secret and backup codes and uses the verification code", async () => {
    mocks.service.complete2FASetup.mockResolvedValue(true);
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/2fa/enable",
      body: { code: "123456", secret: "ATTACKER-SECRET", backupCodes: ["evil-code"] },
    });

    const response = await call2fa(event, makeCms(null), "enable");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: { success: true } });
    expect(mocks.service.complete2FASetup).toHaveBeenCalledWith("user-1", "", "123456", [], TENANT);
  });

  it("accepts verificationCode as an alternative field and rejects an invalid code", async () => {
    mocks.service.complete2FASetup.mockResolvedValueOnce(true);
    const accepted = await call2fa(
      createMockRequestEvent({
        method: "POST",
        path: "auth/2fa/verify-setup",
        body: { verificationCode: "654321" },
      }),
      makeCms(null),
      "verify-setup",
    );
    expect(accepted.status).toBe(200);
    expect(mocks.service.complete2FASetup).toHaveBeenCalledWith("user-1", "", "654321", [], TENANT);

    mocks.service.complete2FASetup.mockResolvedValueOnce(false);
    await expect(
      call2fa(
        createMockRequestEvent({
          method: "POST",
          path: "auth/2fa/verify-setup",
          body: { code: "000000" },
        }),
        makeCms(null),
        "verify-setup",
      ),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_CODE" });
  });
});

describe("2FA backup-code regeneration reauth", () => {
  it("requires a password or reauth proof", async () => {
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/2fa/regenerate-backup-codes",
      body: {},
    });

    await expect(
      call2fa(event, makeCms("stored-hash"), "regenerate-backup-codes"),
    ).rejects.toMatchObject({ status: 401, code: "REAUTH_REQUIRED" });
  });

  it("treats an unreadable JSON body as a passwordless request", async () => {
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/2fa/backup-codes",
      body: {},
    });
    (event.request as unknown as { json: ReturnType<typeof vi.fn> }).json = vi
      .fn()
      .mockRejectedValue(new SyntaxError("bad json"));

    await expect(call2fa(event, makeCms("stored-hash"), "backup-codes")).rejects.toMatchObject({
      status: 401,
      code: "REAUTH_REQUIRED",
    });
  });

  it("rejects an invalid password", async () => {
    mocks.verifyPassword.mockResolvedValueOnce(false);
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/2fa/backup-codes",
      body: { password: "wrong-password" },
    });

    await expect(call2fa(event, makeCms("stored-hash"), "backup-codes")).rejects.toMatchObject({
      status: 401,
      code: "INVALID_PASSWORD",
    });
    expect(mocks.verifyPassword).toHaveBeenCalledWith("stored-hash", "wrong-password");
    expect(mocks.service.regenerateBackupCodes).not.toHaveBeenCalled();
  });

  it("regenerates backup codes after a valid password", async () => {
    mocks.verifyPassword.mockResolvedValueOnce(true);
    mocks.service.regenerateBackupCodes.mockResolvedValueOnce(["CODE-1", "CODE-2"]);
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/2fa/backup-codes",
      body: { password: "correct-password" },
    });

    const response = await call2fa(event, makeCms("stored-hash"), "backup-codes");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: ["CODE-1", "CODE-2"] });
    expect(mocks.service.regenerateBackupCodes).toHaveBeenCalledWith("user-1", TENANT);
  });

  it("accepts a valid session-bound reauth token without a password", async () => {
    mocks.service.regenerateBackupCodes.mockResolvedValueOnce(["FRESH"]);
    const exp = Date.now() + 60_000;
    const token = signReauthToken("user-1", "sess-1", exp);
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/2fa/regenerate-backup-codes",
      body: {},
      headers: { "x-reauth-token": token },
      locals: { session_id: "sess-1" },
    });

    const response = await call2fa(event, makeCms("stored-hash"), "regenerate-backup-codes");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: ["FRESH"] });
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
  });

  it("maps regenerate failures to 400 BACKUP_CODES_REGENERATE_FAILED", async () => {
    mocks.verifyPassword.mockResolvedValueOnce(true);
    mocks.service.regenerateBackupCodes.mockRejectedValueOnce(new Error("vault offline"));
    const event = createMockRequestEvent({
      method: "POST",
      path: "auth/2fa/backup-codes",
      body: { password: "correct-password" },
    });

    await expect(call2fa(event, makeCms("stored-hash"), "backup-codes")).rejects.toMatchObject({
      status: 400,
      code: "BACKUP_CODES_REGENERATE_FAILED",
      message: "vault offline",
    });
  });
});
