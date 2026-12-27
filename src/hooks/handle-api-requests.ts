/**
 * @file src/hooks/handle-api-requests.ts
 * @description
 * Hardened API request authorization middleware with tenant-scoped caching and atomic compression.
 *
 * ### Features:
 * - RBAC gate via `hasApiPermission` before resolve
 * - Tenant-scoped L1/L2 response cache with ETag / 304 support
 * - Background pre-compression (br/gzip/zstd) stored on cache entries
 * - Cache invalidation + opportunistic prewarm on mutating methods
 * - Safe header mutation via `withMutableHeaders` (immutable Response safety)
 */

import { hasApiPermission } from "@src/databases/auth/endpoint-authorization";
import { hasPermissionWithRoles, resolveCallerRoles } from "@src/databases/auth/permissions";
import {
  checkEndpointPermission,
  isMappedEndpointNamespace,
  resolveApiRoute,
} from "@src/databases/auth/endpoint-authorization";
import { API_CACHE_TTL_S, cacheService } from "@src/databases/cache/cache-service";
import type { DatabaseId } from "@src/databases/db-interface";
import { metricsService } from "@src/services/observability/metrics-service";
import type { Handle } from "@sveltejs/kit/hooks";
import { AppError, getErrorMessage, handleApiError, raise } from "@utils/error-handling";
import { logger } from "@utils/logger";
import {
  isAdmin,
  isPublicRoute,
  isBootstrapRoute,
  withMutableHeaders,
  getUserCacheId,
  buildUserCacheKey,
  MUTATION_HTTP_METHODS,
  WRITE_HTTP_METHODS,
  isAnonymousGraphqlReadOperation,
  isGraphqlReadOperation,
  isTestBypassRequest,
} from "@utils/hook-utils";
import {
  responseCache,
  buildUserResponseCacheKey,
  generateContentEtag,
} from "@src/services/cache/response-cache";
import {
  collectionEtagMatches,
  tryCollectionNotModified,
} from "@src/services/cache/collection-etag";
import {
  negotiateEncoding,
  hasNativeCompression,
  setCompressionHeaders,
  addVaryHeader,
} from "./handle-compression";
import { buildCompressionVariants } from "./response-compression-stash";
import {
  getCollectionFromPath,
  getCollectionFields,
  hasGuardedFields,
  assertWriteAllowed,
  getFlacPolicyRev,
} from "@src/services/security/field-permission-service";

function getApiPermissionPath(pathname: string | null): string | null {
  if (!pathname || pathname.length < 6 || !pathname.startsWith("/api/")) return null;
  let start = 5;
  if (pathname.startsWith("local/", start)) start += 6;
  let end = pathname.length;
  while (end > start && pathname.charCodeAt(end - 1) === 47) end--;
  return end > start ? pathname.slice(start, end) : null;
}

/**
 * True when an anonymous guest may read this collection path.
 *
 * Only list and point reads are public. The collection list (`list`), cross
 * collection `search`, exports, revisions, drafts and anything deeper stay on
 * the authenticated pipeline — the guest role only grants read capabilities,
 * and the SDK independently clamps publication to `published` and redacts
 * guarded fields for this actor.
 */
/** Zero-allocation helper to read the Nth non-empty slash-delimited segment. */
function nthPathSegment(pathname: string, targetIndex: number): string | undefined {
  let idx = 0;
  let pos = 0;
  const len = pathname.length;
  while (pos < len) {
    while (pos < len && pathname.charCodeAt(pos) === 47) pos++;
    if (pos >= len) break;
    let end = pathname.indexOf("/", pos);
    if (end === -1) end = len;
    if (idx === targetIndex) return pathname.slice(pos, end);
    idx++;
    pos = end + 1;
  }
  return undefined;
}

function isAnonymousCollectionRead(pathname: string): boolean {
  const prefix = "/api/collections/";
  if (!pathname.startsWith(prefix)) return false;
  let pos = prefix.length;
  const len = pathname.length;
  while (pos < len && pathname.charCodeAt(pos) === 47) pos++;
  if (pos >= len) return false;
  let end1 = pathname.indexOf("/", pos);
  if (end1 === -1) end1 = len;
  const collectionId = pathname.slice(pos, end1);
  if (collectionId === "list" || collectionId === "search" || collectionId === "reorder") {
    return false;
  }
  pos = end1 + 1;
  while (pos < len && pathname.charCodeAt(pos) === 47) pos++;
  if (pos >= len) return true;
  let end2 = pathname.indexOf("/", pos);
  if (end2 === -1) end2 = len;
  const entryId = pathname.slice(pos, end2);
  // Reject 3+ segments (only /:collection and /:collection/:entryId are public)
  pos = end2 + 1;
  while (pos < len && pathname.charCodeAt(pos) === 47) pos++;
  if (pos < len) return false;
  return entryId !== "export" && entryId !== "revisions" && entryId !== "drafts";
}

