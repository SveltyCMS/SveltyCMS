/**
 * @file src/routes/(app)/user/+page.server.ts
 * @description Server-side logic for the user page in the application.
 *
 * This module handles the server-side operations for the user page, including:
 * - Form validation for adding users and changing passwords
 * - Preparing data for client-side rendering
 *
 * Features:
 * - User and role information retrieval from event.locals
 * - First page of the admin user table + the current user's active sessions via
 *   LocalCMS (no internal `/api` round trip, no empty-card flash on first paint)
 * - Form handling
 * - Error logging and handling
 *
 * Usage:
 * This file is used as the server-side counterpart for the user page in a SvelteKit application.
 * It prepares data and handles form validation for the client-side rendering.
 */

import type { PermissionConfig } from "@src/databases/auth/permissions";
import { readSessionCookie } from "@utils/security/session-cookie";
import type { Role } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/databases/db-interface";
import { rethrow } from "@utils/error-handling";
import { getRequestLocalCMS } from "@utils/server/request-cms.server";
import {
  mapActiveSessions,
  sanitizeUserTableRow,
  type ActiveSessionRow,
  type UserTableRow,
} from "./user-remote-utils";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));
// System Logger
import { getUntypedSetting } from "@src/services/core/settings-service";
import { logger } from "@utils/logger";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { getFreshLayoutUser } from "@utils/server/layout-caches.server";
import type { PageServerLoad } from "./$types";
import { lazyModule } from "@utils/lazy-module";

/** Matches AdminArea's default page size so page 1 lines up with its first fetch. */
const INITIAL_USER_PAGE_SIZE = 10;

/** First page of the admin user table (already stripped of credentials). */
export interface InitialUserPage {
  users: UserTableRow[];
  totalItems: number;
  page: number;
  limit: number;
}

/** `null` means "server could not load it" — the client keeps its own fetch path. */
async function loadInitialUsers(
  tenantId: DatabaseId | null | undefined,
): Promise<InitialUserPage | null> {
  try {
    const { cms } = await getRequestLocalCMS();
    const result = await cms.auth.listUsers({
      tenantId: tenantId ?? null,
      page: 1,
      limit: INITIAL_USER_PAGE_SIZE,
      sort: "createdAt",
      order: "desc",
    });
    if (!result.success) {
      logger.debug(`Initial user page unavailable: ${result.message}`);
      return null;
    }
    const payload = result.data;
    const rows: unknown[] = Array.isArray(payload.data) ? payload.data : [];
    const users = rows.map(sanitizeUserTableRow).filter((row): row is UserTableRow => row !== null);
    const totalItems = Number(payload.pagination?.totalItems);
    return {
      users,
      totalItems: Number.isFinite(totalItems) ? totalItems : users.length,
      page: 1,
      limit: INITIAL_USER_PAGE_SIZE,
    };
  } catch (err) {
    rethrow(err);
    logger.debug("Initial user page unavailable; AdminArea will fetch on mount", err);
    return null;
  }
}

/** Sessions of the signed-in user, mapped exactly like the `getActiveSessions` query. */
async function loadActiveSessions(
  userId: string,
  tenantId: DatabaseId | null | undefined,
  currentSessionId: string,
): Promise<ActiveSessionRow[] | null> {
  try {
    const { cms } = await getRequestLocalCMS();
    const result = await cms.auth.getActiveSessions(userId, {
      tenantId: tenantId ?? null,
    });
    if (!result.success) {
      logger.debug(`Active sessions unavailable: ${result.message}`);
      return null;
    }
    return mapActiveSessions(result.data, currentSessionId);
  } catch (err) {
    rethrow(err);
    logger.debug("Active sessions unavailable; Security tab will retry client-side", err);
    return null;
  }
}

