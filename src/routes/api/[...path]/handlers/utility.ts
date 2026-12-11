/**
 * @file src/routes/api/[...path]/handlers/utility.ts
 * @description Utility handlers — OpenAPI, Cache, Marketplace, Version Check, Trash, Debug, Config Sync, Email.
 *
 * Features:
 * - OpenAPI 3.1.0 spec generation (admin-gated for AI reconnaissance blinding)
 * - Swagger UI documentation browser
 * - Cache management (clear, stats)
 * - Version update checking
 * - Trash management (list deleted items, restore)
 * - Debug/diagnostics endpoint (admin-only)
 */

import { logger } from "@utils/logger";
import { AppError, getErrorMessage, raise } from "@utils/error-handling";
import { checkForUpdates } from "@services/core/version-service";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import type { User } from "@src/databases/auth/types";
import { successResponse, rawResponse } from "./base";
import { collectionTableName } from "@src/databases/core/collection-name";
import { isAdminCaller } from "@utils/security/user-attribute-policy";
import { toTrashItem } from "@utils/trash-item";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

const loadConfigServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/core/config-service"),
);

const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);

const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));

const loadPostWriteModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/sdk/namespaces/collections/post-write"),
);

// ─── Lazy-loaded service singletons ──────────────────────────────────────────

let apiSpecService: any;
let cacheService: any;
let marketplaceService: import("@src/services/core/marketplace-service").MarketplaceService;
let configService: import("@src/services/core/config-service").ConfigService;

async function getApiSpecService() {
  if (!apiSpecService) {
    apiSpecService = (await import("@services/system/api-spec-service")).apiSpecService;
  }
  return apiSpecService;
}

async function getCacheService() {
  if (!cacheService) {
    cacheService = (await loadCacheServiceModule()).cacheService;
  }
  return cacheService;
}

async function getMarketplaceService() {
  if (!marketplaceService) {
    const mod = await import("@src/services/core/marketplace-service");
    marketplaceService = mod.marketplaceService;
  }
  return marketplaceService;
}

async function getConfigService() {
  if (!configService) {
    configService = (await loadConfigServiceModule()).configService;
  }
  return configService;
}

// ─── Main Dispatcher ─────────────────────────────────────────────────────────

interface UtilityContext {
  event: RequestEvent;
  cms: LocalCMS;
  tenantId: DatabaseId;
  method: string | undefined;
}

type UtilityNamespaceHandler = (ctx: UtilityContext) => Promise<Response | null>;

async function handleConfigSyncUtility({ event, tenantId }: UtilityContext): Promise<Response> {
  const { request } = event;
  const service = await getConfigService();

  if (request.method === "GET") {
    const status = await service.getStatus(tenantId as string);
    return successResponse(event, status);
  }

  if (request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const action = typeof body?.action === "string" ? body.action : "";

    if (action === "import") {
      await service.performImport({ tenantId: tenantId as string });
      return successResponse(event, {
        success: true,
        message: "Configuration imported successfully.",
      });
    }

    throw new AppError(`Unknown config_sync action: "${action}". Valid actions: import.`, 400);
  }

  raise(405, "Method not allowed");
}

