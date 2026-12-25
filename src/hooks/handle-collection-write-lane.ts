/**
 * @file src/hooks/handle-collection-write-lane.ts
 * @description Warm-session create/update lane — one JSON parse, one INSERT/UPDATE.
 *
 * Compared with the raw-db-ceiling insert (single postgres.js tagged template),
 * the full API_WRITE sequence pays ~12 async hook hops before the same SQL.
 * After turbo-auth is warm this lane keeps WAF + CSRF + rate-limit + RBAC
 * (admin/session) and skips the no-op hops so the event loop can overlap
 * the Postgres wait the way the ceiling probe does.
 *
 * ### Features:
 * - Simple REST create/update, plus batch, bulk, increment, and status
 * - Warm admin GraphQL POST (`/api/graphql`) — same checks, handler unchanged
 * - Shared JSON + raw-text payload threat scan on every warm mutation body
 * - Requires a warm turbo-auth session (cold requests fall through)
 * - Non-admins on the extended routes fall through to the full pipeline
 * - WAF path inspect + CSRF same-origin/double-submit + existing rate-limit hook
 * - `Prefer: return=minimal` skips the row read-back on every admitted write
 */

import type { RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { RequestLane } from "./handle-request-classifier";
import { AppError, handleApiError, raise } from "@utils/error-handling";
import {
  readAndCacheSafeIdempotentBody,
  readIdempotencyKey,
  runIdempotentPost,
} from "@utils/idempotency";
import {
  assertSafeJsonObject,
  JsonGuardError,
  jsonGuardOptionsForPayload,
} from "@utils/security/json-guard";
import { isSecureCookieContext, isAdmin } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import {
  hasPermissionWithRoles,
  validateSessionMfaRequirement,
} from "@src/databases/auth/permissions";
import { validateCsrfForRequest } from "@utils/security/csrf-utils";
import { getTurboAuthContext } from "@src/databases/auth/turbo-auth-cache";
import { isLaneServingAllowed } from "./lane-state-gate";
import { resolveRequestTenant } from "./request-tenant";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { wafGuard } from "./handle-waf-guard";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { applyAdapterTenantContext } from "@src/databases/tenant-adapter";
import { fastSuccessResponse, successResponse } from "@src/routes/api/[...path]/handlers/base";
import { applyAllSecurityHeaders } from "./handle-security-headers";
import { handleRateLimit } from "./handle-rate-limit";
import type { DatabaseId } from "@src/content/types";
import {
  unwrapWritePayload,
  isPublishWrite,
  extractExpectedVersion,
  minimalWriteAck,
  prefersMinimalReturn,
} from "@src/services/sdk/namespaces/collections/http-bridge";
import { parseCollectionQueryParams } from "@utils/api-params";
import {
  hasPermissionBitmask,
  isPermissionBitsetStale,
} from "@src/databases/auth/permission-bitmask";
import { API_MAX_BODY_SIZE_BYTES, bodyTooLargeMessage } from "@utils/api-body-limits";
import { isSurfaceStepUp } from "@src/databases/auth/session-user";
import { securityStore } from "@src/services/security/state-store";
import { scanJsonPayload, scanPayload, type ThreatLevel } from "@src/services/security/threat-scan";
import { getClientIp } from "@utils/hook-utils";
import { recordAuditEntry } from "./handle-audit-logging";

/**
 * `SVELTY_SRV_DUR=1` records total server time for the write lane (`x-srv-dur`)
 * — the same header the read lane stamps, so hot and cold writes are comparable
 * against the read acceptance gate. Off on the replica.
 */
const STAMP_SRV_DUR = process.env.SVELTY_SRV_DUR === "1";
/**
 * `SVELTY_SRV_SPLIT=1` stamps the write lane's phases on the response
 * (`x-srv-split`): security (WAF + CSRF + session/turbo + tenant), parse
 * (request.json + envelope unwrap), the namespace sub-phases (schema, prep,
 * encrypt, dbwrite, postwrite), persist (whole SDK call) and serve (envelope +
 * security headers). Zero cost when off.
 */
const STAMP_WRITE_SPLIT = process.env.SVELTY_SRV_SPLIT === "1";

function stampWriteSplit(headers: Headers, marks: Map<string, number>): void {
  if (!STAMP_WRITE_SPLIT || marks.size === 0) return;
  const parts: string[] = [];
  marks.forEach((ms, label) => parts.push(`${label}=${ms.toFixed(2)}`));
  headers.set("x-srv-split", parts.join(";"));
}

function stampSrvDur(headers: Headers, started: number): void {
  if (!STAMP_SRV_DUR) return;
  headers.set("x-srv-dur", (performance.now() - started).toFixed(2));
}

const SKIP_COLLECTION_IDS = new Set(["search", "reorder", "warm-cache", "list"]);

export type CollectionWriteLaneKind = "simple" | "extended";

export interface WriteLaneTarget {
  kind: CollectionWriteLaneKind;
  collectionId: string;
  entryId: string;
  subAction: string;
}

export function parseCollectionWriteLaneTarget(
  method: string,
  pathname: string,
): WriteLaneTarget | null {
  if (!pathname.startsWith("/api/collections/")) return null;
  const len = pathname.length;
  let pos = 17;
  while (pos < len && pathname.charCodeAt(pos) === 47) pos++;
  if (pos >= len) return null;

  let slash = pathname.indexOf("/", pos);
  let segEnd = slash < 0 ? len : slash;
  const collectionId = pathname.slice(pos, segEnd);
  if (!collectionId || SKIP_COLLECTION_IDS.has(collectionId)) return null;

  if (segEnd === len) {
    return method === "POST" ? { kind: "simple", collectionId, entryId: "", subAction: "" } : null;
  }

  pos = segEnd + 1;
  while (pos < len && pathname.charCodeAt(pos) === 47) pos++;
  if (pos >= len) return null;

  slash = pathname.indexOf("/", pos);
  segEnd = slash < 0 ? len : slash;
  const entryId = pathname.slice(pos, segEnd);
  if (!entryId) return null;

  if (segEnd === len) {
    if (method === "POST") {
      return entryId === "batch" || entryId === "batch-clone" || entryId === "bulk"
        ? { kind: "extended", collectionId, entryId, subAction: "" }
        : null;
    }
    if (method === "PATCH" || method === "PUT") {
      if (entryId === "bulk") {
        return { kind: "extended", collectionId, entryId, subAction: "" };
      }
      if (entryId !== "batch" && entryId !== "batch-clone") {
        return { kind: "simple", collectionId, entryId, subAction: "" };
      }
    }
    return null;
  }

  pos = segEnd + 1;
  while (pos < len && pathname.charCodeAt(pos) === 47) pos++;
  if (pos >= len) return null;

  slash = pathname.indexOf("/", pos);
  segEnd = slash < 0 ? len : slash;
  const subAction = pathname.slice(pos, segEnd);
  if (slash >= 0 && slash < len) {
    let next = slash + 1;
    while (next < len && pathname.charCodeAt(next) === 47) next++;
    if (next < len) return null;
  }

  if (method === "POST" && subAction === "increment") {
    return { kind: "extended", collectionId, entryId, subAction };
  }
  if ((method === "PATCH" || method === "PUT") && subAction === "status") {
    return { kind: "extended", collectionId, entryId, subAction };
  }
  return null;
}

type WriteLaneTargetCache = {
  __writeTarget?: WriteLaneTarget | null;
  __writeTargetPath?: string;
  __writeTargetMethod?: string;
};

function cacheWriteLaneTarget(event: RequestEvent, target: WriteLaneTarget | null): void {
  const locals = event.locals as WriteLaneTargetCache | undefined;
  if (!locals) return;
  locals.__writeTarget = target;
  locals.__writeTargetMethod = event.request.method;
  locals.__writeTargetPath = event.url.pathname;
}

function resolveWriteLaneTarget(event: RequestEvent): WriteLaneTarget | null {
  const method = event.request.method;
  const pathname = event.url.pathname;
  const locals = event.locals as WriteLaneTargetCache | undefined;
  if (
    locals &&
    locals.__writeTarget !== undefined &&
    locals.__writeTargetMethod === method &&
    locals.__writeTargetPath === pathname
  ) {
    return locals.__writeTarget;
  }
  const parsed = parseCollectionWriteLaneTarget(method, pathname);
  cacheWriteLaneTarget(event, parsed);
  return parsed;
}

/**
 * Which warm-lane shape a collection mutation is, or null when the full
 * API_WRITE pipeline must own it (cold-only routes, reads, reorder).
 *
 * Simple: POST /api/collections/:id and PATCH|PUT /api/collections/:id/:entryId.
 * Extended: batch, bulk create/update, atomic increment, and status. Those
 * keep the same WAF, CSRF, session-risk, and rate-limit checks. A non-admin
 * falls through so the pipeline's permission map still decides.
 */
export function collectionWriteLaneKind(
  method: string,
  pathname: string,
): CollectionWriteLaneKind | null {
  return parseCollectionWriteLaneTarget(method, pathname)?.kind ?? null;
}

/** True for any collection mutation the warm lane is allowed to admit. */
export function isCollectionWriteLanePath(event: RequestEvent): boolean {
  return resolveWriteLaneTarget(event) !== null;
}

/** Warm admin GraphQL mutation. Queries and non-admins stay on the full pipeline. */
export function isGraphqlWriteLanePath(event: RequestEvent): boolean {
  if (event.request.method !== "POST") return false;
  const pathname = event.url.pathname;
  return pathname === "/api/graphql" || pathname === "/api/graphql/";
}

/**
 * Stateless SDK bridge — one instance per process (same pattern as the read
 * lane: `LocalCMS.getLocals()` allocates a fresh facade per request, the
 * namespaces are stateless per adapter and tenancy comes from
 * `applyAdapterTenantContext`).
 */
let laneCms: LocalCMS | null = null;
function getLaneCms(): LocalCMS | null {
  if (!dbAdapter) return null;
  if (!laneCms) laneCms = new LocalCMS(dbAdapter);
  return laneCms;
}

type CollectionHandlerModule = typeof import("@src/routes/api/[...path]/handlers/collections");
let collectionHandlersPromise: Promise<CollectionHandlerModule> | null = null;
let cachedCollectionHandlers: CollectionHandlerModule | null = null;
function loadCollectionHandlers(): Promise<CollectionHandlerModule> {
  collectionHandlersPromise ??= import("@src/routes/api/[...path]/handlers/collections").then(
    (mod) => {
      cachedCollectionHandlers = mod;
      return mod;
    },
  );
  return collectionHandlersPromise;
}

let graphqlPostPromise: Promise<(event: RequestEvent) => Promise<Response>> | null = null;
let cachedGraphqlPost: ((event: RequestEvent) => Promise<Response>) | null = null;
function loadGraphqlPost(): Promise<(event: RequestEvent) => Promise<Response>> {
  graphqlPostPromise ??= import("@src/routes/api/graphql/+server").then((mod) => {
    cachedGraphqlPost = mod.POST;
    return mod.POST;
  });
  return graphqlPostPromise;
}

const WRITE_HEADER_TEMPLATES = new Map<string, Record<string, string>>();
const WRITE_HEADER_TEMPLATE_MAX = 32;
// Consecutive writes normally reuse the same origin/protocol/mode (one admin
// tab, one host), so the last template is compared first: one string compare
// instead of a Map hash lookup on the hot path.
let lastWriteHeaderKey: string | null = null;
let lastWriteHeaderTemplate: Record<string, string> | null = null;

function getWriteHeaderTemplate(
  https: boolean,
  origin: string | null,
  isGraphql: boolean,
): Record<string, string> {
  const key = `${https ? 1 : 0}|${origin ?? ""}|${isGraphql ? 1 : 0}`;
  if (lastWriteHeaderKey === key && lastWriteHeaderTemplate !== null) {
    return lastWriteHeaderTemplate;
  }
  const cached = WRITE_HEADER_TEMPLATES.get(key);
  if (cached) {
    lastWriteHeaderKey = key;
    lastWriteHeaderTemplate = cached;
    return cached;
  }
  const headers = new Headers({
    "x-svelty-lane": RequestLane.API_WRITE,
  });
  applyAllSecurityHeaders(
    headers,
    https,
    origin,
    isGraphql ? "/api/graphql" : "/api/collections/x",
  );
  const record: Record<string, string> = {};
  headers.forEach((value, name) => {
    record[name] = value;
  });
  if (WRITE_HEADER_TEMPLATES.size >= WRITE_HEADER_TEMPLATE_MAX) {
    WRITE_HEADER_TEMPLATES.clear();
  }
  WRITE_HEADER_TEMPLATES.set(key, record);
  lastWriteHeaderKey = key;
  lastWriteHeaderTemplate = record;
  return record;
}

function finishWarmWrite(
  event: RequestEvent,
  res: Response,
  marks: Map<string, number> | null,
  srvT0: number,
  t0: number,
  headersPreapplied = false,
): Response {
  const alreadyApplied =
    headersPreapplied ||
    (res as unknown as { __securityHeadersApplied?: boolean }).__securityHeadersApplied === true;
  if (!alreadyApplied) {
    res.headers.set("x-svelty-lane", RequestLane.API_WRITE);
    applyAllSecurityHeaders(
      res.headers,
      event.url.protocol === "https:",
      event.request.headers.get("origin"),
      event.url.pathname,
    );
  }
  marks?.set("serve", performance.now() - t0);
  if (marks) stampWriteSplit(res.headers, marks);
  stampSrvDur(res.headers, srvT0);
  return res;
}

/** WAF, CSRF, session-risk, and tenant bind. Throws on a security reject. */
function openWarmMutation(
  event: RequestEvent,
  turbo: NonNullable<ReturnType<typeof getTurboAuthContext>>,
  prechecked?: { mfaVerified?: boolean; resolvedTenant?: DatabaseId | null },
): Promise<void> | void {
  const { request, url, cookies, locals } = event;
  // The lane skips `handleSecurity`; check the firewall blocklist here (L1,
  // synchronous) so a blocked IP cannot mutate through the warm path.
  if (
    securityStore.hasBlockedIpsSync?.() !== false &&
    securityStore.isBlockedSync(getClientIp(event))
  ) {
    raise(403, "IP is blocked", "FORBIDDEN");
  }
  // 🛡️ Role-level MFA: reject before the body is read so the request can still
  // be replayed by the full pipeline, which owns the step-up redirect/403.
  if (
    !prechecked?.mfaVerified &&
    (turbo.mfaPolicyKnown !== true ||
      !validateSessionMfaRequirement(turbo.user, turbo.roles, turbo.amr))
  ) {
    throw new AppError("Multi-factor authentication required", 403, "MFA_REQUIRED");
  }
  const wafCheck = wafGuard.inspectEvent(event);
  if (wafCheck.blocked) {
    throw new AppError(wafCheck.reason ?? "Security Policy Violation", 400);
  }
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const contentLength = parseInt(declaredLength, 10);
    if (Number.isFinite(contentLength) && contentLength > API_MAX_BODY_SIZE_BYTES) {
      throw new AppError(bodyTooLargeMessage(contentLength), 413, "PAYLOAD_TOO_LARGE");
    }
  }
  const isSecure = isSecureCookieContext(url.protocol, url.hostname);
  const csrf = validateCsrfForRequest(cookies, request, isSecure);
  if (!csrf.isValid) {
    throw new AppError(`Security violation: ${csrf.error}`, 403, "CSRF_VIOLATION");
  }
  // The lane already validated CSRF for this request; GraphQL POST would
  // otherwise run the same constant-time compare a second time.
  (locals as { __laneCsrfChecked?: boolean }).__laneCsrfChecked = true;
  if (isSurfaceStepUp(request.headers.get("user-agent"), turbo.boundUserAgent)) {
    throw new AppError(
      "Sign in again to continue. This session was presented by a different browser.",
      403,
      "SESSION_RISK_STEP_UP",
    );
  }
  locals.user = turbo.user;
  locals.roles = turbo.roles;
  locals.tenantId =
    prechecked?.resolvedTenant !== undefined
      ? prechecked.resolvedTenant
      : resolveRequestTenant(
          request,
          turbo.tenantId ?? (turbo.user?.tenantId as DatabaseId | undefined) ?? null,
        );
  locals.isAdmin = turbo.isAdmin;
  locals.sessionAmr = turbo.amr;
  locals.mfaVerifiedAt = turbo.mfaVerifiedAt;
  (locals as { __turboAuth?: boolean }).__turboAuth = true;
  locals.dbAdapter = dbAdapter as typeof locals.dbAdapter;
  (locals as { dbAdapterUnscoped?: unknown }).dbAdapterUnscoped = dbAdapter;
  return applyAdapterTenantContext(dbAdapter, locals.tenantId ?? null);
}

