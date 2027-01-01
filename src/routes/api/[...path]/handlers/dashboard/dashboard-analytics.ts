/**
 * @file src/routes/api/[...path]/handlers/dashboard/dashboard-analytics.ts
 * @description Commerce snapshot (`commerce-orders`, `commerce-inventory`) and
 * collection analytics (`sources`, `metric`, `chart`, `list`) dashboard handlers.
 *
 * Features:
 * - Graceful `{ available: false }` snapshots when ecommerce preset collections are absent
 * - Coalesced L1 caching for collection analytics queries
 * - Shared JSON filter parsing with debug-logged malformed-filter tolerance
 */

import { logger } from "@utils/logger";
import { raise } from "@utils/error-handling";
import type { LocalCMS } from "@src/services/sdk";
import { cacheService } from "@src/databases/cache/cache-service";
import {
  commerceRows,
  emptyInventorySnapshot,
  emptyOrdersSnapshot,
  summarizeInventory,
  summarizeOrders,
} from "@src/services/commerce/dashboard-snapshot";
import {
  collectionAnalyticsService,
  type AnalyticsPeriod,
  type MetricMeasure,
} from "@src/services/analytics/collection-analytics-service";
import type { DatabaseId } from "@src/content/types";
import { rawResponse } from "../base";
import type { DashboardContext } from "./dashboard-system";

/** Resolve a collection by machine name; missing ecommerce preset → null. */
async function resolveNamedCollection(
  cms: LocalCMS,
  names: string[],
  tenantId: DatabaseId,
): Promise<string | null> {
  for (const name of names) {
    try {
      const schema = await cms.collections.getSchema(name, tenantId);
      if (schema?._id) return String(schema._id);
    } catch (error) {
      logger.debug("[dashboard] collection alias lookup missed", error);
    }
  }
  return null;
}

function parseOptionalFilter(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    // Only a plain object is a filter; an array or primitive must not reach the query builder.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch (error) {
    logger.debug("[dashboard] suppressed error", error);
    return undefined;
  }
}

export async function handleDashboardCommerceOrders({
  event,
  cms,
  tenantId,
  query,
}: DashboardContext): Promise<Response> {
  const collectionId = await resolveNamedCollection(cms, ["orders"], tenantId);
  if (!collectionId) {
    return rawResponse(event, emptyOrdersSnapshot());
  }
  const found = await cms.collections.find(collectionId, {
    tenantId,
    limit: Math.max(query.limit || 20, 20),
    sortField: "createdAt",
    sortDirection: "desc",
    user: event.locals.user,
    publicationFilter: "all",
  });
  return rawResponse(event, summarizeOrders(commerceRows(found), query.limit || 5));
}

export async function handleDashboardCommerceInventory({
  event,
  cms,
  tenantId,
  query,
}: DashboardContext): Promise<Response> {
  const collectionId = await resolveNamedCollection(cms, ["products"], tenantId);
  if (!collectionId) {
    return rawResponse(event, emptyInventorySnapshot());
  }
  const found = await cms.collections.find(collectionId, {
    tenantId,
    limit: 100,
    sortField: "updatedAt",
    sortDirection: "desc",
    user: event.locals.user,
    publicationFilter: "all",
  });
  return rawResponse(event, summarizeInventory(commerceRows(found), query.limit || 8));
}