async function handleMarketplaceUtility({
  event,
  tenantId,
  method,
}: UtilityContext): Promise<Response | null> {
  const { request, url, locals } = event;
  const { user } = locals;
  const service = await getMarketplaceService();

  if (request.method === "GET") {
    const type = url.searchParams.get("type") as
      | import("@src/services/core/marketplace-service").MarketplaceItem["type"]
      | null;
    const result = await service.list({
      type: type ?? undefined,
      search: url.searchParams.get("search") || undefined,
    });
    // `limit` is a presentation hint (the collection-builder palette asks for
    // 24); the catalog itself is always fetched whole so the server-side
    // cache stays reusable across callers.
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
    const limited =
      Number.isFinite(limitParam) && limitParam > 0
        ? { ...result, items: result.items.slice(0, Math.min(limitParam, 200)) }
        : result;
    return successResponse(event, limited);
  }

  if (request.method === "POST" && method === "install") {
    if (!isAdminCaller(user)) {
      raise(403, "Admin access required to install marketplace items");
    }
    const body = await request.json().catch(() => ({}));
    const itemId = typeof body?.itemId === "string" ? body.itemId : "";
    if (!itemId) raise(400, "itemId is required");
    const licenseKey = typeof body?.licenseKey === "string" ? body.licenseKey.trim() : "";
    const checksum = typeof body?.checksum === "string" ? body.checksum.trim() : "";
    const type = typeof body?.type === "string" ? body.type : undefined;

    const installed = await service.install(itemId, {
      type: type as
        | import("@src/services/core/marketplace-service").MarketplaceItem["type"]
        | undefined,
      licenseKey: licenseKey || undefined,
      checksum: checksum || undefined,
    });
    return successResponse(event, installed);
  }

  if (request.method === "POST" && method === "license") {
    if (!isAdminCaller(user)) {
      raise(403, "Admin access required to activate marketplace licenses");
    }
    const body = await request.json().catch(() => ({}));
    const licenseKey = typeof body?.licenseKey === "string" ? body.licenseKey.trim() : "";
    const pluginId = typeof body?.pluginId === "string" ? body.pluginId.trim() : "";
    if (!licenseKey) raise(400, "licenseKey is required");
    const { setLicenseKey, marketplace } =
      await import("@src/services/intelligence/marketplace-client");
    setLicenseKey(licenseKey);
    try {
      const { setPrivateSetting } = await import("@src/services/core/settings-service");
      await setPrivateSetting("MARKETPLACE_LICENSE_KEY", licenseKey, tenantId || undefined);
    } catch {
      /* best effort persistence */
    }
    const check = pluginId
      ? await marketplace.checkLicense(pluginId)
      : { valid: true, tier: "pro" as const, pluginId: "" };
    return successResponse(event, {
      saved: true,
      checkoutUrl: pluginId
        ? `https://marketplace.sveltycms.com/checkout?package=${encodeURIComponent(pluginId)}`
        : "https://marketplace.sveltycms.com/checkout",
      license: check,
    });
  }

  return null;
}

const handleRemoteVideoUtility: UtilityNamespaceHandler = async ({ event }) =>
  event.request.method === "POST" ? handleRemoteVideo(event) : null;

/** O(1) namespace dispatch table for utility endpoints. */
const UTILITY_NAMESPACE_MAP = new Map<string, UtilityNamespaceHandler>([
  [
    "openapi.json",
    async ({ event, tenantId }) =>
      event.request.method === "GET" || event.request.method === "HEAD"
        ? handleOpenApiSpec(event, tenantId, event.url)
        : null,
  ],
  ["docs", async ({ event }) => (event.request.method === "GET" ? handleApiDocs() : null)],
  ["cache", ({ event, tenantId, method }) => handleCacheRoutes(event, tenantId, method)],
  [
    "version-check",
    async ({ event }) =>
      event.request.method === "GET" ? rawResponse(event, await checkForUpdates()) : null,
  ],
  ["config_sync", handleConfigSyncUtility],
  [
    "send-mail",
    async ({ event, cms, tenantId }) =>
      event.request.method === "POST" ? handleSendMail(event, cms, tenantId) : null,
  ],
  ["marketplace", handleMarketplaceUtility],
  [
    "debug",
    async ({ event, tenantId }) =>
      event.request.method === "GET" ? handleDebug(event, tenantId, event.locals.user) : null,
  ],
  ["trash", ({ event, cms, tenantId, method }) => handleTrashRoutes(event, cms, tenantId, method)],
  ["remote-video", handleRemoteVideoUtility],
  ["remoteVideo", handleRemoteVideoUtility],
  [
    "seo",
    async ({ event, cms, tenantId, method }) =>
      event.request.method === "POST" && (method === "link-suggestions" || !method)
        ? handleLinkSuggestions(event, cms, tenantId)
        : null,
  ],
]);

export async function handleUtilityRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const namespace = segments[0];
  const method = segments[1];

  try {
    const handler = UTILITY_NAMESPACE_MAP.get(namespace);
    if (handler) {
      const response = await handler({ event, cms, tenantId, method });
      if (response) return response;
    }

    raise(404, `Utility endpoint /api/${namespace}${method ? "/" + method : ""} not implemented`);
  } catch (err: unknown) {
    logger.error(`[UtilityRoute Error] ${segments.join("/")}:`, err);
    if (err instanceof AppError) throw err;
    const msg = err instanceof Error ? err.message : "Utility operation failed";
    raise(500, msg);
  }
}

