/**
 * @file src/hooks/handle-collection-read-lane.ts
 * @description Warm-session GET /api/collections list or :entryId — turbo HIT or one LocalCMS read.
 *
 * A turbo miss used to `resolve()` through ~9 async hooks + SvelteKit routing
 * before the same `crud.findById` / `find` the write lane already reaches directly.
 * After turbo-auth is warm this lane serves L1 or LocalCMS and skips the rest.
 * After a write, list turbo bodies of the collection are evicted, so the next
 * GET is a true miss that rebuilds from the database (read-after-write
 * consistency; serving the superseded bytes left lists stale for the TTL).
 * Fresh bytes also come from `?refresh=true` or TTL expiry.
 *
 * ### Features:
 * - GET/HEAD `/api/collections/:collection` (list) or `/:collection/:entryId`
 * - Warm turbo-auth session, or a pure anonymous published read admitted only
 *   when the request is wire-admissible and tenant-scoped from `locals` (never a
 *   client `?tenantId`). Cold/credentialed requests fall through unchanged.
 * - Anonymous cache entries use the dispatcher write key (`anon:…`) so the
 *   bodies the dispatcher/predictive stash already wrote are readable here.
 * - Anonymous responses carry a public, CDN-shareable `Cache-Control`; any
 *   credentialed caller keeps `private, must-revalidate`.
 * - Runs the same path/query/header threat scan as `handleSecurity` before
 *   any cache or database read. Heap shedding and the Redis WAF limiter stay
 *   on the full hook.
 * - Non-admins whose schema declares a field guard fall through; the SDK
 *   redacts that response. Admins and unguarded schemas stay on this lane.
 * - Stashes turbo L1 on first set (point-reads use a dedicated FIFO)
 * - Lists evicted on write; single-flight only on true miss
 * - Trims the point-read payload through the shared `trimPointReadEnvelope`
 *   helper (byte-identity with the `handleCollectionEntry` dispatcher fallback)
 * - Projects ORM list-fallback rows to the wire list's canonical field set
 *   (`projectListRow`) — one row shape per request, before the shared trim
 * - Labels every owned response: `X-Cache: TURBO-HIT` on hit, `MISS`/`BYPASS`
 *   on the rebuild, so lane attribution is never ambiguous
 */

