/**
 * @file src/routes/api/[...path]/handlers/auth-2fa.ts
 * @description Two-Factor Authentication handlers (setup, enable/verify, verify,
 * disable, status, backup codes).
 */
import type { RequestEvent } from "@sveltejs/kit";
import { AppError, raise } from "@utils/error-handling";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId, ISODateString } from "@src/content/types";
import type { User } from "@src/databases/auth/types";
import { TwoFactorAuthService } from "@src/databases/auth/two-factor-auth";
import { primeSessionMemoryCache } from "@src/hooks/handle-authentication";
import { generateCsrfToken } from "@utils/security/csrf-utils";
import { sanitizeUserForClient } from "@src/databases/auth/session-user";
import { logger } from "@utils/logger";
import { buildDeviceFingerprint, getTrustedDeviceCookieConfig } from "@src/databases/auth/totp";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { verifyPending2faToken } from "@src/utils/server/pending-2fa-token.server";
import { getClientIp } from "@utils/hook-utils";
import { nowISODateString } from "@utils/date";
import { RateLimiter } from "@src/hooks/handle-rate-limit";
import { successResponse } from "./base";
import {
  enforceRateLimit,
  getCookieConfig,
  notAllowed,
  setSessionCookie,
  verifyCurrentUserPassword,
} from "./auth-shared";

// 🛡️ HARDENING: rate-limit the API TOTP challenge per client. A 6-digit code
// is brute-forceable without a gate — parity with the form-path twoFaLimiter.
const twoFaLimiter = new RateLimiter({
  IP: [10, "m"],
  IPUA: [10, "m"],
});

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
