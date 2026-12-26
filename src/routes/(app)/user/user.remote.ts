/**
 * @file src/routes/(app)/user/user.remote.ts
 * @description User remote functions — LocalCMS, no HTTP hop through /api.
 */

import { command, query, getRequestEvent } from "$app/server";
import * as v from "valibot";
import { buildUpdateProfileBody, mapActiveSessions } from "./user-remote-utils";
import { getRequestLocalCMS, remoteErrorMessage } from "@utils/server/request-cms.server";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { AppError, raise } from "@utils/error-handling";
import { verifyPassword as verifyPasswordHash } from "@src/databases/auth";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { RateLimiter } from "@utils/rate-limit/rate-limiter";
import { resolveTestMode } from "@utils/hook-utils";
import { isAdmin } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import { invalidateSessionCache } from "@src/databases/auth/session-cache";
import { resolveLoginMfaPolicy } from "@utils/server/mfa-policy.server";
import type { User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/content/types";

const updateProfileSchema = v.record(v.string(), v.unknown());
const passwordSchema = v.pipe(
  v.string(),
  v.trimmed("Password must not start or end with whitespace."),
  v.minLength(1),
  v.maxLength(1024),
);
const deleteUserSchema = v.pipe(
  v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  v.minLength(1),
  v.maxLength(100),
);
const revokeSessionSchema = v.object({
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  reauthToken: v.optional(v.pipe(v.string(), v.maxLength(2048))),
});

/** Remote password checks are a brute-force surface too; mirror the REST limiter. */
const passwordProofLimiter = new RateLimiter({ IP: [10, "m"], IPUA: [10, "m"] });

async function enforcePasswordProofLimit(event: ReturnType<typeof getRequestEvent>): Promise<void> {
  if (resolveTestMode(process.env)) return;
  if (await passwordProofLimiter.isLimited(event)) {
    try {
      event.setHeaders({ "Retry-After": "60" });
    } catch {
      // catch-allow: response headers are best-effort on an already-rejected request.
    }
    raise(
      429,
      "Too many password verification attempts. Please try again later.",
      "RATE_LIMIT_EXCEEDED",
    );
  }
}
const revokePasskeySchema = v.object({
  credentialID: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
});
const optionalEmptySchema = v.optional(v.unknown());
const verifyPasskeyRegisterSchema = v.object({
  attestation: v.looseObject({
    id: v.string(),
    rawId: v.string(),
    type: v.pipe(
      v.string(),
      v.check((val) => val === "public-key", "Invalid credential type"),
    ),
    response: v.looseObject({
      attestationObject: v.string(),
      clientDataJSON: v.string(),
    }),
  }),
});

export const updateProfile = command(
  updateProfileSchema,
  async (data): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      const event = getRequestEvent();
      getAuthenticatedUser(event.locals);
      const body = buildUpdateProfileBody(data);
      if (!body.user_id || body.user_id === "self") {
        const sessionId = event.locals.user?._id;
        if (sessionId) body.user_id = String(sessionId);
      }
      const { cms, tenantId } = await getRequestLocalCMS();
      const { applyUserAttributeUpdate } =
        await import("@utils/server/user-attribute-update.server");
      await applyUserAttributeUpdate(event, cms, tenantId as never, {
        user_id: body.user_id,
        newUserData: body.newUserData,
      });
      return { success: true, message: "Updated" };
    } catch (err) {
      return { success: false, error: remoteErrorMessage(err, "Update failed") };
    }
  },
);

export const verifyPassword = command(
  passwordSchema,
  async (password): Promise<{ valid: boolean }> => {
    const event = getRequestEvent();
    const user = event.locals.user;
    if (!user?._id || !password || typeof password !== "string") return { valid: false };
    await enforcePasswordProofLimit(event);
    try {
      const { cms, tenantId } = await getRequestLocalCMS();
      const freshResult = await cms.auth.getUserById(String(user._id), {
        tenantId: tenantId as never,
      });
      const freshUser = freshResult?.success ? freshResult.data : null;
      if (!freshUser?.password) return { valid: false };
      const valid = await verifyPasswordHash(freshUser.password, password);
      return { valid: !!valid };
    } catch {
      return { valid: false };
    }
  },
);

