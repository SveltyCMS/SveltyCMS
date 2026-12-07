/**
 * @file src/hooks/handle-turbo-get.ts
 * @description
 * Turbo GET fast-path serving pre-compressed cached responses, including zstd.
 *
 * Short-circuits authenticated GET/HEAD/OPTIONS on cacheable API prefixes when:
 * 1. A valid session cookie maps to a warm turbo auth context, and
 * 2. `responseCache` has a pre-stringified response tuple.
 */

import type { Handle } from "@sveltejs/kit/hooks";
import type { User, Role } from "@src/databases/auth/types";
import type { DatabaseId } from "../content/types";
import {
  responseCache,
  buildGraphQLResponseCacheKey,
  type CachedResponseEntry,
} from "@src/services/cache/response-cache";
import {
  collectionEtagMatches,
  tryCollectionNotModified,
} from "@src/services/cache/collection-etag";
import {
  parseCacheControlStalePolicy,
  staleResponseHeader,
  type StaleWindowPolicy,
} from "@src/services/cache/stale-window";
import { CACHEABLE_PREFIXES } from "./handle-request-classifier";
import { ENDPOINT_PERMISSIONS } from "@src/routes/api/[...path]/endpoint-permissions";
import { isSecureCookieContext, isAdmin } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import {
  getRoleBitsetVersion,
  hasPermissionBitmask,
  isPermissionBitsetStale,
} from "@src/databases/auth/permission-bitmask";
import {
  getCallerRoles,
  hasPermissionWithRoles,
  validateSessionMfaRequirement,
} from "@src/databases/auth/permissions";
import { isSessionRevoked } from "@src/databases/auth/revocation-epoch";
import {
  isDistributedSessionRevokedSync,
  registerTurboCacheEvictHooks,
} from "@src/databases/auth/revocation-publish.server";
import { isSurfaceStepUp, type SessionRiskAction } from "@src/databases/auth/session-user";
import { resolveRequestTenant } from "./request-tenant";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { applyAllSecurityHeaders } from "./handle-security-headers";
import { getRequestFlags } from "@utils/hook-utils";
import {
  negotiateEncoding,
  hasNativeCompression,
  setCompressionHeaders,
} from "./handle-compression";
import { Policy } from "./policy";

export interface TurboAuthContext {
  user: User;
  roles: Role[];
  /** Narrowed roles the caller actually holds (derived once when the context is primed). */
  callerRoles: Role[];
  tenantId: DatabaseId | null;
  expiresAt: number;
  /** Timestamp (ms) when this session snapshot was first minted into turboAuthCache. */
  issuedAtMs: number;
  /** Absolute maximum lifetime cap (ms) so sliding TTL cannot outlive periodic re-auth. */
  maxExpiresAt: number;
  /** Monotonic security stamp for instant revocation on logout/password/role changes. */
  securityStamp?: number;
  permMask?: bigint;
  /** IP captured with the session. Absent until the auth hook has seen the row. */
  boundIp?: string | null;
  /** User-agent captured with the session. A later change steps mutations up. */
  boundUserAgent?: string | null;
  /** RFC 8176 authentication method references for the session (e.g. ["pwd", "mfa"]). */
  amr?: string[];
  /** ISO timestamp of the interactive second factor, when one was completed. */
  mfaVerifiedAt?: string;
  /**
   * True once the full authorization hook has loaded the caller's roles for
   * this context. A login-primed context starts with `roles: []`; without this
   * marker an empty role list would look like "no MFA required" instead of
   * "role policy not loaded yet".
   */
  mfaPolicyKnown?: boolean;
  /** Last computed surface risk; consumers may recompute per request instead. */
  risk?: SessionRiskAction;
  /**
   * Role/permission epoch this context was compiled at.
   *
   * Turbo consumers (fast lanes) authorize from `permMask` without running the
   * auth pipeline, so a role edit would otherwise keep serving the old grants
   * for the whole sliding TTL. `isPermissionBitsetStale()` compares this value
   * against the live epoch and forces a fall-through to the pipeline instead.
   */
  permRev?: number;
  /** Pre-calculated hot identity attributes for zero-allocation turbo fast lanes */
  isAdmin: boolean;
  userId: string | null;
  userSegment: string;
  role?: string;
  /** Pre-evaluated MFA satisfaction (`mfaPolicyKnown === true && validateSessionMfaRequirement(...)`). */
  mfaSatisfied?: boolean;
}

