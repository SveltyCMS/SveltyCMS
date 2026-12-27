/**
 * @file src/routes/api/[...path]/handlers/auth-shared.ts
 * @description Shared internal helpers for the split auth handler modules: rate
 * limiting, password proof/verification, session cookie configuration, local
 * session termination, re-authentication, user-permission checks, method gating
 * and OIDC state signing. This module must not import any of the feature auth
 * modules.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { AppError, raise } from "@utils/error-handling";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import {
  getSessionCookieName,
  isAdmin,
  isSecureCookieContext,
} from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import type { User } from "@src/databases/auth/types";
import { readSessionCookie, clearAllSessionCookies } from "@utils/security/session-cookie";
import { adoptSessionSurface, invalidateSessionCache } from "@src/databases/auth/session-cache";
import { verifyPassword } from "@src/databases/auth";
import { generateCsrfToken } from "@utils/security/csrf-utils";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { logger } from "@utils/logger";
import { signHmacToken, verifyHmacToken } from "@utils/server/hmac-token.server";
import { RateLimiter } from "@utils/rate-limit/rate-limiter";
import {
  REAUTH_TOKEN_TTL_MS,
  signReauthToken,
  signUserReauthToken,
} from "@utils/server/session-reauth.server";
import { getClientIp, isTestBypassRequest } from "@utils/hook-utils";
import { successResponse } from "./base";

// 🛡️ HARDENING: password-proof endpoints (verify-password, reauth) are a
// separate brute-force surface.
const apiCredentialLimiter = new RateLimiter({
  IP: [10, "m"],
  IPUA: [10, "m"],
});

export async function enforceRateLimit(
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

export async function enforcePasswordProofLimit(event: RequestEvent): Promise<void> {
  await enforceRateLimit(
    event,
    apiCredentialLimiter,
    "Too many password verification attempts. Please try again later.",
  );
}

export async function verifyCurrentUserPassword(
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

export function toRestrictedUserListRow(user: unknown): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (!user || typeof user !== "object") return row;
  for (const [key, value] of Object.entries(user as Record<string, unknown>)) {
    if (RESTRICTED_USER_LIST_FIELDS.has(key)) row[key] = value;
  }
  return row;
}

/**
 * Whether `caller` holds `permission` (admins always pass). The `user:manage` /
 * `user:write` gates in the user handlers all resolve `event.locals.roles` the
 * same way, so the cast lives here instead of at each call site.
 */
export function callerHasUserPermission(
  event: RequestEvent,
  caller: User | null | undefined,
  permission: string,
): boolean {
  if (!caller) return false;
  const roles = (event.locals.roles ?? []) as Parameters<typeof hasPermissionWithRoles>[2];
  return isAdmin(caller) || hasPermissionWithRoles(caller, permission, roles);
}

export interface CookieConfig {
  name: string;
  isSecure: boolean;
}

/** Determines the session cookie name based on connection security. */
export function getCookieConfig(event: RequestEvent): CookieConfig {
  const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
  return {
    name: getSessionCookieName(isSecure),
    isSecure,
  };
}

export interface SessionCookieOptions {
  /** Jar to write to; defaults to `event.cookies`. */
  cookies?: RequestEvent["cookies"];
  /** Cookie lifetime in seconds; defaults to 24 hours. */
  maxAge?: number;
  sameSite?: "strict" | "lax";
}

/**
 * Sets the session cookie with the appropriate security flags and returns
 * whether the secure tier was used (for a matching CSRF binding).
 */
export function setSessionCookie(
  event: RequestEvent,
  sessionId: string,
  options: SessionCookieOptions = {},
): boolean {
  const { name, isSecure } = getCookieConfig(event);
  (options.cookies ?? event.cookies).set(name, sessionId, {
    path: "/",
    httpOnly: true,
    sameSite: options.sameSite ?? (isSecure ? "strict" : "lax"),
    secure: isSecure,
    maxAge: options.maxAge ?? 60 * 60 * 24, // 24 hours
  });
  return isSecure;
}

/** Establishes a fresh browser session: session cookie + CSRF rotation. */
export function establishSessionCookies(
  event: RequestEvent,
  sessionId: string,
  cookies: RequestEvent["cookies"] = event.cookies,
): void {
  const isSecure = setSessionCookie(event, sessionId, { cookies });
  generateCsrfToken(cookies, isSecure, sessionId);
}

/** Deletes both secure and non-secure variants of the session cookie with matching attributes. */
export function clearSessionCookies(event: RequestEvent) {
  clearAllSessionCookies(event.cookies, "/");
}

/** Destroys session in DB + memory caches, clears cookies, and rotates the CSRF cookie. */
export async function terminateLocalSession(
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

export function resolveCurrentSessionId(event: RequestEvent): string {
  return String(
    event.locals.session_id ??
      readSessionCookie(
        event.cookies,
        isSecureCookieContext(event.url.protocol, event.url.hostname),
      ) ??
      "",
  );
}

/**
 * Password re-authentication for sensitive session management (Laravel-style).
 * POST /api/user/sessions/reauth { password } → { token } (5-min, session-bound).
 */
export async function handleSessionReauth(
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

export function isMethodAllowed(
  allowed: string | ReadonlySet<string> | undefined,
  reqMethod: string,
): boolean {
  if (!allowed) return true;
  return typeof allowed === "string" ? reqMethod === allowed : allowed.has(reqMethod);
}

export function notAllowed(): never {
  throw new AppError("Method not allowed", 405);
}

// ─── OIDC login state signing ────────────────────────────────────────────────

const OIDC_STATE_TTL_MS = 600_000;

export interface OidcLoginStatePayload {
  state: string;
  nonce: string;
  providerId: string;
  redirectUri: string;
  codeVerifier?: string;
}

function oidcStateSecret(): string {
  return String(getPrivateSettingSync("JWT_SECRET_KEY") || process.env.JWT_SECRET_KEY || "");
}

export function signOidcLoginState(payload: OidcLoginStatePayload): string {
  const secret = oidcStateSecret();
  if (!secret) {
    raise(500, "Server signing secret unavailable", "SECRET_UNAVAILABLE");
  }
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signHmacToken("oidc-state", [encoded], Date.now() + OIDC_STATE_TTL_MS, secret);
  return `${encoded}.${sig}`;
}

export function verifyOidcLoginState(raw: string | undefined): OidcLoginStatePayload | null {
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