// ─── OpenAPI Handler ─────────────────────────────────────────────────────────

/** Generates and serves the OpenAPI 3.1.0 specification (admin-gated). */
async function handleOpenApiSpec(event: RequestEvent, tenantId: DatabaseId, url: URL) {
  const service = await getApiSpecService();

  // AI Reconnaissance Blinding: only authenticated admins can view the full spec
  if (!event.locals.isAdmin && !event.locals.__testBypass) {
    raise(
      403,
      "Full OpenAPI specification is restricted to administrative roles to prevent automated reconnaissance.",
    );
  }

  const specObj = await service.generateFullSpec(tenantId as string);

  // Use cached string representation if available (avoids redundant JSON.stringify)
  const l1Key = (tenantId as string) || "global";
  const l1Cached = (service as any).l1Cache?.get(l1Key);
  const bodyStr = l1Cached?.specString || JSON.stringify(specObj);

  // Seed dispatcher L1 cache under an admin-scoped key (never bare pathname+search)
  const cache = await getCacheService();
  if (cache?.set) {
    await cache.set(`openapi:admin:${url.pathname}${url.search}`, bodyStr, 300, tenantId as string);
  }

  return new Response(bodyStr, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Serves the Swagger UI documentation browser. */
function handleApiDocs() {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>SveltyCMS API Documentation</title><link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" /><link rel="icon" type="image/png" href="https://sveltycms.com/favicon.png" /></head><body><div id="swagger-ui"></div><script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script><script>window.onload=()=>{window.ui=SwaggerUIBundle({url:'/api/openapi.json',dom_id:'#swagger-ui',deepLinking:true,presets:[SwaggerUIBundle.presets.apis],layout:"BaseLayout"})};</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html" } });
}

// ─── Cache Handler ───────────────────────────────────────────────────────────

async function handleCacheRoutes(
  event: RequestEvent,
  tenantId: DatabaseId,
  method: string | undefined,
) {
  if (event.request.method === "POST" && method === "clear") {
    const service = await getCacheService();
    const body = await event.request.json().catch(() => ({}));
    await service.invalidateAll(tenantId);
    return successResponse(event, {
      success: true,
      cleared: body.type || body.category || "all",
    });
  }

  if (event.request.method === "GET" && method === "stats") {
    const service = await getCacheService();
    return successResponse(event, service.getStats());
  }

  throw new AppError(`Cache action '${method}' not implemented`, 404);
}

// ─── Email Handler ───────────────────────────────────────────────────────────

async function handleSendMail(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const body = await event.request.json().catch(() => ({}));
  if (!body.to || !body.subject) {
    raise(400, "Missing required fields: to, subject");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.to)) {
    raise(400, "Invalid email address");
  }

  try {
    const result = await (cms.system as any).sendMail({
      recipientEmail: body.to,
      subject: body.subject,
      templateName: body.templateName || "generic",
      props: body.props || {},
      languageTag: body.languageTag || "en",
      tenantId,
    });

    if (!result?.success) {
      raise(500, result?.message || "Email send failed");
    }
    return successResponse(event, {
      message: "Email sent successfully",
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    raise(500, `Email send failed: ${getErrorMessage(err)}`, "EMAIL_SEND_ERROR");
  }
}

// ─── Debug Handler ───────────────────────────────────────────────────────────

async function handleDebug(event: RequestEvent, tenantId: DatabaseId, user: User | null) {
  if (!event.locals.isAdmin) raise(403, "Access denied");

  return successResponse(event, {
    timestamp: nowISODateString(),
    env: process.env.NODE_ENV,
    version: "0.5.0",
    uptime: process.uptime(),
    tenantId,
    user: user?.email || "anonymous",
    memory: process.memoryUsage(),
  });
}

// ─── Trash Handler ───────────────────────────────────────────────────────────

async function handleTrashRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  method: string | undefined,
) {
  const { url, request, locals } = event;
  // Parity with /config/trash SSR: cross-collection trash reads and restores are admin-only
  // so a collection:read/write role cannot enumerate or restore restricted collections.
  if (!locals.user) {
    raise(401, "Unauthorized", "UNAUTHORIZED");
  }
  if (!(locals.isAdmin === true || isAdminCaller(locals.user))) {
    raise(403, "Admin privileges required for trash management", "FORBIDDEN");
  }

  // List deleted items across all collections
  if (request.method === "GET") {
    const { contentSystem } = await loadContentModule();
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "50", 10), 200);
    const schemas = await contentSystem.getCollections(tenantId);

    // Parallelize — fire all DB queries concurrently to eliminate N+1. The
    // shared projection keeps a client refresh byte-identical to the SSR load
    // (title + delete-audit fallbacks for legacy rows).
    const queries = schemas
      .filter((s: any) => s._id)
      .map(async (schema: any) => {
        const collectionId = String(schema._id);
        const r = await cms.db.crud.findMany(
          collectionTableName(collectionId),
          { isDeleted: true },
          {
            tenantId: tenantId as DatabaseId,
            includeDeleted: true,
            limit: limit * 2,
          },
        );
        return r.success && r.data
          ? r.data.map((item: unknown) =>
              toTrashItem(item, collectionId, schema.name || collectionId),
            )
          : [];
      });

    const results = await Promise.all(queries);
    const allDeleted = results.flat();

    allDeleted.sort(
      (a, b) => new Date(b.deletedAt || 0).getTime() - new Date(a.deletedAt || 0).getTime(),
    );
    return successResponse(event, allDeleted.slice(0, limit));
  }

  // Restore a deleted item
  if (request.method === "POST" && method === "restore") {
    const { collectionId, entryId } = await request.json().catch(() => ({}));
    if (!collectionId || !entryId) {
      raise(400, "Missing collectionId or entryId");
    }
    // 🐛 FIX (BUG-01): canonical physical name — replaces the manual
    // hyphen-stripping prefix (fragile duplicate of collectionTableName).
    const collectionName = collectionTableName(collectionId);
    const result = await cms.db.crud.restore(collectionName, entryId as DatabaseId, {
      tenantId: tenantId as DatabaseId,
    });
    if (!result.success) raise(500, result.message || "Failed to restore item");

    // Emit `entry:restore` on the same coalesced outbox queue as the write lane.
    // Fire-and-forget: the restore is already committed, so schema loading and
    // event scheduling must never delay or fail the HTTP response.
    void (async () => {
      try {
        const { contentSystem } = await loadContentModule();
        const schemas = await contentSystem.getCollections(tenantId);
        const schema = schemas.find((s) => String(s._id) === String(collectionId));
        if (!schema) {
          logger.debug(
            `[Trash] No schema for collection '${collectionId}' — skipping entry:restore event`,
          );
          return;
        }
        const { scheduleEntryRestoreEvent } = await loadPostWriteModule();
        // `crud.restore` returns no row payload, so pass the minimal identity fallback.
        scheduleEntryRestoreEvent(
          schema,
          String(collectionId),
          tenantId,
          String(entryId),
          { _id: entryId },
          locals.user,
        );
      } catch (err: unknown) {
        // catch-allow: side-effect scheduling after a committed restore must not surface
        logger.debug("[Trash] Failed to schedule entry:restore event:", err);
      }
    })();

    return successResponse(event, { restored: true });
  }

  raise(404, `Trash action '${method}' not implemented`);
}