declare const __IS_BENCHMARK__: boolean | undefined;

const turboAuthCache = new Map<string, TurboAuthContext>();
export { turboAuthCache };
const TURBO_AUTH_CACHE_MAX = 5000;
const userSecurityStamps = new Map<string, number>();

/**
 * Returns the current monotonic security stamp for a user (0 if never bumped).
 */
export function getSecurityStamp(userId: string | null | undefined): number {
  if (userSecurityStamps.size === 0 || !userId) return 0;
  return userSecurityStamps.get(userId) ?? 0;
}

/**
 * Increments a user's security stamp for instant session-cache revocation
 * on logout, password reset, or role changes.
 */
export function bumpSecurityStamp(userId: string | null | undefined): number {
  if (!userId) return 0;
  const next = (userSecurityStamps.get(userId) ?? 0) + 1;
  userSecurityStamps.set(userId, next);
  return next;
}

// 🚀 TURBO AUTH CACHE: Fixed 25s TTL keyed by sessionId + securityStamp.
// Compile-time __IS_BENCHMARK__ is false in plain production builds so Rollup
// strips the 15m benchmark TTL completely, while harness builds (COMPILE_ALL_ADAPTERS=true)
// still honor runtime BENCHMARK=true so long benchmark runs don't expire at 25s.
const isBenchmarkRuntime =
  (typeof __IS_BENCHMARK__ !== "undefined" ? __IS_BENCHMARK__ : true) &&
  typeof process !== "undefined" &&
  process.env.BENCHMARK === "true";
const TURBO_AUTH_TTL_MS = isBenchmarkRuntime ? 15 * 60_000 : 25_000;
const TURBO_AUTH_MAX_LIFETIME_MS = 15 * 60_000;

export function setTurboAuthContext(
  sessionId: string,
  user: User,
  roles: Role[],
  tenantId: DatabaseId | null,
  permMask?: bigint,
  permRev?: number,
  auth?: { amr?: string[]; mfaVerifiedAt?: string; mfaPolicyKnown?: boolean },
  callerRoles?: Role[],
): void {
  const previous = turboAuthCache.get(sessionId);
  if (previous) {
    turboAuthCache.delete(sessionId);
  } else if (turboAuthCache.size >= TURBO_AUTH_CACHE_MAX) {
    const firstKey = turboAuthCache.keys().next().value;
    if (firstKey) turboAuthCache.delete(firstKey);
  }

  const userId = user?._id || (user as unknown as { id?: string })?.id || null;
  const userSegment = userId ? `u:${String(userId)}` : "anon";
  const userAdmin = isAdmin(user);
  const role =
    typeof (user as { role?: unknown })?.role === "string"
      ? (user as { role: string }).role
      : undefined;
  const now = Date.now();
  const issuedAtMs = previous?.issuedAtMs ?? now;
  const effectiveAmr = auth?.amr ?? previous?.amr;
  const effectiveMfaPolicyKnown = auth?.mfaPolicyKnown ?? previous?.mfaPolicyKnown ?? true;
  const mfaSatisfied =
    effectiveMfaPolicyKnown === true && validateSessionMfaRequirement(user, roles, effectiveAmr);

  turboAuthCache.set(sessionId, {
    user,
    roles,
    callerRoles: callerRoles ?? getCallerRoles(user, roles),
    tenantId,
    expiresAt: now + TURBO_AUTH_TTL_MS,
    issuedAtMs,
    maxExpiresAt: issuedAtMs + TURBO_AUTH_MAX_LIFETIME_MS,
    securityStamp: getSecurityStamp(userId),
    permMask,
    permRev: permRev ?? getRoleBitsetVersion(),
    amr: effectiveAmr,
    mfaVerifiedAt: auth?.mfaVerifiedAt ?? previous?.mfaVerifiedAt,
    // Callers that prime before the role policy is loaded (login / session
    // prime) pass `mfaPolicyKnown: false` explicitly. The authorization hook
    // passes true after loading the role list; an omitted marker (direct
    // low-level callers) assumes the policy is known.
    mfaPolicyKnown: effectiveMfaPolicyKnown,
    mfaSatisfied,
    boundIp: previous?.boundIp,
    boundUserAgent: previous?.boundUserAgent,
    isAdmin: userAdmin,
    userId,
    userSegment,
    role,
  });
}

