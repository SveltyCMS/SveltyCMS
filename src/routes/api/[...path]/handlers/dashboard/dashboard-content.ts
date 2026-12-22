/**
 * @file src/routes/api/[...path]/handlers/dashboard/dashboard-content.ts
 * @description Dashboard stats, tenant analytics, SCIM status, recent content/media,
 * and online-user presence handlers.
 *
 * Features:
 * - Concurrent collection entry counting (`countCollectionEntries`)
 * - Warm in-memory registry fast path for collection schema listing
 * - Request coalescing and L1 caching for stats and tenant analytics
 */

import { logger } from "@utils/logger";
import type { LocalCMS } from "@src/services/sdk";
import { auditLogService } from "@src/services/security/audit-service";
import { cacheService } from "@src/databases/cache/cache-service";
import { parseSessionDuration } from "@utils/security/auth-utils";
import type { Session } from "@src/databases/auth/types";
import { nowISODateString } from "@utils/date";
import { contentStore } from "@stores/content-registry.svelte";
import type { DatabaseId } from "@src/content/types";
import { rawResponse } from "../base";
import type { DashboardContext } from "./dashboard-system";

async function listDashboardCollections(
  cms: LocalCMS,
  tenantId: DatabaseId,
): Promise<Array<{ _id?: unknown; name?: unknown }>> {
  // 1. O(1) warm in-memory registry fast-path (zero DB query when initialized)
  const cached = contentStore.getCollections((tenantId as string | null) ?? null);
  if (cached.length > 0) {
    return cached.map((s) => ({ _id: s._id, name: s.name }));
  }
  // 2. Canonical DB adapter API across all 4 engines (SQLite, PostgreSQL, MariaDB, MongoDB)
  if (typeof cms.db?.collection?.listSchemas === "function") {
    const res = await cms.db.collection.listSchemas(tenantId);
    return res?.success && Array.isArray(res.data)
      ? res.data.map((s) => ({ _id: s._id, name: s.name }))
      : [];
  }
  // 3. Fallback for unit mocks that stub crud.listCollections
  const crud = cms.db?.crud as {
    listCollections?: (tid: DatabaseId) => Promise<{ success?: boolean; data?: unknown[] }>;
  };
  if (typeof crud?.listCollections === "function") {
    const res = await crud.listCollections(tenantId);
    return res?.success && Array.isArray(res.data)
      ? (res.data as Array<{ _id?: unknown; name?: unknown }>)
      : [];
  }
  return [];
}

/**
 * Sum entry counts across collections concurrently — one round trip per
 * collection, never a sequential N+1 chain.
 */
export async function countCollectionEntries(
  countOne: (collection: string) => Promise<{ success: boolean; data?: number }>,
  collections: ReadonlyArray<{ _id?: unknown; name?: unknown }>,
): Promise<number> {
  if (collections.length === 0) return 0;

  const results = await Promise.all(
    collections.map(async (col) => {
      const collectionName =
        typeof col._id === "string" && col._id.length > 0
          ? col._id
          : typeof col.name === "string"
            ? col.name
            : "";
      if (!collectionName) return 0;
      try {
        const result = await countOne(collectionName);
        return result.success ? (result.data ?? 0) : 0;
      } catch (error) {
        logger.debug("[dashboard] collection count failed", error);
        return 0;
      }
    }),
  );

  let total = 0;
  for (let i = 0; i < results.length; i++) total += results[i] ?? 0;
  return total;
}

function getRelativeTime(dateString: string): string {
  const diffMs = Date.now() - new Date(dateString).getTime();
  const diffMin = Math.floor(diffMs / 60000);

  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  return `${Math.floor(diffMin / 60)}h ago`;
}

function estimateSessionStartMs(session: Session, sessionDurationMs: number): number {
  const expiresMs = new Date(session.expires).getTime();
  if (!Number.isNaN(expiresMs)) {
    return expiresMs - sessionDurationMs;
  }
  if (session.lastActiveAt) {
    return new Date(session.lastActiveAt).getTime();
  }
  return Date.now();
}

function formatOnlineDuration(minutes: number): string {
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder > 0 ? `${hours}h ${remainder}m` : `${hours}h`;
}

export async function handleDashboardStats({
  event,
  cms,
  tenantId,
}: DashboardContext): Promise<Response> {
  const cacheKey = `dashboard:stats:${tenantId || "global"}`;
  const cachedStats = cacheService.getSync<unknown>(cacheKey, tenantId);
  if (cachedStats) return rawResponse(event, cachedStats);

  const fetchStats = async () => {
    const [collections, usersRes, mediaRes] = await Promise.all([
      listDashboardCollections(cms, tenantId),
      cms.auth.listUsers({ tenantId, limit: 1 }),
      cms.media.find({ tenantId, limit: 1 }),
    ]);

    const statsPayload = {
      contentCount: collections.length,
      userCount: usersRes?.success ? (usersRes.data?.pagination?.totalItems ?? 0) : 0,
      mediaCount: mediaRes.success ? (mediaRes.data?.total ?? 0) : 0,
      storageUsed: "0 MB",
      healthStatus: "healthy",
      uptime: process.uptime(),
      timestamp: nowISODateString(),
    };
    cacheService.set(cacheKey, statsPayload, 5000, tenantId);
    return statsPayload;
  };

  const statsData = await cacheService.coalesceQuery(cacheKey, fetchStats);
  return rawResponse(event, statsData);
}

