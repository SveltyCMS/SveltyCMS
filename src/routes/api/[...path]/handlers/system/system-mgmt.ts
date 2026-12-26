/**
 * @file src/routes/api/[...path]/handlers/system/system-mgmt.ts
 * @description System reinitialization, refresh, and setup-status routes.
 */

import { logger } from "@src/utils/logger";
import { AppError, raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { evaluateSystemAdmin } from "@src/databases/auth/system-admin";
import { successResponse } from "../base";
import { requireAdminUser } from "./system-shared";
import { invalidateHealthCache } from "./system-health";

/**
 * --- SYSTEM MGMT ---
 */
export async function handleSystemMgmtRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  _tenantId: DatabaseId,
  segments: string[],
) {
  // 🛡️ SECURITY: Admin verification for system management (401 before 403).
  requireAdminUser(event, "Admin access required for system management");

  const action = segments[1];
  if (action === "reinitialize" && event.request.method === "POST") {
    const body = await event.request.json().catch(() => ({}));
    invalidateHealthCache();
    const result = await cms.system.reinitialize(body.force ?? true);
    return successResponse(event, result ?? { reinitialized: true });
  }
  if (action === "refresh" && event.request.method === "POST") {
    const body = await event.request.json().catch(() => ({}));
    const requestedTenantId =
      typeof body.tenantId === "string" && body.tenantId.trim() ? body.tenantId.trim() : undefined;
    if (requestedTenantId && requestedTenantId !== String(_tenantId || "")) {
      const { isSystemAdmin } = evaluateSystemAdmin(event.locals.user, event.locals.roles);
      if (!isSystemAdmin) {
        raise(
          403,
          "System administrator privileges required for cross-tenant refresh",
          "FORBIDDEN",
        );
      }
    }
    const targetTenantId = requestedTenantId ?? (_tenantId as string | undefined);
    invalidateHealthCache();
    const refreshResult = await cms.system.refresh({
      tenantId: targetTenantId,
      skipReconciliation: body.skipReconciliation ?? false,
    });

    // 🚀 SYNCHRONOUS GRAPHQL SCHEMA WARMUP: Rebuild Yoga schema immediately
    // so that subsequent benchmark requests hit a fully ready schema.
    try {
      const { _getYogaApp } = await import("@src/routes/api/graphql/+server");
      if (_getYogaApp) {
        await _getYogaApp(cms.db, targetTenantId);
        if (process.env.BENCHMARK_DEBUG === "true") {
          logger.info(`[System Refresh] Successfully warmed up GraphQL Yoga Schema.`);
        }
      }
    } catch (err: any) {
      logger.warn(`[System Refresh] GraphQL warmup skipped or failed: ${err.message}`);
    }

    return successResponse(event, refreshResult);
  }
  throw new AppError(`System action ${action} not implemented`, 404);
}

/**
 * --- SETUP ---
 */
export async function handleSetupRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  _tenantId: DatabaseId,
  segments: string[],
) {
  const action = segments[1];

  if (action === "initialize" && event.request.method === "POST") {
    requireAdminUser(event, "Admin access required to reinitialize system");
    const body = await event.request.json().catch(() => ({}));
    return successResponse(event, await cms.system.reinitialize(body.force ?? true));
  }
  if (action === "status" && event.request.method === "GET") {
    return successResponse(event, { status: "ready", initialized: true });
  }
  throw new AppError(`Setup action ${action} not implemented`, 404);
}
