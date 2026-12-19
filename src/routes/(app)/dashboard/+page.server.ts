/**
 * @file src/routes/(app)/dashboard/+page.server.ts
 * @description Server-side logic for the dashboard page.
 *
 * Features:
 * - User authentication and authorization
 * - Widget picker metadata from widget.json (no Svelte module eval)
 * - Marketplace-portable widget packages (widgets/<folder>/index.svelte + widget.json)
 * - Saved layout hydrated via LocalCMS/db so the client skips /api/system-preferences
 * - Server-side UUID v4 generation for new widgets
 */

import { error, fail } from "@sveltejs/kit";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { isAdmin } from "@src/databases/auth/constants";
import { rolesGrantDashboardAccess } from "@src/databases/auth/dashboard-access";
import type { DashboardWidgetConfig } from "@src/content/types";
import type { DatabaseId } from "@src/databases/db-interface";
import { logger } from "@utils/logger";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { resolveCallerRoles } from "@src/databases/auth/permissions";
import { generateUUID as uuidv4 } from "@utils/native-utils";
import { getHotCollections } from "@src/services/intelligence/behavioral-learner";
import { rethrow } from "@utils/error-handling";
import type { Actions, PageServerLoad } from "./$types";
import { getInstalledDashboardWidgets } from "@src/services/core/dashboard-manifest-registry";
import { checkWidgetAccess } from "./widget-sandbox";
import {
  filterPickerByPlugins,
  manifestsToPickerList,
  normalizeDashboardLayout,
  sortWidgetsByHotCollections,
} from "./widget-runtime";

const LAYOUT_KEY = "dashboard.layout.default";

async function loadUserDashboardLayout(
  userId: string,
  tenantId: DatabaseId | null | undefined,
): Promise<DashboardWidgetConfig[] | null> {
  try {
    if (!dbAdapter) return null;
    const cms = new LocalCMS(dbAdapter);
    const result = await cms.system.getPreference(LAYOUT_KEY, {
      scope: "user",
      userId,
      tenantId,
    });
    if (!result.success) return null;
    if (result.data == null) return [];
    return normalizeDashboardLayout(result.data);
  } catch (err) {
    rethrow(err);
    logger.debug("Dashboard layout not available from DB; client will fetch", err);
    return null;
  }
}

export const load: PageServerLoad = async ({ locals, parent }) => {
  const user = getAuthenticatedUser(locals);
  // Prefer hook flag; only treat role as admin when locals.isAdmin is undefined
  const isAdminUser = locals.isAdmin === true || isAdmin(user);
  const tenantRoles = resolveCallerRoles(locals);

  // Check if user has permission to access dashboard.
  // Guard tenantRoles: locals.roles can be undefined (e.g. roles not yet loaded), and calling
  // .some() on undefined would 500 the whole dashboard instead of doing a clean permission check.
  // Either catalog id opens the page (`dashboard:read` or the `system:dashboard`
  // grant every seeded non-admin role carries) — see databases/auth/dashboard-access.ts.
  const hasDashboardPermission = isAdminUser || rolesGrantDashboardAccess(tenantRoles);

  if (!hasDashboardPermission) {
    logger.warn(
      `User ${user._id} (${user.email}) does not have permission to access dashboard. Redirecting.`,
    );
    throw error(403, "Insufficient permissions to access dashboard");
  }

  logger.trace(`User authenticated successfully for dashboard: ${user._id}`);

  const { _id, ...rest } = user;
  const userId = _id.toString();
  const tenant = locals.tenantId || "global";
  const hotCollections = getHotCollections(tenant, 20);
  const hotIds = new Set(hotCollections.map((c) => c.id));

  // Run parent layout resolution and user dashboard layout DB query concurrently.
  const [parentData, initialPreferences] = await Promise.all([
    Promise.resolve(parent?.()).catch((err) => {
      rethrow(err);
      logger.debug(
        "Dashboard parent pluginStates unavailable; plugin-gated widgets stay hidden",
        err,
      );
      return null;
    }),
    loadUserDashboardLayout(userId, locals.tenantId),
  ]);
  const pluginStates = (parentData?.pluginStates ?? {}) as Record<string, boolean>;

  const installedWidgets = getInstalledDashboardWidgets();
  const picker = filterPickerByPlugins(
    sortWidgetsByHotCollections(manifestsToPickerList(installedWidgets), hotIds),
    pluginStates,
  );

  // Defense in depth: the endpoint map already requires `dashboard:read`, but a
  // manifest may narrow its widget to a permission or to admins. Filter the
  // picker so a denied widget is never offered, and return the full requirement
  // map so already-persisted layouts can show an access-denied tile instead of
  // hammering a 403 endpoint.
  const widgetRequirements = Object.fromEntries(
    installedWidgets.map((widget) => [
      widget.id,
      {
        requiresPermission: widget.requiresPermission,
        requiresAdmin: widget.requiresAdmin,
      },
    ]),
  );
  const gateUser = {
    role: user.role,
    isAdmin: isAdminUser,
    permissions: locals.permissions ?? [],
  };
  const allowedPicker = picker.filter((widget) =>
    checkWidgetAccess(gateUser, widget.requiresPermission, widget.requiresAdmin),
  );
  logger.trace(`Discovered ${allowedPicker.length} optional dashboard widgets (widget.json)`);

  return {
    pageData: {
      user: { ...rest, id: userId, permissions: locals.permissions ?? [] },
      isAdmin: isAdminUser,
    },
    availableWidgets: allowedPicker,
    initialPreferences,
    hotCollections,
    tenantId: tenant,
    widgetRequirements,
  };
};

export const actions: Actions = {
  default: async ({ request, locals }) => {
    const user = getAuthenticatedUser(locals);
    const isAdminUser = locals.isAdmin === true || isAdmin(user);
    if (!isAdminUser && !rolesGrantDashboardAccess(resolveCallerRoles(locals))) {
      throw error(403, "Insufficient permissions to access dashboard");
    }

    const contentType = request.headers.get("content-type") ?? "";
    let data: Record<string, unknown>;
    try {
      if (contentType.includes("application/json")) {
        data = (await request.json()) as Record<string, unknown>;
      } else {
        const fd = await request.formData();
        const rawSize = fd.get("size");
        data = {
          userId: fd.get("userId"),
          component: fd.get("component"),
          label: fd.get("label"),
          icon: fd.get("icon"),
          size: typeof rawSize === "string" ? JSON.parse(rawSize) : rawSize,
        };
      }
    } catch {
      return fail(400, { error: "Invalid widget payload" });
    }

    const { userId, component, label, icon, size } = data as {
      userId?: unknown;
      component?: unknown;
      label?: unknown;
      icon?: unknown;
      size?: { w?: unknown; h?: unknown };
    };

    if (userId !== user._id.toString()) {
      logger.warn(`User ID mismatch: ${String(userId)} vs ${user._id}`);
      throw error(403, "Forbidden");
    }

    if (
      typeof component !== "string" ||
      !component ||
      typeof label !== "string" ||
      !label ||
      typeof icon !== "string" ||
      !icon ||
      !size ||
      typeof size.w !== "number" ||
      typeof size.h !== "number"
    ) {
      logger.error("Invalid widget data:", data);
      return fail(400, { error: "Invalid widget data" });
    }

    const widget = {
      id: uuidv4(),
      component,
      label,
      icon,
      size: { w: size.w, h: size.h },
      gridPosition: 0,
      movable: true,
      resizable: true,
    };

    logger.trace(`Created widget ${widget.id} for user ${String(userId)}`);
    return widget;
  },
};