async function dispatchExtendedCollectionWrite(
  event: RequestEvent,
  cms: LocalCMS,
  target: WriteLaneTarget,
): Promise<Response | null> {
  const handlers = cachedCollectionHandlers ?? (await loadCollectionHandlers());
  const { collectionId, entryId, subAction } = target;
  const tenantId = event.locals.tenantId as DatabaseId;
  const user = event.locals.user;
  const method = event.request.method;
  const isBulkCreate = method === "POST" && entryId === "bulk";
  const isBulkUpdate = (method === "PATCH" || method === "PUT") && entryId === "bulk";
  const isBatch = method === "POST" && (entryId === "batch" || entryId === "batch-clone");
  const isIncrement = method === "POST" && subAction === "increment" && entryId !== "";
  const isStatus =
    (method === "PATCH" || method === "PUT") && subAction === "status" && entryId !== "";
  // The body is consumed only once a handler is certain to serve the request:
  // every extended branch below reads through the cached `locals` body, so a
  // non-matching target returns without touching the stream.
  if (!(isBulkCreate || isBulkUpdate || isBatch || isIncrement || isStatus)) return null;
  await readExtendedWriteBody(event);
  if (isBulkCreate) {
    return handlers.handleCollectionBulkCreate(event, cms, tenantId, user, collectionId);
  }
  if (isBulkUpdate) {
    return handlers.handleCollectionBulkUpdate(event, cms, tenantId, user, collectionId);
  }
  if (isBatch) {
    return handlers.handleCollectionBatchAction(event, cms, tenantId, user, collectionId, entryId);
  }
  if (isIncrement) {
    return handlers.handleCollectionIncrement(event, cms, tenantId, user, collectionId, entryId);
  }
  return handlers.handleCollectionStatusUpdate(event, cms, tenantId, user, collectionId, entryId);
}

