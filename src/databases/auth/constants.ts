/**
 * @file src/databases/auth/constants.ts
 * @description Authentication constants that are safe to import on both client and server
 *
 * This file contains constants that don't depend on server-side modules
 * and can be safely imported in client-side code.
 */

import {
  HOST_SESSION_COOKIE_NAME,
  SECURE_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  readSessionCookie,
  readSessionIdFromCookieHeader,
  clearAllSessionCookies,
  type CookieReader,
  type CookieDeleter,
} from "@src/utils/security/session-cookie";
import { resolveTestMode } from "@utils/security/test-mode";

export {
  SESSION_COOKIE_NAME,
  HOST_SESSION_COOKIE_NAME,
  SECURE_SESSION_COOKIE_NAME,
  readSessionCookie,
  readSessionIdFromCookieHeader,
  clearAllSessionCookies,
  type CookieReader,
  type CookieDeleter,
};

/**
 * Whether the request should use Secure / __Host- session cookies.
 *
 * IMPORTANT: CI and local E2E use http://127.0.0.1:4173. The old check
 * `hostname !== "localhost"` treated 127.0.0.1 as secure, which set
 * `Secure; __Host-auth_sessions` over plain HTTP. Browsers then drop the
 * cookie → empty storageState and 401s on authenticated routes.
 *
 * Secure only when:
 * - protocol is https:, OR
 * - production AND host is not a loopback name
 */
export function isSecureCookieContext(
  protocol: string,
  hostname: string,
  opts?: { forceInsecure?: boolean },
): boolean {
  if (opts?.forceInsecure) return false;
  if (protocol === "https:") return true;
  const host = (hostname || "").toLowerCase();
  const isLoopback =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost");
  if (isLoopback) return false;
  // TEST_MODE / non-production: never force Secure cookies on http.
  // `resolveTestMode` keeps a stray production flag from disabling Secure.
  if (resolveTestMode(process.env) || process.env.NODE_ENV !== "production") {
    return false;
  }
  return true;
}

/**
 * Returns the session cookie name with the correct security prefix.
 *
 * - On secure connections (HTTPS or production non-localhost), uses the
 *   `__Host-` prefix per RFC 6265bis for subdomain isolation.
 * - On insecure connections (localhost/dev), uses the raw cookie name.
 *
 * **DO NOT hardcode cookie names anywhere else.** Use this function or
 * `SESSION_COOKIE_NAME` directly with the secure-prefix pattern.
 *
 * @param isSecure - Whether the connection is HTTPS or production
 * @returns The correctly prefixed session cookie name
 */
export function getSessionCookieName(isSecure: boolean): string {
  return isSecure ? `__Host-${SESSION_COOKIE_NAME}` : SESSION_COOKIE_NAME;
}

export const SESSION_COOKIE_VARIANTS = Object.freeze([
  { name: HOST_SESSION_COOKIE_NAME, isSecure: true },
  { name: SECURE_SESSION_COOKIE_NAME, isSecure: true },
  { name: SESSION_COOKIE_NAME, isSecure: false },
]);

/**
 * Generates a cryptographically secure random alphanumeric token with zero bias.
 *
 * Uses rejection sampling to eliminate the modulo bias present in simpler
 * implementations. Random bytes above 256 - (256 % charset.length) are discarded
 * and re-sampled, guaranteeing uniform distribution across all characters.
 *
 * For UUID-based tokens, consider `generateUUID()` (RFC 9562 v7) from `@utils/native-utils.ts`.
 *
 * @param length - Desired token length (default: 32, providing ~190 bits of entropy)
 * @returns Cryptographically secure random token with uniform distribution
 * @throws {Error} If crypto.getRandomValues is not available
 */
export function generateRandomToken(length = 32): string {
  const crypto = globalThis.crypto;
  if (!crypto?.getRandomValues) {
    throw new Error(
      "Cryptographically secure random number generator (crypto.getRandomValues) is not available in this environment",
    );
  }

  const charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const charsetLength = charset.length;
  // Maximum value that is a multiple of charsetLength (rejection sampling threshold)
  const maxValidByte = 256 - (256 % charsetLength);
  let result = "";

  while (result.length < length) {
    // Generate a batch of random bytes
    const batchSize = Math.min(64, (length - result.length) * 2);
    const bytes = crypto.getRandomValues(new Uint8Array(batchSize));

    for (let i = 0; i < batchSize && result.length < length; i++) {
      // Rejection sampling: discard biased values to ensure uniform distribution
      if (bytes[i] < maxValidByte) {
        result += charset[bytes[i] % charsetLength];
      }
    }
  }
  return result;
}

/**
 * Default session lifetime in hours when `SESSION_TTL_HOURS` is not configured.
 * The effective TTL is admin-configurable (System Settings → Security).
 */
export const SESSION_TTL_DEFAULT_HOURS = 24;

/**
 * Computes the session lifetime in milliseconds from the configured
 * `SESSION_TTL_HOURS` value (read via `getPrivateSettingSync` at the call
 * site). Falls back to {@link SESSION_TTL_DEFAULT_HOURS} when the setting is
 * unset or invalid. Pure — safe for client and server imports.
 */
export function sessionTtlMs(configuredHours?: unknown): number {
  const hours = Number(configuredHours) || SESSION_TTL_DEFAULT_HOURS;
  return hours * 60 * 60 * 1000;
}

export function generateTokenWithExpiry(expirationMinutes = 60): {
  token: string;
  expires: Date;
} {
  return {
    token: generateRandomToken(),
    expires: new Date(Date.now() + expirationMinutes * 60 * 1000),
  };
}

/**
 * Canonical administrator check.
 *
 * Authority is the server-owned `isAdmin` flag on the user row — never a role
 * name. `role` is a client-writable field (the user create/update APIs accept
 * it), so treating the literal strings `admin`/`super-admin` as authority was
 * an escalation: a tenant administrator could write one and be trusted by every
 * caller of this helper.
 *
 * The flag is derived from the assigned role ROW
 * (`reconcileRoleAssignment` in `user-attribute-update.server.ts`, which reads
 * `role.isAdmin`), and the cross-tenant decision is made by the single resolver
 * in `./system-admin.ts`. A missing role row therefore grants nothing.
 *
 * SQLite returns the flag as `1`/`"1"`; that dialect tolerance is the only
 * accepted non-boolean form.
 */
export function isAdmin(user: any): boolean {
  if (!user) return false;
  return user.isAdmin === true || user.isAdmin === 1 || user.isAdmin === "1";
}

/**
 * True when the principal is bound to a tenant.
 *
 * The tenant binding is written by the server at provisioning/session time and
 * is on the client-write denylist (`PRIVILEGED_USER_FIELDS` contains `tenantId`),
 * so it is the one placement signal a caller cannot forge in a request body.
 * Master/system-admin authority is decided in `./system-admin.ts`, which is the
 * single decision point shared by REST and GraphQL.
 */
export function isTenantScoped(user: any): boolean {
  const tenantId = user?.tenantId;
  return tenantId !== undefined && tenantId !== null && String(tenantId).trim() !== "";
}