/** Reject explicit requests for unpublished states before the read runs. */
function requestsUnpublished(url: URL): boolean {
  if (url.searchParams.has("asOf")) return true;
  if (url.searchParams.get("draft") === "true" || url.searchParams.has("preview")) return true;
  const status = url.searchParams.get("status")?.trim().toLowerCase();
  if (status && status !== "publish" && status !== "published") return true;
  const publicationFilter = url.searchParams.get("publicationFilter")?.trim().toLowerCase();
  return Boolean(publicationFilter && publicationFilter !== "published");
}

/**
 * Query parameters an anonymous collection read may carry.
 *
 * Allowlist — not a denylist — so a parameter the collections handler learns to
 * read later (e.g. `raw`, `includeFields`, `refresh`, `permanent`, `stream`,
 * `bypassCache`) cannot widen anonymous access by accident. `filter[field]` /
 * `filter[field][op]` are the bracket form of `filter`.
 */
const ANONYMOUS_COLLECTION_READ_PARAMS = new Set([
  "limit",
  "page",
  "sortField",
  "sortDirection",
  "filter",
  "locale",
  "q",
  "keyset",
]);

function hasOnlyAnonymousCollectionReadParams(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (ANONYMOUS_COLLECTION_READ_PARAMS.has(key)) continue;
    if (key.startsWith("filter[")) continue;
    return false;
  }
  return true;
}

/**
 * Query + operationName + parsed AST for a GraphQL request: the JSON body for
 * POST/PUT/PATCH (parsed by the security hook) or the URL for GET/HEAD.
 * `locals.__graphqlAst` is the security hook's parsed document when present.
 */
function getGraphqlRequestOperation(event: { url: URL; request: Request; locals: App.Locals }): {
  query: string;
  operationName?: string;
  document?: import("graphql").DocumentNode;
} {
  const method = event.request.method;
  const isBodyMethod = method === "POST" || method === "PUT" || method === "PATCH";
  if (isBodyMethod) {
    const parsed = event.locals.__graphqlParsedBody;
    return {
      query: typeof parsed?.query === "string" ? parsed.query : "",
      operationName: typeof parsed?.operationName === "string" ? parsed.operationName : undefined,
      document: event.locals.__graphqlAst,
    };
  }
  return {
    query: event.url.searchParams.get("query") ?? "",
    operationName: event.url.searchParams.get("operationName") ?? undefined,
    document: event.locals.__graphqlAst,
  };
}

/**
 * Narrow anonymous admission for published public reads.
 *
 * `handleAuthentication` injects an ephemeral `guest` actor for credential-less
 * collection/GraphQL reads. That actor must be allowed through the hook so the
 * SDK can enforce the published clamp and field redaction, but writes and
 * draft/preview requests stay unauthenticated 401s.
 */
function isAnonymousReadAllowed(event: {
  url: URL;
  request: Request;
  locals: App.Locals;
}): boolean {
  const { url, request } = event;
  const method = request.method;

  if (url.pathname === "/api/graphql") {
    if (method !== "GET" && method !== "HEAD" && method !== "POST") return false;
    const headerFilter = request.headers.get("x-publication-filter")?.trim().toLowerCase();
    if (headerFilter && headerFilter !== "published") return false;
    if (requestsUnpublished(url)) return false;
    const { query, operationName, document } = getGraphqlRequestOperation(event);
    return (
      query.trim().length > 0 && isAnonymousGraphqlReadOperation(query, operationName, document)
    );
  }

  if (method !== "GET" && method !== "HEAD") return false;
  if (!hasOnlyAnonymousCollectionReadParams(url)) return false;
  return isAnonymousCollectionRead(url.pathname);
}

function resolveApiRoleKeys(locals: App.Locals): string | string[] {
  const primary = locals.user?.role || "guest";
  const callerRoles = resolveCallerRoles(locals);
  if (callerRoles.length === 0) return primary;
  const keys: string[] = [primary];
  for (let i = 0; i < callerRoles.length; i++) {
    const role = callerRoles[i];
    if (role._id != null) {
      const idStr = String(role._id);
      if (idStr && !keys.includes(idStr)) keys.push(idStr);
    }
    if (typeof role.name === "string" && role.name.trim()) {
      const lower = role.name.trim().toLowerCase();
      if (!keys.includes(lower)) keys.push(lower);
    }
  }
  return keys;
}

// ─── Request Coalescing (Stampede Prevention) ────────────────────────────────
// Only ONE request per cacheKey resolves upstream; concurrent identical GETs
// await the leader's shared cache entry instead of re-entering resolve() → DB.
// Bound the map so a burst of unique keys can never grow memory unboundedly.
/**
 * Shape of the shared L1/L2 API cache entry. Typed instead of `any` so the
 * sync probe and the async read-through return the same value type.
 */
interface ApiCacheEntry {
  data?: unknown;
  body?: string;
  headers?: Record<string, string>;
  compressed?: Record<string, Uint8Array | string>;
  buffer?: Uint8Array;
  collection?: string;
  gen?: number;
}

