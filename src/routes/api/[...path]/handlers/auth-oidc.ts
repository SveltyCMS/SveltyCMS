/**
 * @file src/routes/api/[...path]/handlers/auth-oidc.ts
 * @description Enterprise identity handlers: OpenID Connect (login, callback,
 * RP-initiated logout), SSO provider management, OIDC front-/back-channel
 * logout, and SAML 2.0 (ACS, SLO, SP-initiated login, connection config).
 */
import type { RequestEvent } from "@sveltejs/kit";
import type { BaseQueryOptions } from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { lazyModule } from "@utils/lazy-module";
import { AppError, raise } from "@utils/error-handling";
import { normalizeHttpMethod } from "@utils/http/method";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { isAdmin } from "@src/databases/auth/constants";
import { invalidatePermissionCache, isMfaRequiredForUser } from "@src/databases/auth/permissions";
import { resolveLoginMfaPolicy } from "@utils/server/mfa-policy.server";
import {
  AUTH_HOOK_DENIED_MESSAGE,
  runAfterAuthenticateHooks,
} from "@src/databases/auth/auth-hooks.server";
import { resolveExistingRoleWithWarning } from "@src/databases/auth/role-resolution";
import { invalidateSessionCache, primeSessionMemoryCache } from "@src/databases/auth/session-cache";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { bindCsrfToSession } from "@utils/security/csrf-utils";
import { logger } from "@utils/logger";
import { generateSecureToken } from "@utils/native-utils";
import { nowISODateString } from "@utils/date";
import { readSessionCookie } from "@utils/security/session-cookie";
import { getClientIp } from "@utils/hook-utils";
import { successResponse } from "./base";
import {
  clearSessionCookies,
  getCookieConfig,
  notAllowed,
  setSessionCookie,
  signOidcLoginState,
  terminateLocalSession,
  verifyOidcLoginState,
} from "./auth-shared";
import { handleLogout } from "./auth-session";

const loadSsoSessionModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/sso-session"),
);

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

const loadSamlAuthModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/saml-auth"),
);

const SSO_SECRET_MASK = "••••••••";

/**
 * Handles OpenID Connect RP-Initiated Logout.
 *
 * Supports both GET (user clicks logout link) and POST (form submit).
 * Validates post_logout_redirect_uri against the provider's allowlist.
 * If the OP has an end_session_endpoint, redirects the browser there
 * for federated logout across all OIDC RPs.
 *
 * Query params: id_token_hint, post_logout_redirect_uri, state
 */
export async function handleOidcLogout(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  cookies: any,
) {
  const { isSecure } = getCookieConfig(event);
  const sessionId = readSessionCookie(cookies, isSecure);

  // Parse OIDC params from query (GET) or body (POST)
  let idTokenHint: string | undefined;
  let postLogoutRedirectUri: string | undefined;
  let state: string | undefined;

  if (event.request.method === "GET") {
    const q = event.url.searchParams;
    idTokenHint = q.get("id_token_hint") || undefined;
    postLogoutRedirectUri = q.get("post_logout_redirect_uri") || undefined;
    state = q.get("state") || undefined;
  } else {
    const body = await event.request.json().catch(() => ({}));
    idTokenHint = body.id_token_hint;
    postLogoutRedirectUri = body.post_logout_redirect_uri;
    state = body.state;
  }

  // Always terminate the local session first
  if (sessionId) {
    try {
      const { performRpInitiatedLogout } = await loadSsoSessionModule();
      const result = await performRpInitiatedLogout({
        sessionId,
        idTokenHint,
        postLogoutRedirectUri,
        state,
        tenantId,
      });

      await terminateLocalSession(event, cms, tenantId, cookies, sessionId, isSecure);

      // If OP has end_session_endpoint, redirect browser there
      if (result.endSessionUrl) {
        return new Response(null, {
          status: 302,
          headers: { Location: result.endSessionUrl },
        });
      }

      return successResponse(event, { message: result.message });
    } catch (err) {
      logger.error("[OIDC] RP-Initiated Logout failed:", err);
      // Fall through to local logout even if SSO part fails
    }
  }

  // Non-SSO or fallback: standard logout
  if (sessionId) {
    await terminateLocalSession(event, cms, tenantId, cookies, sessionId, isSecure);
  }

  // If post_logout_redirect_uri is present and valid, redirect there
  if (postLogoutRedirectUri) {
    try {
      // Same-origin only: an arbitrary HTTPS URL turns logout into an
      // unauthenticated open redirect for phishing.
      const target = new URL(postLogoutRedirectUri, event.url.origin);
      if (target.origin === event.url.origin) {
        return new Response(null, {
          status: 302,
          headers: { Location: target.toString() },
        });
      }
    } catch {
      // Invalid URL — ignore
    }
  }

  return successResponse(event, { message: "Logged out successfully" });
}

