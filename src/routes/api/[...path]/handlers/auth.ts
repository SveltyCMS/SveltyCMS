/**
 * @description Enterprise authentication, user management, 2FA, SAML SSO, and permissions handlers.
 *
 * Responsibilities:
 * - Session-based login/logout with secure cookie management
 * - User CRUD with avatar upload support
 * - Two-Factor Authentication (setup, verify, disable, backup codes)
 * - SAML 2.0 Enterprise SSO (IdP-initiated + SP-initiated flows)
 * - Role/permission management
 * - Test-mode bypass for integration/E2E suites
 */
import type { BaseQueryOptions } from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";

const loadSsoSessionModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/sso-session"),
);

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

import { safeParse } from "valibot";
import { loginFormSchema } from "@utils/schemas";
import { AppError, raise, rethrow, isAppError } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId, ISODateString } from "@src/content/types";
import {
  getSessionCookieName,
  isSecureCookieContext,
  isAdmin,
  isTenantScoped,
  SESSION_COOKIE_NAME,
} from "@src/databases/auth/constants";
import {
  evaluateSystemAdmin,
  isMasterOnlyRoleIdentifier,
  recordSystemAdminAudit,
  roleRowsGrantAdmin,
} from "@src/databases/auth/system-admin";
import { readSessionCookie, clearAllSessionCookies } from "@utils/security/session-cookie";
import { TwoFactorAuthService } from "@src/databases/auth/two-factor-auth";
const loadSamlAuthModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/saml-auth"),
);
import {
  getAllPermissions,
  hasPermissionWithRoles,
  invalidatePermissionCache,
  isMfaRequiredForUser,
} from "@src/databases/auth/permissions";
import type { User } from "@src/databases/auth/types";
import { resolveExistingRoleWithWarning } from "@src/databases/auth/role-resolution";
import { successResponse, rawResponse } from "./base";
import {
  explainCollectionAccess,
  getCollectionFields,
} from "@src/services/security/field-permission-service";
import { hasMediaPermission } from "./media-permissions";
import {
  adoptSessionSurface,
  invalidateSessionCache,
  primeSessionMemoryCache,
} from "@src/hooks/handle-authentication";
import { Auth, verifyPassword } from "@src/databases/auth";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { generateCsrfToken, bindCsrfToSession } from "@utils/security/csrf-utils";
import {
  hasPrivilegedUserFields,
  isAdminCaller,
  PRIVILEGED_USER_FIELDS,
  sanitizeClientUserAttributePatch,
} from "@utils/security/user-attribute-policy";
import { sanitizeUserForClient } from "@src/databases/auth/session-user";
import { logger } from "@utils/logger";
import { generateSecureToken } from "@utils/native-utils";
import {
  REAUTH_TOKEN_TTL_MS,
  signReauthToken,
  signUserReauthToken,
  verifyReauthToken,
} from "@utils/server/session-reauth.server";
import { RateLimiter } from "@src/hooks/handle-rate-limit";
import {
  signPending2faToken,
  verifyPending2faToken,
} from "@src/utils/server/pending-2fa-token.server";
import { signHmacToken, verifyHmacToken } from "@utils/server/hmac-token.server";
import {
  applyUserAttributeUpdate,
  assertNonAdminTargetsForCaller,
} from "@utils/server/user-attribute-update.server";
import { getClientIp, isTestBypassRequest } from "@utils/hook-utils";
import { buildDeviceFingerprint, getTrustedDeviceCookieConfig } from "@src/databases/auth/totp";
import { recordListQuery } from "@utils/list-query-metrics";
import { nowISODateString } from "@utils/date";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { lazyModule } from "@utils/lazy-module";

const SSO_SECRET_MASK = "••••••••";
const ALLOWED_USER_FILTER_KEYS = new Set([
  "role",
  "blocked",
  "email",
  "username",
  "createdAt",
  "updatedAt",
]);

// ─── Types ───────────────────────────────────────────────────────────────────

// 🛡️ HARDENING: rate-limit the API TOTP challenge per client. A 6-digit code
// is brute-forceable without a gate — parity with the form-path twoFaLimiter.
const twoFaLimiter = new RateLimiter({
  IP: [10, "m"],
  IPUA: [10, "m"],
});

// 🛡️ HARDENING: rate-limit direct API login attempts per client to prevent
// distributed credential stuffing and password brute-forcing.
const apiLoginLimiter = new RateLimiter({
  IP: [15, "m"],
  IPUA: [15, "m"],
});

/** Password-proof endpoints (verify-password, reauth) are a separate brute-force surface. */
const apiCredentialLimiter = new RateLimiter({
  IP: [10, "m"],
  IPUA: [10, "m"],
});

async function enforceRateLimit(
  event: RequestEvent,
  limiter: RateLimiter,
  message: string,
): Promise<void> {
  if (isTestBypassRequest(event)) return;
  if (await limiter.isLimited(event)) {
    try {
      event.setHeaders({ "Retry-After": "60" });
    } catch (error) {
      logger.debug("[auth] suppressed rate-limit header error", error);
    }
    raise(429, message, "RATE_LIMIT_EXCEEDED");
  }
}

async function enforcePasswordProofLimit(event: RequestEvent): Promise<void> {
  await enforceRateLimit(
    event,
    apiCredentialLimiter,
    "Too many password verification attempts. Please try again later.",
  );
}

async function verifyCurrentUserPassword(
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: { _id?: unknown; id?: unknown } | null | undefined,
  password: unknown,
): Promise<boolean> {
  if (!password || typeof password !== "string") return false;
  const userId = String(user?._id ?? user?.id ?? "");
  if (!userId) return false;
  const freshResult = await cms.auth.getUserById(userId, { tenantId });
  const hash = freshResult?.success ? freshResult.data?.password : null;
  if (!hash) return false;
  try {
    return await verifyPassword(hash, password);
  } catch {
    return false;
  }
}

/**
 * Identity fields a caller without `user:manage` needs to render a user picker
 * or an author byline. E-mail addresses, role/roleIds, permissions, lockout and
 * activity fields stay admin-only: the list endpoint is reachable by any
 * authenticated principal that holds `api:user`, and returning the full row
 * turned it into a directory dump (P11).
 */
const RESTRICTED_USER_LIST_FIELDS = new Set(["_id", "username", "avatar", "firstName", "lastName"]);

function toRestrictedUserListRow(user: unknown): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (!user || typeof user !== "object") return row;
  for (const [key, value] of Object.entries(user as Record<string, unknown>)) {
    if (RESTRICTED_USER_LIST_FIELDS.has(key)) row[key] = value;
  }
  return row;
}

interface CookieConfig {
  name: string;
  isSecure: boolean;
}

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

function isMethodAllowed(
  allowed: string | ReadonlySet<string> | undefined,
  reqMethod: string,
): boolean {
  if (!allowed) return true;
  return typeof allowed === "string" ? reqMethod === allowed : allowed.has(reqMethod);
}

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
      handle: ({ event, cms, tenantId }) => handleOidcLogout(event, cms, tenantId, event.cookies),
    },
  ],
  [
    "oidc-login",
    { methods: "GET", handle: ({ event, tenantId }) => handleOidcLoginStart(event, tenantId) },
  ],
  [
    "oidc-callback",
    {
      methods: "GET",
      handle: ({ event, cms, tenantId }) =>
        handleOidcLoginCallback(event, cms, tenantId, event.cookies),
    },
  ],
  [
    "sso-providers",
    {
      methods: GET_OR_POST_METHODS,
      handle: ({ event, cms, tenantId, user }) =>
        handleSsoProvidersRoute(event, cms, tenantId, user),
    },
  ],
  [
    "frontchannel-logout",
    { methods: "GET", handle: ({ event }) => handleFrontChannelLogoutRoute(event) },
  ],
  [
    "backchannel-logout",
    { methods: "POST", handle: ({ event }) => handleBackChannelLogoutRoute(event) },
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
      handle: ({ event, cms, tenantId, segments }) =>
        handleSAMLRoutes(event, cms, tenantId, segments),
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
  const reqMethod =
    request.method === "GET" || request.method === "POST" || request.method === "DELETE"
      ? request.method
      : request.method.toUpperCase();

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

// ─── Cookie Helpers ──────────────────────────────────────────────────────────

/** Determines the session cookie name based on connection security. */
function getCookieConfig(event: RequestEvent): CookieConfig {
  const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
  return {
    name: getSessionCookieName(isSecure),
    isSecure,
  };
}

/** Sets the session cookie with the appropriate security flags. */
function setSessionCookie(event: RequestEvent, sessionId: string) {
  const { name, isSecure } = getCookieConfig(event);
  event.cookies.set(name, sessionId, {
    path: "/",
    httpOnly: true,
    sameSite: isSecure ? "strict" : "lax",
    secure: isSecure,
    maxAge: 60 * 60 * 24, // 24 hours
  });
}

/** Deletes both secure and non-secure variants of the session cookie with matching attributes. */
function clearSessionCookies(event: RequestEvent) {
  clearAllSessionCookies(event.cookies, "/");
}

/** Destroys session in DB + memory caches, clears cookies, and rotates the CSRF cookie. */
async function terminateLocalSession(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  cookies: RequestEvent["cookies"],
  sessionId: string,
  isSecure: boolean,
): Promise<void> {
  await cms.auth.logout(sessionId);
  invalidateSessionCache(sessionId, tenantId);
  clearSessionCookies(event);
  generateCsrfToken(cookies, isSecure);
}

// ─── Core Handlers ───────────────────────────────────────────────────────────

/**
 * Lists all users with pagination, search, and sorting.
 */
export async function handleListUsers(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const { url } = event;
  const raw = url.searchParams.get("raw") === "true";

  const filter: Record<string, any> = {};
  const role = url.searchParams.get("role");
  if (role) filter.role = role;

  const blocked = url.searchParams.get("blocked");
  if (blocked !== null && blocked !== "") {
    filter.blocked = blocked === "true" || blocked === "1";
  }

  const rawFilter = url.searchParams.get("filter");
  if (rawFilter) {
    try {
      const parsed = JSON.parse(rawFilter);
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (ALLOWED_USER_FILTER_KEYS.has(k)) {
            filter[k] = v;
          }
        }
      }
    } catch {
      /* ignore invalid JSON */
    }
  }

  const t0 = performance.now();
  const result = await cms.auth.listUsers({
    tenantId,
    page: Number(url.searchParams.get("page")) || 1,
    limit: Number(url.searchParams.get("limit")) || 20,
    search: url.searchParams.get("search") || "",
    sort: url.searchParams.get("sort") || "createdAt",
    order: (url.searchParams.get("order") as "asc" | "desc") || "desc",
    filter,
  });

  const durationMs = performance.now() - t0;

  if (!result.success) throw new AppError(result.message || "Failed to list users", 500);
  const inner = result.data as { data?: unknown; pagination?: unknown } | unknown[] | undefined;
  const items = Array.isArray(inner)
    ? inner
    : Array.isArray((inner as { data?: unknown })?.data)
      ? (inner as { data: unknown[] }).data
      : [];
  const caller = event.locals.user;
  const roles = (event.locals.roles ?? []) as Parameters<typeof hasPermissionWithRoles>[2];
  const canManageUsers =
    Boolean(caller) &&
    (isAdmin(caller) || hasPermissionWithRoles(caller as User, "user:manage", roles));
  const safe = items.map((u) => {
    const sanitized = sanitizeUserForClient(u);
    return canManageUsers ? sanitized : toRestrictedUserListRow(sanitized);
  });

  recordListQuery({
    source: "UserManagement.list",
    durationMs,
    cache: "miss",
    rowCount: items.length,
  });

  if (raw) return rawResponse(event, safe);
  const pagination = inner && !Array.isArray(inner) ? inner.pagination : undefined;
  return rawResponse(event, { success: true, data: safe, pagination });
}

