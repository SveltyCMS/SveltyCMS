/**
 * @file src/hooks/handle-rate-limit.ts
 * @description Enterprise-grade hardware-aware rate limiting middleware with Token-Bucket burst management, Redis fallback, and adaptive throttling.
 *
 * Single mutation limiter: Redis L2 token buckets with in-memory fallback,
 * system-pressure EWMA (capacity shrink, not cost inflate), endpoint credits,
 * and RBAC/tenant-plan caches (no DB on this path).
 *
 * ### Features:
 * - **Token-Bucket Algorithm**: Continuous token replenishment for precise burst control (no window-boundary spikes)
 * - **Redis-Primary with Local Fallback**: Distributed token buckets in Redis L2, with automatic switch to local memory on Redis disconnect or timeout (>15ms)
 * - **Adaptive Throttling**: RBAC-seeded role tiers (Admin 10x, staff/guest 2x, anonymous 1x) × cached tenant plan × system-pressure scale
 * - **Two-tier token buckets**: per-IP (fine-grained) + per-tenant (aggregate)
 * - **Dedicated `/api/commerce` lane**: isolated buckets + tighter cap so guest
 *   cart/coupon/checkout floods cannot exhaust admin API quota (and vice versa)
 * - Per-tenant limit defaults to 10x the per-IP limit, preventing noisy-tenant starvation
 * - Sync client-key hashing (no async wasm on mutation hot path)
 * - Zero-tax hot path: instantaneous sync fallback when Redis is unconfigured or unavailable
 * - Mutation rejection when heap > 90%
 * - Content-negotiated 429: JSON for `/api/*` + Accept: json, HTML for browsers
 * - Skips setup/health/POST-only public paths
 *
 * ### Security:
 * - Client IP via `getClientIp()` / `event.getClientAddress()` only — never trust
 *   raw `X-Forwarded-For` from the client (proxy must set address adapter)
 * - Fail-open: if pressure monitor is off, scale stays 1.0
 * - No PII stored: only hashed IPs in the tracking map
 * - Auto-cleanup: expired entries pruned every 60s
 * - Mutable header injection via `withMutableHeaders` (immutable Response safety)
 */

