/**
 * @file src/routes/api/[...path]/handlers/system/system-telemetry.ts
 * @description Telemetry and system-preference routes.
 */

import { AppError, raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { isAdmin } from "@src/databases/auth/constants";
import { rawResponse, successResponse } from "../base";

/**
 * --- TELEMETRY ---
 */
export async function handleTelemetryRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  _tenantId: DatabaseId,
  segments: string[],
) {
  const action = segments[1];
  if (action === "stats")
    return successResponse(
      event,
      await cms.telemetry.checkUpdateStatus({ tenantId: _tenantId as any }),
    );
  if (action === "wasm") {
    const { wasmPluginRunner } = await import("@src/plugins/wasm/wasm-plugin-runner");
    return successResponse(event, {
      global: wasmPluginRunner.getGlobalMetrics(),
      pools: wasmPluginRunner.getAllMetrics(),
    });
  }
  if (action === "diagnose") {
    const { telemetryService } = await import("@src/services/observability/telemetry-service");
    return successResponse(event, await telemetryService.diagnoseConnection());
  }
  if (action === "report" && event.request.method === "POST") {
    return rawResponse(event, { status: "active", success: true });
  }
  throw new AppError(`Telemetry action ${action} not implemented`, 404);
}

/**
 * Secret-bearing system preference keys that must only be accessed through their
 * dedicated, redacting API endpoints (`/api/webhooks`, `/api/automations`).
 */
const DENIED_PREFERENCE_KEYS = new Set(["webhooks_config", "automations_config"]);

/**
 * --- PREFERENCES ---
 */
export async function handlePreferenceRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, url, locals } = event;
  const { user } = locals;

  let key = segments[1] || segments[2] || url.searchParams.get("key");
  let body: any = {};

  if (request.method === "POST" || request.method === "PUT") {
    body = await request.json().catch(() => ({}));
    if (!key) key = body.key;
  }

  // Two scopes, two authorities: a user-scope preference is personal (the
  // dashboard layout every seeded editor/reviewer writes), while the system
  // scope is shared configuration and stays admin-only. The namespace gate
  // (endpoint-permissions) only proves dashboard access; this is the fine-grained
  // half that keeps `scope=system` out of reach for non-admins.
  const requestedScope = url.searchParams.get("scope") || body?.scope || "user";
  const scope: "user" | "system" = requestedScope === "system" ? "system" : "user";

  if (scope === "system" && !(locals.isAdmin === true || isAdmin(locals.user))) {
    raise(403, "Admin privileges required for system-scope preferences", "FORBIDDEN");
  }
  if (scope === "user" && !user) {
    raise(401, "Authentication required", "UNAUTHORIZED");
  }

  if (!key) throw new AppError("Preference key is required", 400);

  if (DENIED_PREFERENCE_KEYS.has(String(key).trim().toLowerCase())) {
    raise(
      403,
      "Direct preference access to this secret-bearing configuration key is forbidden",
      "FORBIDDEN",
    );
  }

  const options = {
    scope,
    userId: scope === "user" ? (user?._id as DatabaseId) : undefined,
    tenantId: tenantId as DatabaseId,
  };

  if (request.method === "GET") {
    const result = await cms.db.system.preferences.get(key, options);
    if (!result.success) {
      throw new AppError(result.message || "Failed to get preference", 500);
    }
    if (result.data === null) {
      throw new AppError("Preference not found", 404);
    }
    return rawResponse(event, result.data);
  }

  if (request.method === "POST" || request.method === "PUT") {
    const value = body.value !== undefined ? body.value : body;
    const result = await cms.db.system.preferences.set(key, value, {
      ...options,
      category: body.category,
    });
    if (!result.success) {
      throw new AppError(result.message || "Failed to set preference", 500);
    }
    return rawResponse(event, result);
  }

  if (request.method === "DELETE") {
    const result = await cms.db.system.preferences.delete(key, options);
    if (!result.success) {
      throw new AppError(result.message || "Failed to delete preference", 500);
    }
    return rawResponse(event, result);
  }

  throw new AppError(`Method ${request.method} not allowed for preferences`, 405);
}