/** Attach the session's original IP and user-agent without rebuilding the context. */
export function rememberTurboSessionSurface(
  sessionId: string,
  ip?: string | null,
  userAgent?: string | null,
): void {
  const ctx = turboAuthCache.get(sessionId);
  if (!ctx) return;
  if (ip) ctx.boundIp = ip;
  if (userAgent) ctx.boundUserAgent = userAgent;
}

export function getTurboAuthContext(sessionId: string): TurboAuthContext | null {
  const ctx = turboAuthCache.get(sessionId);
  if (!ctx) return null;

  const now = Date.now();
  if (
    now > ctx.expiresAt ||
    now > ctx.maxExpiresAt ||
    (ctx.securityStamp !== undefined && ctx.securityStamp !== getSecurityStamp(ctx.userId)) ||
    isSessionRevoked(ctx.issuedAtMs, ctx.userId ?? undefined, ctx.tenantId) ||
    isDistributedSessionRevokedSync(ctx.issuedAtMs, ctx.userId, ctx.tenantId)
  ) {
    turboAuthCache.delete(sessionId);
    return null;
  }

  if (turboAuthCache.size >= TURBO_AUTH_CACHE_MAX * 0.8) {
    turboAuthCache.delete(sessionId);
    turboAuthCache.set(sessionId, ctx);
  }
  return ctx;
}

export function invalidateTurboAuthContext(sessionId: string): void {
  turboAuthCache.delete(sessionId);
}

export function clearTurboAuthCache(): void {
  turboAuthCache.clear();
  userSecurityStamps.clear();
}

/**
 * Invalidate all turbo-auth cache entries for a specific user.
 * Called when roles change or the user is blocked/deleted/unblocked
 * so privilege changes take effect immediately without waiting for TTL expiry.
 */
export function invalidateTurboAuthForUser(userId: string): void {
  bumpSecurityStamp(userId);
  for (const [key, ctx] of turboAuthCache.entries()) {
    if (ctx.user?._id === userId || (ctx.user as unknown as { id?: string })?.id === userId) {
      turboAuthCache.delete(key);
    }
  }
}

export function invalidateTurboAuthForTenant(tenantId: string): void {
  if (!tenantId) return;
  for (const [key, ctx] of turboAuthCache.entries()) {
    if (ctx.tenantId === tenantId || ctx.user?.tenantId === tenantId) {
      turboAuthCache.delete(key);
    }
  }
}

registerTurboCacheEvictHooks({
  clear: clearTurboAuthCache,
  evictUser: invalidateTurboAuthForUser,
  evictTenant: invalidateTurboAuthForTenant,
});

function isCacheableApiPath(pathname: string): boolean {
  if (!pathname.startsWith("/api/")) return false;
  for (let i = 0; i < CACHEABLE_PREFIXES.length; i++) {
    if (pathname.startsWith(CACHEABLE_PREFIXES[i])) return true;
  }
  return false;
}