import type { RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { logger } from "@utils/logger";
import { renderRateLimitPage } from "@utils/rate-limit-page";
import { generateSecureToken } from "@utils/native-utils";
import {
  getClientIp,
  getRequestFlags,
  isTestBypassRequest,
  prefersJsonResponse,
  withMutableHeaders,
} from "@utils/hook-utils";
import { getTenantIdFromHostname } from "@utils/tenant";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { applyAllSecurityHeaders } from "./handle-security-headers";
import { getEndpointCost } from "@utils/rate-limit/endpoint-cost";
import { velocityCostMultiplier } from "@utils/rate-limit/request-velocity";
import {
  shouldRejectMutations,
  startPressureMonitor,
  getPressureScale,
} from "@utils/rate-limit/system-pressure";
import { resolveUserTier } from "@utils/rate-limit/adaptive";
import { getTenantPlanScale } from "@utils/rate-limit/tenant-plan";
import { initRateLimiter, rateLimitSyncOrAsync, resetRateLimitStores } from "@utils/rate-limit";
import { hashClientKeySync } from "@utils/rate-limit/rate-limiter";
import {
  getSessionCookieName,
  isAdmin,
  isSecureCookieContext,
  SESSION_COOKIE_NAME,
} from "@src/databases/auth/constants";

// Eager start — EWMA loop + Redis connect (fail-open to memory)
startPressureMonitor();
void initRateLimiter();

// ─── Constants ─────────────────────────────────────────────────────────────

const DEFAULT_WINDOW_MS = 60_000;

type RateLimitLane = "commerce" | "default";

const COMMERCE_PREFIX = "/api/commerce";

/** Coupon brute-force / checkout spam costs more than a cart line update. */
const COMMERCE_SENSITIVE_PREFIXES = [
  "/api/commerce/coupon",
  "/api/commerce/pay",
  "/api/commerce/checkout",
  "/api/commerce/confirm",
] as const;
const COMMERCE_SENSITIVE_COST = 4;

function getRateLimitLane(pathname: string): RateLimitLane {
  return pathname.startsWith(COMMERCE_PREFIX) ? "commerce" : "default";
}

function isCommerceSensitive(pathname: string): boolean {
  for (let i = 0; i < COMMERCE_SENSITIVE_PREFIXES.length; i++) {
    if (pathname.startsWith(COMMERCE_SENSITIVE_PREFIXES[i])) return true;
  }
  return false;
}

/**
 * Dynamically resolves the per-IP mutation ceiling on every check — module-load
 * evaluation froze process.env.RATE_LIMIT_MAX_REQUESTS (test harnesses and
 * benchmark runners set it at runtime after this module is loaded).
 *
 * Commerce is a public guest lane: default is 40% of the general ceiling
 * (`RATE_LIMIT_COMMERCE_MAX_REQUESTS` overrides). Benchmarks that raise
 * `RATE_LIMIT_MAX_REQUESTS` therefore raise commerce too unless they set the
 * commerce env explicitly.
 */
function getMaxRequests(lane: RateLimitLane = "default"): number {
  const general =
    Number(process.env.RATE_LIMIT_MAX_REQUESTS) ||
    (process.env.NODE_ENV !== "production" ? 1000 : 100);
  if (lane !== "commerce") return general;
  const explicit = Number(process.env.RATE_LIMIT_COMMERCE_MAX_REQUESTS);
  if (explicit > 0) return explicit;
  return Math.max(1, Math.floor(general * 0.4));
}

/** Aggregate tenant ceiling (10x the per-IP ceiling for that lane). */
function getTenantMaxRequests(lane: RateLimitLane = "default"): number {
  return getMaxRequests(lane) * 10;
}

/**
 * Dynamically resolves the rate-limit window on every check — mirror of
 * `getMaxRequests`. Benchmarks set `RATE_LIMIT_WINDOW_MS` at runtime to make
 * cooldown/recovery tests deterministic instead of waiting the 60s default.
 */
function getWindowMs(): number {
  const configured = Number(process.env.RATE_LIMIT_WINDOW_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_WINDOW_MS;
}

function getLaneCost(pathname: string, pressureCost: number): number {
  return isCommerceSensitive(pathname) ? pressureCost * COMMERCE_SENSITIVE_COST : pressureCost;
}

// Paths excluded from rate limiting
const EXCLUDED_PREFIXES = [
  "/api/setup",
  "/api/system/health",
  "/favicon.ico",
  "/.well-known",
  "/api/testing",
];

// ─── Types ────────────────────────────────────────────────────────────────

export interface AdaptiveUserTier {
  role: string;
  multiplier: number;
}

// ─── Adaptive User Profile Resolution ──────────────────────────────────────

/** Minimal shape of the user snapshot returned by the sync session peeker. */
type PeekedSessionUser = {
  _id?: string;
  email?: string;
  role?: string;
  isAdmin?: boolean;
};

export function peekSessionUserSync(
  sessionId: string,
  tenantId?: string | null,
): PeekedSessionUser | null {
  const peeker = (globalThis as Record<symbol, unknown>)[Symbol.for("svelty.session.peeker")] as
    | ((sessionId: string, tenantId?: string | null) => PeekedSessionUser | null)
    | undefined;
  if (typeof peeker === "function") {
    try {
      // Tenant-scoped: the in-memory session cache is keyed by tenant + id, so a
      // peek without the tenant must never resolve another tenant's user.
      return tenantId ? peeker(sessionId, tenantId) : null;
    } catch {
      return null;
    }
  }
  return null;
}

const TIER_CAP_MULTIPLIER: Record<string, number> = {
  admin: 10,
  staff: 2,
  guest: 2,
  anonymous: 1,
};

const ADAPTIVE_TIERS: Record<string, AdaptiveUserTier> = {
  admin: Object.freeze({ role: "admin", multiplier: 10 }),
  staff: Object.freeze({ role: "staff", multiplier: 2 }),
  guest: Object.freeze({ role: "guest", multiplier: 2 }),
  anonymous: Object.freeze({ role: "anonymous", multiplier: 1 }),
};

const EMPTY_ADAPTIVE_CONTEXT = Object.freeze({});

export function resolveAdaptiveUserTier(event: RequestEvent): AdaptiveUserTier {
  let user: { role?: string; isAdmin?: boolean } | null | undefined = (
    event.locals as { user?: { role?: string; isAdmin?: boolean } } | undefined
  )?.user;
  if (!user) {
    try {
      const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
      const cookieName = getSessionCookieName(isSecure);
      // Secure contexts accept only `__Host-` — a plain cookie can be planted
      // by a sibling subdomain and must not steer tier classification either.
      const sessionId = isSecure
        ? event.cookies.get(cookieName)
        : event.cookies.get(cookieName) || event.cookies.get(SESSION_COOKIE_NAME);
      user = sessionId
        ? peekSessionUserSync(sessionId, event.locals.tenantId as string | undefined)
        : null;
    } catch {
      user = null;
    }
  }
  const tier = resolveUserTier({
    role: user?.role,
    isAdmin: user ? isAdmin(user) : false,
    userId: user ? "session" : null,
  });
  return ADAPTIVE_TIERS[tier] ?? { role: tier, multiplier: TIER_CAP_MULTIPLIER[tier] ?? 1 };
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function withSecurityHeaders(response: Response, event: RequestEvent): Response {
  return withMutableHeaders(response, (headers) => {
    applyAllSecurityHeaders(
      headers,
      event.url.protocol === "https:",
      event.request.headers.get("origin"),
      event.url.pathname,
    );
  });
}

function isExcluded(pathname: string): boolean {
  return EXCLUDED_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** Build a 429 body that matches the client (JSON API vs browser HTML). */
function buildRateLimitResponse(
  event: RequestEvent,
  opts: {
    retryAfterSeconds: number;
    limit: number;
    reason: string;
    scope?: "ip" | "tenant";
    lane: RateLimitLane;
  },
): Response {
  const { retryAfterSeconds, limit, reason, scope, lane } = opts;
  const headers: Record<string, string> = {
    "Retry-After": String(retryAfterSeconds),
    "X-RateLimit-Limit": String(limit),
    "X-RateLimit-Remaining": "0",
    "X-RateLimit-Reset": String(retryAfterSeconds),
    "X-RateLimit-Lane": lane,
  };
  if (scope === "tenant") headers["X-RateLimit-Scope"] = "tenant";

  if (prefersJsonResponse(event)) {
    return new Response(
      JSON.stringify({
        success: false,
        error: reason,
        code: "RATE_LIMITED",
        retryAfter: retryAfterSeconds,
        lane,
        ...(scope ? { scope } : {}),
      }),
      {
        status: 429,
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
      },
    );
  }

  const nonce = generateSecureToken(16);
  return new Response(
    renderRateLimitPage({
      retryAfter: `${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}`,
      retryAfterSeconds,
      pathname: event.url.pathname,
      reason,
      nonce,
    }),
    {
      status: 429,
      headers: {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      },
    },
  );
}

// ─── Public API ────────────────────────────────────────────────────────────

/**
 * SvelteKit handle function for hardware-aware rate limiting.
 *
 * Apply AFTER security headers but BEFORE authentication in the pipeline,
 * so that unauthenticated brute-force attempts are rate-limited.
 */
export const handleRateLimit: Handle = async ({ event, resolve }) => {
  // Skip non-mutating GET/HEAD/OPTIONS immediately (mutations only)
  const method = event.request.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return resolve(event);
  }

  const pathname = event.url.pathname;
  const flags = getRequestFlags(event.locals);

  // Only first-install and the test harness are exempt. Login, auth, system and
  // settings mutations are `isBootstrap` too (for the system-state flow) but must
  // pay the limiter — otherwise credential stuffing and lockout spraying are free.
  if (flags.isStatic || pathname.startsWith("/api/setup") || pathname.startsWith("/api/testing")) {
    return resolve(event);
  }

  // Skip excluded paths
  if (isExcluded(pathname)) {
    return resolve(event);
  }

  // Bypass rate limiting only in explicit test environments (E2E/integration).
  // A validated x-test-secret alone NO LONGER bypasses rate limiting — benchmark
  // runs measure production semantics and must pay the same cost as real traffic.
  const clientIp = getClientIp(event);
  const isLocal =
    clientIp === "127.0.0.1" || clientIp === "::1" || event.url.hostname === "localhost";
  if (isLocal && isTestBypassRequest(event)) {
    return resolve(event);
  }

  const lane = getRateLimitLane(pathname);
  const now = Date.now();
  const multiTenant = isMultiTenantEnabled();
  const resolvedTenant = multiTenant ? getTenantIdFromHostname(event.url.hostname, true) : null;
  const clientKey = hashClientKeySync(
    `${clientIp || "unknown"}:${resolvedTenant || "global"}:${lane}`,
  );
  // 🚀 LANE-LEAN RATE LIMIT: the warm collection write lane sets this flag —
  // the in-memory bucket enforces synchronously and the Redis ledger gets the
  // spend propagated after the response (see rateLimit({ asyncRemote })).
  const asyncRemote = Boolean(
    (event.locals as { __rateLimitAsyncRemote?: boolean }).__rateLimitAsyncRemote,
  );

  // 🚀 ADAPTIVE THROTTLING: dynamic bucket capacity scaled by user profile/role
  const userTier = resolveAdaptiveUserTier(event);
  const tenantId = resolvedTenant;
  const pressureScale = getPressureScale(
    userTier.role === "admin"
      ? "admin"
      : userTier.role === "staff"
        ? "staff"
        : userTier.role === "guest"
          ? "guest"
          : "anonymous",
  );
  const planScale = getTenantPlanScale(tenantId);
  const baseMaxRequests = getMaxRequests(lane);
  const maxRequests = Math.max(
    1,
    Math.round(baseMaxRequests * userTier.multiplier * pressureScale * planScale),
  );

  if (shouldRejectMutations()) {
    logger.warn(`[RateLimit] Mutation rejected — heap pressure critical (${clientKey})`, {
      pathname,
      method,
    });
    return withSecurityHeaders(
      new Response(
        JSON.stringify({
          error: "Service temporarily unavailable due to high system load",
          code: "HEAP_PRESSURE",
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "30",
          },
        },
      ),
      event,
    );
  }

  const endpointCost = getEndpointCost(pathname);
  const velocity = userTier.role === "admin" ? 1 : velocityCostMultiplier(clientKey, now);
  const cost = getLaneCost(pathname, Math.max(1, Math.round(endpointCost * velocity)));

  const windowMs = getWindowMs();
  const refillPerSecond = maxRequests / (windowMs / 1000);
  const ipDecisionOrP = rateLimitSyncOrAsync({
    context: EMPTY_ADAPTIVE_CONTEXT,
    namespace: `ip:${clientKey}`,
    cost,
    record: true,
    asyncRemote,
    base: {
      capacity: maxRequests,
      refillPerSecond,
      maxRequests,
      windowMs,
    },
  });
  const ipDecision = ipDecisionOrP instanceof Promise ? await ipDecisionOrP : ipDecisionOrP;

  // Per-IP rate limit exceeded
  if (!ipDecision.allowed) {
    logger.warn(
      `[RateLimit] ${clientKey} exceeded limit (${ipDecision.remaining}/${maxRequests}, pressure ${pressureScale}, role: ${userTier.role})`,
      { pathname, method },
    );
    return withSecurityHeaders(
      buildRateLimitResponse(event, {
        retryAfterSeconds: ipDecision.retryAfterSeconds,
        limit: maxRequests,
        reason: "Too Many Requests",
        scope: "ip",
        lane,
      }),
      event,
    );
  }

  // ─── Per-Tenant Bucket Check (multi-tenant only) ──────────────────────
  // Aggregate tenant limit independent of individual IP limits — prevents one
  // noisy tenant from starving others when each IP stays under the IP cap.
  // Skipped entirely when multi-tenancy is off: a single shared aggregate
  // bucket is a site-wide 429 DoS vector, not a protection.

  const tenantKey =
    multiTenant && resolvedTenant && resolvedTenant !== "global"
      ? `${resolvedTenant}:${lane}`
      : null;
  let tenantRemaining = maxRequests;

  if (tenantKey) {
    const baseTenantMax = getTenantMaxRequests(lane);
    const tenantMaxRequests = Math.max(1, Math.round(baseTenantMax * pressureScale * planScale));
    const tenantDecisionOrP = rateLimitSyncOrAsync({
      context: EMPTY_ADAPTIVE_CONTEXT,
      namespace: `tenant:${tenantKey}`,
      cost,
      record: false,
      asyncRemote,
      base: {
        capacity: tenantMaxRequests,
        refillPerSecond: tenantMaxRequests / (windowMs / 1000),
        maxRequests: tenantMaxRequests,
        windowMs,
      },
    });
    const tenantDecision =
      tenantDecisionOrP instanceof Promise ? await tenantDecisionOrP : tenantDecisionOrP;

    tenantRemaining = tenantDecision.remaining;

    if (!tenantDecision.allowed) {
      logger.warn(
        `[RateLimit] Tenant ${tenantKey} exceeded limit (${tenantDecision.remaining}/${tenantMaxRequests}, pressure ${pressureScale})`,
        { pathname, method, tenant: tenantKey },
      );
      return withSecurityHeaders(
        buildRateLimitResponse(event, {
          retryAfterSeconds: tenantDecision.retryAfterSeconds,
          limit: tenantMaxRequests,
          reason: "Too Many Requests — tenant limit reached",
          scope: "tenant",
          lane,
        }),
        event,
      );
    }
  }

  const response = await resolve(event);

  // Clone headers — resolve() Responses are often immutable
  return withMutableHeaders(response, (headers) => {
    headers.set("x-ratelimit-limit", String(maxRequests));
    headers.set("x-ratelimit-remaining", String(ipDecision.remaining));
    headers.set("x-ratelimit-reset", String(ipDecision.retryAfterSeconds));
    headers.set("x-ratelimit-lane", lane);
    // Tenant telemetry only meaningful when a tenant bucket actually exists.
    if (tenantKey) {
      headers.set("x-ratelimit-tenant-remaining", String(tenantRemaining));
    }
  });
};

/**
 * Reset all rate limit buckets (for testing).
 */
export function resetRateLimitBuckets(): Promise<void> {
  return resetRateLimitStores();
}
