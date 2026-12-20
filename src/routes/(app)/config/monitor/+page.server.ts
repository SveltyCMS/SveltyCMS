/**
 * @file src/routes/(app)/config/monitor/+page.server.ts
 * @description Server-side data loading for the System Monitor Dashboard.
 * Each data source is fetched independently — one failure won't block the rest —
 * and all six are awaited in parallel (they share no inputs beyond `tenantId`).
 *
 * ### Features:
 * - registers the `app:monitor` dependency the page's 30 s poll invalidates
 * - one `Promise.all` over six independently soft-failing loaders
 * - maps security telemetry from the real `SecurityStats` + active-incidents contract
 * - tenant-scoped background queue counts (`db.system.jobs.count`)
 * - every loader keeps its own degraded value so a dead service renders 0/unknown
 */

import { logger } from "@utils/logger";
import { requireAdminPage } from "@utils/page-guards.server";
import { nowISODateString } from "@utils/date";
import { getDb } from "@src/databases/db";
import type { DatabaseId } from "@src/content/types";
import type { AuditLogEntry } from "@src/services/security/audit-service";
import type {
  MonitorQueueStats,
  MonitorSecurityStats,
  MonitorService,
  MonitorSystemState,
  MonitorSystemStats,
  MonitorWebhookStats,
} from "./monitor-helpers";
import type { PageServerLoad } from "./$types";

/** Dependency key the dashboard's 30 s poll calls `invalidate()` on. */
const MONITOR_DEPENDENCY = "app:monitor";

/** Maximum incidents rendered in the security incident feed. */
const RECENT_INCIDENT_LIMIT = 5;

const EMPTY_SECURITY: MonitorSecurityStats = {
  activeIncidents: 0,
  totalIncidentsLast24h: 0,
  blockedIpsCount: 0,
  recentIncidents: [],
};

const EMPTY_WEBHOOKS: MonitorWebhookStats = { total: 0, active: 0, failures: 0 };

const EMPTY_SYSTEM: MonitorSystemStats = {
  uptime: 0,
  requests: { total: 0, errors: 0, errorRate: 0, avgResponseTime: 0 },
};

const EMPTY_SYSTEM_STATE: MonitorSystemState = { overallState: "unknown", services: [] };

const EMPTY_QUEUE: MonitorQueueStats = { pending: 0, running: 0, active: 0, failed: 0 };

async function loadSecurityStats(tenantId: string | undefined): Promise<MonitorSecurityStats> {
  try {
    const [{ securityResponseService }, { countSecurityEntries }] = await Promise.all([
      import("@src/services/security/response-service"),
      import("@src/services/security/state-store"),
    ]);

    // A blocked-IP count failure must not blank the incident telemetry.
    const blockedIps = countSecurityEntries("block").catch((error) => {
      logger.debug("[Monitor] Blocked IP count unavailable", error);
      return 0;
    });

    const [stats, activeIncidents, blockedIpsCount] = await Promise.all([
      securityResponseService.getSecurityStats(tenantId),
      securityResponseService.getActiveIncidents(tenantId),
      blockedIps,
    ]);

    const recentIncidents = [...activeIncidents]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, RECENT_INCIDENT_LIMIT)
      .map((incident) => ({
        id: incident.id,
        clientIp: incident.clientIp,
        threatLevel: incident.threatLevel,
        timestamp: incident.timestamp,
        indicatorCount: incident.indicators?.length ?? 0,
        responseActions: incident.responseActions ?? [],
      }));

    return {
      activeIncidents: stats.activeIncidents,
      totalIncidentsLast24h: stats.totalIncidentsLast24h,
      blockedIpsCount,
      recentIncidents,
    };
  } catch (e) {
    logger.warn("[Monitor] Security stats unavailable", e);
    return EMPTY_SECURITY;
  }
}

