/**
 * @file src/utils/security/csrf-utils.ts
 * @description CSRF protection utilities implementing the double-submit cookie pattern.
 *
 * Features:
 * - CSPRNG token generation (256-bit `generateSecureToken`)
 * - Constant-time cookie/header comparison (`timingSafeStringEqual`)
 * - Session-bound HMAC signature in an HttpOnly binding cookie
 *   (`HMAC-SHA-256(token + sessionId)`), so a token planted by a sibling
 *   subdomain is not valid for the victim's session
 * - Rotation-safe: the raw token survives session rotation (only the binding
 *   signature is re-signed), so parallel tabs and in-flight requests keep working
 * - `__Host-` cookie prefix on HTTPS; plain names on HTTP (browsers reject
 *   `__Host-` cookies that are not Secure and scoped to path `/`)
 * - Stateless validation for the cookie lifetime — the token is not consumed,
 *   so parallel tabs may present the same value
 * - Same-origin fast path plus Origin/Referer fallback, and double-submit
 *   verification for cross-origin state-changing requests
 */

import { createHmac } from "node:crypto";
import { getPrivateEnv } from "@src/databases/config-state";
import { generateSecureToken, timingSafeStringEqual } from "@utils/native-utils";
import { resolveTestMode } from "@utils/security/test-mode";
import { readSessionCookie } from "@utils/security/session-cookie";
import {
  CSRF_BINDING_COOKIE_NAME,
  CSRF_TOKEN_COOKIE_NAME,
  CSRF_TOKEN_HEADER,
} from "@utils/security/csrf-constants";

/** Minimum cookie surface used by CSRF helpers (works with SvelteKit `Cookies`). */
export interface CsrfCookieJar {
  get(name: string): string | undefined;
  set(name: string, value: string, opts?: unknown): void;
}

const CSRF_TOKEN_LENGTH = 32; // 256 bits
const CSRF_COOKIE_NAME_INSECURE = CSRF_TOKEN_COOKIE_NAME;
const CSRF_COOKIE_NAME_SECURE = "__Host-" + CSRF_TOKEN_COOKIE_NAME;
const CSRF_COOKIE_MAX_AGE = 60 * 60 * 24; // 24 hours

/** HttpOnly companion cookie carrying the session-bound HMAC signature. */
const CSRF_BINDING_COOKIE_NAME_INSECURE = CSRF_BINDING_COOKIE_NAME;
const CSRF_BINDING_COOKIE_NAME_SECURE = "__Host-" + CSRF_BINDING_COOKIE_NAME;
const CSRF_BINDING_ANONYMOUS = "anonymous";

// Precomputed cookie option shapes — cookies.set() never mutates its options
// argument, so the two shapes are safe to share across calls and the per-call
// spread / template allocation disappears from the token hot path.
const CSRF_COOKIE_OPTS_SECURE = {
  path: "/",
  httpOnly: false,
  secure: true,
  sameSite: "strict" as const,
  maxAge: CSRF_COOKIE_MAX_AGE,
};
const CSRF_COOKIE_OPTS_INSECURE = {
  path: "/",
  httpOnly: false,
  secure: false,
  sameSite: "strict" as const,
  maxAge: CSRF_COOKIE_MAX_AGE,
  domain: undefined,
};
const CSRF_BINDING_OPTS_SECURE = {
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "strict" as const,
  maxAge: CSRF_COOKIE_MAX_AGE,
};
const CSRF_BINDING_OPTS_INSECURE = {
  path: "/",
  httpOnly: true,
  secure: false,
  sameSite: "strict" as const,
  maxAge: CSRF_COOKIE_MAX_AGE,
  domain: undefined,
};

const CSRF_SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Precomputed validation result objects — every consumer only reads
// `.isValid` / `.error`, so sharing the instances is safe.
const CSRF_RESULT_VALID = { isValid: true } as const;
const CSRF_RESULT_TOKEN_REQUIRED = { isValid: false, error: "CSRF token required" } as const;
const CSRF_RESULT_TOKEN_INVALID = { isValid: false, error: "Invalid CSRF token" } as const;

function isLoopbackHost(h: string): boolean {
  return (
    h === "localhost" ||
    h.startsWith("localhost:") ||
    h === "127.0.0.1" ||
    h.startsWith("127.0.0.1:") ||
    h === "[::1]" ||
    h.startsWith("[::1]:")
  );
}

function tokenCookieName(isSecure: boolean): string {
  return isSecure ? CSRF_COOKIE_NAME_SECURE : CSRF_COOKIE_NAME_INSECURE;
}

function bindingCookieName(isSecure: boolean): string {
  return isSecure ? CSRF_BINDING_COOKIE_NAME_SECURE : CSRF_BINDING_COOKIE_NAME_INSECURE;
}

/** Memoized domain-separated HMAC key. Never caches a missing secret. */
let cachedBindingSecret: string | null = null;

/**
 * Resolves the CSRF binding key from the loaded private config (the same
 * `JWT_SECRET_KEY` that signs sessions), falling back to the environment for
 * early-boot and unit-test callers. Missing secret ⇒ binding is unavailable and
 * the plain double-submit check still applies (pre-setup installs).
 */
