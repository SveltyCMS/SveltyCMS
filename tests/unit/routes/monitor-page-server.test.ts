/**
 * @file tests/unit/routes/monitor-page-server.test.ts
 * @description Monitor server load: admin gate, real security/queue contracts,
 * resilient partial failures, and the `loadedAt` stamp.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { expectAdminGate } from "../utils/page-server-gate";

vi.mock("@src/services/security/response-service", () => ({
  securityResponseService: {
    getSecurityStats: vi.fn(),
    getActiveIncidents: vi.fn(),
  },
}));

vi.mock("@src/services/security/state-store", () => ({
  countSecurityEntries: vi.fn(),
}));

vi.mock("@src/services/background/webhook-service", () => ({
  webhookService: {
    getWebhooks: vi.fn(),
  },
}));

vi.mock("@src/services/observability/metrics-service", () => ({
  metricsService: {
    getSystemMetrics: vi.fn(),
  },
}));

vi.mock("@src/stores/system/state.svelte.ts", () => ({
  getSystemState: vi.fn(),
}));

vi.mock("@src/services/security/audit-service", () => ({
  queryAuditLogs: vi.fn(),
}));

import { securityResponseService } from "@src/services/security/response-service";
import { countSecurityEntries } from "@src/services/security/state-store";
import { webhookService } from "@src/services/background/webhook-service";
import { metricsService } from "@src/services/observability/metrics-service";
import { getSystemState } from "@src/stores/system/state.svelte.ts";
import { queryAuditLogs } from "@src/services/security/audit-service";
import { load } from "../../../src/routes/(app)/config/monitor/+page.server";

const mockGetSecurityStats = vi.mocked(securityResponseService.getSecurityStats);
const mockGetActiveIncidents = vi.mocked(securityResponseService.getActiveIncidents);
const mockCountSecurityEntries = vi.mocked(countSecurityEntries);
const mockGetWebhooks = vi.mocked(webhookService.getWebhooks);
const mockGetSystemMetrics = vi.mocked(metricsService.getSystemMetrics);
const mockGetSystemState = vi.mocked(getSystemState);
const mockQueryAuditLogs = vi.mocked(queryAuditLogs);

function adminEvent(dbAdapter?: unknown) {
  return {
    locals: {
      user: { _id: "u1", role: "admin" },
      isAdmin: true,
      tenantId: "t1",
      ...(dbAdapter ? { dbAdapter } : {}),
    },
    depends: vi.fn(),
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSecurityStats.mockRejectedValue(new Error("unavailable"));
  mockGetActiveIncidents.mockRejectedValue(new Error("unavailable"));
  mockCountSecurityEntries.mockResolvedValue(0);
  mockGetWebhooks.mockRejectedValue(new Error("unavailable"));
  mockGetSystemMetrics.mockRejectedValue(new Error("unavailable"));
  mockGetSystemState.mockImplementation(() => {
    throw new Error("unavailable");
  });
  mockQueryAuditLogs.mockRejectedValue(new Error("unavailable"));
});

describe("monitor +page.server load", () => {
  it("returns safe defaults for admin when services fail and throws 403 for non-admin", async () => {
    const event = { depends: vi.fn() };
    const data = (await expectAdminGate(load, {
      event,
      nonAdminLocals: { user: { _id: "u2", role: "editor" } },
    })) as {
      security: Record<string, unknown>;
      webhooks: Record<string, unknown>;
      systemState: { overallState: string };
      system: { uptime: number };
      queue: Record<string, unknown>;
      auditLogs: unknown[];
      loadedAt: string;
    };

    // The page's 30 s poll invalidates this dependency; a load that forgets to
    // register it freezes the dashboard on first paint.
    expect(event.depends).toHaveBeenCalledWith("app:monitor");

    expect(data.security).toEqual({
      activeIncidents: 0,
      totalIncidentsLast24h: 0,
      blockedIpsCount: 0,
      recentIncidents: [],
    });
    expect(data.webhooks).toEqual({ total: 0, active: 0, failures: 0 });
    expect(data.systemState.overallState).toBe("unknown");
    expect(data.system.uptime).toBe(0);
    expect(data.queue).toEqual({ pending: 0, running: 0, active: 0, failed: 0 });
    expect(Array.isArray(data.auditLogs)).toBe(true);
    expect(typeof data.loadedAt).toBe("string");
  });

  it("maps the real security stats, incidents, webhooks, metrics, and queue contracts", async () => {
    mockGetSecurityStats.mockResolvedValue({
      activeIncidents: 2,
      totalIncidentsLast24h: 5,
      threatDistribution: { low: 1, medium: 1, high: 1, critical: 2 },
    });

    const incidents = Array.from({ length: 6 }, (_, index) => ({
      id: `inc-${index}`,
      clientIp: `10.0.0.${index}`,
      indicators: [
        {
          evidence: "evidence",
          severity: 5,
          timestamp: index,
          type: "suspicious_pattern" as const,
        },
      ],
      resolved: false,
      responseActions: ["block" as const],
      threatLevel: "high" as const,
      timestamp: 1_700_000_000_000 + index * 1_000,
    }));
    mockGetActiveIncidents.mockResolvedValue(incidents);
    mockCountSecurityEntries.mockResolvedValue(3);

    mockGetWebhooks.mockResolvedValue([
      {
        id: "wh-1",
        name: "Active healthy hook",
        url: "https://example.com/hook",
        events: ["*"],
        active: true,
        tenantId: "t1",
        failureCount: 2,
      },
      {
        id: "wh-2",
        name: "Paused hook",
        url: "https://example.com/paused",
        events: ["*"],
        active: false,
        tenantId: "t1",
        failureCount: 1,
      },
      {
        id: "wh-3",
        name: "Active hook without counter",
        url: "https://example.com/hook-3",
        events: ["*"],
        active: true,
        tenantId: "t1",
      },
    ]);

    mockGetSystemMetrics.mockResolvedValue({
      timestamp: 1_700_000_000_000,
      uptime: 123_456,
      requests: { total: 10, errors: 2, errorRate: 20, avgResponseTime: 12.4 },
      authentication: {
        validations: 0,
        failures: 0,
        successRate: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheHitRate: 0,
      },
      api: {
        requests: 0,
        errors: 0,
        cacheHits: 0,
        l1Hits: 0,
        l2Hits: 0,
        cacheMisses: 0,
        cacheHitRate: 0,
      },
      graphql: {
        schemaHits: 0,
        schemaMisses: 0,
        schemaRebuildMs: 0,
        responseHits: 0,
        responseMisses: 0,
        schemaHitRate: 0,
        responseHitRate: 0,
      },
      performance: { slowRequests: 0, avgHookExecutionTime: 0, bottlenecks: [] },
      security: {
        rateLimitViolations: 0,
        cspViolations: 0,
        securityViolations: 0,
        authFailures: 0,
      },
    });

    mockGetSystemState.mockReturnValue({
      overallState: "DEGRADED",
      services: {
        database: {
          status: "healthy",
          message: "Database initialized",
          lastChecked: 1_700_000_000_000,
          metrics: { initializationDuration: 2, failureCount: 0 },
        },
        cache: {
          status: "unhealthy",
          message: "Cache offline",
          lastChecked: 1_700_000_005_000,
          metrics: { initializationDuration: 137, failureCount: 2 },
        },
      },
      performanceMetrics: {
        totalInitializations: 0,
        successfulInitializations: 0,
        failedInitializations: 0,
        recoveryCount: 0,
        stateTransitions: [],
      },
    } as unknown as ReturnType<typeof getSystemState>);

    mockQueryAuditLogs.mockResolvedValue({
      success: true,
      data: [{ _id: "audit-1", timestamp: "2026-01-01T00:00:00.000Z" }],
    } as unknown as Awaited<ReturnType<typeof queryAuditLogs>>);

    const jobsCount = vi.fn((filter: { status?: string }) => {
      const counts: Record<string, number> = { pending: 2, running: 1, failed: 4 };
      return Promise.resolve({ success: true, data: counts[filter.status ?? ""] ?? 0 });
    });
    const dbAdapter = { system: { jobs: { count: jobsCount } } };

    const data: any = await load(adminEvent(dbAdapter));

    expect(data.security.activeIncidents).toBe(2);
    expect(data.security.totalIncidentsLast24h).toBe(5);
    expect(data.security.blockedIpsCount).toBe(3);
    expect(data.security.recentIncidents).toHaveLength(5);
    // Newest incident first; the oldest of six is dropped.
    expect(data.security.recentIncidents[0]).toMatchObject({
      id: "inc-5",
      clientIp: "10.0.0.5",
      threatLevel: "high",
      indicatorCount: 1,
      responseActions: ["block"],
    });
    expect(data.security.recentIncidents[4].id).toBe("inc-1");

    expect(data.webhooks).toEqual({ total: 3, active: 2, failures: 3 });
    expect(data.system).toEqual({
      uptime: 123_456,
      requests: { total: 10, errors: 2, errorRate: 20, avgResponseTime: 12.4 },
    });

    expect(data.systemState.overallState).toBe("DEGRADED");
    expect(data.systemState.services).toEqual([
      {
        name: "database",
        status: "healthy",
        message: "Database initialized",
        lastChecked: 1_700_000_000_000,
        initDuration: 2,
        failures: 0,
      },
      {
        name: "cache",
        status: "unhealthy",
        message: "Cache offline",
        lastChecked: 1_700_000_005_000,
        initDuration: 137,
        failures: 2,
      },
    ]);

    expect(data.queue).toEqual({ pending: 2, running: 1, active: 3, failed: 4 });
    expect(jobsCount).toHaveBeenCalledTimes(3);
    expect(jobsCount).toHaveBeenCalledWith({ status: "pending", tenantId: "t1" });
    expect(jobsCount).toHaveBeenCalledWith({ status: "running", tenantId: "t1" });
    expect(jobsCount).toHaveBeenCalledWith({ status: "failed", tenantId: "t1" });

    expect(data.auditLogs).toHaveLength(1);
    expect(data.auditLogs[0]._id).toBe("audit-1");
  });

  it("keeps incident telemetry when the blocked-IP count fails", async () => {
    mockGetSecurityStats.mockResolvedValue({
      activeIncidents: 1,
      totalIncidentsLast24h: 1,
      threatDistribution: { low: 0, medium: 0, high: 1, critical: 0 },
    });
    mockGetActiveIncidents.mockResolvedValue([]);
    mockCountSecurityEntries.mockRejectedValue(new Error("cache offline"));

    const data: any = await load(adminEvent());

    expect(data.security.activeIncidents).toBe(1);
    expect(data.security.blockedIpsCount).toBe(0);
  });
});
