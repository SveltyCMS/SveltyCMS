/**
 * @file src/server/preflight.ts
 * @description Production boot preflight checks enforcing fail-closed secret and session configuration.
 *
 * Features:
 * - Validates JWT_SECRET_KEY and ENCRYPTION_KEY presence and minimum 32-byte entropy
 * - Enforces distinct RATE_LIMIT_SECRET in production
 * - Validates ORIGIN when running under Node adapter
 * - Requires explicit opt-in for unbounded sessions (SESSION_MAX_PER_USER=0)
 * - Rejects production test-mode flags without TEST_API_SECRET / ALLOW_TEST_MODE_IN_PROD
 * - Warns loudly when benchmark-only flags are set on a production boot
 */

import { resolveTestMode } from "@utils/hook-utils";

export interface PreflightEnv {
  NODE_ENV?: string;
  ADAPTER?: string;
  ORIGIN?: string;
  JWT_SECRET_KEY?: string;
  ENCRYPTION_KEY?: string;
  RATE_LIMIT_SECRET?: string;
  SESSION_MAX_PER_USER?: string;
  ALLOW_UNBOUNDED_SESSIONS?: string;
  TEST_MODE?: string;
  PLAYWRIGHT_TEST?: string;
  VITE_TEST_MODE?: string;
  SETUP_TOKEN?: string;
  TEST_API_SECRET?: string;
  ALLOW_TEST_MODE_IN_PROD?: string;
  BENCHMARK?: string;
  BENCH_VERIFY_RAW?: string;
  SVELTY_STRICT_PREFLIGHT?: string;
}

export interface PreflightOptions {
  /**
   * When false (e.g., first-boot production install before the Setup Wizard
   * writes `config/private.ts`), skip secret-presence checks.
   * Defaults to true for standalone callers.
   */
  setupComplete?: boolean;
  /**
   * When true, secrets live in `config/private.ts` and are hydrated lazily
   * after module load, so missing env vars are allowed unless explicitly set
   * weak or `SVELTY_STRICT_PREFLIGHT="true"`.
   */
  allowConfigFileSecrets?: boolean;
}

export interface PreflightResult {
  ok: boolean;
  errors: string[];
  /** Non-blocking findings (e.g. benchmark-only flags on a production boot). */
  warnings?: string[];
}

const MIN_SECRET_BYTES = 32;

function hasSufficientEntropy(secret: string | undefined): boolean {
  if (!secret) return false;
  return Buffer.byteLength(secret, "utf8") >= MIN_SECRET_BYTES;
}

/**
 * Evaluates production boot invariants against the provided environment map.
 */
export function checkProductionPreflight(
  env: PreflightEnv = process.env,
  options: PreflightOptions = {},
): PreflightResult {
  if (env.NODE_ENV !== "production") {
    return { ok: true, errors: [] };
  }

  // Benchmark harnesses deliberately boot production parity (`NODE_ENV=production`
  // + `BENCHMARK=true`) and still skip the secret checks. That remains allowed,
  // but it must never be silent: lane rate guards are bypassed, health diagnostics
  // open, and turbo-auth lives 15 minutes instead of 25 seconds.
  if (env.BENCHMARK === "true" || env.BENCH_VERIFY_RAW === "1" || env.BENCH_VERIFY_RAW === "true") {
    return {
      ok: true,
      errors: [],
      warnings: [
        "BENCHMARK/BENCH_VERIFY_RAW is enabled with NODE_ENV=production. These are harness-only flags: the fast-lane rate guard is bypassed, health diagnostics are exposed, and turbo-auth TTL is extended to 15 minutes. Never deploy this configuration.",
      ],
    };
  }

  const errors: string[] = [];

  // 🛡️ PRODUCTION TEST-MODE GUARD: a test flag alone must never disable the
  // production invariants below. The E2E harness runs a production preview with
  // a real TEST_API_SECRET; the explicit ALLOW_TEST_MODE_IN_PROD opt-in also
  // passes. Anything else is a misconfiguration, not a harness.
  const hasTestFlag =
    env.TEST_MODE === "true" || env.PLAYWRIGHT_TEST === "true" || env.VITE_TEST_MODE === "true";
  if (hasTestFlag) {
    if (resolveTestMode(env as Record<string, string | undefined>)) {
      return { ok: true, errors: [] };
    }
    errors.push(
      "TEST_MODE/PLAYWRIGHT_TEST must not be enabled in production without TEST_API_SECRET or ALLOW_TEST_MODE_IN_PROD=true.",
    );
  }
  // A configured setup token is a first-install credential; a short or blank
  // value is trivially guessable and must not gate an exposed instance.
  if (env.SETUP_TOKEN !== undefined && env.SETUP_TOKEN.length > 0) {
    if (env.SETUP_TOKEN.trim().length < 16) {
      errors.push("SETUP_TOKEN must be at least 16 characters when set.");
    }
  }

  const setupComplete = options.setupComplete ?? true;
  const requireEnvSecrets =
    setupComplete && (!options.allowConfigFileSecrets || env.SVELTY_STRICT_PREFLIGHT === "true");

  if (requireEnvSecrets || env.JWT_SECRET_KEY !== undefined) {
    if (!hasSufficientEntropy(env.JWT_SECRET_KEY)) {
      errors.push("JWT_SECRET_KEY must be set and at least 32 bytes in production.");
    }
  }

  if (requireEnvSecrets || env.ENCRYPTION_KEY !== undefined) {
    if (!hasSufficientEntropy(env.ENCRYPTION_KEY)) {
      errors.push("ENCRYPTION_KEY must be set and at least 32 bytes in production.");
    }
  }

  if (requireEnvSecrets || env.RATE_LIMIT_SECRET !== undefined) {
    if (!hasSufficientEntropy(env.RATE_LIMIT_SECRET)) {
      errors.push("RATE_LIMIT_SECRET must be set and at least 32 bytes in production.");
    } else if (env.RATE_LIMIT_SECRET === env.JWT_SECRET_KEY) {
      errors.push("RATE_LIMIT_SECRET must be distinct from JWT_SECRET_KEY in production.");
    }
  }

  if (env.ADAPTER === "node" && !env.ORIGIN) {
    errors.push("ORIGIN must be set when running with ADAPTER=node in production.");
  }

  if (env.SESSION_MAX_PER_USER === "0" && env.ALLOW_UNBOUNDED_SESSIONS !== "true") {
    errors.push(
      "SESSION_MAX_PER_USER=0 (unbounded sessions) requires explicit ALLOW_UNBOUNDED_SESSIONS=true in production.",
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

/**
 * Runs production preflight checks and throws an Error if any invariant fails.
 */
export function assertProductionPreflight(
  env: PreflightEnv = process.env,
  options: PreflightOptions = {},
): void {
  const result = checkProductionPreflight(env, options);
  if (!result.ok) {
    throw new Error(`[Preflight] Production boot aborted:\n- ${result.errors.join("\n- ")}`);
  }
  for (const warning of result.warnings ?? []) {
    console.warn(`[Preflight] WARNING: ${warning}`);
  }
}