/** True for simple REST create (POST collection) or update (PATCH/PUT entry). */
export function isSimpleCollectionWrite(event: RequestEvent): boolean {
  return collectionWriteLaneKind(event.request.method, event.url.pathname) === "simple";
}

/** Resolve the warm turbo-auth context, or null for a cold/unknown session. */
export function resolveWarmWriteSession(
  event: RequestEvent,
): NonNullable<ReturnType<typeof getTurboAuthContext>> | null {
  const stuffed = (event.locals as { turboSessionId?: string | null } | undefined)?.turboSessionId;
  if (stuffed !== undefined) return stuffed ? getTurboAuthContext(stuffed) : null;
  const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
  const sessionId = readSessionCookie(event.cookies, isSecure);
  // Slides TTL — must use getTurboAuthContext, not a raw Map get.
  return sessionId ? getTurboAuthContext(sessionId) : null;
}

type JsonPayloadThreatCache = {
  __jsonPayloadThreat?: ThreatLevel;
  __jsonPayloadTextScanned?: boolean;
};

const THREAT_LEVEL_RANK: Record<ThreatLevel, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function higherThreatLevel(a: ThreatLevel, b: ThreatLevel): ThreatLevel {
  return THREAT_LEVEL_RANK[b] > THREAT_LEVEL_RANK[a] ? b : a;
}

