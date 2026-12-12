/**
 * @file src/routes/api/plugins/toggle/+server.ts
 * @description Admin API endpoint to enable or disable a registered plugin for the active tenant.
 *
 * Static route taking precedence over `/api/plugins/[pluginId]`.
 *
 * ### Features:
 * - Admin authentication & role defense-in-depth (401 before 403)
 * - Multi-tenant scope enforcement and CSRF validation
 * - Strict payload validation (`pluginId` slug + boolean `enabled`)
 * - Lazy plugin activation/deactivation via `pluginRegistry.togglePlugin()`
 */

import { json } from "@sveltejs/kit";
import { isAdmin, isSecureCookieContext } from "@src/databases/auth/constants";
import { pluginRegistry } from "@src/plugins/registry";
import { resolvePluginTenantKey } from "@src/plugins/tenant-key";
import { handleApiError, raise } from "@utils/error-handling";
import { validateCsrfForRequest } from "@utils/security/csrf-utils";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import type { RequestHandler } from "./$types";

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const POST: RequestHandler = async (event) => {
  const { request, locals, cookies, url } = event;
  try {
    const user = locals.user;
    if (!user) {
      raise(401, "Authentication required", "UNAUTHORIZED");
    }

    if (!locals.isAdmin && !isAdmin(user)) {
      raise(403, "Administrator privileges required to toggle plugins", "FORBIDDEN");
    }

    if (!locals.tenantId && isMultiTenantEnabled()) {
      raise(403, "Tenant context is required", "TENANT_REQUIRED");
    }

    const isSecure = isSecureCookieContext(url.protocol, url.hostname);
    const csrfResult = validateCsrfForRequest(cookies, request, isSecure);
    if (!csrfResult.isValid) {
      raise(403, `Security violation: ${csrfResult.error}`, "CSRF_VIOLATION");
    }

    let body: { pluginId?: unknown; enabled?: unknown };
    try {
      body = (await request.json()) as { pluginId?: unknown; enabled?: unknown };
    } catch {
      raise(400, "Invalid JSON request body", "INVALID_PAYLOAD");
    }

    const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
    if (!pluginId || !PLUGIN_ID_RE.test(pluginId)) {
      raise(400, "Valid pluginId is required", "INVALID_PLUGIN_ID");
    }

    if (typeof body.enabled !== "boolean") {
      raise(400, "Boolean 'enabled' flag is required", "INVALID_ENABLED_FLAG");
    }

    if (!pluginRegistry.get(pluginId)) {
      raise(404, `Plugin not found: ${pluginId}`, "NOT_FOUND");
    }

    const tenantId = resolvePluginTenantKey(locals.tenantId);
    const ok = await pluginRegistry.togglePlugin(pluginId, body.enabled, tenantId);
    if (!ok) {
      raise(500, `Failed to toggle plugin '${pluginId}'`, "PLUGIN_TOGGLE_FAILED");
    }

    return json({
      success: true,
      data: {
        pluginId,
        enabled: body.enabled,
      },
      message: `Plugin '${pluginId}' ${body.enabled ? "enabled" : "disabled"}`,
    });
  } catch (err) {
    return handleApiError(err, event);
  }
};