export const handleTurboGet: Handle = async ({ event, resolve }) => {
  const { request, url, cookies, locals } = event;
  const method = request.method;
  const flags = getRequestFlags(locals);

  if (flags.isStatic || flags.isBootstrap) return resolve(event);
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return resolve(event);
  if ((((locals as { policy?: number }).policy ?? 0) & Policy.STRIP_COOKIES) !== 0) {
    return resolve(event);
  }
  if (!isCacheableApiPath(url.pathname)) return resolve(event);
  if (
    url.search.length > 0 &&
    (url.search.includes("refresh") ||
      url.search.includes("nocache") ||
      url.search.includes("bypassCache") ||
      url.search.includes("%")) &&
    (url.searchParams.get("refresh") === "true" ||
      url.searchParams.get("nocache") === "true" ||
      url.searchParams.get("bypassCache") === "true")
  ) {
    return resolve(event);
  }

  // Same protocol-derived isSecure as handleAuthentication so every consumer
  // hits the SAME per-request WeakMap slot inside readSessionCookie — the
  // session cookie is parsed once per request, not once per hook. The "any"
  // mode (HOST→plain→__Secure- order) is byte-identical to the secure order on
  // HTTPS; on HTTP this aligns turbo with the authoritative authn resolution.
  const isSecure = isSecureCookieContext(url.protocol, url.hostname);
  const sessionId = readSessionCookie(cookies, isSecure) || null;

  if (!sessionId) return resolve(event);

  const turboCtx = getTurboAuthContext(sessionId);
  if (!turboCtx) return resolve(event);

  // 🛡️ MFA: never serve a turbo response for a role that mandates a second
  // factor when the session never completed one. Falling through (without
  // deleting the context) lets the full auth/authorization pipeline enforce
  // the redirect / 403 step-up.
  if (
    turboCtx.mfaSatisfied !== undefined
      ? !turboCtx.mfaSatisfied
      : turboCtx.mfaPolicyKnown !== true ||
        !validateSessionMfaRequirement(turboCtx.user, turboCtx.roles, turboCtx.amr)
  ) {
    return resolve(event);
  }

  // 🛡️ Session-surface risk parity with the write lane: a different browser on
  // a live session must step up, so the cached response is not served.
  if (
    turboCtx.boundUserAgent &&
    isSurfaceStepUp(request.headers.get("user-agent"), turboCtx.boundUserAgent)
  ) {
    return resolve(event);
  }

  // 🛡️ An auth context primed before the role list was readable carries zero
  // roles, and serving it would fail-close every gated endpoint for a user who
  // does have grants (observed on MariaDB: the session minted during a thin
  // roles read, then every `media:*` request answered 403). Fall through to the
  // full pipeline, which hydrates roles from the DB and re-primes the context.
  if (!turboCtx.isAdmin && (!Array.isArray(turboCtx.roles) || turboCtx.roles.length === 0)) {
    return resolve(event);
  }
  if (!turboCtx.isAdmin && isPermissionBitsetStale(turboCtx.permRev)) {
    return resolve(event);
  }
  if (!turboCtx.isAdmin) {
    const slash = url.pathname.indexOf("/", 5);
    const ns = slash === -1 ? url.pathname.slice(5) : url.pathname.slice(5, slash);
    const mapping = ENDPOINT_PERMISSIONS[ns];
    if (mapping) {
      const reqPerm = typeof mapping === "function" ? mapping(method) : mapping;
      const mask = turboCtx.permMask ?? 0n;
      const allowed =
        (mask !== 0n &&
          (hasPermissionBitmask(mask, reqPerm) ||
            (reqPerm === "collections:read" && hasPermissionBitmask(mask, "collection:read")) ||
            (reqPerm === "dashboard:read" && hasPermissionBitmask(mask, "system:dashboard")))) ||
        hasPermissionWithRoles(turboCtx.user, reqPerm, turboCtx.roles) ||
        (reqPerm === "collections:read" &&
          hasPermissionWithRoles(turboCtx.user, "collection:read", turboCtx.roles)) ||
        (reqPerm === "dashboard:read" &&
          hasPermissionWithRoles(turboCtx.user, "system:dashboard", turboCtx.roles));
      if (!allowed) return resolve(event);
    }
  }

  locals.user = turboCtx.user;
  locals.roles = turboCtx.roles;
  locals.callerRoles = turboCtx.callerRoles ?? getCallerRoles(turboCtx.user, turboCtx.roles);
  locals.permMask = turboCtx.permMask;
  locals.permRev = turboCtx.permRev;
  locals.tenantId = turboCtx.tenantId;
  locals.isAdmin = turboCtx.isAdmin;
  locals.session_id = sessionId as DatabaseId;
  (locals as { __turboAuth?: boolean }).__turboAuth = true;

  // 🧪 Always re-apply the per-request test-mode tenant override: the turbo
  // context is session-keyed, so serving it verbatim crosses tenants.
  const cacheTenant = resolveRequestTenant(
    request,
    turboCtx.tenantId ?? (turboCtx.user?.tenantId as DatabaseId | undefined) ?? null,
  );
  if (!cacheTenant && isMultiTenantEnabled()) {
    return resolve(event);
  }
  if (cacheTenant) locals.tenantId = cacheTenant as DatabaseId;

  const userId = turboCtx.userId;
  let pathKey: string;
  if (url.pathname === "/api/graphql") {
    const query = url.searchParams.get("query") || "";
    const varsStr = url.searchParams.get("variables") || "";
    const pubFilter =
      url.searchParams.get("publicationFilter") ||
      request.headers.get("x-publication-filter") ||
      "all";
    pathKey = buildGraphQLResponseCacheKey(query, varsStr, pubFilter, userId);
  } else {
    pathKey = `${turboCtx.userSegment}:${url.pathname}${url.search}`;
  }

  const ifNoneMatchEarly = request.headers.get("if-none-match");
  if (ifNoneMatchEarly && url.pathname.startsWith("/api/collections/")) {
    const notModified = tryCollectionNotModified({
      pathname: url.pathname,
      search: url.search,
      ifNoneMatch: ifNoneMatchEarly,
      tenantId: cacheTenant,
      userCacheId: userId ? String(userId) : "",
    });
    if (notModified) {
      applyAllSecurityHeaders(
        notModified.headers,
        url.protocol === "https:",
        request.headers.get("origin") || null,
        url.pathname,
      );
      return notModified;
    }
  }

  const ccHeader = method === "GET" ? request.headers.get("cache-control") : null;
  const stalePolicy = ccHeader ? parseCacheControlStalePolicy(ccHeader) : null;
  const resEntry = responseCache.get(
    pathKey,
    cacheTenant,
    undefined,
    stalePolicy?.enabled ? { stalePolicy } : undefined,
  );

  if (!resEntry || !resEntry.body) return resolve(event);

  return serveTurboCacheEntry(event, resEntry, stalePolicy);
};