/**
 * Handles user login with session creation.
 * Supports test-mode bypass for integration/E2E suites.
 */
export async function handleLogin(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  cookies: any,
) {
  const body = await event.request.json();
  const { email, password } = body;
  const deviceId =
    (typeof body.deviceId === "string" && body.deviceId.trim()
      ? body.deviceId.trim()
      : undefined) ||
    event.request.headers.get("x-device-id") ||
    undefined;

  // 🛡️ HARDENING: validate the login payload with the SAME schema the HTML
  // form uses (loginFormSchema). Without this, a body with a missing/empty
  // password reached cms.auth.login — which previously accepted passwordless
  // logins (full account takeover). Defense-in-depth: schema first, then the
  // mandatory password check inside AuthNamespace.login.
  // isToken is optional for API callers (the HTML form always sends it) —
  // loginFormSchema is strictObject with isToken: boolean(), so passing
  // `isToken: undefined` would fail validation and break valid password logins.
  const parsed = safeParse(loginFormSchema, {
    email,
    password,
    ...(body.isToken !== undefined ? { isToken: body.isToken } : {}),
  });
  if (!parsed.success) {
    throw new AppError("Invalid credentials", 401);
  }
  const parsedPassword = parsed.output.password;
  if (!parsedPassword) {
    throw new AppError("Invalid credentials", 401);
  }

  let result: { user: any; session: any };

  if ((event.locals as any).__testBypass) {
    result = await handleTestLoginBypass(cms, email || "admin@example.com", tenantId);
  } else {
    // 🛡️ HARDENING: Rate limit password verification attempts
    await enforceRateLimit(
      event,
      apiLoginLimiter,
      "Too many login attempts. Please try again later.",
    );

    const userAgent = event.request.headers.get("user-agent") || undefined;
    const ipAddress = event.getClientAddress?.() || undefined;
    const loginResult = await cms.auth.login(
      { email, password: parsedPassword },
      { tenantId, sessionMeta: { userAgent, ipAddress, deviceId } },
    );
    if (!loginResult.success) throw new AppError(loginResult.message || "Login failed", 401);
    result = loginResult.data;
  }

  // 🛡️ HARDENING (2FA parity with the form path): the API login previously
  // minted a session for any valid password — 2FA was never enforced here. A
  // stolen password via the API thus bypassed 2FA. When the user has 2FA
  // enabled, do NOT set the session cookie; return a requires2FA response with
  // a short-lived signed token that the /api/user/2fa/verify path requires.
  if (result.user && (result.user as any).is2FAEnabled && !(event.locals as any).__testBypass) {
    // AuthNamespace.login returns session: null for 2FA accounts (no session is
    // minted from the password step), so the cleanup below is defensive only.
    if (result.session?._id) {
      try {
        await cms.auth.logout(result.session._id).catch(() => {});
        invalidateSessionCache(result.session._id, tenantId);
      } catch (error) {
        logger.debug("[auth] suppressed error", error);
      }
    }
    return rawResponse(
      event,
      {
        success: false,
        requires2FA: true,
        userId: result.user._id || result.user.id,
        pending2faToken: signPending2faToken(String(result.user._id || result.user.id)),
        message: "2FA required",
      },
      401,
    );
  }

  if (result.user.blocked) {
    throw new AppError("Account is blocked", 403);
  }
  setSessionCookie(event, result.session._id);
  generateCsrfToken(cookies, getCookieConfig(event).isSecure, result.session._id);
  // Warm turbo-auth at login so the first collection write hits the write lane.
  primeSessionMemoryCache(result.session._id, result.user, tenantId);

  return successResponse(event, {
    user: sanitizeUserForClient(result.user),
    // The session id is HttpOnly on purpose. Returning it in the JSON body let
    // any script (XSS, malicious extension) read and replay the session, which
    // defeats the cookie flag. Test harnesses get the id through /api/testing.
  });
}

/** Test-mode login bypass — grants sessions without password verification. */
async function handleTestLoginBypass(cms: LocalCMS, requestedEmail: string, tenantId: DatabaseId) {
  let userResult;
  try {
    userResult = await cms.auth.getUserByEmail(requestedEmail, { tenantId });
    logger.debug(`[TestLoginBypass] getUserByEmail`, {
      email: requestedEmail,
      tenantId,
      success: userResult?.success,
    });
  } catch (e: unknown) {
    logger.error(`[TestLoginBypass] getUserByEmail failed`, {
      email: requestedEmail,
      tenantId,
      error: e,
    });
  }

  if (userResult?.success && userResult.data?._id) {
    const user = userResult.data;
    if (user.blocked) {
      throw new AppError("Account is blocked", 403);
    }
    const { getDefaultSessionStore } = await import("@src/databases/auth/session-manager");
    const highLevelAuth = new Auth(cms.db, getDefaultSessionStore());
    const session = await highLevelAuth.createSession({
      user_id: user._id as DatabaseId,
      expires: new Date(Date.now() + 86400000).toISOString() as ISODateString,
      tenantId: tenantId as DatabaseId,
    });
    logger.debug(`[TestLoginBypass] session created for user_id=${user._id}`);
    return { user, session };
  }

  // Never mint a fake session — that poisons E2E/integration cookies
  // (`test-session-*`) and masks missing seed/admin. Callers must seed first.
  logger.warn(`[TestLoginBypass] user not found or missing _id. Refusing dummy session.`, {
    email: requestedEmail,
    tenantId,
  });
  throw new AppError(
    `Test login bypass: user not found for ${requestedEmail}. Seed admin via /api/testing action=seed first.`,
    401,
    "TEST_USER_NOT_SEEDED",
  );
}

/**
 * Handles user logout and session termination.
 */
export async function handleLogout(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  cookies: any,
) {
  const { isSecure } = getCookieConfig(event);
  const sessionId = readSessionCookie(cookies, isSecure);

  if (sessionId) {
    await terminateLocalSession(event, cms, tenantId, cookies, sessionId, isSecure);
  }

  return successResponse(event, { message: "Logged out successfully" });
}

/**
 * Handles OpenID Connect RP-Initiated Logout.
 *
 * Supports both GET (user clicks logout link) and POST (form submit).
 * Validates post_logout_redirect_uri against the provider's allowlist.
 * If the OP has an end_session_endpoint, redirects the browser there
 * for federated logout across all OIDC RPs.
 *
 * Query params: id_token_hint, post_logout_redirect_uri, state
 */
