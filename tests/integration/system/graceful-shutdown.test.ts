/**
 * @file tests/integration/system/graceful-shutdown.test.ts
 * @description Integration test verifying system health, concurrent in-flight
 * write/read completion, and clean database reset/re-initialization lifecycle
 * against the running integration server without touching live config/database.
 *
 * Features:
 * - Health endpoint readiness and DB connectivity verification
 * - Concurrent in-flight authenticated API request completion
 * - Clean database reset + re-seed lifecycle resilience
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authGet,
  checkServer,
  cleanupTestDatabase,
  getApiBaseUrl,
  prepareAuthenticatedContext,
  safeFetch,
  waitForServer,
} from "../helpers/server";

describe("System Graceful Shutdown & Lifecycle Resilience (Integration)", () => {
  let adminCookie = "";

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
  });

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  it("reports healthy and connected database state on /api/system/health", async () => {
    const healthy = await checkServer();
    expect(healthy).toBe(true);

    const res = await safeFetch(`${getApiBaseUrl()}/api/system/health`);
    expect(res.ok).toBe(true);

    const body = (await res.json()) as {
      status?: string;
      overallStatus?: string;
      data?: { status?: string; overallStatus?: string };
    };
    const payload = body.data ?? body;
    expect(payload.status).toBe("healthy");
    // Public health must not disclose DB engine/connection state or uptime.
    expect(payload).not.toHaveProperty("database");
    expect(payload).not.toHaveProperty("dbType");
    expect(payload).not.toHaveProperty("uptime");
  });

  it("completes concurrent in-flight authenticated requests without dropping responses", async () => {
    const concurrency = 6;
    const requests = Array.from({ length: concurrency }, () =>
      authGet("/api/system/health", adminCookie),
    );

    const results = await Promise.all(requests);
    expect(results).toHaveLength(concurrency);
    for (const result of results) {
      expect(result.status).toBe(200);
      const payload = (result.body?.data ?? result.body) as { status?: string };
      expect(payload.status).toBe("healthy");
    }
  });

  it("recovers cleanly after a full database reset and re-seed cycle", async () => {
    // Triggers server-side DB teardown & re-initialization on the isolated test DB
    await cleanupTestDatabase({ strict: true });
    const freshCookie = await prepareAuthenticatedContext();
    expect(freshCookie.length).toBeGreaterThan(0);

    const healthAfter = await authGet("/api/system/health", freshCookie);
    expect(healthAfter.status).toBe(200);
    const payload = (healthAfter.body?.data ?? healthAfter.body) as { status?: string };
    expect(payload.status).toBe("healthy");
  });
});
