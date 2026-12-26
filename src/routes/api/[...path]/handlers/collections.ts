/**
 * @file src/routes/api/[...path]/handlers/collections.ts
 * @description Enterprise collections CRUD, search, bulk operations, revision history, streaming, and atomic increments.
 *
 * Responsibilities:
 * - Full CRUD (list, find, create, update, delete) with filter/sort/pagination
 * - Bulk operations (create, update, delete) for batch workflows
 * - Atomic increment for counter fields (views, likes, etc.)
 * - Cross-collection search with pagination
 * - Revision history retrieval
 * - Streaming JSON responses at the page-size ceiling (MAX_PAGE_SIZE) or explicit `stream=true`
 * - Weak collection-generation ETags (`W/"cv1|…"`) with If-None-Match 304
 * - Cursor-streamed NDJSON / CSV / JSON export (`GET …/export`)
 */

import { AppError, raise } from "@utils/error-handling";
import { readIdempotencyKey, runIdempotentPost } from "@utils/idempotency";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId, Schema } from "@src/content/types";
import type { User } from "@src/databases/auth/types";
import type { ContentDraft, DatabaseResult } from "@src/databases/db-interface";
import { StatusTypes } from "@src/content/types";
import { prepareCollectionFields } from "@src/content/content-write-prep.server";
import { collectionTableName, buildCollectionCacheTags } from "@src/databases/core/collection-name";
import { assertIncrementableField } from "@src/content/increment-field";
import { getAllowedFieldSet } from "@src/services/security/field-permission-service";
import { can, actorFromLocals, holdsScopedGrant } from "@src/databases/auth/endpoint-authorization";
import { isAdmin } from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import {
  assertCollectionMatrixAllowsForActor,
  type CollectionPermissionAction,
} from "@src/services/sdk/namespaces/collections/collection-permission-matrix";
import type { Role } from "@src/databases/auth/types";
import { lazyModule } from "@utils/lazy-module";

const loadAuditServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/security/audit-service"),
);
import { logger } from "@utils/logger";
import { safeContentDispositionFilename } from "@utils/security/constants";
import { successResponse, fastSuccessResponse, rawResponse } from "./base";
import { prefersMinimalReturn } from "@utils/http-preferences";
import {
  unwrapWritePayload,
  isPublishWrite,
  PUBLISH_STATUSES,
  promoteStagedDraft,
  minimalWriteAck,
  extractExpectedVersion,
} from "@src/services/sdk/namespaces/collections/http-bridge";
import { trimPointReadEnvelope, trimListEnvelope } from "@utils/point-read-payload";
import { streamingExportResponse, streamingJsonResponse } from "./streaming";
import {
  collectExportColumns,
  exportFileExtension,
  parseExportFormat,
  sanitizeExportBasename,
  utcDateStamp,
} from "@utils/export-encode";
import { setCollectionOrder } from "@utils/collection-order.server";
import { cacheService } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import { buildFindCacheKey } from "@src/services/sdk/namespaces/collections/read-pipeline";
import { peekReadySchema } from "@src/services/sdk/namespaces/collections/schema-store";
import { getWorkflowServiceLazy } from "@src/services/sdk/namespaces/collections/lazy-services";
import { workflowKnownAbsent } from "@src/services/background/workflow-presence";
import { PROFILE_WRITE_ENABLED, profileSpan, profileMark } from "@utils/write-profiler";
import { MAX_PAGE_SIZE, parseCollectionQueryParams } from "@utils/api-params";
import { getUserCacheId } from "@utils/hook-utils";
import {
  buildPublicCdnTagHeaders,
  collectionEtagResponseHeaders,
  currentCollectionWeakEtag,
  tryCollectionNotModified,
} from "@src/services/cache/collection-etag";

/** Request-scoped actor accepted by collection handlers (full User or partial test/anonymous actor). */
type HandlerUser =
  | User
  | {
      _id?: string | DatabaseId;
      email?: string;
      role?: string;
      isAdmin?: boolean;
      isAnonymous?: boolean;
      permissions?: string[];
      roleIds?: Array<string | DatabaseId>;
    }
  | null
  | undefined;

type BulkUpdateEntry = { id: string; data: Record<string, unknown> };

// ─── Publish / delete capability gates ──────────────────────────────────────
//
// `content:publish` and `content:delete` answer "may this caller publish or
// delete content at all". The workflow gate answers a different question ("may
// THIS entry be published yet"), and collection writes were the only thing in
// front of both: publishing rode on the workflow gate (absent for collections
// without one and for direct status writes), deleting rode on
// `collections:write`. Review roles keep `workflow:transition` and approve
// through the pipeline; they do not get the direct capability.

function isPublishPayload(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const status = (value as Record<string, unknown>).status;
  return typeof status === "string" && PUBLISH_STATUSES.has(status.toLowerCase());
}

function hasContentPublishPermission(event: RequestEvent, user: unknown): boolean {
  if (event.locals.isAdmin) return true;
  const roles = event.locals.roles || [];
  return Boolean(user && hasPermissionWithRoles(user as User, "content:publish", roles));
}

function assertContentPublishAllowed(event: RequestEvent, user: unknown): void {
  if (hasContentPublishPermission(event, user)) return;
  raise(
    403,
    "You do not have permission to publish content (content:publish is required; review roles publish through the workflow)",
    "FORBIDDEN",
  );
}

function assertContentDeleteAllowed(event: RequestEvent, user: unknown): void {
  if (event.locals.isAdmin) return;
  const roles = event.locals.roles || [];
  if (user && hasPermissionWithRoles(user as User, "content:delete", roles)) return;
  raise(
    403,
    "You do not have permission to delete content (content:delete is required)",
    "FORBIDDEN",
  );
}

/**
 * A delete that skips the Trash is irreversible, so it is admin-only even for
 * callers holding `content:delete`. The default (soft) delete stays available.
 */
function assertPermanentDeleteAllowed(event: RequestEvent, user: unknown): void {
  if (event.locals.isAdmin) return;
  const actor = user as { isAdmin?: boolean; role?: string } | null | undefined;
  if (actor?.isAdmin === true || actor?.role === "admin") return;
  raise(403, "Permanent delete requires an administrator", "FORBIDDEN");
}

/**
 * Map a failed write result onto the HTTP status its reason deserves (API-02):
 * a duplicate key is a 409, a value-too-long is a 422, anything else stays 400.
 * A write that did not persist must never answer 201.
 */
function writeFailureStatus(result: {
  message?: string;
  error?: { code?: string; statusCode?: number; message?: string };
}): number {
  if (result?.error?.statusCode) return result.error.statusCode;
  const reason =
    `${result?.error?.code ?? ""} ${result?.error?.message ?? ""} ${result?.message ?? ""}`.toLowerCase();
  if (/duplicate|unique|already exists|conflict/i.test(reason)) return 409;
  if (/too long|too many|too large|value too|data too|truncat|length exceeded/i.test(reason))
    return 422;
  return 400;
}

/** A failed adapter result whose reason is "the row was not there" (API-11). */
function isNotFoundResult(result: {
  success?: boolean;
  message?: string;
  error?: { code?: string; message?: string };
}): boolean {
  return /not found|no such|does not exist|record .* not found/i.test(
    `${result?.error?.code ?? ""} ${result?.error?.message ?? ""} ${result?.message ?? ""}`,
  );
}

function resolveCollectionGetHeaders(
  conditionalEtag: string | null | undefined,
  user: HandlerUser,
  result: { success?: boolean } | null | undefined,
  tenantId: DatabaseId,
  collectionId: string,
  entryId?: string,
): Record<string, string> | undefined {
  const isAnonymous = Boolean(user && "isAnonymous" in user && user.isAnonymous);
  const isPublicSuccess = result?.success !== false && (!user || isAnonymous);
  if (!isPublicSuccess) {
    return typeof conditionalEtag === "string"
      ? collectionEtagResponseHeaders(conditionalEtag)
      : undefined;
  }
  const cdnTags = {
    tenantId: tenantId ? String(tenantId) : null,
    collectionId,
    entryId,
  };
  return typeof conditionalEtag === "string"
    ? collectionEtagResponseHeaders(conditionalEtag, cdnTags)
    : buildPublicCdnTagHeaders(cdnTags.tenantId, cdnTags.collectionId, cdnTags.entryId);
}

/** Maximum number of items allowed in a single bulk operation to prevent memory exhaustion. */
const MAX_BULK_ITEMS = 1000;
/** Default / cap for streamed collection exports (cursor-backed, not fully buffered). */
const DEFAULT_EXPORT_LIMIT = 100_000;
const MAX_EXPORT_LIMIT = 1_000_000;

/** Accept `string[]`, `{ entryIds }`, `{ ids }`, or `{ entries: [{ _id }] }`. */
function extractEntryIds(payload: unknown): string[] {
  if (Array.isArray(payload)) {
    const ids: string[] = [];
    for (let i = 0; i < payload.length; i++) {
      const item = payload[i];
      if (typeof item === "string" && item.length > 0) {
        ids.push(item);
      } else if (item && typeof item === "object" && "_id" in item) {
        const id = (item as { _id?: unknown })._id;
        if (typeof id === "string" && id.length > 0) {
          ids.push(id);
        }
      }
    }
    return ids;
  }
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const raw = obj.entryIds ?? obj.ids ?? obj.entries;
    return extractEntryIds(raw);
  }
  return [];
}