function resolveBindingSecret(): string | null {
  if (cachedBindingSecret) return cachedBindingSecret;
  let jwtSecret: unknown;
  try {
    jwtSecret = getPrivateEnv()?.JWT_SECRET_KEY;
  } catch {
    jwtSecret = undefined; // config not loaded yet — fall through to env
  }
  if (typeof jwtSecret !== "string" || jwtSecret.length === 0) {
    jwtSecret = process.env.JWT_SECRET_KEY;
  }
  if (typeof jwtSecret !== "string" || jwtSecret.length === 0) return null;
  cachedBindingSecret = `csrf-binding:${jwtSecret}`;
  return cachedBindingSecret;
}

const CSRF_BINDING_CACHE_MAX = 4096;
let csrfBindingCacheSecret: string | null = null;
const csrfBindingCache = new Map<string, string>();

function computeBinding(
  token: string,
  sessionId: string | null | undefined,
  secret: string,
): string {
  if (csrfBindingCacheSecret === null || !timingSafeStringEqual(csrfBindingCacheSecret, secret)) {
    csrfBindingCache.clear();
    csrfBindingCacheSecret = secret;
  }
  const cacheKey = `${token}\0${sessionId || CSRF_BINDING_ANONYMOUS}`;
  const cached = csrfBindingCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const digest = createHmac("sha256", secret)
    .update(`v1:${token}:${sessionId || CSRF_BINDING_ANONYMOUS}`)
    .digest("base64url");
  if (csrfBindingCache.size >= CSRF_BINDING_CACHE_MAX) {
    const oldest = csrfBindingCache.keys().next().value;
    if (oldest !== undefined) csrfBindingCache.delete(oldest);
  }
  csrfBindingCache.set(cacheKey, digest);
  return digest;
}

function readBinding(cookies: CsrfCookieJar, isSecure: boolean): string | undefined {
  return cookies.get(bindingCookieName(isSecure));
}

/**
 * Bindings computed during the current request but not yet visible to the
 * request's cookie reader (the response `Set-Cookie` lands after validation).
 * Keyed by the request-scoped cookies object and dropped by GC with the request.
 */
const pendingBindings = new WeakMap<object, string>();

function writeBinding(cookies: CsrfCookieJar, isSecure: boolean, value: string): void {
  cookies.set(
    bindingCookieName(isSecure),
    value,
    isSecure ? CSRF_BINDING_OPTS_SECURE : CSRF_BINDING_OPTS_INSECURE,
  );
  if (typeof cookies === "object" && cookies !== null) {
    pendingBindings.set(cookies, value);
  }
}

/**
 * Generates a new CSRF token and sets it as a cookie.
 *
 * When `sessionId` is supplied (login, 2FA, demo assignment), the companion
 * HttpOnly cookie carries `HMAC(token + sessionId)`.
 */
export function generateCsrfToken(
  cookies: CsrfCookieJar,
  isSecure: boolean,
  sessionId?: string | null,
): string {
  const token = generateSecureToken(CSRF_TOKEN_LENGTH);

  cookies.set(
    tokenCookieName(isSecure),
    token,
    isSecure ? CSRF_COOKIE_OPTS_SECURE : CSRF_COOKIE_OPTS_INSECURE,
  );
  const secret = resolveBindingSecret();
  if (secret) {
    writeBinding(cookies, isSecure, computeBinding(token, sessionId, secret));
  }
  return token;
}

/**
 * Ensures a CSRF token exists in the cookies, generating one only if missing.
 *
 * An existing binding is never overwritten here: the early auth middleware runs
 * before the session is resolved, so it must not downgrade a session-bound
 * signature to the anonymous one.
 */
export function ensureCsrfToken(cookies: CsrfCookieJar, isSecure: boolean): string | null {
  const cookieName = tokenCookieName(isSecure);
  let token = cookies.get(cookieName);

  if (!token) {
    token = generateCsrfToken(cookies, isSecure);
  }

  const secret = resolveBindingSecret();
  if (secret && !readBinding(cookies, isSecure)) {
    writeBinding(cookies, isSecure, computeBinding(token, null, secret));
  }
  return token;
}

export interface CsrfBindOptions {
  /**
   * Trusted caller (login / session rotation) may replace a binding that
   * belongs to another session. Default `false`: only a missing or anonymous
   * binding is upgraded, so a stale in-flight request cannot downgrade a
   * rotation that already completed.
   */
  rebind?: boolean;
}

/**
 * Binds the current CSRF token to `sessionId` without rotating the raw token.
 *
 * This is the rotation-safe half of the design: the header value in a parallel
 * tab stays valid, while the HttpOnly signature moves to the new session.
 */
