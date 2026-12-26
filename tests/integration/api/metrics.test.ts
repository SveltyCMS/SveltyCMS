/**
 * @file tests/integration/api/metrics.test.ts
 * @description Integration tests for Performance Metrics API endpoints.
 *
 * Features:
 * - Admin GET /api/metrics envelope contract
 * - Filtered GET /api/metrics?type=system check
 * - Unauthenticated 401 fail-closed check (without x-test-secret)
 */

import { beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { prepareAuthenticatedContext } from "../helpers/test-setup";
import { expectErrorEnvelope } from "../helpers/negative-assertions";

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
    expect(data.success).toBe(true);
    expect(data.data).toBeDefined();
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

  it("should require authentication", async () => {
    const response = await safeFetch(`${BASE_URL}/api/metrics`, {
      headers: { Origin: BASE_URL },
      skipTestSecret: true,
    });
    await expectErrorEnvelope(
      response,
      { status: 401, code: "UNAUTHORIZED" },
      "unauth GET /api/metrics",
    );
  });
});