/**
 * Weak collection-generation ETag for a find/entry GET. Returns a 304 Response
 * when If-None-Match matches the current epoch + representation hash.
 */
function collectionConditionalGet(
  event: RequestEvent,
  collectionId: string,
  bypassCache?: boolean,
): Response | string | null {
  const tenantId = event.locals.tenantId ? String(event.locals.tenantId) : null;
  const userCacheId = getUserCacheId(event.locals.user);
  const notModified = tryCollectionNotModified({
    pathname: event.url.pathname,
    search: event.url.search,
    ifNoneMatch: event.request.headers.get("if-none-match"),
    tenantId,
    userCacheId,
    bypass: bypassCache === true,
  });
  if (notModified) return notModified;
  return currentCollectionWeakEtag({
    collectionId,
    tenantId,
    pathname: event.url.pathname,
    search: event.url.search,
    userCacheId,
  });
}

// ─── Main Dispatcher ─────────────────────────────────────────────────────────

export async function handleCollectionsRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, url, locals } = event;
  const { user } = locals;
  const collectionId = segments[1];
  const entryId = segments[2];
  const subAction = segments[3];
  // SvelteKit invokes the GET handler for HEAD requests (and strips the body),
  // so route by the effective read method instead of the raw request verb.
  const method = request.method === "HEAD" ? "GET" : request.method;

  try {
    // ── Cross-collection search ──
    if (collectionId === "search" && method === "GET") {
      return handleCollectionSearch(event, cms, tenantId, user, url, locals);
    }

    // ── Collection order persistence ──
    if (collectionId === "reorder" && method === "POST") {
      return handleCollectionReorder(event, tenantId);
    }

    // ── Autosave drafts (draft/live separation) ──
    // GET    /api/collections/:id/drafts[?entryId=]   → latest draft for the author
    // POST   /api/collections/:id/drafts              → upsert { entryId?, data }
    // DELETE /api/collections/:id/drafts/:draftId     → discard one draft
    // GET    /api/collections/:id/:entryId/drafts     → latest draft for that entry
    // DELETE /api/collections/:id/:entryId/drafts     → discard all drafts for that entry
    // Drafts are author + tenant scoped and never surface through the entry list,
    // export, or GraphQL lane: this subroute is the only way in or out.
    if (collectionId && (entryId === "drafts" || subAction === "drafts")) {
      return handleCollectionDrafts(
        event,
        cms,
        tenantId,
        user,
        collectionId,
        entryId,
        subAction,
        segments[4],
      );
    }

    // ── Revision history ──
    // GET /api/collections/:id/revisions  or  GET /api/collections/:id/:entryId/revisions
    if (
      method === "GET" &&
      collectionId &&
      (entryId === "revisions" || subAction === "revisions")
    ) {
      const targetId = subAction === "revisions" ? entryId : null;
      const revisionResult = await cms.collections.getRevisions(collectionId, targetId as string, {
        tenantId,
        user,
        roles: locals.roles,
      });
      if (!revisionResult?.success && revisionResult?.error?.message === "Entry not found") {
        raise(404, "Entry not found", "NOT_FOUND");
      }
      return successResponse(event, revisionResult);
    }

    // ── Restore a revision ──
    // POST /api/collections/:id/:entryId/revisions/:version/restore
    if (
      method === "POST" &&
      collectionId &&
      entryId &&
      subAction === "revisions" &&
      segments[5] === "restore"
    ) {
      const version = Number(segments[4]);
      if (!Number.isInteger(version) || version < 1) {
        throw new AppError("A positive revision version is required", 400, "BAD_REQUEST");
      }
      const ifMatch = request.headers.get("if-match");
      return successResponse(
        event,
        await cms.collections.restoreRevision(collectionId, entryId, version, {
          user,
          tenantId,
          ...(ifMatch ? { expectedVersion: ifMatch } : {}),
        }),
      );
    }

    // ── CRUD routing ──
    switch (method) {
      case "GET":
        return handleGetRoutes(event, cms, tenantId, user, collectionId, entryId, url);

      case "POST":
        return handlePostRoutes(event, cms, tenantId, user, collectionId, entryId, subAction);

      case "PATCH":
      case "PUT":
        return handlePatchRoutes(event, cms, tenantId, user, collectionId, entryId, subAction);

      case "DELETE":
        return handleDeleteRoutes(event, cms, tenantId, user, collectionId, entryId, url);
    }

    throw new AppError(
      `Collections endpoint /api/collections/${segments.slice(1).join("/")} not implemented`,
      404,
    );
  } catch (err: unknown) {
    if (process.env.BENCHMARK !== "true") {
      logger.error(`[CollectionsRoute Error] ${segments.join("/")}:`, err);
    }
    if (err instanceof AppError) throw err;
    throw new AppError(
      err instanceof Error ? err.message : String(err) || "Collection operation failed",
      500,
    );
  }
}

// ─── HTTP Method Routers ─────────────────────────────────────────────────────

async function handleGetRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string | undefined,
  entryId: string | undefined,
  url: URL,
) {
  // List all collections
  if (!collectionId || collectionId === "list") {
    return handleCollectionList(event, cms, tenantId, url);
  }

  // Streamed collection export (NDJSON / CSV / JSON) — must run before entry lookup
  if (entryId === "export") {
    return handleCollectionExport(event, cms, tenantId, user, collectionId, url);
  }

  // Get single entry
  if (entryId) {
    return handleCollectionEntry(event, cms, tenantId, user, collectionId, entryId);
  }

  // Find entries with filter/sort/pagination/streaming
  return handleCollectionFind(event, cms, tenantId, user, collectionId, url);
}

async function handlePostRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string | undefined,
  subAction: string | undefined,
) {
  if (collectionId === "warm-cache") {
    return handleCollectionWarmCache(event, cms, tenantId);
  }
  if (entryId === "batch" || entryId === "batch-clone") {
    return handleCollectionBatchAction(event, cms, tenantId, user, collectionId, entryId);
  }
  if (entryId === "bulk")
    return handleCollectionBulkCreate(event, cms, tenantId, user, collectionId);
  if (entryId === "actions" && subAction) {
    return handleCollectionAction(event, cms, tenantId, user, collectionId, subAction);
  }
  if (subAction === "increment")
    return handleCollectionIncrement(event, cms, tenantId, user, collectionId, entryId!);
  return handleCollectionCreate(event, cms, tenantId, user, collectionId);
}

async function handleCollectionAction(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  action: string,
) {
  const raw = event.locals?.__parsedJsonBody || (await event.request.json());
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const actionEntryId = body.entryId;
  if (typeof actionEntryId !== "string" || actionEntryId.length === 0) {
    throw new AppError("Action entry id is required", 400, "ACTION_ENTRY_REQUIRED");
  }
  return successResponse(
    event,
    await cms.collections.runAction(collectionId, action, actionEntryId, body.input, {
      user,
      tenantId,
      roles: event.locals.roles,
    }),
  );
}

async function handlePatchRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string | undefined,
  subAction?: string,
) {
  if (entryId === "bulk")
    return handleCollectionBulkUpdate(event, cms, tenantId, user, collectionId);
  if (entryId && subAction === "status") {
    return handleCollectionStatusUpdate(event, cms, tenantId, user, collectionId, entryId);
  }
  if (entryId) return handleCollectionUpdate(event, cms, tenantId, user, collectionId, entryId);
  throw new AppError("Entry ID required for update", 400);
}

async function handleDeleteRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string | undefined,
  url: URL,
) {
  if (entryId === "bulk")
    return handleCollectionBulkDelete(event, cms, tenantId, user, collectionId);
  if (entryId)
    return handleCollectionDelete(event, cms, tenantId, user, url, collectionId, entryId);
  throw new AppError("Entry ID required for delete", 400);
}

