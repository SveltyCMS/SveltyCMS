/**
 * @file src/hooks.ws.ts
 * @description
 * WebSocket hooks with strong typing and security hardening.
 *
 * Responsibilities include:
 * - Parsing and validating WebSocket upgrade requests.
 * - Normalizing request URLs from varying contexts.
 * - Performing session resolution and tenant checks.
 *
 * ### Features:
 * - Shared session resolution (same pipeline as HTTP: mem LRU → store → Redis → DB)
 * - Test-mode authentication bypass
 * - Tenant isolation verification
 * - Active-connection tracking for graceful shutdown (1001 Going Away)
 * - Transport-supplied peer address (yjs server passes `socket.remoteAddress`)
 */

import { isSecureCookieContext } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import { constantTimeBufferEqual } from "@utils/security/constant-time";
import { resolveTestMode } from "@utils/security/test-mode";
import { readTestBypassTenantHeader } from "@utils/tenant-header-override.server";
import { logger } from "@utils/logger";
import { getDbInitPromise } from "@src/databases/db";
import { getTenantIdFromHostname } from "@utils/tenant";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { getPrivateSettingSync, loadSettingsCache } from "@src/services/core/settings-service";
import { parseCookies } from "@utils/cookie-utils";
import {
  resolveBearerTokenForWebSocket,
  resolveSessionForWebSocket,
} from "@src/hooks/handle-authentication";
import { hasInteractiveMfaAmr } from "@src/databases/auth/two-factor-auth";
import { resolveRoleMfaRequirement } from "@utils/server/mfa-policy.server";
import type { User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/content/types";

/**
 * Minimal socket surface used for connection tracking + close frames.
 * Structural typing keeps this adapter-agnostic (works with uWS-style
 * `end(code, reason)` / `close()` sockets).
 */
interface WsSocket {
  /** Verified peer address attached at open() for the per-IP ceiling. */
  clientIp?: string;
  close?: () => void;
  end?: (code?: number, reason?: string) => void;
}

// ==================== CONNECTION TRACKING ====================
// Active WebSocket connections are tracked for graceful shutdown: on SIGTERM /
// SIGINT the server sends a `1001 Going Away` close frame so clients can
// reconnect cleanly instead of hanging until the adapter force-kicks them.
const activeConnections = new Set<WsSocket>();

// Live connection count per verified peer IP. The upgrade hook used to rebuild
// an array of every open socket and filter it on each handshake — O(open sockets)
// per upgrade, on an unauthenticated path.
const connectionsByIp = new Map<string, number>();

export function open(ws: WsSocket, clientIp?: string) {
  if (clientIp) ws.clientIp = clientIp;
  // Idempotent: a repeated open() must not double-count the peer.
  if (activeConnections.has(ws)) return;
  activeConnections.add(ws);
  if (ws.clientIp) connectionsByIp.set(ws.clientIp, (connectionsByIp.get(ws.clientIp) ?? 0) + 1);
}

export function close(ws: WsSocket) {
  // Only decrement for sockets that were actually tracked.
  if (!activeConnections.delete(ws) || !ws.clientIp) return;
  const remaining = (connectionsByIp.get(ws.clientIp) ?? 1) - 1;
  if (remaining <= 0) connectionsByIp.delete(ws.clientIp);
  else connectionsByIp.set(ws.clientIp, remaining);
}

/**
 * Gracefully close every tracked WebSocket connection.
 * Uses `end(1001, ...)` (Going Away) so clients can auto-reconnect.
 * Falls back to `close()` for sockets that only expose the immediate variant.
 */
export function closeAllConnections(code = 1001, reason = "Server shutting down") {
  const count = activeConnections.size;
  if (count === 0) return 0;
  for (const ws of activeConnections) {
    try {
      (ws as { end?: (c?: number, r?: string) => void }).end?.(code, reason);
      ws.close?.();
    } catch {
      /* socket may already be closing — best effort */
    }
  }
  activeConnections.clear();
  connectionsByIp.clear();
  return count;
}

// ==================== TYPES ====================
export interface WsUpgradeContext {
  url?: URL | string | { href?: string; pathname?: string; hostname?: string };
  cookies?: { get(name: string): string | undefined };
  request?: Request;
  headers?: Headers | Record<string, string | string[] | undefined>;
  req?: {
    headers?: Record<string, string | string[] | undefined>;
    socket?: { remoteAddress?: string };
  };
  socket?: { remoteAddress?: string };
  getClientAddress?: () => string;
  /**
   * Verified peer address supplied by the transport layer (never a client
   * header). The standalone yjs server passes `socket.remoteAddress` here so
   * the per-IP limit sees real addresses instead of "unknown".
   */
  clientIp?: string;
}

interface WsAuthResult {
  profile: User;
  tenantId: string;
  connectedAt: number;
  clientIp?: string;
}

/**
 * Safely resolves verified peer address without trusting spoofable X-Forwarded-For headers.
 * Never defaults to "127.0.0.1" (which would grant unauthorized rate limit exemption).
 */
function getWsClientIp(ctx: WsUpgradeContext): string {
  // Transport-supplied address wins (validated non-empty string).
  const explicitIp = typeof ctx.clientIp === "string" ? ctx.clientIp.trim() : "";
  if (explicitIp.length > 0) return explicitIp;

  if (typeof ctx.getClientAddress === "function") {
    try {
      const ip = ctx.getClientAddress();
      if (ip) return ip;
    } catch {
      /* ignore */
    }
  }
  const sock = ctx.socket || (ctx.req as any)?.socket || (ctx.request as any)?.socket;
  if (sock?.remoteAddress) {
    return sock.remoteAddress;
  }
  return "unknown";
}

// ==================== HELPERS ====================

/** Safely extracts URL from various SvelteKit / adapter contexts */
function normalizeUrl(ctx: WsUpgradeContext): URL {
  try {
    // Direct URL
    if (ctx.url instanceof URL) return ctx.url;

    let raw = "/";
    if (typeof ctx.url === "string") {
      raw = ctx.url;
    } else if (ctx.url && typeof ctx.url === "object") {
      raw = (ctx.url as any).href ?? (ctx.url as any).pathname ?? "/";
    } else {
      raw = ctx.request?.url ?? (ctx.req as any)?.url ?? "/";
    }

    if (raw.includes("://")) return new URL(raw);

    // Reconstruct
    const host =
      ctx.request?.headers?.get("host") ??
      (ctx.headers as any)?.host ??
      (ctx.headers as any)?.Host ??
      (ctx.req?.headers as any)?.host ??
      (ctx.req?.headers as any)?.Host ??
      "localhost";

    const proto =
      ctx.request?.headers?.get("x-forwarded-proto") ??
      (ctx.headers as any)?.["x-forwarded-proto"] ??
      (ctx.req?.headers as any)?.["x-forwarded-proto"] ??
      "http";

    return new URL(`${proto}://${host}${raw.startsWith("/") ? raw : `/${raw}`}`);
  } catch (err) {
    logger.warn("[WS Upgrade] URL normalization failed, using fallback", err);
    return new URL("http://localhost");
  }
}

/**
 * Browser Origin must match the upgrade host. An empty Origin is allowed
 * (non-browser clients and proxies that strip it). A malformed Origin is rejected.
 * Production cookies are SameSite=Strict; this is a second check, not a bypass.
 * Behind a reverse proxy, set ORIGIN (or preserve Host) so the two agree.
 */
export function websocketOriginAllowed(origin: string, requestHost: string): boolean {
  if (!origin) return true;
  if (!requestHost) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  return originHost.toLowerCase() === requestHost.toLowerCase();
}

/** Robust header getter that works across contexts */
function getHeader(ctx: WsUpgradeContext, name: string): string {
  const lower = name.toLowerCase();

  // Request object (preferred)
  if (ctx.request?.headers?.get) {
    return ctx.request.headers.get(lower) || "";
  }

  const headers = ctx.headers || (ctx.req as any)?.headers || {};
  return (
    (headers as Record<string, string>)[lower] ?? (headers as Record<string, string>)[name] ?? ""
  );
}

// ==================== MAIN UPGRADE HOOK ====================

export async function upgrade(ctx: WsUpgradeContext): Promise<WsAuthResult | false> {
  const start = Date.now();

  try {
    const url = normalizeUrl(ctx);
    const originHeader = getHeader(ctx, "origin").trim();
    if (!websocketOriginAllowed(originHeader, url.host)) {
      logger.warn("[WS Upgrade] Origin does not match host");
      return false;
    }

    // Ensure DB + settings are ready
    await Promise.all([
      getDbInitPromise(false, "CORE"),
      loadSettingsCache("global").catch((e) => logger.error("Settings cache load failed", e)),
    ]);

    const cookieHeader = getHeader(ctx, "cookie");
    const authHeader = getHeader(ctx, "authorization").trim();
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
    const bearerToken = bearerMatch?.[1]?.trim() || null;
    // 🛡️ Header only: a secret in the query string lands in proxy/access logs and browser history.
    const testSecret = getHeader(ctx, "x-test-secret");
    const tenantIdHeader = readTestBypassTenantHeader((name) => getHeader(ctx, name));

    // Cookie name handling (secure prefix)
    const isSecure = isSecureCookieContext(url.protocol, url.hostname);
    // Security policy: cookies may only authenticate browser upgrades carrying a verified
    // same-host Origin. Upgrades with an empty Origin must authenticate via Bearer token.
    const hasOrigin = originHeader.length > 0;

    // Extract session ID (only when Origin is present)
    let sessionId: string | null = null;
    if (hasOrigin) {
      if (typeof ctx.cookies?.get === "function") {
        sessionId = readSessionCookie(ctx.cookies, isSecure) || null;
      } else if (cookieHeader) {
        const parsed = parseCookies(cookieHeader);
        sessionId = readSessionCookie({ get: (name: string) => parsed[name] }, isSecure) || null;
      }
    }

    // ==================== TEST MODE BYPASS ====================
    const actualTestSecret =
      getPrivateSettingSync("TEST_API_SECRET") || process.env.TEST_API_SECRET;
    // Same fail-closed rule as the HTTP hooks (production needs a configured secret or the
    // explicit opt-in). The secret may live in private settings rather than the environment.
    const isTestMode = resolveTestMode({
      ...process.env,
      TEST_API_SECRET: actualTestSecret ? String(actualTestSecret) : undefined,
    });

    // 🛡️ Constant-time: compare the bypass secret without an early-exit operator.
    const isAuthorizedTest = Boolean(
      isTestMode &&
      testSecret &&
      actualTestSecret &&
      constantTimeBufferEqual(Buffer.from(testSecret), Buffer.from(actualTestSecret)),
    );

    if (!hasOrigin && !bearerToken && !isAuthorizedTest) {
      if (cookieHeader || typeof ctx.cookies?.get === "function") {
        logger.warn(
          "[WS Upgrade] Rejected cookie authentication with empty Origin; Authorization: Bearer required",
        );
      }
      return false;
    }

    // ==================== SESSION / BEARER RESOLUTION ====================
    // Shared pipeline with HTTP auth (handle-authentication): mem LRU →
    // session store → Redis → DB, with negative cache, idle window,
    // blocked-user cutoff and single-flight coalescing.
    const isMultiTenant = isMultiTenantEnabled();
    const hostTenant = isMultiTenant ? getTenantIdFromHostname(url.hostname, true) : null;
    let profile: User | null = null;
    // Tenant selection is hostname/session-derived only. The `x-tenant-id`
    // header is client-controlled and is honoured exclusively by the
    // secret-gated test-mode override below.
    let tenantId: string | null = hostTenant;

    if (sessionId) {
      const resolved = await resolveSessionForWebSocket(sessionId, {
        tenantId: tenantId as DatabaseId,
        clientIp: getWsClientIp(ctx),
        userAgent: getHeader(ctx, "user-agent") || null,
      });
      if (resolved.ok) {
        profile = resolved.user;
        tenantId = resolved.tenantId ?? tenantId;
        // Session-cookie upgrades are user sessions: a role that mandates MFA
        // requires an interactive second factor in this session's AMR. The role
        // catalog lookup fails closed (throws) when unavailable, so this never
        // downgrades a role-mandated MFA requirement to "not required".
        try {
          const roleRequirement = await resolveRoleMfaRequirement(resolved.user, {
            tenantId: (tenantId ?? null) as DatabaseId | null,
          });
          if (roleRequirement.mfaRequired && !hasInteractiveMfaAmr(resolved.amr)) {
            logger.warn(
              "[WS Upgrade] Rejected - role mandates MFA but session AMR lacks an interactive factor",
              {
                userId: resolved.user._id,
                amr: resolved.amr ?? null,
                mfaVerifiedAt: resolved.mfaVerifiedAt ?? null,
              },
            );
            return false;
          }
        } catch (err) {
          logger.warn(
            "[WS Upgrade] Rejected - failed to resolve role MFA policy for session upgrade",
            {
              userId: resolved.user._id,
              error: err instanceof Error ? err.message : String(err),
            },
          );
          return false;
        }
      }
    } else if (bearerToken) {
      const resolved = await resolveBearerTokenForWebSocket(bearerToken, {
        tenantId: tenantId as DatabaseId,
        clientIp: getWsClientIp(ctx),
      });
      if (resolved.ok) {
        profile = resolved.user;
        tenantId = resolved.tenantId ?? tenantId;
      }
    }

    // ==================== TEST MODE OVERRIDE ====================
    if (isAuthorizedTest) {
      profile ??= {
        _id: "system",
        role: "admin",
        isAdmin: true,
        username: "System",
      } as User;

      tenantId = tenantIdHeader || url.searchParams.get("tenantId") || tenantId || "default";
    }

    // ==================== WEBSOCKET RATE LIMITING ====================
    // 🛡️ Resolve peer address via transport only — never trust raw X-Forwarded-For headers.
    const clientIp = getWsClientIp(ctx);
    const wsRateLimitPrefix =
      process.env.RATE_LIMITER_WEBSOCKETS_REDIS_PREFIX || "svelty:ws:ratelimit:";
    const rawMax =
      process.env.RATE_LIMITER_WEBSOCKETS_MAX_CONNECTIONS ||
      (getPrivateSettingSync as any)("RATE_LIMITER_WEBSOCKETS_MAX_CONNECTIONS") ||
      "100";
    const maxConnsPerIp = parseInt(String(rawMax), 10);

    const isLocalExempt =
      isAuthorizedTest ||
      (process.env.NODE_ENV !== "production" &&
        (clientIp === "127.0.0.1" || clientIp === "::1" || clientIp === "localhost"));

    if (!isLocalExempt) {
      const activeFromIp = connectionsByIp.get(clientIp) ?? 0;
      if (activeFromIp >= maxConnsPerIp) {
        logger.warn(
          `[WS Upgrade] Rate limit exceeded for IP: ${clientIp} (${activeFromIp}/${maxConnsPerIp}) [prefix: ${wsRateLimitPrefix}]`,
        );
        return false;
      }
    }

    // Final security checks
    if (!profile) {
      logger.info(`[WS Upgrade] Rejected - No profile (session: ${!!sessionId})`);
      return false;
    }

    if (isMultiTenant && profile.tenantId && tenantId && profile.tenantId !== tenantId) {
      logger.warn(`[WS Upgrade] Tenant mismatch rejected`, {
        userTenant: profile.tenantId,
        hostTenant: tenantId,
      });
      return false;
    }

    logger.info(`[WS Upgrade] Successful handshake in ${Date.now() - start}ms`, {
      tenantId,
      userId: profile._id,
      isTest: isAuthorizedTest,
    });

    return {
      profile,
      tenantId: tenantId || "default",
      connectedAt: Date.now(),
      clientIp,
    };
  } catch (err) {
    logger.error("[WS Upgrade] Unexpected error during handshake", err);
    return false;
  }
}