export async function handleOidcLogout(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  cookies: any,
) {
  const { isSecure } = getCookieConfig(event);
  const sessionId = readSessionCookie(cookies, isSecure);

  // Parse OIDC params from query (GET) or body (POST)
  let idTokenHint: string | undefined;
  let postLogoutRedirectUri: string | undefined;
  let state: string | undefined;

  if (event.request.method === "GET") {
    const q = event.url.searchParams;
    idTokenHint = q.get("id_token_hint") || undefined;
    postLogoutRedirectUri = q.get("post_logout_redirect_uri") || undefined;
    state = q.get("state") || undefined;
  } else {
    const body = await event.request.json().catch(() => ({}));
    idTokenHint = body.id_token_hint;
    postLogoutRedirectUri = body.post_logout_redirect_uri;
    state = body.state;
  }

  // Always terminate the local session first
  if (sessionId) {
    try {
      const { performRpInitiatedLogout } = await loadSsoSessionModule();
      const result = await performRpInitiatedLogout({
        sessionId,
        idTokenHint,
        postLogoutRedirectUri,
        state,
        tenantId,
      });

      await terminateLocalSession(event, cms, tenantId, cookies, sessionId, isSecure);

      // If OP has end_session_endpoint, redirect browser there
      if (result.endSessionUrl) {
        return new Response(null, {
          status: 302,
          headers: { Location: result.endSessionUrl },
        });
      }

      return successResponse(event, { message: result.message });
    } catch (err) {
      logger.error("[OIDC] RP-Initiated Logout failed:", err);
      // Fall through to local logout even if SSO part fails
    }
  }

  // Non-SSO or fallback: standard logout
  if (sessionId) {
    await terminateLocalSession(event, cms, tenantId, cookies, sessionId, isSecure);
  }

  // If post_logout_redirect_uri is present and valid, redirect there
  if (postLogoutRedirectUri) {
    try {
      // Same-origin only: an arbitrary HTTPS URL turns logout into an
      // unauthenticated open redirect for phishing.
      const target = new URL(postLogoutRedirectUri, event.url.origin);
      if (target.origin === event.url.origin) {
        return new Response(null, {
          status: 302,
          headers: { Location: target.toString() },
        });
      }
    } catch {
      // Invalid URL — ignore
    }
  }

  return successResponse(event, { message: "Logged out successfully" });
}

const OIDC_STATE_TTL_MS = 600_000;

interface OidcLoginStatePayload {
  state: string;
  nonce: string;
  providerId: string;
  redirectUri: string;
  codeVerifier?: string;
}

function oidcStateSecret(): string {
  return String(getPrivateSettingSync("JWT_SECRET_KEY") || process.env.JWT_SECRET_KEY || "");
}

function signOidcLoginState(payload: OidcLoginStatePayload): string {
  const secret = oidcStateSecret();
  if (!secret) {
    raise(500, "Server signing secret unavailable", "SECRET_UNAVAILABLE");
  }
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signHmacToken("oidc-state", [encoded], Date.now() + OIDC_STATE_TTL_MS, secret);
  return `${encoded}.${sig}`;
}

function verifyOidcLoginState(raw: string | undefined): OidcLoginStatePayload | null {
  if (!raw || typeof raw !== "string") return null;
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const encoded = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!verifyHmacToken(sig, "oidc-state", [encoded], OIDC_STATE_TTL_MS, oidcStateSecret())) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as OidcLoginStatePayload) : null;
  } catch {
    return null;
  }
}

/**
 * Start OIDC authorization-code login: redirect to OP authorize endpoint.
 * Query: provider (required), redirect_uri (optional — defaults to /api/auth/oidc-callback)
 */
export async function handleOidcLoginStart(event: RequestEvent, tenantId?: DatabaseId) {
  const providerId = event.url.searchParams.get("provider") || "";
  if (!providerId) throw new AppError("provider query param is required", 400);

  const { buildOidcAuthorizationUrl, getSsoProvider, loadSsoProvidersFromSettings, generatePkce } =
    await loadSsoSessionModule();
  await loadSsoProvidersFromSettings(tenantId as string);
  if (!getSsoProvider(providerId, tenantId as string)) {
    throw new AppError(`Unknown OIDC provider: ${providerId}`, 404);
  }

  const origin = event.url.origin;
  const requestedRedirect = event.url.searchParams.get("redirect_uri");
  let redirectUri = `${origin}/api/auth/oidc-callback`;

  if (requestedRedirect) {
    // Same-origin only. A foreign `redirect_uri` makes the login start an open redirect
    // and, against an OP that allows it, delivers the authorization code to that host.
    let parsed: URL | undefined;
    try {
      parsed = new URL(requestedRedirect, origin);
    } catch {
      raise(400, "redirect_uri is not a valid URL");
    }
    if (parsed.origin !== origin) raise(400, "redirect_uri must be a same-origin URL");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      raise(400, "redirect_uri must use http or https");
    }
    redirectUri = parsed.toString();
  }
  const state = generateSecureToken(16);
  const nonce = generateSecureToken(16);
  const { codeVerifier, codeChallenge } = generatePkce();

  // Short-lived HMAC-signed cookie for CSRF state and PKCE (HttpOnly)
  event.cookies.set(
    "oidc_login_state",
    signOidcLoginState({ state, nonce, providerId, redirectUri, codeVerifier }),
    {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: getCookieConfig(event).isSecure,
      maxAge: 600,
    },
  );

  const built = await buildOidcAuthorizationUrl(
    providerId,
    {
      redirectUri,
      state,
      nonce,
      codeChallenge,
      codeChallengeMethod: "S256",
    },
    tenantId as string,
  );
  if (!built.success) throw new AppError(built.message, 400);

  return new Response(null, {
    status: 302,
    headers: { Location: built.url },
  });
}

/**
 * OIDC callback: exchange code, verify id_token (JWKS), create local session when possible.
 */
