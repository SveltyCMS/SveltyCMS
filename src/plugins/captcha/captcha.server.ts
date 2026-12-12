/**
 * @file src/plugins/captcha/captcha.server.ts
 * @description Server-side CAPTCHA verification and the optional form gate.
 *
 * The forms handler imports this module dynamically, so a deployment without
 * the plugin installed (or with the plugin disabled) continues to run the
 * honeypot-only path unchanged.
 *
 * ### Security:
 * - Fail-closed: a missing token, missing secret, network failure, timeout,
 *   malformed provider response or `success: false` all reject the submission.
 * - Outbound requests go through `safeFetch` with a hostname allowlist and a
 *   hard 5 s AbortController timeout.
 * - The secret key and the submitted token are never logged.
 *
 * ### Features:
 * - `verifyCaptchaToken` decision function (Turnstile / hCaptcha)
 * - `resolveCaptchaRuntimeConfig` reads enabled state + decrypted settings
 * - `enforceFormCaptcha` gate used by `/api/forms/:collection`
 */

import { raise } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { safeFetch } from "@utils/egress-guard";
import { resolvePluginTenantKey } from "../tenant-key";

/** Providers supported by the plugin. */
export type CaptchaProvider = "turnstile" | "hcaptcha";

/** Provider configuration resolved from plugin settings. */
export interface CaptchaRuntimeConfig {
  provider: CaptchaProvider;
  /** Decrypted server secret. Never serialise this value. */
  secretKey: string;
  /** Public site key (unused server-side, kept for callers that render widgets). */
  siteKey: string;
}

/** Input for a single siteverify call. */
export interface CaptchaVerifyInput {
  provider: CaptchaProvider;
  secretKey: string;
  token: string;
  remoteIp?: string;
}

/** Fail-closed verification result. */
export interface CaptchaVerifyResult {
  success: boolean;
  /** Stable machine-readable reason (never contains the secret or token). */
  error?: string;
}

/** Input for the forms gate. */
export interface FormCaptchaInput {
  tenantId: string;
  body: Record<string, unknown>;
  remoteIp?: string;
}

/** Test/DI seams — production callers pass nothing. */
export interface CaptchaGateDeps {
  resolveConfig?: (tenantId: string) => Promise<CaptchaRuntimeConfig | null>;
  verify?: (
    input: CaptchaVerifyInput,
    deps?: { fetchImpl?: typeof fetch },
  ) => Promise<CaptchaVerifyResult>;
  fetchImpl?: typeof fetch;
}

const CAPTCHA_TIMEOUT_MS = 5000;

const PROVIDER_ENDPOINTS: Record<CaptchaProvider, { url: string; host: string }> = {
  turnstile: {
    url: "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    host: "challenges.cloudflare.com",
  },
  hcaptcha: {
    url: "https://api.hcaptcha.com/siteverify",
    host: "api.hcaptcha.com",
  },
};

/** Form fields accepted as the provider token (Turnstile / hCaptcha / generic). */
const TOKEN_FIELDS = ["cf-turnstile-response", "h-captcha-response", "captchaToken"] as const;

/**
 * Return the first non-empty captcha token from a public form body.
 */
