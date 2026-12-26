/**
 * @file tests/bun/api/website-tokens.test.ts
 * @description
 * Integration test suite for Website Token API Endpoints.
 * Covers creation with granular permissions and expiration, listing, and deletion.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { cleanupTestDatabase, prepareAuthenticatedContext } from "../helpers/test-setup";

const API_BASE_URL = getApiBaseUrl();

describe("Website Token API Endpoints", () => {
  let authCookie: string;

  // Single reset + admin session for the whole suite (was a per-test wipe).
  beforeAll(async () => {
    await waitForServer();
    authCookie = await prepareAuthenticatedContext();
  }, 120_000);

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  describe("POST /api/website-tokens", () => {
    it("should create a website token with basic details", async () => {
      const tokenName = `Basic Token ${Date.now()}`;
      const response = await safeFetch(`${API_BASE_URL}/api/website-tokens`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          name: tokenName,
        }),
      });

      const result = await response.json();
      expect(response.status).toBe(201);
      expect(result.name).toBe(tokenName);
      expect(result.token).toBeDefined();
      expect(Array.isArray(result.permissions)).toBe(true);
      expect(result.permissions).toEqual([]); // Default empty
    });

    it("should create a website token with granular permissions", async () => {
      const tokenName = `Perm Token ${Date.now()}`;
      const permissions = ["collection:read", "user:create"];
      const response = await safeFetch(`${API_BASE_URL}/api/website-tokens`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          name: tokenName,
          permissions,
        }),
      });

      const result = await response.json();
      expect(response.status).toBe(201);
      expect(result.permissions).toEqual(permissions);
    });

    it("should create a website token with an expiration date", async () => {
      const tokenName = `Expiring Token ${Date.now()}`;
      const expiresAt = new Date(Date.now() + 86_400_000).toISOString(); // +1 day
      const response = await safeFetch(`${API_BASE_URL}/api/website-tokens`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          name: tokenName,
          expiresAt,
        }),
      });

      const result = await response.json();
      expect(response.status).toBe(201);
      // Compare up to seconds (some DBs like MariaDB don't store milliseconds)
      expect(result.expiresAt).toBeDefined();
      expect(result.expiresAt.slice(0, 19)).toBe(expiresAt.slice(0, 19));
    });

    it("should fail to create token without a name", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/website-tokens`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          permissions: [],
        }),
      });

      expect(response.status).toBe(400);
    });

    it("should reject unauthenticated requests", async () => {
      const response = await safeFetch(`${API_BASE_URL}/api/website-tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        skipTestSecret: true,
        body: JSON.stringify({ name: "Unauth Token" }),
      });

      expect(response.status).toBe(401);
    });
  });

  describe("GET /api/website-tokens", () => {
    it("should list created tokens", async () => {
      // Create a token first
      const tokenName = `List Token ${Date.now()}`;
      await safeFetch(`${API_BASE_URL}/api/website-tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: authCookie },
        body: JSON.stringify({ name: tokenName }),
      });

      const response = await safeFetch(`${API_BASE_URL}/api/website-tokens?raw=true`, {
        headers: { Cookie: authCookie },
      });

      const result = await response.json();
      expect(response.status).toBe(200);
      expect(result.data).toBeDefined();
      expect(Array.isArray(result.data)).toBe(true);

      const found = result.data.find((t: any) => t.name === tokenName);
      expect(found).toBeDefined();
    });
  });

  describe("DELETE /api/website-tokens/[id]", () => {
    it("should delete an existing token", async () => {
      // Create
      const createRes = await safeFetch(`${API_BASE_URL}/api/website-tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: authCookie },
        body: JSON.stringify({ name: `Delete Me ${Date.now()}` }),
      });
      expect(createRes.status).toBe(201);
      const createData = await createRes.json();
      const tokenId = String(createData._id ?? "");
      expect(tokenId.length).toBeGreaterThan(0);

      // Delete
      const deleteRes = await safeFetch(`${API_BASE_URL}/api/website-tokens/${tokenId}`, {
        method: "DELETE",
        headers: { Cookie: authCookie },
      });
      expect(deleteRes.status).toBe(200);
      const deleteData = await deleteRes.json();
      expect(deleteData.success).toBe(true);

      // Verify gone (List shouldn't have it)
      const listRes = await safeFetch(`${API_BASE_URL}/api/website-tokens?raw=true`, {
        headers: { Cookie: authCookie },
      });
      expect(listRes.status).toBe(200);
      const listData = await listRes.json();
      const found = listData.data.find((t: any) => t._id === tokenId);
      expect(found).toBeUndefined();
    });
  });
});