/**
 * Security headers for a turbo HIT do not depend on the body. Built once per
 * (https, origin, api kind) and copied into each response. CSP, COEP, and the
 * CORS allowlist stay identical to `applyAllSecurityHeaders`.
 */
interface HitHeaderTemplateEntry {
  pairs: [string, string][];
  record: Record<string, string>;
}

const HIT_HEADER_TEMPLATES = new Map<string, HitHeaderTemplateEntry>();
const HIT_HEADER_TEMPLATE_MAX = 32;

function hitHeaderKind(pathname: string): "graphql" | "media" | "api" {
  if (pathname.startsWith("/api/graphql")) return "graphql";
  if (pathname.startsWith("/api/media/") || pathname.includes("/mediagallery")) return "media";
  return "api";
}

function hitHeaderTemplate(
  https: boolean,
  origin: string | null,
  pathname: string,
): HitHeaderTemplateEntry {
  const kind = hitHeaderKind(pathname);
  const key = `${https ? 1 : 0}|${origin ?? ""}|${kind}`;
  const cached = HIT_HEADER_TEMPLATES.get(key);
  if (cached) return cached;
  const samplePath =
    kind === "graphql" ? "/api/graphql" : kind === "media" ? "/api/media/x" : "/api/collections/x";
  const headers = new Headers({
    "Content-Type": "application/json",
    "X-Cache": "TURBO-HIT",
    "Cache-Control": "private, must-revalidate",
    Vary: "Accept-Encoding, Cookie",
  });
  applyAllSecurityHeaders(headers, https, origin, samplePath);
  const pairs: [string, string][] = [];
  const record: Record<string, string> = {};
  headers.forEach((value, name) => {
    pairs.push([name, value]);
    record[name] = value;
  });
  const entry = { pairs, record };
  if (HIT_HEADER_TEMPLATES.size >= HIT_HEADER_TEMPLATE_MAX) HIT_HEADER_TEMPLATES.clear();
  HIT_HEADER_TEMPLATES.set(key, entry);
  return entry;
}