export function bindCsrfToSession(
  cookies: CsrfCookieJar,
  isSecure: boolean,
  sessionId: string | null | undefined,
  options?: CsrfBindOptions,
): string | null {
  // Bind only an existing token: the auth middleware establishes it on the
  // request before login/rotation runs. Never mint one from a partial test jar.
  const token = cookies.get(tokenCookieName(isSecure));
  if (!token || typeof cookies.set !== "function") return token ?? null;

  const secret = resolveBindingSecret();
  if (!secret) return token;

  const existing = readBinding(cookies, isSecure);
  const expected = computeBinding(token, sessionId, secret);
  if (existing && timingSafeStringEqual(existing, expected)) return token;

  if (existing && !options?.rebind) {
    // Safe upgrade only: an anonymous binding may become session-bound, but a
    // different session's binding is left untouched (rotation owns replacement).
    const anonymous = computeBinding(token, null, secret);
    if (!timingSafeStringEqual(existing, anonymous)) return token;
  }

  writeBinding(cookies, isSecure, expected);
  return token;
}

/**
 * Validates a CSRF token against the cookie value with constant-time comparison,
 * then verifies the session-bound HMAC signature.
 *
 * The token is intentionally NOT consumed: it stays valid for the cookie
 * lifetime (24h), so parallel tabs may present the same value.
 *
 * A missing binding cookie is accepted only when this request already computed
 * one (the response `Set-Cookie` is not visible to the request cookie reader);
 * that covers a deploy-time upgrade without an unsigned window. Any other
 * missing binding, and every invalid signature, fails closed.
 */
export function validateCsrfToken(
  cookies: CsrfCookieJar,
  tokenToValidate?: string,
  isSecure?: boolean,
  sessionId?: string | null,
): boolean {
  const secure = isSecure === true;
  const cookieToken = cookies.get(tokenCookieName(secure));

  if (!cookieToken || !tokenToValidate) {
    return false;
  }

  // Constant-time comparison (length padding included) — never short-circuit on
  // a length mismatch, which would leak the expected token length.
  if (!timingSafeStringEqual(cookieToken, tokenToValidate)) {
    return false;
  }

  const secret = resolveBindingSecret();
  if (!secret) return true;

  const binding =
    readBinding(cookies, secure) ??
    (typeof cookies === "object" && cookies !== null ? pendingBindings.get(cookies) : undefined);
  if (!binding) return false;

  // The session cookie is the binding input. Read it here so validation works
  // for API routes, lanes, and remote handlers without every call site passing
  // the session id (and so an expired session still passes the CSRF check, then
  // fails authentication as it should).
  const boundSessionId = sessionId ?? readSessionCookie(cookies, secure) ?? null;
  const expected = computeBinding(cookieToken, boundSessionId, secret);
  return timingSafeStringEqual(binding, expected);
}

/**
 * Middleware to validate CSRF token for state-changing operations
 */
export function validateCsrfForRequest(
  cookies: CsrfCookieJar,
  request: Request,
  isSecure: boolean,
): { isValid: boolean; error?: string } {
  if (CSRF_SAFE_METHODS.has(request.method)) {
    return CSRF_RESULT_VALID;
  }

  // 🚀 SAME-ORIGIN FAST-PATH: SvelteKit's built-in CSRF already blocks cross-origin
  // requests. The custom X-CSRF-Token check is an additional defense layer for
  // cross-origin requests. Same-origin requests can skip the custom check.
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (origin && host) {
    if (origin === `http://${host}` || origin === `https://${host}`) {
      return CSRF_RESULT_VALID;
    }
    try {
      const originUrl = new URL(origin);
      if (originUrl.host === host) {
        return CSRF_RESULT_VALID;
      }
      // Restrict cross-port/cross-name loopback convenience to an explicit dev or
      // test signal. `NODE_ENV !== "production"` would enable it when NODE_ENV is
      // unset — the same fail-open the health/trace gates removed.
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
        ?.env;
      const devLoopbackAllowed = env?.NODE_ENV === "development" || resolveTestMode(env);
      if (devLoopbackAllowed && isLoopbackHost(originUrl.host) && isLoopbackHost(host)) {
        return CSRF_RESULT_VALID;
      }
    } catch {
      // Malformed origin — fall through to token check
    }
  }

  // 🚀 REFERER FALLBACK: When Origin header is absent (e.g., some FormData/fetch
  // combinations), check Referer against the Host.
  if (!origin && host) {
    const referer = request.headers.get("referer");
    if (referer) {
      if (
        referer === `http://${host}/` ||
        referer === `https://${host}/` ||
        referer.startsWith(`http://${host}/`) ||
        referer.startsWith(`https://${host}/`)
      ) {
        return CSRF_RESULT_VALID;
      }
      try {
        const refererUrl = new URL(referer);
        if (refererUrl.host === host) {
          return CSRF_RESULT_VALID;
        }
      } catch {
        // Malformed referer — fall through to token check
      }
    }
  }

  // Get token from header
  const csrfToken = request.headers.get(CSRF_TOKEN_HEADER);
  if (!csrfToken) {
    return CSRF_RESULT_TOKEN_REQUIRED;
  }

  if (!validateCsrfToken(cookies, csrfToken, isSecure)) {
    return CSRF_RESULT_TOKEN_INVALID;
  }

  return CSRF_RESULT_VALID;
}