import type { RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { AppError, handleApiError } from "@utils/error-handling";
import { wafGuard } from "./handle-waf-guard";
import { isAiOrScannerBot } from "@src/services/security/threat-scan";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import { validateSessionMfaRequirement } from "@src/databases/auth/permissions";
import { isSurfaceStepUp } from "@src/databases/auth/session-user";
import { securityStore } from "@src/services/security/state-store";
import { getClientIp } from "@utils/hook-utils";
import {
  hasPermissionBitmask,
  isPermissionBitsetStale,
} from "@src/databases/auth/permission-bitmask";
import {
  getAllowedFieldSet,
  hasGuardedFields,
} from "@src/services/security/field-permission-service";
import { getAccessRuleConfig } from "@src/services/security/access-rule-service";
import { getTurboAuthContext } from "@src/databases/auth/turbo-auth-cache";
import { serveTurboCacheEntry } from "./handle-turbo-get";
import { parseCacheControlStalePolicy } from "@src/services/cache/stale-window";
import {
  STASH_MAX_BYTES,
  STASH_MIN_BYTES,
  scheduleTurboVariantStash,
} from "./response-compression-stash";
import {
  compressAsync,
  compressSync,
  hasNativeCompression,
  negotiateEncoding,
  SYNC_MAX_SIZE,
} from "./handle-compression";
import { isLaneServingAllowed } from "./lane-state-gate";
import { resolveRequestTenant } from "./request-tenant";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { applyAdapterTenantContext } from "@src/databases/tenant-adapter";

import {
  responseCache,
  buildUserResponseCacheKey,
  generateContentEtag,
  collectionResponseCacheTags,
  COLLECTION_ACTION_SEGMENTS,
} from "@src/services/cache/response-cache";
import { contentStore } from "@src/stores/content-registry.svelte";
import type { DatabaseId, Schema } from "@src/content/types";
import {
  parseCollectionQueryParams,
  DEFAULT_EMPTY_COLLECTION_QUERY_PARAMS,
  MAX_PAGE_SIZE,
  type CollectionQueryParams,
} from "@utils/api-params";
import { trimPointReadEnvelope, trimListEnvelope } from "@utils/point-read-payload";
import { defaultListSortOption } from "@src/databases/core/page-utils";
import { projectListRow } from "@src/databases/core/sql-wire-stream";
import { versionTokenString } from "@utils/optimistic-lock";
import { resolvePublicationFilter } from "@utils/security/publication-policy";
import { serializeSuccessEnvelope, STATIC_ENVELOPES } from "@utils/fast-json";
import { SingleflightGroup } from "@utils/singleflight";
import { applyAnonymousPublicReadPolicy } from "@src/services/cache/collection-read-cache-policy";

/**
 * Canonical tenant for content reads.
 *
 * Content rows are stored under `"global"` (SQL) or `null` (Mongo) when tenancy
 * is off, while the adapters treat a **literal** `tenantId: null` as an
 * `IS NULL` / `tenantId = null` filter (correct for auth/settings rows). A
 * missing tenant means "unscoped", which is the scope that matches content rows
 * on both families — passing `"global"` still added a Mongo `tenantId` filter
 * and missed rows written with `null`.
 */
function contentTenant(tenantId: unknown): DatabaseId | undefined {
  return ((tenantId as string | null | undefined) || undefined) as DatabaseId | undefined;
}

/**
 * The publication state the caller actually asked for.
 *
 * The wire admission predicate lets a list carry `filter={"status":"published"}`
 * (the compiled projection can honour it), but the clamp used to read only the
 * `status=` query param. For a privileged caller that resolved to "all", so an
 * admitted filtered list was served from an UNFILTERED wire query — drafts
 * included — and no publication predicate existed for the planner to index.
 * Read the same status from the parsed filter so admission and execution agree.
 */
function requestedPublication(
  event: RequestEvent,
  filter?: Record<string, unknown>,
): string | null {
  const fromQuery = event.url.searchParams.get("status");
  const fromFilter = filter?.status;
  const raw = fromQuery || (typeof fromFilter === "string" ? fromFilter : null);
  if (!raw) return null;
  // The admission predicate accepts both published spellings; the policy's
  // canonical input is "published". Without this, an admin filtering
  // `{"status":"publish"}` resolved to "all" and got an unfiltered wire body.
  return raw === "publish" ? "published" : raw;
}

/**
 * Precomputed constant null-envelope payload, ETag, and UTF-8 buffer for
 * definitive `findMissing` point-read misses — avoids re-hashing the constant
 * JSON string and re-encoding it to UTF-8 on every negative lookup.
 */
const STATIC_NULL_BODY = STATIC_ENVELOPES.SUCCESS_NULL;
const STATIC_NULL_ETAG = generateContentEtag(STATIC_NULL_BODY);
const STATIC_NULL_BUFFER = Buffer.from(STATIC_NULL_BODY, "utf8");
const STATIC_NULL_BYTE_LENGTH = STATIC_NULL_BUFFER.byteLength;

interface CoalescedCollectionRead {
  body: string;
  etag: string;
  buffer?: Buffer | Uint8Array;
  byteLength?: number;
  /** Leader of a miss. Waiters omit this and are served as turbo hits. */
  miss?: boolean;
  response?: Response;
  /** Negotiated variant the leader already computed (also seeded into the cache). */
  compressed?: Record<string, Uint8Array>;
}

const collectionReadSingleflight = new SingleflightGroup<CoalescedCollectionRead | null>();

/**
 * Stateless SDK bridge — one instance per process. `LocalCMS.getLocals()`
 * allocates a fresh facade per request (a lazy facade now — one object plus
 * five CRUD closures, namespaces resolved on read); the lane only ever reads
 * `collections.findById`/`find` with explicit user/tenant options, so a cached
 * instance serves identical results without the per-request allocation on the
 * hot miss path.
 */
let laneCms: LocalCMS | null = null;
function getLaneCms(): LocalCMS | null {
  if (!dbAdapter) return null;
  if (!laneCms) laneCms = new LocalCMS(dbAdapter);
  return laneCms;
}

/**
 * FLAC exemption for the lane (fail closed).
 *
 * The lane emits its own `Response` and therefore never runs
 * `handleTokenResolution`, which is where the read path applies
 * `applyFieldPermissionsToBody`. The lane may serve a caller only when their
 * field view is provably the stored one:
 *
 * 1. no `FIELD_PERMISSIONS` policy for this collection + role, and
 * 2. the compiled schema declares no guarded field (`readRoles`, `writeRoles`,
 *    `requiredAuth`, hidden, or `permissions.visibility: "private"`).
 *
 * Both are cached lookups (policy config TTL + `WeakMap` on the field array), so
 * the check costs nothing measurable on the hot path. Anything else falls
 * through to the pipeline, which redacts.
 */
function isLaneFlacExempt(
  collectionId: string,
  tenantId: string | null,
  role: string | undefined,
): boolean {
  try {
    if (getAllowedFieldSet(collectionId, role)) return false;
    const wireMeta = getCollectionWireMeta(collectionId, tenantId);
    if (wireMeta) {
      return !wireMeta.hasGuardedFields;
    }
    const schema = contentStore.getCollection(collectionId, tenantId as string) as
      | { fields?: unknown[]; _hasGuardedFields?: boolean }
      | undefined;
    if (schema?._hasGuardedFields !== undefined) return !schema._hasGuardedFields;
    const fields = schema?.fields;
    return !Array.isArray(fields) || !hasGuardedFields(fields as never);
  } catch {
    // Fail closed: any doubt about the field policy sends the request to the
    // pipeline, which owns redaction.
    return false;
  }
}

/**
 * `pathname.split("/").filter(Boolean)` as a single-pass compaction — identical
 * segments, one array allocation instead of two. The lane runs this on every
 * request, so the extra `filter` array was pure garbage on the hot path.
 */
function splitPathSegments(pathname: string): string[] {
  const raw = pathname.split("/");
  let n = 0;
  for (let i = 0; i < raw.length; i++) {
    const segment = raw[i];
    if (segment) raw[n++] = segment;
  }
  raw.length = n;
  return raw;
}

export interface ReadLaneTarget {
  collectionId: string;
  entryId: string | null;
}

function resolveReadLaneTarget(event: RequestEvent): ReadLaneTarget | null {
  const method = event.request.method;
  const pathname = event.url.pathname;
  const rawSearch = event.url.search || "";
  const locals = event.locals as
    | {
        __readTarget?: ReadLaneTarget | null;
        __readTargetMethod?: string;
        __readTargetPath?: string;
        __readTargetSearch?: string;
      }
    | undefined;
  if (
    locals &&
    locals.__readTarget !== undefined &&
    locals.__readTargetMethod === method &&
    locals.__readTargetPath === pathname &&
    locals.__readTargetSearch === rawSearch
  ) {
    return locals.__readTarget;
  }

  const remember = (val: ReadLaneTarget | null): ReadLaneTarget | null => {
    if (locals) {
      locals.__readTarget = val;
      locals.__readTargetMethod = method;
      locals.__readTargetPath = pathname;
      locals.__readTargetSearch = rawSearch;
    }
    return val;
  };

  if (method !== "GET" && method !== "HEAD") {
    return remember(null);
  }
  if (!pathname.startsWith("/api/collections/")) {
    return remember(null);
  }

  // Fast string slicing instead of splitPathSegments (zero array allocation)
  const slash = pathname.indexOf("/", 17);
  if (slash === -1 || slash === pathname.length - 1) {
    const end = slash === -1 ? undefined : slash;
    const collectionId = pathname.slice(17, end);
    if (!collectionId || COLLECTION_ACTION_SEGMENTS.has(collectionId)) {
      return remember(null);
    }
    if (
      rawSearch.length > 1 &&
      (rawSearch.includes("export") || rawSearch.includes("stream=true"))
    ) {
      const search = event.url.searchParams;
      if (search.has("export") || search.get("stream") === "true") {
        return remember(null);
      }
    }
    return remember({ collectionId, entryId: null });
  }

  const collectionId = pathname.slice(17, slash);
  if (!collectionId || COLLECTION_ACTION_SEGMENTS.has(collectionId)) {
    return remember(null);
  }

  const nextSlash = pathname.indexOf("/", slash + 1);
  if (nextSlash !== -1 && nextSlash !== pathname.length - 1) {
    return remember(null);
  }
  const end = nextSlash === -1 ? undefined : nextSlash;
  const entryId = pathname.slice(slash + 1, end);
  if (
    !entryId ||
    COLLECTION_ACTION_SEGMENTS.has(entryId) ||
    entryId === "revisions" ||
    entryId === "export"
  ) {
    return remember(null);
  }
  return remember({ collectionId, entryId });
}

/**
 * Cache-key namespace for HTTP collection list bodies.
 *
 * `attachCollection: false` is what the lane asks the SDK for, so its rows carry
 * no `_collection`; every other writer (dispatcher fallback, predictive turbo
 * stash) produces the per-row shape. Keeping the flag in the key means a body
 * built for one shape is never served to a reader of the other.
 */
export function collectionListLaneCacheKey(requestKey: string): string {
  return `${requestKey}#no-collection`;
}

/** True for GET/HEAD of a collection list or single entry. */
export function isSimpleCollectionRead(event: RequestEvent): boolean {
  const target = resolveReadLaneTarget(event);
  if (!target) return false;
  const requestedLocale = event.url.searchParams.get("locale")?.trim().toLowerCase();
  if (!requestedLocale) return true;
  // Locale-selected reads only travel through the wire/ORM lane when the
  // requested locale is the collection's compiled default. A non-default
  // locale needs the dispatcher handler, which forwards `?locale=` to the SDK
  // language mapping; wire/ORM rows here stay default-language only.
  const meta = getCollectionWireMeta(
    target.collectionId,
    (event.locals.tenantId as string | undefined) ?? null,
  );
  const compiledDefault = (meta?.defaultLocale || "en").trim().toLowerCase();
  return requestedLocale === compiledDefault;
}

/**
 * Canonical default order for an unsorted collection list read.
 *
 * Derived from `defaultListSortOption()` (`updatedAt DESC, _id DESC`): the order
 * every adapter provisions an index for, and the order the SDK's `find()`
 * applies when a caller omits `sort`. Reading it from the one definition keeps
 * the wire lane from drifting if that default ever changes.
 *
 * The wire list builder must be handed that primary key explicitly. Left to its
 * own default it orders by `_id DESC`, so the same URL returned `updatedAt`
 * order through the ORM fallback and `_id` order through the wire lane — two
 * orders for one request, which made offset paging repeat and skip rows.
 */
export function resolveCollectionListSort(
  sortField: string | undefined,
  sortDirection: "asc" | "desc" | undefined,
): { sortField: string; sortDirection: "asc" | "desc" } {
  if (sortField) {
    return { sortField, sortDirection: sortDirection === "asc" ? "asc" : "desc" };
  }
  const [primary] = defaultListSortOption();
  return { sortField: primary[0], sortDirection: primary[1] };
}

export interface CollectionWireMeta {
  collectionId: string;
  /** Compiled default locale for this collection or tenant (e.g. "en", "de") */
  defaultLocale?: string;
  /** Set of field names in the compiled published projection */
  publishedFields: Set<string>;
  /** True if schema defines lifecycle hooks that alter document read state */
  hasAfterReadHooks: boolean;
  /** True if schema contains guarded fields subject to FLAC */
  hasGuardedFields: boolean;
  /** True if schema defines encrypted fields that require domain-plane decryption */
  hasEncryptedFields: boolean;
  /** True if schema defines row-level ownership filtering */
  hasOwnership: boolean;
  /** Compiled default sort field & direction (e.g. "createdAt:desc") */
  defaultSort?: string;
  /** Compiled default limit (e.g. 25) */
  defaultLimit?: number;
  /** Pre-serialized collection meta JSON string for zero-allocation wire streaming */
  preSerializedMeta?: string;
}

let wireMetaVersion = -1;
const wireMetaMap = new Map<string, CollectionWireMeta | null>();

/**
 * Fast-path wire metadata lookup keyed by `${tenantId}:${collectionId}`.
 * Invalidated automatically when `contentStore.contentVersion` increments.
 */
function getCollectionWireMeta(
  collectionId: string,
  tenantId: string | null,
): CollectionWireMeta | null {
  if (wireMetaVersion !== contentStore.contentVersion) {
    wireMetaMap.clear();
    wireMetaVersion = contentStore.contentVersion;
  }
  const key = `${tenantId ?? "global"}:${collectionId}`;
  const existing = wireMetaMap.get(key);
  if (existing !== undefined) return existing;

  const schema = contentStore.getCollection(collectionId, tenantId as string);
  if (!schema) {
    wireMetaMap.set(key, null);
    return null;
  }
  const meta = computeCollectionWireMeta(schema);
  wireMetaMap.set(key, meta);
  return meta;
}

/**
 * Computes Wire Plane compilation metadata from a loaded collection Schema.
 * Fails closed (`null`) if schema is missing or invalid.
 */
export function computeCollectionWireMeta(
  schema: Schema | undefined | null,
  tenantDefaultLocale: string = "en",
): CollectionWireMeta | null {
  if (!schema) return null;

  const collectionId = String(schema._id || schema.name || "");
  if (!collectionId) return null;

  // Compute mutating afterRead / afterFind hooks presence from schema definition
  const rawHooks = schema.hooks as Record<string, unknown> | undefined;
  const hasAfterReadHooks = Boolean(
    rawHooks?.afterRead ||
    rawHooks?.afterFind ||
    (schema as { afterRead?: unknown }).afterRead ||
    (schema as { afterFind?: unknown }).afterFind,
  );

  const hasGuarded =
    (schema as { _hasGuardedFields?: boolean })._hasGuardedFields ??
    (Array.isArray(schema.fields) ? hasGuardedFields(schema.fields as never) : false);

  const hasEncryptedFields = Boolean(
    (schema as { _hasEncryptedFields?: boolean })._hasEncryptedFields ??
    (Array.isArray(schema.fields) &&
      schema.fields.some((f) => (f as { encrypted?: boolean })?.encrypted === true)),
  );

  const ownership = (schema as { ownership?: { field?: unknown } }).ownership;
  const hasOwnership = Boolean(
    ownership &&
    typeof ownership === "object" &&
    typeof ownership.field === "string" &&
    ownership.field,
  );

  // Compile published fields from schema definition
  const publishedFields = new Set<string>(["_id", "createdAt", "updatedAt", "status"]);

  if (Array.isArray(schema.fields)) {
    for (const f of schema.fields as Array<{
      db_fieldName?: string;
      name?: string;
      permissions?: { visibility?: string };
    }>) {
      const fieldName = f.db_fieldName || f.name;
      // Editor-visible projection only: fields marked `visibility: "private"` are
      // excluded. This set feeds the `fields=` equality admission below; FLAC
      // redaction itself is enforced by the lane's `isLaneFlacExempt` gate
      // (readRoles / requiredAuth / hidden decline the lane entirely).
      if (fieldName && f.permissions?.visibility !== "private") {
        publishedFields.add(fieldName);
      }
    }
  }

  // Derive default locale from schema translations or tenant setting
  let defaultLocale = tenantDefaultLocale;
  if (Array.isArray(schema.translations)) {
    const defTrans = schema.translations.find((t) => t.isDefault);
    if (defTrans?.languageTag) defaultLocale = defTrans.languageTag;
  }

  // Derive defaultSort from schema definition if declared
  const rawSort =
    (schema as unknown as { defaultSort?: string })?.defaultSort ||
    (schema as unknown as { sort?: string })?.sort;
  const defaultSort = rawSort ? (normalizeSortParam(rawSort) ?? undefined) : undefined;

  const metaObj = (schema as unknown as { _collectionMeta?: unknown })._collectionMeta || {
    id: schema._id,
    name: schema.name,
    label: schema.label,
  };
  const preSerializedMeta = JSON.stringify(metaObj);

  return {
    collectionId,
    defaultLocale,
    publishedFields,
    hasAfterReadHooks,
    hasGuardedFields: hasGuarded,
    hasEncryptedFields,
    hasOwnership,
    defaultSort,
    // `defaultLimit` mirrors the schema's defaultLimit or the query parser's fallback (50).
    defaultLimit: (schema as unknown as { defaultLimit?: number })?.defaultLimit ?? 50,
    preSerializedMeta,
  };
}

/**
 * Query parameters the Wire Plane admission rules reason about. A parameter outside
 * this set (plus the `filter[...]` / `filter.` prefixes, checked separately) fails the
 * predicate: the compiled wire body cannot honour what admission did not validate, so
 * the request must divert to the Domain Plane instead of being served while a
 * parameter is silently ignored.
 */
const WIRE_KNOWN_PARAMS = new Set([
  "fields",
  "locale",
  "status",
  "preview",
  "draft",
  "populate",
  "filter",
  "where",
  "sort",
  "limit",
  "page",
]);

/**
 * Normalizes the two spellings of an order into one comparable form:
 * `-field` → `field:desc`, `field:asc`/`field:desc` unchanged, `field` → `field:asc`.
 * The predicate compares a request's `sort=` against the collection's compiled default
 * through this, so `sort=-createdAt` and `sort=createdAt:desc` are the same request.
 */
function normalizeSortParam(raw: string | null): string | null {
  if (!raw) return null;
  const value = raw.trim().replace(/^\+/, "");
  if (!value) return null;
  if (value.startsWith("-")) return `${value.slice(1)}:desc`;
  const [field, direction] = value.split(":");
  if (field && direction) return `${field}:${direction.toLowerCase()}`;
  return `${value}:asc`;
}

/**
 * Strict Wire Plane Admission Predicate:
 * Evaluates whether a read request qualifies for the high-speed Wire Plane
 * (bypassing V8 entity hydration and streaming pre-compiled SQL projections).
 *
 * Admissible only when all hold:
 * 1. Published status: Target document/list must be published (no draft=true / preview=true / status=review).
 *    Cookies (`preview_mode`) and caller authorization are clamped via `resolvePublicationFilter`.
 * 2. Public / Full Projection Equivalence: Unauthenticated public request, or client requesting exactly
 *    the compiled published projection (`fields` parameter matches compiled projection).
 * 3. No dynamic expansions: No `populate` query param.
 * 4. Locale alignment: Either no locale parameter or locale strictly equals the collection's compiled default.
 * 5. No mutating collection hooks: The target collection defines no `afterRead`/`afterFind` hooks.
 * 6. Point vs List Predicate: Point-reads reject custom filters; list-reads reject custom filters and admit
 *    the compiled default sort or an explicit sort on an identifier-safe column (the wire builder validates
 *    the column and falls back to the ORM path when it does not exist), plus a bounded limit/page.
 *
 * Fail Closed: If `collectionMeta` is omitted or null, returns `false` (Domain Plane default).
 */
export function isWirePlaneAdmissible(
  event: RequestEvent,
  collectionMeta?: CollectionWireMeta | null,
): boolean {
  // Fail closed: Missing collection metadata defaults strictly to Domain Plane
  if (!collectionMeta) return false;
  if (
    collectionMeta.hasAfterReadHooks ||
    collectionMeta.hasEncryptedFields ||
    (!event.locals?.isAdmin &&
      (collectionMeta.hasOwnership ||
        getAccessRuleConfig()?.[collectionMeta.collectionId] !== undefined))
  ) {
    return false;
  }

  if (!isSimpleCollectionRead(event)) return false;

  const target = (event.locals as { __readTarget?: ReadLaneTarget | null } | undefined)
    ?.__readTarget;
  const isPoint = target
    ? target.entryId != null
    : splitPathSegments(event.url.pathname).length === 4;
  const isList = !isPoint;

  // Fast path for simple point or list reads with no query parameters (skips URLSearchParams allocation)
  if (!event.url.search || event.url.search === "") {
    if (collectionMeta.hasAfterReadHooks) return false;
    const cookieHeader = event.request.headers.get("cookie");
    if (cookieHeader !== null) {
      if (
        cookieHeader.includes("preview") &&
        (event.cookies.get("preview") === "true" ||
          event.cookies.get("preview_mode") === "true" ||
          event.cookies.get("svelty_preview") === "true")
      ) {
        return false;
      }
    } else if (
      event.cookies &&
      (event.cookies.get("preview") === "true" ||
        event.cookies.get("preview_mode") === "true" ||
        event.cookies.get("svelty_preview") === "true")
    ) {
      return false;
    }
    return true;
  }

  const search = event.url.searchParams;

  // 1. Published status only: query flags
  if (
    search.get("draft") === "true" ||
    search.get("status") === "draft" ||
    search.get("status") === "review" ||
    search.has("preview") ||
    search.get("preview") === "true"
  ) {
    return false;
  }

  // 1b. Published status only: preview cookies
  if (
    event.cookies.get("preview") === "true" ||
    event.cookies.get("preview_mode") === "true" ||
    event.cookies.get("svelty_preview") === "true"
  ) {
    return false;
  }

  // 1c. Publication clamp check:
  // If the client explicitly requested a status, verify that it resolves strictly to "published".
  // Note: Privileged users (admins) default to resolvePublicationFilter="all" when no status param is set,
  // but for wire point reads of published documents where draft/preview query/cookies are absent (checked in 1 & 1b),
  // serving the compiled published projection is safe and intended.
  if (search.has("status")) {
    const effectivePubFilter = resolvePublicationFilter(event.locals, search.get("status"));
    if (effectivePubFilter !== "published") {
      return false;
    }
  }

  // 2. Dynamic expansions forbidden
  if (search.has("populate")) {
    return false;
  }

  // 3. Locale alignment: Admit only no locale or collection compiled default locale
  if (search.has("locale")) {
    const requestedLocale = search.get("locale")?.trim().toLowerCase();
    const compiledDefault = (collectionMeta.defaultLocale || "en").trim().toLowerCase();
    if (requestedLocale !== compiledDefault) {
      return false;
    }
  }

  // 4. No mutating collection hooks
  if (collectionMeta.hasAfterReadHooks) {
    return false;
  }

  // 5. Projection equality check:
  // If `fields` param is provided:
  if (search.has("fields")) {
    // Single-pass trim + compact: the same values as the previous
    // `.split(",").map(trim).filter(Boolean)` chain, one array instead of three.
    const requested = search.get("fields")!.split(",");
    let n = 0;
    for (const field of requested) {
      const trimmed = field.trim();
      if (trimmed) requested[n++] = trimmed;
    }
    requested.length = n;

    if (requested.length === 0) return false;

    // Point reads without custom projected stream require publishedFields equality
    if (!isList && requested.length !== collectionMeta.publishedFields.size) {
      return false;
    }

    // Every requested field must exist in publishedFields (fail closed on private / unknown fields)
    for (const f of requested) {
      if (!collectionMeta.publishedFields.has(f)) {
        return false;
      }
    }
  }

  // 6. Single-pass filter and unknown parameter evaluation:
  // Complex filter / where queries divert to Domain Plane, and any parameter
  // the compiled wire projection cannot honour fails closed.
  for (const key of search.keys()) {
    if (key.startsWith("filter[") || key.startsWith("filter.") || key === "where") {
      return false;
    }
    if (key === "filter") {
      const filterVal = search.get("filter");
      if (!filterVal) continue;
      // Fast path: literal published status filter check without JSON.parse or Object.keys allocation
      if (
        filterVal === '{"status":"published"}' ||
        filterVal === '{"status":"publish"}' ||
        filterVal === '{"status": "published"}' ||
        filterVal === '{"status": "publish"}'
      ) {
        continue;
      }
      try {
        const parsed = JSON.parse(filterVal);
        let count = 0;
        let isStatusMatch = false;
        for (const k in parsed) {
          count++;
          if (count > 1) return false;
          if (k === "status" && (parsed.status === "published" || parsed.status === "publish")) {
            isStatusMatch = true;
          }
        }
        if (isStatusMatch && count === 1) {
          continue;
        }
        return false;
      } catch {
        return false;
      }
    }
    if (!WIRE_KNOWN_PARAMS.has(key)) {
      return false;
    }
  }

  // 7. Point vs List reading constraints:
  if (isList) {
    // List wire admits:
    // (a) No sort, or a sort matching the compiled defaultSort, and
    // (b) an explicit sort on an identifier-safe column. Branch (b) used to fail
    // closed "until Cell 3 dynamic list SQL is compiled" — that SQL exists now:
    // findListWireStream validates the column against the table, builds
    // `ORDER BY "<col>" ASC|DESC` plus a `"_id"` tiebreak for stable paging, and
    // declines to the ORM path when the column is unknown. So an invalid sort
    // costs a fallback (the previous behaviour), never a different result.
    if (search.has("sort")) {
      const requestedSort = normalizeSortParam(search.get("sort"));
      const compiledSort = collectionMeta.defaultSort
        ? normalizeSortParam(collectionMeta.defaultSort)
        : null;
      const matchesCompiled = compiledSort !== null && requestedSort === compiledSort;
      // The whole normalised form is validated, not just the field: `title:asc;DROP`
      // must not reach the wire attempt. Anything that fails costs a fallback.
      const isExplicitColumnSort =
        requestedSort !== null && /^[A-Za-z0-9_]+:(asc|desc)$/.test(requestedSort);
      if (!matchesCompiled && !isExplicitColumnSort) return false;
    }
    if (search.has("limit")) {
      const lim = Number(search.get("limit"));
      if (!Number.isInteger(lim) || lim <= 0 || lim > MAX_PAGE_SIZE) {
        return false;
      }
    }
    if (search.has("page") && search.get("page") !== "1") {
      return false;
    }
  }

  return true;
}

/** `SVELTY_SRV_DUR=1` records server time for inspect-mixed-cycle. Off on the replica. */
const STAMP_SRV_DUR = process.env.SVELTY_SRV_DUR === "1";
/**
 * `SVELTY_SRV_SPLIT=1` decomposes a MISS rebuild into its phases and stamps
 * them on the response (`x-srv-split`): lookup (cache get), db (findById),
 * build (stringify + etag), cachewrite (responseCache.set), serve (Response
 * build). Every mark is that phase's own duration (a delta); `serve` alone
 * stays cumulative from request start. Zero cost when off; the map is only
 * allocated on misses while on.
 */
const STAMP_SRV_SPLIT = process.env.SVELTY_SRV_SPLIT === "1";

function stampSrvSplit(headers: Headers, marks: ReadonlyMap<string, number>): void {
  if (!STAMP_SRV_SPLIT || marks.size === 0) return;
  const parts: string[] = [];
  marks.forEach((ms, label) => parts.push(`${label}=${ms.toFixed(2)}`));
  headers.set("x-srv-split", parts.join(";"));
}

/**
 * Session id from classifyRequest when the hook already parsed the cookie.
 * Direct lane calls (unit tests) still parse once here.
 */
function sessionIdOf(event: RequestEvent): string | undefined {
  const stuffed = (event.locals as { turboSessionId?: string | null }).turboSessionId;
  if (stuffed !== undefined) return stuffed ?? undefined;
  const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
  return readSessionCookie(event.cookies, isSecure);
}

function stampSrvDur(headers: Headers, started: number): void {
  if (!STAMP_SRV_DUR) return;
  headers.set("x-srv-dur", (performance.now() - started).toFixed(2));
}

/** Role name for the FLAC policy lookup — read from the resolved session user, never the client. */
function roleOf(user: unknown): string | undefined {
  const role = (user as { role?: unknown } | null | undefined)?.role;
  return typeof role === "string" ? role : undefined;
}

function executeWarmCollectionRead(
  event: RequestEvent,
  turbo: NonNullable<ReturnType<typeof getTurboAuthContext>>,
): Response | null | Promise<Response | null> {
  const { url, locals } = event;

  if (
    turbo.mfaSatisfied !== undefined
      ? !turbo.mfaSatisfied
      : turbo.mfaPolicyKnown !== true ||
        !validateSessionMfaRequirement(turbo.user, turbo.roles, turbo.amr)
  ) {
    return null;
  }
  if (
    turbo.boundUserAgent &&
    isSurfaceStepUp(event.request.headers.get("user-agent"), turbo.boundUserAgent)
  ) {
    return null;
  }

  const resolvedTenant = resolveRequestTenant(event.request, turbo.tenantId);
  if (!resolvedTenant && isMultiTenantEnabled()) {
    return null;
  }

  locals.user = turbo.user;
  locals.roles = turbo.roles;
  locals.tenantId = resolvedTenant;
  locals.isAdmin = turbo.isAdmin;
  locals.sessionAmr = turbo.amr;
  locals.mfaVerifiedAt = turbo.mfaVerifiedAt;
  (locals as { __turboAuth?: boolean }).__turboAuth = true;
  locals.dbAdapter = dbAdapter as typeof locals.dbAdapter;
  (locals as { dbAdapterUnscoped?: unknown }).dbAdapterUnscoped = dbAdapter;

  // 🛡️ 64-Bit Bitmask Security Engine: check in-register bitmask first (<0.5 ns).
  // The lane answers `/api/collections` GET, whose entry in `ENDPOINT_PERMISSIONS`
  // requires `collections:read` — the lane must be exactly as strict as the
  // endpoint map, never more permissive.
  const admin = turbo.isAdmin;
  const isAuthorized = admin || hasPermissionBitmask(turbo.permMask ?? 0n, "collections:read");

  if (!isAuthorized) return null;

  // 🛡️ Stale grants: a role/permission mutation bumps the global epoch while this
  // context keeps its compiled mask. Decline until the pipeline re-resolves the
  // session: detecting it is one `Atomics.load`, not a database round-trip.
  if (isPermissionBitsetStale(turbo.permRev)) return null;

  const userId = turbo.userId;
  const requestKey = turbo.userSegment
    ? `${turbo.userSegment}:${url.pathname}${url.search}`
    : buildUserResponseCacheKey(url.pathname, url.search, userId);
  const cacheTenant = (locals.tenantId as string | null) ?? null;
  const target = resolveReadLaneTarget(event);
  if (!target) return null;
  const { collectionId, entryId } = target;
  // List bodies are built with `attachCollection: false` (no row-level
  // `_collection`; the meta copy is hoisted once), point bodies with it
  // attached. The shaping flag is part of the cache key so the two shapes can
  // never share a slot: a body written by a path that keeps `_collection`
  // (predictive turbo stash, dispatcher fallback) is not servable here.
  const pathKey = entryId ? requestKey : collectionListLaneCacheKey(requestKey);

  // 🔐 FLAC gate — before any cache lookup, so a body stored before a policy
  // change can never outlive it. Non-exempt callers use the full pipeline, which
  // redacts in `handleTokenResolution`.
  if (!admin && !isLaneFlacExempt(collectionId, cacheTenant, turbo.role ?? roleOf(turbo.user))) {
    return null;
  }

  const rawSearch = url.search;
  const maybeBypass =
    rawSearch.length > 0 &&
    (rawSearch.includes("refresh=true") ||
      rawSearch.includes("nocache=true") ||
      rawSearch.includes("bypassCache=true") ||
      rawSearch.includes("stream=true"));

  const ccHeader = !entryId && !maybeBypass ? event.request.headers.get("cache-control") : null;
  const stalePolicy = ccHeader ? parseCacheControlStalePolicy(ccHeader) : null;

  const srvT0 = STAMP_SRV_DUR || STAMP_SRV_SPLIT ? performance.now() : 0;
  const marks = STAMP_SRV_SPLIT ? new Map<string, number>() : null;
  const cached = maybeBypass
    ? null
    : entryId
      ? responseCache.getPoint(pathKey, cacheTenant)
      : responseCache.get(
          pathKey,
          cacheTenant,
          false,
          stalePolicy?.enabled ? { stalePolicy } : undefined,
        );
  marks?.set("lookup", performance.now() - srvT0);
  if (cached?.body) {
    const res = serveTurboCacheEntry(event, cached, stalePolicy);
    stampSrvDur(res.headers, srvT0);
    if (
      cached.stale &&
      stalePolicy?.enabled &&
      responseCache.tryAcquireSwrRefresh(pathKey, cacheTenant)
    ) {
      const swrParams = url.search
        ? parseCollectionQueryParams(url.searchParams)
        : (DEFAULT_EMPTY_COLLECTION_QUERY_PARAMS as CollectionQueryParams);
      if (!swrParams.stream && swrParams.limit < MAX_PAGE_SIZE) {
        void coalesceCollectionRefill(
          event,
          pathKey,
          cacheTenant,
          collectionId,
          null,
          swrParams,
          null,
        )
          .catch(() => {})
          .finally(() => responseCache.releaseSwrRefresh(pathKey, cacheTenant));
      } else {
        responseCache.releaseSwrRefresh(pathKey, cacheTenant);
      }
    } else if (!entryId && !cached.compressed && event.request.method !== "HEAD") {
      // Lazy variant warm-up for LISTS only, and only when the returning caller
      // actually negotiates compression (`Accept-Encoding`) — building only the
      // negotiated encoding so plain identity callers never pay br/gzip/zstd CPU.
      const acceptEncoding = event.request.headers.get("accept-encoding") ?? "";
      if (acceptEncoding) {
        const bodyBytes =
          cached.byteLength ?? cached.buffer?.byteLength ?? Buffer.byteLength(cached.body, "utf8");
        const wantedAlgo =
          bodyBytes > STASH_MIN_BYTES && bodyBytes <= STASH_MAX_BYTES
            ? negotiateEncoding(acceptEncoding, hasNativeCompression(), {
                contentLength: bodyBytes,
              })
            : null;
        if (wantedAlgo && wantedAlgo !== "deflate") {
          void scheduleTurboVariantStash({
            key: pathKey,
            body: cached.body,
            etag: cached.etag,
            byteLength: bodyBytes,
            ttlMs: cached.expiresAt ? Math.max(1_000, cached.expiresAt - Date.now()) : 300_000,
            tenantId: cacheTenant,
            setOptions: {
              tags: collectionResponseCacheTags(collectionId, null).tags,
              skipSharedL1: false,
            },
            algorithms: [wantedAlgo],
          });
        }
      }
    }
    return res;
  }

  return finishWarmCollectionReadMiss(
    event,
    pathKey,
    cacheTenant,
    collectionId,
    entryId,
    rawSearch,
    maybeBypass,
    srvT0,
    marks,
  );
}

async function finishWarmCollectionReadMiss(
  event: RequestEvent,
  pathKey: string,
  cacheTenant: string | null,
  collectionId: string,
  entryId: string | null,
  rawSearch: string,
  maybeBypass: boolean,
  srvT0: number,
  marks: Map<string, number> | null,
): Promise<Response | null> {
  const { url, locals } = event;
  // 🚀 Fast-path cache miss: sync DB adapter tenant context only when touching the database.
  const tenantP = applyAdapterTenantContext(dbAdapter, locals.tenantId ?? null);
  if (tenantP) await tenantP;

  const listParams: CollectionQueryParams | null = !entryId
    ? rawSearch.length > 1
      ? parseCollectionQueryParams(url.searchParams)
      : (DEFAULT_EMPTY_COLLECTION_QUERY_PARAMS as CollectionQueryParams)
    : null;
  if (listParams && (listParams.stream || listParams.limit >= MAX_PAGE_SIZE)) {
    return null;
  }

  const bypass =
    maybeBypass &&
    (url.searchParams.get("refresh") === "true" ||
      url.searchParams.get("nocache") === "true" ||
      url.searchParams.get("bypassCache") === "true" ||
      listParams?.bypassCache === true);

  const rebuilt = entryId
    ? await rebuildWarmCollectionRead(
        event,
        pathKey,
        cacheTenant,
        collectionId,
        entryId,
        listParams,
        marks,
      )
    : await coalesceCollectionRefill(
        event,
        pathKey,
        cacheTenant,
        collectionId,
        entryId,
        listParams,
        marks,
      );
  if (rebuilt) {
    // The leader is a miss. Waiters share the body the leader just cached
    // and are labelled as hits. Both use the prebuilt security headers.
    const res = rebuilt.response ?? serveTurboCacheEntry(event, rebuilt);
    marks?.set("serve", performance.now() - srvT0);
    if (rebuilt.miss) res.headers.set("x-cache", bypass ? "BYPASS" : "MISS");
    stampSrvDur(res.headers, srvT0);
    if (marks) stampSrvSplit(res.headers, marks);
    return res;
  }
  return null;
}

async function coalesceCollectionRefill(
  event: RequestEvent,
  pathKey: string,
  cacheTenant: string | null,
  collectionId: string,
  entryId: string | null,
  listParams: ReturnType<typeof parseCollectionQueryParams> | null,
  marks: Map<string, number> | null,
): Promise<CoalescedCollectionRead | null> {
  const flightKey = `${cacheTenant ?? ""}:${pathKey}`;
  let isLeader = false;
  const shared = await collectionReadSingleflight.do(flightKey, () => {
    isLeader = true;
    return rebuildWarmCollectionRead(
      event,
      pathKey,
      cacheTenant,
      collectionId,
      entryId,
      listParams,
      marks,
    );
  });
  if (!shared) return null;
  if (isLeader) return shared;
  // Response bodies are single-use — waiters rebuild from the shared string / buffer.
  return {
    body: shared.body,
    etag: shared.etag,
    buffer: shared.buffer,
    compressed: shared.compressed,
    miss: false,
  };
}

async function rebuildWarmCollectionRead(
  event: RequestEvent,
  pathKey: string,
  cacheTenant: string | null,
  collectionId: string,
  entryId: string | null,
  listParams: ReturnType<typeof parseCollectionQueryParams> | null,
  marks: Map<string, number> | null,
): Promise<CoalescedCollectionRead | null> {
  const { locals } = event;
  const cms = getLaneCms();
  if (!cms) return null;
  const dbT0 = marks ? performance.now() : 0;

  // Direct-to-Wire point stream optimization (Phase 1): a simple published point read
  // whose query parameters are exactly the compiled defaults fetches the wire body
  // directly from the database engine, bypassing entity hydration and JSON.stringify.
  // The admission predicate owns that decision (unknown parameters fail closed inside
  // it); anything it declines falls through to LocalCMS findById below.
  if (entryId && dbAdapter?.crud?.findPointWireStream) {
    const wireMeta = getCollectionWireMeta(collectionId, locals.tenantId as string);
    if (wireMeta && isWirePlaneAdmissible(event, wireMeta)) {
      const wireRes = await dbAdapter.crud.findPointWireStream(
        collectionId,
        entryId as DatabaseId,
        {
          tenantId: contentTenant(locals.tenantId),
          // Publication clamp parity: the Domain Plane resolves the caller's clamp
          // from the same policy function, and the wire SQL enforces it in-engine,
          // so a wire-served point read can never expose a row the caller is denied.
          // `locals` is passed directly (its `user` is what the policy reads; the
          // policy never reads `locals.system`, which the lane never sets) — the
          // previous `{ user: locals.user }` literal was a per-request allocation.
          requirePublished: !locals.user
            ? true
            : resolvePublicationFilter(locals, requestedPublication(event)) !== "all",
        },
      );
      if (wireRes?.success && wireRes.data) {
        const apiBody = wireRes.data.wireBody;
        const etag = wireRes.data.etag || generateContentEtag(apiBody);
        (locals as { apiBody?: string }).apiBody = apiBody;
        marks?.set("db", performance.now() - dbT0);
        marks?.set("build", 0);
        const cacheT0 = marks ? performance.now() : 0;
        if (entryId) {
          responseCache.setPointDirect(pathKey, apiBody, etag, 300_000, cacheTenant, {
            collection: collectionId,
            entryId,
          });
        } else {
          responseCache.set(pathKey, { body: apiBody, etag }, 300_000, cacheTenant, {
            skipSharedL1: true,
            point: false,
          });
        }
        marks?.set("cachewrite", performance.now() - cacheT0);
        return { body: apiBody, etag, miss: true };
      }
      if (wireRes && wireRes.success === false && wireRes.error?.code === "RECORD_NOT_FOUND") {
        // The wire SELECT ran and definitively found no servable row (id absent
        // or publication-clamped away). Reuse precomputed envelope, ETag, and
        // UTF-8 Buffer — byte-identical with the Domain-Plane fallback below
        // while avoiding per-miss FNV-1a hashing and UTF-8 re-encoding.
        (locals as { apiBody?: string }).apiBody = STATIC_NULL_BODY;
        marks?.set("db", performance.now() - dbT0);
        marks?.set("build", 0);
        const cacheT0 = marks ? performance.now() : 0;
        if (entryId) {
          responseCache.setPointDirect(
            pathKey,
            STATIC_NULL_BODY,
            STATIC_NULL_ETAG,
            300_000,
            cacheTenant,
            { collection: collectionId, entryId },
            undefined,
            STATIC_NULL_BYTE_LENGTH,
            STATIC_NULL_BUFFER,
          );
        } else {
          responseCache.set(
            pathKey,
            {
              body: STATIC_NULL_BODY,
              etag: STATIC_NULL_ETAG,
              buffer: STATIC_NULL_BUFFER,
              byteLength: STATIC_NULL_BYTE_LENGTH,
            },
            300_000,
            cacheTenant,
            {
              skipSharedL1: true,
              point: false,
            },
          );
        }
        marks?.set("cachewrite", performance.now() - cacheT0);
        return {
          body: STATIC_NULL_BODY,
          etag: STATIC_NULL_ETAG,
          buffer: STATIC_NULL_BUFFER,
          byteLength: STATIC_NULL_BYTE_LENGTH,
          miss: true,
        };
      }
    }
  }

  // Direct-to-Wire List stream optimization (Phase 2): a published list read
  // whose parameters match the compiled defaults (no custom sort, default limit 50, page 1)
  // fetches the wire body directly from the database engine using in-engine aggregation.
  // Benchmarked: SQLite +22.7% to +50.2% RPS gain; engines that decline fall through.
  if (!entryId && dbAdapter?.crud?.findListWireStream && listParams) {
    const wireMeta = getCollectionWireMeta(collectionId, locals.tenantId as string);
    if (wireMeta && isWirePlaneAdmissible(event, wireMeta)) {
      // The wire builder applies its own `_id DESC` fallback when no sortField is
      // passed; the ORM fallback below instead lets the SDK apply
      // `defaultListSortOption()`. Hand the wire the same canonical primary so
      // both paths compile `updatedAt DESC, _id DESC` for an unsorted request.
      const listSort = resolveCollectionListSort(listParams.sortField, listParams.sortDirection);
      const wireRes = await dbAdapter.crud.findListWireStream(collectionId, {
        tenantId: contentTenant(locals.tenantId),
        limit: listParams.limit,
        offset: listParams.offset,
        requirePublished: !locals.user
          ? true
          : resolvePublicationFilter(locals, requestedPublication(event, listParams.filter)) !==
            "all",
        sortField: listSort.sortField,
        sortDirection: listSort.sortDirection,
        fields: listParams.fields,
      });
      if (wireRes?.success && wireRes.data) {
        const metaStr = wireMeta.preSerializedMeta;
        const apiBody = metaStr
          ? `{"success":true,"data":${wireRes.data.wireBody},"meta":{"_collection":${metaStr}}}`
          : `{"success":true,"data":${wireRes.data.wireBody}}`;
        const etag = wireRes.data.etag || generateContentEtag(apiBody);
        (locals as { apiBody?: string }).apiBody = apiBody;
        marks?.set("db", performance.now() - dbT0);
        marks?.set("build", 0);
        const cacheT0 = marks ? performance.now() : 0;
        const tags = collectionResponseCacheTags(collectionId, null).tags;
        const bodyBytes = Buffer.byteLength(apiBody, "utf8");
        responseCache.set(
          pathKey,
          { body: apiBody, etag, byteLength: bodyBytes },
          300_000,
          cacheTenant,
          {
            tags,
            skipSharedL1: false,
          },
        );
        marks?.set("cachewrite", performance.now() - cacheT0);
        return { body: apiBody, etag, miss: true };
      }
    }
  }

  const result = entryId
    ? await cms.collections.findById(collectionId, entryId, {
        user: locals.user,
        roles: locals.roles,
        tenantId: contentTenant(locals.tenantId),
        // This lane caches the whole HTTP response in `responseCache.pointL1`
        // below, so the namespace's own L2 entry would be a second copy that
        // only bills prefix-map + tag-index work — for a random per-id scan,
        // rows that are never read twice.
        skipCacheService: true,
      })
    : await cms.collections.find(collectionId, {
        user: locals.user,
        roles: locals.roles,
        tenantId: contentTenant(locals.tenantId),
        limit: listParams!.limit,
        offset: listParams!.offset,
        cursor: listParams!.cursor,
        // First keyset page opts in with `keyset=true`; continuation pages
        // carry `cursor` (which implies keyset). Same contract as the
        // dispatcher handler — see handleCollectionFind.
        keyset: listParams!.cursor !== undefined || event.url.searchParams.get("keyset") === "true",
        // Leave the sort unset: `executeFind` then applies `defaultListSortOption()`
        // (`updatedAt DESC, _id DESC`), the same order the wire builder compiles
        // for an unsorted request. Passing a single `sortField` here would drop
        // the `_id` tiebreak and reintroduce a second order under paging.
        sortField: listParams!.sortField,
        sortDirection: listParams!.sortDirection,
        filter: listParams!.filter,
        // HTTP query params opt into strict filter checking (`400 FILTER_UNKNOWN_FIELD`).
        validateFilter: true,
        publicationFilter: listParams!.publicationFilter,
        bypassCache: listParams!.bypassCache,
        populate: listParams!.populate,
        fields: listParams!.fields,
        skipCacheService: true,
        skipAdminEnvelope: true,
        // The HTTP list representation never carries the row-level
        // `_collection` meta; hoisting it once onto `meta._collection` skips the
        // per-row attach plus the copy-trim that removed it again.
        attachCollection: false,
      });
  marks?.set("db", performance.now() - dbT0);
  const buildT0 = marks ? performance.now() : 0;

  // Point-read etag reads `_id` + `updatedAt` off the RAW SDK row — computed
  // before the shared trim below, which drops `updatedAt` from the HTTP
  // representation (byte-identity with the dispatcher fallback). Hashing the
  // whole body on every random miss was a full scan of a document the caller
  // will not revalidate.
  const record = result as {
    success?: boolean;
    data?: unknown;
    entries?: unknown;
    meta?: unknown;
  };
  // API-09: the wire list JSON is built from the `data` blob plus `_id`,
  // `status`, `slug` and the materialized field columns; the ORM fallback
  // returns every physical column. Project the fallback rows to the same key
  // set before the shared trim so one request has one row shape. Point reads
  // keep every column — the ETag below reads the raw `updatedAt`.
  if (!entryId && Array.isArray(record.data)) {
    const projected = record.data.map((row) =>
      row && typeof row === "object" ? projectListRow(row as Record<string, unknown>) : row,
    );
    record.data = projected;
    if (Array.isArray(record.entries)) record.entries = projected;
  }
  const rawRow = record.data as { _id?: unknown; updatedAt?: unknown } | null;
  const pointEtag =
    entryId && rawRow && typeof rawRow === "object"
      ? `"${String(rawRow._id ?? entryId)}-${versionTokenString(rawRow.updatedAt)}"`
      : null;
  // One JSON string. The lane builds the only Response, from the prebuilt
  // security-header template. A second Response here was pure overhead on a miss.
  // `trimPointReadEnvelope` / `trimListEnvelope` copies the rows, so the
  // SDK request cache / L2 never see the trimmed payload.
  const envelope = (entryId ? trimPointReadEnvelope(record) : trimListEnvelope(record)) as {
    data?: unknown;
    meta?: unknown;
  };
  // Native serialization for the list too. The hand-rolled row serializer it
  // replaces was byte-identical by construction — pinned by
  // `tests/unit/hooks/collection-read-lane-serializer-identity.test.ts`, which
  // also asserts the helpers no longer exist — and cost 6-7x the native call on
  // a 200-row list (764 -> 112 us paired median, -85.4%, p95 818 -> 135 us;
  // swapped arm order: -86.1%).
  const dataJson = JSON.stringify(envelope.data);
  // Byte-identity with the dispatcher fallback: list meta stays a NESTED `meta`
  // object (`_collection` included) — not the flat total/limit shape of
  // `serializeListEnvelope`. Only the point-read success branch uses the
  // pre-compiled builder.
  const apiBody =
    envelope.meta !== undefined
      ? `{"success":true,"data":${dataJson},"meta":${JSON.stringify(envelope.meta)}}`
      : serializeSuccessEnvelope(dataJson);
  (locals as { apiBody?: string }).apiBody = apiBody;
  if (
    typeof apiBody !== "string" ||
    !result ||
    (result as { success?: boolean }).success === false
  ) {
    return null;
  }
  const etag = pointEtag ?? generateContentEtag(apiBody);
  // Point reads never reach the shared cache — `responseCache.set` returns
  // before its tag write for them — so building an entry-tag array there is
  // allocation the cold random-id path pays for and throws away.
  const tags = entryId ? null : collectionResponseCacheTags(collectionId, null).tags;
  marks?.set("build", performance.now() - buildT0);
  const cacheT0 = marks ? performance.now() : 0;

  // The pipeline compresses every response it owns; lane responses bypass
  // `handleCompression`, so a large list would leave the socket as identity
  // bytes (measured 2026-09-28: 260 791 B for a zstd-only client). Compress the
  // negotiated encoding once and hand the variant to both the response and the
  // cache entry.
  //
  // ≤ 64 KiB uses the sync tier (exactly the pipeline's) — microseconds.
  // Above 64 KiB the one-shot native zstd/brotli/gzip APIs run on the libuv
  // worker pool, so the body is compressed OFF the request thread. Declining
  // the request instead (letting the pipeline stream it) was measured worse:
  // the lane had already built the rows, the pipeline rebuilt them, and the
  // same 199-row list cost 15.0 ms vs 10.8 ms with co-tenant p95 7.39 vs
  // 2.50 ms — the duplicate build dwarfs the compression.
  let compressedVariants: Record<string, Uint8Array> | undefined;
  let bodyBytes: number | undefined;
  if (tags) {
    bodyBytes = Buffer.byteLength(apiBody, "utf8");
    const acceptEncoding = event.request.headers.get("accept-encoding") ?? "";
    if (acceptEncoding && bodyBytes > STASH_MIN_BYTES && bodyBytes <= STASH_MAX_BYTES) {
      const algo = negotiateEncoding(acceptEncoding, hasNativeCompression(), {
        contentLength: bodyBytes,
      });
      if (algo) {
        const variant =
          bodyBytes <= SYNC_MAX_SIZE
            ? compressSync(apiBody, algo, bodyBytes)
            : await compressAsync(apiBody, algo, bodyBytes).catch(() => null);
        if (variant) compressedVariants = { [algo]: variant };
      }
    }
  }

  if (entryId) {
    responseCache.setPoint(
      pathKey,
      compressedVariants
        ? { body: apiBody, etag, compressed: compressedVariants }
        : { body: apiBody, etag },
      300_000,
      cacheTenant,
      { collection: collectionId, entryId },
    );
  } else {
    responseCache.set(
      pathKey,
      compressedVariants
        ? { body: apiBody, etag, compressed: compressedVariants, byteLength: bodyBytes }
        : { body: apiBody, etag, byteLength: bodyBytes },
      300_000,
      cacheTenant,
      tags ? { tags, skipSharedL1: false } : { skipSharedL1: true },
    );
  }
  marks?.set("cachewrite", performance.now() - cacheT0);
  return compressedVariants
    ? { body: apiBody, etag, miss: true, compressed: compressedVariants }
    : { body: apiBody, etag, miss: true };
}

/**
 * Warm-session collection point-read. Returns the full pipeline when the
 * session is cold, the caller is not admin, or the path is not a simple GET.
 */
function laneHostIsLocal(hostname: string): boolean {
  if (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  ) {
    return true;
  }
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/**
 * The scan `handleSecurity` runs before it touches a body. Collection GETs have
 * no body. A block is returned here so a warm cache entry is never the response.
 */
function laneThreatResponse(event: RequestEvent): Response | null {
  // The lane skips `handleSecurity` (and therefore `analyzeRequest`), so the
  // firewall blocklist must be consulted here or a blocked IP can still read
  // collections through the warm path. L1 is synchronous; the full pipeline
  // performs the distributed Redis confirmation on cold requests.
  if (
    securityStore.hasBlockedIpsSync?.() !== false &&
    securityStore.isBlockedSync(getClientIp(event))
  ) {
    return new Response(null, {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (!laneHostIsLocal(event.url.hostname)) {
    const userAgent = event.request.headers.get("user-agent") || "";
    if (isAiOrScannerBot(userAgent)) {
      return new Response("", {
        status: 200,
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": "0",
          "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
          "Cache-Control": "no-store",
        },
      });
    }
  }
  const wafCheck = wafGuard.inspectEvent(event);
  if (!wafCheck.blocked) return null;
  return handleApiError(new AppError(wafCheck.reason ?? "Security Policy Violation", 400), event);
}

/**
 * Pure anonymous: no session cookie, no bearer API key, no website token.
 * A request that carries any of them keeps the existing pipeline path even when
 * its session is cold — an authenticated-but-expired request must not be served
 * as public.
 */
function isCredentiallessAnonymous(event: RequestEvent): boolean {
  if (sessionIdOf(event)) return false;
  const headers = event.request.headers;
  return (
    !headers.get("authorization") && !headers.get("x-api-key") && !headers.get("x-website-token")
  );
}

/**
 * Anonymous published read. Returns `null` on any doubt so the caller keeps the
 * existing pipeline (fail-safe, never fail-open).
 *
 * Admitted only when ALL hold:
 * 1. No credentials at all (see `isCredentiallessAnonymous`).
 * 2. No client `?tenantId` — the tenant comes from `locals` only.
 * 3. Single-tenant, or a tenant already bound on `locals`.
 * 4. `isWirePlaneAdmissible` — published status, no draft/preview flags or
 *    cookies, default projection/locale, no mutating hooks. The wire builder
 *    receives `requirePublished: true` because `locals.user` is forced to null.
 * 5. The schema has no FLAC-guarded field (`isLaneFlacExempt`).
 *
 * `laneThreatResponse` (L1 firewall blocklist + WAF guard) runs before this
 * branch for every lane request. The distributed rate limiter and the full
 * `handleSecurity` scan stay on the pipeline, exactly as they do for the
 * warm-session path — anonymous admission widens who may read, not which
 * security layers apply.
 *
 * The cache key is the dispatcher's anonymous write key (`anon:path?search`),
 * not the session list namespace (`…#no-collection`), so an entry written by
 * the dispatcher or predictive stash is readable here and the lane's own writes
 * are readable by the same shape (F2 read/write parity).
 */
function executeAnonymousCollectionRead(
  event: RequestEvent,
): Response | Promise<Response | null> | null {
  const { url, locals } = event;
  const target = resolveReadLaneTarget(event);
  if (!target) return null;
  const { collectionId, entryId } = target;

  // Tenant is server-owned: a client `?tenantId` must never redirect the read.
  if (url.searchParams.has("tenantId")) return null;
  const tenant = (locals.tenantId as string | null | undefined) ?? null;
  if (!tenant && isMultiTenantEnabled()) return null;

  // Bind the anonymous predicate BEFORE admission: a middleware-injected guest
  // actor (handleAuthentication) must not widen the clamp or the FLAC decision.
  locals.user = null;
  locals.roles = [];
  locals.isAdmin = false;
  locals.tenantId = tenant as typeof locals.tenantId;
  locals.dbAdapter = dbAdapter as typeof locals.dbAdapter;
  (locals as { dbAdapterUnscoped?: unknown }).dbAdapterUnscoped = dbAdapter;

  const wireMeta = getCollectionWireMeta(collectionId, tenant);
  if (!wireMeta || !isWirePlaneAdmissible(event, wireMeta)) return null;
  if (!isLaneFlacExempt(collectionId, tenant, "guest")) return null;

  const rawSearch = url.search;
  const maybeBypass =
    rawSearch.length > 0 &&
    (rawSearch.includes("refresh=true") ||
      rawSearch.includes("nocache=true") ||
      rawSearch.includes("bypassCache=true") ||
      rawSearch.includes("stream=true"));

  const ccHeader = !entryId && !maybeBypass ? event.request.headers.get("cache-control") : null;
  const stalePolicy = ccHeader ? parseCacheControlStalePolicy(ccHeader) : null;

  const srvT0 = STAMP_SRV_DUR || STAMP_SRV_SPLIT ? performance.now() : 0;
  const marks = STAMP_SRV_SPLIT ? new Map<string, number>() : null;
  const pathKey = buildUserResponseCacheKey(url.pathname, rawSearch);
  const cached = maybeBypass
    ? null
    : entryId
      ? responseCache.getPoint(pathKey, tenant)
      : responseCache.get(
          pathKey,
          tenant,
          false,
          stalePolicy?.enabled ? { stalePolicy } : undefined,
        );

  if (cached?.body) {
    const res = serveTurboCacheEntry(event, cached, stalePolicy);
    applyAnonymousPublicReadPolicy(res);
    return res;
  }

  return finishWarmCollectionReadMiss(
    event,
    pathKey,
    tenant,
    collectionId,
    entryId,
    rawSearch,
    maybeBypass,
    srvT0,
    marks,
  ).then((res) => {
    if (res) applyAnonymousPublicReadPolicy(res);
    return res;
  });
}

export const tryCollectionReadLane: Handle = ({ event, resolve }) => {
  if (!isSimpleCollectionRead(event) || !dbAdapter || !isLaneServingAllowed()) {
    return resolve(event);
  }
  const threat = laneThreatResponse(event);
  if (threat) return threat;
  const sessionId = sessionIdOf(event);
  if (!sessionId) {
    // 🚀 Anonymous admission (F1): only a credential-less, wire-admissible,
    // published read leaves the pipeline; everything else resolves as before.
    if (!isCredentiallessAnonymous(event)) return resolve(event);
    // Safety gate: `/api/collections` is not a public route. Serving anonymous
    // reads is an explicit operator choice, never a default.
    if (getPublicSettingSync("PUBLIC_COLLECTION_READS") !== true) return resolve(event);
    try {
      const anonymous = executeAnonymousCollectionRead(event);
      if (anonymous instanceof Promise) {
        return anonymous
          .then((res) => res ?? resolve(event))
          .catch((err) => {
            if (event.url.pathname.startsWith("/api/")) return handleApiError(err, event);
            throw err;
          });
      }
      return anonymous ?? resolve(event);
    } catch (err) {
      if (event.url.pathname.startsWith("/api/")) return handleApiError(err, event);
      throw err;
    }
  }
  const turbo = getTurboAuthContext(sessionId);
  if (!turbo) return resolve(event);
  try {
    const served = executeWarmCollectionRead(event, turbo);
    if (served instanceof Promise) {
      return served
        .then((res) => res ?? resolve(event))
        .catch((err) => {
          if (event.url.pathname.startsWith("/api/")) return handleApiError(err, event);
          throw err;
        });
    }
    return served ?? resolve(event);
  } catch (err) {
    if (event.url.pathname.startsWith("/api/")) return handleApiError(err, event);
    throw err;
  }
};