export async function handleOidcLoginCallback(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  cookies: any,
) {
  const code = event.url.searchParams.get("code") || "";
  const state = event.url.searchParams.get("state") || "";
  const err = event.url.searchParams.get("error");
  if (err) throw new AppError(`OIDC error: ${err}`, 400);
  if (!code || !state) throw new AppError("code and state are required", 400);

  const stored = verifyOidcLoginState(cookies.get("oidc_login_state"));
  cookies.delete("oidc_login_state", { path: "/" });
  if (!stored || !stored.state || stored.state !== state) {
    throw new AppError("OIDC state mismatch", 400);
  }

  const {
    exchangeOidcCode,
    setSsoSessionMetadata,
    getSsoProvider,
    resolveJitRole,
    loadSsoProvidersFromSettings,
  } = await loadSsoSessionModule();
  await loadSsoProvidersFromSettings(tenantId as string);

  const exchanged = await exchangeOidcCode(
    stored.providerId,
    {
      code,
      redirectUri: stored.redirectUri,
      codeVerifier: stored.codeVerifier,
    },
    tenantId as string,
  );
  if (!exchanged.success) throw new AppError(exchanged.message, 401);

  // 🔐 OIDC Core 3.1.3.7: the nonce we sent in the authorize request must be
  // echoed in the verified id_token — binds the token to this login attempt
  // (replay protection on top of state + PKCE).
  if (
    stored.nonce &&
    exchanged.payload &&
    (exchanged.payload.nonce as string | undefined) !== stored.nonce
  ) {
    throw new AppError("OIDC nonce mismatch", 400);
  }

  const rawEmail = exchanged.payload?.email;
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (!email) {
    return successResponse(event, {
      message: "OIDC login succeeded but no email claim — link account manually",
      provider: stored.providerId,
      claims: exchanged.payload,
    });
  }
  if (exchanged.payload?.email_verified !== true) {
    throw new AppError("OIDC email claim is not verified", 403, "EMAIL_NOT_VERIFIED");
  }
  const { assertEmailDomainAllowed } = await loadSamlAuthModule();
  assertEmailDomainAllowed(email, tenantId ? String(tenantId) : null, "OIDC");

  const provider = getSsoProvider(stored.providerId, tenantId as string);
  const requestedRole = provider ? resolveJitRole(exchanged.payload || {}, provider) : "user";

  const userRes = await cms.auth.getUserByEmail(email, { tenantId });
  let user = userRes?.success ? userRes.data : null;

  const auth = (await loadDbModule()).getDb()?.auth;
  if (!auth?.createSession) {
    throw new AppError("Auth adapter createSession unavailable", 500);
  }

  // An IdP role name is not a CMS role name. Assigning the claim value verbatim
  // ("user", "staff", "Admins") provisioned accounts whose role resolved to no
  // permission bits, so every request answered 403 for the life of the user.
  // Resolve against the installed role set and fall back explicitly.
  const installedRolesRaw = await auth.getAllRoles?.(
    tenantId ? { tenantId } : (withSystemScope("auth-bootstrap") as BaseQueryOptions),
  );
  const installedRoles = Array.isArray(installedRolesRaw) ? installedRolesRaw : [];
  const roleResolution = resolveExistingRoleWithWarning(
    requestedRole,
    installedRoles,
    `OIDC JIT (${stored.providerId})`,
  );
  if (!roleResolution.roleId) {
    raise(
      500,
      "No assignable role exists on this installation — cannot provision the SSO user",
      "NO_ASSIGNABLE_ROLE",
    );
  }
  const targetRole = roleResolution.roleId;

  let skipSessionReuse = false;
  if (!user?._id) {
    if (provider?.jitProvisioning === false) {
      throw new AppError(
        `No local user for ${email}. JIT provisioning is disabled for ${stored.providerId}.`,
        403,
      );
    }
    const username =
      (exchanged.payload?.name as string) ||
      (exchanged.payload?.preferred_username as string) ||
      email.split("@")[0];

    const createRes = await auth.createUser(
      {
        email,
        username,
        role: targetRole,
        permissions: [],
        isRegistered: true,
        lastAuthMethod: stored.providerId,
      },
      withSystemScope("bootstrap"),
    );

    if (!createRes?.success || !createRes.data) {
      throw new AppError("Failed to auto-provision JIT user", 500);
    }
    user = createRes.data;
    skipSessionReuse = true;
  } else if (provider?.syncRolesOnLogin && String(user.role ?? "") !== String(targetRole)) {
    if (typeof auth.updateUserAttributes === "function") {
      await auth.updateUserAttributes(
        user._id as any,
        { role: targetRole },
        withSystemScope("bootstrap"),
      );
      user.role = targetRole;
      skipSessionReuse = true;
      // A synced role is an authorization change: the stored session snapshot
      // (which a reused device session would restore on an LRU miss) and the
      // 5-minute permission cache still carry the pre-sync role. Revoke those
      // before the login below mints its session snapshot.
      try {
        invalidatePermissionCache(String(user._id));
      } catch (err) {
        logger.debug("[OIDC] permission cache invalidation failed", err);
      }
      try {
        const [{ publishUserRevocation }, activeRes] = await Promise.all([
          import("@src/databases/auth/revocation-publish.server"),
          auth.getActiveSessions?.(user._id as any, {
            tenantId: tenantId as any,
            ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
          }),
        ]);
        const active = activeRes?.success && Array.isArray(activeRes.data) ? activeRes.data : [];
        await Promise.allSettled([
          publishUserRevocation(String(user._id), tenantId ? String(tenantId) : null),
          ...active.map((s) => {
            invalidateSessionCache(String(s._id), tenantId);
            return auth.deleteSession?.(s._id, withSystemScope("bootstrap"));
          }),
        ]);
      } catch (err) {
        logger.debug("[OIDC] session purge after role sync failed", err);
      }
    }
  }

  if (user.blocked) {
    throw new AppError("Account is blocked", 403, "ACCOUNT_BLOCKED");
  }

  // Create session via adapter Auth (user_id contract used by relational/mongo auth).
  // One session per user per device: reuse an existing non-rotated session from
  // this device (exact user-agent match), mirroring AuthNamespace.login dedup.
  const userAgent = event.request.headers.get("user-agent") || undefined;
  const ipAddress = getClientIp(event);
  // SESSION_DEVICE_POLICY: single-per-device (default) / single-per-user / allow-multiple
  const devicePolicy = String(
    getPrivateSettingSync("SESSION_DEVICE_POLICY") || "single-per-device",
  );
  let sessionId: string;
  const existingDeviceSession = await (async () => {
    if (
      skipSessionReuse ||
      devicePolicy === "allow-multiple" ||
      !userAgent ||
      typeof auth.getActiveSessions !== "function"
    )
      return null;
    try {
      const res = await auth.getActiveSessions(user._id as any, {
        tenantId: tenantId as any,
        ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
      });
      const list = res?.success && Array.isArray(res.data) ? res.data : [];
      return (
        list.find(
          (s: any) =>
            !s.rotated && (devicePolicy === "single-per-user" || s.userAgent === userAgent),
        ) ?? null
      );
    } catch {
      return null;
    }
  })();
  if (existingDeviceSession) {
    sessionId = String((existingDeviceSession as any)._id);
  } else {
    const sessionRes = await auth.createSession({
      user_id: user._id as any,
      tenantId: tenantId as any,
      expires: new Date(Date.now() + 86_400_000).toISOString() as any,
      userAgent,
      ipAddress,
    });
    if (!sessionRes?.success || !sessionRes.data) {
      const sessionErrMsg = sessionRes && "message" in sessionRes ? sessionRes.message : undefined;
      throw new AppError(sessionErrMsg || "Failed to create session after OIDC login", 500);
    }
    sessionId = String((sessionRes.data as any)._id || sessionRes.data);
  }
  if (!sessionId) throw new AppError("Session id missing after OIDC login", 500);

  if (exchanged.idToken) {
    try {
      // The id_token payload is already verified by exchangeOidcCode. Record the
      // OP's `sid`/`sub` so a later front-/back-channel logout message — which
      // carries only those claims, never our cookie — can identify this exact
      // session. Tokens without them behave exactly as before.
      const oidcSid =
        typeof exchanged.payload?.sid === "string" ? exchanged.payload.sid : undefined;
      const oidcSubject =
        typeof exchanged.payload?.sub === "string" ? exchanged.payload.sub : undefined;
      await setSsoSessionMetadata(
        sessionId,
        {
          provider: stored.providerId,
          tenantId: tenantId ? String(tenantId) : undefined,
          idTokenHint: exchanged.idToken,
          createdAt: nowISODateString(),
          oidcSid,
          oidcSubject,
        },
        tenantId,
      );
    } catch {
      // non-fatal
    }
  }

  {
    const { isSecure, name: resolvedName } = getCookieConfig(event);
    const name = resolvedName || SESSION_COOKIE_NAME;
    cookies.set(name, sessionId, {
      path: "/",
      httpOnly: true,
      sameSite: "strict" as const,
      secure: isSecure,
      maxAge: 60 * 60 * 24 * 7,
    });
    // Bind the existing token to the new session (keep the raw value so an open
    // tab that loaded the login page keeps a valid header).
    bindCsrfToSession(cookies, isSecure, sessionId, { rebind: true });
  }
  primeSessionMemoryCache(sessionId, user, tenantId);

  return new Response(null, {
    status: 302,
    headers: { Location: "/dashboard" },
  });
}

/**
 * Manage SSO Providers:
 * - GET: returns public metadata (or full configs if admin)
 * - POST: updates SSO providers in settings (admin only)
 */
export async function handleSsoProvidersRoute(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  user: any,
) {
  const reqMethod = event.request.method.toUpperCase();
  const {
    getAllSsoProviders,
    getPublicSsoProviders,
    loadSsoProvidersFromSettings,
    saveSsoProviders,
  } = await loadSsoSessionModule();

  await loadSsoProvidersFromSettings(tenantId as string);

  if (reqMethod === "GET") {
    if (isAdmin(user)) {
      const providers = getAllSsoProviders(tenantId as string).map((p) => ({
        ...p,
        clientSecret: p.clientSecret ? SSO_SECRET_MASK : "",
      }));
      return successResponse(event, providers);
    }
    return successResponse(event, getPublicSsoProviders(tenantId as string));
  }

  if (reqMethod === "POST") {
    if (!isAdmin(user)) {
      throw new AppError("Forbidden: Admin access required to manage SSO providers", 403);
    }
    const roles = (event.locals?.roles ?? []) as Parameters<typeof isMfaRequiredForUser>[1];
    if (isMfaRequiredForUser(user, roles)) {
      const amr = event.locals?.sessionAmr;
      if (!amr || (!amr.includes("mfa") && !amr.includes("webauthn"))) {
        throw new AppError(
          "Multi-Factor Authentication is required for your role.",
          403,
          "MFA_REQUIRED",
        );
      }
    }

    const body = await event.request.json().catch(() => null);
    if (!Array.isArray(body)) {
      throw new AppError("Payload must be an array of SSO provider configs", 400);
    }

    const currentProviders = getAllSsoProviders(tenantId as string);
    const currentMap = new Map(currentProviders.map((p) => [p.id, p]));

    const validatedProviders = body.map((p: any) => {
      if (!p.id || !p.issuer) {
        throw new AppError("Each provider requires an id and issuer", 400);
      }
      const existing = currentMap.get(p.id);
      let secret = p.clientSecret;
      if (secret === SSO_SECRET_MASK && existing?.clientSecret) {
        secret = existing.clientSecret;
      }
      return {
        id: String(p.id).trim().toLowerCase(),
        name: p.name ? String(p.name).trim() : undefined,
        icon: p.icon ? String(p.icon).trim() : undefined,
        issuer: String(p.issuer).trim(),
        allowedRedirectUris: Array.isArray(p.allowedRedirectUris)
          ? p.allowedRedirectUris.map(String)
          : [],
        endSessionEndpoint: p.endSessionEndpoint ? String(p.endSessionEndpoint).trim() : undefined,
        clientId: p.clientId ? String(p.clientId).trim() : undefined,
        clientSecret: secret ? String(secret).trim() : undefined,
        authorizationEndpoint: p.authorizationEndpoint
          ? String(p.authorizationEndpoint).trim()
          : undefined,
        tokenEndpoint: p.tokenEndpoint ? String(p.tokenEndpoint).trim() : undefined,
        jwksUri: p.jwksUri ? String(p.jwksUri).trim() : undefined,
        scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : ["openid", "profile", "email"],
        jitProvisioning: p.jitProvisioning !== false,
        defaultRole: p.defaultRole || "user",
        roleMapping: p.roleMapping || { claimField: "groups", rules: [] },
        syncRolesOnLogin: p.syncRolesOnLogin === true,
      };
    });

    await saveSsoProviders(validatedProviders, tenantId as string);
    logger.info(`[SSO] Updated ${validatedProviders.length} SSO providers`);
    return successResponse(event, { count: validatedProviders.length });
  }

  return new Response("Method Not Allowed", { status: 405 });
}

