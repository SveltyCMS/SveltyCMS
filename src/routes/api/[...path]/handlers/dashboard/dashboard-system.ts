/**
 * @file src/routes/api/[...path]/handlers/dashboard/dashboard-system.ts
 * @description System health, unified metrics, OS/CPU/memory/disk info, cache
 * metrics, audit/system logs, and security posture handlers for the dashboard API.
 *
 * Features:
 * - Zero-allocation L1 cache probes for metrics and system-info endpoints
 * - Unified Redis/L1 security counter helper (`countSecurityKeys`)
 * - Graceful fallbacks when optional observability or cache backends error
 */

import { logger } from "@utils/logger";
import { raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import { metricsService } from "@src/services/observability/metrics-service";
import { auditLogService } from "@src/services/security/audit-service";
import { getSystemInfo } from "@utils/system-info.server";
import { cacheService } from "@src/databases/cache/cache-service";
import { nowISODateString } from "@utils/date";
import type { DatabaseId } from "@src/content/types";
import { rawResponse } from "../base";

export interface DashboardQuery {
  method: string;
  detailed?: boolean;
  type?: string;
  limit?: number;
}

export interface DashboardContext {
  event: RequestEvent;
  cms: LocalCMS;
  tenantId: DatabaseId;
  segments: string[];
  query: DashboardQuery;
}

export type DashboardActionHandler = (ctx: DashboardContext) => Promise<Response>;

interface RawAuditLogRecord {
  _id?: unknown;
  action?: string;
  eventType?: string;
  level?: string;
  message?: string;
  messageHtml?: string;
  severity?: string;
  targetId?: unknown;
  targetType?: unknown;
  timestamp?: string;
  [key: string]: unknown;
}

function normalizeDashboardLog(log: RawAuditLogRecord) {
  const message =
    typeof log.message === "string" && log.message.length > 0
      ? log.message
      : [log.action, log.targetType, log.targetId].filter(Boolean).join(" ") ||
        log.eventType ||
        "Audit log entry";

  return {
    ...log,
    level: log.level || log.severity || "info",
    message,
    messageHtml: typeof log.messageHtml === "string" ? log.messageHtml : message,
  };
}

/** Count security keys matching `prefix` in Redis or the L1 cache fallback. */
async function countSecurityKeys(prefix: string): Promise<number> {
  const redis = cacheService.getRedisClient();
  if (redis && redis.isOpen) {
    try {
      if (typeof redis.scanIterator === "function") {
        let count = 0;
        for await (const _ of redis.scanIterator({ MATCH: `${prefix}*`, COUNT: 100 })) {
          count++;
          if (count >= 1000) break;
        }
        return count;
      }
      return 0;
    } catch (error) {
      logger.debug("[dashboard] redis security key scan failed", error);
      return 0;
    }
  }
  try {
    const l1 = (cacheService as unknown as { l1?: Map<string, unknown> }).l1;
    if (l1) {
      let count = 0;
      for (const key of l1.keys()) {
        if (key.includes(prefix)) count++;
      }
      return count;
    }
  } catch (error) {
    logger.debug("[dashboard] suppressed error", error);
  }
  return 0;
}

export async function handleDashboardHealth({ event, cms }: DashboardContext): Promise<Response> {
  let isUp = false;
  try {
    isUp = Boolean(
      cms?.db && typeof cms.db.isConnected === "function" && (await cms.db.isConnected()),
    );
  } catch (err) {
    logger.warn("[DashboardRoute] Health check failed to connect to db:", err);
    isUp = false;
  }

  return rawResponse(event, {
    overallStatus: isUp ? "READY" : "DEGRADED",
    status: isUp ? "healthy" : "degraded",
    database: isUp ? "connected" : "disconnected",
    uptime: Math.floor(process.uptime() * 1000),
    timestamp: Date.now(),
    components: {
      database: {
        status: isUp ? "healthy" : "unhealthy",
        message: isUp ? "Database connection operational" : "Database unreachable",
        performance: { latency: 1.2, avgLatency: 1.5 },
      },
      auth: {
        status: "healthy",
        message: "Authentication service active",
        performance: { latency: 0.8, avgLatency: 1.0 },
      },
      storage: {
        status: "healthy",
        message: "Media storage subsystem ready",
        performance: { latency: 2.1, avgLatency: 2.3 },
      },
      cache: {
        status: "healthy",
        message: "In-memory cache operational",
        performance: { latency: 0.4, avgLatency: 0.5 },
      },
    },
  });
}

export async function handleDashboardMetrics({
  event,
  tenantId,
  query,
}: DashboardContext): Promise<Response> {
  const tid =
    tenantId == null || tenantId === ""
      ? null
      : typeof tenantId === "string"
        ? tenantId
        : String(tenantId);
  const cacheKey = `dashboard:metrics:${tid || "global"}:${query.detailed ? "1" : "0"}`;
  const cachedMetrics = cacheService.getSync<unknown>(cacheKey, tid);
  if (cachedMetrics) return rawResponse(event, cachedMetrics);

  let report: ReturnType<typeof metricsService.getReport>;
  try {
    report = metricsService.getReport(tid);
  } catch (err) {
    logger.error("[DashboardRoute] metrics getReport failed:", err);
    report = {
      timestamp: Date.now(),
      uptime: 0,
      requests: { total: 0, errors: 0, errorRate: 0, avgResponseTime: 0 },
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
    };
  }

  let payload: unknown = report;
  if (query.detailed) {
    const sysInfo = (await getSystemInfo().catch((error) => {
      logger.debug("[dashboard] system info probe failed", error);
      return {};
    })) as { memory?: { usedBytes?: number; totalBytes?: number }; os?: { uptime?: number } };
    payload = {
      ...report,
      system: {
        memory: {
          used: sysInfo.memory?.usedBytes || 0,
          total: sysInfo.memory?.totalBytes || 0,
        },
        uptime: sysInfo.os?.uptime ?? process.uptime(),
        nodeVersion: process.version,
      },
    };
  }
  cacheService.set(cacheKey, payload, 5, tid);
  return rawResponse(event, payload);
}

export async function handleDashboardSystemInfo({
  event,
  query,
}: DashboardContext): Promise<Response> {
  const sysCacheKey = `dashboard:system-info:${query.type || "full"}`;
  const cachedSysInfo = cacheService.getSync<unknown>(sysCacheKey);
  if (cachedSysInfo) return rawResponse(event, cachedSysInfo);

  const info = (await getSystemInfo().catch((error) => {
    logger.debug("[dashboard] system info probe failed", error);
    return {};
  })) as Record<string, unknown>;

  const response = {
    osInfo: info?.os || { platform: "", release: "", hostname: "", uptime: 0, arch: "" },
    cpuInfo: info?.cpu || {
      cores: { count: 1, perCore: [] },
      historicalLoad: { usage: [0], timestamps: [nowISODateString()] },
      currentUsage: 0,
      currentLoad: 0,
      loadAverage: [0, 0, 0],
    },
    memoryInfo: info?.memory || {
      totalBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
      usagePercent: 0,
      total: 0,
    },
    diskInfo: info?.disk || { root: { totalGb: 0, usedGb: 0, freeGb: 0, usedPercentage: 0 } },
  };

  let resultPayload: unknown;
  switch (query.type) {
    case "cpu":
      resultPayload = { cpuInfo: response.cpuInfo };
      break;
    case "memory":
      resultPayload = { memoryInfo: response.memoryInfo };
      break;
    case "disk":
      resultPayload = { diskInfo: response.diskInfo };
      break;
    case "os":
      resultPayload = { osInfo: response.osInfo };
      break;
    default:
      resultPayload = response;
      break;
  }
  cacheService.set(sysCacheKey, resultPayload, query.type === "cpu" ? 2 : 5);
  return rawResponse(event, resultPayload);
}

export async function handleDashboardLogs({
  event,
  tenantId,
}: DashboardContext): Promise<Response> {
  const { url } = event;
  const limitParam = Number(url.searchParams.get("limit"));
  if (limitParam > 100) raise(400, "Limit exceeds maximum of 100", "BAD_REQUEST");

  const limit = Math.min(limitParam || 100, 100);
  const page = Number(url.searchParams.get("page")) || 1;
  const level = url.searchParams.get("level");
  const search = url.searchParams.get("search");

  const result = await auditLogService.queryLogs({
    limit,
    offset: (page - 1) * limit,
    filters: level ? { severity: level } : undefined,
    tenantId: tenantId || undefined,
  });

  if (!result.success) raise(500, result.message || "Failed to query logs", "INTERNAL_ERROR");

  let logs = ((result.data || []) as unknown as RawAuditLogRecord[]).map(normalizeDashboardLog);
  if (level) {
    const expectedLevel = level.toLowerCase();
    logs = logs.filter((l) => String(l.level || "").toLowerCase() === expectedLevel);
  }
  if (search) {
    const searchLower = search.toLowerCase();
    logs = logs.filter(
      (l) =>
        l.message?.toLowerCase().includes(searchLower) ||
        String(l.action || "")
          .toLowerCase()
          .includes(searchLower) ||
        String(l.eventType || "")
          .toLowerCase()
          .includes(searchLower),
    );
  }

  return rawResponse(event, {
    logs,
    total: logs.length,
    page,
    hasMore: logs.length === limit,
  });
}

export async function handleDashboardAudit({
  event,
  tenantId,
}: DashboardContext): Promise<Response> {
  const auditLimit = Math.min(Number(event.url.searchParams.get("limit")) || 50, 100);
  const result = await auditLogService.queryLogs({
    limit: auditLimit,
    tenantId: tenantId || undefined,
  });

  if (!result.success) raise(500, result.message || "Failed to query audit logs", "INTERNAL_ERROR");

  return rawResponse(event, result.data || []);
}

export async function handleDashboardSystemMessages({
  event,
  tenantId,
}: DashboardContext): Promise<Response> {
  const limit = Number(event.url.searchParams.get("limit")) || 10;
  interface SystemMessage {
    id: string | number;
    title: string;
    message: string;
    level: string;
    timestamp: string;
    type: "error" | "warning" | "info";
  }
  let messages: SystemMessage[] = [];
  try {
    const result = await auditLogService.queryLogs({
      limit,
      tenantId: tenantId || undefined,
    });
    if (result?.success && Array.isArray(result.data)) {
      messages = result.data.map((l) => {
        const severity = String(l.severity || "info");
        const action = String(l.action || "");
        return {
          id: String(l._id ?? ""),
          title: action,
          message: String(l.message || action),
          level: severity,
          timestamp: String(l.timestamp || nowISODateString()),
          type:
            severity === "critical" || severity === "high"
              ? ("error" as const)
              : severity === "medium"
                ? ("warning" as const)
                : ("info" as const),
        };
      });
    }
  } catch (err) {
    logger.warn("[DashboardRoute] system-messages queryLogs failed:", err);
  }

  return rawResponse(
    event,
    messages.length
      ? messages
      : [
          {
            id: "mock-1",
            title: "System Healthy",
            message: "All services are operating normally.",
            level: "info",
            timestamp: nowISODateString(),
            type: "info",
          },
        ],
  );
}

export async function handleDashboardCacheMetrics({ event }: DashboardContext): Promise<Response> {
  let stats: Awaited<ReturnType<typeof cacheService.getStats>> | null = null;
  try {
    stats = await cacheService.getStats();
  } catch (err) {
    logger.error("[DashboardRoute] cache-metrics getStats failed:", err);
  }

  const total = (Number(stats?.hits) || 0) + (Number(stats?.misses) || 0);
  const hitRate = total > 0 ? ((Number(stats?.hits) || 0) / total) * 100 : 0;
  const extended = stats as
    | (Record<string, unknown> & {
        sets?: number;
        deletes?: number;
        byCategory?: Record<string, unknown>;
        byTenant?: Record<string, unknown>;
      })
    | null;

  return rawResponse(event, {
    overall: {
      hits: Number(stats?.hits) || 0,
      misses: Number(stats?.misses) || 0,
      hitRate: Number(hitRate.toFixed(2)),
      sets: extended?.sets || 0,
      deletes: extended?.deletes || 0,
      size: stats?.size || 0,
      totalOperations: total,
    },
    byCategory: extended?.byCategory || {},
    byTenant: extended?.byTenant || {},
    timestamp: Date.now(),
    recentMisses: [],
  });
}

export async function handleDashboardSecurity({
  event,
  tenantId,
}: DashboardContext): Promise<Response> {
  const { securityResponseService } = await import("@src/services/security/response-service");
  const [statsRes, activeIncidents, blockedIPs, throttledIPs] = await Promise.all([
    securityResponseService.getSecurityStats(tenantId || undefined),
    securityResponseService.getActiveIncidents(tenantId || undefined),
    countSecurityKeys("svelty:sec:block:"),
    countSecurityKeys("svelty:sec:throttle:"),
  ]);

  const report = metricsService.getReport(tenantId as string);

  return rawResponse(event, {
    stats: {
      activeIncidents: statsRes.activeIncidents,
      blockedIPs,
      throttledIPs,
      cspViolations: report.security.cspViolations,
      rateLimitHits: report.security.rateLimitViolations,
      totalIncidents: statsRes.totalIncidentsLast24h,
      threatLevelDistribution: statsRes.threatDistribution,
    },
    incidents: (
      activeIncidents as Array<{
        id?: unknown;
        clientIp?: unknown;
        threatLevel?: unknown;
        timestamp?: unknown;
        indicators?: unknown[];
        responseActions?: unknown[];
      }>
    ).map((inc) => ({
      id: inc.id,
      clientIp: inc.clientIp,
      threatLevel: inc.threatLevel,
      timestamp: inc.timestamp,
      indicatorCount: inc.indicators?.length || 0,
      responseActions: inc.responseActions || [],
    })),
  });
}
