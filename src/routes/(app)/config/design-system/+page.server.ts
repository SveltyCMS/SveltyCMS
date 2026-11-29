/**
 * @file src/routes/(app)/config/design-system/+page.server.ts
 * @description Server-side loader for the Design System (Appearance) workspace.
 *
 * Loads the current admin theme configuration and user admin status.
 */

import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";
import { adminThemeService } from "@src/services/core/admin-theme-service";
import { logger } from "@utils/logger";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { getFreshLayoutUser } from "@utils/server/layout-caches.server";

export const load: PageServerLoad = async ({ locals }) => {
  try {
    const sessionUser = getAuthenticatedUser(locals);
    const { isAdmin, tenantId } = locals;

    // All authenticated users can access design system settings
    // Admin-only sections (Themes, Advanced) are hidden in the UI.
    // Fresh user, admin theme, and theme list are independent — load in parallel.
    const [freshUser, adminTheme, themes] = await Promise.all([
      getFreshLayoutUser(sessionUser, tenantId as import("@src/databases/db-interface").DatabaseId),
      adminThemeService.getAdminTheme(tenantId).catch((err: unknown) => {
        logger.warn("Could not load admin theme, using defaults:", err);
        return null;
      }),
      // Theme list powers the (admin-only) Themes tab — loaded server-side so the
      // tab has content on first paint instead of after an onMount fetch.
      adminThemeService
        .listThemes(tenantId)
        .catch((err: unknown): Awaited<ReturnType<typeof adminThemeService.listThemes>> => {
          logger.warn("Could not load admin themes:", err);
          return [];
        }),
    ]);
    const user = freshUser ?? sessionUser;

    return {
      user: { ...user, _id: user._id?.toString() },
      isAdmin,
      adminTheme: adminTheme || null,
      themes,
    };
  } catch (err) {
    if (err instanceof Error && "status" in err) throw err;
    logger.error("Error loading design system page:", err);
    throw error(500, "Failed to load design system settings");
  }
};
