/**
 * @file src/databases/auth/auth-hooks.server.ts
 * @description Shared runner for plugin `afterAuthenticate` hooks across every
 * login path that verifies credentials and mints a session (password form/API,
 * magic link, email token, OIDC, SAML, OAuth, passkey).
 *
 * Features:
 * - Lazy plugin-registry import (avoids auth → plugins import cycles and keeps
 *   server-only modules out of client graphs)
 * - Single normalized `AuthHookEvent` builder so every login path reports
 *   method/ip/userAgent/userHas2FA/tenantId consistently
 * - Deny helper returning the plugin-provided message
 */
import type { AuthHookEvent, AuthHookResult } from "@src/plugins/types";
import type { User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/content/types";
import { lazyModule } from "@utils/lazy-module";

const loadPluginsModule = /* @__PURE__ */ lazyModule(() => import("@src/plugins"));

export interface AuthHookContext {
  /** Authenticated user (a login without a resolved user skips hooks). */
  user: User | null | undefined;
  /** Login method that just verified credentials. */
  method: AuthHookEvent["method"];
  /** Client IP address, when the caller can resolve one. */
  ip?: string | null;
  /** User-Agent header, when available. */
  userAgent?: string | null;
  /** Tenant that owns the login. */
  tenantId?: DatabaseId | string | null;
  /** Overrides the `is2FAEnabled` default. */
  userHas2FA?: boolean;
}

/**
 * Runs `afterAuthenticate` hooks once for an authentication step that verified
 * credentials. Returns the first deny result, the first requires2FA result, or
 * null. Broken plugins fail open inside `PluginRegistry.runAuthHooks`.
 */
export async function runAfterAuthenticateHooks(
  context: AuthHookContext,
): Promise<AuthHookResult | null> {
  if (!context.user?._id) return null;
  const { pluginRegistry } = await loadPluginsModule();
  if (!pluginRegistry || typeof pluginRegistry.runAuthHooks !== "function") return null;

  return pluginRegistry.runAuthHooks({
    user: context.user,
    method: context.method,
    ip: context.ip ?? "",
    userAgent: context.userAgent ?? "",
    userHas2FA: context.userHas2FA ?? Boolean(context.user.is2FAEnabled),
    tenantId: context.tenantId == null ? null : String(context.tenantId),
  });
}

/** Default message used when a plugin denies a login without supplying one. */
export const AUTH_HOOK_DENIED_MESSAGE = "Access denied.";
