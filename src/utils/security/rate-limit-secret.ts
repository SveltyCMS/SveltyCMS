/**
 * @file src/utils/security/rate-limit-secret.ts
 * @description Resolves the cookie-signing secret for the login rate limiter.
 *
 * Production fails closed: a missing, short (<32 bytes), or JWT-shared secret
 * throws instead of silently falling back to a predictable derivation. The
 * development fallback is deterministic for local reloads and never produces
 * the literal "undefined-ratelimit" string when no env is configured.
 */

const MIN_SECRET_LENGTH = 32;
const DEV_FALLBACK_BASE = "sveltycms-development-only";

export function resolveRateLimitSecret(
  env: Record<string, string | undefined> = process.env,
): string {
  const secret = env.RATE_LIMIT_SECRET;
  const isProduction = env.NODE_ENV === "production";

  if (isProduction) {
    if (!secret || secret.length < MIN_SECRET_LENGTH) {
      throw new Error("RATE_LIMIT_SECRET must be set and at least 32 bytes in production");
    }
    if (secret === env.JWT_SECRET_KEY) {
      throw new Error("RATE_LIMIT_SECRET must be distinct from JWT_SECRET_KEY in production");
    }
    return secret;
  }

  if (secret) return secret;
  const jwt = env.JWT_SECRET_KEY;
  const base = jwt && jwt.length >= MIN_SECRET_LENGTH ? jwt : DEV_FALLBACK_BASE;
  return `${base}-ratelimit`;
}