export async function handleDashboardTenantAnalytics({
  event,
  cms,
  tenantId,
}: DashboardContext): Promise<Response> {
  const cacheKey = `dashboard:tenant-analytics:${tenantId || "global"}`;
  const cachedAnalytics = cacheService.getSync<unknown>(cacheKey, tenantId);
  if (cachedAnalytics) return rawResponse(event, cachedAnalytics);

  const fetchAnalytics = async () => {
    const collectionsAndEntriesPromise = (async () => {
      const collections = await listDashboardCollections(cms, tenantId);
      const contentEntryCount = await countCollectionEntries(
        (collection) => cms.db.crud.count(collection, {}, { tenantId }),
        collections,
      );
      return { collectionCount: collections.length, contentEntryCount };
    })();

    const [
      { collectionCount, contentEntryCount },
      usersRes,
      mediaCountRes,
      mediaListRes,
      auditResult,
    ] = await Promise.all([
      collectionsAndEntriesPromise,
      cms.auth.listUsers({ tenantId, limit: 1 }),
      cms.db.crud.count("media", {}, { tenantId }),
      cms.media.find({ tenantId, limit: 2000 }).catch((error) => {
        logger.debug("[dashboard] suppressed error", error);
        return null;
      }),
      auditLogService.queryLogs({ limit: 1000, tenantId: tenantId || undefined }).catch((error) => {
        logger.debug("[dashboard] suppressed error", error);
        return null;
      }),
    ]);

    const userCount = usersRes?.success ? (usersRes.data?.pagination?.totalItems ?? 0) : 0;
    const mediaCount = mediaCountRes.success ? (mediaCountRes.data ?? 0) : 0;

    let totalStorageBytes = 0;
    const mediaItems =
      mediaListRes?.success && mediaListRes.data?.items ? mediaListRes.data.items : [];
    for (let i = 0; i < mediaItems.length; i++) {
      totalStorageBytes += (mediaItems[i] as { size?: number }).size || 0;
    }
    if (mediaCount > 2000 && mediaItems.length > 0) {
      totalStorageBytes = Math.round((totalStorageBytes / mediaItems.length) * mediaCount);
    }

    let recentRequestCount = 0;
    if (auditResult?.success && Array.isArray(auditResult.data)) {
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      for (let i = 0; i < auditResult.data.length; i++) {
        if ((auditResult.data[i] as { timestamp: string }).timestamp >= oneDayAgo) {
          recentRequestCount++;
        }
      }
    }

    const units = ["B", "KB", "MB", "GB", "TB"];
    const unitIdx =
      totalStorageBytes === 0
        ? 0
        : Math.min(Math.floor(Math.log(totalStorageBytes) / Math.log(1024)), units.length - 1);
    const formattedStorage =
      totalStorageBytes === 0
        ? "0 B"
        : `${(totalStorageBytes / 1024 ** unitIdx).toFixed(1)} ${units[unitIdx]}`;

    const payload = {
      storage: { bytes: totalStorageBytes, formatted: formattedStorage },
      users: { total: userCount },
      media: { total: mediaCount },
      collections: collectionCount,
      contentEntries: contentEntryCount,
      recentRequests: { last24h: recentRequestCount },
      timestamp: nowISODateString(),
    };
    cacheService.set(cacheKey, payload, 5000, tenantId);
    return payload;
  };

  const analyticsData = await cacheService.coalesceQuery(cacheKey, fetchAnalytics);
  return rawResponse(event, analyticsData);
}

export async function handleDashboardScim({
  event,
  cms,
  tenantId,
}: DashboardContext): Promise<Response> {
  let activeUsers = 0;
  let syncedToday = 0;
  let lastSync = "Never";
  let provider = "Okta";
  let endpointsHealthy = true;

  try {
    const usersRes = await cms.auth.listUsers({ tenantId, limit: 100 });

    if (usersRes?.success && Array.isArray(usersRes.data?.data)) {
      const users = usersRes.data.data;
      activeUsers = users.length;

      const todayMs = new Date().setHours(0, 0, 0, 0);
      let latestCreatedAt: string | Date | undefined;
      let latestMs = -1;
      let firstScimEmail: string | undefined;

      for (let i = 0; i < users.length; i++) {
        const u = users[i];
        if (u.createdAt) {
          const ts = new Date(u.createdAt).getTime();
          if (ts >= todayMs) syncedToday++;
          if (ts > latestMs) {
            latestMs = ts;
            latestCreatedAt = u.createdAt;
          }
        }
        if (firstScimEmail === undefined && (u as { externalId?: unknown }).externalId) {
          firstScimEmail = (u as { email?: string }).email ?? "";
        }
      }
      if (latestCreatedAt) {
        lastSync = getRelativeTime(
          typeof latestCreatedAt === "string" ? latestCreatedAt : latestCreatedAt.toISOString(),
        );
      }
      if (firstScimEmail !== undefined) {
        provider = firstScimEmail.includes("okta") ? "Okta" : "Azure AD";
      }
    }
  } catch (error) {
    logger.debug("[dashboard] scim user lookup failed", error);
    endpointsHealthy = false;
  }

  return rawResponse(event, {
    status: endpointsHealthy ? "healthy" : "degraded",
    activeUsers,
    syncedToday,
    lastSync,
    provider,
    endpointsHealthy,
    lastError: null,
  });
}