/**
 * Minimal `Headers` implementation over a plain record for the fast-lane path.
 *
 * The raw transport bypasses `Response`, so the read lane builds a duck-typed
 * response object instead. That object is later consumed by
 * `responseToLaneResult()`, which merges the LIVE headers over the snapshot —
 * i.e. it calls `forEach`. A facade exposing only `get`/`set` made that merge
 * throw (`forEach is not a function`), and the registry swallowed the error and
 * served the request through the bridged pipeline: the read lane silently
 * degraded on every warm turbo hit. Implement the surface consumers actually
 * use, with WHATWG semantics (lower-cased names, per-name value join).
 */
class FastHeaders {
  public readonly __backingRecord: Record<string, string | string[]>;

  constructor(record: Record<string, string | string[]>) {
    this.__backingRecord = record;
  }

  private _value(key: string): string {
    const v = this.__backingRecord[key];
    return Array.isArray(v) ? v.join(", ") : (v ?? "");
  }

  get(name: string): string | null {
    const rec = this.__backingRecord;
    let v = rec[name];
    if (v === undefined) v = rec[name.toLowerCase()];
    return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v;
  }

  set(name: string, v: string): void {
    this.__backingRecord[name.toLowerCase()] = String(v);
  }

  append(name: string, v: string): void {
    const rec = this.__backingRecord;
    const key = name.toLowerCase();
    const current = rec[key];
    if (current === undefined) rec[key] = v;
    else if (Array.isArray(current)) current.push(v);
    else rec[key] = [current, v];
  }

  has(name: string): boolean {
    const rec = this.__backingRecord;
    return rec[name] !== undefined || rec[name.toLowerCase()] !== undefined;
  }

  delete(name: string): void {
    delete this.__backingRecord[name.toLowerCase()];
  }

  forEach(callback: (v: string, k: string) => void): void {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) callback(this._value(key), key);
    }
  }

  *entries(): IterableIterator<[string, string]> {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) yield [key, this._value(key)];
    }
  }

  *keys(): IterableIterator<string> {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) yield key;
    }
  }

  *values(): IterableIterator<string> {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) yield this._value(key);
    }
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }
}

export function createFastHeaders(record: Record<string, string | string[]>): Headers {
  return new FastHeaders(record) as unknown as Headers;
}

/**
 * Serve a turbo L1 tuple (HIT / 304 / pre-compressed). Shared by handleTurboGet
 * and the collection point-read miss lane so HIT bytes stay identical.
 *
 * `x-srv-dur` is stamped by the read lane only when `SVELTY_SRV_DUR=1`
 * (inspect-mixed-cycle). It is not part of the security response.
 */