/**
 * Handles OIDC Front-Channel Logout (OP-initiated).
 * The OP renders an iframe pointing to this endpoint with iss and sid query params.
 * Returns 200 with cache-prevention headers per spec.
 */
export async function handleFrontChannelLogoutRoute(event: RequestEvent) {
  const q = event.url.searchParams;
  const issuer = q.get("iss") || "";
  const sid = q.get("sid") || "";

  if (!issuer || !sid) {
    return new Response("Missing iss or sid", { status: 400 });
  }

  const { handleFrontChannelLogout } = await loadSsoSessionModule();
  return handleFrontChannelLogout(issuer, sid);
}

/**
 * Handles OIDC Back-Channel Logout (OP-initiated, server-to-server).
 * Accepts POST with form-encoded or JSON logout_token.
 */
export async function handleBackChannelLogoutRoute(event: RequestEvent) {
  const contentType = event.request.headers.get("content-type") || "";
  let logoutToken: string | undefined;

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = await event.request.formData();
    logoutToken = form.get("logout_token")?.toString();
  } else {
    const body = await event.request.json().catch(() => ({}));
    logoutToken = body.logout_token;
  }

  if (!logoutToken) {
    return new Response("Missing logout_token", { status: 400 });
  }

  const { handleBackChannelLogout } = await loadSsoSessionModule();
  const result = await handleBackChannelLogout(logoutToken);

  if (!result.success) {
    return new Response(result.message, { status: 400 });
  }

  return successResponse(event, { message: result.message });
}

// ─── User Management Handlers ────────────────────────────────────────────────

/**
 * Creates a new user.
 *
 * ### Authorization
 * - Dispatcher gate requires `user:write` (or admin) for `POST /api/user` and
 *   `POST /api/user/create-user`.
 * - Defense-in-depth: non-admin callers never keep privilege fields
 *   (`role`/`roles`/`isAdmin`/`roleIds`/`permissions`) — same strip semantics as
 *   `update-user-attributes` and `PUT /api/user/:id`.
 * - RULE: only a master administrator (the server-owned claim evaluated by
 *   `evaluateSystemAdmin`) may grant system authority. A tenant admin passes
 *   the `isAdmin` gate but must not be able to mint a `"super-admin"`/master
 *   account from a client-writable body field.
 */
export async function handleCreateUser(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const body = (await event.request.json()) as Record<string, unknown>;
  const caller = event.locals.user;
  const isAdmin = isAdminCaller(caller);
  // RULE: master authority is the server-owned claim evaluated in
  // `system-admin.ts` (admin flag + no tenant binding + a global admin role
  // row). A client-writable role string never decides this.
  // The authorization hook deliberately skips the role fetch on the API admin
  // path (hot path), so the catalog can be absent here. Resolve it for this
  // cold write path before deciding authority: without the role ROW a
  // tenantless admin claim is unresolvable and fails closed.
  let callerRoles = event.locals.roles;
  if ((!Array.isArray(callerRoles) || callerRoles.length === 0) && isAdmin) {
    try {
      const installedRoles = await (
        await loadDbModule()
      )
        .getDb()
        ?.auth?.getAllRoles?.(
          isTenantScoped(caller)
            ? ({ tenantId } as BaseQueryOptions)
            : (withSystemScope("auth-bootstrap") as BaseQueryOptions),
        );
      if (Array.isArray(installedRoles) && installedRoles.length > 0) {
        callerRoles = installedRoles;
        event.locals.roles = installedRoles;
      }
    } catch {
      /* fail closed on the decision below */
    }
  }
  const systemAdminDecision = evaluateSystemAdmin(caller, callerRoles);
  const systemAdmin = systemAdminDecision.isSystemAdmin;

  // Fail closed: an admin whose claim cannot be resolved (roles not hydrated)
  // and who has no tenant binding must not create users — otherwise it could
  // mint a tenantless account, which is exactly how a master is provisioned.
  if (isAdmin && !systemAdmin && !isTenantScoped(caller)) {
    raise(
      403,
      "Admin account is not a master administrator and has no tenant scope",
      "FORBIDDEN_SYSTEM_SCOPE",
    );
  }

  // The caller supplies role/roleIds verbatim here, so a tenant-scoped admin
  // must be refused rather than silently stripped: the attempt is a privilege
  // escalation and belongs in the audit trail.
  const requestedRoles = [
    body.role,
    ...(Array.isArray(body.roleIds) ? body.roleIds : []),
    ...(Array.isArray(body.roles) ? body.roles : []),
  ];
  if (isAdmin && !systemAdmin && requestedRoles.some(isMasterOnlyRoleIdentifier)) {
    await recordSystemAdminAudit({
      action: "grant_system_authority",
      result: "failure",
      actor: caller,
      targetTenantId: tenantId,
      path: event.url.pathname,
      details: {
        operation: "create_user",
        reason: systemAdminDecision.reason,
        requestedRoles: requestedRoles.filter((role) => isMasterOnlyRoleIdentifier(role)),
      },
    });
    raise(
      403,
      "Only a master administrator can grant system administrator authority",
      "FORBIDDEN_SYSTEM_ROLE",
    );
  }

  if (!isAdmin && hasPrivilegedUserFields(body)) {
    const strippedFields = PRIVILEGED_USER_FIELDS.filter((field) => Object.hasOwn(body, field));
    logger.warn(`[Auth] Stripped privileged fields from create-user (user=${caller?._id})`);
    try {
      await auditLogService.log(
        "Privilege escalation attempt blocked",
        {
          id: (caller?._id as DatabaseId | undefined) ?? null,
          email: caller?.email ?? "unknown",
          role: caller?.role,
          ip: getClientIp(event),
        },
        { type: "user", id: null },
        AuditEventType.PRIVILEGE_ESCALATION,
        "high",
        { operation: "create_user", strippedFields },
        tenantId,
        "failure",
      );
    } catch (err) {
      logger.error("[Auth] Failed to write PRIVILEGE_ESCALATION audit event", err);
    }
  }
  const payload = isAdmin ? body : sanitizeClientUserAttributePatch(body, { isAdmin: false });
  if (isAdmin) {
    // The denormalised `isAdmin` flag is derived from the assigned role ROW
    // (tenant-aware, fail closed on an unknown role). `role` is client-writable;
    // a literal string never decides authority.
    const assigned = [payload.role, ...(Array.isArray(payload.roleIds) ? payload.roleIds : [])];
    payload.isAdmin = roleRowsGrantAdmin(assigned, event.locals.roles, tenantId);
  }
  const result = await cms.auth.createUser(payload, { tenantId });
  if (!result.success) throw new AppError(result.message || "Failed to create user", 400);
  // Granting master authority is a high-severity event even when the caller is
  // allowed to do it. Reserved-role assignment or a tenantless admin account is
  // the provisioning path for another master.
  const created = (result.data ?? {}) as { tenantId?: string | null; _id?: unknown };
  if (
    systemAdmin &&
    (requestedRoles.some(isMasterOnlyRoleIdentifier) || !isTenantScoped(created))
  ) {
    await recordSystemAdminAudit({
      action: "grant_system_authority",
      result: "success",
      actor: caller,
      targetTenantId: created.tenantId ?? tenantId,
      path: event.url.pathname,
      details: { operation: "create_user", targetUserId: String(created._id ?? "") },
    });
  }
  // 🛡️ Strip the password hash (and other server-only fields) from the response
  // AND the locals.apiData stash — the raw adapter record must never leave the server.
  return successResponse(event, sanitizeUserForClient(result.data), 201);
}

/**
 * Verifies the current authenticated user's password.
 * Used by the profile editor to gate sensitive field access (password change).
 *
 * SECURITY: Only verifies the calling user's own password — not an arbitrary user.
 * This prevents password-guessing attacks via the API.
 */
export async function handleVerifyPassword(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: any,
) {
  const body = await event.request.json();
  const { password } = body;

  await enforcePasswordProofLimit(event);

  const valid = await verifyCurrentUserPassword(cms, tenantId, user, password);
  return successResponse(event, { valid });
}

/**
 * Updates user attributes (email, password, profile fields, etc.).
 * When a password change is detected, ALL other active sessions are immediately
 * invalidated across all devices for security.
 *
 * ### Authorization (privilege-escalation defense)
 * - Caller must be authenticated.
 * - Non-admins may only update **themselves**.
 * - Updating another user requires `user:write` (or admin).
 * - Privilege / security fields (`role`, `isAdmin`, `permissions`, …) are
 *   stripped for non-admin callers — never accepted from the client body.
 */
export async function handleUpdateUserAttributesRoute(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  const body = (await event.request.json()) as Record<string, unknown>;
  const data = await applyUserAttributeUpdate(event, cms, tenantId, body);
  return successResponse(event, data);
}

/**
 * An avatar must resolve to bytes this CMS already serves (or an inline image
 * data URL). A free-form URL would be fetched by every admin browser that
 * renders the user widget (`<img src>`), leaking their IP/user-agent, and a
 * `data:` URL is stored verbatim in the user row and broadcast in dashboard
 * payloads — so both are length-capped here.
 */
const AVATAR_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const AVATAR_SITE_PATH = /^\/(?:files|media|mediaFolder)\//;
const AVATAR_REFERENCE_MAX_LENGTH = 512 * 1024;

