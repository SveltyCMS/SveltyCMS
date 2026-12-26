/**
 * @file src/routes/api/[...path]/handlers/content.ts
 * @description Content system, versioning, refresh, real-time events (SSE), search, and GraphQL proxy.
 *
 * Responsibilities:
 * - Content version reporting
 * - Full and smart collection refresh (preserving API-injected schemas)
 * - Content structure retrieval and reordering
 * - Server-Sent Events for real-time content updates
 * - Global cross-collection search
 * - GraphQL endpoint proxy
 */

import { logger } from "@utils/logger";
import { AppError, raise } from "@utils/error-handling";
import { isAdmin } from "@src/databases/auth/constants";
import { redactSecretsDeep } from "@utils/security/stream-redaction";
import { eventBus } from "@utils/event-bus";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { successResponse, rawResponse } from "./base";
import { createSseAuthorizer } from "./sse-authorization";
import { lazyModule } from "@utils/lazy-module";

const SSE_TEXT_ENCODER = new TextEncoder();

const loadEngineServerModule = /* @__PURE__ */ lazyModule(
  () => import("@src/content/engine.server"),
);

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));

const loadGraphqlServerModule = /* @__PURE__ */ lazyModule(() => import("../../graphql/+server"));

const loadSemanticIndexModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/intelligence/semantic-index"),
);

// ─── Main Dispatcher ─────────────────────────────────────────────────────────

interface ContentRouteContext {
  event: RequestEvent;
  cms: LocalCMS;
  tenantId: DatabaseId;
  method: string | undefined;
}

type ContentActionHandler = (ctx: ContentRouteContext) => Promise<Response | undefined>;

const CONTENT_ACTION_MAP = new Map<string, ContentActionHandler>([
  ["version", ({ event }) => handleContentVersion(event)],
  ["refresh", ({ event, cms, tenantId }) => handleContentRefresh(event, cms, tenantId)],
  ["collections", ({ event, cms, tenantId }) => handleCollectionsRefresh(event, cms, tenantId)],
  ["events", ({ event, tenantId }) => handleContentEventsStream(event, tenantId)],
  [
    "recompile",
    async ({ event, cms, tenantId }) => {
      if (event.request.method !== "POST") return undefined;
      await cms.collections.refresh(tenantId);
      return successResponse(event, {
        success: true,
        message: "Content system refreshed",
      });
    },
  ],
]);

const CONTENT_NAMESPACE_MAP = new Map<string, ContentActionHandler>([
  [
    "content",
    ({ event, cms, tenantId, method }) => {
      if (!method) return Promise.resolve(undefined);
      const actionHandler = CONTENT_ACTION_MAP.get(method);
      return actionHandler
        ? actionHandler({ event, cms, tenantId, method })
        : Promise.resolve(undefined);
    },
  ],
  [
    "content-structure",
    ({ event, cms, tenantId }) => {
      if (event.request.method === "GET") {
        return handleGetContentStructure(event, cms, tenantId, event.url);
      }
      if (event.request.method === "POST") {
        return handleContentStructureAction(event, cms, tenantId);
      }
      throw new AppError("Method not allowed", 405);
    },
  ],
  ["events", ({ event, tenantId }) => handleContentEventsStream(event, tenantId)],
  [
    "search",
    ({ event, cms, tenantId }) => {
      if (event.request.method !== "GET") return Promise.resolve(undefined);
      const mode = event.url.searchParams.get("mode");
      return mode === "semantic"
        ? handleSemanticSearch(event, event.url, tenantId)
        : handleGlobalSearch(event, cms, tenantId, event.url);
    },
  ],
  ["graphql", ({ event }) => handleGraphqlRoutes(event)],
]);

export async function handleContentRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const namespace = segments[0];
  const method = segments[1];

  try {
    const nsHandler = CONTENT_NAMESPACE_MAP.get(namespace);
    if (nsHandler) {
      const response = await nsHandler({ event, cms, tenantId, method });
      if (response) return response;
    }

    raise(404, `Content endpoint /api/${segments.join("/")} not implemented`);
  } catch (err: any) {
    logger.error(`[ContentRoute Error] ${segments.join("/")}:`, err);
    if (err instanceof AppError) throw err;
    raise(500, err.message || "Content operation failed");
  }
}

// ─── Content System Handlers ─────────────────────────────────────────────────

