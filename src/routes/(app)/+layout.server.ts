/**
 * @file src/routes/(app)/+layout.server.ts
 * @description Enterprise-grade server-side logic for the main application layout.
 *
 * ### Features
 * - Content Loading
 * - User Management
 * - Theme Management
 * - Content Versioning
 *
 * ### Security
 * - Content Loading is cached
 * - User Management is cached
 * - Theme Management is cached
 * - Content Versioning is cached
 */

import { contentSystem } from "@src/content/index.server";
import { auth } from "@src/databases/db";
import type { DatabaseId } from "@src/databases/db-interface";
import { DEFAULT_THEME, ThemeManager } from "@src/databases/theme-manager";
import { publicEnv } from "@src/stores/global-settings.svelte";
import { logger } from "@utils/logger";
import { getPrivateSetting, loadSettingsCache } from "@src/services/core/settings-service";
import { resolveCallerRoles } from "@src/databases/auth/permissions";
import { inboxRoleKeysFor, unreadCount } from "@src/services/messaging/deliver";
import type { User } from "@src/databases/auth/types";
import { getWidgetDiscovery } from "@src/services/core/widget-discovery.server";
import { adminThemeService } from "@src/services/core/admin-theme-service";
import { getCollectionOrder } from "@utils/collection-order.server";
import {
  predictNextPath,
  predictNextPathAdaptive,
  recordCollectionAccess,
  recordNavigation,
  reinforceTransition,
  applyExtinction,
} from "@src/services/intelligence/behavioral-learner";
import { cacheService } from "@src/databases/cache/cache-service";
import {
  LAYOUT_CACHE_TTL_S,
  getFreshLayoutUser,
  getLayoutPluginStates,
  layoutUserCountKey,
} from "@utils/server/layout-caches.server";
import { hasPagePermission } from "@utils/page-guards.server";
import { routeResourceStateMachine } from "@src/services/core/route-resource-state-machine";
import type { LayoutServerLoad } from "./$types";

interface LayoutError {
  code?: string;
  details?: string;
  message: string;
}

function createLayoutError(err: unknown, fallbackMessage: string): LayoutError {
  const isDevelopment = process.env.NODE_ENV === "development";

  return {
    message: fallbackMessage,
    details: isDevelopment && err instanceof Error ? err.message : undefined,
    code: "LAYOUT_LOAD_ERROR",
  };
}

