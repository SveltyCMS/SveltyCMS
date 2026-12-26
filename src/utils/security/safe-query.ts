/**
 * @file src/utils/security/safe-query.ts
 * @description Tenant isolation helpers shared by Mongo and SQL adapters.
 *
 * ### Security model
 * - When MULTI_TENANT is on, every query must carry a tenant scope: a real
 *   `tenantId`, the **explicit global scope** (`tenantId: null` → rows with
 *   `tenantId IS NULL`; see docs/reference/architecture/multi-tenancy.mdx),
 *   or a branded system scope (`withSystemScope`).
 * - Fail-closed: a MISSING scope (undefined / empty) throws TENANT_CONTEXT_MISSING.
 * - Soft-delete boundary is applied by default for Mongo-style filters.
 *
 * ### Performance
 * - MULTI_TENANT flag is read through the single 5s cache in
 *   `tenant-isolation.server` (one cache, one invalidation) — no duplicate I/O.
 * - Single-tenant / benchmark paths are near-zero cost.
 * - bypassSafeQuery skips all checks and allocations (ultra-fast path).
 */

import { hasTenantBypass, type SystemTenantScope } from "@src/databases/system-tenant-scope";
import { isMultiTenantEnabled, resetMultiTenantCache } from "@utils/tenant-isolation.server";
import { AppError } from "@utils/error-handling";
import { logger } from "@utils/logger";

export interface SafeQueryOptions {
  /** Branded system capability (scheduler, setup, testing, …). */
  systemScope?: SystemTenantScope;
  includeDeleted?: boolean;
  /** Skip all checks and allocations (hot paths / system). */
  bypassSafeQuery?: boolean;
  tenantId?: string | null;
}

/** Minimal options bag used by SQL adapters (BaseQueryOptions-compatible). */
export interface TenantScopedOptions {
  tenantId?: string | null | undefined;
  systemScope?: SystemTenantScope;
  bypassSafeQuery?: boolean;
}

const PII_KEYS = new Set(["email", "security", "username", "name", "phone", "token", "secret"]);
/** Shared frozen soft-delete predicate — avoids allocating `{ $ne: true }` on every query. */
const NOT_DELETED_FILTER = Object.freeze({ $ne: true });

/**
 * Reset MULTI_TENANT cache (unit tests / config reloads). Delegates to the shared
 * cache so callers cannot drift from `tenant-isolation.server`'s view.
 */
export function resetSafeQueryCache(): void {
  resetMultiTenantCache();
}

/**
 * Sync, cached MULTI_TENANT detection. Hot-path safe (no await).
 * Delegates to `isMultiTenantEnabled()` — the single cached source of truth
 * shared with the auth, rate-limit and security hooks. Demo mode implies tenant
 * isolation there (one seeded tenant per visitor).
 */
export function isMultiTenantMode(): boolean {
  return isMultiTenantEnabled();
}

/**
 * Fail-closed tenant gate for SQL + Mongo parity.
 * Zero work when single-tenant, bypassed, or tenantId already present.
 *
 * Whether the options carry an explicit tenant scope decision:
 * `null` IS such a decision — it selects the **global layer** (rows with
 * `tenantId IS NULL` — global roles, global collections, system settings, the
 * global administrator). The string `"global"` maps to "no filter" in
 * `getEffectiveTenantId`; only a *missing* value (undefined / `""`) means
 * "no context" and fails closed.
 *
 * Deliberately NOT stricter: rejecting the documented explicit global scope
 * (multi-tenancy.mdx → "Explicit Global Scope") broke every global-tenant read
 * once MULTI_TENANT was active — including the setup admin visiting public pages.
 * The API layer keeps its own TENANT_REQUIRED guards, so tenantless *requests*
 * are still rejected at the boundary.
 */
export function assertTenantContext(
  options?: TenantScopedOptions | null,
  operation = "query",
): void {
  // Single-tenant / global hot path: no-op before any option inspection (cached 5s flag).
  if (!isMultiTenantMode()) return;
  // System scope (branded) or ultra-fast path
  if (hasTenantBypass(options)) return;
  const tenantId = options?.tenantId;
  if (tenantId !== undefined && tenantId !== "") {
    // A present tenantId — including the explicit global `null` — is a scope decision.
    return;
  }

  logger.error(`[TenantContext] Security Violation on ${operation}: MULTI_TENANT without tenantId`);
  throw new AppError(
    `Security Violation: Attempted to execute ${operation} without tenant context in Multi-Tenant mode.`,
    500,
    "TENANT_CONTEXT_MISSING",
  );
}

/**
 * Validates that a query object includes a tenantId if Multi-Tenancy is enabled.
 * Also enforces Soft Delete boundaries by default (Mongo-style filters).
 */
export function safeQuery<T extends Record<string, any>>(
  query: T,
  tenantId?: string | null,
  options: SafeQueryOptions = {},
): T {
  if (options.bypassSafeQuery) return query;

  const isMultiTenant = isMultiTenantMode();
  // Both checks are pure; hoist them so the multi-tenant gate and the
  // tenant-merge condition share one evaluation instead of two.
  const tenantScope = tenantId !== undefined && tenantId !== "";
  const tenantBypass = hasTenantBypass(options);

  if (isMultiTenant && !tenantScope && !tenantBypass) {
    const redactedQuery = Object.fromEntries(
      Object.entries(query).map(([k, v]) => [PII_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : v]),
    );
    logger.error(
      `[SafeQuery] Security Violation! Query: ${JSON.stringify(redactedQuery)}, Options: ${JSON.stringify(options)}, MultiTenant: true`,
    );
    throw new AppError(
      "Security Violation: Attempted to execute query without tenant context in Multi-Tenant mode.",
      500,
      "TENANT_CONTEXT_MISSING",
    );
  }

  let secureQuery: T = query;
  let hasChanges = false;

  // SQL/Mongo parity: the legacy `"global"` sentinel means "no tenant predicate"
  // (see `getEffectiveTenantId` — `"global"` → undefined). It is still a valid
  // scope decision for the fail-closed gate above, but it must not be stamped as
  // a literal `tenantId: "global"` filter — rows created under the global layer
  // carry `tenantId: null`/missing, so a literal filter matched nothing (Mongo
  // GDPR lookups failed while SQL found the same user).
  const effectiveTenantId = tenantId === "global" ? undefined : tenantId;
  const hasTenantPredicate = effectiveTenantId !== undefined;

  const queryTenant = (query as { tenantId?: unknown }).tenantId;
  if (
    // Cheapest identity check first: an already-scoped query exits before
    // any further inspection.
    queryTenant !== effectiveTenantId &&
    hasTenantPredicate &&
    !tenantBypass &&
    // The global scope must not widen a narrower explicit filter on the query.
    !(effectiveTenantId === null && queryTenant !== undefined && queryTenant !== "")
  ) {
    secureQuery = { ...query };
    (secureQuery as Record<string, unknown>).tenantId = effectiveTenantId;
    hasChanges = true;
  }

  if (!options.includeDeleted) {
    const del = query.isDeleted;
    const isAlreadyFiltered =
      del !== null && typeof del === "object" && (del as Record<string, unknown>).$ne === true;
    if (!isAlreadyFiltered) {
      if (!hasChanges) secureQuery = { ...query };
      (secureQuery as Record<string, unknown>).isDeleted = NOT_DELETED_FILTER;
    }
  }

  return secureQuery;
}