/** Returns the current content system version. */
async function handleContentVersion(event: RequestEvent) {
  const { contentSystem } = await loadContentModule();
  return successResponse(event, { version: contentSystem.getContentVersion() });
}

/** Full refresh: rescans filesystem, rebuilds collections, regenerates GraphQL schema. */
async function handleContentRefresh(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const [, { _refreshSchema }] = await Promise.all([
    cms.collections.refresh(tenantId),
    loadGraphqlServerModule(),
  ]);

  // Synchronously refresh GraphQL schema after collections rebuild
  await _refreshSchema(cms.db, tenantId);

  return successResponse(event, {
    success: true,
    message: "Content system and GraphQL schema refreshed successfully",
  });
}

/**
 * Smart collections refresh that preserves API-injected collections.
 * Uses refreshContent(schemas) instead of cms.collections.refresh to avoid
 * clearing all tenant buckets (which would destroy dynamic/benchmark schemas).
 */
async function handleCollectionsRefresh(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const [{ refreshContent }, { getDb }] = await Promise.all([
    loadEngineServerModule(),
    loadDbModule(),
  ]);

  await refreshContent(tenantId, {
    mode: "schemas",
    adapter: getDb() || undefined,
  });

  const list = await cms.collections.list({ tenantId, includeFields: true });
  // Weak ETag: use collection count + max updatedAt as lightweight version token
  const rows = Array.isArray(list)
    ? list
    : Array.isArray((list as { data?: unknown[] } | null)?.data)
      ? (list as { data: Array<{ updatedAt?: string }> }).data
      : [];
  let maxTs = "";
  for (const c of rows) {
    const updatedAt = (c as { updatedAt?: string } | null)?.updatedAt;
    if (typeof updatedAt === "string" && updatedAt > maxTs) maxTs = updatedAt;
  }
  event.locals.apiDataHash = maxTs || `collections:${rows.length}`;

  return successResponse(event, {
    success: true,
    message: "Collections cache refreshed",
    data: list,
  });
}

// ─── Content Structure Handlers ──────────────────────────────────────────────

/** Retrieves the full content tree structure. */
async function handleGetContentStructure(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  url: URL,
) {
  const action = url.searchParams.get("action") || "getStructure";

  if (action !== "getStructure" && action !== "getContentStructure") {
    throw new AppError(`Invalid GET action: ${action}`, 400);
  }

  // Read the PERSISTED structure, not the in-memory snapshot. Clients call this
  // to re-sync after a content update (SSE), and the in-memory store can lag or
  // be re-derived by a background reconcile — serving it here handed the client a
  // pre-save order that then overwrote the freshly saved one in the UI.
  // This is the same read the Collection Builder page load performs.
  const { contentService } = await loadEngineServerModule();
  const persisted = await contentService.getContentStructureFromDatabase("flat", tenantId);
  const nodes =
    Array.isArray(persisted) && persisted.length > 0
      ? persisted
      : await cms.collections.getStructure(tenantId);
  // Weak ETag: use content version as lightweight token
  event.locals.apiDataHash = `structure:${(cms as any).version || "0.0.8"}`;

  return successResponse(event, {
    contentNodes: nodes,
    version: (cms as any).version || "0.0.8",
  });
}

/** Handles POST actions on content structure (refresh, reorder). */
async function handleContentStructureAction(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  const body = await event.request.json().catch(() => ({}));
  const { action, items } = body;

  switch (action) {
    case "refresh":
    case "recompile":
    case "refreshCollections":
      await cms.collections.refresh(tenantId);
      return successResponse(event, {
        success: true,
        message: "Content structure refreshed",
      });

    case "reorderContentStructure": {
      if (!Array.isArray(items)) throw new AppError("Items must be an array", 422);
      const updated = await cms.collections.reorderContentNodes(items, tenantId);
      return successResponse(event, { contentStructure: updated });
    }

    default:
      throw new AppError(`Unknown content structure action: ${action}`, 400);
  }
}

// ─── Real-time Events (Server-Sent Events) ───────────────────────────────────

/** Maps internal EventBus names to client-friendly SSE `type` values. */
const SSE_EVENT_TYPE_MAP: Record<string, string> = {
  "content:update": "content_update",
  "cache:invalidate": "cache_invalidate",
  "config:change": "config_change",
};