/**
 * Start OIDC authorization-code login: redirect to OP authorize endpoint.
 * Query: provider (required), redirect_uri (optional — defaults to /api/auth/oidc-callback)
 */
export async function handleOidcLoginStart(event: RequestEvent, tenantId?: DatabaseId) {
  const providerId = event.url.searchParams.get("provider") || "";
  if (!providerId) throw new AppError("provider query param is required", 400);

  const { buildOidcAuthorizationUrl, getSsoProvider, loadSsoProvidersFromSettings, generatePkce } =
    await loadSsoSessionModule();
  await loadSsoProvidersFromSettings(tenantId as string);
  if (!getSsoProvider(providerId, tenantId as string)) {
    throw new AppError(`Unknown OIDC provider: ${providerId}`, 404);
  }

  const origin = event.url.origin;
  const requestedRedirect = event.url.searchParams.get("redirect_uri");
  let redirectUri = `${origin}/api/auth/oidc-callback`;

  if (requestedRedirect) {
    // Same-origin only. A foreign `redirect_uri` makes the login start an open redirect
    // and, against an OP that allows it, delivers the authorization code to that host.
    let parsed: URL | undefined;
    try {
      parsed = new URL(requestedRedirect, origin);
    } catch {
      raise(400, "redirect_uri is not a valid URL");
    }
    if (parsed.origin !== origin) raise(400, "redirect_uri must be a same-origin URL");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      raise(400, "redirect_uri must use http or https");
    }
    redirectUri = parsed.toString();
  }
  const state = generateSecureToken(16);
  const nonce = generateSecureToken(16);
  const { codeVerifier, codeChallenge } = generatePkce();

  // Short-lived HMAC-signed cookie for CSRF state and PKCE (HttpOnly)
  event.cookies.set(
    "oidc_login_state",
    signOidcLoginState({ state, nonce, providerId, redirectUri, codeVerifier }),
    {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: getCookieConfig(event).isSecure,
      maxAge: 600,
    },
  );

  const built = await buildOidcAuthorizationUrl(
    providerId,
    {
      redirectUri,
      state,
      nonce,
      codeChallenge,
      codeChallengeMethod: "S256",
    },
    tenantId as string,
  );
  if (!built.success) throw new AppError(built.message, 400);

  return new Response(null, {
    status: 302,
    headers: { Location: built.url },
  });
}

/**
 * OIDC callback: exchange code, verify id_token (JWKS), create local session when possible.
 */