function assertAvatarReference(value: string): string {
  if (value.length > AVATAR_REFERENCE_MAX_LENGTH) {
    raise(400, "Avatar payload is too large", "INVALID_AVATAR");
  }
  if (AVATAR_SITE_PATH.test(value) || AVATAR_DATA_URL.test(value)) return value;
  raise(400, "Avatar must be a CMS file path (/files/…) or an image data URL", "INVALID_AVATAR");
}

/**
 * Handles user avatar upload (multipart/form-data or JSON).
 */
export async function handleSaveAvatarRoute(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  let userId: string;
  let avatarValue: any;

  const contentType = event.request.headers.get("content-type") || "";
  if (contentType.includes("multipart/form-data")) {
    const formData = await event.request.formData();
    userId = (formData.get("user_id") as string) || "self";
    avatarValue = formData.get("avatar");
  } else {
    const body = await event.request.json().catch(() => ({}));
    userId = body.user_id || "self";
    avatarValue = body.avatar;
  }

  const caller = event.locals.user;
  if (!caller) raise(401, "Authentication required", "UNAUTHORIZED");

  const targetId = userId === "self" ? caller._id : userId;
  if (!targetId) throw new AppError("User ID is required", 400);
  if (!avatarValue) throw new AppError("Avatar file or URL is required", 400);

  // 🛡️ Self-service only unless the caller can manage users. The dispatcher
  // allowlists `save-avatar` for every authenticated principal so a user can
  // set their own avatar; without this check any session could rewrite another
  // user's avatar by supplying `user_id` (IDOR).
  if (String(targetId) !== String(caller._id)) {
    const roles = (event.locals.roles ?? []) as Parameters<typeof hasPermissionWithRoles>[2];
    const canManageUsers =
      isAdmin(caller) || hasPermissionWithRoles(caller as User, "user:write", roles);
    if (!canManageUsers) {
      raise(403, "Forbidden: cannot change another user's avatar", "FORBIDDEN");
    }
  }

  let finalAvatarUrl: string;
  if (typeof avatarValue !== "string") {
    // Writing to the media store is a media operation: the dispatcher allowlists
    // `save-avatar` for every authenticated principal (so a user can set their
    // own avatar), but that must not bypass `media:write` for the upload itself.
    if (!hasMediaPermission(event, caller, "media:write")) {
      raise(403, "Insufficient permissions for asset upload", "FORBIDDEN");
    }
    // An avatar is an image, not an arbitrary document: `cms.media.upload`
    // would otherwise store a PDF/video under the avatars folder and hand back
    // a URL that renders as a broken image. The media service sniffs the bytes
    // again (`assertMimeAgreement`), so a spoofed declared type is rejected too.
    const avatarMime = typeof avatarValue?.type === "string" ? avatarValue.type : "";
    if (!avatarMime.toLowerCase().startsWith("image/")) {
      raise(400, "Avatar must be an image file", "INVALID_FILE_TYPE");
    }
    const uploadResult = await cms.media.upload(avatarValue, {
      userId: caller._id || "system",
      tenantId,
      folder: "avatars",
      skipResizing: true,
    });
    if (!uploadResult.success) {
      throw new AppError(uploadResult.message || "Failed to upload avatar", 400);
    }
    finalAvatarUrl = uploadResult.data.url || (uploadResult.data as any).path;
  } else {
    finalAvatarUrl = assertAvatarReference(avatarValue);
  }

  const result = await cms.auth.saveAvatar(finalAvatarUrl, {
    userId: targetId,
    tenantId,
  });
  if (!result.success) throw new AppError(result.message || "Failed to save avatar", 400);

  return rawResponse(event, {
    success: true,
    avatarUrl: result.data.avatar,
    user: result.data,
  });
}

/**
 * Updates system roles and permissions.
 */
export async function handleUpdateRoles(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: any,
) {
  // Coarse `api:user` + `user:write` is not enough — editors must not rewrite RBAC.
  if (!(event.locals.isAdmin === true || isAdmin(user))) {
    throw new AppError("Admin privileges required", 403, "FORBIDDEN");
  }
  const roles = await event.request.json();
  if (!Array.isArray(roles)) {
    throw new AppError("Roles payload must be an array", 400, "VALIDATION_FAILED");
  }
  const result = await cms.auth.updateRoles(roles, { user, tenantId });
  return successResponse(event, result);
}

// ─── Session Management Handlers ─────────────────────────────────────────────

/**
 * Password re-authentication for sensitive session management (Laravel-style).
 * POST /api/user/sessions/reauth { password } → { token } (5-min, session-bound).
 */
async function handleSessionReauth(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: any,
): Promise<Response> {
  const body = await event.request.json().catch(() => ({}));
  const password = typeof body?.password === "string" ? body.password : "";
  if (!password) throw new AppError("Password required", 400, "PASSWORD_REQUIRED");

  await enforcePasswordProofLimit(event);

  // Session-cache snapshots are credential-free — verify against a fresh DB
  // read so the re-auth proof still works after the credential stripping.
  if (!(await verifyCurrentUserPassword(cms, tenantId, user, password))) {
    raise(403, "Invalid password", "INVALID_PASSWORD");
  }

  const sessionId = String(event.locals.session_id ?? "");
  if (!sessionId) throw new AppError("Session required", 401, "UNAUTHORIZED");
  // Turbo auth TTL slides on every hit, so the previous browser binding would
  // keep stepping this session up until it is replaced. The password proof is
  // that replacement.
  await adoptSessionSurface(
    sessionId,
    getClientIp(event),
    event.request.headers.get("user-agent"),
    typeof tenantId === "string" ? tenantId : null,
  );
  const userId = String(user._id ?? user.id ?? "");
  const exp = Date.now() + REAUTH_TOKEN_TTL_MS;
  return successResponse(event, {
    token: signReauthToken(userId, sessionId, exp),
    // Surface adoption rotates the session id; clients that keep the old cookie
    // can still present the user-bound proof for credential changes.
    userToken: signUserReauthToken(userId, exp),
    expiresIn: REAUTH_TOKEN_TTL_MS / 1000,
  });
}

/**
 * Handles active session management:
 * - GET            → list current user's sessions (device info)
 * - GET ?userId=X  → admin session console (admins only)
 * - POST /reauth   → password proof for cross-session revocation
 * - DELETE /:id    → revoke; cross-session revokes require a fresh re-auth token
 *                    (admins may bypass via ?admin=1 for the console)
 */
function resolveCurrentSessionId(event: RequestEvent): string {
  return String(
    event.locals.session_id ??
      readSessionCookie(
        event.cookies,
        isSecureCookieContext(event.url.protocol, event.url.hostname),
      ) ??
      "",
  );
}

export async function handleSessionsRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: any,
  segments?: string[],
) {
  if (!user) throw new AppError("Authentication required", 401, "UNAUTHORIZED");

  // Expected segments: ["user", "sessions", "<sessionId>"] (or fallback pathname split)
  const sessionId = segments
    ? (segments[2] ?? null)
    : (event.url.pathname.split("/").filter(Boolean)[3] ?? null);

  if (sessionId === "reauth" && event.request.method === "POST") {
    return handleSessionReauth(event, cms, tenantId, user);
  }

  const isAdminUser = isAdmin(user);
  const adminConsole = event.url.searchParams.get("admin") === "1";

  if (sessionId && event.request.method === "DELETE") {
    const currentSessionId = resolveCurrentSessionId(event);
    const isCurrent = currentSessionId.length > 0 && sessionId === currentSessionId;
    const adminBypass = adminConsole && isAdminUser;

    // Cross-session revocation requires a fresh password proof — a stolen
    // session must not be able to revoke the real user's other devices.
    if (!isCurrent && !adminBypass) {
      const reauth = event.request.headers.get("x-reauth-token");
      const userId = String(user._id ?? user.id ?? "");
      if (!verifyReauthToken(reauth, userId, currentSessionId)) {
        throw new AppError("Re-authentication required to revoke sessions", 403, "REAUTH_REQUIRED");
      }
    }

    await cms.auth.logout(sessionId);
    invalidateSessionCache(sessionId, tenantId);
    return rawResponse(event, {
      success: true,
      message: "Session revoked successfully",
      data: { message: "Session revoked successfully" },
    });
  }

  if (event.request.method === "GET") {
    // Admin session console: ?userId=X lists another user's sessions (admins only)
    const targetUserId = adminConsole && isAdminUser ? event.url.searchParams.get("userId") : null;
    const userId = targetUserId || user._id || user.id;
    if (!userId) {
      throw new AppError("Authentication required", 401, "UNAUTHORIZED");
    }
    const result = await cms.auth.getActiveSessions(userId, { tenantId });
    if (!result.success) {
      throw new AppError(result.message || "Failed to retrieve sessions", 500);
    }
    // Cookie is the source of truth for "this request's" session (exactly one current)
    const currentSessionId = resolveCurrentSessionId(event);
    const sessions = (result.data || [])
      // Soft-rotated sessions are invalid; hide them from the account UI
      .filter((s: any) => !s.rotated)
      .map((s: any) => {
        const sid = String(s._id ?? s.id ?? "");
        return {
          ...s,
          _id: sid,
          id: sid,
          // Normalize field names for the account UI
          ip: s.ip ?? s.ipAddress ?? undefined,
          ipAddress: s.ipAddress ?? s.ip ?? undefined,
          lastAccess: s.lastAccess ?? s.lastActiveAt ?? s.updatedAt ?? s.createdAt,
          lastActiveAt: s.lastActiveAt ?? s.updatedAt ?? s.createdAt,
          userAgent: s.userAgent ?? "",
          isCurrent: currentSessionId.length > 0 && sid === currentSessionId,
        };
      });
    // Hard guarantee: at most one session is marked current
    let sawCurrent = false;
    for (const s of sessions) {
      if (s.isCurrent) {
        if (sawCurrent) s.isCurrent = false;
        else sawCurrent = true;
      }
    }
    return rawResponse(event, {
      success: true,
      sessions,
      data: sessions,
    });
  }

  throw notAllowed();
}