/**
 * Normalizes wildcard EventBus payloads into a stable SSE wire format.
 * Returns null when the event should be filtered out for the subscriber tenant.
 */
export function normalizeSseEventPayload(
  payload: { event?: string; data?: Record<string, unknown> } | null | undefined,
  filterTenantId?: string | null,
): Record<string, unknown> | null {
  const eventName = payload?.event;
  if (!eventName) return null;

  const data = payload?.data ?? {};
  const eventTenantId = data.tenantId as string | undefined;

  if (
    filterTenantId &&
    eventTenantId &&
    eventTenantId !== "all" &&
    String(eventTenantId) !== String(filterTenantId)
  ) {
    return null;
  }

  return {
    type: SSE_EVENT_TYPE_MAP[eventName] ?? eventName.replace(/:/g, "_"),
    event: eventName,
    ...data,
    timestamp: Date.now(),
  };
}

/**
 * Establishes a Server-Sent Events stream for real-time content updates.
 * Filters events by tenantId, then authorizes each subject against the subscriber:
 * Yjs document channels and collection events carry data the caller may not read.
 * Sends keep-alive pings every 30 seconds.
 * Cleans up on client disconnect via AbortSignal.
 */
export async function handleContentEventsStream(event: RequestEvent, tenantId: DatabaseId) {
  const encoder = SSE_TEXT_ENCODER;
  // One authorizer (and decision cache) per connection; the handler's wildcard
  // listener is the only consumer, so the cache is scoped to this subscriber.
  const authorizer = createSseAuthorizer({
    user: event.locals?.user ?? null,
    roles: event.locals?.roles,
    tenantId: tenantId ? String(tenantId) : null,
  });

  let isClosed = false;
  let cleanupDone = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  let eventBuffer: string[] = [];
  let handler: ((payload: { event?: string; data?: Record<string, unknown> }) => void) | null =
    null;
  let abortListener: (() => void) | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  /**
   * Shared, idempotent teardown: clears timers, detaches the wildcard listener
   * and the abort listener. Called from stream cancellation, request abort, and
   * every enqueue-failure path so no teardown path can strand the interval or
   * the EventBus listener.
   */
  const cleanup = (options: { closeController?: boolean } = {}) => {
    if (cleanupDone) return;
    cleanupDone = true;
    isClosed = true;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (keepAlive !== null) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
    if (handler !== null) {
      eventBus.off("*", handler);
      handler = null;
    }
    if (abortListener !== null) {
      event.request.signal.removeEventListener("abort", abortListener);
      abortListener = null;
    }
    eventBuffer = [];
    if (options.closeController && controllerRef !== null) {
      try {
        controllerRef.close();
      } catch {
        /* already closed */
      }
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;

      // Initial connection confirmation
      try {
        controller.enqueue(
          encoder.encode(
            `event: connected\ndata: ${JSON.stringify({ status: "active", timestamp: Date.now() })}\n\n`,
          ),
        );
        // adapter-uws flushes streaming responses after it has seen a second chunk,
        // so emit an immediate comment frame to keep SSE responsive in production.
        controller.enqueue(encoder.encode(": connected\n\n"));
      } catch {
        cleanup();
        return;
      }

      // Micro-buffer queue — decouples event emission from HTTP backpressure.
      // Events are buffered and flushed in batches 32ms after the first one, so an
      // idle connection owns no flush timer (a per-connection interval would wake
      // every subscriber 31×/s just to find an empty buffer).
      const flushBuffer = () => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (eventBuffer.length === 0 || isClosed) return;
        try {
          controller.enqueue(encoder.encode(eventBuffer.join("")));
          eventBuffer = [];
        } catch {
          cleanup();
        }
      };

      const scheduleFlush = () => {
        if (isClosed || flushTimer !== null) return;
        flushTimer = setTimeout(() => {
          flushTimer = null;
          flushBuffer();
        }, 32);
        // A pending batch must never keep the process (or a test runner) alive.
        (flushTimer as { unref?: () => void }).unref?.();
      };

      // Event handler — buffers events instead of synchronous enqueue
      //
      // The first event for a subject is authorized asynchronously. A later event
      // that arrives in the same tick must not overtake it via the fresh cache
      // entry, so misses are serialized on one chain; once idle, a decided
      // doc/collection takes the synchronous one-lookup fast path.
      let authQueue: Promise<void> = Promise.resolve();
      let pendingAuthorizations = 0;

      const wildcardHandler = (payload: { event?: string; data?: Record<string, unknown> }) => {
        if (isClosed) return;
        const clientPayload = normalizeSseEventPayload(payload, tenantId);
        if (!clientPayload) return;

        const buffer = (value: Record<string, unknown>) => {
          // Redact the VALUE, never the serialized document: text patterns also match
          // inside JSON tokens (a 13-digit epoch-ms read as a phone number rewrote
          // `"timestamp":1793522984546` to `"timestamp":[REDACTED]`, which the client then
          // reported as `Unexpected token 'R'`. The frame always ends with a blank line.
          eventBuffer.push(`data: ${JSON.stringify(redactSecretsDeep(value))}\n\n`);
          scheduleFlush();
        };

        const eventName = typeof clientPayload.event === "string" ? clientPayload.event : undefined;
        // A denial needs no ordering: drop it immediately on the cached verdict.
        const cached = authorizer.peek(eventName, clientPayload);
        if (cached === false) return;
        // Hot path: nothing queued, decision already made — one Map lookup.
        if (cached === true && pendingAuthorizations === 0) {
          buffer(clientPayload);
          return;
        }

        pendingAuthorizations += 1;
        authQueue = authQueue
          .then(async () => {
            if (isClosed) return;
            const verdict = authorizer.peek(eventName, clientPayload);
            const allowed =
              verdict === undefined
                ? await authorizer.authorize(eventName, clientPayload)
                : verdict;
            if (allowed && !isClosed) buffer(clientPayload);
          })
          .finally(() => {
            pendingAuthorizations -= 1;
          })
          .catch((err) => {
            logger.debug("[SSE] Event authorization failed; event dropped", err);
          });
      };

      handler = wildcardHandler;
      eventBus.on("*", wildcardHandler);

      // Keep-alive ping every 30s
      const keepAliveTimer = setInterval(() => {
        if (isClosed) return;
        try {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch {
          cleanup();
        }
      }, 30000);
      keepAlive = keepAliveTimer;
      (keepAliveTimer as { unref?: () => void }).unref?.();

      // Cleanup on client disconnect
      const onAbort = () => cleanup({ closeController: true });
      abortListener = onAbort;
      event.request.signal.addEventListener("abort", onAbort);
    },
    cancel() {
      // The response body can be cancelled without the request signal aborting
      // (e.g. the client closes the connection or the reader is cancelled).
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

// ─── Global Search ──────────────────────────────────────────────────────────

/** Cross-collection search with type filtering and pagination. */
async function handleGlobalSearch(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  url: URL,
) {
  const q = url.searchParams.get("q") || "";

  const results = await cms.collections.search(q, {
    tenantId,
    collections: url.searchParams.get("type")?.split(",") || undefined,
    page: Number(url.searchParams.get("page")) || 1,
    limit: Number(url.searchParams.get("limit")) || 25,
    status: url.searchParams.get("status") || "published",
    isAdmin: event.locals.isAdmin === true,
    user: event.locals.user,
    roles: event.locals.roles,
  });

  return rawResponse(event, results);
}

// ─── GraphQL Proxy ───────────────────────────────────────────────────────────

/** Proxies to the main GraphQL handler at /api/graphql. */
export async function handleGraphqlRoutes(event: RequestEvent) {
  const { POST } = await loadGraphqlServerModule();
  return POST(event);
}

/** Server-side semantic search handler to avoid client-side imports of semantic index. */
async function handleSemanticSearch(event: RequestEvent, url: URL, tenantId?: DatabaseId) {
  const q = url.searchParams.get("q") || "";
  const callerIsAdmin = event.locals.isAdmin === true || isAdmin(event.locals.user);
  const allowedTypes: Array<"collection" | "entry" | "media" | "user" | "admin-page"> =
    callerIsAdmin
      ? ["collection", "entry", "media", "user", "admin-page"]
      : ["collection", "entry", "media"];
  try {
    const { semanticSearch } = await loadSemanticIndexModule();
    const results = await semanticSearch(q, {
      limit: 10,
      minScore: 0.15,
      tenantId: tenantId ? String(tenantId) : undefined,
      types: allowedTypes,
    });
    return rawResponse(event, { success: true, data: results });
  } catch (err: unknown) {
    return rawResponse(event, {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