export async function handleOidcLoginCallback(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  cookies: any,
) {
  const code = event.url.searchParams.get("code") || "";
  const state = event.url.searchParams.get("state") || "";
  const err = event.url.searchParams.get("error");
  if (err) throw new AppError(`OIDC error: ${err}`, 400);
  if (!code || !state) throw new AppError("code and state are required", 400);

  const stored = verifyOidcLoginState(cookies.get("oidc_login_state"));
  cookies.delete("oidc_login_state", { path: "/" });
  if (!stored || !stored.state || stored.state !== state) {
    throw new AppError("OIDC state mismatch", 400);
  }

  const {
    exchangeOidcCode,
    setSsoSessionMetadata,
    getSsoProvider,
    resolveJitRole,
    loadSsoProvidersFromSettings,
  } = await loadSsoSessionModule();
  await loadSsoProvidersFromSettings(tenantId as string);

  const exchanged = await exchangeOidcCode(
    stored.providerId,
    {
      code,
      redirectUri: stored.redirectUri,
      codeVerifier: stored.codeVerifier,
    },
    tenantId as string,
  );
  if (!exchanged.success) throw new AppError(exchanged.message, 401);

  // 🔐 OIDC Core 3.1.3.7: the nonce we sent in the authorize request must be
  // echoed in the verified id_token — binds the token to this login attempt
  // (replay protection on top of state + PKCE).
  if (
    stored.nonce &&
    exchanged.payload &&
    (exchanged.payload.nonce as string | undefined) !== stored.nonce
  ) {
    throw new AppError("OIDC nonce mismatch", 400);
  }

  const rawEmail = exchanged.payload?.email;
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (!email) {
    return successResponse(event, {
      message: "OIDC login succeeded but no email claim — link account manually",
      provider: stored.providerId,
      claims: exchanged.payload,
    });
  }
  if (exchanged.payload?.email_verified !== true) {
    throw new AppError("OIDC email claim is not verified", 403, "EMAIL_NOT_VERIFIED");
  }
  const { assertEmailDomainAllowed } = await loadSamlAuthModule();
  assertEmailDomainAllowed(email, tenantId ? String(tenantId) : null, "OIDC");

  const provider = getSsoProvider(stored.providerId, tenantId as string);
  const requestedRole = provider ? resolveJitRole(exchanged.payload || {}, provider) : "user";

  const userRes = await cms.auth.getUserByEmail(email, { tenantId });
  let user = userRes?.success ? userRes.data : null;

  const auth = (await loadDbModule()).getDb()?.auth;
  if (!auth?.createSession) {
    throw new AppError("Auth adapter createSession unavailable", 500);
  }

  // An IdP role name is not a CMS role name. Assigning the claim value verbatim
  // ("user", "staff", "Admins") provisioned accounts whose role resolved to no
  // permission bits, so every request answered 403 for the life of the user.
  // Resolve against the installed role set and fall back explicitly.
  const installedRolesRaw = await auth.getAllRoles?.(
    tenantId ? { tenantId } : (withSystemScope("auth-bootstrap") as BaseQueryOptions),
  );
  const installedRoles = Array.isArray(installedRolesRaw) ? installedRolesRaw : [];
  const roleResolution = resolveExistingRoleWithWarning(
    requestedRole,
    installedRoles,
    `OIDC JIT (${stored.providerId})`,
  );
  if (!roleResolution.roleId) {
    raise(
      500,
      "No assignable role exists on this installation — cannot provision the SSO user",
      "NO_ASSIGNABLE_ROLE",
    );
  }
  const targetRole = roleResolution.roleId;

  let skipSessionReuse = false;
  if (!user?._id) {
    if (provider?.jitProvisioning === false) {
      throw new AppError(
        `No local user for ${email}. JIT provisioning is disabled for ${stored.providerId}.`,
        403,
      );
    }
    const username =
      (exchanged.payload?.name as string) ||
      (exchanged.payload?.preferred_username as string) ||
      email.split("@")[0];

    const createRes = await auth.createUser(
      {
        email,
        username,
        role: targetRole,
        permissions: [],
        isRegistered: true,
        lastAuthMethod: stored.providerId,
        ...(tenantId ? { tenantId } : {}),
      },
      tenantId ? { tenantId } : withSystemScope("bootstrap"),
    );

    if (!createRes?.success || !createRes.data) {
      throw new AppError("Failed to auto-provision JIT user", 500);
    }
    user = createRes.data;
    skipSessionReuse = true;
  } else if (provider?.syncRolesOnLogin && String(user.role ?? "") !== String(targetRole)) {
    if (typeof auth.updateUserAttributes === "function") {
      const matchedRole = installedRoles.find(
        (r) =>
          String(r._id ?? "") === String(targetRole) || String(r.name ?? "") === String(targetRole),
      );
      const nextIsAdmin = Boolean(
        matchedRole?.isAdmin === true || String(targetRole).toLowerCase() === "admin",
      );
      await auth.updateUserAttributes(
        user._id as DatabaseId,
        { role: targetRole, roleIds: [targetRole as DatabaseId], isAdmin: nextIsAdmin },
        // The role comes from the resolved IDP mapping (`roleResolution`), never
        // from the request body, so this is a deliberate server-side elevation.
        // Without the flag the adapter strips `role` and the sync never persists.
        tenantId
          ? { tenantId, allowPrivilegeEscalation: true }
          : { ...withSystemScope("bootstrap"), allowPrivilegeEscalation: true },
      );
      user.role = targetRole;
      user.roleIds = [targetRole as DatabaseId];
      user.isAdmin = nextIsAdmin;
      skipSessionReuse = true;
      // A synced role is an authorization change: the stored session snapshot
      // (which a reused device session would restore on an LRU miss) and the
      // 5-minute permission cache still carry the pre-sync role. Revoke those
      // before the login below mints its session snapshot.
      try {
        invalidatePermissionCache(String(user._id));
      } catch (err) {
        logger.debug("[OIDC] permission cache invalidation failed", err);
      }
      try {
        const [{ publishUserRevocation }, activeRes] = await Promise.all([
          import("@src/databases/auth/revocation-publish.server"),
          auth.getActiveSessions?.(user._id as any, {
            tenantId: tenantId as any,
            ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
          }),
        ]);
        const active = activeRes?.success && Array.isArray(activeRes.data) ? activeRes.data : [];
        await Promise.allSettled([
          publishUserRevocation(String(user._id), tenantId ? String(tenantId) : null),
          ...active.map((s) => {
            invalidateSessionCache(String(s._id), tenantId);
            return auth.deleteSession?.(s._id, withSystemScope("bootstrap"));
          }),
        ]);
      } catch (err) {
        logger.debug("[OIDC] session purge after role sync failed", err);
      }
    }
  }

  if (user.blocked) {
    throw new AppError("Account is blocked", 403, "ACCOUNT_BLOCKED");
  }

  const authHookResult = await runAfterAuthenticateHooks({
    user,
    method: "oidc",
    ip: getClientIp(event),
    userAgent: event.request.headers.get("user-agent") || "",
    tenantId: (user.tenantId as DatabaseId | null | undefined) ?? tenantId ?? null,
  });
  if (authHookResult?.deny) {
    raise(403, authHookResult.message || AUTH_HOOK_DENIED_MESSAGE, "ACCESS_DENIED");
  }
  if (authHookResult?.requires2FA) {
    raise(
      403,
      "Multi-factor authentication is required. Sign in with a password and TOTP instead.",
      "MFA_REQUIRED",
    );
  }

  // Role-mandated MFA (or an enrolled second factor) cannot be satisfied by an
  // OIDC assertion — fail closed before reusing or minting any session.
  const mfaPolicy = await resolveLoginMfaPolicy(user, {
    roles: installedRoles,
    tenantId,
  });
  if (mfaPolicy.requires2FA) {
    raise(
      403,
      "Multi-factor authentication is required for your role. Sign in with a password and TOTP instead.",
      "MFA_REQUIRED",
    );
  }

  // Create session via adapter Auth (user_id contract used by relational/mongo auth).
  // One session per user per device: reuse an existing non-rotated session from
  // this device (exact user-agent match), mirroring AuthNamespace.login dedup.
  const userAgent = event.request.headers.get("user-agent") || undefined;
  const ipAddress = getClientIp(event);
  // SESSION_DEVICE_POLICY: single-per-device (default) / single-per-user / allow-multiple
  const devicePolicy = String(
    getPrivateSettingSync("SESSION_DEVICE_POLICY") || "single-per-device",
  );
  let sessionId: string;
  let sessionAmr: string[];
  const existingDeviceSession = await (async () => {
    if (
      skipSessionReuse ||
      devicePolicy === "allow-multiple" ||
      !userAgent ||
      typeof auth.getActiveSessions !== "function"
    )
      return null;
    try {
      const res = await auth.getActiveSessions(user._id as any, {
        tenantId: tenantId as any,
        ...(tenantId ? {} : withSystemScope("auth-bootstrap")),
      });
      const list = res?.success && Array.isArray(res.data) ? res.data : [];
      return (
        list.find(
          (s: any) =>
            !s.rotated && (devicePolicy === "single-per-user" || s.userAgent === userAgent),
        ) ?? null
      );
    } catch {
      return null;
    }
  })();
  if (existingDeviceSession) {
    sessionId = String((existingDeviceSession as any)._id);
    const storedAmr = (existingDeviceSession as { amr?: unknown }).amr;
    const hasStoredAmr =
      Array.isArray(storedAmr) &&
      storedAmr.length > 0 &&
      storedAmr.every((method) => typeof method === "string");
    sessionAmr = hasStoredAmr ? (storedAmr as string[]) : ["pwd"];
  } else {
    sessionAmr = ["oidc"];
    const sessionRes = await auth.createSession({
      user_id: user._id as any,
      tenantId: tenantId as any,
      expires: new Date(Date.now() + 86_400_000).toISOString() as any,
      userAgent,
      ipAddress,
      amr: sessionAmr,
    });
    if (!sessionRes?.success || !sessionRes.data) {
      const sessionErrMsg = sessionRes && "message" in sessionRes ? sessionRes.message : undefined;
      throw new AppError(sessionErrMsg || "Failed to create session after OIDC login", 500);
    }
    sessionId = String((sessionRes.data as any)._id || sessionRes.data);
  }
  if (!sessionId) throw new AppError("Session id missing after OIDC login", 500);

  if (exchanged.idToken) {
    try {
      // The id_token payload is already verified by exchangeOidcCode. Record the
      // OP's `sid`/`sub` so a later front-/back-channel logout message — which
      // carries only those claims, never our cookie — can identify this exact
      // session. Tokens without them behave exactly as before.
      const oidcSid =
        typeof exchanged.payload?.sid === "string" ? exchanged.payload.sid : undefined;
      const oidcSubject =
        typeof exchanged.payload?.sub === "string" ? exchanged.payload.sub : undefined;
      await setSsoSessionMetadata(
        sessionId,
        {
          provider: stored.providerId,
          tenantId: tenantId ? String(tenantId) : undefined,
          idTokenHint: exchanged.idToken,
          createdAt: nowISODateString(),
          oidcSid,
          oidcSubject,
        },
        tenantId,
      );
    } catch {
      // non-fatal
    }
  }

  const isSecure = setSessionCookie(event, sessionId, {
    cookies,
    maxAge: 60 * 60 * 24 * 7,
    sameSite: "strict",
  });
  // Bind the existing token to the new session (keep the raw value so an open
  // tab that loaded the login page keeps a valid header).
  bindCsrfToSession(cookies, isSecure, sessionId, { rebind: true });
  primeSessionMemoryCache(sessionId, user, tenantId, sessionAmr);

  return new Response(null, {
    status: 302,
    headers: { Location: "/dashboard" },
  });
}