/**
 * Warm-lane equivalent of `SecurityResponseService.scanMutationBody`'s body
 * scan: the lane skips `handleSecurity`, so the mutation body must be
 * threat-scanned here before persistence. Parsed JSON goes through
 * `scanJsonPayload`; when the raw body text is available it is scanned too
 * (the full pipeline's text branch, with `scanPayload`'s `MAX_SCAN_LENGTH`
 * ceiling). Both verdicts are memoized on `locals` so a body is scanned at
 * most once per request, and `X-Test-Security` is deliberately not consulted —
 * the scan is unconditional.
 */
function assertWarmJsonPayloadSafe(
  locals: JsonPayloadThreatCache | undefined,
  raw: unknown,
  rawText?: string,
): void {
  let threat = locals?.__jsonPayloadThreat;
  if (threat === undefined) {
    threat = scanJsonPayload(raw);
    if (locals) locals.__jsonPayloadThreat = threat;
  }
  if (rawText !== undefined && threat !== "critical" && locals?.__jsonPayloadTextScanned !== true) {
    threat = higherThreatLevel(threat, scanPayload(rawText));
    if (locals) {
      locals.__jsonPayloadThreat = threat;
      locals.__jsonPayloadTextScanned = true;
    }
  }
  if (threat === "critical") {
    raise(403, "Malicious payload detected");
  }
  if (threat === "high") {
    raise(403, "Suspicious payload detected");
  }
}

type CollectionWriteBodyCache = JsonPayloadThreatCache & {
  __parsedJsonBody?: unknown;
  __collectionWriteBodyText?: string;
};

/**
 * Read, parse, and scan an extended collection write body once. The parsed
 * JSON is cached on `locals.__parsedJsonBody` so the dispatched handler reuses
 * it through `readCollectionWriteBody` instead of re-reading the consumed
 * stream. Invalid JSON maps to the shared 400 `BAD_REQUEST` envelope.
 */
