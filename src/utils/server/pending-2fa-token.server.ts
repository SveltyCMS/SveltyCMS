/**
 * @file src/utils/server/pending-2fa-token.server.ts
 * @description Short-lived signed token that chains a TOTP challenge to a PRIOR
 * password login (prevents passwordless 2FA brute-force).
 *
 * 🛡️ HARDENING: `verify2FA` previously accepted (userId, code) with no password
 * proof — anyone who knew a user id could brute-force a 6-digit TOTP. The login
 * flow now issues a signed, expiring token on the requires2FA branch; the TOTP
 * code is only accepted together with that token.
 *
 * The HMAC sign/verify core lives in hmac-token.server.ts (shared with
 * session-reauth.server.ts); this module contributes its token domain
 * (`pending2fa`) and secret source (settings first, `JWT_SECRET_KEY` env
 * fallback).
 */

import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { signHmacToken, verifyHmacToken } from "@utils/server/hmac-token.server";

export const PENDING_2FA_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Login factor that produced the pending challenge. It travels inside the
 * signed token so the session minted after TOTP never claims a factor the
 * user did not actually perform (`pwd` password, `otp` magic link/token,
 * `oauth` federated login).
 */
export type Pending2faMethod = "pwd" | "otp" | "oauth";

export const PENDING_2FA_METHODS: readonly Pending2faMethod[] = ["pwd", "otp", "oauth"];

function pending2faSecret(): string {
  const secret = getPrivateSettingSync("JWT_SECRET_KEY");
  return String(secret || process.env.JWT_SECRET_KEY || "");
}

export function signPending2faToken(userId: string, method: Pending2faMethod = "pwd"): string {
  const exp = Date.now() + PENDING_2FA_TTL_MS;
  return signHmacToken("pending2fa", [userId, method], exp, pending2faSecret());
}

/**
 * Returns the login factor bound to a valid token for this user, or `null`
 * when the token is missing, expired, tampered, or bound to another user.
 */
export function readPending2faMethod(
  token: string | null | undefined,
  userId: string,
): Pending2faMethod | null {
  for (const method of PENDING_2FA_METHODS) {
    if (
      verifyHmacToken(token, "pending2fa", [userId, method], PENDING_2FA_TTL_MS, pending2faSecret())
    ) {
      return method;
    }
  }
  return null;
}

export function verifyPending2faToken(token: string | null | undefined, userId: string): boolean {
  return readPending2faMethod(token, userId) !== null;
}