async function handleCollectionDrafts(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string | undefined,
  subAction: string | undefined,
  draftAction?: string,
) {
  // `/…/:collectionId/drafts[/:draftId]` vs `/…/:collectionId/:entryId/drafts[/:action]`
  const isDraftsRoot = entryId === "drafts";
  const targetEntryId = isDraftsRoot ? undefined : entryId;
  const draftId = isDraftsRoot ? subAction : undefined;

  const { method } = event.request;

  switch (method) {
    case "GET": {
      if (draftId) throw new AppError("Method not allowed", 405, "METHOD_NOT_ALLOWED");
      const requestedEntryId = targetEntryId || event.url.searchParams.get("entryId") || undefined;
      return successResponse(
        event,
        await cms.drafts.getDraft(collectionId, requestedEntryId, { user, tenantId }),
      );
    }

    case "POST": {
      if (targetEntryId && draftAction === "rollback") {
        const rawRollback =
          (event.locals as { __parsedJsonBody?: unknown })?.__parsedJsonBody ||
          (await event.request.json());
        const rollbackBody =
          rawRollback && typeof rawRollback === "object"
            ? (rawRollback as Record<string, unknown>)
            : {};
        const version = Number(rollbackBody.version);
        if (!Number.isInteger(version) || version < 1) {
          raise(400, "A positive revision version is required", "BAD_REQUEST");
        }
        return successResponse(
          event,
          await cms.drafts.rollbackDraft(collectionId, targetEntryId, version, {
            user,
            tenantId,
          }),
          200,
        );
      }
      if (isDraftsRoot && draftId && event.url.searchParams.get("action") === "promote") {
        // Promotion writes the draft as a live entry — same direct capability
        // as any other publish, not just `collections:write`.
        assertContentPublishAllowed(event, user);
        return successResponse(
          event,
          await cms.drafts.promoteDraft(collectionId, draftId, { user, tenantId }),
          200,
        );
      }
      if (targetEntryId) {
        throw new AppError(
          "Drafts are written at /drafts with an entryId in the body",
          405,
          "METHOD_NOT_ALLOWED",
        );
      }
      if (draftId) throw new AppError("Method not allowed", 405, "METHOD_NOT_ALLOWED");
      const raw =
        (event.locals as { __parsedJsonBody?: unknown })?.__parsedJsonBody ||
        (await event.request.json());
      const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const bodyEntryId =
        typeof body.entryId === "string" && body.entryId.length > 0 ? body.entryId : undefined;
      if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
        throw new AppError("Draft data must be an object", 400, "DRAFT_DATA_REQUIRED");
      }
      return successResponse(
        event,
        await cms.drafts.saveDraft(
          collectionId,
          {
            entryId: bodyEntryId,
            data: body.data as Record<string, unknown>,
            ...(typeof body.status === "string"
              ? { status: body.status as ContentDraft["status"] }
              : {}),
          },
          { user, tenantId },
        ),
        201,
      );
    }

    case "DELETE": {
      const recordDraftDiscard = async (
        action: "draft_discarded" | "entry_drafts_discarded",
        targetId: string,
        discardDraftId: string | null,
      ) => {
        try {
          const { auditService, AuditEventType } = await loadAuditServiceModule();
          await auditService.logEvent({
            action,
            eventType: AuditEventType.DATA_DELETION,
            actorId: (user?._id ?? null) as DatabaseId | null,
            actorEmail: user?.email,
            actorRole: user?.role,
            targetType: "content_draft",
            targetId: targetId as DatabaseId,
            severity: "low",
            tenantId,
            details: {
              collectionId,
              entryId: targetEntryId ?? null,
              draftId: discardDraftId,
            },
            result: "success",
          });
        } catch (auditErr) {
          logger.debug("[Drafts] Audit event failed (non-fatal)", auditErr);
        }
      };

      if (isDraftsRoot) {
        if (!draftId) throw new AppError("Draft id required for delete", 400, "DRAFT_ID_REQUIRED");
        const result = await cms.drafts.discardDraft(collectionId, draftId, { user, tenantId });
        if (result.success) {
          await recordDraftDiscard("draft_discarded", draftId, draftId);
        }
        return successResponse(event, result);
      }
      const result = await cms.drafts.discardDraftsForEntry(collectionId, targetEntryId!, {
        user,
        tenantId,
      });
      if (result.success) {
        await recordDraftDiscard("entry_drafts_discarded", targetEntryId!, null);
      }
      return successResponse(event, result);
    }

    default:
      throw new AppError("Method not allowed", 405, "METHOD_NOT_ALLOWED");
  }
}

// ─── Read Handlers ───────────────────────────────────────────────────────────

export async function handleCollectionList(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  url: URL,
) {
  const includeFields = url.searchParams.get("includeFields") === "true";
  const includeStats = url.searchParams.get("includeStats") === "true";
  const result = await cms.collections.list({
    tenantId,
    includeFields,
    includeStats,
  });
  return url.searchParams.get("raw") === "true"
    ? rawResponse(event, result)
    : successResponse(event, result);
}

/** Supported locale selector on REST collection list reads (`?locale=de`). */
const READ_LOCALE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

function parseReadLocale(url: URL): string | undefined {
  const raw = url.searchParams.get("locale");
  if (raw === null) return undefined;
  const normalized = raw.trim().replace(/_/g, "-").toLowerCase();
  if (!normalized) return undefined;
  if (!READ_LOCALE_PATTERN.test(normalized)) {
    raise(400, `Invalid locale: ${raw}`, "INVALID_LOCALE");
  }
  return normalized;
}

export async function handleCollectionFind(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  url: URL,
) {
  const params = parseCollectionQueryParams(url.searchParams);
  const locale = parseReadLocale(url);
  const bypassEtag = params.bypassCache || url.searchParams.get("refresh") === "true";

  // API-10: `page` is the documented pagination spelling; derive the offset from
  // it when present so `page=2` no longer silently returns page 1. A bare
  // `offset=0` default must not clobber an explicit `page`.
  const rawPage = url.searchParams.get("page");
  const page = rawPage && Number(rawPage) > 0 ? Math.floor(Number(rawPage)) : undefined;
  const offset = page !== undefined ? (page - 1) * params.limit : params.offset;

  const conditional = collectionConditionalGet(event, collectionId, bypassEtag);
  if (conditional instanceof Response) return conditional;

  // Streaming for the largest page the parser can produce or explicit stream requests.
  // The client limit is clamped to MAX_PAGE_SIZE, so "large" is now "at the cap" —
  // the old `> 500` threshold could never be reached and the intent was silently lost.
  // Streamed rows are not locale-mapped by the SDK, so a `?locale=` request takes
  // the buffered path instead of silently returning default-language content.
  const isLargeRequest = params.limit >= MAX_PAGE_SIZE;
  if (!locale && (params.stream || isLargeRequest)) {
    const iteratorPromise = cms.collections.findStreaming(collectionId, {
      tenantId,
      user,
      roles: event.locals.roles,
      limit: params.limit,
      offset,
      sortField: params.sortField,
      sortDirection: params.sortDirection,
      filter: params.filter,
      validateFilter: true,
      publicationFilter: params.publicationFilter,
    });

    if (params.includeCount) {
      const [iterator, countRes] = await Promise.all([
        iteratorPromise,
        cms.collections.count(collectionId, {
          tenantId,
          user,
          roles: event.locals.roles,
          publicationFilter: params.publicationFilter,
        }),
      ]);
      return streamingJsonResponse(iterator, countRes.success ? countRes.data : undefined);
    }
    return streamingJsonResponse(await iteratorPromise, undefined);
  }

  const result = await cms.collections.find(collectionId, {
    tenantId,
    user,
    roles: event.locals.roles,
    limit: params.limit,
    offset,
    // API-10: forward the requested page + count flag so the SDK returns the
    // `pagination` envelope (totalItems/pagesCount) and honours `page`.
    ...(page !== undefined ? { page } : {}),
    includeCount: params.includeCount,
    cursor: params.cursor,
    // First keyset page opts in with `keyset=true`; continuation pages carry
    // `cursor` (which implies keyset). Without either, responses stay
    // byte-identical to the offset shape.
    keyset: params.cursor !== undefined || url.searchParams.get("keyset") === "true",
    sortField: params.sortField,
    sortDirection: params.sortDirection,
    filter: params.filter,
    validateFilter: true,
    publicationFilter: params.publicationFilter,
    bypassCache: params.bypassCache,
    populate: params.populate,
    fields: params.fields,
    ...(locale ? { language: locale } : {}),
  });
  return successResponse(
    event,
    trimListEnvelope(result),
    200,
    resolveCollectionGetHeaders(conditional, user, result, tenantId, collectionId),
  );
}

/**
 * Cursor-streamed collection export. NDJSON/CSV encode one record at a time;
 * JSON uses the existing chunked array stream. Never buffers the full result.
 */
export async function handleCollectionExport(
  _event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  url: URL,
) {
  const params = parseCollectionQueryParams(url.searchParams);
  const format = parseExportFormat(url.searchParams.get("format"));
  const rawLimit = url.searchParams.get("limit");
  const parsedLimit = rawLimit ? Number(rawLimit) : DEFAULT_EXPORT_LIMIT;
  const limit = Math.min(
    Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : DEFAULT_EXPORT_LIMIT),
    MAX_EXPORT_LIMIT,
  );

  const filename = `${sanitizeExportBasename(collectionId)}-${utcDateStamp()}.${exportFileExtension(format)}`;
  const streamPromise = cms.collections.findStreaming(collectionId, {
    tenantId,
    user,
    roles: _event.locals.roles,
    limit,
    offset: params.offset,
    sortField: params.sortField,
    sortDirection: params.sortDirection,
    filter: params.filter,
    validateFilter: true,
    publicationFilter: params.publicationFilter,
  });

  if (format === "json") {
    const iterator = await streamPromise;
    const res = streamingJsonResponse(iterator, undefined, { maxItems: limit });
    res.headers.set(
      "Content-Disposition",
      `attachment; filename="${safeContentDispositionFilename(filename)}"`,
    );
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("X-Export-Format", "json");
    return res;
  }

  const [iterator, schema] = await Promise.all([
    streamPromise,
    cms.collections.getSchema(collectionId, tenantId),
  ]);
  // FieldDefinition includes polymorphic widget placeholders without a
  // db_fieldName — collectExportColumns skips them via optional chaining.
  const columns = collectExportColumns(
    schema?.fields?.map((f) => ({
      db_fieldName: (f as { db_fieldName?: string } | null | undefined)?.db_fieldName,
    })),
  );
  return streamingExportResponse(iterator, {
    format,
    filename,
    columns,
    maxItems: limit,
  });
}

