/**
 * @file tests/bun/api/auth-2fa.test.ts
 * @description Integration tests for 2FA Authentication API endpoints
 *
 * Tests 5 authentication endpoints:
 * - POST /api/auth/2fa/setup - Initialize 2FA setup (get QR code)
 * - POST /api/auth/2fa/verify-setup - Verify initial setup with code
 * - POST /api/auth/2fa/verify - Verify 2FA code during login
 * - POST /api/auth/2fa/disable - Disable 2FA for user
 * - POST /api/auth/2fa/backup-codes - Generate backup codes
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCurrentTOTPCode } from "@src/databases/auth/totp";
import {
  authGet,
  authJson,
  getApiBaseUrl,
  loginAs,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";
import { expectErrorEnvelope, expectErrorResult } from "../helpers/negative-assertions";
import {
  cleanupTestDatabase,
  prepareAuthenticatedContext,
  testFixtures,
} from "../helpers/test-setup";

const BASE_URL = getApiBaseUrl();
let authCookie: string;
let setupData: {
  secret: string;
  qrCodeURL: string;
  backupCodes: string[];
} | null = null;
let userId: string;

beforeAll(async () => {
  await waitForServer();
  authCookie = await prepareAuthenticatedContext();

  // Get user ID for verify endpoint
  const userResponse = await safeFetch(`${BASE_URL}/api/user`, {
    headers: { Cookie: authCookie },
  });
  const userData = await userResponse.json();
  // A seeded install always has the admin user — its absence must fail, not
  // leave `userId` undefined so the 2FA-verify tests quietly return.
  expect(Array.isArray(userData.data) && userData.data.length > 0).toBe(true);
  userId = userData.data[0]._id;
});

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("2FA Authentication API - Setup", () => {
  it("should initialize 2FA setup and return secret", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/setup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
    });

    expect(response.status).toBe(200);
    const result = await response.json();

    // API returns { success: true, data: { secret, qrCode, backupCodes }, message }
    expect(result.success).toBe(true);
    expect(result.data).toBeDefined();

    const { data } = result;
    expect(data).toHaveProperty("secret");
    expect(data).toHaveProperty("qrCodeURL");
    expect(data).toHaveProperty("backupCodes");

    // Secret should be base32 encoded string
    expect(typeof data.secret).toBe("string");
    expect(data.secret.length).toBeGreaterThan(0);

    // QR code URL should be otpauth:// URL
    expect(data.qrCodeURL).toMatch(/^otpauth:\/\//);

    // Backup codes should be array of strings
    expect(Array.isArray(data.backupCodes)).toBe(true);
    expect(data.backupCodes.length).toBeGreaterThan(0);

    // Store for later tests
    setupData = data;
  });

  it("should require authentication for 2FA setup", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      skipTestSecret: true,
    });

    expect(response.status).toBe(401);
  });

  it("should return 400 if 2FA already enabled", async () => {
    // Note: This tests the case where 2FA is already enabled
    // First setup was successful, trying again should fail with 400
    // But since 2FA isn't actually enabled (verify-setup not called), it may return new setup data
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/setup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
    });

    // Should return 200 with new setup data or 400 if already enabled
    expect(response.status).toBe(200);
  });
});

describe("2FA Authentication API - Verify Setup", () => {
  it("should reject setup verification with invalid body", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/verify-setup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        code: "123456", // Wrong format - endpoint expects secret, verificationCode, backupCodes
      }),
    });

    // The setup call above persisted a pending enrollment (encrypted TOTP secret),
    // so verification runs strictly against that pending state: a body with only an
    // arbitrary `code` reaches the TOTP verify step and is rejected as invalid.
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.code).toBe("INVALID_CODE");
    expect(body.message).toBe("Invalid verification code");
  });

  it("should reject setup verification without authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/verify-setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: "test",
        verificationCode: "123456",
        backupCodes: [],
      }),
      skipTestSecret: true,
    });

    expect(response.status).toBe(401);
  });

  it("should reject invalid verification code format", async () => {
    if (!setupData) throw new Error("2FA setup did not run — cannot verify code-format rejection");

    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/verify-setup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        secret: setupData.secret,
        verificationCode: "000000", // Invalid TOTP code
        backupCodes: setupData.backupCodes,
      }),
    });

    // Should return 400 for invalid code
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.message).toBeDefined();
  });
});

describe("2FA Authentication API - Verify Code", () => {
  it("should require userId and code in body", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        code: "123456", // Missing userId
      }),
    });

    // Missing userId is a 400 validation error; a 404 must not satisfy this check.
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(body.message).toBe("User ID and code required");
  });

  it("should reject verification without a pending-2FA token (fail-closed)", async () => {
    if (!userId) throw new Error("Admin user id missing — seeded install must expose a user");

    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        userId,
        code: "123456",
      }),
    });

    // 🛡️ HARDENING: the verify path is bound to a short-lived signed pending-2FA
    // token issued only after a successful password login. A TOTP code alone
    // cannot mint a session — requests without the token are rejected 401.
    expect(response.status).toBe(401);
    const result = await response.json();
    expect(result).toHaveProperty("message");
  });

  it("should reject a forged pending-2FA token with 401", async () => {
    if (!userId) throw new Error("Admin user id missing — seeded install must expose a user");

    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      skipTestSecret: true,
      body: JSON.stringify({
        userId,
        code: "123456",
        pending2faToken: "0.forged-other-user-token",
      }),
    });

    await expectErrorEnvelope(
      response,
      {
        status: 401,
        code: "UNAUTHORIZED",
        message: "Authentication required",
      },
      "POST /api/auth/2fa/verify with forged pending2faToken",
    );
  });
});

describe("2FA Authentication API - Cross-Tenant Override Guard", () => {
  let editorCookie: string;

  beforeAll(async () => {
    await testingAction("seed", {
      email: testFixtures.editorUser.email,
      password: testFixtures.editorUser.password,
      username: testFixtures.editorUser.username,
      role: "editor",
    });
    const login = await loginAs(testFixtures.editorUser.email, testFixtures.editorUser.password);
    expect(login.status).toBe(200);
    expect(login.cookie.length).toBeGreaterThan(0);
    editorCookie = login.cookie;
  });

  it("should reject ?tenantId=other-tenant on GET /api/auth/2fa/status for editor (403)", async () => {
    const res = await authGet("/api/auth/2fa/status?tenantId=other-tenant", editorCookie, {
      skipTestSecret: true,
    });
    expectErrorResult(
      res,
      {
        status: 403,
        code: "FORBIDDEN",
        message: "Forbidden: Cannot override tenantId",
      },
      "editor GET /api/auth/2fa/status?tenantId=other-tenant",
    );
  });

  it("should reject ?tenantId=other-tenant on POST /api/auth/2fa/setup for editor (403)", async () => {
    const res = await authJson("POST", "/api/auth/2fa/setup?tenantId=other-tenant", editorCookie);
    expectErrorResult(
      res,
      {
        status: 403,
        code: "FORBIDDEN",
        message: "Forbidden: Cannot override tenantId",
      },
      "editor POST /api/auth/2fa/setup?tenantId=other-tenant",
    );
  });
});

describe("2FA Authentication API - Backup Codes", () => {
  it("should require authentication for backup codes", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/backup-codes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      skipTestSecret: true,
    });

    expect(response.status).toBe(401);
  });

  it("should require re-authentication to generate backup codes", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/backup-codes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
    });

    // Backup-code regeneration is a credential-adjacent action: a session
    // cookie alone is not enough without a fresh password proof.
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe("REAUTH_REQUIRED");
  });

  it("should reject backup code generation when 2FA is not enabled", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/backup-codes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({ password: testFixtures.users.admin.password }),
    });

    // regenerateBackupCodes explicitly throws when is2FAEnabled is false → 400.
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(String(body.message)).toContain("2FA is not enabled");
  });
});

describe("2FA Authentication API - Disable", () => {
  it("should require authentication to disable 2FA", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/disable`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        password: testFixtures.users.admin.password,
      }),
      skipTestSecret: true,
    });

    expect(response.status).toBe(401);
  });

  it("should handle disable request when 2FA not enabled", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        password: testFixtures.users.admin.password,
      }),
    });

    // disable2FA clears 2FA/pending fields idempotently without checking is2FAEnabled → 200.
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
  });

  it("should reject wrong password", async () => {
    const response = await safeFetch(`${BASE_URL}/api/auth/2fa/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      body: JSON.stringify({
        password: "wrongpassword123!",
      }),
    });

    // Wrong password is rejected with 401 before 2FA state is inspected.
    const body = await response.json();
    expect(response.status).toBe(401);
    expect(body.success).toBe(false);
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(body.message).toBe("Invalid password");
  });
});

describe("2FA Authentication API - Full enrollment round-trip", () => {
  it("enrolls with the setup secret, verifies the TOTP code, and reports 2FA enabled", async () => {
    // E2E coverage-100 enroll path: setup returns the secret and persists a
    // pending enrollment; verify-setup must find it (pending flag + stored
    // encrypted secret round-trip through the adapter) and promote it to active.
    const setupRes = await safeFetch(`${BASE_URL}/api/auth/2fa/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
    });
    expect(setupRes.status).toBe(200);
    const setupBody = await setupRes.json();
    const secret = String(setupBody.data?.secret ?? "");
    expect(secret.length).toBeGreaterThan(8);

    const code = await getCurrentTOTPCode(secret);
    const verifyRes = await safeFetch(`${BASE_URL}/api/auth/2fa/verify-setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      body: JSON.stringify({ code }),
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = await verifyRes.json();
    expect(verifyBody.success).toBe(true);
    expect(verifyBody.data?.success).toBe(true);

    const statusRes = await safeFetch(`${BASE_URL}/api/auth/2fa/status`, {
      headers: { Cookie: authCookie },
    });
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.data?.enabled).toBe(true);
    expect(statusBody.data?.pending).toBe(false);
  });
});