async function readExtendedWriteBody(event: RequestEvent): Promise<unknown> {
  const locals = event.locals as unknown as CollectionWriteBodyCache;
  let rawText =
    typeof locals.__collectionWriteBodyText === "string"
      ? locals.__collectionWriteBodyText
      : undefined;
  let parsed: unknown;
  if (locals.__parsedJsonBody !== undefined) {
    parsed = locals.__parsedJsonBody;
  } else {
    if (rawText === undefined) {
      try {
        rawText = await event.request.text();
      } catch {
        raise(400, "Invalid JSON body in request", "BAD_REQUEST");
      }
      locals.__collectionWriteBodyText = rawText;
    }
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      raise(400, "Invalid JSON body in request", "BAD_REQUEST");
    }
    locals.__parsedJsonBody = parsed;
  }
  // Parity with the simple write lane: reject prototype-pollution keys and
  // depth/key-count abuse with the shared 400 envelope before the WAF scan.
  // Bulk/batch routes carry an array body, so the key budget scales per item
  // (`jsonGuardOptionsForPayload`) instead of capping a 500-row bulk at 2,000.
  // For bulk arrays (>= 16 rows), fuse string threat-scanning into the guard
  // walk so we traverse the parsed tree once instead of twice.
  try {
    if (Array.isArray(parsed) && parsed.length >= 16 && locals.__jsonPayloadThreat === undefined) {
      let bulkThreat: ThreatLevel = "none";
      assertSafeJsonObject(parsed, {
        ...jsonGuardOptionsForPayload(parsed),
        maxStringDepth: 10,
        onString: (str) => {
          if (bulkThreat === "critical") return;
          const next = scanPayload(str);
          if (next !== "none") bulkThreat = higherThreatLevel(bulkThreat, next);
        },
      });
      locals.__jsonPayloadThreat = bulkThreat;
    } else {
      assertSafeJsonObject(parsed, jsonGuardOptionsForPayload(parsed));
    }
  } catch (err) {
    if (err instanceof JsonGuardError) {
      raise(400, err.message, err.code);
    }
    throw err;
  }
  assertWarmJsonPayloadSafe(locals, parsed, rawText);
  return parsed;
}

// Parity with `handle-security`'s GraphQL body cap: a warm POST must not parse
// or AST-validate a multi-megabyte query that the cold pipeline would reject.
const MAX_WARM_GRAPHQL_BODY_LENGTH = 100 * 1024;

type GraphqlBodyCache = {
  __graphqlBodyText?: string;
  __graphqlParsedBody?: Record<string, unknown>;
};

/**
 * Read a warm GraphQL POST body once and prime the hand-off locals the route
 * already consumes (`__graphqlBodyText` / `__graphqlParsedBody`). Parsing here
 * lets the lane scan the body and keeps the route from touching the consumed
 * stream a second time; array payloads and invalid JSON mirror `handle-security`.
 */
async function readWarmGraphqlBody(
  event: RequestEvent,
): Promise<{ bodyText: string; parsedBody: Record<string, unknown> }> {
  const locals = event.locals as unknown as GraphqlBodyCache;
  const cachedText = locals.__graphqlBodyText;
  const cachedParsed = locals.__graphqlParsedBody;
  if (typeof cachedText === "string" && cachedParsed && typeof cachedParsed === "object") {
    if (cachedText.length > MAX_WARM_GRAPHQL_BODY_LENGTH) {
      raise(400, "GraphQL Query exceeds maximum allowed length");
    }
    return { bodyText: cachedText, parsedBody: cachedParsed };
  }
  const declaredLength = event.request.headers.get("content-length");
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_WARM_GRAPHQL_BODY_LENGTH) {
      raise(400, "GraphQL Query exceeds maximum allowed length");
    }
  }
  const bodyText =
    typeof cachedText === "string" ? cachedText : await event.request.text().catch(() => "");
  if (bodyText.length > MAX_WARM_GRAPHQL_BODY_LENGTH) {
    raise(400, "GraphQL Query exceeds maximum allowed length");
  }
  let parsedBody = cachedParsed;
  if (!parsedBody || typeof parsedBody !== "object") {
    let candidate: unknown = {};
    try {
      candidate = JSON.parse(bodyText) as unknown;
    } catch {
      candidate = {};
    }
    if (Array.isArray(candidate)) {
      raise(400, "Batch GraphQL array payloads are not supported");
    }
    parsedBody =
      candidate && typeof candidate === "object" ? (candidate as Record<string, unknown>) : {};
  }
  locals.__graphqlBodyText = bodyText;
  locals.__graphqlParsedBody = parsedBody;
  return { bodyText, parsedBody };
}

/**
 * Admission rule for SIMPLE collection writes (create/update) on the warm
 * lane — mirrors the read lane's rule: an admin or a fresh `collections:write`
 * bit admits; anything else (or a stale bitset) must fall through to the full
 * pipeline while the body is still unread, where the endpoint permission map
 * authorizes and the field guard inside prepareWritePayload still enforces
 * the per-field write rules. Exported for the policy unit test.
 */
export function isSimpleWriteLaneAuthorized(args: {
  user: Parameters<typeof isAdmin>[0];
  permMask?: bigint;
  permRev?: number;
  isAdmin?: boolean;
}): boolean {
  const admin = args.isAdmin !== undefined ? args.isAdmin : isAdmin(args.user);
  if (!admin && !hasPermissionBitmask(args.permMask ?? 0n, "collections:write")) {
    return false;
  }
  return !isPermissionBitsetStale(args.permRev);
}