export async function handleCollectionEntry(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string,
) {
  const hasSearch = event.url.search.length > 0;
  let publicationFilter: "published" | "draft" | "all" | undefined;
  let bypassCache = false;
  let populate: string[] | undefined;
  let asOf: string | undefined;
  let refresh = false;
  if (hasSearch) {
    const params = parseCollectionQueryParams(event.url.searchParams);
    publicationFilter = params.publicationFilter;
    bypassCache = params.bypassCache;
    populate = params.populate;
    const rawAsOf = event.url.searchParams.get("asOf")?.trim();
    asOf = rawAsOf && rawAsOf.length > 0 ? rawAsOf : undefined;
    refresh = event.url.searchParams.get("refresh") === "true";
  }
  const bypassEtag = Boolean(asOf) || bypassCache || refresh;
  const conditional = collectionConditionalGet(event, collectionId, bypassEtag);
  if (conditional instanceof Response) return conditional;
  const result = await cms.collections.findById(collectionId, entryId, {
    tenantId,
    user,
    roles: event.locals.roles,
    publicationFilter,
    bypassCache: Boolean(asOf) || bypassCache,
    populate,
    ...(asOf ? { asOf } : {}),
  });
  // API-11: a confirmed miss is a 404, not a 200 with `data: null`.
  if (result?.success && (result.data === null || result.data === undefined)) {
    raise(404, `Entry ${entryId} was not found in ${collectionId}.`, "NOT_FOUND");
  }
  // Same shared trim as the warm read lane's MISS rebuild — the
  // BENCH_VERIFY_RAW=1 byte-identity gate compares both transports for the
  // same request, so the point-read payload must be shaped in exactly one
  // place. `trimPointReadEnvelope` copies, so the SDK request cache / L2
  // entries (which hold this very envelope) never see the trimmed row.
  const headers =
    resolveCollectionGetHeaders(conditional, user, result, tenantId, collectionId, entryId) ?? {};
  if (asOf) {
    headers["Cache-Control"] = "private, no-store";
    const metaVer = (result?.data as { _revisionVersion?: unknown } | null | undefined)
      ?._revisionVersion;
    if (metaVer !== undefined && metaVer !== null) {
      headers["X-Svelty-AsOf-Version"] = String(metaVer);
    }
  }
  return successResponse(event, trimPointReadEnvelope(result), 200, headers);
}

// ─── Write Handlers ──────────────────────────────────────────────────────────

/**
 * THE content write/delete gate.
 *
 * Every collection mutation below asks `can()` — the single decision function in
 * `@src/databases/auth/can` — instead of calling `hasPermissionWithRoles`
 * directly, so the mask, the string grants, the revocation epochs and the
 * scope (`any` / `own` / `section:<id>`) are decided in exactly one place.
 *
 * Cost shape: an unscoped grant is answered from the session mask in one
 * register test — no row read. Only when the actor holds an `own`-scoped grant
 * (`collection:write!own`) does this read the row's `createdBy` and ask again
 * with `scope: "own"`, so a role that must be limited to its own rows does not
 * pay a read for tenants, admins, or editors that hold the unscoped grant.
 *
 * `collectionId` is passed as the section, so a `!section:<id>` grant is honoured
 * on the same path.
 */
async function assertCollectionPermission(args: {
  event: RequestEvent;
  cms: LocalCMS;
  tenantId: DatabaseId;
  user: HandlerUser;
  permissionId: string;
  collectionId: string;
  /** Entry being mutated. Omitted for a create. */
  entryId?: string;
  /** For a create: the owner the new row will carry (the actor). */
  createOwnerId?: string | null;
  /** The CRUD action being authorised, used to consult the per-collection matrix. */
  matrixAction?: CollectionPermissionAction;
}): Promise<void> {
  const { event, cms, tenantId, user, permissionId, collectionId, entryId, matrixAction } = args;
  const tenant = tenantId ? String(tenantId) : null;
  // The handler's `tenantId` is the request's resolved tenant (set by the auth
  // hooks); it is authoritative for this actor, so the decision is scoped to it
  // rather than to a possibly-unset `locals.tenantId`.
  const actor = {
    ...actorFromLocals(event.locals as Parameters<typeof actorFromLocals>[0]),
    tenantId: tenant,
  };

  // A matrix grant (if requested) runs only after RBAC has passed, so the
  // per-collection restriction is an additional layer, never a substitute.
  const allowWithMatrix = (): Promise<void> =>
    matrixAction
      ? assertCollectionMatrix({ event, cms, tenantId, user, collectionId, action: matrixAction })
      : Promise.resolve();

  // Tenant-wide grant (the common case): mask / unscoped string grant.
  if (can(actor, permissionId, { tenantId: tenant, sectionId: collectionId })) {
    return allowWithMatrix();
  }

  // Row-scoped grants: only pay the owner read when the actor holds one.
  if (holdsScopedGrant(actor, permissionId, "own")) {
    const ownerId = entryId
      ? await loadEntryOwnerId(cms, collectionId, entryId, tenantId, user)
      : (args.createOwnerId ?? null);
    if (
      can(actor, permissionId, { scope: "own", ownerId, tenantId: tenant, sectionId: collectionId })
    ) {
      return allowWithMatrix();
    }
  }

  // Section-scoped grants (`collection:write!section:blog`).
  if (holdsScopedGrant(actor, permissionId, `section:${collectionId}`)) {
    if (
      can(actor, permissionId, {
        scope: `section:${collectionId}`,
        tenantId: tenant,
        sectionId: collectionId,
      })
    ) {
      return allowWithMatrix();
    }
  }

  logger.warn(
    `[collections] User "${user?._id || user?.email || "anonymous"}" denied ${permissionId} on "${collectionId}"${
      entryId ? ` entry "${entryId}"` : ""
    }`,
  );
  raise(403, "Forbidden: insufficient permission for this content operation", "FORBIDDEN");
}

/**
 * Enforce the per-collection role permission matrix (`collection.permissions`)
 * on top of RBAC. Called after `can()` has already passed; the matrix can only
 * further deny. Admins are exempt, and a collection with no matrix (or with the
 * legacy `read/create/write/delete` shape) is left to RBAC exactly as before.
 */
async function assertCollectionMatrix(args: {
  event: RequestEvent;
  cms: LocalCMS;
  tenantId: DatabaseId;
  user: HandlerUser;
  collectionId: string;
  action: CollectionPermissionAction;
}): Promise<void> {
  const { event, cms, tenantId, user, collectionId, action } = args;

  const schema =
    peekReadySchema(tenantId, collectionId) ??
    ((await cms.collections.getSchema(collectionId, tenantId)) as Schema | null);
  assertCollectionMatrixAllowsForActor(
    schema?.permissions,
    { user, roles: (event.locals as { roles?: Role[] }).roles, system: false },
    action,
    collectionId,
  );
}

/** Reads the row owner (`createdBy`) for an `own`-scoped decision. */
async function loadEntryOwnerId(
  cms: LocalCMS,
  collectionId: string,
  entryId: string,
  tenantId: DatabaseId,
  user: HandlerUser,
): Promise<string | null> {
  try {
    const row = await cms.collections.findById(collectionId, entryId, {
      tenantId,
      user,
    });
    const owner = (row as { data?: { createdBy?: unknown } } | null | undefined)?.data?.createdBy;
    return owner === undefined || owner === null || owner === "" ? null : String(owner);
  } catch {
    // An unreadable row must not turn into a grant.
    return null;
  }
}

/**
 * Shared pre-validation for bulk update payloads (Array<{ id: string; data: Record }>).
 * Enforces field constraints on each entry's `.data` portion (null row stripping
 * and maxLength truncation) in a single pass. Sanitization is intentionally NOT
 * applied here — bulk update validation must not change sanitization behavior today.
 */
async function validateBulkUpdatePayload(
  cms: LocalCMS,
  collectionId: string,
  tenantId: DatabaseId,
  updates: BulkUpdateEntry[],
  preloadedSchema?: Schema | null,
): Promise<BulkUpdateEntry[]> {
  const schema =
    preloadedSchema !== undefined
      ? preloadedSchema
      : (peekReadySchema(tenantId, collectionId) ??
        ((await cms.collections.getSchema(collectionId, tenantId)) as Schema | null));
  if (!schema?.fields) return updates;

  const prepSchema = schema as unknown as Parameters<typeof prepareCollectionFields>[1];
  return updates.map((entry) => ({
    ...entry,
    data: prepareCollectionFields(entry.data, prepSchema, { constraints: true }),
  }));
}

export async function handleCollectionCreate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
) {
  if (readIdempotencyKey(event.request)) {
    const locals = event.locals as unknown as { __parsedJsonBody?: unknown };
    const rawJson =
      locals.__parsedJsonBody !== undefined
        ? locals.__parsedJsonBody
        : PROFILE_WRITE_ENABLED
          ? await profileSpan("handler:json", () => readJsonBody(event))
          : await readJsonBody(event);
    locals.__parsedJsonBody = rawJson;
    return runIdempotentPost(event, tenantId, user, rawJson, () =>
      executeCollectionCreate(event, cms, tenantId, user, collectionId),
    );
  }
  return executeCollectionCreate(event, cms, tenantId, user, collectionId);
}

/**
 * Parse a JSON request body, mapping a parse failure to 400 instead of a 500
 * `SYNTAXERROR` envelope (API-01).
 */
async function readJsonBody(event: RequestEvent): Promise<unknown> {
  try {
    return await event.request.json();
  } catch {
    raise(400, "Invalid JSON body in request", "BAD_REQUEST");
  }
}

type CollectionWriteBodyCache = {
  __parsedJsonBody?: unknown;
  __collectionWriteBodyText?: string;
};

