/**
 * @file src/routes/api/[...path]/handlers/auth-session.ts
 * @description Session-based authentication handlers: API login (with test-mode
 * bypass), logout, password verification for sensitive actions, and active
 * session management (list/revoke/re-auth).
 */
import type { RequestEvent } from "@sveltejs/kit";
import { safeParse } from "valibot";
import { loginFormSchema } from "@utils/schemas";
import { AppError, raise } from "@utils/error-handling";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId, ISODateString } from "@src/content/types";
import { isAdmin } from "@src/databases/auth/constants";
import { evaluateSystemAdmin } from "@src/databases/auth/system-admin";
import { readSessionCookie } from "@utils/security/session-cookie";
import { invalidateSessionCache, primeSessionMemoryCache } from "@src/databases/auth/session-cache";
import { Auth } from "@src/databases/auth";
import { sanitizeUserForClient } from "@src/databases/auth/session-user";
import { logger } from "@utils/logger";
import { verifyReauthToken } from "@utils/server/session-reauth.server";
import { signPending2faToken } from "@src/utils/server/pending-2fa-token.server";
import { resolveLoginMfaPolicy } from "@utils/server/mfa-policy.server";
import {
  AUTH_HOOK_DENIED_MESSAGE,
  runAfterAuthenticateHooks,
} from "@src/databases/auth/auth-hooks.server";
import { RateLimiter } from "@utils/rate-limit/rate-limiter";
import { successResponse, rawResponse } from "./base";
import {
  enforcePasswordProofLimit,
  enforceRateLimit,
  establishSessionCookies,
  getCookieConfig,
  handleSessionReauth,
  notAllowed,
  resolveCurrentSessionId,
  terminateLocalSession,
  verifyCurrentUserPassword,
} from "./auth-shared";

// 🛡️ HARDENING: rate-limit direct API login attempts per client to prevent
// distributed credential stuffing and password brute-forcing.
const apiLoginLimiter = new RateLimiter({
  IP: [15, "m"],
  IPUA: [15, "m"],
});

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

  if (event.locals.__testBypass) {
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

  const discardPreMfaSession = async (sessionId?: string | null) => {
    if (!sessionId) return;
    try {
      await cms.auth.logout(sessionId).catch(() => {});
      invalidateSessionCache(sessionId, tenantId);
    } catch (error) {
      logger.debug("[auth] suppressed error", error);
    }
  };

  // 🛡️ HARDENING (2FA parity with the form path): the API login previously
  // minted a session for any valid password — 2FA was never enforced here. A
  // stolen password via the API thus bypassed 2FA. When the user must complete
  // a second factor (TOTP/WebAuthn enrolled OR role-mandated MFA), do NOT set
  // the session cookie; return a requires2FA response with a short-lived signed
  // token that the /api/user/2fa/verify path requires.
  if (result.user && !event.locals.__testBypass) {
    const authHookResult = await runAfterAuthenticateHooks({
      user: result.user,
      method: "password",
      ip: event.getClientAddress?.() || "",
      userAgent: event.request.headers.get("user-agent") || "",
      tenantId: (result.user.tenantId as DatabaseId | null | undefined) ?? tenantId ?? null,
    });
    if (authHookResult?.deny) {
      // AuthNamespace.login returns session: null for MFA accounts (no session
      // is minted from the password step), so the cleanup below is defensive only.
      await discardPreMfaSession(result.session?._id);
      raise(403, authHookResult.message || AUTH_HOOK_DENIED_MESSAGE, "ACCESS_DENIED");
    }

    let mfaPolicy: Awaited<ReturnType<typeof resolveLoginMfaPolicy>>;
    try {
      mfaPolicy = await resolveLoginMfaPolicy(result.user, { tenantId });
    } catch (policyError) {
      // Fail closed: a thrown policy resolution (503 MFA_POLICY_UNAVAILABLE) must
      // never leave a usable pre-MFA session behind.
      await discardPreMfaSession(result.session?._id);
      throw policyError;
    }
    if (mfaPolicy.requires2FA || authHookResult?.requires2FA === true) {
      await discardPreMfaSession(result.session?._id);
      return rawResponse(
        event,
        {
          success: false,
          requires2FA: true,
          userId: result.user._id || result.user.id,
          pending2faToken: signPending2faToken(String(result.user._id || result.user.id), "pwd"),
          message: "2FA required",
        },
        401,
      );
    }
  }

  if (result.user.blocked) {
    throw new AppError("Account is blocked", 403);
  }
  establishSessionCookies(event, result.session._id, cookies);
  // Warm turbo-auth at login so the first collection write hits the write lane.
  // Password-only login carries the truthful AMR — enrollment alone is not an
  // interactive second-factor proof.
  primeSessionMemoryCache(result.session._id, result.user, tenantId, ["pwd"]);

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
      amr: ["pwd"],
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
 * Handles active session management:
 * - GET            → list current user's sessions (device info)
 * - GET ?userId=X  → admin session console (admins only)
 * - POST /reauth   → password proof for cross-session revocation
 * - DELETE /:id    → revoke; cross-session revokes require a fresh re-auth token
 *                    (admins may bypass via ?admin=1 for the console)
 */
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
    const callerId = String(user._id ?? user.id ?? "");

    // Load target session to enforce ownership and tenant isolation (IDOR guard)
    const targetRes = await cms.db.auth.getSessionTokenData(sessionId as DatabaseId);
    if (!targetRes?.success || !targetRes.data) {
      raise(404, "Session not found", "NOT_FOUND");
    }
    const target = targetRes.data as { user_id?: unknown; tenantId?: unknown };

    if (!adminBypass) {
      if (String(target.user_id ?? "") !== callerId) {
        raise(403, "Forbidden: cannot revoke another user's session", "FORBIDDEN");
      }
    } else {
      const roles = (event.locals.roles ?? []) as Parameters<typeof evaluateSystemAdmin>[1];
      const { isSystemAdmin } = evaluateSystemAdmin(user, roles);
      if (!isSystemAdmin && String(target.tenantId ?? "") !== String(tenantId ?? "")) {
        raise(403, "Forbidden: cannot revoke cross-tenant session", "FORBIDDEN_TENANT");
      }
    }

    // Cross-session revocation requires a fresh password proof — a stolen
    // session must not be able to revoke the real user's other devices.
    if (!isCurrent && !adminBypass) {
      const reauth = event.request.headers.get("x-reauth-token");
      if (!verifyReauthToken(reauth, callerId, currentSessionId)) {
        raise(403, "Re-authentication required to revoke sessions", "REAUTH_REQUIRED");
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