async function executeWarmCollectionWrite(
  event: RequestEvent,
  turboContext?: NonNullable<ReturnType<typeof getTurboAuthContext>>,
  prechecked?: {
    mfaVerified?: boolean;
    authVerified?: boolean;
    resolvedTenant?: DatabaseId | null;
  },
): Promise<Response | null> {
  const { request, url, cookies, locals } = event;
  const srvT0 = STAMP_SRV_DUR || STAMP_WRITE_SPLIT ? performance.now() : 0;
  const t0 = STAMP_WRITE_SPLIT ? performance.now() : 0;
  const marks = STAMP_WRITE_SPLIT ? new Map<string, number>() : null;

  let turbo = turboContext ?? null;
  if (!turbo) {
    const isSecure = isSecureCookieContext(url.protocol, url.hostname);
    const sessionId = readSessionCookie(cookies, isSecure);
    turbo = sessionId ? getTurboAuthContext(sessionId) : null;
  }
  // Expired turbo → fall through to the full auth pipeline (session cookie
  // is still valid). A 401 here is what aborted 14/100k seed rows at ~60s
  // with no application log — the request never reached create().
  // A caller that supplies `turboContext` (the raw fast lane) has already
  // resolved the session, so this cannot race its own pre-check.
  if (!turbo) {
    return null;
  }

  const mutP = openWarmMutation(event, turbo, prechecked);
  if (mutP) await mutP;
  marks?.set("security", performance.now() - t0);

  const target = resolveWriteLaneTarget(event);
  if (!target) return null;
  const { kind, collectionId, entryId } = target;
  // Extended routes require admin on the fast lane; simple routes allow
  // collections:write (already authorized in tryCollectionWriteLane). Both
  // re-check here as defense-in-depth for a direct caller.
  if (!prechecked?.authVerified) {
    if (kind === "extended" && !turbo.isAdmin) {
      throw new AppError("Forbidden: Insufficient permissions", 403, "FORBIDDEN");
    }
    if (kind === "simple" && !isSimpleWriteLaneAuthorized(turbo)) {
      throw new AppError("Forbidden: Insufficient permissions", 403, "FORBIDDEN");
    }
  }

  if (kind === "extended") {
    const extendedCms = getLaneCms();
    if (!extendedCms) return null;
    const extended = await dispatchExtendedCollectionWrite(event, extendedCms, target);
    if (!extended) return null;
    return finishWarmWrite(event, extended, marks, srvT0, t0);
  }
  const tParse = STAMP_WRITE_SPLIT ? performance.now() : 0;
  const raw = locals.__parsedJsonBody || (await request.json());
  try {
    assertSafeJsonObject(raw, jsonGuardOptionsForPayload(raw));
  } catch (err) {
    if (err instanceof JsonGuardError) {
      raise(400, err.message, err.code);
    }
    throw err;
  }
  assertWarmJsonPayloadSafe(locals as unknown as JsonPayloadThreatCache, raw);
  const data = unwrapWritePayload(raw);
  // Publishing needs `content:publish`, not just `collections:write`: this lane
  // answers warm sessions ahead of handlers/collections.ts, so the gate has to
  // exist here too or the fast path is a publish bypass.
  if (
    isPublishWrite(data) &&
    !turbo.isAdmin &&
    !hasPermissionWithRoles(turbo.user, "content:publish", turbo.roles)
  ) {
    raise(403, "You do not have permission to publish content", "FORBIDDEN");
  }
  const expectedVersion = extractExpectedVersion(event, data);
  if (marks) marks.set("parse", performance.now() - tParse);
  const cms = getLaneCms();
  if (!cms) return null;
  const tenantId = locals.tenantId as DatabaseId;
  const user = locals.user;

  let result: unknown;
  const minimal = prefersMinimalReturn(request.headers.get("prefer"), url);
  // 🔭 FIELD PROJECTION parity with the full pipeline (handlers/collections.ts):
  // `?fields=_id,count,updatedAt` prunes the UPDATE read-back to the requested
  // columns. Minimal acks already skip RETURNING entirely.
  const projection =
    !minimal && url.search ? parseCollectionQueryParams(url.searchParams).fields : undefined;
  if (request.method === "POST") {
    result = await cms.collections.create(collectionId, data, {
      user,
      tenantId,
      ...(marks ? { __phaseMarks: marks } : {}),
      ...(minimal ? { skipReturning: true } : {}),
    });
  } else {
    // `skipReturning` is the adapter-agnostic half of the minimal ack: the row is not read
    // back at all (no SQL `RETURNING`, no Mongo `findOneAndUpdate`), so the saving is
    // server-side too, not just on the wire.
    result = await cms.collections.update(collectionId, entryId, data, {
      user,
      tenantId,
      ...(marks ? { __phaseMarks: marks } : {}),
      ...(minimal ? { skipReturning: true } : {}),
      ...(projection ? { fields: projection } : {}),
      ...(expectedVersion !== null && expectedVersion !== undefined && expectedVersion !== ""
        ? { expectedVersion }
        : {}),
    });
  }
  marks?.set("persist", performance.now() - t0);

  // L1/L2 invalidation is already scheduled by collections.create/update
  // (schedulePostWrite). A second invalidateCollection here double-bumps the
  // epoch and starts an L2 tag scan on the same tick as the next concurrent
  // create — that is the HTTP write cliff.
  //
  // RFC 7240 `Prefer: return=minimal`: this lane is the hot path for warm sessions, so the
  // ack belongs here too — the default body is the whole written document, which a caller
  // that only needs "it worked" discards (the competitive update lane measured ~3.5 KB of
  // representation per write). The write above already skipped its read-back, so all that
  // is left is the envelope. Same read on the dispatcher side (`handlers/collections.ts`),
  // so both paths behave identically.
  const precompiledHeaders = getWriteHeaderTemplate(
    url.protocol === "https:",
    request.headers.get("origin"),
    false,
  );
  if (minimal) {
    const isPost = request.method === "POST";
    const res = minimalWriteAck(
      event,
      result,
      isPost ? 201 : 200,
      isPost ? undefined : entryId,
      precompiledHeaders,
    );
    return finishWarmWrite(event, res, marks, srvT0, t0, true);
  }

  const resultObj = result as
    | { success?: boolean; meta?: unknown; data?: unknown }
    | null
    | undefined;
  if (resultObj?.success !== false && resultObj?.meta === undefined) {
    const resData = resultObj?.data !== undefined ? resultObj.data : result;
    const res = fastSuccessResponse(
      event,
      JSON.stringify(resData),
      resData,
      request.method === "POST" ? 201 : 200,
      precompiledHeaders,
    );
    return finishWarmWrite(event, res, marks, srvT0, t0, true);
  }

  const res = successResponse(
    event,
    result,
    request.method === "POST" ? 201 : 200,
    precompiledHeaders,
  );
  return finishWarmWrite(event, res, marks, srvT0, t0, true);
}