export function serveTurboCacheEntry(
  event: { request: Request; url: URL; locals?: unknown },
  resEntry: CachedResponseEntry,
  stalePolicy?: StaleWindowPolicy | null,
): Response {
  const { request, url } = event;
  const method = request.method;
  const origin = request.headers.get("origin");
  const tpl = hitHeaderTemplate(url.protocol === "https:", origin, url.pathname);
  const isFastLane =
    (event.locals as { __isFastLane?: boolean } | undefined)?.__isFastLane === true;
  const staleHeader = resEntry.stale && stalePolicy ? staleResponseHeader(true, stalePolicy) : null;

  if (isFastLane) {
    const fastRecord: Record<string, string | string[]> = { ...tpl.record };
    if (resEntry.stale) {
      fastRecord["x-cache"] = "STALE";
      if (staleHeader) fastRecord["x-cache-stale"] = staleHeader;
    }
    const fastHeadersFacade = createFastHeaders(fastRecord);

    if (resEntry.etag) {
      fastRecord["etag"] = resEntry.etag;
      const ifNoneMatch = request.headers.get("if-none-match");
      if (
        ifNoneMatch &&
        (ifNoneMatch === resEntry.etag ||
          ifNoneMatch === `W/${resEntry.etag}` ||
          collectionEtagMatches(ifNoneMatch, resEntry.etag))
      ) {
        return {
          status: 304,
          headers: fastHeadersFacade,
          __fastHeaders: fastRecord,
          __fastBody: "",
        } as unknown as Response;
      }
    }

    const rawBody = resEntry.body;
    let bodyToSend: string | Uint8Array | null = resEntry.buffer ?? rawBody;

    const compressed = resEntry.compressed;
    if (compressed) {
      const payloadSize =
        resEntry.byteLength ??
        (resEntry.buffer ? resEntry.buffer.byteLength : Buffer.byteLength(rawBody, "utf-8"));
      if (payloadSize > 1024) {
        const acceptEncoding = request.headers.get("accept-encoding") || "";
        const algo = negotiateEncoding(acceptEncoding, hasNativeCompression(), {
          contentLength: payloadSize,
        });
        if (algo) {
          const variant = compressed[algo];
          if (variant && variant.length < payloadSize) {
            bodyToSend = variant;
            setCompressionHeaders(
              fastHeadersFacade as unknown as Headers,
              algo,
              payloadSize,
              variant.length,
            );
          }
        }
      }
    }

    if (method === "HEAD" || method === "OPTIONS") {
      bodyToSend = "";
      fastRecord["content-length"] = "0";
    } else if (!fastRecord["content-length"] && bodyToSend !== null) {
      const len =
        bodyToSend === rawBody && resEntry.byteLength !== undefined
          ? resEntry.byteLength
          : typeof bodyToSend === "string"
            ? Buffer.byteLength(bodyToSend)
            : bodyToSend.byteLength;
      fastRecord["content-length"] = String(len);
    }

    return {
      status: 200,
      headers: fastHeadersFacade,
      __fastHeaders: fastRecord,
      __fastBody: bodyToSend ?? "",
    } as unknown as Response;
  }

  const responseHeaders = new Headers(tpl.pairs);
  if (resEntry.stale) {
    responseHeaders.set("X-Cache", "STALE");
    if (staleHeader) responseHeaders.set("X-Cache-Stale", staleHeader);
  }

  if (resEntry.etag) {
    responseHeaders.set("ETag", resEntry.etag);
    const ifNoneMatch = request.headers.get("if-none-match");
    if (
      ifNoneMatch &&
      (ifNoneMatch === resEntry.etag ||
        ifNoneMatch === `W/${resEntry.etag}` ||
        collectionEtagMatches(ifNoneMatch, resEntry.etag))
    ) {
      return new Response(null, {
        status: 304,
        headers: responseHeaders,
      });
    }
  }

  const rawBody = resEntry.body;
  let bodyToSend: BodyInit | Uint8Array | null = resEntry.buffer ?? rawBody;

  // Compressed variants are not stored on the hot path. Skip Accept-Encoding
  // negotiation unless a variant was actually attached.
  const compressed = resEntry.compressed;
  if (compressed) {
    const payloadSize = resEntry.buffer
      ? resEntry.buffer.byteLength
      : Buffer.byteLength(rawBody, "utf-8");
    if (payloadSize > 1024) {
      const acceptEncoding = request.headers.get("accept-encoding") || "";
      const algo = negotiateEncoding(acceptEncoding, hasNativeCompression(), {
        contentLength: payloadSize,
      });
      if (algo) {
        const variant = compressed[algo];
        if (variant && variant.length < payloadSize) {
          bodyToSend = variant;
          setCompressionHeaders(responseHeaders, algo, payloadSize, variant.length);
        }
      }
    }
  }

  if (method === "HEAD" || method === "OPTIONS") {
    bodyToSend = null;
  }

  const res = new Response(bodyToSend as BodyInit, {
    status: 200,
    headers: responseHeaders,
  });
  if (bodyToSend !== null) {
    (res as unknown as { __fastBody?: string | Uint8Array }).__fastBody = bodyToSend as
      | string
      | Uint8Array;
  }
  return res;
}
