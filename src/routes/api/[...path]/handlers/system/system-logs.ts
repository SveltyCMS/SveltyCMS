/**
 * @file src/routes/api/[...path]/handlers/system/system-logs.ts
 * @description Admin log export and audit-log query routes.
 */

import { AppError, raise } from "@utils/error-handling";
import { safeContentDispositionFilename } from "@utils/security/constants";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { successResponse } from "../base";
import { requireAdmin } from "./system-shared";
import { evaluateSystemAdmin } from "@src/databases/auth/system-admin";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { buildLogExport, type LogExportFormat, type LogExportType } from "@src/utils/log-export";

const VALID_LOG_LEVELS = new Set(["debug", "info", "warn", "error", "fatal"]);

/**
 * Admin log export for resilience diagnostics and support bundles.
 */
export async function handleLogsRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  _tenantId: DatabaseId,
  segments: string[],
) {
  requireAdmin(event);

  const method = event.request.method;
  const action = segments.length > 1 ? segments[1] : undefined;

  if (action === "download") {
    if (method !== "GET")
      throw new AppError(`Method ${method} not allowed`, 405, "METHOD_NOT_ALLOWED");

    if (isMultiTenantEnabled()) {
      const sysAdmin = evaluateSystemAdmin(event.locals.user, event.locals.roles ?? []);
      if (!sysAdmin.isSystemAdmin) {
        raise(
          403,
          "Forbidden: instance log downloads require system administrator privileges in multi-tenant mode",
          "FORBIDDEN",
        );
      }
    }

    const { url } = event;
    const type = (url.searchParams.get("type") || "latest") as LogExportType;
    const format = (url.searchParams.get("format") || "text") as LogExportFormat;

    if (!["latest", "all", "archive"].includes(type)) {
      throw new AppError("Invalid type parameter", 400, "VALIDATION_ERROR");
    }
    if (!["text", "gzip"].includes(format)) {
      throw new AppError("Invalid format parameter", 400, "VALIDATION_ERROR");
    }

    const since = url.searchParams.get("since") || undefined;
    const rawLevel = url.searchParams.get("level")?.toLowerCase();
    const level = rawLevel && VALID_LOG_LEVELS.has(rawLevel) ? rawLevel : undefined;

    const exported = await buildLogExport({ type, format, since, level });

    return new Response(exported.body as any, {
      status: 200,
      headers: {
        "Content-Type": exported.contentType,
        "Content-Disposition": `attachment; filename="${safeContentDispositionFilename(exported.filename)}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (action === "audit") {
    if (method !== "GET") {
      throw new AppError(`Method ${method} not allowed`, 405, "METHOD_NOT_ALLOWED");
    }

    const { queryAuditLogs } = await import("@src/services/security/audit-service");

    const { url } = event;
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "50", 10), 500);
    const offset = parseInt(url.searchParams.get("offset") || "0", 10);
    const filterType = url.searchParams.get("type") || undefined;
    const filterUser = url.searchParams.get("user") || undefined;

    const filters: Record<string, any> = {};
    if (filterType) filters.eventType = filterType;
    if (filterUser) filters.actorEmail = filterUser;

    const res = await queryAuditLogs({
      tenantId: _tenantId,
      limit,
      offset,
      filters,
    });

    if (!res.success) {
      throw new AppError(res.message || "Failed to query audit logs", 500);
    }

    return successResponse(event, res.data || []);
  }

  throw new AppError(`Logs endpoint /api/logs/${action || ""} not implemented`, 404);
}