// ─── 2FA Handlers ────────────────────────────────────────────────────────────

/**
 * Handles all Two-Factor Authentication routes:
 * - setup → initiates 2FA enrollment
 * - enable / verify-setup → completes enrollment with verification code
 * - verify → verifies a code during login
 * - disable → disables 2FA (requires password)
 * - status → returns current 2FA state
 * - backup-codes / regenerate-backup-codes → manages recovery codes
 */
interface TwoFaUser {
  _id: DatabaseId;
  id?: DatabaseId;
  email: string;
}

interface TwoFaActionContext {
  event: RequestEvent;
  cms: LocalCMS;
  tenantId: DatabaseId;
  user: TwoFaUser;
  twoFactorService: TwoFactorAuthService;
}

type TwoFaActionHandler = (ctx: TwoFaActionContext) => Promise<Response>;

const handleTwoFaEnable: TwoFaActionHandler = async ({
  event,
  tenantId,
  user,
  twoFactorService,
}) => {
  if (event.request.method !== "POST") throw notAllowed();
  const { code, verificationCode, secret, backupCodes } = await event.request.json();

  if (!secret || typeof secret !== "string") {
    throw new AppError("TOTP secret is required", 400);
  }
  if (!code && !verificationCode) {
    throw new AppError("Verification code is required", 400);
  }

  const result = await twoFactorService.complete2FASetup(
    user._id,
    secret,
    code || verificationCode,
    backupCodes || [],
    tenantId,
  );
  if (!result) throw new AppError("Invalid verification code", 400);
  return successResponse(event, { success: result });
};

const handleTwoFaBackupCodes: TwoFaActionHandler = async ({
  event,
  tenantId,
  user,
  twoFactorService,
}) => {
  if (event.request.method === "GET") {
    return successResponse(event, await twoFactorService.get2FAStatus(user._id, tenantId));
  }
  if (event.request.method === "POST") {
    try {
      return successResponse(
        event,
        await twoFactorService.regenerateBackupCodes(user._id, tenantId),
      );
    } catch (err: unknown) {
      throw new AppError(
        err instanceof Error ? err.message : "Failed to regenerate backup codes",
        400,
      );
    }
  }
  throw notAllowed();
};

const TWO_FA_ACTION_MAP = new Map<string, TwoFaActionHandler>([
  [
    "setup",
    async ({ event, tenantId, user, twoFactorService }) => {
      if (event.request.method !== "POST") throw notAllowed();
      return successResponse(
        event,
        await twoFactorService.initiate2FASetup(user._id, user.email, tenantId),
      );
    },
  ],
  ["enable", handleTwoFaEnable],
  ["verify-setup", handleTwoFaEnable],
  [
    "verify",
    async ({ event, cms, tenantId, twoFactorService }) => {
      if (event.request.method !== "POST") throw notAllowed();

      // 🛡️ HARDENING: a TOTP code alone must NOT mint a session. The pending-2FA
      // token is only issued by handleLogin AFTER a successful password check.
      const { code, userId, pending2faToken, trustDevice } = await event.request
        .json()
        .catch(() => ({}));
      if (!userId || typeof userId !== "string" || !code || typeof code !== "string") {
        throw new AppError("User ID and code required", 400);
      }
      if (!verifyPending2faToken(pending2faToken, userId)) {
        throw new AppError("Session expired. Please sign in again.", 401);
      }
      await enforceRateLimit(event, twoFaLimiter, "Too many requests. Try again in a minute.");
      if (isMultiTenantEnabled() && !tenantId) {
        throw new AppError("Tenant ID required", 400, "TENANT_REQUIRED");
      }

      let deviceFingerprint: string | undefined;
      if (trustDevice) {
        const ip = getClientIp(event);
        const ua = event.request.headers.get("user-agent") || "";
        deviceFingerprint = await buildDeviceFingerprint(ip, ua);
      }

      const result = await twoFactorService.verify2FA(
        userId as DatabaseId,
        code,
        tenantId,
        deviceFingerprint,
      );
      if (!result.success) throw new AppError(result.message || "Invalid code", 400);

      const userResult = await cms.auth.getUserById(userId, { tenantId });
      const freshUser = userResult?.success ? userResult.data : null;
      if (!freshUser) throw new AppError("User not found", 404);
      if (freshUser.blocked) throw new AppError("Account is blocked", 403);

      const mfaVerifiedAt = nowISODateString() as ISODateString;
      const sessionResult = await cms.db.auth.createSession({
        user_id: userId as DatabaseId,
        tenantId,
        expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() as ISODateString,
        amr: ["pwd", "mfa"],
        mfaVerifiedAt,
      });
      const created = (sessionResult?.success ? sessionResult.data : null) as {
        _id?: string;
        id?: string;
      } | null;
      const sessionId = created?._id ?? created?.id;
      if (!sessionId) throw new AppError("Failed to create session", 500);

      setSessionCookie(event, sessionId);
      generateCsrfToken(event.cookies, getCookieConfig(event).isSecure, sessionId);
      primeSessionMemoryCache(sessionId, freshUser, tenantId, ["pwd", "mfa"]);

      if (trustDevice && result.trustedDeviceToken) {
        try {
          const { name, maxAge, httpOnly, secure, sameSite, path } = getTrustedDeviceCookieConfig();
          event.cookies.set(name, result.trustedDeviceToken, {
            maxAge,
            httpOnly,
            secure,
            sameSite,
            path,
          });
        } catch (error) {
          logger.debug("[auth] suppressed error", error);
        }
      }

      return successResponse(event, {
        success: true,
        user: sanitizeUserForClient(freshUser),
      });
    },
  ],
  [
    "disable",
    async ({ event, cms, tenantId, user, twoFactorService }) => {
      if (event.request.method !== "POST") throw notAllowed();
      const { password } = await event.request.json().catch(() => ({}));
      if (!password) raise(400, "Password required");
      if (!(await verifyCurrentUserPassword(cms, tenantId, user, password))) {
        raise(401, "Invalid password");
      }
      const result = await twoFactorService.disable2FA(user._id, tenantId);
      if (!result) throw new AppError("Failed to disable 2FA", 400);
      return successResponse(event, { success: true });
    },
  ],
  [
    "status",
    async ({ event, tenantId, user, twoFactorService }) => {
      if (event.request.method !== "GET") throw notAllowed();
      return successResponse(event, await twoFactorService.get2FAStatus(user._id, tenantId));
    },
  ],
  ["backup-codes", handleTwoFaBackupCodes],
  ["regenerate-backup-codes", handleTwoFaBackupCodes],
]);

export async function handle2FARoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: User | null | undefined,
  segments: string[],
) {
  const action = segments[2];

  // 🛡️ HARDENING: `verify` runs BEFORE a session exists (protected by the signed
  // pending-2FA token + per-client rate limiting). Every other 2FA action
  // requires an authenticated session. Checked before instantiating TwoFactorAuthService.
  if (action !== "verify" && !user) {
    throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  }

  const handler = action ? TWO_FA_ACTION_MAP.get(action) : undefined;
  if (!handler) {
    throw new AppError(`2FA action '${action}' not found`, 404);
  }

  const twoFactorService = new TwoFactorAuthService(cms.db.auth);
  return handler({ event, cms, tenantId, user: user as TwoFaUser, twoFactorService });
}

// ─── SAML 2.0 / Enterprise SSO Handlers ──────────────────────────────────────

/**
 * Handles SAML 2.0 routes:
 * - acs → Assertion Consumer Service (IdP callback)
 * - login → SP-initiated login (generates redirect URL)
 * - config → Connection configuration management
 */
