/**
 * @file src/databases/auth/session-user.ts
 * @description Credential-free session user snapshots and session anomaly evaluation.
 *
 * Responsibilities:
 * - Stripping credential material (password hash, TOTP secret, backup codes,
 *   reset tokens, OAuth refresh tokens, trusted-device fingerprints) from user
 *   objects before they enter the L1/L2 session caches or the in-memory/Redis
 *   session store.
 * - Pure evaluation of session anomalies (IP / user-agent drift) and the
 *   risk action that drift produces (log an IP change, step up on a new browser).
 *
 * ### Features:
 * - zero-allocation fast path (returns the original reference when no
 *   sensitive field is present)
 * - defense-in-depth: applied at every session cache/store write boundary
 * - pure anomaly evaluation (no I/O, fully unit-testable)
 */

/** Credential / secret fields that must never ride in session caches or stores. */
const SESSION_USER_SENSITIVE_FIELDS = [
  "password", // argon2id hash
  "passwordHash", // alias if returned by any adapter
  "totpSecret", // TOTP seed (encrypted at rest, but never cached)
  "backupCodes", // 2FA recovery codes (hashed, but never cached)
  "resetToken", // password-reset token
  "resetRequestedAt", // reset flow timing metadata
  "googleRefreshToken", // OAuth refresh token
  "twoFactorTrustedDevices", // trusted-device fingerprints
  "authenticators", // WebAuthn credential public keys & counters
] as const;

export type SensitiveUserField = (typeof SESSION_USER_SENSITIVE_FIELDS)[number];

const SENSITIVE_SET = new Set<string>(SESSION_USER_SENSITIVE_FIELDS);
const CLIENT_HIDDEN_SET = new Set<string>([
  ...SESSION_USER_SENSITIVE_FIELDS,
  "failedAttempts",
  "lockoutUntil",
  // Pending-2FA setup state is server-side enrollment bookkeeping — never
  // part of a client-facing user payload.
  "twoFactorPending",
]);

function stripFields<T extends object>(user: T, blocked: Set<string>): T {
  if (!user || typeof user !== "object") return user;
  const userRec = user as Record<string, unknown>;
  let needsCopy = false;
  for (const field of blocked) {
    if (Object.hasOwn(userRec, field) && userRec[field] !== undefined) {
      needsCopy = true;
      break;
    }
  }
  if (!needsCopy) return user;

  // Build clean object without delete operator to preserve V8 fast-mode hidden class
  const safe: Record<string, unknown> = {};
  for (const key in userRec) {
    if (Object.hasOwn(userRec, key) && !blocked.has(key)) {
      safe[key] = userRec[key];
    }
  }
  return safe as T;
}

/**
 * Returns a shallow copy of the user with all credential material removed.
 * When the user carries no sensitive fields the ORIGINAL reference is returned
 * — the hot path (session cache hits) stays allocation-free.
 */
export function toSafeSessionUser<T extends object>(user: T): T {
  return stripFields(user, SENSITIVE_SET);
}

/**
 * Returns a copy of a user record safe to return over HTTP / GraphQL / admin
 * table responses: removes all credential material plus lockout counters.
 */
export function sanitizeUserForClient<T>(user: T): T {
  if (!user || typeof user !== "object") return user;
  if (Array.isArray(user)) {
    return user.map((item) => sanitizeUserForClient(item)) as unknown as T;
  }
  const rec = user as Record<string, unknown>;
  if ("success" in rec && "data" in rec && rec.data && typeof rec.data === "object") {
    return {
      ...rec,
      data: sanitizeUserForClient(rec.data),
    } as unknown as T;
  }
  return stripFields(user as object, CLIENT_HIDDEN_SET) as T;
}

/**
 * Detects session context drift (IP or user-agent change) between the stored
 * session record and the current request. Values are normalized (trimmed,
 * lower-cased) and only a non-empty stored value triggers a comparison, so
 * sessions created before device capture simply never flag.
 */