interface CoalescedCacheEntry {
  data: unknown;
  body: string;
  headers: Record<string, string>;
}
const inflightApiGets = new Map<string, Promise<CoalescedCacheEntry | null>>();
const MAX_INFLIGHT_GETS = 64;

/**
 * Serves a cached API response (shared by the HIT path and coalesced waiters).
 * The entry is plain data (body + headers), so each caller builds its OWN
 * Response — never share a single Response object (bodies are single-use streams).
 *
 * Exported for the `content-length` regression test (`tests/unit/hooks/api-requests.test.ts`).
 */
export function serveCachedEntry(cached: ApiCacheEntry, request: Request): Response {
  const ifNoneMatch = request.headers.get("if-none-match");
  const cachedEtag = cached.headers?.["etag"] || cached.headers?.["ETag"];
  if (
    cachedEtag &&
    ifNoneMatch &&
    (ifNoneMatch === cachedEtag || collectionEtagMatches(ifNoneMatch, cachedEtag))
  ) {
    return new Response(null, {
      status: 304,
      headers: { etag: cachedEtag, "X-Cache": "HIT", Vary: "Accept-Encoding" },
    });
  }

  const acceptEncoding = request.headers.get("Accept-Encoding") || "";
  const originalSize =
    cached.buffer?.length ||
    (typeof cached.body === "string" ? Buffer.byteLength(cached.body, "utf8") : 0);
  const algo = negotiateEncoding(acceptEncoding, hasNativeCompression(), {
    contentLength: originalSize,
  });
  const preComp = algo ? cached.compressed?.[algo] : null;
  // Never serve a "compressed" variant that is larger than the original.
  if (preComp && (originalSize === 0 || preComp.length < originalSize)) {
    const responseHeaders = new Headers(cached.headers || {});
    // 🐛 cached.headers carries the ORIGINAL (uncompressed) Content-Length.
    // Serving the compressed variant with it makes clients wait for bytes that
    // never arrive → "socket closed unexpectedly" on every compressed cache hit.
    responseHeaders.delete("content-length");
    responseHeaders.set("X-Cache", "HIT");
    addVaryHeader(responseHeaders, "Accept-Encoding");
    setCompressionHeaders(responseHeaders, algo!, originalSize || preComp.length, preComp.length);
    return new Response(preComp as BodyInit, { status: 200, headers: responseHeaders });
  }

  const responseHeaders = new Headers(cached.headers || {});
  // cached.headers carries the ORIGINAL Content-Length. That value must never be
  // sent verbatim: when the body is re-serialized from cached.data
  // (JSON.stringify) the byte count differs and clients wait for bytes that
  // never arrive. Recompute it from the body actually being sent instead of
  // dropping it — `handleCompression` reads the header to size-gate, and a
  // response with no declared length skips BOTH the `< 1 KiB` skip-gate and the
  // buffered sync tier, so EVERY cache hit (list bodies included) negotiated
  // into the streaming tier: a fresh zlib/zstd transform per request whose
  // framing is discarded by the client whenever the body was small. Measured on
  // the 401/403 envelopes (`staticJsonEnvelope`, error-handling.ts): declaring
  // the length halved the wire time of an equivalent reject.
  responseHeaders.delete("content-length");
  responseHeaders.set("Content-Type", responseHeaders.get("Content-Type") || "application/json");
  responseHeaders.set("X-Cache", "HIT");
  addVaryHeader(responseHeaders, "Accept-Encoding");
  const body = typeof cached.body === "string" ? cached.body : JSON.stringify(cached.data);
  // `JSON.stringify(undefined)` is not a string — leave the header off for a
  // bodyless entry rather than declaring a length for nothing.
  if (typeof body === "string") {
    responseHeaders.set("content-length", String(Buffer.byteLength(body, "utf8")));
  }
  return new Response(body, { status: 200, headers: responseHeaders });
}

// 50ms batch flusher for L2 pattern invalidations so write storms don't saturate event loop
const _pendingPatterns = new Set<string>();
let _patternFlushTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * True when a cached plain-API body predates the latest write to its collection.
 *
 * The plain API cache is cleared by the debounced `schedulePatternClear` (50 ms)
 * plus a Redis SCAN, so a list GET that lands inside that window — or reads the
 * shared L2 copy before the scan reaches it — used to serve the superseded list.
 * The entry carries the collection epoch captured when its request started; a
 * write bumps the epoch, so the read is a miss immediately, without waiting for
 * the flusher. Entries written before this fence (no `gen`) fall through to the
 * old debounce path and expire on the API TTL.
 */
function isApiCacheEntryStale(
  entry: unknown,
  scope: string,
  tenantId: DatabaseId | null | undefined,
): boolean {
  if (!entry || typeof entry !== "object") return false;
  const { collection, gen } = entry as { collection?: unknown; gen?: unknown };
  if (typeof gen !== "number" || typeof collection !== "string") return false;
  if (scope !== collection) return false;
  return gen !== cacheService.getCollectionEpoch(collection, tenantId);
}