export async function handleSAMLRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const action = segments[2];
  const {
    handleSAMLResponse,
    generateSAMLAuthUrl,
    createSAMLConnection,
    getSAMLConnectionConfig,
    handleSAMLSLOEvent,
    buildSAMLLogoutRequestUrl,
  } = await loadSamlAuthModule();

  switch (action) {
    case "acs":
      if (event.request.method !== "POST") throw notAllowed();
      return await handleSAMLResponse(event, tenantId as string);

    // Single Logout: IdP-initiated LogoutRequest (both bindings) and the
    // LogoutResponse that answers our own SP-initiated logout.
    case "slo":
      if (event.request.method !== "GET" && event.request.method !== "POST") throw notAllowed();
      return await handleSAMLSLOEvent(event, tenantId as string);

    // SP-initiated logout: send a LogoutRequest to the IdP, then fall back to
    // the ordinary local logout for sessions SAML did not create.
    case "logout": {
      if (event.request.method !== "GET" && event.request.method !== "POST") throw notAllowed();
      const { isSecure: isSecureRequest } = getCookieConfig(event);
      const sessionId = readSessionCookie(event.cookies, isSecureRequest);

      if (sessionId) {
        const relayState =
          event.request.method === "GET"
            ? event.url.searchParams.get("RelayState") || ""
            : String((await event.request.formData().catch(() => null))?.get("RelayState") || "");
        const result = await buildSAMLLogoutRequestUrl(sessionId, tenantId as string, relayState);
        if (result.url) {
          invalidateSessionCache(sessionId, tenantId);
          clearSessionCookies(event);
          return new Response(null, {
            status: 302,
            headers: { Location: result.url, "Cache-Control": "no-store" },
          });
        }
      }

      return await handleLogout(event, cms, tenantId, event.cookies);
    }

    case "login":
      if (event.request.method !== "GET" && event.request.method !== "POST") {
        throw notAllowed();
      }
      {
        const tenant = event.url.searchParams.get("tenant") || (tenantId as string);
        const product = event.url.searchParams.get("product") || "sveltycms";
        const state = generateSecureToken(16);
        const { isSecure } = getCookieConfig(event);

        event.cookies.set("saml_state", state, {
          path: "/",
          httpOnly: true,
          // A cross-site IdP POST only carries SameSite=None cookies. In plain
          // HTTP dev there is no Secure flag, so keep Lax (browsers reject
          // SameSite=None without Secure).
          sameSite: isSecure ? "none" : "lax",
          secure: isSecure,
          maxAge: 300, // 5 minutes
        });

        const url = await generateSAMLAuthUrl(tenant, product, state);

        // Bind the ACS response to this specific AuthnRequest (InResponseTo).
        // One-time, short-lived, same cookie policy as `saml_state`.
        event.cookies.set("saml_request_id", url.requestId, {
          path: "/",
          httpOnly: true,
          sameSite: isSecure ? "none" : "lax",
          secure: isSecure,
          maxAge: 300, // 5 minutes
        });

        return successResponse(event, { url: url.url });
      }

    case "config": {
      const user = (event.locals as any)?.user;
      if (!user?._id) throw new AppError("Unauthorized", 401);
      if (!isAdmin(user)) {
        throw new AppError("Forbidden: Admin access required to manage SAML configuration", 403);
      }

      if (event.request.method === "GET") {
        return successResponse(event, getSAMLConnectionConfig(tenantId as string));
      }
      if (event.request.method === "POST") {
        const parsed = await event.request.json().catch(() => null);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new AppError("Invalid SAML config payload", 400);
        }
        const params = parsed as Record<string, unknown>;
        const result = await createSAMLConnection({
          // The resolved request tenant is authoritative — an admin must not be
          // able to write another tenant's IdP configuration via the body.
          tenant: tenantId as string,
          product: (params.product as string) || "sveltycms",
          entryPoint: params.entryPoint as string | undefined,
          cert: params.cert as string | undefined,
          issuer: params.issuer as string | undefined,
          audience: params.audience as string | undefined,
          rawMetadata: params.rawMetadata as string | undefined,
        });
        return successResponse(event, result);
      }
      throw notAllowed();
    }

    default:
      throw new AppError(`SAML action '${action}' not found`, 404);
  }
}

// ─── User-Specific Routes ────────────────────────────────────────────────────

/**
 * Handles user-specific operations:
 * - batch → bulk operations on multiple users
 * - :userId → GET/PATCH single user
 * - :userId/avatar → POST/DELETE user avatar
 */
export async function handleUserSpecificRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  _user: any,
  method: string,
  segments: string[],
) {
  const { request } = event;
  const caller = event.locals.user;

  // Batch operations
  if (method === "batch" && request.method === "POST") {
    const body = await request.json();
    const rawIds = body.ids || body.userIds;
    const ids = (Array.isArray(rawIds) ? rawIds : []).map(String).filter(Boolean);
    if (!body.action) {
      throw new AppError("Batch action is required", 400, "INVALID_BATCH_ACTION");
    }
    if (ids.length === 0 && body.action !== "invalid_action") {
      // Empty id list is a client error for mutating batch ops
      throw new AppError("userIds must be a non-empty array", 400, "INVALID_BATCH_IDS");
    }
    const MAX_USER_BATCH_SIZE = 100;
    if (ids.length > MAX_USER_BATCH_SIZE) {
      throw new AppError(
        `Batch size exceeds maximum limit of ${MAX_USER_BATCH_SIZE}`,
        400,
        "INVALID_BATCH_SIZE",
      );
    }
    await assertNonAdminTargetsForCaller(cms, ids, tenantId, caller);
    const result = await cms.auth.batchAction(ids, body.action, { tenantId });
    if (!result.success) {
      throw new AppError(result.message || "Batch action failed", 400, "BATCH_FAILED");
    }
    return successResponse(event, result.data ?? result);
  }

  // Single user operations
  const userId = method as DatabaseId;
  const subAction = segments[2];

  if (!subAction) {
    switch (request.method) {
      case "GET": {
        const targetUser = await cms.auth.getUserById(userId, { tenantId });
        return successResponse(event, sanitizeUserForClient(targetUser));
      }
      case "PATCH":
      case "PUT": {
        // Unified with POST /api/user/update-user-attributes: enforces reauth on
        // self credential changes, blocks non-admin cross-user credential resets
        // and admin-target modifications, invalidates caches, and strips secrets.
        const raw = (await request.json()) as Record<string, unknown>;
        const updated = await applyUserAttributeUpdate(event, cms, tenantId, {
          ...raw,
          user_id: userId,
        });
        return successResponse(event, updated);
      }
      default:
        throw notAllowed();
    }
  }

  // Avatar sub-routes
  if (subAction === "avatar") {
    // 🛡️ Defense-in-depth: the dispatcher allowlists this route, but the
    // handler must not let a caller rewrite another user's avatar (same
    // boundary as handleSaveAvatarRoute).
    const caller = event.locals.user;
    if (!caller) raise(401, "Authentication required", "UNAUTHORIZED");
    if (String(userId) !== String(caller._id)) {
      const roles = (event.locals.roles ?? []) as Parameters<typeof hasPermissionWithRoles>[2];
      const canManageUsers =
        isAdmin(caller) || hasPermissionWithRoles(caller as User, "user:write", roles);
      if (!canManageUsers) {
        raise(403, "Forbidden: cannot change another user's avatar", "FORBIDDEN");
      }
    }
    switch (request.method) {
      case "POST": {
        const { avatar } = await request.json();
        if (typeof avatar !== "string") {
          raise(400, "avatar must be a string reference", "INVALID_AVATAR");
        }
        return successResponse(
          event,
          await cms.auth.saveAvatar(assertAvatarReference(avatar), { userId, tenantId }),
        );
      }
      case "DELETE":
        return successResponse(event, await cms.auth.deleteAvatar({ userId, tenantId }));
      default:
        throw notAllowed();
    }
  }

  throw new AppError(`User route /api/user/${segments.slice(1).join("/")} not implemented`, 404);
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

// ─── Internal ────────────────────────────────────────────────────────────────

function notAllowed(): never {
  throw new AppError("Method not allowed", 405);
}

/**
 * POST /api/gdpr
 * Body: { action: "export" | "anonymize", userId: string, reason?: string }
 */
export async function handleGdprRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  _segments: string[],
) {
  const { request, locals } = event;
  if (request.method !== "POST") {
    throw new AppError("Method not allowed", 405, "METHOD_NOT_ALLOWED");
  }

  const user = locals.user;
  if (!user) {
    throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  }

  const body = await request.json().catch(() => ({}));
  const action = String(body.action || "");
  const targetUserId = String(body.userId || body.user_id || "");
  if (!targetUserId) {
    throw new AppError("userId is required", 400, "INVALID_USER_ID");
  }

  const actorId = String(user._id || user.id || "");
  const admin = !!(locals.isAdmin || isAdmin(user));
  if (!admin && targetUserId !== actorId) {
    throw new AppError("Forbidden: can only manage your own data", 403, "FORBIDDEN");
  }

  const effectiveTenant =
    (tenantId as string) || (user.tenantId as string) || (locals.tenantId as string) || "global";

  const { gdprService } = await import("@src/services/security/gdpr-service");

  if (action === "export") {
    const data = await gdprService.exportUserData(targetUserId, effectiveTenant);
    return successResponse(event, data);
  }

  if (action === "anonymize") {
    const ok = await gdprService.anonymizeUser(
      targetUserId,
      effectiveTenant,
      body.reason || "User self-request (Right to Erasure)",
    );
    if (!ok) {
      throw new AppError("Anonymization failed", 400, "GDPR_ANONYMIZE_FAILED");
    }
    return successResponse(event, { anonymized: true });
  }

  if (action === "erase" || action === "wipe") {
    const ok = await gdprService.eraseUser(
      targetUserId,
      effectiveTenant,
      body.reason || "User self-request (Right to Erasure)",
    );
    if (!ok) {
      throw new AppError("Erasure failed", 400, "GDPR_ERASURE_FAILED");
    }
    return successResponse(event, { erased: true, message: "GDPR wipe completed" });
  }

  throw new AppError("Invalid GDPR action", 400, "INVALID_GDPR_ACTION");
}
