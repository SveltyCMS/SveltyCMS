/**
 * @file src/routes/api/[...path]/handlers/system/system-security.ts
 * @description Security statistics and CSP-report routes.
 */

import { AppError } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { rawResponse } from "../base";
import { requireAdminUser } from "./system-shared";
import { lazyModule } from "@utils/lazy-module";

const loadSecurityResponseService = /* @__PURE__ */ lazyModule(
  () => import("@src/services/security/response-service"),
);
const loadMetricsService = /* @__PURE__ */ lazyModule(
  () => import("@src/services/observability/metrics-service"),
);

/**
 * --- SECURITY ---
 */
export async function handleSecurityRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request } = event;
  const action = segments[1];

  if (action === "stats" && request.method === "GET") {
    requireAdminUser(event, "Forbidden");
    const [{ securityResponseService }, { metricsService }] = await Promise.all([
      loadSecurityResponseService(),
      loadMetricsService(),
    ]);

    const stats = await securityResponseService.getSecurityStats();
    const report = metricsService.getReport(tenantId as string);

    return rawResponse(event, {
      ...stats,
      overallStatus: stats.activeIncidents > 0 ? "warning" : "healthy",
      metrics: report.security,
    });
  }

  if (action === "csp-report" && request.method === "POST") {
    const [report, { metricsService }] = await Promise.all([request.json(), loadMetricsService()]);

    const blockedUri = report["csp-report"]?.["blocked-uri"];
    const isFalsePositive =
      blockedUri?.startsWith("chrome-extension://") || blockedUri?.startsWith("moz-extension://");

    if (!isFalsePositive) {
      metricsService.incrementCSPViolations(tenantId as string);
      return rawResponse(event, { status: "received" });
    }

    return rawResponse(event, { status: "ignored" });
  }

  throw new AppError(`Security action ${action} not implemented`, 404);
}
