/**
 * @file src/utils/security/test-mode.ts
 * @description Dependency-free test-mode resolver shared by client-safe and server modules.
 *
 * The resolver lives outside `hook-utils` because secure-cookie helpers are
 * imported by browser components and must not pull server-only modules into the
 * client graph.
 *
 * ### Features:
 * - Production-gated: a test flag is honoured only with `TEST_API_SECRET` or
 *   `ALLOW_TEST_MODE_IN_PROD=true`
 * - Pure function: unit- and mutation-testable with an explicit env bag
 * - No imports, so both bundle graphs can use it
 */

/** Environment keys that participate in test-mode resolution. */
export type TestModeEnv = Record<string, string | undefined> | undefined;

/**
 * Resolve test-mode from an environment bag.
 *
 * Deliberately permissive in development (the E2E preview servers rely on the
 * flag even when `NODE_ENV` is unset), fail-closed in production: there, a test
 * flag is honoured only with a non-empty `TEST_API_SECRET` or the explicit
 * `ALLOW_TEST_MODE_IN_PROD=true` override. The `/api/testing` gate in
 * `test-bypass.server.ts` keeps its own stricter production hard-gate.
 */
export function resolveTestMode(env: TestModeEnv): boolean {
  if (!env) return false;
  const isProd = env.NODE_ENV === "production";
  const hasTestFlag =
    env.TEST_MODE === "true" || env.VITE_TEST_MODE === "true" || env.PLAYWRIGHT_TEST === "true";
  if (!hasTestFlag) return false;
  return !isProd || Boolean(env.TEST_API_SECRET) || env.ALLOW_TEST_MODE_IN_PROD === "true";
}
