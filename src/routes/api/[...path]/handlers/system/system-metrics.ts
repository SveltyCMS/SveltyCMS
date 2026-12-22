/**
 * @file src/routes/api/[...path]/handlers/system/system-metrics.ts
 * @description Guarded Prometheus exposition route for the system dispatcher (`GET /api/system/metrics`).
 *
 * Features:
 * - Admin-only access to `metricsService.exportPrometheus()` (tenant-labelled counters)
 * - Rejects non-GET requests with 405 Method Not Allowed
 * - Prometheus text exposition content type with `Cache-Control: no-store`
 */

import { raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { metricsService } from "@src/services/observability/metrics-service";
import { requireAdminUser } from "./system-shared";

const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export async function handleMetricsRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  _tenantId: DatabaseId,
  _segments: string[],
): Promise<Response> {
  if (event.request.method !== "GET") {
    raise(405, "Metrics endpoint only supports GET", "METHOD_NOT_ALLOWED");
  }

  requireAdminUser(event, "Admin access required for system metrics");

  return new Response(metricsService.exportPrometheus(), {
    status: 200,
    headers: {
      "Content-Type": PROMETHEUS_CONTENT_TYPE,
      "Cache-Control": "no-store",
    },
  });
}
