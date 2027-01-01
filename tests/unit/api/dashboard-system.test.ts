/**
 * @file tests/unit/api/dashboard-system.test.ts
 * @description Unit tests for the dashboard system, metrics, log and security handlers.
 *
 * Features:
 * - Health probe reports READY/DEGRADED from the database connection
 * - Metrics handler caches for 5 s and falls back to a zeroed report on failure
 * - System info handler narrows to the requested slice and caches per type
 * - Logs handler maps audit rows, filters locally and reports paging honestly
 * - System messages keep the healthy placeholder only while the audit store answers
 * - Cache metrics compute the hit rate; security posture reports incident details
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";
import { createMockRequestEvent } from "../utils/mock-event";

const mocks = vi.hoisted(() => ({
  getReport: vi.fn(),
  queryLogs: vi.fn(),
  getSystemInfo: vi.fn(),
  getSync: vi.fn(),
  set: vi.fn(),
  getStats: vi.fn(),
  countSecurityEntries: vi.fn(),
  getSecurityStats: vi.fn(),
  getActiveIncidents: vi.fn(),
}));

vi.mock("@src/services/observability/metrics-service", () => ({
  metricsService: { getReport: mocks.getReport },
}));
vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { queryLogs: mocks.queryLogs },
}));
vi.mock("@utils/system-info.server", () => ({
  getSystemInfo: mocks.getSystemInfo,
}));
vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: { getSync: mocks.getSync, set: mocks.set, getStats: mocks.getStats },
}));
vi.mock("@src/services/security/state-store", () => ({
  countSecurityEntries: mocks.countSecurityEntries,
}));
vi.mock("@src/services/security/response-service", () => ({
  securityResponseService: {
    getSecurityStats: mocks.getSecurityStats,
    getActiveIncidents: mocks.getActiveIncidents,
  },
}));

import {
  handleDashboardAudit,
  handleDashboardCacheMetrics,
  handleDashboardHealth,
  handleDashboardLogs,
  handleDashboardMetrics,
  handleDashboardSecurity,
  handleDashboardSystemInfo,
  handleDashboardSystemMessages,
} from "@src/routes/api/[...path]/handlers/dashboard/dashboard-system";

const tenantId = "tenant-1" as DatabaseId;

function ctx(
  path = "",
  opts: { detailed?: boolean; type?: string; tenant?: DatabaseId | null } = {},
) {
  const event = createMockRequestEvent({
    method: "GET",
    url: `http://localhost/api/dashboard${path}`,
  }) as unknown as RequestEvent;
  return {
    event,
    cms: {} as LocalCMS,
    tenantId: opts.tenant === undefined ? tenantId : (opts.tenant as DatabaseId),
    segments: ["dashboard"],
    query: { method: "dashboard", detailed: opts.detailed, type: opts.type },
  };
}

function report() {
  return {
    timestamp: 1,
    uptime: 2,
    requests: { total: 3, errors: 0, errorRate: 0, avgResponseTime: 1 },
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
    security: { rateLimitViolations: 7, cspViolations: 9, securityViolations: 0, authFailures: 0 },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSync.mockReturnValue(undefined);
});

describe("handleDashboardHealth", () => {
  it("reports READY when the database answers", async () => {
    const context = ctx();
    context.cms = {
      db: { isConnected: vi.fn().mockResolvedValue(true) },
    } as unknown as LocalCMS;

    const res = await handleDashboardHealth(context as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.overallStatus).toBe("READY");
    expect(body.database).toBe("connected");
    expect(body.components.database.status).toBe("healthy");
  });

  it("reports DEGRADED when the probe throws", async () => {
    const context = ctx();
    context.cms = {
      db: { isConnected: vi.fn().mockRejectedValue(new Error("down")) },
    } as unknown as LocalCMS;

    const body = await (await handleDashboardHealth(context as never)).json();

    expect(body.overallStatus).toBe("DEGRADED");
    expect(body.status).toBe("degraded");
    expect(body.components.database.message).toBe("Database unreachable");
  });

  it("reports DEGRADED when the cms has no database handle", async () => {
    const body = await (await handleDashboardHealth(ctx() as never)).json();

    expect(body.database).toBe("disconnected");
    expect(body.components.database.status).toBe("unhealthy");
  });
});

describe("handleDashboardMetrics", () => {
  it("returns the report and caches it for five seconds", async () => {
    const value = report();
    mocks.getReport.mockReturnValue(value);

    const body = await (await handleDashboardMetrics(ctx() as never)).json();

    expect(body).toEqual(value);
    expect(mocks.set).toHaveBeenCalledWith("dashboard:metrics:tenant-1:0", value, 5, "tenant-1");
  });

  it("serves a cached report without calling the metrics service", async () => {
    mocks.getSync.mockReturnValue({ cached: true });

    const body = await (await handleDashboardMetrics(ctx() as never)).json();

    expect(body).toEqual({ cached: true });
    expect(mocks.getReport).not.toHaveBeenCalled();
  });

  it("uses the global key when the request has no tenant", async () => {
    mocks.getReport.mockReturnValue(report());

    await handleDashboardMetrics(ctx("", { tenant: null }) as never);

    expect(mocks.set).toHaveBeenCalledWith(
      "dashboard:metrics:global:0",
      expect.anything(),
      5,
      null,
    );
  });

  it("falls back to a zeroed report when getReport throws", async () => {
    mocks.getReport.mockImplementation(() => {
      throw new Error("boom");
    });

    const res = await handleDashboardMetrics(ctx() as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.requests.total).toBe(0);
    expect(body.security.cspViolations).toBe(0);
    expect(mocks.set).toHaveBeenCalledWith("dashboard:metrics:tenant-1:0", body, 5, "tenant-1");
  });

  it("attaches memory, uptime and node version for detailed requests", async () => {
    mocks.getReport.mockReturnValue(report());
    mocks.getSystemInfo.mockResolvedValue({
      memory: { usedBytes: 5, totalBytes: 10 },
      os: { uptime: 42 },
    });

    const body = await (await handleDashboardMetrics(ctx("", { detailed: true }) as never)).json();

    expect(body.system.memory).toEqual({ used: 5, total: 10 });
    expect(body.system.uptime).toBe(42);
    expect(body.system.nodeVersion).toBe(process.version);
    expect(mocks.set).toHaveBeenCalledWith(
      "dashboard:metrics:tenant-1:1",
      expect.anything(),
      5,
      "tenant-1",
    );
  });

  it("keeps the detailed payload when the system-info probe fails", async () => {
    mocks.getReport.mockReturnValue(report());
    mocks.getSystemInfo.mockRejectedValue(new Error("probe down"));

    const body = await (await handleDashboardMetrics(ctx("", { detailed: true }) as never)).json();

    expect(body.system.memory).toEqual({ used: 0, total: 0 });
    expect(body.system.uptime).toBeGreaterThan(0);
  });
});

describe("handleDashboardSystemInfo", () => {
  const sysInfo = {
    os: { platform: "linux", release: "6.1", hostname: "host", uptime: 100, arch: "arm64" },
    cpu: {
      cores: { count: 4, perCore: [] },
      currentUsage: 12,
      currentLoad: 1,
      loadAverage: [1, 1, 1],
    },
    memory: { totalBytes: 100, usedBytes: 40, freeBytes: 60, usagePercent: 40, total: 100 },
    disk: { root: { totalGb: 10, usedGb: 4, freeGb: 6, usedPercentage: 40 } },
  };

  it("returns the full payload and caches it for five seconds", async () => {
    mocks.getSystemInfo.mockResolvedValue(sysInfo);

    const body = await (await handleDashboardSystemInfo(ctx() as never)).json();

    expect(body.osInfo.platform).toBe("linux");
    expect(body.cpuInfo.currentUsage).toBe(12);
    expect(body.memoryInfo.usedBytes).toBe(40);
    expect(body.diskInfo.root.usedPercentage).toBe(40);
    expect(mocks.set).toHaveBeenCalledWith("dashboard:system-info:full", body, 5);
  });

  it("narrows the payload to the requested slice and caches it for two seconds", async () => {
    mocks.getSystemInfo.mockResolvedValue(sysInfo);

    const body = await (await handleDashboardSystemInfo(ctx("", { type: "cpu" }) as never)).json();

    expect(Object.keys(body)).toEqual(["cpuInfo"]);
    expect(mocks.set).toHaveBeenCalledWith("dashboard:system-info:cpu", body, 2);
  });

  it("narrows the payload to each requested slice", async () => {
    mocks.getSystemInfo.mockResolvedValue(sysInfo);
    const slices: Record<string, string> = {
      cpu: "cpuInfo",
      memory: "memoryInfo",
      disk: "diskInfo",
      os: "osInfo",
    };

    for (const [type, key] of Object.entries(slices)) {
      mocks.getSync.mockReturnValue(undefined);
      const body = await (await handleDashboardSystemInfo(ctx("", { type }) as never)).json();
      expect(Object.keys(body)).toEqual([key]);
    }
  });

  it("serves cached system info", async () => {
    mocks.getSync.mockReturnValue({ osInfo: { platform: "cached" } });

    const body = await (await handleDashboardSystemInfo(ctx() as never)).json();

    expect(body.osInfo.platform).toBe("cached");
    expect(mocks.getSystemInfo).not.toHaveBeenCalled();
  });

  it("falls back to defaults when the probe fails", async () => {
    mocks.getSystemInfo.mockRejectedValue(new Error("probe down"));

    const res = await handleDashboardSystemInfo(ctx() as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.osInfo.platform).toBe("");
    expect(body.memoryInfo.totalBytes).toBe(0);
    expect(body.cpuInfo.cores.count).toBe(1);
  });
});

describe("handleDashboardLogs", () => {
  it("maps audit rows and derives the message", async () => {
    mocks.queryLogs.mockResolvedValue({
      success: true,
      data: [
        { _id: "1", action: "create", targetType: "posts", targetId: "p1", severity: "high" },
        { _id: "2", eventType: "login", severity: "info", timestamp: "2026-01-01" },
      ],
    });

    const body = await (await handleDashboardLogs(ctx("?limit=2") as never)).json();

    expect(mocks.queryLogs).toHaveBeenCalledWith({
      limit: 2,
      offset: 0,
      filters: undefined,
      tenantId: "tenant-1",
    });
    expect(body.logs[0].message).toBe("create posts p1");
    expect(body.logs[0].level).toBe("high");
    expect(body.logs[1].message).toBe("login");
    expect(body.hasMore).toBe(true);
  });

  it("reports hasMore from the fetched page even when the local filter drops rows", async () => {
    mocks.queryLogs.mockResolvedValue({
      success: true,
      data: [{ _id: "1", action: "create", severity: "info", message: "created" }],
    });

    const res = await handleDashboardLogs(ctx("?limit=1&level=warn") as never);
    const body = await res.json();

    expect(mocks.queryLogs).toHaveBeenCalledWith({
      limit: 1,
      offset: 0,
      filters: { severity: "warn" },
      tenantId: "tenant-1",
    });
    expect(body.logs).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.hasMore).toBe(true);
  });

  it("filters by search across message, action and event type", async () => {
    mocks.queryLogs.mockResolvedValue({
      success: true,
      data: [
        { _id: "1", action: "create", message: "Created a page" },
        { _id: "2", action: "login", eventType: "auth.login" },
        { _id: "3", action: "delete", message: "Deleted a page" },
      ],
    });

    const byMessage = await (await handleDashboardLogs(ctx("?search=page") as never)).json();
    const byEvent = await (await handleDashboardLogs(ctx("?search=AUTH") as never)).json();

    expect(byMessage.logs.map((l: { _id: string }) => l._id)).toEqual(["1", "3"]);
    expect(byEvent.logs.map((l: { _id: string }) => l._id)).toEqual(["2"]);
  });

  it("clamps a negative limit and page", async () => {
    mocks.queryLogs.mockResolvedValue({ success: true, data: [] });

    await handleDashboardLogs(ctx("?limit=-5&page=-3") as never);

    expect(mocks.queryLogs).toHaveBeenCalledWith({
      limit: 1,
      offset: 0,
      filters: undefined,
      tenantId: "tenant-1",
    });
  });

  it("turns a positive page into the matching store offset", async () => {
    mocks.queryLogs.mockResolvedValue({ success: true, data: [] });

    const body = await (await handleDashboardLogs(ctx("?limit=10&page=3") as never)).json();

    expect(mocks.queryLogs).toHaveBeenCalledWith({
      limit: 10,
      offset: 20,
      filters: undefined,
      tenantId: "tenant-1",
    });
    expect(body.page).toBe(3);
  });

  it("rejects a limit above the maximum", async () => {
    await expect(handleDashboardLogs(ctx("?limit=101") as never)).rejects.toMatchObject({
      status: 400,
      message: "Limit exceeds maximum of 100",
    });
    expect(mocks.queryLogs).not.toHaveBeenCalled();
  });

  it("fails when the audit store reports an error", async () => {
    mocks.queryLogs.mockResolvedValue({ success: false, message: "store offline" });

    await expect(handleDashboardLogs(ctx() as never)).rejects.toMatchObject({
      status: 500,
      message: "store offline",
    });
  });
});

describe("handleDashboardAudit", () => {
  it("returns the raw rows and caps the limit", async () => {
    mocks.queryLogs.mockResolvedValue({ success: true, data: [{ _id: "1" }] });

    const body = await (await handleDashboardAudit(ctx("?limit=500") as never)).json();

    expect(mocks.queryLogs).toHaveBeenCalledWith({ limit: 100, tenantId: "tenant-1" });
    expect(body).toEqual([{ _id: "1" }]);
  });

  it("clamps a negative limit and defaults when no rows come back", async () => {
    mocks.queryLogs.mockResolvedValue({ success: true });

    const body = await (await handleDashboardAudit(ctx("?limit=-9") as never)).json();

    expect(mocks.queryLogs).toHaveBeenCalledWith({ limit: 1, tenantId: "tenant-1" });
    expect(body).toEqual([]);
  });

  it("fails when the audit store reports an error", async () => {
    mocks.queryLogs.mockResolvedValue({ success: false });

    await expect(handleDashboardAudit(ctx() as never)).rejects.toMatchObject({
      status: 500,
      message: "Failed to query audit logs",
    });
  });
});

describe("handleDashboardSystemMessages", () => {
  it("maps severity to the widget message type", async () => {
    mocks.queryLogs.mockResolvedValue({
      success: true,
      data: [
        {
          _id: "1",
          action: "breach",
          severity: "critical",
          message: "critical hit",
          timestamp: "t1",
        },
        { _id: "2", action: "warn", severity: "medium", message: "disk filling", timestamp: "t2" },
        { _id: "3", action: "info", severity: "low", timestamp: "t3" },
      ],
    });

    const body = await (await handleDashboardSystemMessages(ctx() as never)).json();

    expect(body).toHaveLength(3);
    expect(body[0]).toMatchObject({
      id: "1",
      title: "breach",
      type: "error",
      message: "critical hit",
    });
    expect(body[1].type).toBe("warning");
    expect(body[2].type).toBe("info");
    expect(body[2].message).toBe("info");
  });

  it("answers an empty audit log with the healthy placeholder", async () => {
    mocks.queryLogs.mockResolvedValue({ success: true, data: [] });

    const body = await (await handleDashboardSystemMessages(ctx() as never)).json();

    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ id: "mock-1", title: "System Healthy", type: "info" });
  });

  it("returns an empty list when the audit store fails", async () => {
    mocks.queryLogs.mockRejectedValue(new Error("store offline"));

    const res = await handleDashboardSystemMessages(ctx() as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual([]);
  });

  it("returns an empty list when the audit store reports failure", async () => {
    mocks.queryLogs.mockResolvedValue({ success: false, message: "store offline" });

    const body = await (await handleDashboardSystemMessages(ctx() as never)).json();

    expect(body).toEqual([]);
  });

  it("caps an oversized limit", async () => {
    mocks.queryLogs.mockResolvedValue({ success: true, data: [] });

    await handleDashboardSystemMessages(ctx("?limit=100000") as never);

    expect(mocks.queryLogs).toHaveBeenCalledWith({ limit: 100, tenantId: "tenant-1" });
  });
});

describe("handleDashboardCacheMetrics", () => {
  it("computes the hit rate and exposes the extended counters", async () => {
    mocks.getStats.mockResolvedValue({
      hits: 3,
      misses: 1,
      size: 10,
      sets: 2,
      deletes: 1,
      byCategory: { api: 4 },
      byTenant: { "tenant-1": 3 },
    });

    const body = await (await handleDashboardCacheMetrics(ctx() as never)).json();

    expect(body.overall).toMatchObject({
      hits: 3,
      misses: 1,
      hitRate: 75,
      sets: 2,
      deletes: 1,
      size: 10,
      totalOperations: 4,
    });
    expect(body.byCategory).toEqual({ api: 4 });
    expect(body.byTenant).toEqual({ "tenant-1": 3 });
  });

  it("degrades to zero counters when getStats throws", async () => {
    mocks.getStats.mockRejectedValue(new Error("cache down"));

    const res = await handleDashboardCacheMetrics(ctx() as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.overall).toMatchObject({ hits: 0, misses: 0, hitRate: 0, totalOperations: 0 });
    expect(body.byCategory).toEqual({});
  });
});

describe("handleDashboardSecurity", () => {
  it("returns the posture with incident details and metrics counters", async () => {
    mocks.getSecurityStats.mockResolvedValue({
      activeIncidents: 2,
      totalIncidentsLast24h: 5,
      threatDistribution: { high: 1, low: 4 },
    });
    mocks.getActiveIncidents.mockResolvedValue([
      {
        id: "inc-1",
        clientIp: "203.0.113.9",
        threatLevel: "high",
        timestamp: "2026-01-01T00:00:00Z",
        indicators: ["a", "b"],
        responseActions: ["block"],
      },
    ]);
    mocks.countSecurityEntries.mockImplementation(async (kind: string) =>
      kind === "block" ? 4 : 6,
    );
    mocks.getReport.mockReturnValue(report());

    const body = await (await handleDashboardSecurity(ctx() as never)).json();

    expect(body.stats).toMatchObject({
      activeIncidents: 2,
      blockedIPs: 4,
      throttledIPs: 6,
      cspViolations: 9,
      rateLimitHits: 7,
      totalIncidents: 5,
    });
    expect(body.incidents).toEqual([
      {
        id: "inc-1",
        clientIp: "203.0.113.9",
        threatLevel: "high",
        timestamp: "2026-01-01T00:00:00Z",
        indicatorCount: 2,
        responseActions: ["block"],
      },
    ]);
  });

  it("keeps the endpoint up when the metrics report throws", async () => {
    mocks.getSecurityStats.mockResolvedValue({
      activeIncidents: 0,
      totalIncidentsLast24h: 0,
      threatDistribution: {},
    });
    mocks.getActiveIncidents.mockResolvedValue([]);
    mocks.countSecurityEntries.mockResolvedValue(0);
    mocks.getReport.mockImplementation(() => {
      throw new Error("metrics down");
    });

    const res = await handleDashboardSecurity(ctx() as never);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.stats.cspViolations).toBe(0);
    expect(body.stats.rateLimitHits).toBe(0);
    expect(body.incidents).toEqual([]);
  });
});