/**
 * Manage SSO Providers:
 * - GET: returns public metadata (or full configs if admin)
 * - POST: updates SSO providers in settings (admin only)
 */
export async function handleSsoProvidersRoute(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  user: any,
) {
  const reqMethod = normalizeHttpMethod(event.request.method);
  const {
    getAllSsoProviders,
    getPublicSsoProviders,
    loadSsoProvidersFromSettings,
    saveSsoProviders,
  } = await loadSsoSessionModule();

  await loadSsoProvidersFromSettings(tenantId as string);

  if (reqMethod === "GET") {
    if (isAdmin(user)) {
      const providers = getAllSsoProviders(tenantId as string).map((p) => ({
        ...p,
        clientSecret: p.clientSecret ? SSO_SECRET_MASK : "",
      }));
      return successResponse(event, providers);
    }
    return successResponse(event, getPublicSsoProviders(tenantId as string));
  }

  if (reqMethod === "POST") {
    if (!isAdmin(user)) {
      throw new AppError("Forbidden: Admin access required to manage SSO providers", 403);
    }
    const roles = (event.locals?.roles ?? []) as Parameters<typeof isMfaRequiredForUser>[1];
    if (isMfaRequiredForUser(user, roles)) {
      const amr = event.locals?.sessionAmr;
      if (!amr || (!amr.includes("mfa") && !amr.includes("webauthn"))) {
        throw new AppError(
          "Multi-Factor Authentication is required for your role.",
          403,
          "MFA_REQUIRED",
        );
      }
    }

    const body = await event.request.json().catch(() => null);
    if (!Array.isArray(body)) {
      throw new AppError("Payload must be an array of SSO provider configs", 400);
    }

    const currentProviders = getAllSsoProviders(tenantId as string);
    const currentMap = new Map(currentProviders.map((p) => [p.id, p]));

    const validatedProviders = body.map((p: any) => {
      if (!p.id || !p.issuer) {
        throw new AppError("Each provider requires an id and issuer", 400);
      }
      const existing = currentMap.get(p.id);
      let secret = p.clientSecret;
      if (secret === SSO_SECRET_MASK && existing?.clientSecret) {
        secret = existing.clientSecret;
      }
      return {
        id: String(p.id).trim().toLowerCase(),
        name: p.name ? String(p.name).trim() : undefined,
        icon: p.icon ? String(p.icon).trim() : undefined,
        issuer: String(p.issuer).trim(),
        allowedRedirectUris: Array.isArray(p.allowedRedirectUris)
          ? p.allowedRedirectUris.map(String)
          : [],
        endSessionEndpoint: p.endSessionEndpoint ? String(p.endSessionEndpoint).trim() : undefined,
        clientId: p.clientId ? String(p.clientId).trim() : undefined,
        clientSecret: secret ? String(secret).trim() : undefined,
        authorizationEndpoint: p.authorizationEndpoint
          ? String(p.authorizationEndpoint).trim()
          : undefined,
        tokenEndpoint: p.tokenEndpoint ? String(p.tokenEndpoint).trim() : undefined,
        jwksUri: p.jwksUri ? String(p.jwksUri).trim() : undefined,
        scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : ["openid", "profile", "email"],
        jitProvisioning: p.jitProvisioning !== false,
        defaultRole: p.defaultRole || "user",
        roleMapping: p.roleMapping || { claimField: "groups", rules: [] },
        syncRolesOnLogin: p.syncRolesOnLogin === true,
      };
    });

    await saveSsoProviders(validatedProviders, tenantId as string);
    logger.info(`[SSO] Updated ${validatedProviders.length} SSO providers`);
    return successResponse(event, { count: validatedProviders.length });
  }

  return new Response("Method Not Allowed", { status: 405 });
}