export const load: LayoutServerLoad = async ({ locals, depends, url, request }) => {
  const { theme, user: sessionUser, cspNonce, tenantId } = locals;

  depends("app:content");
  depends("app:user-prefs");

  // The reactive `publicEnv` store is only hydrated on the client (and by the
  // root layout's browser effect) — on the server it carries nothing, so
  // spreading it into page data shipped an empty payload to the client. The
  // `(app)` universal load then called `initPublicEnv` with it, wiping the
  // client store and resetting the route-language matcher to ['en'] (every
  // non-English admin URL 404'd). Read the real settings snapshot instead.
  const settingsPromise = loadSettingsCache(tenantId ? String(tenantId) : undefined).catch(
    (err: unknown) => {
      logger.debug("[layout] settings snapshot unavailable", err);
      return null;
    },
  );

  try {
    // 🧠 Behavioral Learning: record what's being accessed (< 0.001ms, non-blocking)
    const tid = tenantId || "global";
    const currentPath = url.pathname;

    // Extract collection ID from path: /en/posts/entry-id → posts
    const pathParts = currentPath.split("/").filter(Boolean);
    // pathParts: ["en", "posts", "entry-id"] or ["dashboard"] or ["config"]
    const collectionId = pathParts.length >= 2 ? pathParts[1] : pathParts[0] || "root";
    if (collectionId && !collectionId.startsWith("config") && collectionId !== "dashboard") {
      recordCollectionAccess(tid, collectionId);
    }

    // Record navigation transition for prefetch prediction
    const referer = request.headers.get("referer");
    if (referer) {
      try {
        const fromPath = new URL(referer).pathname;
        if (fromPath !== currentPath) {
          recordNavigation(tid, fromPath, currentPath);
          // 🧠 Skinnerian Reinforcement: reward correct predictions
          const wasPredicted = predictNextPath(tid, fromPath);
          if (wasPredicted === currentPath) {
            reinforceTransition(tid, fromPath, currentPath);
          }

          // 🧠 Extinction: weaken alternatives not chosen
          applyExtinction(tid, fromPath, currentPath);
        }
      } catch {
        /* invalid referer URL — skip */
      }
    }

    // Predictive prefetch: guess the most likely next page (< 0.05ms, non-blocking, confidence-gated)
    const predictedNextPath = predictNextPathAdaptive(tenantId || "global", url.pathname);
    if (predictedNextPath) {
      queueMicrotask(() => {
        void routeResourceStateMachine
          .fillPredictedTurboCache(predictedNextPath, tenantId || "global", sessionUser as any)
          .catch(() => {});
      });
    }

    if (!contentSystem.isInitialized) {
      await contentSystem.initialize(tenantId);
    }

    // The content structure is owned by the root layout (`contentNodes`, the
    // sanitized flat client list from contentStore) — this layout must not
    // rebuild and ship the same node list again.

    const safeTheme =
      theme ??
      (await ThemeManager.getInstance()
        .getTheme(tenantId)
        .catch(() => DEFAULT_THEME));
    const lockedSettings: import("@src/utils/theme-merge").AdminLockedSettings =
      (
        safeTheme as {
          config?: {
            adminTheme?: { lockedSettings?: import("@src/utils/theme-merge").AdminLockedSettings };
          };
        } | null
      )?.config?.adminTheme?.lockedSettings ?? {};
    const themePresetLocked = Boolean(lockedSettings.themeId);

    // Parallelize critical layout queries with short-lived L1 cache
    const userCountKey = layoutUserCountKey(tenantId || "global");
    const aiSettingKey = `layout:aiEnabled`;

    const [
      settingsSnapshot,
      { freshUser, userThemeOverride },
      totalUsers,
      aiEnabled,
      pluginStates,
      collectionOrder,
      pendingWidgets,
      inboxUnread,
      availableThemes,
    ] = await Promise.all([
      settingsPromise,
      getFreshLayoutUser(sessionUser, tenantId).then(async (u) => {
        let override: {
          id: string;
          name: string;
          customCss?: string;
          adminTheme: import("@src/services/core/admin-theme-service").StoredAdminTheme;
        } | null = null;
        const requestedThemeId = (u?.preferences?.theme as { themeId?: string } | undefined)
          ?.themeId;
        if (requestedThemeId && !themePresetLocked) {
          try {
            const match = await adminThemeService.getThemeById(requestedThemeId, tenantId);
            if (match) {
              override = {
                id: match.id,
                name: match.name,
                customCss: match.adminTheme?.customCss || undefined,
                adminTheme: match.adminTheme,
              };
            }
          } catch (err) {
            logger.debug("[layout] theme override failed", err);
          }
        }
        return { freshUser: u, userThemeOverride: override };
      }),
      (async () => {
        const cached = cacheService.getSync<number>(userCountKey, tenantId);
        if (cached !== null) return cached;
        const key = tenantId ? String(tenantId) : "global";
        const authzCached = cacheService.getSync<{ count: number; timestamp: number }>(
          `userCount:${key}`,
          tenantId,
        );
        if (authzCached && typeof authzCached.count === "number") {
          void cacheService.set(userCountKey, authzCached.count, LAYOUT_CACHE_TTL_S, tenantId);
          return authzCached.count;
        }
        try {
          const count = (await auth?.getUserCount?.({}, { tenantId: tenantId as DatabaseId })) ?? 1;
          void cacheService.set(userCountKey, count, LAYOUT_CACHE_TTL_S, tenantId);
          return count;
        } catch {
          return 1;
        }
      })(),
      (async () => {
        const cached = cacheService.getSync<boolean>(aiSettingKey);
        if (cached !== null) return cached;
        try {
          const publicSnapshot = (await settingsPromise)?.public;
          const aiModelChat = await getPrivateSetting("AI_MODEL_CHAT");
          const enabled = !!(publicSnapshot?.USE_AI_TAGGING || (aiModelChat && aiModelChat !== ""));
          void cacheService.set(aiSettingKey, enabled, LAYOUT_CACHE_TTL_S);
          return enabled;
        } catch {
          return !!(await settingsPromise)?.public?.USE_AI_TAGGING;
        }
      })(),
      getLayoutPluginStates(tid),
      getCollectionOrder(tenantId).catch((orderErr: unknown) => {
        logger.warn(
          `collectionOrder load failed (non-fatal): ${orderErr instanceof Error ? orderErr.message : String(orderErr)}`,
        );
        return [] as string[];
      }),
      // Discovered-but-unregistered widgets: admins get a one-click enable banner.
      // Cached for 60 s and never allowed to break the shell.
      (async () => {
        if (!locals.isAdmin) return [] as string[];
        try {
          return (await getWidgetDiscovery(String(tenantId ?? "global"))).pending;
        } catch (err) {
          logger.debug("[layout] widget discovery failed", err);
          return [] as string[];
        }
      })(),
      // Unread inbox count drives the red badge on the sidebar user avatar.
      // Never allowed to break the shell.
      (async () => {
        if (!sessionUser) return 0;
        try {
          return await unreadCount({
            tenantId: (tenantId as string | null | undefined) ?? null,
            userId: String(sessionUser._id),
            roleIds: inboxRoleKeysFor(sessionUser as unknown as User, resolveCallerRoles(locals)),
          });
        } catch (err) {
          logger.debug("[layout] inbox unread count failed", err);
          return 0;
        }
      })(),
      // Available theme presets for the sidebar switcher.
      (async () => {
        try {
          const summaries = await adminThemeService.listThemes(tenantId);
          return summaries.map((t) => ({
            id: t.id,
            name: t.name,
            isActive: Boolean(t.isActive),
            isDefault: Boolean(t.isDefault),
          }));
        } catch (err) {
          logger.debug("[layout] theme list failed", err);
          return [] as Array<{ id: string; name: string; isActive: boolean; isDefault: boolean }>;
        }
      })(),
    ]);

    // Ensure user payload has string _id
    const safeUser = freshUser
      ? {
          ...freshUser,
          _id: freshUser._id ? String(freshUser._id) : "",
        }
      : null;

    const canWriteMedia = hasPagePermission(locals, "media:write");
    // Effective role-derived content capabilities. The client user payload only
    // carries direct user-level grants; role grants (e.g. the built-in Editor's
    // `content:publish`) live on the role rows, so the UI must receive the
    // resolved capability instead of inspecting `user.permissions`.
    const canPublish = hasPagePermission(locals, "content:publish");
    const canDeleteContent = hasPagePermission(locals, "content:delete");
    // Attribution lookups (`GET /api/user/:id`) are `user:read`-gated. A reviewer
    // or author does not hold that grant, so the right sidebar must not probe a
    // co-author's record and eat a 403 on every entry open.
    const canReadUsers = hasPagePermission(locals, "user:read");

    return {
      theme: safeTheme,
      availableThemes,
      themePresetLocked,
      lockedSettings,
      userThemeOverride,
      tenantId,
      isAdmin: !!locals.isAdmin,
      canWriteMedia,
      canPublish,
      canDeleteContent,
      canReadUsers,
      pendingWidgets,
      inboxUnread,

      user: safeUser,
      // Layout-owned copy of the same snapshot. Page loads may legitimately return
      // a slim `user` (e.g. `{_id, email, role, permissions}`) and SvelteKit merges
      // page data OVER layout data, which shadows the full record for every
      // component reading `page.data.user` (sidebar username, audit byline, …).
      // Shared chrome reads this key instead.
      layoutUser: safeUser,
      totalUsers,
      aiEnabled,
      publicSettings: settingsSnapshot?.public ?? publicEnv,
      collectionOrder,
      cspNonce,
      predictedNextPath,
      streamed: {}, // SvelteKit streaming marker
      pluginStates,
    };
  } catch (err: any) {
    // NEVER hard-500 the entire admin shell — media/dashboard/config pages all depend on this layout.
    logger.error("Failed to load layout data — returning minimal shell", {
      error: err?.message,
      stack: err?.stack,
      user: sessionUser?._id,
    });

    let fallbackUser: Record<string, unknown> | null = null;
    if (sessionUser) {
      const u = sessionUser as unknown as Record<string, unknown>;
      fallbackUser = {
        ...u,
        _id: String(u._id ?? ""),
        email: u.email,
        role: u.role,
        permissions: Array.isArray(u.permissions) ? [...u.permissions] : [],
      };
    }

    return {
      theme: DEFAULT_THEME,
      availableThemes: [] as Array<{
        id: string;
        name: string;
        isActive: boolean;
        isDefault: boolean;
      }>,
      themePresetLocked: false,
      lockedSettings: {} as import("@src/utils/theme-merge").AdminLockedSettings,
      userThemeOverride: null as {
        id: string;
        name: string;
        customCss?: string;
        adminTheme?: import("@src/services/core/admin-theme-service").StoredAdminTheme;
      } | null,
      tenantId,
      isAdmin: !!locals.isAdmin,
      canWriteMedia: !!locals.isAdmin,
      canPublish: !!locals.isAdmin,
      canDeleteContent: !!locals.isAdmin,
      canReadUsers: false,
      user: fallbackUser,
      layoutUser: fallbackUser,
      totalUsers: 1,
      aiEnabled: false,
      publicSettings: publicEnv,
      collectionOrder: [] as string[],
      cspNonce,
      predictedNextPath: null,
      streamed: {},
      pluginStates: {} as Record<string, boolean>,
      pendingWidgets: [] as string[],
      layoutError: createLayoutError(err, "Failed to load application data"),
    };
  }
};
