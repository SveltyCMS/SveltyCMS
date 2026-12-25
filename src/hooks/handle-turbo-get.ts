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
import { CACHEABLE_SEGMENTS_SET } from "./handle-request-classifier";
import { ENDPOINT_PERMISSIONS } from "@src/routes/api/[...path]/endpoint-permissions";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import {
  hasPermissionBitmask,
  isPermissionBitsetStale,
} from "@src/databases/auth/permission-bitmask";
import {
  getCallerRoles,
  hasPermissionWithRoles,
  validateSessionMfaRequirement,
} from "@src/databases/auth/permissions";
import { isSurfaceStepUp } from "@src/databases/auth/session-user";
import { getTurboAuthContext } from "@src/databases/auth/turbo-auth-cache";
import { resolveRequestTenant } from "./request-tenant";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { applyAllSecurityHeaders } from "./handle-security-headers";
import { getRequestFlags } from "@utils/hook-utils";
import {
  compressSync,
  negotiateEncoding,
  hasNativeCompression,
  setCompressionHeaders,
  SYNC_MAX_SIZE,
  type CompressionAlgorithm,
} from "./handle-compression";
import { Policy } from "./policy";
import { createFastHeaders } from "@utils/http/bridge-helpers";
export { createFastHeaders };

function isCacheableApiPath(pathname: string): boolean {
  if (!pathname.startsWith("/api/")) return false;
  const subPath = pathname.slice(5);
  const firstSlash = subPath.indexOf("/");
  const segment = firstSlash === -1 ? subPath : subPath.slice(0, firstSlash);
  return CACHEABLE_SEGMENTS_SET.has(segment);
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
  locals.sessionAmr = turboCtx.amr;
  locals.mfaVerifiedAt = turboCtx.mfaVerifiedAt;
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

/** Tracks in-flight lazy compression per cache entry so concurrent hits do not duplicate work. */
const PENDING_TURBO_COMPRESS = new WeakMap<CachedResponseEntry, Set<string>>();

/**
 * Resolve a pre-compressed turbo variant for the negotiated encoding.
 * If not yet cached, serves the uncompressed entry immediately (non-blocking)
 * and warms `resEntry.compressed[algo]` asynchronously via `queueMicrotask` so
 * subsequent hits reuse the cached `Uint8Array` with zero compression CPU.
 */
function resolveTurboCompressedVariant(
  resEntry: CachedResponseEntry,
  acceptEncoding: string,
  rawBody: string,
  payloadSize: number,
): { algo: CompressionAlgorithm; variant: Uint8Array } | null {
  if (!acceptEncoding || payloadSize <= 1024 || payloadSize > SYNC_MAX_SIZE) {
    return null;
  }

  const algo = negotiateEncoding(acceptEncoding, hasNativeCompression(), {
    contentLength: payloadSize,
  });
  if (!algo) return null;

  const existing = resEntry.compressed?.[algo];
  if (existing) {
    return existing.byteLength < payloadSize ? { algo, variant: existing } : null;
  }

  let pending = PENDING_TURBO_COMPRESS.get(resEntry);
  if (!pending) {
    pending = new Set<string>();
    PENDING_TURBO_COMPRESS.set(resEntry, pending);
  }
  if (!pending.has(algo)) {
    pending.add(algo);
    queueMicrotask(() => {
      try {
        if (resEntry.compressed?.[algo]) return;
        const input = resEntry.buffer ?? Buffer.from(rawBody, "utf-8");
        const compressed = compressSync(input, algo, payloadSize);
        if (compressed && compressed.byteLength < payloadSize) {
          (resEntry.compressed ??= {})[algo] = compressed;
        }
      } finally {
        pending?.delete(algo);
      }
    });
  }

  return null;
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

    if (method === "HEAD" || method === "OPTIONS") {
      bodyToSend = "";
      fastRecord["content-length"] = "0";
    } else {
      const acceptEncoding = request.headers.get("accept-encoding") || "";
      if (acceptEncoding) {
        const payloadSize =
          resEntry.byteLength ??
          (resEntry.buffer ? resEntry.buffer.byteLength : Buffer.byteLength(rawBody, "utf-8"));
        const resolved = resolveTurboCompressedVariant(
          resEntry,
          acceptEncoding,
          rawBody,
          payloadSize,
        );
        if (resolved) {
          bodyToSend = resolved.variant;
          setCompressionHeaders(
            fastHeadersFacade as unknown as Headers,
            resolved.algo,
            payloadSize,
            resolved.variant.byteLength,
          );
        }
      }

      if (!fastRecord["content-length"] && bodyToSend !== null) {
        const len =
          bodyToSend === rawBody && resEntry.byteLength !== undefined
            ? resEntry.byteLength
            : typeof bodyToSend === "string"
              ? Buffer.byteLength(bodyToSend)
              : bodyToSend.byteLength;
        fastRecord["content-length"] = String(len);
      }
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

  if (method === "HEAD" || method === "OPTIONS") {
    bodyToSend = null;
  } else {
    const acceptEncoding = request.headers.get("accept-encoding") || "";
    if (acceptEncoding) {
      const payloadSize =
        resEntry.byteLength ??
        (resEntry.buffer ? resEntry.buffer.byteLength : Buffer.byteLength(rawBody, "utf-8"));
      const resolved = resolveTurboCompressedVariant(
        resEntry,
        acceptEncoding,
        rawBody,
        payloadSize,
      );
      if (resolved) {
        bodyToSend = resolved.variant;
        setCompressionHeaders(
          responseHeaders,
          resolved.algo,
          payloadSize,
          resolved.variant.byteLength,
        );
      }
    }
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
