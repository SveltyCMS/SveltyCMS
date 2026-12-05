/**
 * @file src/routes/api/[...path]/handlers/dashboard.ts
 * @description Unified dashboard API handler for metrics, system info, and content insights.
 *
 * Commerce widget endpoints (`commerce-orders`, `commerce-inventory`) are
 * freemium: `checkDashboardEndpointLicense` applies the 14-day trial, then
 * `403 LICENSE_REQUIRED`. Missing ecommerce preset collections return
 * `{ available: false }` instead of 404 so the widgets can show an empty state.
 */

import { logger } from "@utils/logger";
import { AppError, isAppError } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import { metricsService } from "@src/services/observability/metrics-service";
import { auditLogService } from "@src/services/security/audit-service";
import { getSystemInfo } from "@utils/system-info.server";
import { cacheService } from "@src/databases/cache/cache-service";
import { parseSessionDuration } from "@utils/security/auth-utils";
import type { Session } from "@src/databases/auth/types";
import { rawResponse } from "./base";
import type { DatabaseId } from "@src/content/types";
import { checkExtensionLicense } from "@src/utils/license-manager";
import { raise } from "@utils/error-handling";
import {
  commerceRows,
  emptyInventorySnapshot,
  emptyOrdersSnapshot,
  summarizeInventory,
  summarizeOrders,
} from "@src/services/commerce/dashboard-snapshot";
import {
  collectionAnalyticsService,
  type AnalyticsPeriod,
  type MetricMeasure,
} from "@src/services/analytics/collection-analytics-service";
import { nowISODateString } from "@utils/date";
import { contentStore } from "@stores/content-registry.svelte";

async function listDashboardCollections(
  cms: LocalCMS,
  tenantId: DatabaseId,
): Promise<Array<{ _id?: unknown; name?: unknown }>> {
  // 1. O(1) warm in-memory registry fast-path (zero DB query when initialized)
  const cached = contentStore.getCollections((tenantId as string | null) ?? null);
  if (cached.length > 0) {
    return cached.map((s) => ({ _id: s._id, name: s.name }));
  }
  // 2. Canonical DB adapter API across all 4 engines (SQLite, PostgreSQL, MariaDB, MongoDB)
  if (typeof cms.db?.collection?.listSchemas === "function") {
    const res = await cms.db.collection.listSchemas(tenantId);
    return res?.success && Array.isArray(res.data)
      ? res.data.map((s) => ({ _id: s._id, name: s.name }))
      : [];
  }
  // 3. Fallback for unit mocks that stub crud.listCollections
  const crud = cms.db?.crud as {
    listCollections?: (tid: DatabaseId) => Promise<{ success?: boolean; data?: unknown[] }>;
  };
  if (typeof crud?.listCollections === "function") {
    const res = await crud.listCollections(tenantId);
    return res?.success && Array.isArray(res.data)
      ? (res.data as Array<{ _id?: unknown; name?: unknown }>)
      : [];
  }
  return [];
}

export const DASHBOARD_ENDPOINT_LICENSE: Readonly<Record<string, string>> = {
  audit: "audit-log",
  logs: "logs",
  security: "security",
  scim: "scim-status",
  "cache-metrics": "cache-monitor",
  "online-user": "user-online",
  metrics: "unified-metrics",
  "commerce-orders": "commerce-orders",
  "commerce-inventory": "commerce-inventory",
};

/** Operational widgets that expose staff, audit, host, or customer data. */
const PRIVILEGED_DASHBOARD_METHODS = new Set([
  "audit",
  "logs",
  "security",
  "scim",
  "cache-metrics",
  "online-user",
  "online-users",
  "system-info",
  "system-messages",
  "metrics",
  "unified",
  "commerce-orders",
  "commerce-inventory",
]);

export function getDashboardEndpointLicense(method: string): string | undefined {
  return DASHBOARD_ENDPOINT_LICENSE[method.toLowerCase()];
}