/**
 * Read a collection mutation body once. The warm write lane reads and scans
 * the body before dispatch and primes `locals.__parsedJsonBody` /
 * `locals.__collectionWriteBodyText`; a cached raw text is parsed on first use.
 * Cold requests fall back to the request stream with the same 400 mapping, so
 * warm and cold invalid-JSON failures match and the consumed stream is never
 * re-read.
 */
export async function readCollectionWriteBody(event: RequestEvent): Promise<unknown> {
  const locals = event.locals as unknown as CollectionWriteBodyCache | undefined;
  if (locals && locals.__parsedJsonBody !== undefined) {
    return locals.__parsedJsonBody;
  }
  const cachedText = locals?.__collectionWriteBodyText;
  if (typeof cachedText === "string") {
    try {
      const parsed = JSON.parse(cachedText) as unknown;
      if (locals) locals.__parsedJsonBody = parsed;
      return parsed;
    } catch {
      raise(400, "Invalid JSON body in request", "BAD_REQUEST");
    }
  }
  return readJsonBody(event);
}

/**
 * Accept only plain JSON objects (or, for create, a non-empty array of them).
 *
 * Previously a string/`null`/number body reached `Object.assign` and was stored
 * one key per character (`"QA"` → `{"0":"Q","1":"A"}`), and `[]` silently
 * returned 201 without writing anything (API-01).
 */
const isPlainWriteObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function assertWritePayloadShape(rawData: unknown, allowArray: boolean): void {
  if (Array.isArray(rawData)) {
    if (!allowArray || rawData.length === 0 || !rawData.every(isPlainWriteObject)) {
      raise(
        400,
        "Request body must be a JSON object or a non-empty array of objects.",
        "BAD_REQUEST",
      );
    }
    return;
  }

  if (!isPlainWriteObject(rawData)) {
    raise(400, "Request body must be a JSON object.", "BAD_REQUEST");
  }
}

/** Bulk verbs expect a non-empty array of objects; anything else is a 400, not a 500. */
function assertBulkArrayPayload(rawData: unknown): asserts rawData is Record<string, unknown>[] {
  if (!Array.isArray(rawData) || rawData.length === 0 || !rawData.every(isPlainWriteObject)) {
    raise(400, "Request body must be a non-empty array of objects.", "BAD_REQUEST");
  }
}

async function executeCollectionCreate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
) {
  await assertCollectionPermission({
    event,
    cms,
    tenantId,
    user,
    permissionId: "collections:write",
    collectionId,
    // A created row is stamped `createdBy: user._id`, so an `own`-scoped grant
    // ("you may create rows you own") is decided without reading anything.
    createOwnerId: user?._id ? String(user._id) : null,
    matrixAction: "create",
  });

  const rawData = unwrapWritePayload(
    event.locals?.__parsedJsonBody ||
      (PROFILE_WRITE_ENABLED
        ? await profileSpan("handler:json", () => readJsonBody(event))
        : await readJsonBody(event)),
  );
  assertWritePayloadShape(rawData, true);

  const publishItems = Array.isArray(rawData) ? rawData : [rawData];
  if (publishItems.some(isPublishPayload)) assertContentPublishAllowed(event, user);

  if (Array.isArray(rawData)) {
    const result = await cms.collections.bulkCreate(collectionId, rawData, {
      user: user!,
      tenantId,
    });
    // API-02: a failed bulk insert must never answer 201 "created".
    if (result?.success === false) {
      raise(
        writeFailureStatus(result),
        result.message || "Failed to create entries",
        result.error?.code || "CREATE_FAILED",
      );
    }
    return successResponse(event, result, 201);
  }

  const isMinimal = prefersMinimalReturn(event.request.headers.get("prefer"), event.url);

  // 📝 PUBLISH PROMOTION: a publish replaces the submitted form with the author's
  // staged draft (autosave sink). The draft is the source of truth for the fields
  // it staged; no live row is written from the payload in that case. Without a
  // draft the historical create path below is untouched.
  if (isPublishWrite(rawData)) {
    const promoted = await promoteStagedDraft(cms, collectionId, undefined, tenantId, user);
    if (promoted) {
      if (promoted.success && isMinimal) return minimalWriteAck(event, promoted, 201);
      return successResponse(event, promoted, 201);
    }
  }

  const result = PROFILE_WRITE_ENABLED
    ? await profileSpan("handler:namespace.create", () =>
        cms.collections.create(collectionId, rawData, {
          user: user!,
          tenantId,
          ...(isMinimal ? { skipReturning: true } : {}),
        }),
      )
    : await cms.collections.create(collectionId, rawData, {
        user: user!,
        tenantId,
        ...(isMinimal ? { skipReturning: true } : {}),
      });

  // Ensure workflow enrolment completes before returning 201 for API-created
  // entries on workflow-governed collections (idempotent with schedulePostWrite;
  // zero DB overhead when workflowKnownAbsent is cached).
  // API-02: the adapter reported a failed insert (duplicate _id, over-long
  // slug, …). Surface the reason as a 4xx instead of a 201 with an empty _id.
  if (result?.success === false) {
    raise(
      writeFailureStatus(result),
      result.message || "Failed to create entry",
      result.error?.code || "CREATE_FAILED",
    );
  }

  const createdId =
    (result?.data as { _id?: string } | undefined)?._id ??
    (result as { id?: string } | undefined)?.id;
  if (result?.success && createdId) {
    const tid = tenantId ? String(tenantId) : undefined;
    const schema =
      peekReadySchema(tenantId, collectionId) ??
      ((await cms.collections.getSchema(collectionId, tenantId)) as Schema | null);
    const wfCollectionId = String(schema?._id ?? collectionId);
    if (!workflowKnownAbsent(wfCollectionId, tid)) {
      try {
        const wfService = await getWorkflowServiceLazy();
        await wfService.initializeWorkflow(String(createdId), wfCollectionId, tid);
      } catch (err) {
        logger.warn(
          `[Collections] Workflow enrolment failed for ${wfCollectionId}/${createdId}:`,
          err,
        );
      }
    }
  }

  // RFC 7240: `Prefer: return=minimal` asks for a status-only ack with created ID.
  if (result?.success && isMinimal) {
    return minimalWriteAck(event, result, 201);
  }

  if (!PROFILE_WRITE_ENABLED) return successResponse(event, result, 201);

  const end = profileMark("handler:successResponse");
  const res = successResponse(event, result, 201);
  end();
  return res;
}

export async function handleCollectionUpdate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string,
) {
  await assertCollectionPermission({
    event,
    cms,
    tenantId,
    user,
    permissionId: "collections:write",
    collectionId,
    entryId,
    matrixAction: "update",
  });

  // 🚀 SKIP DOUBLE SCHEMA FETCH: validateWritePayload resolves the schema,
  // then cms.collections.update() resolves it AGAIN internally. The namespace
  // already does sanitization, numeric range validation, and hook processing —
  // the handler's pre-validation was pure duplication costing ~0.5ms per update.
  const rawData = unwrapWritePayload(
    event.locals?.__parsedJsonBody ||
      (PROFILE_WRITE_ENABLED
        ? await profileSpan("handler:json", () => readJsonBody(event))
        : await readJsonBody(event)),
  );
  assertWritePayloadShape(rawData, false);

  // API-04: taking a live entry offline is a publication decision too. The
  // publish branch below only covers publish statuses, so an editor could
  // otherwise flip a published page to draft (or "unpublish") in a normal PATCH.
  const requestedStatus =
    rawData && typeof rawData === "object" && !Array.isArray(rawData)
      ? (rawData as Record<string, unknown>).status
      : undefined;
  if (typeof requestedStatus === "string" && !hasContentPublishPermission(event, user)) {
    if (isOfflineTransition(requestedStatus)) {
      const existing = await cms.collections.findById(collectionId, entryId, {
        tenantId,
        user: user!,
        system: true,
      });
      const existingStatus = String(
        (existing?.data as { status?: string } | undefined)?.status ?? "",
      );
      if (existingStatus !== "" && isLiveStatusValue(existingStatus)) {
        assertContentPublishAllowed(event, user);
      }
    }
  }
  let writeData = rawData;
  if (isPublishWrite(rawData)) {
    if (!hasContentPublishPermission(event, user)) {
      // Allow non-admin editors to save content edits on an ALREADY-PUBLISHED
      // entry under a `gatePublication` workflow: strip the echoed `status` so
      // `cms.collections.update()` routes the edit into its review-draft staging
      // path instead of rejecting with 403. Direct publishing of unpublished
      // entries remains strictly blocked.
      let stagePublishedEdit = false;
      const tid = tenantId ? String(tenantId) : undefined;
      const schema =
        peekReadySchema(tenantId, collectionId) ??
        ((await cms.collections.getSchema(collectionId, tenantId)) as Schema | null);
      const wfCollectionId = String(schema?._id ?? collectionId);
      if (!workflowKnownAbsent(wfCollectionId, tid)) {
        try {
          const wfService = await getWorkflowServiceLazy();
          const wf = await wfService.getWorkflowForCollection(wfCollectionId, tid);
          if (wf?.gatePublication === true) {
            const existing = await cms.collections.findById(collectionId, entryId, {
              tenantId,
              user: user!,
              system: true,
            });
            const existingStatus = (existing?.data as { status?: string } | undefined)?.status;
            if (
              existing?.success &&
              (existingStatus === "publish" || existingStatus === "published")
            ) {
              stagePublishedEdit = true;
            }
          }
        } catch (err) {
          logger.debug("[Collections] gatePublication staging check failed:", err);
        }
      }
      if (stagePublishedEdit && rawData && typeof rawData === "object" && !Array.isArray(rawData)) {
        const rest = { ...(rawData as Record<string, unknown>) };
        delete rest.status;
        writeData = rest;
      } else {
        assertContentPublishAllowed(event, user);
      }
    }
  }
  const isMinimal = prefersMinimalReturn(event.request.headers.get("prefer"), event.url);
  const expectedVersion = extractExpectedVersion(event, writeData);
  // 🔭 FIELD PROJECTION: `?fields=_id,count,updatedAt` prunes the UPDATE's
  // RETURNING read-back to the requested columns — a caller that only needs
  // the changed fields skips re-reading (and de-TOASTing) the JSON `data`
  // blob on every update. Minimal acks already skip RETURNING entirely, so
  // the projection only applies to the full-representation path.
  const projection =
    !isMinimal && event.url.search.length > 0
      ? parseCollectionQueryParams(event.url.searchParams).fields
      : undefined;
  const writeOptions = {
    user: user!,
    tenantId,
    ...(isMinimal ? { skipReturning: true } : {}),
    ...(projection ? { fields: projection } : {}),
    ...(expectedVersion !== null && expectedVersion !== undefined && expectedVersion !== ""
      ? { expectedVersion }
      : {}),
  };

  // 📝 PUBLISH PROMOTION: prefer the author's staged draft over the submitted
  // form. `expectedVersion` still applies (optimistic locking is part of
  // "exactly as today"); the SDK raises 409 before writing if the row moved.
  if (isPublishWrite(writeData)) {
    const promoted = await promoteStagedDraft(cms, collectionId, entryId, tenantId, user, {
      expectedVersion,
    });
    if (promoted) {
      if (promoted.success && isMinimal) return minimalWriteAck(event, promoted, 200);
      return successResponse(event, promoted);
    }
  }

  const result = PROFILE_WRITE_ENABLED
    ? await profileSpan("handler:namespace.update", () =>
        cms.collections.update(collectionId, entryId, writeData, writeOptions),
      )
    : await cms.collections.update(collectionId, entryId, writeData, writeOptions);

  // API-11: a PATCH that matched no row is a 404, never a 200 echoing the id.
  if (result?.success === false && isNotFoundResult(result)) {
    raise(404, `Entry ${entryId} was not found in ${collectionId}.`, "NOT_FOUND");
  }

  // RFC 7240: `Prefer: return=minimal` asks for a status-only ack. The default body is the
  // whole merged document (~3.5 KB for a partial PATCH on the competitive update lane),
  // which is 82x what a caller that only needs "it worked" puts on the wire. The write
  // itself, its validation and its hooks are unchanged; only the representation is dropped.
  if (result?.success && isMinimal) {
    return minimalWriteAck(event, result, 200, entryId);
  }

  if (!PROFILE_WRITE_ENABLED) return successResponse(event, result);

  const end = profileMark("handler:successResponse");
  const res = successResponse(event, result);
  end();
  return res;
}

