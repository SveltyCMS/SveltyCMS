/**
 * @file src/databases/auth/magic-link.ts
 * @description Passwordless magic-link token creation and email delivery.
 *
 * ### Features:
 * - magic_link token issuance via auth.createToken()
 * - SMTP-aware email dispatch with dev fallback logging
 * - audit trail integration
 */
import { withSystemScope } from "@src/databases/system-tenant-scope";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

import type { RequestEvent } from "@sveltejs/kit";
import type { ISODateString, DatabaseId } from "@src/content/types";
import type { User } from "@src/databases/auth/types";
import { auth, dbInitPromise } from "@src/databases/db";
import { resolveLoginMfaPolicy } from "@utils/server/mfa-policy.server";
import {
  AUTH_HOOK_DENIED_MESSAGE,
  runAfterAuthenticateHooks,
} from "@src/databases/auth/auth-hooks.server";
import { signPending2faToken } from "@src/utils/server/pending-2fa-token.server";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { getClientIp } from "@utils/hook-utils";
import { sendMail } from "@utils/email.server";
import { publicEnv } from "@src/stores/global-settings.svelte";
import { logger } from "@utils/logger";
import { normalizeEmail } from "@utils/normalize-email";
import { verifyDummyPassword } from "@utils/security/crypto";
import { bindCsrfToSession } from "@utils/security/csrf-utils";
import { dateToISODateString, nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

const MAGIC_LINK_TTL_MS = 15 * 60 * 1000;

/** Fail closed to getClientIp's 0.0.0.0 fallback when the caller cannot resolve the peer. */
const unavailableClientAddress = (): string => {
  throw new Error("client address unavailable");
};

/**
 * The sign-in URL carries a live token, so returning it in a response is an
 * account-takeover primitive for anyone who can read that response (the
 * reset-link class of bug). Opt-in only, never in production builds — dev
 * diagnostics must be requested explicitly via the environment.
 */
export function isDevLinkResponseAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.NODE_ENV !== "production" && env.ALLOW_MAGIC_LINK_IN_RESPONSE === "true";
}

export interface MagicLinkSendResult {
  sent: boolean;
  smtpConfigured: boolean;
  /** Dev-only fallback when SMTP is unavailable */
  devLink?: string;
}

/**
 * Creates a magic_link token and sends the sign-in email when the user exists.
 * Always returns without leaking account existence.
 */
export async function sendMagicLinkForEmail(
  event: RequestEvent,
  email: string,
): Promise<MagicLinkSendResult> {
  let smtpConfigured = false;
  try {
    const { dbAdapter } = await loadDbModule();
    const smtpHost = await dbAdapter.system.preferences.get<string>("SMTP_HOST", {
      scope: "system",
    });
    smtpConfigured = !!(smtpHost?.success && smtpHost.data);
  } catch {
    // ignore
  }

  if (!auth) {
    return { sent: false, smtpConfigured };
  }

  let devLink: string | undefined;

  try {
    const user = await auth.checkUser({ email });
    if (user?._id) {
      const exp = new Date(Date.now() + MAGIC_LINK_TTL_MS);
      const token = await auth.createToken({
        user_id: user._id,
        expires: dateToISODateString(exp) as ISODateString,
        type: "magic_link",
      });

      auditLogService
        .log(
          "Magic Link requested",
          { id: user._id, email: user.email, ip: getClientIp(event) },
          { type: "user", id: user._id },
          AuditEventType.MAGIC_LINK_REQUESTED,
        )
        .catch(() => {
          logger.debug("Audit log write for magic link request failed silently");
        });

      const origin = new URL(event.request.url).origin;
      const baseUrl = publicEnv.HOST_PROD || origin;
      const magicLink = `${baseUrl}/login?magic_token=${token}&email=${encodeURIComponent(email)}`;
      // Opt-in only (see isDevLinkResponseAllowed) — the key is omitted entirely
      // otherwise, so no downstream spread can leak the link.
      if (isDevLinkResponseAllowed()) {
        devLink = magicLink;
      }

      sendMail({
        recipientEmail: email,
        subject: "Sign in to SveltyCMS",
        templateName: "magic-link",
        props: { email, magicLink, expiresInMinutes: 15 },
        languageTag: "en" as any,
      })
        .then((res) => {
          if (!res.success || res.dev_mode) {
            logger.warn(`[DEVELOPMENT/NO-SMTP] Magic Link for ${user.email}: ${magicLink}`);
          }
        })
        .catch(() => {
          logger.warn(`[DEVELOPMENT/NO-SMTP] Magic Link for ${user.email}: ${magicLink}`);
        });
    } else {
      // 🛡️ TIMING DEFENSE (CWE-208): prevent email enumeration via response timing
      await verifyDummyPassword("dummy-password");
    }
  } catch {
    // uniform response — no account enumeration
  }

  return {
    sent: true,
    smtpConfigured,
    ...(devLink ? { devLink } : {}),
  };
}