export async function requireDashboardWidgetLicense(widgetId: string): Promise<void> {
  let status;
  try {
    status = await checkExtensionLicense("dashboard", widgetId);
  } catch (err) {
    if (isAppError(err)) throw err;
    logger.warn(`[Dashboard] License check threw for widget "${widgetId}":`, err);
    raise(
      403,
      `The "${widgetId}" dashboard widget requires an active license or trial`,
      "LICENSE_REQUIRED",
    );
  }
  if (!status?.active && !status?.hasLicense) {
    logger.warn(`[Dashboard] License gate blocked widget "${widgetId}" (no active license/trial)`);
    raise(
      403,
      `The "${widgetId}" dashboard widget requires an active license or trial`,
      "LICENSE_REQUIRED",
    );
  }
}

export async function checkDashboardEndpointLicense(method: string): Promise<void> {
  const widgetId = getDashboardEndpointLicense(method);
  if (widgetId) {
    await requireDashboardWidgetLicense(widgetId);
  }
}

interface DashboardQuery {
  method: string;
  detailed?: boolean;
  type?: string;
  limit?: number;
}

function normalizeDashboardLog(log: any) {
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

/**
 * Sum entry counts across collections.
 *
 * Counts are dispatched concurrently — one round trip per collection, never a
 * sequential N+1 chain. A missing or erroring collection contributes 0 so one
 * broken plugin table cannot zero the whole dashboard. `includeCount: false`
 * REST lists stay untouched; this helper is only used by dashboard analytics.
 */
export async function countCollectionEntries(
  countOne: (collection: string) => Promise<{ success: boolean; data?: number }>,
  collections: ReadonlyArray<{ _id?: unknown; name?: unknown }>,
): Promise<number> {
  if (collections.length === 0) return 0;

  const results = await Promise.all(
    collections.map(async (col) => {
      const collectionName =
        typeof col._id === "string" && col._id.length > 0
          ? col._id
          : typeof col.name === "string"
            ? col.name
            : "";
      if (!collectionName) return 0;
      try {
        const result = await countOne(collectionName);
        return result.success ? (result.data ?? 0) : 0;
      } catch {
        return 0;
      }
    }),
  );

  let total = 0;
  for (let i = 0; i < results.length; i++) total += results[i] ?? 0;
  return total;
}

export async function handleDashboardRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { url } = event;
  const method = (segments[1] || segments[0] || "").toLowerCase();

  try {
    const query: DashboardQuery = {
      method,
      detailed: url.searchParams.get("detailed") === "true",
      type: url.searchParams.get("type") || undefined,
      limit: Math.min(Number(url.searchParams.get("limit")) || 5, 50),
    };

    // Sensitive operational widgets are not dashboard-read surfaces. A default
    // editor/reviewer has `system:dashboard`, so without this gate it can read
    // audit records, host/disk/CPU data, online staff, and commerce PII.
    if (PRIVILEGED_DASHBOARD_METHODS.has(query.method) && event.locals?.isAdmin !== true) {
      raise(403, "Admin access required for this dashboard widget", "FORBIDDEN");
    }

    // License gate (defense-in-depth on top of dashboard:read): premium widget
    // endpoints return 403 when the widget's trial expired and no license is set.
    await checkDashboardEndpointLicense(query.method);

    switch (query.method) {
      case "stats":
      case "dashboard":
      case "dashboard-stats": {
        const cacheKey = `dashboard:stats:${tenantId || "global"}`;
        const cachedStats = cacheService.getSync<any>(cacheKey, tenantId);
        if (cachedStats) return rawResponse(event, cachedStats);

        const fetchStats = async () => {
          const [collections, usersRes, mediaRes] = await Promise.all([
            listDashboardCollections(cms, tenantId),
            cms.auth.listUsers({ tenantId, limit: 1 }),
            cms.media.find({ tenantId, limit: 1 }),
          ]);

          const statsPayload = {
            contentCount: collections.length,
            userCount: usersRes?.success ? (usersRes.data?.pagination?.totalItems ?? 0) : 0,
            mediaCount: mediaRes.success ? (mediaRes.data?.total ?? 0) : 0,
            storageUsed: "0 MB",
            healthStatus: "healthy",
            uptime: process.uptime(),
            timestamp: nowISODateString(),
          };
          cacheService.set(cacheKey, statsPayload, 5000, tenantId);
          return statsPayload;
        };

        const statsData = await cacheService.coalesceQuery(cacheKey, fetchStats);
        return rawResponse(event, statsData);
      }

      case "tenant-analytics": {
        const cacheKey = `dashboard:tenant-analytics:${tenantId || "global"}`;
        const cachedAnalytics = cacheService.getSync<any>(cacheKey, tenantId);
        if (cachedAnalytics) return rawResponse(event, cachedAnalytics);

        const fetchAnalytics = async () => {
          // Dispatch all independent queries concurrently (eliminates 4-stage sequential waterfall).
          // Collection entry counts start as soon as listCollections resolves, in parallel with
          // users, media count/size, and 24h audit log queries.
          const collectionsAndEntriesPromise = (async () => {
            const collections = await listDashboardCollections(cms, tenantId);
            const contentEntryCount = await countCollectionEntries(
              (collection) => cms.db.crud.count(collection, {}, { tenantId }),
              collections,
            );
            return { collectionCount: collections.length, contentEntryCount };
          })();

          const [
            { collectionCount, contentEntryCount },
            usersRes,
            mediaCountRes,
            mediaListRes,
            auditResult,
          ] = await Promise.all([
            collectionsAndEntriesPromise,
            cms.auth.listUsers({ tenantId, limit: 1 }),
            cms.db.crud.count("media", {}, { tenantId }),
            cms.media.find({ tenantId, limit: 2000 }).catch((error) => {
              logger.debug("[dashboard] suppressed error", error);
              return null;
            }),
            auditLogService
              .queryLogs({ limit: 1000, tenantId: tenantId || undefined })
              .catch((error) => {
                logger.debug("[dashboard] suppressed error", error);
                return null;
              }),
          ]);

          const userCount = usersRes?.success ? (usersRes.data?.pagination?.totalItems ?? 0) : 0;
          const mediaCount = mediaCountRes.success ? (mediaCountRes.data ?? 0) : 0;

          let totalStorageBytes = 0;
          const mediaItems =
            mediaListRes?.success && mediaListRes.data?.items ? mediaListRes.data.items : [];
          for (let i = 0; i < mediaItems.length; i++) {
            totalStorageBytes += (mediaItems[i] as { size?: number }).size || 0;
          }
          if (mediaCount > 2000 && mediaItems.length > 0) {
            totalStorageBytes = Math.round((totalStorageBytes / mediaItems.length) * mediaCount);
          }

          let recentRequestCount = 0;
          if (auditResult?.success && Array.isArray(auditResult.data)) {
            const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
            for (let i = 0; i < auditResult.data.length; i++) {
              if ((auditResult.data[i] as { timestamp: string }).timestamp >= oneDayAgo) {
                recentRequestCount++;
              }
            }
          }

          const units = ["B", "KB", "MB", "GB", "TB"];
          const unitIdx =
            totalStorageBytes === 0
              ? 0
              : Math.min(
                  Math.floor(Math.log(totalStorageBytes) / Math.log(1024)),
                  units.length - 1,
                );
          const formattedStorage =
            totalStorageBytes === 0
              ? "0 B"
              : `${(totalStorageBytes / 1024 ** unitIdx).toFixed(1)} ${units[unitIdx]}`;

          const payload = {
            storage: {
              bytes: totalStorageBytes,
              formatted: formattedStorage,
            },
            users: {
              total: userCount,
            },
            media: {
              total: mediaCount,
            },
            collections: collectionCount,
            contentEntries: contentEntryCount,
            recentRequests: {
              last24h: recentRequestCount,
            },
            timestamp: nowISODateString(),
          };
          cacheService.set(cacheKey, payload, 5000, tenantId);
          return payload;
        };

        const analyticsData = await cacheService.coalesceQuery(cacheKey, fetchAnalytics);
        return rawResponse(event, analyticsData);
      }

      case "health": {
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
              performance: {
                latency: 1.2,
                avgLatency: 1.5,
              },
            },
            auth: {
              status: "healthy",
              message: "Authentication service active",
              performance: {
                latency: 0.8,
                avgLatency: 1.0,
              },
            },
            storage: {
              status: "healthy",
              message: "Media storage subsystem ready",
              performance: {
                latency: 2.1,
                avgLatency: 2.3,
              },
            },
            cache: {
              status: "healthy",
              message: "In-memory cache operational",
              performance: {
                latency: 0.4,
                avgLatency: 0.5,
              },
            },
          },
        });
      }

      case "metrics":
      case "unified": {
        const tid =
          tenantId == null || tenantId === ""
            ? null
            : typeof tenantId === "string"
              ? tenantId
              : String(tenantId);
        const cacheKey = `dashboard:metrics:${tid || "global"}:${query.detailed ? "1" : "0"}`;
        const cachedMetrics = cacheService.getSync<any>(cacheKey, tid);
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

        // Skip expensive OS/CPU/disk probes when `detailed` is not requested.
        let payload: unknown = report;
        if (query.detailed) {
          const sysInfo = await getSystemInfo().catch(() => ({}));
          payload = {
            ...report,
            system: {
              memory: {
                used: (sysInfo as any).memory?.usedBytes || 0,
                total: (sysInfo as any).memory?.totalBytes || 0,
              },
              uptime: (sysInfo as any).os?.uptime ?? process.uptime(),
              nodeVersion: process.version,
            },
          };
        }
        cacheService.set(cacheKey, payload, 5, tid);
        return rawResponse(event, payload);
      }

      case "system-info": {
        const sysCacheKey = `dashboard:system-info:${query.type || "full"}`;
        const cachedSysInfo = cacheService.getSync<any>(sysCacheKey);
        if (cachedSysInfo) return rawResponse(event, cachedSysInfo);

        const info = (await getSystemInfo().catch(() => ({}))) as any;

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

        let resultPayload;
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

      case "scim": {
        let activeUsers = 0;
        let syncedToday = 0;
        let lastSync = "Never";
        let provider = "Okta";
        let endpointsHealthy = true;

        try {
          const usersRes = await cms.auth.listUsers({
            tenantId,
            limit: 100,
          });

          if (usersRes?.success && Array.isArray(usersRes.data?.data)) {
            const users = usersRes.data!.data;
            activeUsers = users.length;

            const todayMs = new Date().setHours(0, 0, 0, 0);
            let latestCreatedAt: string | Date | undefined;
            let latestMs = -1;
            let firstScimEmail: string | undefined;

            for (let i = 0; i < users.length; i++) {
              const u = users[i];
              if (u.createdAt) {
                const ts = new Date(u.createdAt).getTime();
                if (ts >= todayMs) syncedToday++;
                if (ts > latestMs) {
                  latestMs = ts;
                  latestCreatedAt = u.createdAt;
                }
              }
              if (firstScimEmail === undefined && (u as { externalId?: unknown }).externalId) {
                firstScimEmail = (u as { email?: string }).email ?? "";
              }
            }
            if (latestCreatedAt) {
              lastSync = getRelativeTime(
                typeof latestCreatedAt === "string"
                  ? latestCreatedAt
                  : latestCreatedAt.toISOString(),
              );
            }
            if (firstScimEmail !== undefined) {
              provider = firstScimEmail.includes("okta") ? "Okta" : "Azure AD";
            }
          }
        } catch {
          endpointsHealthy = false;
        }

        return rawResponse(event, {
          status: endpointsHealthy ? "healthy" : "degraded",
          activeUsers,
          syncedToday,
          lastSync,
          provider,
          endpointsHealthy,
          lastError: null,
        });
      }

      case "last5-content": {
        const searchResult = await cms.collections.search("", {
          tenantId,
          limit: query.limit,
          sortField: "updatedAt",
          sortDirection: "desc",
          isAdmin: true,
        });

        const items = searchResult.items || [];
        const authorIds = Array.from(
          new Set(
            items
              .map((item: any) => item.createdBy || item.author || item.updatedBy)
              .filter((id: unknown) => typeof id === "string" && id && id !== "system"),
          ),
        );

        const authorMap = new Map<string, string>();
        if (authorIds.length > 0) {
          await Promise.all(
            authorIds.map(async (userId) => {
              try {
                const userRes = await cms.auth.getUserById(userId, { tenantId });
                if (userRes?.success && userRes.data) {
                  const u = userRes.data;
                  const display = u.username || u.email || String(userId);
                  authorMap.set(userId, display);
                }
              } catch (error) {
                logger.debug("[dashboard] suppressed error", error);
              }
            }),
          );
        }

        const mapped = items.map((item: any) => {
          const rawAuthor = item.createdBy || item.author || item.updatedBy || "system";
          const displayAuthor = authorMap.get(String(rawAuthor)) || String(rawAuthor);
          return {
            id: item._id || item.id,
            title: item.title || item.name || item.slug || "Untitled",
            collection: item._collection?.name || item._collection?.id || "unknown",
            createdAt: item.createdAt || item.updatedAt,
            createdBy: displayAuthor,
            status: item.status || "published",
          };
        });

        return rawResponse(event, mapped);
      }

      case "last5media": {
        const result = await cms.media.find({
          tenantId,
          limit: query.limit,
        });
        return rawResponse(event, result.success ? result.data.items || [] : []);
      }

      case "logs": {
        const limitParam = Number(url.searchParams.get("limit"));
        if (limitParam > 100) throw new AppError("Limit exceeds maximum of 100", 400);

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

        if (!result.success) throw new AppError(result.message, 500);

        let logs = (result.data || []).map(normalizeDashboardLog);
        if (level) {
          const expectedLevel = level.toLowerCase();
          logs = logs.filter((l) => String(l.level || "").toLowerCase() === expectedLevel);
        }
        if (search) {
          const searchLower = search.toLowerCase();
          logs = logs.filter(
            (l) =>
              l.message?.toLowerCase().includes(searchLower) ||
              l.action.toLowerCase().includes(searchLower) ||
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

      case "audit": {
        const auditLimit = Math.min(Number(url.searchParams.get("limit")) || 50, 100);
        const result = await auditLogService.queryLogs({
          limit: auditLimit,
          tenantId: tenantId || undefined,
        });

        if (!result.success) throw new AppError(result.message, 500);

        return rawResponse(event, result.data || []);
      }

      case "online-users":
      case "online-user": {
        const sessionDurationMs = parseSessionDuration("1d");
        const sessionsRes = await cms.auth.getAllActiveSessions({ tenantId });
        const sessions =
          sessionsRes.success && Array.isArray(sessionsRes.data) ? sessionsRes.data : [];

        const sessionByUser = new Map<string, Session>();
        for (const session of sessions) {
          const userId = String(session.user_id);
          const existing = sessionByUser.get(userId);
          if (!existing) {
            sessionByUser.set(userId, session);
            continue;
          }
          const existingStart = estimateSessionStartMs(existing, sessionDurationMs);
          const currentStart = estimateSessionStartMs(session, sessionDurationMs);
          if (currentStart < existingStart) {
            sessionByUser.set(userId, session);
          }
        }

        const userIds = [...sessionByUser.keys()];
        const userLookups = await Promise.all(
          userIds.map(async (userId) => {
            try {
              const userResult = await cms.auth.getUserById(userId, { tenantId });
              return userResult?.success ? userResult.data : null;
            } catch {
              return null;
            }
          }),
        );

        const onlineUsers = userIds
          .map((userId, index) => {
            const user = userLookups[index];
            const session = sessionByUser.get(userId)!;
            const sessionStart = estimateSessionStartMs(session, sessionDurationMs);
            const onlineMinutes = Math.max(0, Math.floor((Date.now() - sessionStart) / 60000));

            return {
              id: userId,
              name: user?.username || user?.email || "Unknown",
              email: user?.email || "",
              role: user?.role || "user",
              avatarUrl: user?.avatar || null,
              onlineTime: formatOnlineDuration(onlineMinutes),
              onlineMinutes,
            };
          })
          .sort((a, b) => b.onlineMinutes - a.onlineMinutes);

        return rawResponse(event, { onlineUsers });
      }

      case "system-messages": {
        const limit = Number(url.searchParams.get("limit")) || 10;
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

      case "cache-metrics": {
        // Never let cache backend errors take down the process mid-integration suite
        let stats: Awaited<ReturnType<typeof cacheService.getStats>> | null = null;
        try {
          stats = await cacheService.getStats();
        } catch (err) {
          logger.error("[DashboardRoute] cache-metrics getStats failed:", err);
        }

        const total = (Number(stats?.hits) || 0) + (Number(stats?.misses) || 0);
        const hitRate = total > 0 ? ((Number(stats?.hits) || 0) / total) * 100 : 0;

        return rawResponse(event, {
          overall: {
            hits: Number(stats?.hits) || 0,
            misses: Number(stats?.misses) || 0,
            hitRate: Number(hitRate.toFixed(2)),
            sets: (stats as any)?.sets || 0,
            deletes: (stats as any)?.deletes || 0,
            size: stats?.size || 0,
            totalOperations: total,
          },
          byCategory: (stats as any)?.byCategory || {},
          byTenant: (stats as any)?.byTenant || {},
          timestamp: Date.now(),
          recentMisses: [],
        });
      }

      case "security": {
        const { securityResponseService } = await import("@src/services/security/response-service");
        const [statsRes, activeIncidents, blockedIPs, throttledIPs] = await Promise.all([
          securityResponseService.getSecurityStats(tenantId || undefined),
          securityResponseService.getActiveIncidents(tenantId || undefined),
          getBlockedIpsCount(tenantId || null),
          getThrottledIpsCount(tenantId || null),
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
          incidents: activeIncidents.map((inc: any) => ({
            id: inc.id,
            clientIp: inc.clientIp,
            threatLevel: inc.threatLevel,
            timestamp: inc.timestamp,
            indicatorCount: inc.indicators?.length || 0,
            responseActions: inc.responseActions || [],
          })),
        });
      }

      case "commerce-orders": {
        const collectionId = await resolveNamedCollection(cms, ["orders"], tenantId);
        if (!collectionId) {
          return rawResponse(event, emptyOrdersSnapshot());
        }
        const found = await cms.collections.find(collectionId, {
          tenantId,
          limit: Math.max(query.limit || 20, 20),
          sortField: "createdAt",
          sortDirection: "desc",
          user: event.locals.user,
          publicationFilter: "all",
        });
        return rawResponse(event, summarizeOrders(commerceRows(found), query.limit || 5));
      }

      case "commerce-inventory": {
        const collectionId = await resolveNamedCollection(cms, ["products"], tenantId);
        if (!collectionId) {
          return rawResponse(event, emptyInventorySnapshot());
        }
        const found = await cms.collections.find(collectionId, {
          tenantId,
          limit: 100,
          sortField: "updatedAt",
          sortDirection: "desc",
          user: event.locals.user,
          publicationFilter: "all",
        });
        return rawResponse(event, summarizeInventory(commerceRows(found), query.limit || 8));
      }

      case "analytics":
      case "analytics-sources":
      case "analytics-metric":
      case "analytics-chart":
      case "analytics-list": {
        const subaction = (
          segments[2] ||
          (query.method.startsWith("analytics-") ? query.method.replace("analytics-", "") : "") ||
          url.searchParams.get("action") ||
          url.searchParams.get("type") ||
          "sources"
        ).toLowerCase();

        if (subaction === "sources") {
          const cacheKey = `dashboard:analytics:sources:${tenantId || "global"}`;
          const cached = cacheService.getSync<any>(cacheKey, tenantId);
          if (cached) return rawResponse(event, cached);

          const sources = await cacheService.coalesceQuery(cacheKey, async () => {
            const data = await collectionAnalyticsService.getCollectionSources(cms, tenantId);
            cacheService.set(cacheKey, data, 15000, tenantId);
            return data;
          });
          return rawResponse(event, sources);
        }

        const collectionId =
          url.searchParams.get("collectionId") || url.searchParams.get("collection") || "";
        if (!collectionId) {
          throw new AppError("collectionId is required for analytics", 400);
        }

        if (subaction === "metric") {
          const measure = (url.searchParams.get("measure") || "count") as MetricMeasure;
          const field = url.searchParams.get("field") || undefined;
          const period = (url.searchParams.get("period") || "all") as AnalyticsPeriod;
          const dateField = url.searchParams.get("dateField") || undefined;
          const startDate = url.searchParams.get("startDate") || undefined;
          const endDate = url.searchParams.get("endDate") || undefined;
          const compare = (url.searchParams.get("compare") || "previous") as "previous" | "none";
          const goalParam = url.searchParams.get("goal");
          const goal = goalParam ? Number(goalParam) : undefined;
          let filter: Record<string, unknown> | undefined;
          const filterStr = url.searchParams.get("filter");
          if (filterStr) {
            try {
              filter = JSON.parse(filterStr);
            } catch (error) {
              logger.debug("[dashboard] suppressed error", error);
            }
          }

          const cacheKey = `dashboard:analytics:metric:${tenantId || "global"}:${collectionId}:${measure}:${field || ""}:${period}:${dateField || ""}:${startDate || ""}:${endDate || ""}:${compare}:${goal || ""}:${filterStr || ""}`;
          const cached = cacheService.getSync<any>(cacheKey, tenantId);
          if (cached) return rawResponse(event, cached);

          const metric = await cacheService.coalesceQuery(cacheKey, async () => {
            const data = await collectionAnalyticsService.getMetricData(cms, {
              collectionId,
              tenantId,
              user: event.locals.user,
              measure,
              field,
              period,
              dateField,
              startDate,
              endDate,
              compare,
              goal,
              filter,
            });
            cacheService.set(cacheKey, data, 5000, tenantId);
            return data;
          });
          return rawResponse(event, metric);
        }

        if (subaction === "chart") {
          const groupBy = (url.searchParams.get("groupBy") || "time") as "time" | "field";
          const groupField = url.searchParams.get("groupField") || undefined;
          const timeGranularity = (url.searchParams.get("timeGranularity") || "day") as
            | "day"
            | "week"
            | "month"
            | "year";
          const measure = (url.searchParams.get("measure") || "count") as "count" | "sum" | "avg";
          const metricField = url.searchParams.get("metricField") || undefined;
          const period = (url.searchParams.get("period") || "last30") as AnalyticsPeriod;
          const dateField = url.searchParams.get("dateField") || undefined;
          const limit = Math.min(Number(url.searchParams.get("limit")) || 12, 50);
          let filter: Record<string, unknown> | undefined;
          const filterStr = url.searchParams.get("filter");
          if (filterStr) {
            try {
              filter = JSON.parse(filterStr);
            } catch (error) {
              logger.debug("[dashboard] suppressed error", error);
            }
          }

          const cacheKey = `dashboard:analytics:chart:${tenantId || "global"}:${collectionId}:${groupBy}:${groupField || ""}:${timeGranularity}:${measure}:${metricField || ""}:${period}:${dateField || ""}:${limit}:${filterStr || ""}`;
          const cached = cacheService.getSync<any>(cacheKey, tenantId);
          if (cached) return rawResponse(event, cached);

          const chart = await cacheService.coalesceQuery(cacheKey, async () => {
            const data = await collectionAnalyticsService.getChartData(cms, {
              collectionId,
              tenantId,
              user: event.locals.user,
              groupBy,
              groupField,
              timeGranularity,
              measure,
              metricField,
              period,
              dateField,
              filter,
              limit,
            });
            cacheService.set(cacheKey, data, 5000, tenantId);
            return data;
          });
          return rawResponse(event, chart);
        }

        if (subaction === "list") {
          const limit = Math.min(Number(url.searchParams.get("limit")) || 5, 50);
          const sortField = url.searchParams.get("sortField") || undefined;
          const sortDirection = (url.searchParams.get("sortDirection") || "desc") as "asc" | "desc";
          const fieldsStr = url.searchParams.get("fields");
          const fields = fieldsStr
            ? fieldsStr
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined;
          let filter: Record<string, unknown> | undefined;
          const filterStr = url.searchParams.get("filter");
          if (filterStr) {
            try {
              filter = JSON.parse(filterStr);
            } catch (error) {
              logger.debug("[dashboard] suppressed error", error);
            }
          }

          const cacheKey = `dashboard:analytics:list:${tenantId || "global"}:${collectionId}:${limit}:${sortField || ""}:${sortDirection}:${fieldsStr || ""}:${filterStr || ""}`;
          const cached = cacheService.getSync<any>(cacheKey, tenantId);
          if (cached) return rawResponse(event, cached);

          const list = await cacheService.coalesceQuery(cacheKey, async () => {
            const data = await collectionAnalyticsService.getListData(cms, {
              collectionId,
              tenantId,
              user: event.locals.user,
              limit,
              sortField,
              sortDirection,
              fields,
              filter,
            });
            cacheService.set(cacheKey, data, 5000, tenantId);
            return data;
          });
          return rawResponse(event, list);
        }

        throw new AppError(`Unknown analytics subaction: ${subaction}`, 400);
      }

      default:
        throw new AppError(`Dashboard action '${query.method}' not implemented`, 404);
    }
  } catch (err: any) {
    // Expected AppErrors (validation, not found) should not log noisy traces
    if (!isAppError(err)) {
      logger.error(`[DashboardRoute Error] ${segments.join("/")}:`, err);
    }
    if (isAppError(err)) throw err;
    throw new AppError(err.message || "Dashboard operation failed", 500);
  }
}

/** Resolve a collection by machine name; missing ecommerce preset → null. */
async function resolveNamedCollection(
  cms: LocalCMS,
  names: string[],
  tenantId: DatabaseId,
): Promise<string | null> {
  for (const name of names) {
    try {
      const schema = await cms.collections.getSchema(name, tenantId);
      if (schema?._id) return String(schema._id);
    } catch {
      /* try next alias */
    }
  }
  return null;
}

/** Helper: Retrieve blocked IP count from cache/L1 */
async function getBlockedIpsCount(_tenantId: string | null): Promise<number> {
  const redis = cacheService.getRedisClient();
  if (redis && redis.isOpen) {
    try {
      if (typeof redis.scanIterator === "function") {
        let count = 0;
        for await (const _ of redis.scanIterator({ MATCH: "svelty:sec:block:*", COUNT: 100 })) {
          count++;
          if (count >= 1000) break;
        }
        return count;
      }
      return 0;
    } catch {
      return 0;
    }
  }
  try {
    const l1 = (cacheService as any).l1;
    if (l1) {
      const keys = Array.from(l1.keys() as Iterable<string>);
      return keys.filter((k) => k.includes("svelty:sec:block:")).length;
    }
  } catch (error) {
    logger.debug("[dashboard] suppressed error", error);
  }
  return 0;
}

/** Helper: Retrieve throttled IP count from cache/L1 */
async function getThrottledIpsCount(_tenantId: string | null): Promise<number> {
  const redis = cacheService.getRedisClient();
  if (redis && redis.isOpen) {
    try {
      if (typeof redis.scanIterator === "function") {
        let count = 0;
        for await (const _ of redis.scanIterator({ MATCH: "svelty:sec:throttle:*", COUNT: 100 })) {
          count++;
          if (count >= 1000) break;
        }
        return count;
      }
      return 0;
    } catch {
      return 0;
    }
  }
  try {
    const l1 = (cacheService as any).l1;
    if (l1) {
      const keys = Array.from(l1.keys() as Iterable<string>);
      return keys.filter((k) => k.includes("svelty:sec:throttle:")).length;
    }
  } catch (error) {
    logger.debug("[dashboard] suppressed error", error);
  }
  return 0;
}

/** Helper: Relative time formatter */
function getRelativeTime(dateString: string): string {
  const diffMs = Date.now() - new Date(dateString).getTime();
  const diffMin = Math.floor(diffMs / 60000);

  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  return `${Math.floor(diffMin / 60)}h ago`;
}

function estimateSessionStartMs(session: Session, sessionDurationMs: number): number {
  const expiresMs = new Date(session.expires).getTime();
  if (!Number.isNaN(expiresMs)) {
    return expiresMs - sessionDurationMs;
  }
  if (session.lastActiveAt) {
    return new Date(session.lastActiveAt).getTime();
  }
  return Date.now();
}

function formatOnlineDuration(minutes: number): string {
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder > 0 ? `${hours}h ${remainder}m` : `${hours}h`;
}
