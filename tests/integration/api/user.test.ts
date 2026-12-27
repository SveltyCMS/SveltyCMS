/**
 * @file tests/bun/api/user.test.ts
 * @description Integration tests for User API.
 * Uses shared helpers for authentication and environment setup.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch } from "../helpers/server";
import {
  cleanupTestDatabase,
  initializeTestEnvironment,
  prepareAuthenticatedContext,
  testFixtures,
} from "../helpers/test-setup";

const API_BASE_URL = getApiBaseUrl();

describe("User API Integration", () => {
  let adminCookie: string;

  // 1. ONE-TIME SETUP
  beforeAll(async () => {
    // Wait for server
    await initializeTestEnvironment();

    // Ensure standard users (admin/editor) exist and get session
    // This helper handles DB cleanup, user creation, and login
    adminCookie = await prepareAuthenticatedContext();
  });

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  // --- TEST SUITE 1: USER CREATION ---
  describe("POST /api/user/create-user", () => {
    it("should create a new user successfully", async () => {
      // Use unique email to avoid DB conflicts
      const uniqueEmail = `newuser_${Date.now()}@test.com`;

      const response = await safeFetch(`${API_BASE_URL}/api/user/create-user`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie, // Requires admin to create users
        },
        body: JSON.stringify({
          ...testFixtures.users.admin,
          email: uniqueEmail,
          role: "editor",
        }),
      });

      const result = await response.json();
      expect(response.status).toBe(201);
      expect(result).toMatchObject({
        success: true,
        data: {
          email: uniqueEmail,
        },
      });
    });

    it("should reject invalid email format", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/create-user`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          ...testFixtures.users.admin,
          email: "invalid-email-format",
        }),
      });
      expect(response.status).toBe(400);
    });

    it("should reject mismatched passwords", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/create-user`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          ...testFixtures.users.admin,
          email: `mismatch_${Date.now()}@test.com`,
          confirmPassword: "WrongPassword123!",
        }),
      });
      expect(response.status).toBe(400);
    });
  });

  // --- TEST SUITE 2: AUTHENTICATION ---
  describe("POST /api/user/login", () => {
    it("should login with valid credentials (JSON)", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        skipTestSecret: true,
        body: JSON.stringify({
          email: testFixtures.users.admin.email,
          password: testFixtures.users.admin.password,
        }),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeDefined();
    });

    it("should reject invalid credentials", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        skipTestSecret: true,
        body: JSON.stringify({
          email: testFixtures.users.admin.email,
          password: "WrongPassword123!",
        }),
      });
      expect(response.status).toBe(401);
    });
  });

  // --- TEST SUITE 3: ATTRIBUTE UPDATES ---
  describe("PUT /api/user/update-user-attributes", () => {
    it("should allow user to update their own name", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          user_id: "self",
          newUserData: { username: "UpdatedAdminName" },
        }),
      });
      expect(response.status).toBe(200);

      // Verify
      const verify = await safeFetch(`${API_BASE_URL}/api/user?raw=true`, {
        headers: { Cookie: adminCookie },
      });
      const result = await verify.json();
      // /api/user?raw=true returns the array of user objects directly
      const updatedUser = result.find((u: any) => u.username === "UpdatedAdminName");
      expect(updatedUser).toBeDefined();
      expect(updatedUser.username).toBe("UpdatedAdminName");
    });

    it("should reject unauthorized token", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user/update-user-attributes`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" }, // No Cookie
        body: JSON.stringify({ user_id: "self", newUserData: {} }),
      });
      expect(response.status).toBe(401);
    });
  });

  // --- TEST SUITE 4: LIST USERS ---
  describe("GET /api/user", () => {
    it("should list users", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/user?raw=true`, {
        headers: { Cookie: adminCookie },
      });

      const result = await response.json();
      expect(response.status).toBe(200);
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBeGreaterThan(0);
    });
  });

  // --- TEST SUITE 5: LOGOUT ---
  describe("POST /api/user/logout", () => {
    it("should invalidate session", async () => {
      // Login to get a dedicated session for logout test (avoids invalidating shared adminCookie)
      const loginRes = await safeFetch(`${API_BASE_URL}/api/user/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        skipTestSecret: true,
        body: JSON.stringify({
          email: testFixtures.users.admin.email,
          password: testFixtures.users.admin.password,
        }),
      });
      const rawCookie = loginRes.headers.get("set-cookie") || "";
      const logoutCookie = rawCookie
        .split(/,(?=\s*[^=]+=[^;]+)/)
        .map((c) => c.trim().split(";")[0])
        .join("; ");

      if (logoutCookie) {
        const response = await safeFetch(`${API_BASE_URL}/api/user/logout`, {
          method: "POST",
          headers: { Cookie: logoutCookie, Origin: API_BASE_URL },
        });
        expect(response.status).toBe(200);

        // Verify old cookie is dead - should return 401 Unauthorized
        const check = await safeFetch(`${API_BASE_URL}/api/user`, {
          headers: { Cookie: logoutCookie },
        });
        expect(check.status).toBe(401);
      }
    });
  });
});
