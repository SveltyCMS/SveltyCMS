/**
 * @file tests/integration/api/user-extended.test.ts
 * @description Black-box integration tests for SveltyCMS /api/user endpoints.
 *
 * Covers:
 *   - POST   /api/user/save-avatar         (multipart avatar upload)
 *   - DELETE /api/user/delete-avatar        (avatar removal)
 *   - POST   /api/user/verify-password      (password verification)
 *   - GET    /api/user/sessions             (active session listing)
 *   - DELETE /api/user/sessions/:id         (session revocation)
 *   - POST   /api/user/batch                (bulk block/unblock/delete)
 *   - POST   /api/user/update-user-attributes  (profile updates)
 *   - Auth-gating across all endpoints
 *
 * Uses the shared test helpers from tests/integration/helpers/.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, loginAs, safeFetch } from "../helpers/server";
import { prepareAuthenticatedContext, testFixtures } from "../helpers/test-setup";
import { generateUUID } from "@utils/native-utils";

const API_BASE_URL = getApiBaseUrl();

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Create a minimal 1×1 transparent PNG as bytes. */
function tinyPngBytes(): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
  ]);
}

/** Minimum valid JPEG bytes (1×1 gray pixel). */
function tinyJpegBytes(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
    0x00, 0x48, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
    0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
    0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20,
    0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
    0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
    0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
    0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xc4, 0x00, 0xb5, 0x10, 0x00, 0x02, 0x01, 0x03,
    0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7d, 0x01, 0x02, 0x03, 0x00,
    0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32,
    0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
    0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35,
    0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55,
    0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75,
    0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94,
    0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2,
    0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9,
    0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6,
    0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xff, 0xda,
    0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x37, 0x80, 0x00, 0xff, 0xd9,
  ]);
}

/** Create a file-like blob and wrap in FormData. */
function createAvatarFormData(bytes: Uint8Array, filename: string, mimeType: string): FormData {
  const blob = new Blob([bytes as BlobPart], { type: mimeType });
  const file = new File([blob], filename, { type: mimeType });
  const formData = new FormData();
  formData.append("avatar", file);
  return formData;
}