async function loadWebhookStats(tenantId: string): Promise<MonitorWebhookStats> {
  try {
    const { webhookService } = await import("@src/services/background/webhook-service");
    const list = await webhookService.getWebhooks(tenantId);
    const active = list.filter((w) => w.active).length;
    const failures = list.reduce(
      (sum, w) => sum + (typeof w.failureCount === "number" ? w.failureCount : 0),
      0,
    );
    return { total: list.length, active, failures };
  } catch (e) {
    logger.warn("[Monitor] Webhook stats unavailable", e);
    return EMPTY_WEBHOOKS;
  }
}

async function loadSystemMetrics(): Promise<MonitorSystemStats> {
  try {
    const { metricsService } = await import("@src/services/observability/metrics-service");
    const report = await metricsService.getSystemMetrics();
    return {
      uptime: report.uptime,
      requests: {
        total: report.requests.total,
        errors: report.requests.errors,
        errorRate: report.requests.errorRate,
        avgResponseTime: report.requests.avgResponseTime,
      },
    };
  } catch (e) {
    logger.warn("[Monitor] System metrics unavailable", e);
    return EMPTY_SYSTEM;
  }
}

async function loadSystemState(): Promise<MonitorSystemState> {
  try {
    const { getSystemState } = await import("@src/stores/system/state.svelte.ts");
    const state = getSystemState();
    const services: MonitorService[] = Object.entries(state.services).map(([name, svc]) => ({
      name,
      status: svc.status || "unknown",
      message: svc.message || "",
      lastChecked: svc.lastChecked ?? null,
      initDuration: svc.metrics?.initializationDuration ?? null,
      failures: svc.metrics?.failureCount ?? 0,
    }));
    return { overallState: state.overallState, services };
  } catch (e) {
    logger.warn("[Monitor] System state unavailable", e);
    return EMPTY_SYSTEM_STATE;
  }
}

async function loadAuditLogs(tenantId: string | undefined): Promise<AuditLogEntry[]> {
  try {
    const { queryAuditLogs } = await import("@src/services/security/audit-service");
    const res = await queryAuditLogs({ tenantId, limit: 20 });
    return res.success && res.data ? res.data : [];
  } catch (e) {
    logger.warn("[Monitor] Audit logs unavailable", e);
    return [];
  }
}

/**
 * Counts background jobs scoped to the active tenant. `system.jobs` is
 * fail-closed under multi-tenancy, so the scope is always passed explicitly
 * (`null` for a global admin) — mirroring `/config/queue`.
 */
async function loadQueueStats(locals: App.Locals): Promise<MonitorQueueStats> {
  try {
    const db = locals.dbAdapter ?? getDb();
    const jobs = db?.system?.jobs;
    if (!jobs?.count) return EMPTY_QUEUE;

    const tenantId = (locals.tenantId ?? null) as DatabaseId | null;
    const [pending, running, failed] = await Promise.all([
      jobs.count({ status: "pending", tenantId }),
      jobs.count({ status: "running", tenantId }),
      jobs.count({ status: "failed", tenantId }),
    ]);

    const pendingCount = pending.success ? pending.data : 0;
    const runningCount = running.success ? running.data : 0;
    const failedCount = failed.success ? failed.data : 0;

    return {
      pending: pendingCount,
      running: runningCount,
      active: pendingCount + runningCount,
      failed: failedCount,
    };
  } catch (e) {
    logger.warn("[Monitor] Queue stats unavailable", e);
    return EMPTY_QUEUE;
  }
}

export const load: PageServerLoad = async ({ locals, depends }) => {
  requireAdminPage(locals, "monitor");

  // The page polls `invalidate('app:monitor')` every 30 s — without this the
  // invalidation matched no load and the dashboard silently froze on first paint.
  depends(MONITOR_DEPENDENCY);

  const tenantId = locals.tenantId ?? undefined;

  const [security, webhooks, system, systemState, auditLogs, queue] = await Promise.all([
    loadSecurityStats(tenantId),
    loadWebhookStats(tenantId ?? ""),
    loadSystemMetrics(),
    loadSystemState(),
    loadAuditLogs(tenantId),
    loadQueueStats(locals),
  ]);

  return {
    security,
    webhooks,
    system,
    systemState,
    auditLogs,
    queue,
    loadedAt: nowISODateString(),
  };
};