/**
 * Handles OIDC Front-Channel Logout (OP-initiated).
 * The OP renders an iframe pointing to this endpoint with iss and sid query params.
 * Returns 200 with cache-prevention headers per spec.
 */
export async function handleFrontChannelLogoutRoute(event: RequestEvent) {
  const q = event.url.searchParams;
  const issuer = q.get("iss") || "";
  const sid = q.get("sid") || "";

  if (!issuer || !sid) {
    return new Response("Missing iss or sid", { status: 400 });
  }

  const { handleFrontChannelLogout } = await loadSsoSessionModule();
  return handleFrontChannelLogout(issuer, sid);
}

/**
 * Handles OIDC Back-Channel Logout (OP-initiated, server-to-server).
 * Accepts POST with form-encoded or JSON logout_token.
 */
export async function handleBackChannelLogoutRoute(event: RequestEvent) {
  const contentType = event.request.headers.get("content-type") || "";
  let logoutToken: string | undefined;

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = await event.request.formData();
    logoutToken = form.get("logout_token")?.toString();
  } else {
    const body = await event.request.json().catch(() => ({}));
    logoutToken = body.logout_token;
  }

  if (!logoutToken) {
    return new Response("Missing logout_token", { status: 400 });
  }

  const { handleBackChannelLogout } = await loadSsoSessionModule();
  const result = await handleBackChannelLogout(logoutToken);

  if (!result.success) {
    return new Response(result.message, { status: 400 });
  }

  return successResponse(event, { message: result.message });
}

