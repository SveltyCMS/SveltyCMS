/**
 * @file src/utils/security/csrf-utils.ts
 * @description CSRF protection utilities implementing the double-submit cookie pattern.
 *
 * Features:
 * - CSPRNG token generation (256-bit `generateSecureToken`)
 * - Constant-time cookie/header comparison (`timingSafeStringEqual`)
 * - `__Host-` cookie prefix on HTTPS; plain name on HTTP (browsers reject
 *   `__Host-` cookies that are not Secure and scoped to path `/`)
 * - Stateless validation for the cookie lifetime — the token is not consumed,
 *   so parallel tabs may present the same value
 * - Same-origin fast path plus Origin/Referer fallback, and double-submit
 *   verification for cross-origin state-changing requests
 */

import { generateSecureToken, timingSafeStringEqual } from "@utils/native-utils";
import { resolveTestMode } from "@utils/security/test-mode";
import type { Cookies } from "@sveltejs/kit";

export const CSRF_TOKEN_COOKIE_NAME = "csrf_token";
export const CSRF_TOKEN_HEADER = "X-CSRF-Token";
const CSRF_TOKEN_LENGTH = 32; // 256 bits
const CSRF_COOKIE_NAME_INSECURE = CSRF_TOKEN_COOKIE_NAME;
const CSRF_COOKIE_NAME_SECURE = "__Host-" + CSRF_TOKEN_COOKIE_NAME;
const CSRF_COOKIE_MAX_AGE = 60 * 60 * 24; // 24 hours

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

/**
 * Generates a new CSRF token and sets it as a cookie
 */
export function generateCsrfToken(cookies: Cookies, isSecure: boolean): string {
  const token = generateSecureToken(CSRF_TOKEN_LENGTH);

  cookies.set(
    isSecure ? CSRF_COOKIE_NAME_SECURE : CSRF_COOKIE_NAME_INSECURE,
    token,
    isSecure ? CSRF_COOKIE_OPTS_SECURE : CSRF_COOKIE_OPTS_INSECURE,
  );
  return token;
}

/**
 * Ensures a CSRF token exists in the cookies, generating one only if missing.
 */
export function ensureCsrfToken(cookies: Cookies, isSecure: boolean): string | null {
  const cookieName = isSecure ? CSRF_COOKIE_NAME_SECURE : CSRF_COOKIE_NAME_INSECURE;
  const existing = cookies.get(cookieName);

  if (!existing) {
    return generateCsrfToken(cookies, isSecure);
  }
  return existing;
}

/**
 * Validates a CSRF token against the cookie value with constant-time comparison.
 *
 * The token is intentionally NOT consumed: it stays valid for the cookie
 * lifetime (24h). Single-use rotation made the first of two parallel requests
 * (second tab, concurrent mutations) invalidate the value still held by the
 * other one. The double-submit defense does not require one-time tokens — the
 * non-httpOnly cookie is SameSite=Strict and the value carries 256 bits of
 * entropy, so an attacker who cannot read the cookie cannot forge the header.
 */
export function validateCsrfToken(
  cookies: Cookies,
  tokenToValidate?: string,
  isSecure?: boolean,
): boolean {
  const cookieName = isSecure ? CSRF_COOKIE_NAME_SECURE : CSRF_COOKIE_NAME_INSECURE;
  const cookieToken = cookies.get(cookieName);

  if (!cookieToken || !tokenToValidate) {
    return false;
  }

  // Constant-time comparison (length padding included) — never short-circuit on
  // a length mismatch, which would leak the expected token length.
  return timingSafeStringEqual(cookieToken, tokenToValidate);
}

/**
 * Middleware to validate CSRF token for state-changing operations
 */
export function validateCsrfForRequest(
  cookies: Cookies,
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