export const load: PageServerLoad = async (event) => {
  try {
    const sessionUser = getAuthenticatedUser(event.locals);
    const roles: Role[] = event.locals.roles || [];
    const isFirstUser: boolean = event.locals.isFirstUser;
    const hasManageUsersPermission: boolean = event.locals.hasManageUsersPermission;

    // Use isAdmin from authorization hook (handles multi-tenant fallback correctly)
    const isAdmin = event.locals.isAdmin === true;
    const canManageUsers = isAdmin || hasManageUsersPermission;

    // 🛡️ Stale-session self-heal + critical metadata run in parallel (zero waterfall).
    const [freshUser, use2faSetting, totalUsers] = await Promise.all([
      getFreshLayoutUser(sessionUser, event.locals.tenantId as DatabaseId),
      getUntypedSetting("USE_2FA"),
      isAdmin || hasManageUsersPermission ? getTotalUserCount(event) : Promise.resolve(0),
    ]);
    const activeUser = freshUser ?? sessionUser;

    // Resolve display permissions: prefer hook-populated locals, then user record, then role
    const rolePermissions =
      roles.find((r) => r._id?.toString() === activeUser.role || r.name === activeUser.role)
        ?.permissions ?? [];
    let displayPermissions: string[] = Array.isArray(event.locals.permissions)
      ? (event.locals.permissions as string[])
      : Array.isArray(activeUser.permissions) && activeUser.permissions.length > 0
        ? activeUser.permissions
        : rolePermissions;
    // Admins always see a non-empty grant list for transparency in the Security card
    if (isAdmin && displayPermissions.length === 0) {
      displayPermissions = ["system:admin", "user:read", "user:write", "config:settings"];
    }

    // Prepare user object for return, ensuring _id is a string and including admin status
    const rawId = (activeUser as any)?._id;
    const userIdStr =
      typeof rawId === "string"
        ? rawId
        : rawId && typeof rawId.toString === "function"
          ? rawId.toString()
          : rawId
            ? String(rawId)
            : "";

    const safeUser = {
      ...activeUser,
      _id: userIdStr,
      password: "[REDACTED]", // Ensure password is not sent to client
      isAdmin, // Add the properly calculated admin status
      permissions: displayPermissions,
    };

    // Admin data will now be fetched on-demand via API endpoints
    // This improves initial page load performance significantly
    let adminData: any = null;

    if (isAdmin || hasManageUsersPermission) {
      // No longer pre-loading allUsers and allTokens here
      // The AdminArea component will fetch this data via API calls
      adminData = {
        users: [], // Empty arrays - data loaded on demand
        tokens: [],
      };
    }

    // SvelteKit 3 Streaming SSR: return un-awaited promises for inactive-tab data
    // (Tab 2 Security sessions + Tab 4 User Management table) so Tab 1 Identity
    // streams to the browser immediately without blocking TTFB on secondary DB queries.
    const currentSessionId = String(
      event.locals.session_id ?? (event.cookies ? readSessionCookie(event.cookies) : null) ?? "",
    );
    const initialUsers = (
      isAdmin || hasManageUsersPermission
        ? loadInitialUsers(event.locals.tenantId as DatabaseId | null | undefined)
        : Promise.resolve(null)
    ).catch((err) => {
      logger.debug("Streamed initial user page failed; AdminArea will fetch on mount", err);
      return null;
    });
    const initialSessions = loadActiveSessions(
      userIdStr,
      event.locals.tenantId as DatabaseId | null | undefined,
      currentSessionId,
    ).catch((err) => {
      logger.debug("Streamed active sessions failed; Security tab will retry client-side", err);
      return null;
    });

    // Provide manageUsersPermissionConfig to the client
    const manageUsersPermissionConfig: PermissionConfig = {
      contextId: "config/userManagement",
      action: "manage",
      contextType: "system",
      name: "User Management",
      description: "Manage user accounts and roles",
    };

    // Return data to the client
    return {
      user: safeUser,
      roles: canManageUsers
        ? roles.map((role) => ({
            ...role,
            _id: role?._id != null ? role._id.toString() : "",
          }))
        : [],
      isFirstUser,
      is2FAEnabledGlobal: Boolean(use2faSetting),
      manageUsersPermissionConfig,
      adminData,
      initialUsers,
      initialSessions,
      // Total system users — the Multibutton gates the destructive delete
      // action on this count ("isLastUser"), NOT on the filtered table's
      // totalItems. Without it, searching (filtered totalItems = 1) made the
      // delete action disabled for every non-admin user.
      totalUsers,
      permissions: {
        "config/adminArea": {
          hasPermission: isAdmin || hasManageUsersPermission,
        },
      },
      isAdmin, // Pass isAdmin to client for PermissionGuard
    };
  } catch (err) {
    // 🚀 RE-THROW REDIRECTS: SvelteKit uses throw redirect() as control flow (e.g. /login)
    if (err instanceof Error && "status" in err) throw err;
    logger.error("Error during load function (ErrorCode: USER_LOAD_500):", err);
    return {
      user: null,
      roles: [],
      isFirstUser: false,
      is2FAEnabledGlobal: false,
      manageUsersPermissionConfig: {
        contextId: "config/userManagement",
        requiredRole: "admin",
        action: "manage",
        contextType: "system",
      },
      adminData: null,
      initialUsers: null,
      initialSessions: null,
      permissions: {
        "config/adminArea": { hasPermission: false },
      },
      isAdmin: false,
      error: "Internal Server Error. Please try again later.",
    };
  }
};

/** Total user count across tenants (single-tenant: all users). */
async function getTotalUserCount(event: Parameters<PageServerLoad>[0]): Promise<number> {
  try {
    const { dbAdapter } = await loadDbModule();
    if (!dbAdapter?.auth) return 0;
    const res = await dbAdapter.auth.getUserCount(
      {},
      { tenantId: event.locals.tenantId as DatabaseId },
    );
    // DatabaseResult<number> envelope on all adapters; tolerate a raw number too.
    const count = typeof res === "number" ? res : (res as { data?: unknown })?.data;
    return typeof count === "number" && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}