export async function handleCollectionDelete(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  url: URL,
  collectionId: string,
  entryId: string,
) {
  // The same `collections:write` capability the endpoint map requires for
  // DELETE — decided here through `can()` so an `own`/`section:` grant is
  // honoured (and a row the actor does not own is refused).
  await assertCollectionPermission({
    event,
    cms,
    tenantId,
    user,
    permissionId: "collections:write",
    collectionId,
    entryId,
    matrixAction: "delete",
  });

  const permanent = url.searchParams.get("permanent") === "true";
  assertContentDeleteAllowed(event, user);
  if (permanent) assertPermanentDeleteAllowed(event, user);
  const result = await cms.collections.delete(collectionId, entryId, {
    user: user!,
    tenantId,
    permanent,
  });
  // API-11: a DELETE that matched no row is a 404, never a 200 "deleted".
  if (result?.success === false && isNotFoundResult(result)) {
    raise(404, `Entry ${entryId} was not found in ${collectionId}.`, "NOT_FOUND");
  }
  return successResponse(event, result);
}

// ─── Warm Cache Handler ──────────────────────────────────────────────────────

/** POST /api/collections/warm-cache — batch pre-load entry payloads for edit mode. */
export async function handleCollectionWarmCache(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  const body = (await event.request.json()) as {
    collectionId?: string;
    entryIds?: string[];
  };

  const { collectionId, entryIds } = body;
  if (!collectionId || !Array.isArray(entryIds) || entryIds.length === 0) {
    throw new AppError("collectionId and entryIds[] are required", 400);
  }
  if (entryIds.length > 20) {
    throw new AppError("warm-cache supports at most 20 entryIds per request", 400);
  }

  // Single bulk query instead of N individual lookups
  const tableName = collectionTableName(collectionId);
  const bulkResult = await cms.db.crud.findMany(
    tableName,
    { _id: { $in: entryIds as DatabaseId[] } },
    { tenantId, limit: entryIds.length },
  );

  // Fire-and-forget cache backfill
  if (bulkResult.success && Array.isArray(bulkResult.data)) {
    // Mirror the SDK read path exactly: the point-read key is produced by
    // buildFindCacheKey (tenant-prefixed `collection:{id}:find:id:{id}`) and the
    // cached payload is the row ARRAY the read path stores (`result.data`).
    // Writing the raw doc, or a key without the tenant prefix, is a guaranteed miss.
    const tags = buildCollectionCacheTags(collectionId);
    for (const doc of bulkResult.data) {
      if (!doc?._id) continue;
      const cacheKey = buildFindCacheKey({
        schemaId: collectionId,
        tenantId,
        filter: { _id: doc._id },
        query: { _id: doc._id },
        limit: 50,
        offset: 0,
        sort: undefined,
        decodedCursor: null,
        effectiveFilter: "all",
        skipRequestCache: false,
        bypassCache: false,
        options: {},
      });
      if (!cacheKey) continue;
      // Same TTL/category as the SDK find() write (`ttl || 180`, CONTENT).
      cacheService.set(cacheKey, [doc], 180, tenantId, CacheCategory.CONTENT, tags).catch(() => {});
    }
  }

  return successResponse(event, {
    warmed: entryIds.length,
    collectionId,
    success: true,
  });
}

// ─── Bulk Operation Handlers ─────────────────────────────────────────────────

export async function handleCollectionBulkCreate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
) {
  const rawData: unknown = await readCollectionWriteBody(event);
  assertBulkArrayPayload(rawData);
  await assertCollectionMatrix({ event, cms, tenantId, user, collectionId, action: "create" });
  if (rawData.some(isPublishPayload)) {
    assertContentPublishAllowed(event, user);
  }
  return successResponse(
    event,
    await cms.collections.bulkCreate(collectionId, rawData, {
      user: user!,
      tenantId,
    }),
    201,
  );
}

export async function handleCollectionBulkUpdate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
) {
  const payload: unknown = await readCollectionWriteBody(event);
  assertBulkArrayPayload(payload);
  await assertCollectionMatrix({ event, cms, tenantId, user, collectionId, action: "update" });
  const publishing = payload.some((entry) => isPublishPayload((entry as { data?: unknown })?.data));
  if (publishing) assertContentPublishAllowed(event, user);
  if (payload.length > MAX_BULK_ITEMS) {
    throw new AppError(
      `Bulk update limit exceeded: ${payload.length} items. Maximum is ${MAX_BULK_ITEMS}.`,
      413,
    );
  }

  // 🛡️ BULK UPDATE DELETE GUARD: Prevent bypassing disableBulkDelete via bulk update
  const schema = (await cms.collections.getSchema(collectionId, tenantId)) as Schema | null;
  const hasDeleteIntent =
    Array.isArray(payload) &&
    payload.some(
      (entry: { data?: Record<string, unknown> }) =>
        entry.data?._deleted === true ||
        entry.data?.status === "deleted" ||
        entry.data?.status === "trashed",
    );

  if (schema?.disableBulkDelete && hasDeleteIntent) {
    throw new AppError(
      `Bulk delete is disabled for collection "${schema.name || collectionId}". Use individual delete instead.`,
      403,
      "BULK_DELETE_DISABLED",
    );
  }

  // 🛡️ Permission check: verify delete permission when bulk update includes deletion markers
  if (hasDeleteIntent && user) {
    await assertCollectionMatrix({ event, cms, tenantId, user, collectionId, action: "delete" });
    // One decision function: the mask fast path for a live session, string
    // grants for an epoch-stale one. `content:delete` is the capability the
    // catalog grants to developer + editor; reviewer and guest do not hold it.
    const canDelete = can(
      actorFromLocals(event.locals as Parameters<typeof actorFromLocals>[0]),
      "content:delete",
      { tenantId: tenantId ? String(tenantId) : null, sectionId: collectionId },
    );
    if (!canDelete) {
      logger.warn(
        `[handleCollectionBulkUpdate] User "${user._id || user.email}" attempted bulk update with delete intent on "${collectionId}" without permission`,
      );
      throw new AppError(
        "You do not have permission to perform bulk delete operations via bulk update",
        403,
        "FORBIDDEN",
      );
    }
  }

  // Validate field constraints and strip null rows from each entry's data (reusing fetched schema)
  const validPayload = Array.isArray(payload)
    ? await validateBulkUpdatePayload(
        cms,
        collectionId,
        tenantId,
        payload as BulkUpdateEntry[],
        schema,
      )
    : (payload as BulkUpdateEntry[]);

  return successResponse(
    event,
    await cms.collections.bulkUpdate(collectionId, validPayload, {
      user: user!,
      tenantId,
    }),
  );
}