export function extractCaptchaToken(body: Record<string, unknown>): string {
  for (const field of TOKEN_FIELDS) {
    const value = body[field];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return "";
}

function normalizeProvider(value: unknown): CaptchaProvider | "none" {
  if (value === "turnstile" || value === "hcaptcha") return value;
  return "none";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Verify a provider token with the provider's siteverify endpoint.
 *
 * Fail-closed rules:
 * - empty token ⇒ reject (no network call)
 * - empty secret ⇒ reject (misconfigured plugin must not silently allow spam)
 * - network error / timeout ⇒ reject
 * - non-2xx, malformed JSON, or `success !== true` ⇒ reject
 *
 * `deps.fetchImpl` is a unit-test seam; production uses the pinned egress fetch.
 */
export async function verifyCaptchaToken(
  input: CaptchaVerifyInput,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<CaptchaVerifyResult> {
  const token = input.token.trim();
  if (!token) {
    return { success: false, error: "missing-token" };
  }

  const secretKey = input.secretKey.trim();
  if (!secretKey) {
    return { success: false, error: "missing-secret" };
  }

  const endpoint = PROVIDER_ENDPOINTS[input.provider];
  if (!endpoint) {
    return { success: false, error: "unsupported-provider" };
  }

  const payload = new URLSearchParams({ secret: secretKey, response: token });
  if (input.remoteIp) {
    payload.set("remoteip", input.remoteIp);
  }

  let result;
  try {
    result = await safeFetch(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: payload.toString(),
      timeoutMs: CAPTCHA_TIMEOUT_MS,
      maxSizeBytes: 64 * 1024,
      allowedHosts: [endpoint.host],
      fetchImpl: deps.fetchImpl,
    });
  } catch (error) {
    // Never log the secret or token — only the failure category.
    logger.debug("[Captcha] siteverify request threw", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return { success: false, error: "network-error" };
  }

  if (!result.success) {
    logger.debug("[Captcha] siteverify request failed closed", {
      status: result.status,
      error: result.error,
    });
    return { success: false, error: result.error ?? "network-error" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.body ?? "");
  } catch {
    return { success: false, error: "invalid-response" };
  }

  if (isRecord(parsed) && parsed.success === true) {
    return { success: true };
  }

  return { success: false, error: "verification-failed" };
}

/**
 * Resolve the captcha runtime configuration for a tenant.
 *
 * Returns `null` unless the plugin is registered, enabled for the tenant, and
 * configured with a concrete provider. A settings read failure is treated as
 * "not configured" so a broken plugin cannot take the public forms endpoint
 * down; it is logged at warn level.
 */
export async function resolveCaptchaRuntimeConfig(
  tenantId: string,
): Promise<CaptchaRuntimeConfig | null> {
  try {
    const tenantKey = resolvePluginTenantKey(tenantId);
    const { pluginRegistry } = await import("@src/plugins/registry");
    const plugin = pluginRegistry.get("captcha");
    if (!plugin) return null;

    const state = await pluginRegistry.getPluginState("captcha", tenantKey);
    const enabled = state ? state.enabled === true : plugin.metadata.enabled === true;
    if (!enabled) return null;

    const settings = (await pluginRegistry.getDecryptedSettings("captcha", tenantKey)) ?? {};
    const provider = normalizeProvider(settings.provider);
    if (provider === "none") return null;

    return {
      provider,
      secretKey: typeof settings.secretKey === "string" ? settings.secretKey : "",
      siteKey: typeof settings.siteKey === "string" ? settings.siteKey : "",
    };
  } catch (error) {
    logger.warn("[Captcha] Unable to resolve plugin configuration", {
      error: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
}

/**
 * Enforce the captcha gate for a public form submission.
 *
 * Resolves to `undefined` when the plugin is absent/disabled/not configured or
 * when verification succeeds. Throws a 400 `AppError` when a configured
 * provider cannot verify the submitted token.
 */
export async function enforceFormCaptcha(
  input: FormCaptchaInput,
  deps: CaptchaGateDeps = {},
): Promise<void> {
  const resolveConfig = deps.resolveConfig ?? resolveCaptchaRuntimeConfig;
  const verify = deps.verify ?? verifyCaptchaToken;

  const config = await resolveConfig(input.tenantId);
  if (!config) return;

  const token = extractCaptchaToken(input.body);
  let result: CaptchaVerifyResult;
  try {
    result = await verify(
      {
        provider: config.provider,
        secretKey: config.secretKey,
        token,
        remoteIp: input.remoteIp,
      },
      { fetchImpl: deps.fetchImpl },
    );
  } catch (error) {
    // Any unexpected verifier failure must still close the gate.
    logger.warn("[Captcha] Verifier threw — failing closed", {
      error: error instanceof Error ? error.name : "unknown",
    });
    result = { success: false, error: "verification-error" };
  }

  if (!result.success) {
    logger.info("[Captcha] Rejected public form submission", {
      reason: result.error ?? "verification-failed",
    });
    raise(400, "Captcha verification failed. Please try again.", "CAPTCHA_FAILED");
  }
}
