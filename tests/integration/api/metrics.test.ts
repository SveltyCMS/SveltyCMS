/**
 * @file tests/integration/api/metrics.test.ts
 * @description Integration tests for Performance Metrics API endpoints
 *
 * The /api/metrics endpoint wraps cms.telemetry.checkUpdateStatus(); the
 * admin session created for the suite receives the metrics envelope with 200.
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

describe("Metrics API - Performance Metrics", () => {
  it("should get performance metrics", async () => {
    const response = await safeFetch(`${BASE_URL}/api/metrics`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    // Assert the payload, not just `typeof data === "object"` (true for any JSON).
    expect(data.success).toBe(true);
    expect(data.data).toBeDefined();
  });

  it("should include system metrics when available", async () => {
    const response = await safeFetch(`${BASE_URL}/api/metrics`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.data).toBeDefined();
  });

  it("should require authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/metrics`, {
      headers: { Origin: BASE_URL },
    });
    expect(response.status).toBe(401);
  });

  it("should support metric filtering", async () => {
    const response = await safeFetch(`${BASE_URL}/api/metrics?type=system`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.data).toBeDefined();
  });
});

describe("Metrics API - Admin Access", () => {
  it("should allow admin to access metrics", async () => {
    const response = await safeFetch(`${BASE_URL}/api/metrics`, {
      headers: { Cookie: authCookie, Origin: BASE_URL },
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.data).toBeDefined();
  });

  it("should require authentication for metrics", async () => {
    const response = await safeFetch(`${BASE_URL}/api/metrics`, {
      headers: { Origin: BASE_URL },
    });
    expect(response.status).toBe(401);
  });
});
