/**
 * @file src/databases/auth/mfa-policy.ts
 * @description Pure MFA policy predicates shared by login flows, session guards and security gates.
 *
 * ### Features:
 * - Interactive second-factor AMR predicate (`mfa` / `webauthn`)
 * - Role-mandated MFA login decision (`requiresSecondFactorForLogin`)
 * - No database or SvelteKit imports — safe for unit, corpus and mutation tests
 */
import { isMfaRequiredForUser } from "./permissions";
import type { Role, User } from "./types";

/**
 * RFC 8176 / WebAuthn interactive second-factor proofs. `trusted_device`,
 * `pwd`, `otp`, magic-link and federated markers are NOT interactive MFA for
 * an already authenticated session.
 */
export function hasInteractiveMfaAmr(amr?: readonly string[] | null): boolean {
  return Boolean(amr && (amr.includes("mfa") || amr.includes("webauthn")));
}

/**
 * A login step must challenge for a second factor when the user has TOTP/
 * WebAuthn enrolled OR any assigned role has `mfaRequired: true`.
 */
export function requiresSecondFactorForLogin(
  user: Partial<User> | null | undefined,
  roles: Role[] = [],
): boolean {
  if (!user) return false;
  return Boolean(user.is2FAEnabled) || isMfaRequiredForUser(user as User, roles);
}

/**
 * Whether a session's AMR satisfies a role-mandated MFA policy.
 */
export function roleMfaRejectsSessionAmr(
  user: Partial<User> | null | undefined,
  roles: Role[] = [],
  sessionAmr?: readonly string[] | null,
): boolean {
  if (!user) return false;
  return isMfaRequiredForUser(user as User, roles) && !hasInteractiveMfaAmr(sessionAmr);
}
