/**
 * @file src/routes/api/[...path]/handlers/dashboard.ts
 * @description Unified dashboard API router for metrics, system info, content
 * insights, commerce snapshots, and collection analytics.
 *
 * Features:
 * - O(1) Map dispatch to cohesive domain modules (`dashboard-system`,
 *   `dashboard-content`, `dashboard-analytics`)
 * - Admin privilege gate for operational/PII dashboard widgets
 * - Freemium license/trial gate (`checkDashboardEndpointLicense`)
 */

import { logger } from "@utils/logger";
import { isAppError, raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { checkExtensionLicense } from "@src/utils/license-manager";
import {
  handleDashboardAudit,
  handleDashboardCacheMetrics,
  handleDashboardHealth,
  handleDashboardLogs,
  handleDashboardMetrics,
  handleDashboardSecurity,
  handleDashboardSystemInfo,
  handleDashboardSystemMessages,
  type DashboardActionHandler,
  type DashboardQuery,
} from "./dashboard/dashboard-system";
import {
  handleDashboardLast5Content,
  handleDashboardLast5Media,
  handleDashboardOnlineUsers,
  handleDashboardScim,
  handleDashboardStats,
  handleDashboardTenantAnalytics,
} from "./dashboard/dashboard-content";
import {
  handleDashboardAnalytics,
  handleDashboardCommerceInventory,
  handleDashboardCommerceOrders,
} from "./dashboard/dashboard-analytics";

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

/** O(1) dispatch table mapping dashboard action names to domain handlers. */
const DASHBOARD_ACTION_MAP = new Map<string, DashboardActionHandler>([
  ["stats", handleDashboardStats],
  ["dashboard", handleDashboardStats],
  ["dashboard-stats", handleDashboardStats],
  ["tenant-analytics", handleDashboardTenantAnalytics],
  ["health", handleDashboardHealth],
  ["metrics", handleDashboardMetrics],
  ["unified", handleDashboardMetrics],
  ["system-info", handleDashboardSystemInfo],
  ["scim", handleDashboardScim],
  ["last5-content", handleDashboardLast5Content],
  ["last5media", handleDashboardLast5Media],
  ["logs", handleDashboardLogs],
  ["audit", handleDashboardAudit],
  ["online-users", handleDashboardOnlineUsers],
  ["online-user", handleDashboardOnlineUsers],
  ["system-messages", handleDashboardSystemMessages],
  ["cache-metrics", handleDashboardCacheMetrics],
  ["security", handleDashboardSecurity],
  ["commerce-orders", handleDashboardCommerceOrders],
  ["commerce-inventory", handleDashboardCommerceInventory],
  ["analytics", handleDashboardAnalytics],
  ["analytics-sources", handleDashboardAnalytics],
  ["analytics-metric", handleDashboardAnalytics],
  ["analytics-chart", handleDashboardAnalytics],
  ["analytics-list", handleDashboardAnalytics],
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

    const handler = DASHBOARD_ACTION_MAP.get(query.method);
    if (!handler) {
      raise(404, `Dashboard action '${query.method}' not implemented`, "NOT_FOUND");
    }

    return await handler({ event, cms, tenantId, segments, query });
  } catch (err: unknown) {
    if (isAppError(err)) throw err;
    logger.error(`[DashboardRoute Error] ${segments.join("/")}:`, err);
    const message = err instanceof Error ? err.message : "Dashboard operation failed";
    raise(500, message || "Dashboard operation failed", "INTERNAL_ERROR");
  }
}