export async function handleCollectionBulkDelete(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
) {
  const payload: unknown = await readJsonBody(event);
  const ids = extractEntryIds(payload);
  const permanent = Boolean(
    payload &&
    !Array.isArray(payload) &&
    typeof payload === "object" &&
    (payload as { permanent?: unknown }).permanent === true,
  );
  return runBulkDelete(event, cms, tenantId, user, collectionId, ids, permanent);
}

/**
 * POST /api/collections/:id/batch  `{ action: "delete"|"clone"|"status", entryIds, status? }`
 * POST /api/collections/:id/batch-clone `{ entries }` or `{ entryIds }`
 *
 * Previously these URLs fell through to create(), so delete/clone/status
 * inserted a new document instead of mutating the selected rows.
 */
export async function handleCollectionBatchAction(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string,
) {
  const rawBody = await readCollectionWriteBody(event);
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
  const action =
    entryId === "batch-clone"
      ? "clone"
      : typeof body.action === "string"
        ? body.action.toLowerCase()
        : "";

  if (!action) {
    throw new AppError(
      'Batch action required. Expected { action: "delete" | "clone" | "status" | "update", entryIds }',
      400,
    );
  }

  if (action === "delete") {
    return runBulkDelete(
      event,
      cms,
      tenantId,
      user,
      collectionId,
      extractEntryIds(body),
      body.permanent === true,
    );
  }

  if (action === "status") {
    const ids = extractEntryIds(body);
    const status = body.status;
    if (typeof status !== "string" || !status) {
      throw new AppError("status is required for batch status updates", 400);
    }
    return runBulkStatusUpdate(event, cms, tenantId, user, collectionId, ids, status, body);
  }

  if (action === "clone") {
    return runBulkClone(event, cms, tenantId, user, collectionId, body);
  }

  if (action === "update" || action === "edit") {
    const ids = extractEntryIds(body);
    if (ids.length === 0) {
      throw new AppError("entryIds[] is required for bulk update", 400);
    }
    if (ids.length > MAX_BULK_ITEMS) {
      throw new AppError(
        `Bulk update limit exceeded: ${ids.length} items. Maximum is ${MAX_BULK_ITEMS}.`,
        413,
      );
    }
    const data = (body.data || body.fields || body.payload || {}) as Record<string, unknown>;
    if (isPublishPayload(data)) assertContentPublishAllowed(event, user);
    const hasDeleteIntent =
      data._deleted === true || data.status === "deleted" || data.status === "trashed";
    if (hasDeleteIntent) {
      const schema = (await cms.collections.getSchema(collectionId, tenantId)) as Schema | null;
      if (schema?.disableBulkDelete) {
        raise(
          403,
          `Bulk delete is disabled for collection "${schema.name || collectionId}". Use individual delete instead.`,
          "BULK_DELETE_DISABLED",
        );
      }
      assertContentDeleteAllowed(event, user);
    }
    const updates = ids.map((id) => ({ id, data: { ...data } }));
    return successResponse(
      event,
      await cms.collections.bulkUpdate(collectionId, updates, {
        user: user!,
        tenantId,
        roles: event.locals.roles,
      }),
    );
  }

  throw new AppError(`Unsupported batch action: ${action}`, 400);
}

const UNPUBLISH_STATUSES = new Set(["unpublish", "unpublished"]);

/** Stored statuses that mean the row is live (the workflow's `approved` included). */
function isLiveStatusValue(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized === "publish" || normalized === "published" || normalized === "approved";
}

/**
 * Statuses that take an entry offline. Writing one of these to a live row is a
 * publication decision (API-04), so it needs `content:publish` exactly like the
 * `published → draft` branch in `handleCollectionUpdate`.
 */
function isOfflineTransition(status: string): boolean {
  const normalized = status.toLowerCase();
  return (
    UNPUBLISH_STATUSES.has(normalized) ||
    normalized === "draft" ||
    normalized === "trashed" ||
    normalized === "deleted"
  );
}

/**
 * Enforce `content:publish` when a status write hides a currently-live entry.
 * Non-live rows keep the plain write permission, so an editor can still move a
 * draft around. One batched read, only for callers without publish rights.
 */
async function assertOfflineStatusAllowed(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryIds: string[],
  status: string,
): Promise<void> {
  if (hasContentPublishPermission(event, user) || !isOfflineTransition(status)) return;
  const rows = await cms.collections.findByIds(collectionId, entryIds, { tenantId });
  const data = rows?.success && Array.isArray(rows.data) ? rows.data : [];
  const hidesLiveRow = data.some((row) => {
    const rowStatus = String((row as { status?: unknown } | null)?.status ?? "");
    return rowStatus !== "" && isLiveStatusValue(rowStatus);
  });
  if (hidesLiveRow) assertContentPublishAllowed(event, user);
}

function requiresPublishPermission(status: string): boolean {
  const normalized = status.toLowerCase();
  return PUBLISH_STATUSES.has(normalized) || UNPUBLISH_STATUSES.has(normalized);
}

/** PATCH /api/collections/:id/:entryId/status — single or `{ entries: ids[] }` bulk. */
export async function handleCollectionStatusUpdate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string,
) {
  const rawBody = await readCollectionWriteBody(event);
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as Record<string, unknown>;
  const status = body.status;
  if (typeof status !== "string" || !status) {
    throw new AppError("status is required", 400);
  }
  if (requiresPublishPermission(status)) assertContentPublishAllowed(event, user);

  const ids = extractEntryIds(body);
  if (ids.length > 0) {
    return runBulkStatusUpdate(event, cms, tenantId, user, collectionId, ids, status, body);
  }
  await assertOfflineStatusAllowed(event, cms, tenantId, user, collectionId, [entryId], status);

  const extra = extraStatusFields(body);
  const minimal = prefersMinimalReturn(event.request.headers.get("prefer"), event.url);
  const result = await cms.collections.update(
    collectionId,
    entryId,
    { status, ...extra },
    { user, tenantId, ...(minimal ? { skipReturning: true } : {}) },
  );
  if (minimal && result?.success) {
    return fastSuccessResponse(event, `{"_id":${JSON.stringify(entryId)}}`, { _id: entryId }, 200);
  }
  return successResponse(event, result);
}

const STATUS_SKIP_FIELDS = new Set([
  "action",
  "entryIds",
  "ids",
  "entries",
  "status",
  "data",
  "tenantId",
  "role",
  "isAdmin",
  "permissions",
  "password",
  "secret",
  "token",
  "hash",
  "_id",
  "_collection",
  "createdAt",
  "createdBy",
  "updatedAt",
  "updatedBy",
]);

function extraStatusFields(body: Record<string, unknown>): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!STATUS_SKIP_FIELDS.has(key)) extra[key] = value;
  }
  return extra;
}

async function runBulkDelete(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  ids: string[],
  permanent = false,
) {
  if (ids.length === 0) {
    throw new AppError("entryIds[] is required for bulk delete", 400);
  }
  if (ids.length > MAX_BULK_ITEMS) {
    throw new AppError(
      `Bulk delete limit exceeded: ${ids.length} items. Maximum is ${MAX_BULK_ITEMS}.`,
      413,
    );
  }
  assertContentDeleteAllowed(event, user);
  if (permanent) assertPermanentDeleteAllowed(event, user);

  // Bulk delete is a tenant-wide operation on many rows at once, so it requires
  // the unscoped `collections:write` grant (`can()` refuses to guess an owner
  // for each id). An `own`-only actor deletes row by row instead.
  await assertCollectionPermission({
    event,
    cms,
    tenantId,
    user,
    permissionId: "collections:write",
    collectionId,
    matrixAction: "delete",
  });
  // Schema disableBulkDelete + tenant-scoped DELETE/UPDATE WHERE _id IN (...) live in the SDK.
  // `permanent: false` = move to Trash (soft delete), the default for the UI.
  return successResponse(
    event,
    await cms.collections.bulkDelete(collectionId, ids, {
      user: user!,
      tenantId,
      permanent,
    }),
  );
}

async function runBulkStatusUpdate(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  ids: string[],
  status: string,
  body: Record<string, unknown>,
) {
  if (ids.length === 0) {
    throw new AppError("entryIds[] is required for bulk status updates", 400);
  }
  if (ids.length > MAX_BULK_ITEMS) {
    throw new AppError(
      `Bulk update limit exceeded: ${ids.length} items. Maximum is ${MAX_BULK_ITEMS}.`,
      413,
    );
  }
  await assertCollectionMatrix({ event, cms, tenantId, user, collectionId, action: "update" });

  if (requiresPublishPermission(status)) assertContentPublishAllowed(event, user);
  else await assertOfflineStatusAllowed(event, cms, tenantId, user, collectionId, ids, status);

  const extra = extraStatusFields(body);
  const lowerStatus = status.toLowerCase();
  if (lowerStatus === "deleted" || lowerStatus === "trashed" || extra._deleted === true) {
    await assertCollectionMatrix({ event, cms, tenantId, user, collectionId, action: "delete" });
    const schema = (await cms.collections.getSchema(collectionId, tenantId)) as Schema | null;
    if (schema?.disableBulkDelete) {
      raise(
        403,
        `Bulk delete is disabled for collection "${schema.name || collectionId}". Use individual delete instead.`,
        "BULK_DELETE_DISABLED",
      );
    }
    assertContentDeleteAllowed(event, user);
  }

  const updates = ids.map((id) => ({
    id,
    data: { status, ...extra },
  }));

  return successResponse(
    event,
    await cms.collections.bulkUpdate(collectionId, updates, {
      user: user!,
      tenantId,
      roles: event.locals.roles,
    }),
  );
}

