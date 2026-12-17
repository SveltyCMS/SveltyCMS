/**
 * @file src/utils/tenant-header-override.server.ts
 * @description Single module boundary for the test-mode tenant header override.
 *
 * Dev/test builds read `x-tenant-id` / `x-test-tenant-id` through these helpers.
 * Production builds replace this whole module with a virtual no-op (every
 * helper returns null) via `testBackdoorStripperPlugin`, so a deploy artifact
 * carries no reachable tenant-header read path even if an env gate is
 * misconfigured.
 */

/** Header accessor shared by Fetch `Request` and the WebSocket upgrade context. */
export type HeaderGetter = (name: string) => string | null | undefined;

/** Tenant ids are opaque slugs — reject anything that is not a plain identifier. */
const TENANT_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Validate a tenant slug; rejects empty values, `null` and non-identifier characters. */
export function sanitizeTenantHeaderValue(value: string | null | undefined): string | null {
  if (!value || value === "null" || !TENANT_ID_RE.test(value)) return null;
  return value;
}

/** Turbo-path override: prefers `x-test-tenant-id`, falls back to `x-tenant-id`. */
export function readTenantHeaderOverride(get: HeaderGetter): string | null {
  return sanitizeTenantHeaderValue(get("x-test-tenant-id") ?? get("x-tenant-id"));
}

/** Bypass/WS/hook override: prefers `x-tenant-id`, falls back to `x-test-tenant-id`. */
export function readTestBypassTenantHeader(get: HeaderGetter): string | null {
  return sanitizeTenantHeaderValue(get("x-tenant-id") || get("x-test-tenant-id"));
}

/** Raw `x-test-tenant-id` value (kept for the demo-mode explicit-null check). */
export function readRawTestTenantHeader(get: HeaderGetter): string | null {
  return get("x-test-tenant-id") ?? null;
}
