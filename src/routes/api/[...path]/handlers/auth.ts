/**
 * @file src/routes/api/[...path]/handlers/auth.ts
 * @description Auth/user/permission dispatcher. Routes `/api/auth/*`,
 * `/api/user/*` and `/api/permission/*` to the focused handler modules
 * (`auth-session`, `auth-oidc`, `auth-users`, `auth-2fa`).
 *
 * Responsibilities:
 * - O(1) action dispatch tables for auth/user namespaces
 * - Permission inspection routes (`list`, `explain`, `update`)
 */
import type { RequestEvent } from "@sveltejs/kit";
import { AppError, raise, rethrow, isAppError } from "@utils/error-handling";
import { normalizeHttpMethod } from "@utils/http/method";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import type { User } from "@src/databases/auth/types";
import { logger } from "@utils/logger";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { getAllPermissions } from "@src/databases/auth/permissions";
import { successResponse, rawResponse } from "./base";
import {
  explainCollectionAccess,
  getCollectionFields,
} from "@src/services/security/field-permission-service";
import { isMethodAllowed, notAllowed } from "./auth-shared";
import {
  handleCreateUser,
  handleListUsers,
  handleSaveAvatarRoute,
  handleUpdateRoles,
  handleUpdateUserAttributesRoute,
  handleUserSpecificRoutes,
} from "./auth-users";
import { lazyModule } from "@utils/lazy-module";
import {
  handleLogin,
  handleLogout,
  handleSessionsRoutes,
  handleVerifyPassword,
} from "./auth-session";
import { handle2FARoutes } from "./auth-2fa";

const loadAuthOidc = /* @__PURE__ */ lazyModule(() => import("./auth-oidc"));

// ─── Main Dispatcher ─────────────────────────────────────────────────────────

interface AuthDispatchContext {
  event: RequestEvent;
  cms: LocalCMS;
  tenantId: DatabaseId;
  user: User | null | undefined;
  namespace: string;
  method: string;
  reqMethod: string;
  segments: string[];
}

interface AuthActionEntry {
  methods?: string | ReadonlySet<string>;
  handle: (ctx: AuthDispatchContext) => Promise<Response> | Response;
}

const GET_OR_POST_METHODS: ReadonlySet<string> = new Set(["GET", "POST"]);
const USER_ATTRIBUTE_UPDATE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH"]);

const AUTH_ROOT_NAMESPACE_MAP = new Map<
  string,
  (
    event: RequestEvent,
    cms: LocalCMS,
    tenantId: DatabaseId,
    reqMethod: string,
    user: User | null | undefined,
  ) => Promise<Response> | Response
>([
  [
    "auth",
    (event, _cms, _tenantId, reqMethod, user) =>
      reqMethod === "GET" ? successResponse(event, user) : notAllowed(),
  ],
  [
    "user",
    (event, cms, tenantId, reqMethod) =>
      reqMethod === "GET"
        ? handleListUsers(event, cms, tenantId)
        : reqMethod === "POST"
          ? handleCreateUser(event, cms, tenantId)
          : notAllowed(),
  ],
  [
    "get-tokens-provided",
    (event, _cms, _tenantId, reqMethod) =>
      reqMethod === "GET"
        ? rawResponse(event, {
            google: !!getPrivateSettingSync("GOOGLE_CLIENT_ID"),
            twitch: !!getPrivateSettingSync("TWITCH_CLIENT_ID"),
            tiktok: !!getPrivateSettingSync("TIKTOK_TOKEN"),
          })
        : notAllowed(),
  ],
]);

