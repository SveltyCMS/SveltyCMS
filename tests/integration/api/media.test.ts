/**
 * @file tests/bun/api/media.test.ts
 * @description
 * Integration tests for all media-related API endpoints.
 * Tests focus on authentication, authorization, and request validation.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { cleanupTestDatabase, prepareAuthenticatedContext } from "../helpers/test-setup";

const API_BASE_URL = getApiBaseUrl();

// Minimal valid 1x1 PNG image (89 bytes)
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function createValidPngBlob(): Blob {
  const binaryString = atob(VALID_PNG_BASE64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return new Blob([bytes], { type: "image/png" });
}

describe("Media API Endpoints", () => {
  let authCookie: string;

  // Single reset + admin session for the whole suite (was a per-test wipe).
  beforeAll(async () => {
    await waitForServer();
    authCookie = await prepareAuthenticatedContext();
  }, 120_000);

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  describe("GET /api/media/exists", () => {
    it("should return exists:false for non-existent file", async () => {
      const response = await safeFetch(
        `${API_BASE_URL}/api/media/exists?url=non-existent-file.jpg`,
        {
          headers: { Cookie: authCookie, Origin: API_BASE_URL },
        },
      );
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toHaveProperty("exists");
      expect(data.exists).toBe(false);
    });

    it("should fail without authentication", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/exists?url=test-image.jpg`, {
        headers: { Origin: API_BASE_URL },
        skipTestSecret: true,
      });
      expect(response.status).toBe(401);
    });

    it("should return 400 with missing URL parameter", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/exists`, {
        headers: { Cookie: authCookie, Origin: API_BASE_URL },
      });
      expect(response.status).toBe(400);
    });
  });

  describe("POST /api/media/process", () => {
    it("should extract metadata from valid image", async () => {
      const formData = new FormData();
      formData.append("processType", "metadata");
      formData.append("file", createValidPngBlob(), "test.png");

      const response = await safeFetch(`${API_BASE_URL}/api/media/process`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
    });

    it("should return 400 with missing processType", async () => {
      const formData = new FormData();
      const response = await safeFetch(`${API_BASE_URL}/api/media/process`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: API_BASE_URL },
        body: formData,
      });
      expect(response.status).toBe(400);
    });

    it("should return 400 with missing file for metadata extraction", async () => {
      const formData = new FormData();
      formData.append("processType", "metadata");
      const response = await safeFetch(`${API_BASE_URL}/api/media/process`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: API_BASE_URL },
        body: formData,
      });
      expect(response.status).toBe(400);
    });

    it("should fail without authentication", async () => {
      const formData = new FormData();
      formData.append("processType", "metadata");
      const response = await safeFetch(`${API_BASE_URL}/api/media/process`, {
        method: "POST",
        headers: { Origin: API_BASE_URL },
        skipTestSecret: true,
        body: formData,
      });
      expect(response.status).toBe(401);
    });
  });

  describe("DELETE /api/media/delete", () => {
    it("should return 400 with missing URL", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/delete`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(400);
    });

    it("should fail without authentication", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/delete`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", Origin: API_BASE_URL },
        skipTestSecret: true,
        body: JSON.stringify({ url: "test.jpg" }),
      });
      expect(response.status).toBe(401);
    });
  });

  describe("POST /api/media/trash", () => {
    it("should return 400 with missing parameters", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/trash`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(400);
    });

    it("should fail without authentication", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/trash`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: API_BASE_URL },
        skipTestSecret: true,
        body: JSON.stringify({ url: "test.jpg", contentTypes: ["image/jpeg"] }),
      });
      expect(response.status).toBe(401);
    });
  });

  describe("POST /api/user/save-avatar", () => {
    it("should save avatar with valid image", async () => {
      const formData = new FormData();
      formData.append("avatar", createValidPngBlob(), "avatar.png");

      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: API_BASE_URL },
        body: formData,
      });

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data).toHaveProperty("avatarUrl");
    });

    it("should return 400 with missing avatar file", async () => {
      const formData = new FormData();
      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: API_BASE_URL },
        body: formData,
      });
      expect(response.status).toBe(400);
    });

    it("should fail without authentication", async () => {
      const formData = new FormData();
      formData.append("avatar", createValidPngBlob(), "avatar.png");
      const response = await safeFetch(`${API_BASE_URL}/api/user/save-avatar`, {
        method: "POST",
        headers: { Origin: API_BASE_URL },
        skipTestSecret: true,
        body: formData,
      });
      expect(response.status).toBe(401);
    });
  });

  describe("POST /api/media/manipulate/[id]", () => {
    it("should return 401 without authentication", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/manipulate/test-id`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: API_BASE_URL },
        skipTestSecret: true,
        body: JSON.stringify({ manipulations: {} }),
      });
      expect(response.status).toBe(401);
    });

    it("should return 400 with missing manipulations", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/manipulate/test-id`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(400);
    });

    it("should return 404 for non-existent media", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/media/manipulate/non-existent-id`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
          Origin: API_BASE_URL,
        },
        body: JSON.stringify({ manipulations: { rotation: 90 } }),
      });
      // Should be 404 since the media ID doesn't exist
      expect(response.status).toBe(404);
    });
  });

  describe("GET /api/media/remote", () => {
    it("should require authentication", async () => {
      const response = await safeFetch(
        `${API_BASE_URL}/api/media/remote?url=https://example.com/image.jpg`,
        {
          headers: { Origin: API_BASE_URL },
          skipTestSecret: true,
        },
      );
      expect(response.status).toBe(401);
    });
  });

  describe("GET /files/[...path] (on-demand transforms)", () => {
    it("still 404s a missing asset when transform params are present", async () => {
      const response = await safeFetch(
        `${API_BASE_URL}/files/global/${"a".repeat(64)}/original/missing.jpg?w=320&fmt=webp`,
        { headers: { Cookie: authCookie, Origin: API_BASE_URL } },
      );

      // Transform params must never bypass the gate chain (or invent a variant).
      expect(response.status).toBe(404);
      expect(response.headers.get("x-media-transform")).toBeNull();
    });
  });
});