/**
 * Serve a warm-session write from an already-resolved session context.
 *
 * `turbo` is passed in so the transport lane and the SvelteKit pipeline observe
 * the same session decision — no TTL race between the pre-check and the write.
 * This NEVER falls through: once a caller has committed to serving, every path
 * returns a `Response`. That guarantee is what lets the raw fast lane read the
 * request body safely (a body can only be consumed once a response is certain).
 */
export async function serveWarmCollectionWrite(
  event: RequestEvent,
  turbo: NonNullable<ReturnType<typeof getTurboAuthContext>>,
  prechecked?: {
    mfaVerified?: boolean;
    authVerified?: boolean;
    resolvedTenant?: DatabaseId | null;
  },
): Promise<Response> {
  const start = performance.now();
  let statusCode = 500;
  let executionError: unknown;
  try {
    // Seed user on locals early so resolveAdaptiveUserTier avoids cookie peeking
    event.locals.user = turbo.user;
    event.locals.isAdmin = turbo.isAdmin;
    event.locals.sessionAmr = turbo.amr;
    event.locals.mfaVerifiedAt = turbo.mfaVerifiedAt;
    // 🚀 LANE-LEAN RATE LIMIT: consume the in-memory bucket synchronously and
    // let the Redis ledger receive the spend after the response (measured
    // ~0.6 ms per warm mutation with Redis up — the in-memory bucket already
    // enforces the same limit, and a second process still sees the spend).
    // Only this lane opts in; GraphQL writes and the full pipeline keep the
    // awaited Redis enforcement.
    (event.locals as { __rateLimitAsyncRemote?: boolean }).__rateLimitAsyncRemote = true;
    const res = await handleRateLimit({
      event,
      resolve: async () => {
        const executeWrite = async (): Promise<Response> => {
          const written = await executeWarmCollectionWrite(event, turbo, prechecked);
          // Unreachable while `turbo` is supplied and the adapter exists, but the
          // body may already be consumed here, so answer rather than fall through.
          if (written) return written;
          const errRes = handleApiError(
            new AppError("Write lane unavailable", 503, "WRITE_LANE_UNAVAILABLE"),
            event,
          );
          errRes.headers.set("x-svelty-lane", RequestLane.API_WRITE);
          return errRes;
        };

        if (event.request.method === "POST" && readIdempotencyKey(event.request)) {
          const body = await readAndCacheSafeIdempotentBody(event);
          const tenantId = ((event.locals as { tenantId?: DatabaseId }).tenantId ??
            null) as DatabaseId;
          const idempotentRes = await runIdempotentPost(
            event,
            tenantId,
            turbo.user,
            body,
            executeWrite,
          );
          if (idempotentRes.headers.get("x-idempotency-replayed") === "true") {
            idempotentRes.headers.set("x-svelty-lane", RequestLane.API_WRITE);
            applyAllSecurityHeaders(
              idempotentRes.headers,
              event.url.protocol === "https:",
              event.request.headers.get("origin"),
              event.url.pathname,
            );
          }
          return idempotentRes;
        }

        return executeWrite();
      },
    });
    statusCode = res.status;
    return res;
  } catch (err) {
    executionError = err;
    if (event.url.pathname.startsWith("/api/")) {
      const errRes = handleApiError(err, event);
      errRes.headers.set("x-svelty-lane", RequestLane.API_WRITE);
      statusCode = errRes.status;
      return errRes;
    }
    throw err;
  } finally {
    const durationMs = (performance.now() - start).toFixed(1);
    recordAuditEntry(event, statusCode, durationMs, executionError);
  }
}

/**
 * Warm-session collection create/update. Returns `resolve(event)` when the
 * request must use the full API_WRITE sequence (cold session, bulk, increment, …).
 *
 * Before the state gate / session pre-checks, `resolve` runs with the request
 * body UNREAD — so a caller that re-dispatches unserved requests to the full
 * pipeline (the raw fast lane) never has to replay a consumed body.
 */