// ── Lazy-loaded remote-video module ──
let _videoModule: typeof import("@widgets/custom/remote-video/video.server") | null = null;

/** Fetches remote video metadata (YouTube, Vimeo, etc.) with platform validation. */
async function handleRemoteVideo(event: RequestEvent) {
  const { request, locals } = event;
  if (!locals.user) {
    raise(401, "Unauthorized");
  }

  const body = await request.json().catch(() => null);
  if (!body || !body.url) {
    raise(400, "URL required in valid JSON body");
  }
  const { url, allowedPlatforms } = body;

  if (!_videoModule) {
    _videoModule = await import("@widgets/custom/remote-video/video.server");
  }
  const { getRemoteVideoData, detectPlatform } = _videoModule;

  const parsed = detectPlatform(url);
  if (!parsed) {
    raise(400, "Invalid or unsupported video URL");
  }

  if (
    allowedPlatforms &&
    allowedPlatforms.length > 0 &&
    !allowedPlatforms.includes(parsed.platform)
  ) {
    raise(403, `Platform '${parsed.platform}' is not allowed for this field.`);
  }

  const data = await getRemoteVideoData(url);
  if (!data) {
    raise(404, "Could not fetch video metadata. Please check the URL and try again.");
  }

  return successResponse(event, data);
}