export const deleteUser = command(
  deleteUserSchema,
  async (userIds): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      const event = getRequestEvent();
      const caller = getAuthenticatedUser(event.locals);
      const canManage =
        event.locals.isAdmin === true ||
        isAdmin(caller) ||
        hasPermissionWithRoles(caller as User, "user:write", event.locals.roles ?? []);
      if (!canManage) throw new AppError("Forbidden", 403);
      const { cms, tenantId } = await getRequestLocalCMS();
      const { assertNonAdminTargetsForCaller } =
        await import("@utils/server/user-attribute-update.server");
      await assertNonAdminTargetsForCaller(cms, userIds.map(String), tenantId as never, caller);
      const result = await cms.auth.batchAction(userIds.map(String), "delete", {
        tenantId: tenantId as never,
      });
      if (!result.success) {
        return { success: false, error: result.message || "Delete failed" };
      }
      return { success: true, message: "Deleted" };
    } catch (err) {
      return { success: false, error: remoteErrorMessage(err, "Delete failed") };
    }
  },
);

// No input argument — use the no-schema `query(fn)` overload so the generated
// client signature is callable with `getActiveSessions()` (the `"unchecked"`
// overload types the argument as `unknown`, which TypeScript treats as required).
export const getActiveSessions = query(
  async (): Promise<{ sessions?: unknown[]; error?: string }> => {
    try {
      const event = getRequestEvent();
      const user = getAuthenticatedUser(event.locals);
      const { cms, tenantId } = await getRequestLocalCMS();
      const result = await cms.auth.getActiveSessions(String(user._id), {
        tenantId: tenantId as never,
      });
      if (!result.success) {
        return { error: result.message || "Failed to load sessions" };
      }
      const currentSessionId = String(
        event.locals.session_id ?? readSessionCookie(event.cookies) ?? "",
      );
      // Sessions come back as strongly-typed `Session`, but the view model reads
      // optional legacy fields (ip/updatedAt/createdAt) not present on the type —
      // `mapActiveSessions` widens once and is shared with the SSR load.
      const sessions = mapActiveSessions(result.data, currentSessionId);
      return { sessions };
    } catch (err) {
      return { error: remoteErrorMessage(err, "Failed to load sessions") };
    }
  },
);

export const revokeSession = command(
  revokeSessionSchema,
  async (opts): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      const event = getRequestEvent();
      const user = getAuthenticatedUser(event.locals);
      const { cms, tenantId } = await getRequestLocalCMS();
      const currentSessionId = String(event.locals.session_id ?? "");
      const isCurrent = currentSessionId.length > 0 && opts.sessionId === currentSessionId;
      const adminBypass = event.locals.isAdmin === true || isAdmin(user);
      if (!isCurrent && !adminBypass) {
        const { verifyReauthToken } = await import("@utils/server/session-reauth.server");
        if (!verifyReauthToken(opts.reauthToken, String(user._id), currentSessionId)) {
          throw new AppError(
            "Re-authentication required to revoke sessions",
            403,
            "REAUTH_REQUIRED",
          );
        }
        // A valid reauth token proves *this* caller's identity, not ownership of
        // an arbitrary session id — bind the target to the caller's sessions.
        const owned = await cms.auth.getActiveSessions(String(user._id), {
          tenantId: tenantId as never,
        });
        const isOwned = owned.success && owned.data?.some((s) => String(s._id) === opts.sessionId);
        if (!isOwned) raise(404, "Session not found", "NOT_FOUND");
      }
      await cms.auth.logout(opts.sessionId);
      invalidateSessionCache(opts.sessionId, tenantId as never);
      return { success: true, message: "Revoked" };
    } catch (err) {
      return { success: false, error: remoteErrorMessage(err, "Revoke failed") };
    }
  },
);

export const reauthForSessionManagement = command(
  passwordSchema,
  async (password): Promise<{ token?: string; error?: string }> => {
    try {
      const event = getRequestEvent();
      const user = getAuthenticatedUser(event.locals);
      if (!password) throw new AppError("Password required", 400);
      await enforcePasswordProofLimit(event);
      const { cms, tenantId } = await getRequestLocalCMS();
      const freshResult = await cms.auth.getUserById(String(user._id), {
        tenantId: tenantId as never,
      });
      const hash = freshResult?.success ? freshResult.data?.password : null;
      if (!hash || !(await verifyPasswordHash(hash, password))) {
        throw new AppError("Invalid password", 403);
      }
      const sessionId = String(event.locals.session_id ?? "");
      if (!sessionId) throw new AppError("Session required", 401);
      const { signReauthToken, REAUTH_TOKEN_TTL_MS } =
        await import("@utils/server/session-reauth.server");
      return {
        token: signReauthToken(String(user._id), sessionId, Date.now() + REAUTH_TOKEN_TTL_MS),
      };
    } catch (err) {
      return { error: remoteErrorMessage(err, "Verification failed") };
    }
  },
);

