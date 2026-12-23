/**
 * @file src/utils/server/mfa-policy.server.ts
 * @description Shared role-mandated MFA policy resolution for login and session paths.
 *
 * ### Features:
 * - Single source for "does this login require an interactive second factor?"
 * - AMR predicate for interactive MFA (`mfa` / `webauthn`)
 * - Tenant-aware role catalog lookup that fails closed when the catalog is unavailable
 */
import type { BaseQueryOptions } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/content/types";
import { auth, dbAdapter } from "@src/databases/db";
import { isMfaRequiredForUser } from "@src/databases/auth/permissions";
import { hasInteractiveMfaAmr, requiresSecondFactorForLogin } from "@src/databases/auth/mfa-policy";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { logger } from "@utils/logger";
import { AppError } from "@utils/error-handling";

export { hasInteractiveMfaAmr };

export interface RoleMfaRequirement {
  mfaRequired: boolean;
  roles: Role[];
}

export interface LoginMfaPolicy extends RoleMfaRequirement {
  /** True when the login path must challenge for TOTP/WebAuthn before minting a session. */
  requires2FA: boolean;
  /** True when the requirement comes from the user's assigned role. */
  roleMfaRequired: boolean;
}

function failClosedMfaPolicy(message: string, cause?: unknown): never {
  throw new AppError(message, 503, "MFA_POLICY_UNAVAILABLE", cause);
}

function roleSource(): {
  getAllRoles?: (options?: BaseQueryOptions) => Promise<Role[]>;
} | null {
  if (auth && typeof auth.getAllRoles === "function") return auth;
  const adapterAuth = (dbAdapter as { auth?: { getAllRoles?: typeof auth.getAllRoles } } | null)
    ?.auth;
  if (adapterAuth && typeof adapterAuth.getAllRoles === "function") return adapterAuth;
  return null;
}

/**
 * Resolves whether ANY role assigned to the user mandates MFA.
 *
 * When `roles` is supplied it is used directly (callers that already loaded the
 * tenant catalog). Otherwise the role catalog is read through the tenant-scoped
 * auth source. A missing role source, a rejected lookup, or a malformed
 * (non-array) catalog throws a 503 `AppError` so login and session paths fail
 * closed instead of silently downgrading a role-mandated MFA requirement.
 */
export async function resolveRoleMfaRequirement(
  user: User | null | undefined,
  options: {
    roles?: Role[];
    tenantId?: DatabaseId | null;
  } = {},
): Promise<RoleMfaRequirement> {
  if (!user) return { mfaRequired: false, roles: [] };
  if (Array.isArray(options.roles)) {
    return { mfaRequired: isMfaRequiredForUser(user, options.roles), roles: options.roles };
  }

  const source = roleSource();
  if (!source?.getAllRoles) {
    logger.error(
      "[MFA] Role catalog source unavailable while resolving login MFA policy — failing closed",
      { userId: user._id },
    );
    return failClosedMfaPolicy(
      "Multi-factor authentication policy unavailable: role catalog is not initialized",
    );
  }

  const tenantId =
    options.tenantId !== undefined
      ? options.tenantId
      : ((user as { tenantId?: DatabaseId | null }).tenantId ?? null);
  const queryOptions: BaseQueryOptions =
    tenantId && tenantId !== "global" ? { tenantId } : withSystemScope("auth-bootstrap");

  let rawRoles: unknown;
  try {
    rawRoles = await source.getAllRoles(queryOptions);
  } catch (err) {
    logger.error("[MFA] Role lookup failed while resolving login MFA policy — failing closed", {
      userId: user._id,
      error: err instanceof Error ? err.message : String(err),
    });
    return failClosedMfaPolicy(
      "Multi-factor authentication policy unavailable: role catalog lookup failed",
      err,
    );
  }

  if (!Array.isArray(rawRoles)) {
    logger.error(
      "[MFA] Role catalog returned a malformed result while resolving login MFA policy — failing closed",
      { userId: user._id, receivedType: typeof rawRoles },
    );
    return failClosedMfaPolicy(
      "Multi-factor authentication policy unavailable: malformed role catalog response",
    );
  }

  const roles = rawRoles as Role[];
  return { mfaRequired: isMfaRequiredForUser(user, roles), roles };
}

/**
 * Single policy decision for a login step: the user needs a second factor when
 * TOTP/WebAuthn is enrolled OR their role mandates MFA.
 */
export async function resolveLoginMfaPolicy(
  user: User | null | undefined,
  options: {
    roles?: Role[];
    tenantId?: DatabaseId | null;
  } = {},
): Promise<LoginMfaPolicy> {
  const { mfaRequired, roles } = await resolveRoleMfaRequirement(user, options);
  return {
    roleMfaRequired: mfaRequired,
    requires2FA: requiresSecondFactorForLogin(user, roles),
    mfaRequired,
    roles,
  };
}