export function evaluateSessionAnomaly(options: {
  currentIp?: string | null;
  currentUserAgent?: string | null;
  storedIp?: string | null;
  storedUserAgent?: string | null;
}): { ipChanged: boolean; userAgentChanged: boolean } {
  const { currentIp, currentUserAgent, storedIp, storedUserAgent } = options;

  let ipChanged = false;
  if (storedIp && currentIp) {
    const sIp = storedIp.trim().toLowerCase();
    const cIp = currentIp.trim().toLowerCase();
    ipChanged = sIp.length > 0 && cIp.length > 0 && sIp !== cIp;
  }

  let userAgentChanged = false;
  if (storedUserAgent && currentUserAgent) {
    const sUa = storedUserAgent.trim().toLowerCase();
    const cUa = currentUserAgent.trim().toLowerCase();
    userAgentChanged = sUa.length > 0 && cUa.length > 0 && sUa !== cUa;
  }

  return { ipChanged, userAgentChanged };
}

/**
 * What the session layer does with a drift result.
 *
 * A user-agent change is a different browser on a live session, so mutations
 * require a fresh sign-in. An IP change alone is logged: mobile networks and
 * CGNAT rotate addresses without a new browser. Empty stored values stay
 * `allow` so sessions created before device capture are not challenged.
 */
export type SessionRiskAction = "allow" | "log" | "step-up";

export function decideSessionRisk(drift: {
  ipChanged: boolean;
  userAgentChanged: boolean;
}): SessionRiskAction {
  if (drift.userAgentChanged) return "step-up";
  if (drift.ipChanged) return "log";
  return "allow";
}

/**
 * Fast-path check for session risk step-up.
 * Step-up is required if and only if the stored user-agent was recorded
 * and the current request's user-agent differs from it.
 */
export function isSurfaceStepUp(
  currentUserAgent?: string | null,
  storedUserAgent?: string | null,
): boolean {
  if (!storedUserAgent || !currentUserAgent) return false;
  if (storedUserAgent === currentUserAgent) return false;
  const sUa = storedUserAgent.trim().toLowerCase();
  const cUa = currentUserAgent.trim().toLowerCase();
  return sUa.length > 0 && cUa.length > 0 && sUa !== cUa;
}

/**
 * Authentication Methods References (RFC 8176) evaluation helpers.
 *
 * Supported AMR identifiers:
 * - "pwd": Username & password authentication
 * - "mfa": Interactive multi-factor authentication (e.g., TOTP or backup code)
 * - "webauthn": Hardware-backed passkey or FIDO2 key
 * - "trusted_device": Device-token trust bypass
 */
export interface SessionAuthContext {
  amr?: string[];
  mfaVerifiedAt?: string;
}

/**
 * Returns true if the session carries an interactive second factor
 * ("mfa" or "webauthn"). Note: "trusted_device" alone is not interactive MFA.
 */
export function isSessionMfaActive(
  sessionOrAmr?: SessionAuthContext | string[] | null,
  maxAgeMs?: number,
): boolean {
  if (!sessionOrAmr) return false;

  let amr: string[] | undefined;
  let mfaVerifiedAt: string | undefined;

  if (Array.isArray(sessionOrAmr)) {
    amr = sessionOrAmr;
  } else {
    amr = sessionOrAmr.amr;
    mfaVerifiedAt = sessionOrAmr.mfaVerifiedAt;
  }

  if (!amr || (!amr.includes("mfa") && !amr.includes("webauthn"))) {
    return false;
  }

  // If a max age was specified, verify freshness of mfaVerifiedAt
  if (maxAgeMs && maxAgeMs > 0 && mfaVerifiedAt) {
    const verifiedTime = new Date(mfaVerifiedAt).getTime();
    if (Number.isNaN(verifiedTime) || Date.now() - verifiedTime > maxAgeMs) {
      return false;
    }
  }

  return true;
}

/**
 * Derives default AMR array for a newly authenticated session.
 */
export function deriveSessionAmr(options: {
  isMfaVerified?: boolean;
  usedTrustedDevice?: boolean;
}): string[] {
  const amr: string[] = ["pwd"];
  if (options.isMfaVerified) {
    amr.push("mfa");
  } else if (options.usedTrustedDevice) {
    amr.push("trusted_device");
  }
  return amr;
}