function schedulePatternClear(pattern: string, tenantId?: DatabaseId | null) {
  _pendingPatterns.add(`${pattern}::${tenantId || "default"}`);
  if (!_patternFlushTimer) {
    _patternFlushTimer = setTimeout(async () => {
      _patternFlushTimer = null;
      const copy = Array.from(_pendingPatterns);
      _pendingPatterns.clear();
      await Promise.allSettled(
        copy.map((item) => {
          const [pat, tid] = item.split("::");
          return cacheService.clearByPattern(
            pat,
            tid === "default" ? undefined : (tid as DatabaseId),
          );
        }),
      );
    }, 50);
    if (typeof _patternFlushTimer?.unref === "function") {
      _patternFlushTimer.unref();
    }
  }
}

export const handleApiRequests: Handle = async ({ event, resolve }) => {
  const { url, locals, request } = event;
  if (locals.__testBypass) return resolve(event);
  if (!url.pathname.startsWith("/api/")) return resolve(event);

  // Runtime env read: harnesses toggle TEST_MODE without a module reload. The
  // process flag alone is not enough — the request must also carry the secret.
  const testMode = isTestBypassRequest(event);
  if (isPublicRoute(url.pathname, testMode, request.method) || isBootstrapRoute(url.pathname))
    return resolve(event);

  try {
    if (!locals.user) throw new AppError("Authentication required", 401, "UNAUTHORIZED");
    metricsService.incrementApiRequests();

    const apiPermissionPath = getApiPermissionPath(url.pathname);
    if (!apiPermissionPath) {
      throw new AppError("Invalid API path", 400, "INVALID_PATH");
    }
    const nextSlash = apiPermissionPath.indexOf("/");
    const apiEndpoint =
      nextSlash === -1 ? apiPermissionPath : apiPermissionPath.slice(0, nextSlash);

    let anonymousPublicRead = false;
    if (url.pathname !== "/api/user/logout") {
      const isAnonymous = Boolean(
        (locals.user as { isAnonymous?: boolean } | undefined)?.isAnonymous,
      );
      if (isAnonymous) {
        if (!isAnonymousReadAllowed(event)) {
          // Ephemeral anonymous users may only perform published public reads.
          // Writes, draft/preview reads and privileged endpoints answer 401.
          throw new AppError("Authentication required", 401, "UNAUTHORIZED");
        }
        anonymousPublicRead = true;
      }
      const userRole = locals.user?.role || "guest";
      const callerRoleKeys = resolveApiRoleKeys(locals);
      const roles = Array.isArray(locals.roles) ? locals.roles : [];
      const isAuthenticatedShellRead =
        request.method === "GET" &&
        (url.pathname === "/api/widgets/active" ||
          url.pathname === "/api/theme/get-current-theme" ||
          url.pathname === "/api/content/events");
      // The guest role table intentionally omits `api:collections` for write
      // scopes; a validated anonymous published read already passed the narrow
      // admission above, so it must not be re-denied by the role table.
      const hasStaticApiAccess =
        anonymousPublicRead ||
        isAuthenticatedShellRead ||
        hasApiPermission(callerRoleKeys, apiPermissionPath, isAdmin(locals.user));
      const hasDynamicRoleAccess =
        !hasStaticApiAccess &&
        roles.length > 0 &&
        (hasPermissionWithRoles(locals.user, `api:${apiPermissionPath}`, roles) ||
          hasPermissionWithRoles(locals.user, `api:${apiEndpoint}`, roles) ||
          (apiEndpoint === "workflows" &&
            (hasPermissionWithRoles(locals.user, "workflow:transition", roles) ||
              hasPermissionWithRoles(locals.user, "collections:read", roles))));
      if (!hasStaticApiAccess && !hasDynamicRoleAccess) {
        throw new AppError(
          `Forbidden: Role ${userRole} denied for ${apiEndpoint}`,
          403,
          "FORBIDDEN",
        );
      }
    }

    // 🚀 ONE ENDPOINT GATE + ONE ROUTE PARSE: resolve segments/public/plugin
    // once onto `locals.__apiRoute` (reused by the dispatcher) and evaluate
    // the fail-closed namespace → permission check here once. Conditions mirror
    // the dispatcher's block; without a hydrated role list the flag stays unset
    // and the dispatcher's own gate decides — identical result, no early 403 on
    // a context that is still warming.
    const apiRoute = resolveApiRoute(locals, locals.__method ?? request.method, url.pathname);
    if (
      Array.isArray(locals.roles) &&
      locals.roles.length > 0 &&
      !testMode &&
      !apiRoute.testBypass &&
      apiRoute.method !== "OPTIONS" &&
      !apiRoute.isPublic &&
      !apiRoute.pluginMatch
    ) {
      const { segments, namespace } = apiRoute;
      // Unmapped namespaces stay fail-closed in the dispatcher's own block —
      // never pre-authorize one here.
      if (namespace && isMappedEndpointNamespace(namespace)) {
        // GraphQL multiplexes reads and writes on POST; classify the operation
        // that will actually execute (selected by `operationName`). An empty
        // query leaves the gate to the HTTP method (GET/HEAD read, POST write).
        const gqlOperation = namespace === "graphql" ? getGraphqlRequestOperation(event) : null;
        const graphqlRead =
          gqlOperation && gqlOperation.query.trim().length > 0
            ? isGraphqlReadOperation(
                gqlOperation.query,
                gqlOperation.operationName,
                gqlOperation.document,
              )
            : undefined;
        if (
          !checkEndpointPermission(
            locals.user,
            locals.roles,
            apiRoute.method,
            namespace,
            segments,
            locals.sessionAmr,
            locals.permMask,
            graphqlRead,
          )
        ) {
          raise(403, "Forbidden: Insufficient permissions", "FORBIDDEN");
        }
        locals.__endpointAuthorized = true;
      }
    }

    const tenantIdString = locals.tenantId ? String(locals.tenantId) : null;
    const isGet = request.method === "GET";
    const authKeyCtx = {
      role: locals.user?.role,
      permRev: locals.permRev,
      flacPolicyRev: getFlacPolicyRev(),
    };
    // 🚀 SINGLE canonical L2 cache key, shared with the dispatcher's sync L1
    // probe (src/routes/api/[...path]/+server.ts uses the same builder). The
    // former `api:{tenant}:{user}:{path}` duplicate namespace stored the SAME
    // body under a second key scheme — it was only ever read/written here.
    const cacheKey = isGet
      ? buildUserCacheKey(url.pathname, url.search, getUserCacheId(locals.user), authKeyCtx)
      : "";
    // Captured BEFORE resolve() so a concurrent write can never stamp this
    // response with the post-write generation (which would make a superseded
    // body look fresh). See `isApiCacheEntryStale`. Non-collection API
    // namespaces (`/api/website-tokens`, `/api/roles`, …) are fenced under
    // their first path segment, matching the `invalidateCollection(apiEndpoint)`
    // call in the mutation branch below.
    const apiCacheCollection = isGet ? getCollectionFromPath(url.pathname) : null;
    const apiCacheScope = isGet ? (apiCacheCollection ?? apiEndpoint) : null;
    const apiCacheGeneration =
      apiCacheScope !== null
        ? cacheService.getCollectionEpoch(apiCacheScope, locals.tenantId)
        : undefined;

    const refresh = isGet && url.searchParams.get("refresh") === "true";
    const isWorkflowStateEndpoint =
      apiEndpoint === "workflows" || url.pathname.startsWith("/api/workflows");
    const isMediaShareEndpoint = url.pathname.startsWith("/api/media/share");
    const nocache =
      isGet &&
      (isWorkflowStateEndpoint ||
        isMediaShareEndpoint ||
        url.searchParams.get("nocache") === "true" ||
        url.searchParams.get("bypassCache") === "true");
    const bypassCache = refresh || nocache;

    if (isGet) {
      if (!bypassCache) {
        const col304 = tryCollectionNotModified({
          pathname: url.pathname,
          search: url.search,
          ifNoneMatch: request.headers.get("if-none-match"),
          tenantId: tenantIdString,
          userCacheId: getUserCacheId(locals.user),
        });
        if (col304) {
          metricsService.recordApiCacheHit();
          return col304;
        }
      }
      if (!bypassCache && locals.user?._id) {
        try {
          // 🚀 ONE probe order, shared with the dispatcher: the synchronous L1
          // lookup first, and only on a miss the async read-through (negative
          // cache + single-flight + L2). Before, this awaited `get()` — which
          // begins with the same L1 lookup — and then the dispatcher probed the
          // identical key with `getSync`, so an L1 hit cost both calls.
          const syncCached = cacheService.getSync
            ? cacheService.getSync<ApiCacheEntry>(cacheKey, locals.tenantId)
            : null;
          const cached =
            syncCached ?? (await cacheService.get<ApiCacheEntry>(cacheKey, locals.tenantId));
          if (cached) {
            if (isApiCacheEntryStale(cached, apiCacheScope ?? apiEndpoint, locals.tenantId)) {
              // Drop it before resolve() so the dispatcher's sync L1 probe
              // (`cacheService.getSync`) cannot serve it right after this hook.
              void cacheService.delete(cacheKey, locals.tenantId).catch(() => {});
            } else {
              metricsService.recordApiCacheHit();
              // 🚀 Stash the cache entry's already-serialized payload into locals so
              // the downstream token-resolution hook reuses it instead of
              // response.clone().text() on the cache-HIT body (its #1 hot-path cost).
              locals.apiData = cached?.data ?? locals.apiData;
              if (typeof cached?.body === "string") locals.apiBody = cached.body;
              return serveCachedEntry(cached, request);
            }
          }
        } catch (cacheError) {
          logger.warn(`Cache read error: ${getErrorMessage(cacheError)}`);
        }
      }

      // 🚀 REQUEST COALESCING (stampede prevention): if an identical request is
      // already resolving this exact cacheKey, join it instead of re-entering
      // resolve() → DB. The leader publishes its cache entry to waiters, who
      // build their own Response from that shared plain data.
      let flightEntry: CoalescedCacheEntry | null = null;
      let releaseFlight: ((entry: CoalescedCacheEntry | null) => void) | null = null;
      const coalesceEligible = !bypassCache && !!locals.user?._id;
      if (coalesceEligible) {
        const inflight = inflightApiGets.get(cacheKey);
        if (inflight) {
          const entry = await inflight;
          if (entry) {
            metricsService.recordApiCacheHit();
            // 🚀 Same locals stash as the L2 cache-HIT path above — let the
            // downstream token-resolution hook reuse the serialized payload
            // instead of re-cloning/reading the body.
            locals.apiData = entry?.data ?? locals.apiData;
            if (typeof entry?.body === "string") locals.apiBody = entry.body;
            return serveCachedEntry(entry, request);
          }
          // Leader produced no cacheable entry (GraphQL bypass / error) —
          // fall through to our own resolve below.
        } else if (inflightApiGets.size < MAX_INFLIGHT_GETS) {
          const flight = new Promise<CoalescedCacheEntry | null>((res) => (releaseFlight = res));
          inflightApiGets.set(cacheKey, flight);
        }
      }

      try {
        const response = await resolve(event);
        if (apiEndpoint === "graphql") {
          return withMutableHeaders(response, (headers) => {
            headers.set("X-Cache", "BYPASS");
          });
        }

        if (response.ok) {
          metricsService.recordApiCacheMiss();
          const contentType = response.headers.get("content-type");

          if (contentType?.includes("application/json")) {
            const ifNoneMatch = request.headers.get("if-none-match");
            const responseCacheControl = response.headers.get("cache-control")?.toLowerCase() ?? "";
            const responseNoStore =
              isMediaShareEndpoint || responseCacheControl.includes("no-store");

            const apiBody = locals.apiBody;
            const apiData = locals.apiData || locals.__apiData;
            let responseBody: string | null = typeof apiBody === "string" ? apiBody : null;
            let responseData: unknown = apiData || null;

            // Nocache: still warm sync L1 turbo map from stashed body, then return
            // (skip workflow state, media share, and `Cache-Control: no-store` responses)
            if (nocache && !ifNoneMatch) {
              if (
                !isWorkflowStateEndpoint &&
                !responseNoStore &&
                responseBody &&
                locals.user?._id
              ) {
                const userIdStr = getUserCacheId(locals.user);
                const turboKey = buildUserResponseCacheKey(
                  url.pathname,
                  url.search,
                  userIdStr,
                  authKeyCtx,
                );
                const etagFast = response.headers.get("etag") || generateContentEtag(responseBody);
                responseCache.set(
                  turboKey,
                  { body: responseBody, etag: etagFast },
                  300_000,
                  locals.tenantId,
                );
              }
              return withMutableHeaders(response, (headers) => {
                headers.set("X-Cache", "NOCACHE");
                headers.set("Vary", "Accept-Encoding");
              });
            }

            let parsedResponseData = apiData !== undefined;
            const getResponseData = (): unknown => {
              if (!parsedResponseData) {
                parsedResponseData = true;
                if (responseBody && contentType?.includes("application/json")) {
                  try {
                    responseData = JSON.parse(responseBody);
                  } catch (error) {
                    logger.debug("[api] non-JSON response body skipped parse", error);
                  }
                }
              }
              return responseData;
            };

            if (!responseBody) {
              if (apiData !== undefined) {
                responseBody = typeof apiData === "string" ? apiData : JSON.stringify(apiData);
              } else {
                const clone = response.clone();
                responseBody = await clone.text();
              }
            }

            if (responseBody) {
              let etag = response.headers.get("etag");
              if (!etag) {
                etag = generateContentEtag(responseBody);
              }

              if (request.headers.get("if-none-match") === etag) {
                return new Response(null, {
                  status: 304,
                  headers: { etag, Vary: "Accept-Encoding" },
                });
              }

              const cacheStatus = nocache ? "NOCACHE" : refresh ? "REFRESH" : "MISS";
              // Build final headers on a clone — never mutate resolve() Headers
              const finalResponse = withMutableHeaders(response, (headers) => {
                headers.set("etag", etag!);
                headers.set("Vary", "Accept-Encoding");
                headers.set("X-Cache", cacheStatus);
              });

              if (!nocache && !responseNoStore && locals.user?._id && getResponseData()) {
                // 🚀 COALESCING: publish the leader's resolved entry so waiters
                // can serve it without re-entering resolve(). Guarded by the SAME
                // condition as the cache write — a non-cacheable payload (missing
                // responseData / nocache) must NOT be published to waiters.
                if (releaseFlight && responseBody) {
                  flightEntry = {
                    data: getResponseData(),
                    body: responseBody,
                    headers: Object.fromEntries(finalResponse.headers),
                  };
                }

                const currentTenantId = locals.tenantId;
                const userIdStr = getUserCacheId(locals.user);
                const turboKey = buildUserResponseCacheKey(
                  url.pathname,
                  url.search,
                  userIdStr,
                  authKeyCtx,
                );
                // Sync L1 turbo path (handleTurboGet) — must use same key builder.
                // The dispatcher already wrote the SAME `res:` entry (with
                // collection tags) for every stashed-body GET before this hook
                // ran — skip the duplicate write. A super-admin `?tenantId=`
                // override writes the dispatcher entry under a different tenant,
                // so the hook keeps its own write in that case.
                const dispatcherTurboWritten =
                  !url.searchParams.has("tenantId") && locals.__dispatcherTurboWrite === true;
                if (!dispatcherTurboWritten) {
                  // No `compressed` field here: the fire-and-forget stash below is
                  // the single compressor for this body — it builds only the
                  // variant this client negotiated, so the entry serves raw until
                  // that variant lands.
                  responseCache.set(
                    turboKey,
                    { body: responseBody, etag },
                    API_CACHE_TTL_S * 1000,
                    currentTenantId,
                  );
                }

                const headersSnapshot = Object.fromEntries(finalResponse.headers);
                (async () => {
                  try {
                    // Compression variants only pay off above the TURBO-HIT
                    // threshold (1 KiB) — tiny bodies compress to nothing and
                    // would just burn CPU on every unique response.
                    const bodyBytes = responseBody ? Buffer.byteLength(responseBody, "utf8") : 0;
                    if (!responseBody || bodyBytes <= 1024) return;
                    // 🚀 POINT-READ SKIP: single-doc fetches are high-cardinality
                    // cache keys — random per-id reads (the findByIdRandom shape)
                    // would pay compression CPU for entries evicted long before any
                    // re-read. handleTurboGet serves the raw body on re-hits
                    // (no re-compression), so hot point-reads stay fast too.
                    const seg1 = nthPathSegment(url.pathname, 1);
                    const seg3 =
                      seg1 === "collections" || seg1 === "content"
                        ? nthPathSegment(url.pathname, 3)
                        : undefined;
                    const skipCompression =
                      seg3 !== undefined && seg3 !== "list" && seg3 !== "search";
                    // Build ONLY the variant this client negotiated. The
                    // previous pass built br+gzip+zstd for every unique body
                    // although a response is served with exactly one of them
                    // (`serveCachedEntry` negotiates from the same
                    // Accept-Encoding header). Other encodings are simply not
                    // built; the read lane's lazy variant stash can still fill
                    // a missing one when it serves this entry.
                    const negotiated = negotiateEncoding(
                      request.headers.get("accept-encoding") ?? "",
                      hasNativeCompression(),
                      { contentLength: bodyBytes },
                    );
                    const algorithms = negotiated && negotiated !== "deflate" ? [negotiated] : [];
                    const compressedPayloads =
                      skipCompression || algorithms.length === 0
                        ? {}
                        : // Shared builder with the collection read lane — one
                          // implementation of the size/API guards
                          // (see response-compression-stash.ts).
                          await buildCompressionVariants(
                            responseBody!,
                            bodyBytes,
                            undefined,
                            algorithms,
                          );

                    // 🚀 Stash the variants into the L1 turbo entry too —
                    // handleTurboGet previously re-compressed the cached body on
                    // EVERY hit (measured: 16.6µs/KB gzip, 27.4µs/KB brotli,
                    // same magnitude as the whole pipeline for >4KB payloads).
                    if (Object.keys(compressedPayloads).length > 0) {
                      responseCache.set(
                        turboKey,
                        { body: responseBody!, etag: etag!, compressed: compressedPayloads },
                        API_CACHE_TTL_S * 1000,
                        currentTenantId,
                      );
                    }

                    // 🚀 SINGLE canonical L2 write: `cacheKey` (built above via
                    // buildUserCacheKey) is the SAME key the dispatcher probes
                    // with getSync and this hook reads with get(). The former
                    // duplicate `api:{tenant}:…` write was removed — one body,
                    // one L2 entry.
                    const cacheEntry = {
                      data: getResponseData(),
                      body: responseBody,
                      ...(apiCacheScope !== null && apiCacheGeneration !== undefined
                        ? { collection: apiCacheScope, gen: apiCacheGeneration }
                        : {}),
                      compressed: Object.keys(compressedPayloads).length
                        ? compressedPayloads
                        : undefined,
                      headers: headersSnapshot,
                    };
                    await cacheService.set(cacheKey, cacheEntry, API_CACHE_TTL_S, currentTenantId);
                  } catch (e) {
                    logger.error(`Background cache compression failed: ${getErrorMessage(e)}`);
                  }
                })();
              }
              return finalResponse;
            }
          }
        }
        return response;
      } finally {
        // Always release coalescing waiters — with the leader's entry when
        // cacheable, null otherwise (waiters then do their own resolve).
        // Cast: TS control-flow cannot see the closure assignment, so it narrows
        // `releaseFlight` to `null` and the truthy check yields `never`.
        if (releaseFlight) {
          (releaseFlight as (entry: CoalescedCacheEntry | null) => void)(flightEntry);
          inflightApiGets.delete(cacheKey);
        }
      }
    }

    // 🔐 FIELD-LEVEL WRITE GUARD: for collections with per-field restrictions
    // (readRoles / writeRoles / requiredAuth / hidden), reject mutations the
    // caller's role may not write BEFORE the handler runs. Throws 403 via
    // enforceFieldAccess when a guarded field is present in the payload.
    // Admin/system and unguarded collections skip at zero cost; schema is
    // memoized (30s) so the mutation path stays DB-free after first load.
    if (
      WRITE_HTTP_METHODS.has(request.method) &&
      // PATCH/PUT updates are guarded by the SDK against the stored row, so an
      // unchanged restricted field never blocks the save (ENTRY-13). The
      // pre-handler guard has no row to compare and would 403 it.
      request.method !== "PATCH" &&
      request.method !== "PUT" &&
      !isAdmin(locals.user) &&
      locals.user?._id !== "system"
    ) {
      const collection = getCollectionFromPath(url.pathname);
      if (collection) {
        const fields = await getCollectionFields(collection, tenantIdString);
        if (fields && fields.length > 0 && hasGuardedFields(fields)) {
          const body = (await event.request
            .clone()
            .json()
            .catch(() => null)) as Record<string, unknown> | null;
          locals.__parsedJsonBody = body;
          if (body && typeof body === "object") {
            await assertWriteAllowed(fields, body, locals.user, {
              collectionName: collection,
              entryId: url.pathname.split("/").pop() || undefined,
              tenantId: tenantIdString ?? undefined,
            });
          }
        }
      }
    }

    const gqlOperation = apiEndpoint === "graphql" ? getGraphqlRequestOperation(event) : null;
    const graphqlIsRead =
      gqlOperation !== null &&
      gqlOperation.query.trim().length > 0 &&
      isGraphqlReadOperation(gqlOperation.query, gqlOperation.operationName, gqlOperation.document);

    const response = await resolve(event);
    if (
      MUTATION_HTTP_METHODS.has(request.method) &&
      response.ok &&
      !url.pathname.endsWith("/warm-cache") &&
      locals.user?._id &&
      !graphqlIsRead
    ) {
      const currentTenantId = locals.tenantId;
      try {
        const apiPathPrefix = url.pathname.includes("/local/")
          ? `/api/local/${apiEndpoint}`
          : `/api/${apiEndpoint}`;
        // Surgical L1: a PATCH of one entry must not evict sibling findById
        // turbo hits. `apiEndpoint` is the first path segment (`collections`),
        // not the collection id — using it as the collection name used to wipe
        // every `/api/collections/*` turbo key on any write.
        const mutatedCollection = getCollectionFromPath(url.pathname);
        let isPointWrite = false;
        let mutatedEntry: string | undefined;
        if (mutatedCollection) {
          const isLocalApi = nthPathSegment(url.pathname, 1) === "local";
          mutatedEntry = nthPathSegment(url.pathname, isLocalApi ? 4 : 3);
          isPointWrite =
            (request.method === "PATCH" || request.method === "PUT") &&
            !!mutatedEntry &&
            mutatedEntry !== "list" &&
            mutatedEntry !== "search" &&
            mutatedEntry !== "batch" &&
            mutatedEntry !== "bulk" &&
            mutatedEntry !== "increment";
          // The generation fence gates LIST/GraphQL bodies only (point entries are
          // epoch-exempt), so every write moves it: otherwise a list body evicted
          // from L1 but still in shared L2 could be refilled after a point write.
          cacheService.bumpCollectionEpoch(mutatedCollection, tenantIdString);
          responseCache.invalidateLocal(
            mutatedCollection,
            tenantIdString,
            isPointWrite && mutatedEntry ? { entryIds: [mutatedEntry] } : undefined,
          );
        } else {
          void responseCache
            .invalidateCollection(apiEndpoint, tenantIdString, { debounceL2Ms: 75 })
            .catch(() => {});
        }
        // Debounce L2 pattern evictions so write bursts do not spawn concurrent
        // pattern scans or steal PG connections. Scope the pattern to the
        // mutated collection, not `/api/collections*` (every collection).
        const patternPrefix = mutatedCollection
          ? url.pathname.includes("/local/")
            ? `/api/local/collections/${mutatedCollection}`
            : `/api/collections/${mutatedCollection}`
          : apiPathPrefix;
        const targetPattern =
          isPointWrite && mutatedEntry ? `${patternPrefix}/${mutatedEntry}*` : `${patternPrefix}*`;
        schedulePatternClear(targetPattern, currentTenantId);
      } catch (e) {
        logger.error(`Cache invalidation failed: ${getErrorMessage(e)}`);
      }
    }
    return response;
  } catch (err) {
    metricsService.incrementApiErrors();
    return handleApiError(err, event);
  }
};
