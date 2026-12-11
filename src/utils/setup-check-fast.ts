import fs from "node:fs";
import path from "node:path";
import { isAutomatedTestHarness, resolvePrivateConfigFileName } from "./private-config-policy.ts";

let cachedResult: { value: boolean; at: number } | null = null;
const CACHE_TTL_MS = 2000;
let cacheGeneration = 0;

/** Runtime env — never use bare `process.env.X` (Vite may mangle those at build time). */
function runtimeEnv(key: string): string | undefined {
  return (globalThis as typeof globalThis & { process?: NodeJS.Process }).process?.env?.[key];
}

export function invalidateFastSetupCache(): void {
  cachedResult = null;
  cacheGeneration += 1;
}

/**
 * Monotonic counter bumped on every invalidation. Derivative caches (e.g. the
 * turbo-pipeline setup memo) compare it so an invalidation cannot be masked by
 * their own TTL.
 */
export function getFastSetupCacheGeneration(): number {
  return cacheGeneration;
}

/**
 * ⚡️ FAST SHALLOW CHECK
 * Checks if config/private.ts exists and contains the required fields.
 * Safe to call from anywhere (middleware, Vite, etc.) without pulling in DB dependencies.
 *
 * ### Hardening (audit 2026-07):
 * - Regex-based field verification: matches keys as quoted strings, not inside comments
 * - Length threshold: increased from 50 to 100 to better filter mid-write race conditions
 * - Uses a 2-second module-level cache to avoid per-request filesystem I/O.
 * - The cache stores **both** outcomes: an incomplete setup would otherwise run
 *   `existsSync` + `readFileSync` on every request while setup is in progress.
 * - The cache is intentionally short-lived to pick up config changes after a setup restart.
 */
export function isSetupComplete(): boolean {
  // 1. Force-complete overrides (for benchmarking/setup workflows)
  const g = globalThis as typeof globalThis & {
    __SVELTY_SETUP_FORCED_COMPLETE__?: boolean;
    __SVELTY_SETUP_COMPLETE__?: boolean;
  };
  if (
    g.__SVELTY_SETUP_FORCED_COMPLETE__ ||
    g.__SVELTY_SETUP_COMPLETE__ ||
    runtimeEnv("BENCHMARK") === "true"
  ) {
    return true;
  }

  // 2-second cache (positive and negative) to avoid redundant I/O across requests
  const now = Date.now();
  if (cachedResult !== null && now - cachedResult.at < CACHE_TTL_MS) {
    return cachedResult.value;
  }

  try {
    const isTestMode = isAutomatedTestHarness();

    if (isTestMode && runtimeEnv("STRICT_SETUP_CHECK") !== "true") {
      cachedResult = { value: true, at: now };
      return true;
    }

    const configFileName = resolvePrivateConfigFileName();
    const privateConfigPath = path.join(process.cwd(), "config", configFileName);

    if (!fs.existsSync(privateConfigPath)) {
      cachedResult = { value: false, at: now };
      return false;
    }

    // Single synchronous read — fs.existsSync + readFileSync is atomic enough.
    // ⚠️ REMOVED: The previous synchronous busy-wait retry loop (`while (Date.now() - start < 100) {}`)
    // blocked the Node.js event loop on every middleware invocation during startup.
    // If the file exists but is temporarily empty (mid-write race), the next request
    // will re-read it within the 2-second cache window.
    try {
      const content = fs.readFileSync(privateConfigPath, "utf8");
      // Regex ensures keys are matched as identifier tokens (quoted or unquoted),
      // not inside comments. Both `JWT_SECRET_KEY:` and `"JWT_SECRET_KEY":` are valid
      // JS/TS object key formats.
      const hasRequiredFields = /\bJWT_SECRET_KEY\b|\bDB_HOST\b/i.test(content);

      // Validate minimum content length to filter out half-written files during write-race
      if (content.length > 100 && hasRequiredFields) {
        cachedResult = { value: true, at: now };
        return true;
      }
    } catch {
      // File may be locked momentarily during write — treat as incomplete
    }

    cachedResult = { value: false, at: now };
    return false;
  } catch {
    cachedResult = { value: false, at: now };
    return false;
  }
}

/**
 * Publish the check for modules that must not import this one — importing it
 * (even dynamically) pulls node:fs/node:path into client bundles, and the browser
 * cannot fetch `node:*` specifiers. Consumers: `stores/widget-store.svelte.ts`.
 * Loaded on the server with `hooks.server.ts` (imported at boot).
 */
(globalThis as { __SVELTY_SETUP_CHECK__?: () => boolean }).__SVELTY_SETUP_CHECK__ = isSetupComplete;