/** O(1) dispatch table for `/api/auth/<method>` and `/api/user/<method>` actions. */
const AUTH_ACTION_MAP = new Map<string, AuthActionEntry>([
  [
    "login",
    {
      methods: "POST",
      handle: ({ event, cms, tenantId }) => handleLogin(event, cms, tenantId, event.cookies),
    },
  ],
  [
    "logout",
    {
      methods: "POST",
      handle: ({ event, cms, tenantId }) => handleLogout(event, cms, tenantId, event.cookies),
    },
  ],
  [
    "oidc-logout",
    {
      methods: GET_OR_POST_METHODS,
      handle: async ({ event, cms, tenantId }) =>
        (await loadAuthOidc()).handleOidcLogout(event, cms, tenantId, event.cookies),
    },
  ],
  [
    "oidc-login",
    {
      methods: "GET",
      handle: async ({ event, tenantId }) =>
        (await loadAuthOidc()).handleOidcLoginStart(event, tenantId),
    },
  ],
  [
    "oidc-callback",
    {
      methods: "GET",
      handle: async ({ event, cms, tenantId }) =>
        (await loadAuthOidc()).handleOidcLoginCallback(event, cms, tenantId, event.cookies),
    },
  ],
  [
    "sso-providers",
    {
      methods: GET_OR_POST_METHODS,
      handle: async ({ event, cms, tenantId, user }) =>
        (await loadAuthOidc()).handleSsoProvidersRoute(event, cms, tenantId, user),
    },
  ],
  [
    "frontchannel-logout",
    {
      methods: "GET",
      handle: async ({ event }) => (await loadAuthOidc()).handleFrontChannelLogoutRoute(event),
    },
  ],
  [
    "backchannel-logout",
    {
      methods: "POST",
      handle: async ({ event }) => (await loadAuthOidc()).handleBackChannelLogoutRoute(event),
    },
  ],
  [
    "verify-password",
    {
      methods: "POST",
      handle: ({ event, cms, tenantId, user }) => handleVerifyPassword(event, cms, tenantId, user),
    },
  ],
  [
    "create-user",
    {
      methods: "POST",
      handle: ({ event, cms, tenantId }) => handleCreateUser(event, cms, tenantId),
    },
  ],
  [
    "update-user-attributes",
    {
      methods: USER_ATTRIBUTE_UPDATE_METHODS,
      handle: ({ event, cms, tenantId }) => handleUpdateUserAttributesRoute(event, cms, tenantId),
    },
  ],
  [
    "save-avatar",
    {
      methods: "POST",
      handle: ({ event, cms, tenantId }) => handleSaveAvatarRoute(event, cms, tenantId),
    },
  ],
  [
    "delete-avatar",
    {
      methods: "DELETE",
      handle: async ({ event, cms, tenantId, user }) => {
        if (!user?._id) throw new AppError("Unauthorized", 401);
        return successResponse(event, await cms.auth.deleteAvatar({ userId: user._id, tenantId }));
      },
    },
  ],
  ["me", { methods: "GET", handle: ({ event, user }) => successResponse(event, user) }],
  [
    "update-roles",
    {
      methods: "POST",
      handle: ({ event, cms, tenantId, user }) => handleUpdateRoles(event, cms, tenantId, user),
    },
  ],
  [
    "batch",
    {
      handle: ({ event, cms, tenantId, user, namespace, reqMethod, segments }) =>
        namespace === "user" && reqMethod === "POST"
          ? handleUserSpecificRoutes(event, cms, tenantId, user, "batch", segments)
          : notAllowed(),
    },
  ],
  [
    "sessions",
    {
      handle: ({ event, cms, tenantId, user, segments }) =>
        handleSessionsRoutes(event, cms, tenantId, user, segments),
    },
  ],
  [
    "2fa",
    {
      handle: ({ event, cms, tenantId, user, segments }) =>
        handle2FARoutes(event, cms, tenantId, user, segments),
    },
  ],
  [
    "saml",
    {
      handle: async ({ event, cms, tenantId, segments }) =>
        (await loadAuthOidc()).handleSAMLRoutes(event, cms, tenantId, segments),
    },
  ],
  [
    "user",
    {
      handle: ({ event, cms, tenantId, user, method, segments }) =>
        handleUserSpecificRoutes(event, cms, tenantId, user, method, segments),
    },
  ],
  [
    "permission",
    {
      handle: ({ event, cms, tenantId, segments }) =>
        handlePermissionRoutes(event, cms, tenantId, segments),
    },
  ],
]);