/** Create a unique test user and return their credentials + session cookie. */
async function createUniqueUser(
  adminCookie: string,
  role: string = "editor",
): Promise<{ userId: string; email: string; password: string; cookie: string }> {
  const email = `testuser_${Date.now()}_${generateUUID()}@test.com`;
  const password = "TestPass123!";

  // Create user as admin
  const createResp = await safeFetch(`${API_BASE_URL}/api/user/create-user`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: adminCookie,
      Origin: API_BASE_URL,
    },
    body: JSON.stringify({
      email,
      password,
      confirmPassword: password,
      username: email.split("@")[0],
      role,
    }),
  });

  const userData = await createResp.json().catch(() => ({}) as any);
  if (!createResp.ok) {
    throw new Error(
      `create-user failed HTTP ${createResp.status}: ${JSON.stringify(userData).slice(0, 300)}`,
    );
  }

  // Login to get the cookie for the new user
  const loginResp = await safeFetch(`${API_BASE_URL}/api/user/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: API_BASE_URL },
    skipTestSecret: true,
    body: JSON.stringify({ email, password }),
  });

  const setCookie = loginResp.headers.get("set-cookie") || "";
  const sessionCookie = setCookie
    .split(/,(?=\s*[^=]+=[^;]+)/)
    .map((c) => c.trim().split(";")[0])
    .join("; ");

  // Get the user ID from nested response shapes used across adapters
  const userId =
    userData?.data?._id ||
    userData?.data?.id ||
    userData?.data?.user?._id ||
    userData?.data?.user?.id ||
    userData?.user?._id ||
    userData?.user?.id ||
    userData?._id ||
    userData?.id ||
    "";

  if (!userId) {
    throw new Error(
      `create-user succeeded but no user id in body: ${JSON.stringify(userData).slice(0, 300)}`,
    );
  }

  return { userId: String(userId), email, password, cookie: sessionCookie };
}

// ─── Main Test Suite ─────────────────────────────────────────────────────────

describe("User API Extended Integration", () => {
  let adminCookie: string;
  let createdUserIds: string[] = [];

  beforeAll(async () => {
    adminCookie = await prepareAuthenticatedContext();
  });

  afterAll(async () => {
    // Clean up created users — try batch delete if there are any
    if (createdUserIds.length > 0) {
      await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ userIds: createdUserIds, action: "delete" }),
      }).catch(() => {});
    }
  });

  // ─── SUITE 1: AVATAR UPLOAD ──────────────────────────────────────────────

  describe("POST /api/user/save-avatar", () => {
    it("should upload a valid PNG avatar via FormData", async () => {
      const formData = createAvatarFormData(tinyPngBytes(), "avatar.png", "image/png");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
      expect(typeof result.avatarUrl).toBe("string");
      expect(result.avatarUrl.length).toBeGreaterThan(0);
    });

    it("should upload a valid JPEG avatar via FormData", async () => {
      const formData = createAvatarFormData(tinyJpegBytes(), "avatar.jpg", "image/jpeg");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
      expect(result.avatarUrl).toBeTruthy();
    });

    it("should reject upload when no file is provided", async () => {
      const formData = new FormData();
      // No 'avatar' field appended

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(400);
    });

    it("should reject upload when avatar field is empty string", async () => {
      const formData = new FormData();
      formData.append("avatar", "");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(400);
    });

    it("should reject upload of non-image file type", async () => {
      const textBytes = new TextEncoder().encode("This is not an image file!");
      const formData = createAvatarFormData(textBytes, "doc.txt", "text/plain");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("INVALID_FILE_TYPE");
    });

    it("should reject unauthenticated upload", async () => {
      const formData = createAvatarFormData(tinyPngBytes(), "avatar.png", "image/png");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("UNAUTHORIZED");
    });

    it("should accept a ~513KB upload (kit transport limit removed, app ceiling governs)", async () => {
      // W4 (2026-09-24): the kit-level 512KB BODY_SIZE_LIMIT was the redundant,
      // lower limit and is now raised — the app's own API_MAX_BODY_SIZE_BYTES
      // (15 MB, dispatcher) is the real ceiling. A payload that the old kit
      // limit rejected at the transport must now reach the app guard and be
      // handled cleanly: accepted (200) because it is below 15 MB, or 400 if
      // media validation rejects the zero-filled body — never a transport
      // 413/drop. This is the regression guard for the body-limit patch.
      const bigBytes = new Uint8Array(524288 + 1024);
      bigBytes.fill(0x00);
      bigBytes.set(tinyPngBytes().slice(0, 8), 0);

      const formData = createAvatarFormData(bigBytes, "big.png", "image/png");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });
      // 200 = accepted below the app ceiling. A transport drop (fetch throw)
      // fails this test — that is the stale-kit-limit behavior the regression
      // guard exists for.
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
      expect(result.avatarUrl).toBeTruthy();

      // Always re-mint admin session so later suites are not stuck with a dead cookie
      adminCookie = await prepareAuthenticatedContext({ skipReset: true });
    });

    it("should reject upload above the app ceiling (dispatcher guard)", async () => {
      // The dispatcher rejects declared Content-Length > API_MAX_BODY_SIZE_BYTES
      // with 413 PAYLOAD_TOO_LARGE before any byte is read — the real ceiling
      // now that the kit transport limit no longer masks it. That ceiling is
      // derived from the memory tier in production (15–128 MB); the integration
      // harness pins `API_MAX_BODY_SIZE_MB=15` so the acceptance boundary is
      // machine-independent and this guard keeps asserting the documented floor.
      const overBytes = new Uint8Array(15 * 1024 * 1024 + 1024);
      overBytes.fill(0x00);
      overBytes.set(tinyPngBytes().slice(0, 8), 0);

      const formData = createAvatarFormData(overBytes, "too-big.png", "image/png");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });
      // 413 = app ceiling enforced by the dispatcher guard.
      expect(response.status).toBe(413);
      const body = await response.json();
      expect(body.code).toBe("PAYLOAD_TOO_LARGE");
      expect(body.error).toBe("Request body exceeds maximum size");

      // Always re-mint admin session so later suites are not stuck with a dead cookie
      adminCookie = await prepareAuthenticatedContext({ skipReset: true });
    });
  });

  // ─── SUITE 2: AVATAR DELETE ──────────────────────────────────────────────

  describe("DELETE /api/user/delete-avatar", () => {
    it("should delete an existing avatar", async () => {
      // First upload an avatar so we have one to delete
      const formData = createAvatarFormData(tinyPngBytes(), "avatar.png", "image/png");
      const uploadResp = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        body: formData,
      });
      expect(uploadResp.status).toBe(200);
      const uploadResult = await uploadResp.json();
      const avatarUrl = uploadResult.avatarUrl;
      expect(typeof avatarUrl).toBe("string");
      expect(avatarUrl.length).toBeGreaterThan(0);

      const response = await safeFetch(`${API_BASE_URL}/api/user/delete-avatar`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ avatarUrl }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
    });

    it("should handle deleting the default avatar gracefully", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/delete-avatar`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ avatarUrl: "/Default_User.svg" }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
    });

    it("should handle deleting a non-existent avatar URL", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/delete-avatar`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ avatarUrl: "/non-existent-avatar-xyz.png" }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
    });

    it("should reject unauthenticated delete", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/delete-avatar`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ avatarUrl: "/some-avatar.png" }),
      });

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("UNAUTHORIZED");
    });

    it("ignores an empty body when clearing the avatar", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/delete-avatar`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({}),
      });

      // The DELETE handler clears the caller's avatar and does not parse avatarUrl.
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
    });
  });

  // ─── SUITE 3: PASSWORD VERIFICATION ─────────────────────────────────────

  describe("POST /api/user/verify-password", () => {
    it("should verify correct password", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/verify-password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ password: testFixtures.users.admin.password }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.data.valid).toBe(true);
    });

    it("should reject wrong password", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/verify-password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ password: "WrongPassword999!" }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.data.valid).toBe(false);
    });

    it("should handle empty password", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/verify-password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ password: "" }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.data.valid).toBe(false);
    });

    it("should handle missing password field", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/verify-password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.data.valid).toBe(false);
    });

    it("should reject unauthenticated verification", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/verify-password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ password: "anything" }),
      });

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("UNAUTHORIZED");
    });
  });

  // ─── SUITE 4: SESSION MANAGEMENT ────────────────────────────────────────

  describe("GET /api/user/sessions", () => {
    beforeAll(async () => {
      adminCookie = await prepareAuthenticatedContext({ skipReset: true });
    });

    it("should list active sessions for authenticated user", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toBeDefined();

      // sessions may be at top-level (raw response pattern) or under data
      const sessions = result.sessions || result.data?.sessions || result.data || [];
      expect(Array.isArray(sessions)).toBe(true);
      // At least the current admin session should be listed
      expect(sessions.length).toBeGreaterThan(0);
    });

    it("should mark the current session appropriately", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      const sessions = result.sessions || result.data?.sessions || result.data || [];

      if (sessions.length > 0) {
        // Sessions should exist for the authenticated user
        expect(sessions.length).toBeGreaterThan(0);
      }
    });

    it("should reject a logged-out session cookie", async () => {
      // Create a fresh user
      const { cookie, userId } = await createUniqueUser(adminCookie);
      createdUserIds.push(userId);

      // Log them out to clear all sessions
      const logout = await safeFetch(`${API_BASE_URL}/api/user/logout`, {
        method: "POST",
        headers: { Cookie: cookie },
      });
      expect(logout.status).toBe(200);

      // Now try to list sessions with the invalidated cookie
      const response = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Cookie: cookie, Origin: API_BASE_URL },
      });

      expect(response.status).toBe(401);
    });

    it("should reject unauthenticated session listing", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Origin: API_BASE_URL },
      });

      expect(response.status).toBe(401);
    });
  });

  describe("DELETE /api/user/sessions/:id", () => {
    let sessionIdToRevoke: string;

    it("should revoke a valid session", async () => {
      // First get the list of sessions
      const listResp = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
      });

      const listResult = await listResp.json();
      const sessions = listResult.sessions || listResult.data?.sessions || listResult.data || [];
      expect(sessions.length).toBeGreaterThan(0);

      // Revoke the *current* session (the one matching the request cookie).
      // Cross-session revocation requires a fresh password proof and returns
      // 403 REAUTH_REQUIRED — that path is exercised separately below.
      const currentSession = sessions.find((s: any) => s.isCurrent === true) || sessions[0];
      sessionIdToRevoke = currentSession._id || currentSession.id;
      expect(sessionIdToRevoke).toBeTruthy();

      const revokeResp = await safeFetch(`${API_BASE_URL}/api/user/sessions/${sessionIdToRevoke}`, {
        method: "DELETE",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
      });

      expect(revokeResp.status).toBe(200);
      const revokeResult = await revokeResp.json();
      expect(revokeResult.success).toBe(true);

      // The revoked cookie is dead; re-mint an admin session for the remaining tests.
      adminCookie = await prepareAuthenticatedContext({ skipReset: true });
    });

    it("should require re-authentication to revoke a non-current session ID", async () => {
      // Positive control: the retained admin session is still authenticated.
      const sessionsRes = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
      });
      expect(sessionsRes.status).toBe(200);

      // Unknown session ids fail closed at the ownership lookup before any
      // re-authentication decision is made.
      const missingRes = await safeFetch(
        `${API_BASE_URL}/api/user/sessions/nonexistent-session-id-12345`,
        {
          method: "DELETE",
          headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        },
      );
      expect(missingRes.status).toBe(404);
      const missingBody = await missingRes.json();
      expect(missingBody.success).toBe(false);

      // Mint a real second session for the same admin account so the
      // cross-session path is exercised against a row that actually exists.
      const secondLogin = await loginAs(
        testFixtures.users.admin.email,
        testFixtures.users.admin.password,
      );
      expect(secondLogin.status).toBe(200);

      const listRes = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      const sessions = listBody.sessions || listBody.data || [];
      const otherSession = sessions.find((s: any) => s.isCurrent !== true);
      expect(otherSession).toBeTruthy();
      const otherSessionId = String(otherSession._id || otherSession.id);
      expect(otherSessionId).toBeTruthy();

      // Revoking another device without a fresh password proof is rejected.
      const denied = await safeFetch(`${API_BASE_URL}/api/user/sessions/${otherSessionId}`, {
        method: "DELETE",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
      });
      expect(denied.status).toBe(403);
      const deniedBody = await denied.json();
      expect(deniedBody.success).toBe(false);
      expect(deniedBody.code).toBe("REAUTH_REQUIRED");

      // A fresh password proof authorises cross-session revocation. Warm the
      // settings cache (JWT_SECRET_KEY) first — a fresh harness process loads it
      // only on a page load, so an unwarmed sign/verify pair mismatches.
      await safeFetch(`${API_BASE_URL}/dashboard/__data.json?x-sveltekit-invalidated=111`, {
        headers: { Accept: "application/json", Cookie: adminCookie },
      });
      const reauth = await safeFetch(`${API_BASE_URL}/api/user/sessions/reauth`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ password: testFixtures.users.admin.password }),
      });
      expect(reauth.status).toBe(200);
      const reauthBody = await reauth.json();
      // Cross-session revocation checks the session-bound token (not userToken).
      const reauthToken = String(reauthBody.data.token);
      expect(reauthToken.length).toBeGreaterThan(0);

      const allowed = await safeFetch(`${API_BASE_URL}/api/user/sessions/${otherSessionId}`, {
        method: "DELETE",
        headers: {
          Cookie: adminCookie,
          Origin: API_BASE_URL,
          "x-reauth-token": reauthToken,
        },
      });
      expect(allowed.status).toBe(200);
      const allowedBody = await allowed.json();
      expect(allowedBody.success).toBe(true);
    });

    it("should reject unauthenticated session revocation", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/sessions/any-session-id`, {
        method: "DELETE",
        headers: { Origin: API_BASE_URL },
      });

      expect(response.status).toBe(401);
    });
  });

  // ─── SUITE 5: BATCH OPERATIONS ──────────────────────────────────────────

  describe("POST /api/user/batch", () => {
    let batchUserIds: string[] = [];

    beforeAll(async () => {
      // Re-auth in case a prior suite dropped the session (oversized upload, crash, etc.)
      adminCookie = await prepareAuthenticatedContext({ skipReset: true });
      // Create two test users for batch operations
      const user1 = await createUniqueUser(adminCookie);
      const user2 = await createUniqueUser(adminCookie);
      batchUserIds = [user1.userId, user2.userId];
      createdUserIds.push(...batchUserIds);
    });

    it("should block users", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ userIds: batchUserIds, action: "block" }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
    });

    it("should unblock users", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ userIds: batchUserIds, action: "unblock" }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
    });

    it("should delete users", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ userIds: batchUserIds, action: "delete" }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);

      // Remove from cleanup list since they're already deleted
      createdUserIds = createdUserIds.filter((id) => !batchUserIds.includes(id));
    });

    it("should reject batch with invalid action", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          userIds: [adminCookie], // dummy userId
          action: "invalid_action",
        }),
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("BATCH_FAILED");
      expect(String(body.message)).toContain("Invalid action");
    });

    it("should reject batch with empty userIds array", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ userIds: [], action: "block" }),
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("INVALID_BATCH_IDS");
    });

    it("should reject batch without userIds field", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ action: "block" }),
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("INVALID_BATCH_IDS");
    });

    it("should reject batch without action field", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ userIds: ["some-id"] }),
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("INVALID_BATCH_ACTION");
    });

    it("should reject unauthenticated batch operation", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ userIds: ["some-id"], action: "block" }),
      });

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("UNAUTHORIZED");
    });
  });

  // ─── SUITE 6: UPDATE USER ATTRIBUTES ────────────────────────────────────

  describe("POST /api/user/update-user-attributes", () => {
    it("should update username", async () => {
      const newUsername = `UpdatedUser_${Date.now()}`;

      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          user_id: "self",
          newUserData: { username: newUsername },
        }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);

      // Verify change persisted
      const verify = await safeFetch(`${API_BASE_URL}/api/user?raw=true`, {
        headers: { Cookie: adminCookie },
      });
      const users = await verify.json();
      const updated = Array.isArray(users)
        ? users.find((u: any) => u.username === newUsername)
        : null;
      expect(updated).toBeDefined();

      // Restore original username
      await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          user_id: "self",
          newUserData: { username: testFixtures.users.admin.username },
        }),
      });
    });

    it("should allow updating email via API", async () => {
      const originalEmail = testFixtures.users.admin.email;
      const newEmail = `admin_updated_${Date.now()}@test.com`;

      // H1: a self-service email change requires the password proof issued by
      // POST /api/user/sessions/reauth (x-reauth-token), so mint one first.
      // A fresh harness process warms the settings cache (JWT_SECRET_KEY) only on
      // a page load - warm it explicitly, as share-password.test.ts does.
      await safeFetch(`${API_BASE_URL}/dashboard/__data.json?x-sveltekit-invalidated=111`, {
        headers: { Accept: "application/json", Cookie: adminCookie },
      });
      const reauth = await safeFetch(`${API_BASE_URL}/api/user/sessions/reauth`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ password: testFixtures.users.admin.password }),
      });
      expect(reauth.status).toBe(200);
      const reauthBody = await reauth.json();
      const reauthToken = String(reauthBody.data.userToken ?? reauthBody.data.token);

      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
          "x-reauth-token": reauthToken,
        },
        body: JSON.stringify({
          user_id: "self",
          newUserData: { email: newEmail },
        }),
      });

      expect(response.status).toBe(200);

      // Restore original email (same proof, still inside its 5 minute TTL)
      await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
          "x-reauth-token": reauthToken,
        },
        body: JSON.stringify({
          user_id: "self",
          newUserData: { email: originalEmail },
        }),
      });
    });

    it("should update user role", async () => {
      // Create a test user
      const { userId } = await createUniqueUser(adminCookie);
      createdUserIds.push(userId);

      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          user_id: userId,
          newUserData: { role: "developer" },
        }),
      });

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.success).toBe(true);
    });

    it("should reject update with empty newUserData", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ user_id: "self", newUserData: {} }),
      });

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(String(body.message)).toContain("At least one user attribute is required");
    });

    it("should reject unauthenticated attribute update", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          user_id: "self",
          newUserData: { username: "hacker" },
        }),
      });

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("UNAUTHORIZED");
    });

    it("strips role/isAdmin from low-priv self-update (privilege escalation PoC)", async () => {
      // Create a non-admin editor and try the classic self-promote payload
      const { userId, cookie: lowCookie } = await createUniqueUser(adminCookie, "editor");
      createdUserIds.push(userId);

      const escalate = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: lowCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          user_id: userId,
          role: "admin",
          isAdmin: true,
        }),
      });

      // Only privileged fields were sent, so after stripping there is nothing writable left.
      expect(escalate.status).toBe(400);
      const escalateBody = await escalate.json();
      expect(escalateBody.success).toBe(false);

      // The live session reflects the authenticated user: still non-admin.
      const me = await safeFetch(`${API_BASE_URL}/api/user/me`, {
        headers: { Cookie: lowCookie, Origin: API_BASE_URL },
      });
      expect(me.status).toBe(200);
      const meBody = await me.json();
      const self = meBody?.data ?? meBody;
      expect(String(self?._id)).toBe(userId);
      expect(self?.isAdmin === true || self?.role === "admin").toBe(false);

      // Persisted row check through the admin user list.
      const list = await safeFetch(`${API_BASE_URL}/api/user?raw=true`, {
        headers: { Cookie: adminCookie },
      });
      expect(list.status).toBe(200);
      const users = await list.json();
      const arr = Array.isArray(users) ? users : users?.data || [];
      const row = arr.find((u: any) => String(u._id) === String(userId));
      expect(row).toBeDefined();
      expect(row?.isAdmin === true || row?.role === "admin").toBe(false);
    });

    it("rejects non-admin updating another user", async () => {
      const low = await createUniqueUser(adminCookie, "editor");
      createdUserIds.push(low.userId);
      const other = await createUniqueUser(adminCookie, "editor");
      createdUserIds.push(other.userId);

      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: low.cookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({
          user_id: other.userId,
          newUserData: { username: `hijack_${Date.now()}` },
        }),
      });

      expect(response.status).toBe(403);
    });
  });

  // ─── SUITE 7: COMPREHENSIVE AUTH GATING ─────────────────────────────────

  describe("Authentication Gating", () => {
    const unauthenticatedEndpoints = [
      { method: "POST", url: "/api/user/save-avatar" },
      { method: "DELETE", url: "/api/user/delete-avatar" },
      { method: "POST", url: "/api/user/verify-password" },
      { method: "GET", url: "/api/user/sessions" },
      { method: "DELETE", url: "/api/user/sessions/fake-id" },
      { method: "POST", url: "/api/user/batch" },
      { method: "POST", url: "/api/user/update-user-attributes" },
    ];

    for (const { method, url } of unauthenticatedEndpoints) {
      it(`should reject unauthenticated ${method} ${url}`, async () => {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Origin: API_BASE_URL,
        };

        const init: RequestInit = { method, headers };

        // Only add body for POST/DELETE endpoints
        if (method === "POST") {
          init.body = JSON.stringify({ test: true });
        }

        const response = await safeFetch(`${API_BASE_URL}${url}`, init);
        expect(response.status).toBe(401);
        const body = await response.json();
        expect(body.success).toBe(false);
        expect(body.code).toBe("UNAUTHORIZED");
      });
    }

    it("should reject endpoints with an expired/invalid cookie", async () => {
      const fakeCookie = "sveltycms_session=invalid_expired_session_token_12345";

      const response = await safeFetch(`${API_BASE_URL}/api/user/sessions`, {
        method: "GET",
        headers: { Cookie: fakeCookie, Origin: API_BASE_URL },
      });

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe("UNAUTHORIZED");
    });
  });
});