/**
 * Handles SAML 2.0 routes:
 * - acs → Assertion Consumer Service (IdP callback)
 * - login → SP-initiated login (generates redirect URL)
 * - config → Connection configuration management
 */
export async function handleSAMLRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const action = segments[2];
  const {
    handleSAMLResponse,
    generateSAMLAuthUrl,
    createSAMLConnection,
    getSAMLConnectionConfig,
    handleSAMLSLOEvent,
    buildSAMLLogoutRequestUrl,
  } = await loadSamlAuthModule();

  switch (action) {
    case "acs":
      if (event.request.method !== "POST") throw notAllowed();
      return await handleSAMLResponse(event, tenantId as string);

    // Single Logout: IdP-initiated LogoutRequest (both bindings) and the
    // LogoutResponse that answers our own SP-initiated logout.
    case "slo":
      if (event.request.method !== "GET" && event.request.method !== "POST") throw notAllowed();
      return await handleSAMLSLOEvent(event, tenantId as string);

    // SP-initiated logout: send a LogoutRequest to the IdP, then fall back to
    // the ordinary local logout for sessions SAML did not create.
    case "logout": {
      if (event.request.method !== "GET" && event.request.method !== "POST") throw notAllowed();
      const { isSecure: isSecureRequest } = getCookieConfig(event);
      const sessionId = readSessionCookie(event.cookies, isSecureRequest);

      if (sessionId) {
        const relayState =
          event.request.method === "GET"
            ? event.url.searchParams.get("RelayState") || ""
            : String((await event.request.formData().catch(() => null))?.get("RelayState") || "");
        const result = await buildSAMLLogoutRequestUrl(sessionId, tenantId as string, relayState);
        if (result.url) {
          invalidateSessionCache(sessionId, tenantId);
          clearSessionCookies(event);
          return new Response(null, {
            status: 302,
            headers: { Location: result.url, "Cache-Control": "no-store" },
          });
        }
      }

      return await handleLogout(event, cms, tenantId, event.cookies);
    }

    case "login":
      if (event.request.method !== "GET" && event.request.method !== "POST") {
        throw notAllowed();
      }
      {
        const tenant = (tenantId as string) || event.url.searchParams.get("tenant") || "";
        const product = event.url.searchParams.get("product") || "sveltycms";
        const state = generateSecureToken(16);
        const { isSecure } = getCookieConfig(event);

        event.cookies.set("saml_state", state, {
          path: "/",
          httpOnly: true,
          // A cross-site IdP POST only carries SameSite=None cookies. In plain
          // HTTP dev there is no Secure flag, so keep Lax (browsers reject
          // SameSite=None without Secure).
          sameSite: isSecure ? "none" : "lax",
          secure: isSecure,
          maxAge: 300, // 5 minutes
        });

        const url = await generateSAMLAuthUrl(tenant, product, state);

        // Bind the ACS response to this specific AuthnRequest (InResponseTo).
        // One-time, short-lived, same cookie policy as `saml_state`.
        event.cookies.set("saml_request_id", url.requestId, {
          path: "/",
          httpOnly: true,
          sameSite: isSecure ? "none" : "lax",
          secure: isSecure,
          maxAge: 300, // 5 minutes
        });

        return successResponse(event, { url: url.url });
      }

    case "config": {
      const user = event.locals.user;
      if (!user?._id) throw new AppError("Unauthorized", 401);
      if (!isAdmin(user)) {
        throw new AppError("Forbidden: Admin access required to manage SAML configuration", 403);
      }

      if (event.request.method === "GET") {
        return successResponse(event, getSAMLConnectionConfig(tenantId as string));
      }
      if (event.request.method === "POST") {
        const parsed = await event.request.json().catch(() => null);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new AppError("Invalid SAML config payload", 400);
        }
        const params = parsed as Record<string, unknown>;
        const result = await createSAMLConnection({
          // The resolved request tenant is authoritative — an admin must not be
          // able to write another tenant's IdP configuration via the body.
          tenant: tenantId as string,
          product: (params.product as string) || "sveltycms",
          entryPoint: params.entryPoint as string | undefined,
          cert: params.cert as string | undefined,
          issuer: params.issuer as string | undefined,
          audience: params.audience as string | undefined,
          rawMetadata: params.rawMetadata as string | undefined,
        });
        return successResponse(event, result);
      }
      throw notAllowed();
    }

    default:
      throw new AppError(`SAML action '${action}' not found`, 404);
  }
}