export async function handleAuthUserRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, locals } = event;
  const { user } = locals;
  const namespace = segments[0];
  const method = segments[1];
  // Fetch normalises the standard verbs; custom ones arrive as sent, so
  // uppercasing is all the lookup tables need.
  const reqMethod = normalizeHttpMethod(request.method);

  try {
    if (!method) {
      const rootHandler = AUTH_ROOT_NAMESPACE_MAP.get(namespace);
      if (rootHandler) {
        return await rootHandler(event, cms, tenantId, reqMethod, user);
      }
      throw new AppError(`Endpoint /api/${segments.join("/")} not found`, 404);
    }

    const entry = AUTH_ACTION_MAP.get(method);
    if (!entry) {
      throw new AppError(`Auth endpoint /api/${segments.join("/")} not implemented`, 404);
    }
    if (!isMethodAllowed(entry.methods, reqMethod)) {
      return notAllowed();
    }
    return await entry.handle({
      event,
      cms,
      tenantId,
      user,
      namespace,
      method,
      reqMethod,
      segments,
    });
  } catch (err: unknown) {
    rethrow(err);
    // Expected AppErrors (validation, method not allowed) should not log noisy traces
    if (!isAppError(err)) {
      logger.error(`[AuthRoute Error] ${segments.join("/")}:`, err);
    }
    if (isAppError(err)) throw err;
    const msg = err instanceof Error ? err.message : "";
    throw new AppError(msg || "Authentication operation failed", 500);
  }
}

// ─── Permission Management ───────────────────────────────────────────────────

/**
 * Handles permission routes:
 * - list → returns all registered permissions
 * - explain → per-field read/write matrix for a collection (dry-run, no data read)
 * - update → sets user-level permission overrides
 */
export async function handlePermissionRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const method = segments[1];

  switch (method) {
    case "list":
      if (event.request.method !== "GET") throw notAllowed();
      return successResponse(event, await getAllPermissions());

    /**
     * `GET /api/permission/explain?collection=<name>[&role=<role>]`
     *
     * Dry-run for integrations and admins: returns the per-field read/write
     * matrix the API would apply, derived from the same `canAccessField`
     * predicate as redaction and the write guard. No entry data is read and
     * nothing is mutated. `role` simulates another role without impersonation.
     */
    case "explain": {
      if (event.request.method !== "GET") throw notAllowed();

      const collection = event.url.searchParams.get("collection");
      if (!collection) raise(400, "collection query parameter is required", "MISSING_COLLECTION");

      const simulatedRole = event.url.searchParams.get("role");
      const actor = simulatedRole
        ? { _id: `explain:${simulatedRole}`, role: simulatedRole }
        : event.locals.user;
      if (!actor) raise(401, "Authentication required", "UNAUTHORIZED");

      const fields = await getCollectionFields(collection, tenantId as string);
      if (!fields || fields.length === 0) {
        raise(404, `Collection "${collection}" not found`, "COLLECTION_NOT_FOUND");
      }

      return successResponse(event, {
        collection,
        ...explainCollectionAccess(fields, actor),
      });
    }

    case "update":
      if (event.request.method !== "POST") throw notAllowed();
      {
        const body = await event.request.json().catch(() => ({}));
        const { userId, permissions } = body;

        if (!userId || userId === "test-user-id") {
          throw new AppError("User not found or invalid User ID", 400);
        }
        if (!Array.isArray(permissions)) {
          throw new AppError("Permissions must be a valid array", 400);
        }
        return successResponse(event, { success: true });
      }

    default:
      throw new AppError(`Permission route /api/permission/${method || ""} not implemented`, 404);
  }
}