export const tryGraphqlWriteLane: Handle = async ({ event, resolve }) => {
  if (!isGraphqlWriteLanePath(event) || !dbAdapter || !isLaneServingAllowed()) {
    return resolve(event);
  }
  const turbo = resolveWarmWriteSession(event);
  if (!turbo) return resolve(event);
  // Non-admins keep the full authorization pipeline; MFA-mandating roles must
  // step up there rather than being served warm here. Body stays unread.
  if (
    turbo.mfaPolicyKnown !== true ||
    !validateSessionMfaRequirement(turbo.user, turbo.roles, turbo.amr)
  ) {
    return resolve(event);
  }
  if (!turbo.isAdmin) {
    return resolve(event);
  }
  const resolvedTenant = resolveRequestTenant(
    event.request,
    turbo.tenantId ?? (turbo.user?.tenantId as DatabaseId | undefined) ?? null,
  );
  if (!resolvedTenant && isMultiTenantEnabled()) {
    return resolve(event);
  }
  const start = performance.now();
  const stamp = STAMP_SRV_DUR || STAMP_WRITE_SPLIT;
  const srvT0 = stamp ? start : 0;
  const marks = STAMP_WRITE_SPLIT ? new Map<string, number>() : null;
  let statusCode = 500;
  let executionError: unknown = null;
  try {
    event.locals.user = turbo.user;
    event.locals.isAdmin = turbo.isAdmin;
    event.locals.sessionAmr = turbo.amr;
    event.locals.mfaVerifiedAt = turbo.mfaVerifiedAt;
    (event.locals as { __rateLimitAsyncRemote?: boolean }).__rateLimitAsyncRemote = true;
    const res = await handleRateLimit({
      event,
      resolve: async () => {
        const tSec = STAMP_WRITE_SPLIT ? performance.now() : 0;
        const mutP = openWarmMutation(event, turbo, { mfaVerified: true, resolvedTenant });
        if (mutP) await mutP;
        marks?.set("security", performance.now() - tSec);
        const gqlBody = await readWarmGraphqlBody(event);
        assertWarmJsonPayloadSafe(
          event.locals as unknown as JsonPayloadThreatCache,
          gqlBody.parsedBody,
          gqlBody.bodyText,
        );
        const post = cachedGraphqlPost ?? (await loadGraphqlPost());
        (
          event.locals as { __graphqlSecurityHeaders?: Record<string, string> }
        ).__graphqlSecurityHeaders = getWriteHeaderTemplate(
          event.url.protocol === "https:",
          event.request.headers.get("origin"),
          true,
        );
        const res = await post(event);
        return finishWarmWrite(event, res, marks, srvT0, srvT0);
      },
    });
    statusCode = res.status;
    return res;
  } catch (err) {
    executionError = err;
    if (event.url.pathname.startsWith("/api/")) {
      const errRes = handleApiError(err, event);
      errRes.headers.set("x-svelty-lane", RequestLane.API_WRITE);
      statusCode = errRes.status;
      return errRes;
    }
    throw err;
  } finally {
    if (!(event.locals as { __graphqlIsRead?: boolean }).__graphqlIsRead) {
      const durationMs = (performance.now() - start).toFixed(1);
      recordAuditEntry(event, statusCode, durationMs, executionError);
    }
  }
};

export const tryCollectionWriteLane: Handle = async ({ event, resolve }) => {
  // 🛡️ Operational-state gate: the write lane never runs `handle-system-state`,
  // so a MAINTENANCE/RECOVERY/FAILED instance must not accept mutations here.
  if (!dbAdapter || !isLaneServingAllowed()) return resolve(event);
  // Pure parse first: a path the lane cannot serve falls through without
  // mutating `locals` or reading cookies (the body stays unread).
  const target = parseCollectionWriteLaneTarget(event.request.method, event.url.pathname);
  if (!target) return resolve(event);
  const turbo = resolveWarmWriteSession(event);
  if (!turbo) return resolve(event);
  // A role that mandates MFA but whose session never completed it must fall
  // through (body still unread) so the full pipeline can enforce step-up.
  if (
    turbo.mfaPolicyKnown !== true ||
    !validateSessionMfaRequirement(turbo.user, turbo.roles, turbo.amr)
  ) {
    return resolve(event);
  }
  const kind = target.kind;
  // Batch, bulk, increment, and status are valid for non-admins who hold
  // collections:write. Leave those on the full pipeline. The body is unread.
  if (kind === "extended" && !turbo.isAdmin) {
    return resolve(event);
  }
  // 🚪 SIMPLE-WRITE ADMISSION (mirrors the read lane's rule): a warm session
  // admits when the caller is an admin OR carries a fresh `collections:write`
  // bit — an author with a warm session creates/updates at the same speed as
  // an admin instead of hitting the hard 403 inside the lane. Everyone else
  // (or a stale bitset) falls through to the full pipeline while the body is
  // still unread: the endpoint permission map authorizes there and the field
  // guard inside prepareWritePayload still enforces per-field write rules.
  if (kind === "simple" && !isSimpleWriteLaneAuthorized(turbo)) {
    return resolve(event);
  }
  const resolvedWriteTenant = resolveRequestTenant(
    event.request,
    turbo.tenantId ?? (turbo.user?.tenantId as DatabaseId | undefined) ?? null,
  );
  if (!resolvedWriteTenant && isMultiTenantEnabled()) {
    return resolve(event);
  }
  // Every decline gate passed — cache the parsed target so the execute path
  // (and later callers) reuse it instead of parsing again.
  cacheWriteLaneTarget(event, target);
  return serveWarmCollectionWrite(event, turbo, {
    mfaVerified: true,
    authVerified: true,
    resolvedTenant: resolvedWriteTenant,
  });
};
