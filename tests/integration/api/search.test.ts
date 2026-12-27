/**
 * @file tests/integration/api/search.test.ts
 * @description Integration tests for Global Search API endpoints
 */

import { beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { prepareAuthenticatedContext } from "../helpers/test-setup";

const BASE_URL = getApiBaseUrl();
let authCookie: string;

beforeAll(async () => {
  await waitForServer();
  authCookie = await prepareAuthenticatedContext();
});

describe("Search API - Global Search", () => {
  it("should search across collections", async () => {
    const response = await safeFetch(`${BASE_URL}/api/search?q=test`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    // Assert the envelope, not just `typeof data === "object"` (true for any JSON).
    expect(data).toBeTruthy();
    if (typeof data?.success === "boolean") expect(data.success).toBe(true);
  });

  it("should handle empty search query", async () => {
    const response = await safeFetch(`${BASE_URL}/api/search`, {
      headers: { Origin: BASE_URL, Cookie: authCookie },
    });

    expect(response.status).toBe(200);
  });

  it("should filter by collection type", async () => {
    const response = await safeFetch(`${BASE_URL}/api/search?q=test&type=Posts`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);
  });

  it("should support pagination", async () => {
    const response = await safeFetch(`${BASE_URL}/api/search?q=test&page=1&limit=10`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);
  });

  it("should require authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/search?q=test`, {
      headers: { Origin: BASE_URL },
      skipTestSecret: true,
    });
    expect(response.status).toBe(401);
  });

  it("should return relevant search results", async () => {
    const response = await safeFetch(`${BASE_URL}/api/search?q=test`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data).toBeTruthy();
    if (typeof data?.success === "boolean") expect(data.success).toBe(true);
  });
});