export const revokePasskey = command(
  revokePasskeySchema,
  async (data): Promise<{ success: boolean; error?: string }> => {
    try {
      const event = getRequestEvent();
      const user = getAuthenticatedUser(event.locals);
      const { cms, tenantId } = await getRequestLocalCMS();
      const freshResult = await cms.auth.getUserById(String(user._id), {
        tenantId: tenantId as never,
      });
      const freshUser = freshResult?.success ? freshResult.data : null;
      if (!freshUser) throw new AppError("User not found", 404);
      const authenticators = (freshUser.authenticators || []).filter(
        (a: any) => a.credentialID !== data.credentialID,
      );
      await cms.auth.updateUserAttributes(
        String(user._id),
        { authenticators },
        { tenantId: tenantId as never },
      );
      return { success: true };
    } catch (err) {
      return { success: false, error: remoteErrorMessage(err, "Failed to revoke passkey") };
    }
  },
);

export const getPasskeyRegisterOptions = command(optionalEmptySchema, async () => {
  try {
    const event = getRequestEvent();
    const user = getAuthenticatedUser(event.locals);
    const {
      generateWebAuthnChallenge,
      buildRegistrationOptions,
      resolveRpId,
      storeWebAuthnChallenge,
    } = await import("@src/databases/auth/webauthn/webauthn-service");

    // Require UV when the user is enrolled in 2FA or their role mandates MFA
    // (a passkey is MFA-grade); ordinary users may register a presence-only
    // authenticator.
    const tenantId = (event.locals.tenantId as DatabaseId | null | undefined) ?? null;
    const policy = await resolveLoginMfaPolicy(user as User, tenantId ? { tenantId } : {});
    const requireUserVerification = policy.requires2FA;

    const challenge = generateWebAuthnChallenge();
    const rpId = resolveRpId(new URL(event.request.url).hostname);
    await storeWebAuthnChallenge(challenge, {
      userId: String(user._id),
      type: "registration",
      requireUserVerification,
    });

    const options = buildRegistrationOptions(user as any, rpId, challenge, requireUserVerification);
    return {
      success: true,
      options: {
        ...options,
        challenge: Buffer.from(options.challenge).toString("base64url"),
        user: {
          ...options.user,
          id: Buffer.from(options.user.id).toString("base64url"),
        },
        excludeCredentials: options.excludeCredentials?.map((c) => ({
          ...c,
          id: Buffer.from(c.id).toString("base64url"),
        })),
      },
    };
  } catch (err) {
    return { success: false, message: remoteErrorMessage(err, "Failed to get passkey options") };
  }
});

export const verifyPasskeyRegister = command(verifyPasskeyRegisterSchema, async (data) => {
  try {
    const event = getRequestEvent();
    const user = getAuthenticatedUser(event.locals);

    const clientData = JSON.parse(
      Buffer.from(data.attestation.response.clientDataJSON, "base64url").toString("utf8"),
    );
    const { consumeWebAuthnChallenge, verifyRegistrationResponse, resolveRpId } =
      await import("@src/databases/auth/webauthn/webauthn-service");

    const challengePayload = await consumeWebAuthnChallenge(clientData.challenge, "registration");
    if (!challengePayload || challengePayload.userId !== String(user._id)) {
      return {
        success: false,
        message: "Passkey registration challenge expired.",
      };
    }

    const { cms, tenantId } = await getRequestLocalCMS();
    const freshResult = await cms.auth.getUserById(String(user._id), {
      tenantId: tenantId as never,
    });
    const freshUser = freshResult?.success ? freshResult.data : null;
    // Re-check the current policy so a role change between challenge issuance
    // and verification still fails closed to a UV-required registration.
    const policy = await resolveLoginMfaPolicy(
      (freshUser ?? user) as User,
      tenantId ? { tenantId: tenantId as DatabaseId } : {},
    );
    const requireUserVerification =
      challengePayload.requireUserVerification === true || policy.requires2FA;

    const requestUrl = new URL(event.request.url);
    const rpId = resolveRpId(requestUrl.hostname);
    const authenticator = verifyRegistrationResponse(
      { ...data.attestation, type: "public-key" as const },
      clientData.challenge,
      rpId,
      requestUrl.origin,
      requireUserVerification,
    );

    const existing = freshUser?.authenticators || [];

    await cms.auth.updateUserAttributes(
      String(user._id),
      { authenticators: [...existing, authenticator] },
      { tenantId: tenantId as never },
    );

    return { success: true, message: "Passkey registered successfully." };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || "Passkey registration failed.",
    };
  }
});