async function runBulkClone(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  body: Record<string, unknown>,
) {
  await assertCollectionMatrix({ event, cms, tenantId, user, collectionId, action: "create" });
  let clones: Record<string, unknown>[] = [];

  if (Array.isArray(body.entries) && body.entries.length > 0) {
    if (body.entries.length > MAX_BULK_ITEMS) {
      raise(
        413,
        `Bulk clone limit exceeded: ${body.entries.length} items. Maximum is ${MAX_BULK_ITEMS}.`,
      );
    }
    clones = body.entries.map((entry) => {
      const row = { ...(entry as Record<string, unknown>) };
      delete row._id;
      delete row.createdAt;
      delete row.updatedAt;
      if (!row.status) row.status = StatusTypes.draft;
      return row;
    });
  } else {
    const ids = extractEntryIds(body);
    if (ids.length === 0) {
      throw new AppError("entries[] or entryIds[] is required for clone", 400);
    }
    if (ids.length > MAX_BULK_ITEMS) {
      throw new AppError(
        `Bulk clone limit exceeded: ${ids.length} items. Maximum is ${MAX_BULK_ITEMS}.`,
        413,
      );
    }

    const found = await cms.collections.findByIds(collectionId, ids, { tenantId, user });
    const source = (found?.data ?? []) as Record<string, unknown>[];
    clones = source.map((entry) => {
      const { _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = entry;
      return {
        ...rest,
        clonedFrom: _id,
        status: StatusTypes.draft,
      };
    });
  }

  if (clones.length === 0) {
    throw new AppError("No entries found to clone", 404);
  }
  if (clones.length > MAX_BULK_ITEMS) {
    throw new AppError(
      `Bulk clone limit exceeded: ${clones.length} items. Maximum is ${MAX_BULK_ITEMS}.`,
      413,
    );
  }

  if (clones.some(isPublishPayload)) {
    assertContentPublishAllowed(event, user);
  }

  return successResponse(
    event,
    await cms.collections.bulkCreate(collectionId, clones, {
      user: user!,
      tenantId,
      roles: event.locals.roles,
    }),
    201,
  );
}

// ─── Atomic Increment Handler ────────────────────────────────────────────────

/**
 * Atomically increments a numeric field on a collection entry.
 * Uses native adapter support ($inc for MongoDB, json_set UPDATE for SQL)
 * to prevent lost-update races under concurrent writes.
 *
 * Expects body: { field: string, amount: number }
 */
export async function handleCollectionIncrement(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  collectionId: string,
  entryId: string,
) {
  await assertCollectionPermission({
    event,
    cms,
    tenantId,
    user,
    permissionId: "collections:write",
    collectionId,
    entryId,
    matrixAction: "update",
  });

  const rawBody = await readCollectionWriteBody(event);
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as {
    field?: unknown;
    amount?: unknown;
  };
  const { field, amount } = body;

  if (typeof field !== "string" || !field || typeof amount !== "number") {
    throw new AppError("Invalid payload. Expected { field: string, amount: number }", 400);
  }
  if (!Number.isFinite(amount)) {
    raise(400, "Invalid amount. Expected a finite number");
  }
  const minimal = prefersMinimalReturn(event.request.headers.get("prefer"), event.url);

  // Resolve physical collection name from schema
  const schema = await cms.collections.getSchema(collectionId, tenantId);
  const collectionName = collectionTableName(schema._id as string);

  // The increment path bypasses the write pipeline: validate the field against
  // the schema (no physical/system columns, no non-numeric/encrypted fields) and
  // enforce the caller's field-level grant before touching the row.
  assertIncrementableField(schema, field);
  const allowedFields = getAllowedFieldSet(collectionId, user?.role);
  if (allowedFields && !allowedFields.has(field)) {
    raise(403, `Field "${field}" is not permitted`, "FORBIDDEN");
  }

  let result: DatabaseResult<unknown>;

  if (typeof cms.db.crud.atomicIncrement === "function") {
    // Fast path: native atomic increment via adapter
    result = await cms.db.crud.atomicIncrement(
      collectionName,
      entryId as DatabaseId,
      field,
      amount,
      {
        tenantId,
        ...(minimal ? { skipReturning: true } : {}),
      },
    );
  } else {
    // Fallback: serialized findById + update with cache bypass
    const currentRes = await cms.collections.findById(collectionId, entryId, {
      tenantId,
      bypassCache: true,
    });
    const currentRow =
      currentRes.success && currentRes.data && typeof currentRes.data === "object"
        ? (currentRes.data as Record<string, unknown>)
        : null;
    if (!currentRow) {
      throw new AppError(`Entry not found: ${entryId}`, 404);
    }
    const currentVal = typeof currentRow[field] === "number" ? currentRow[field] : 0;
    result = await cms.collections.update(
      collectionId,
      entryId,
      { [field]: currentVal + amount },
      {
        user: user || { _id: "system", role: "admin", isAdmin: true },
        tenantId,
        ...(minimal ? { skipReturning: true } : {}),
      },
    );
  }

  if (!result.success) {
    throw new AppError(result.message || "Failed to increment field", 500);
  }

  // Invalidate cache so subsequent reads get the new value. The native
  // increment does not go through schedulePostWrite, so this stays on both acks.
  try {
    await cms.db.monitoring.cache.invalidateCollection(collectionId, { tenantId });
  } catch {
    /* ignore */
  }

  if (minimal) {
    return fastSuccessResponse(event, `{"_id":${JSON.stringify(entryId)}}`, { _id: entryId }, 200);
  }

  return successResponse(event, result);
}

// ─── Cross-Collection Search Handler ─────────────────────────────────────────

/**
 * Searches across one or more collections with full-text query, pagination,
 * status filtering, and sort support.
 *
 * Query params:
 * - q: search query string
 * - collections: comma-separated collection IDs (optional, searches all if omitted)
 * - page, limit: pagination (default 1, 25)
 * - sortField, sortDirection: ordering (default updatedAt desc)
 * - status: filter by entry status
 * - filter: JSON string of additional field filters
 */
export async function handleCollectionSearch(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: HandlerUser,
  url: URL,
  locals: Pick<App.Locals, "isAdmin">,
) {
  const query = url.searchParams.get("q") || "";
  const collectionsParam = url.searchParams.get("collections");
  const collections = collectionsParam
    ? collectionsParam.split(",").map((c: string) => c.trim())
    : undefined;

  const page = Number(url.searchParams.get("page") ?? 1);
  const limit = Number(url.searchParams.get("limit") ?? 25);
  const sortField = url.searchParams.get("sortField") || "updatedAt";
  const sortDirection = (url.searchParams.get("sortDirection") as "asc" | "desc") || "desc";
  const status = url.searchParams.get("status") || undefined;

  let filter = {};
  const filterParam = url.searchParams.get("filter");
  if (filterParam) {
    try {
      filter = JSON.parse(filterParam);
    } catch {
      /* ignore */
    }
  }

  return successResponse(
    event,
    await cms.collections.search(query, {
      collections,
      tenantId,
      user,
      page,
      limit,
      sortField,
      sortDirection,
      filter,
      status,
      isAdmin: locals.isAdmin,
    }),
  );
}

// ─── Collection Order Persistence ───────────────────────────────────────────

const FORBIDDEN_ORDER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Persists the sidebar collection display order to the compilation manifest.
 * POST /api/collections/reorder  { order: { posts: 0, authors: 1, ... } }
 */
async function handleCollectionReorder(event: RequestEvent, tenantId: DatabaseId) {
  const { user, roles } = event.locals;
  if (
    !user ||
    (!isAdmin(user) && !hasPermissionWithRoles(user, "config:collectionbuilder", roles ?? []))
  ) {
    raise(403, "Forbidden: collection builder permission required", "FORBIDDEN");
  }

  const body = await event.request.json();
  const order = body?.order;
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    raise(400, "Invalid order payload — expected { order: { [id]: number } }", "BAD_REQUEST");
  }

  const sanitizedOrder: Record<string, number> = {};
  for (const key of Object.keys(order)) {
    if (FORBIDDEN_ORDER_KEYS.has(key)) {
      raise(400, `Forbidden collection order key: "${key}"`, "BAD_REQUEST");
    }
    const val = (order as Record<string, unknown>)[key];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      raise(400, `Invalid order value for "${key}" — expected a finite number`, "BAD_REQUEST");
    }
    sanitizedOrder[key] = val;
  }

  // Also reject own `__proto__` defined via JSON.parse('{"__proto__": ...}')
  if (
    Object.prototype.hasOwnProperty.call(order, "__proto__") ||
    Object.prototype.hasOwnProperty.call(order, "constructor") ||
    Object.prototype.hasOwnProperty.call(order, "prototype")
  ) {
    raise(400, "Forbidden collection order key", "BAD_REQUEST");
  }

  await setCollectionOrder(sanitizedOrder, tenantId as string | null);
  return successResponse(event, { success: true, order: sanitizedOrder });
}