export async function handleDashboardAnalytics({
  event,
  cms,
  tenantId,
  segments,
  query,
}: DashboardContext): Promise<Response> {
  const { url } = event;
  const subaction = (
    segments[2] ||
    (query.method.startsWith("analytics-") ? query.method.replace("analytics-", "") : "") ||
    url.searchParams.get("action") ||
    url.searchParams.get("type") ||
    "sources"
  ).toLowerCase();

  if (subaction === "sources") {
    const cacheKey = `dashboard:analytics:sources:${tenantId || "global"}`;
    const cached = cacheService.getSync<unknown>(cacheKey, tenantId);
    if (cached) return rawResponse(event, cached);

    const sources = await cacheService.coalesceQuery(cacheKey, async () => {
      const data = await collectionAnalyticsService.getCollectionSources(cms, tenantId);
      cacheService.set(cacheKey, data, 15, tenantId);
      return data;
    });
    return rawResponse(event, sources);
  }

  const collectionId =
    url.searchParams.get("collectionId") || url.searchParams.get("collection") || "";
  if (!collectionId) {
    raise(400, "collectionId is required for analytics", "BAD_REQUEST");
  }

  const filterStr = url.searchParams.get("filter");
  const filter = parseOptionalFilter(filterStr);

  if (subaction === "metric") {
    const measure = (url.searchParams.get("measure") || "count") as MetricMeasure;
    const field = url.searchParams.get("field") || undefined;
    const period = (url.searchParams.get("period") || "all") as AnalyticsPeriod;
    const dateField = url.searchParams.get("dateField") || undefined;
    const startDate = url.searchParams.get("startDate") || undefined;
    const endDate = url.searchParams.get("endDate") || undefined;
    const compare = (url.searchParams.get("compare") || "previous") as "previous" | "none";
    const goalParam = url.searchParams.get("goal");
    const goalNumber = goalParam ? Number(goalParam) : undefined;
    const goal = goalNumber !== undefined && Number.isFinite(goalNumber) ? goalNumber : undefined;

    const cacheKey = `dashboard:analytics:metric:${tenantId || "global"}:${collectionId}:${measure}:${field || ""}:${period}:${dateField || ""}:${startDate || ""}:${endDate || ""}:${compare}:${goal ?? ""}:${filterStr || ""}`;
    const cached = cacheService.getSync<unknown>(cacheKey, tenantId);
    if (cached) return rawResponse(event, cached);

    const metric = await cacheService.coalesceQuery(cacheKey, async () => {
      const data = await collectionAnalyticsService.getMetricData(cms, {
        collectionId,
        tenantId,
        user: event.locals.user,
        measure,
        field,
        period,
        dateField,
        startDate,
        endDate,
        compare,
        goal,
        filter,
      });
      cacheService.set(cacheKey, data, 5, tenantId);
      return data;
    });
    return rawResponse(event, metric);
  }

  if (subaction === "chart") {
    const groupBy = (url.searchParams.get("groupBy") || "time") as "time" | "field";
    const groupField = url.searchParams.get("groupField") || undefined;
    const timeGranularity = (url.searchParams.get("timeGranularity") || "day") as
      | "day"
      | "week"
      | "month"
      | "year";
    const measure = (url.searchParams.get("measure") || "count") as "count" | "sum" | "avg";
    const metricField = url.searchParams.get("metricField") || undefined;
    const period = (url.searchParams.get("period") || "last30") as AnalyticsPeriod;
    const dateField = url.searchParams.get("dateField") || undefined;
    const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit")) || 12, 50));

    const cacheKey = `dashboard:analytics:chart:${tenantId || "global"}:${collectionId}:${groupBy}:${groupField || ""}:${timeGranularity}:${measure}:${metricField || ""}:${period}:${dateField || ""}:${limit}:${filterStr || ""}`;
    const cached = cacheService.getSync<unknown>(cacheKey, tenantId);
    if (cached) return rawResponse(event, cached);

    const chart = await cacheService.coalesceQuery(cacheKey, async () => {
      const data = await collectionAnalyticsService.getChartData(cms, {
        collectionId,
        tenantId,
        user: event.locals.user,
        groupBy,
        groupField,
        timeGranularity,
        measure,
        metricField,
        period,
        dateField,
        filter,
        limit,
      });
      cacheService.set(cacheKey, data, 5, tenantId);
      return data;
    });
    return rawResponse(event, chart);
  }

  if (subaction === "list") {
    const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit")) || 5, 50));
    const sortField = url.searchParams.get("sortField") || undefined;
    const sortDirection = (url.searchParams.get("sortDirection") || "desc") as "asc" | "desc";
    const fieldsStr = url.searchParams.get("fields");
    const fields = fieldsStr
      ? fieldsStr
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const cacheKey = `dashboard:analytics:list:${tenantId || "global"}:${collectionId}:${limit}:${sortField || ""}:${sortDirection}:${fieldsStr || ""}:${filterStr || ""}`;
    const cached = cacheService.getSync<unknown>(cacheKey, tenantId);
    if (cached) return rawResponse(event, cached);

    const list = await cacheService.coalesceQuery(cacheKey, async () => {
      const data = await collectionAnalyticsService.getListData(cms, {
        collectionId,
        tenantId,
        user: event.locals.user,
        limit,
        sortField,
        sortDirection,
        fields,
        filter,
      });
      cacheService.set(cacheKey, data, 5, tenantId);
      return data;
    });
    return rawResponse(event, list);
  }

  raise(400, `Unknown analytics subaction: ${subaction}`, "BAD_REQUEST");
}