/** High-performance internal link suggestions based on content keywords. */
async function handleLinkSuggestions(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const { request, locals } = event;
  if (!locals.user) {
    raise(401, "Unauthorized");
  }
  if (!cms?.db) {
    raise(500, "Database adapter not initialized");
  }

  const dbAdapter = cms.db;
  const body = await request.json().catch(() => ({}));
  const { content, currentId, collectionId, focusKeyword } = body;
  if (!content && !focusKeyword) {
    return rawResponse(event, { success: true, suggestions: [] });
  }

  const searchKeywords: string[] = [];
  if (focusKeyword && typeof focusKeyword === "string") {
    searchKeywords.push(focusKeyword.toLowerCase());
  }

  if (content && typeof content === "string") {
    const words = content.toLowerCase().match(/\b\w{4,}\b/g) || [];
    const freq: Record<string, number> = {};

    for (const word of words) {
      if (word.startsWith("lt") || word.startsWith("gt") || word.startsWith("p")) continue;
      freq[word] = (freq[word] || 0) + 1;
    }

    const contentKeywords = Object.entries(freq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([word]) => word);

    for (const kw of contentKeywords) {
      if (!searchKeywords.includes(kw)) searchKeywords.push(kw);
    }
  }

  const keywordsToSearch = searchKeywords.slice(0, 2);
  if (keywordsToSearch.length === 0) {
    return rawResponse(event, { success: true, suggestions: [] });
  }

  const { contentSystem } = await loadContentModule();
  const allCollections = await contentSystem.getCollections(tenantId as string);
  const targetCollectionIds = new Set(["posts", "pages", "articles", "news", "blog", collectionId]);

  const searchCollections = allCollections.filter(
    (c) => c._id && targetCollectionIds.has(c._id as string),
  );

  if (searchCollections.length === 0 && collectionId) {
    const fallbackCol = allCollections.find((c) => c._id === collectionId);
    if (fallbackCol) searchCollections.push(fallbackCol);
  }

  const suggestions: Array<{
    title: string;
    url: string;
    score: number;
    collection: string;
  }> = [];

  const searchPromises: Promise<void>[] = [];

  for (const col of searchCollections) {
    const colId = col._id as string;
    const colName = col.name || colId;

    for (const keyword of keywordsToSearch) {
      const queryPromise = (async () => {
        try {
          const qb = dbAdapter.queryBuilder(colId);
          const result = await qb
            .search(keyword, ["title", "content"] as any)
            .where({
              status: "publish",
              tenantId: (tenantId as string) || "default",
            } as any)
            .limit(5)
            .execute();

          if (result.success && Array.isArray(result.data)) {
            for (const entry of result.data as any[]) {
              if (entry._id === currentId) continue;

              let score = 1.0;
              if (keyword === focusKeyword?.toLowerCase()) score += 0.5;
              if (entry.isCornerstone) score += 1.0;

              suggestions.push({
                title: entry.title || entry.name || entry.slug,
                url: `/${colId}/${entry.slug}`,
                score,
                collection: colName,
              });
            }
          }
        } catch (err) {
          logger.warn(`Error searching collection ${colId} for keyword "${keyword}":`, err);
        }
      })();

      searchPromises.push(queryPromise);
    }
  }

  await Promise.all(searchPromises);

  const uniqueSuggestions = Array.from(
    new Map(suggestions.sort((a, b) => b.score - a.score).map((s) => [s.url, s])).values(),
  ).slice(0, 8);

  return rawResponse(event, {
    success: true,
    suggestions: uniqueSuggestions,
    data: { suggestions: uniqueSuggestions },
  });
}