export type VerifyMagicLinkResult =
  | { success: true; redirectPath: string; requires2FA?: false }
  | { success: false; requires2FA?: false; message: string }
  | {
      success: false;
      requires2FA: true;
      userId: string;
      pending2faToken: string;
      message: string;
    };

/**
 * Verifies a magic link token, consumes it, creates a session, and sets the session cookie.
 * Called from the login page load function when magic_token query param is present.
 */
export async function verifyMagicLink({
  token,
  email,
  cookies,
  request,
  isSecure,
  getClientAddress = unavailableClientAddress,
  userLanguage = "en",
}: {
  token: string;
  email: string;
  cookies: {
    get(name: string): string | undefined;
    set(name: string, value: string, opts?: Record<string, unknown>): void;
  };
  request: { headers: Headers };
  /** HTTPS request ⇒ `__Host-` cookie name and `SameSite=Strict` (see createSessionCookie). */
  isSecure?: boolean;
  /** Resolved client address for the audit trail (falls back to 0.0.0.0). */
  getClientAddress?: () => string;
  userLanguage?: string;
}): Promise<VerifyMagicLinkResult> {
  await dbInitPromise;
  if (!auth) return { success: false, message: "Authentication system unavailable." };

  try {
    const user = await auth.checkUser({ email: normalizeEmail(email) });
    if (!user?._id) {
      return {
        success: false,
        message: "No account found with that email address.",
      };
    }
    if (user.blocked) {
      return {
        success: false,
        message: "Your account has been suspended. Please contact an administrator.",
      };
    }

    const consumeResult = await auth.consumeToken(token, user._id, "magic_link");
    if (!consumeResult.status) {
      return {
        success: false,
        message: consumeResult.message || "Invalid or expired magic link.",
      };
    }

    const hookIp = getClientIp({ request, cookies, getClientAddress, locals: {} });
    const authHookResult = await runAfterAuthenticateHooks({
      user: user as User,
      method: "magic_link",
      ip: hookIp,
      userAgent: request.headers.get("user-agent") || "",
      tenantId: (user as { tenantId?: string | null }).tenantId ?? null,
    });
    if (authHookResult?.deny) {
      return {
        success: false,
        message: authHookResult.message || AUTH_HOOK_DENIED_MESSAGE,
      };
    }

    // A magic link proves the email inbox, not a second factor. Enrolled or
    // role-mandated MFA users must complete the interactive TOTP challenge via
    // verify2FA instead of receiving a full session here (CWE-288).
    const policy = await resolveLoginMfaPolicy(user as User);
    if (policy.requires2FA || authHookResult?.requires2FA === true) {
      return {
        success: false,
        requires2FA: true,
        userId: String(user._id),
        pending2faToken: signPending2faToken(String(user._id), "otp"),
        message: "2FA required",
      };
    }

    // Success! Create session with an explicit non-MFA AMR (magic link is not a second factor)
    const session = await auth.createSession({
      user_id: user._id as DatabaseId,
      expires: dateToISODateString(new Date(Date.now() + 24 * 60 * 60 * 1000)),
      amr: ["otp"],
    });
    const sessionCookie = auth.createSessionCookie(session._id as DatabaseId, isSecure);
    cookies.set(sessionCookie.name, sessionCookie.value, {
      ...(sessionCookie.attributes as Record<string, unknown>),
      path: "/",
    });
    bindCsrfToSession(cookies, isSecure === true, session._id, { rebind: true });

    // Update user last active status and auth method
    auth
      .updateUserAttributes(
        user._id as any,
        {
          lastAuthMethod: "magic_link",
          lastActiveAt: nowISODateString() as any,
        },
        withSystemScope("bootstrap"),
      )
      .catch(() => {
        logger.debug("Magic link user attribute update failed silently");
      });

    auditLogService
      .log(
        "Magic Link login success",
        {
          id: user._id,
          email: user.email,
          ip: hookIp,
        },
        { type: "user", id: user._id },
        AuditEventType.MAGIC_LINK_SUCCESS,
      )
      .catch(() => {
        logger.debug("Audit log write for magic link success failed silently");
      });

    const { getCachedFirstCollectionPath } = await import("@utils/server/collection-utils.server");
    const finalCollectionPath = await getCachedFirstCollectionPath(
      userLanguage as any,
      ((user as { tenantId?: string | null }).tenantId as string | null) ?? null,
    );
    return {
      success: true,
      redirectPath: finalCollectionPath ?? "/config/collectionbuilder",
    };
  } catch (err: any) {
    logger.error("Magic link verification error:", err.message);
    return { success: false, message: "Magic link authentication failed." };
  }
}