export async function handleDashboardLast5Content({
  event,
  cms,
  tenantId,
  query,
}: DashboardContext): Promise<Response> {
  const searchResult = await cms.collections.search("", {
    tenantId,
    limit: query.limit,
    sortField: "updatedAt",
    sortDirection: "desc",
    isAdmin: true,
  });

  const items = (searchResult.items || []) as Array<Record<string, unknown>>;
  const authorIds = Array.from(
    new Set(
      items
        .map((item) => item.createdBy || item.author || item.updatedBy)
        .filter((id): id is string => typeof id === "string" && id.length > 0 && id !== "system"),
    ),
  );

  const authorMap = new Map<string, string>();
  if (authorIds.length > 0) {
    await Promise.all(
      authorIds.map(async (userId) => {
        try {
          const userRes = await cms.auth.getUserById(userId, { tenantId });
          if (userRes?.success && userRes.data) {
            const u = userRes.data;
            authorMap.set(userId, u.username || u.email || String(userId));
          }
        } catch (error) {
          logger.debug("[dashboard] suppressed error", error);
        }
      }),
    );
  }

  const mapped = items.map((item) => {
    const rawAuthor = item.createdBy || item.author || item.updatedBy || "system";
    const displayAuthor = authorMap.get(String(rawAuthor)) || String(rawAuthor);
    const col = item._collection as { name?: string; id?: string } | undefined;
    return {
      id: item._id || item.id,
      // Pass the raw candidate fields through so the widget can resolve a
      // display title with the active language (title/name/label/slug/path).
      title: item.title ?? null,
      name: item.name ?? null,
      label: item.label ?? null,
      slug: item.slug ?? null,
      path: item.path ?? null,
      collection: col?.name || col?.id || "unknown",
      createdAt: item.createdAt || item.updatedAt,
      createdBy: displayAuthor,
      status: item.status || "published",
    };
  });

  return rawResponse(event, mapped);
}

export async function handleDashboardLast5Media({
  event,
  cms,
  tenantId,
  query,
}: DashboardContext): Promise<Response> {
  const result = await cms.media.find({ tenantId, limit: query.limit });
  return rawResponse(event, result.success ? result.data.items || [] : []);
}

export async function handleDashboardOnlineUsers({
  event,
  cms,
  tenantId,
}: DashboardContext): Promise<Response> {
  const sessionDurationMs = parseSessionDuration("1d");
  const sessionsRes = await cms.auth.getAllActiveSessions({ tenantId });
  const sessions = sessionsRes.success && Array.isArray(sessionsRes.data) ? sessionsRes.data : [];

  const sessionByUser = new Map<string, Session>();
  for (const session of sessions) {
    const userId = String(session.user_id);
    const existing = sessionByUser.get(userId);
    if (!existing) {
      sessionByUser.set(userId, session);
      continue;
    }
    if (
      estimateSessionStartMs(session, sessionDurationMs) <
      estimateSessionStartMs(existing, sessionDurationMs)
    ) {
      sessionByUser.set(userId, session);
    }
  }

  const userIds = [...sessionByUser.keys()];
  const userLookups = await Promise.all(
    userIds.map(async (userId) => {
      try {
        const userResult = await cms.auth.getUserById(userId, { tenantId });
        return userResult?.success ? userResult.data : null;
      } catch (error) {
        logger.debug("[dashboard] online-user lookup failed", error);
        return null;
      }
    }),
  );

  const onlineUsers = userIds
    .map((userId, index) => {
      const user = userLookups[index];
      const session = sessionByUser.get(userId)!;
      const sessionStart = estimateSessionStartMs(session, sessionDurationMs);
      const onlineMinutes = Math.max(0, Math.floor((Date.now() - sessionStart) / 60000));

      return {
        id: userId,
        name: user?.username || user?.email || "Unknown",
        email: user?.email || "",
        role: user?.role || "user",
        avatarUrl: user?.avatar || null,
        onlineTime: formatOnlineDuration(onlineMinutes),
        onlineMinutes,
      };
    })
    .sort((a, b) => b.onlineMinutes - a.onlineMinutes);

  return rawResponse(event, { onlineUsers });
}
