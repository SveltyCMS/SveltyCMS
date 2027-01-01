/**
 * @file tests/unit/api/dashboard-analytics.test.ts
 * @description Unit tests for the dashboard commerce snapshot and collection analytics handlers.
 *
 * Features:
 * - Commerce handlers resolve the preset collection and fall back to `{ available: false }`
 * - Sources handler caches for 15 s and serves cached lists
 * - Metric/chart/list handlers cache for 5 s, parse their parameters and clamp limits
 * - Malformed JSON filters and non-object filters are ignored, valid filters are passed on
 * - Unknown subactions and missing collection ids answer 400
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";
import { createMockRequestEvent } from "../utils/mock-event";

const mocks = vi.hoisted(() => ({
  getSync: vi.fn(),
  set: vi.fn(),
  coalesceQuery: vi.fn((_key: string, fn: () => Promise<unknown>) => fn()),
  getCollectionSources: vi.fn(),
  getMetricData: vi.fn(),
  getChartData: vi.fn(),
  getListData: vi.fn(),
  commerceRows: vi.fn((found: unknown) =>
    Array.isArray(found)
      ? found
      : Array.isArray((found as { documents?: unknown })?.documents)
        ? (found as { documents: unknown[] }).documents
        : [],
  ),
  emptyInventorySnapshot: vi.fn(() => ({ available: false, items: [] })),
  emptyOrdersSnapshot: vi.fn(() => ({ available: false, orders: [] })),
  summarizeInventory: vi.fn((rows: unknown[], limit: number) => ({ rows, limit })),
  summarizeOrders: vi.fn((rows: unknown[], limit: number) => ({ rows, limit })),
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    getSync: mocks.getSync,
    set: mocks.set,
    coalesceQuery: mocks.coalesceQuery,
  },
}));
vi.mock("@src/services/analytics/collection-analytics-service", () => ({
  collectionAnalyticsService: {
    getCollectionSources: mocks.getCollectionSources,
    getMetricData: mocks.getMetricData,
    getChartData: mocks.getChartData,
    getListData: mocks.getListData,
  },
}));
vi.mock("@src/services/commerce/dashboard-snapshot", () => ({
  commerceRows: mocks.commerceRows,
  emptyInventorySnapshot: mocks.emptyInventorySnapshot,
  emptyOrdersSnapshot: mocks.emptyOrdersSnapshot,
  summarizeInventory: mocks.summarizeInventory,
  summarizeOrders: mocks.summarizeOrders,
}));

import {
  handleDashboardAnalytics,
  handleDashboardCommerceInventory,
  handleDashboardCommerceOrders,
} from "@src/routes/api/[...path]/handlers/dashboard/dashboard-analytics";

const tenantId = "tenant-1" as DatabaseId;

function ctx(path = "", opts: { method?: string; segments?: string[]; limit?: number } = {}) {
  const event = createMockRequestEvent({
    method: "GET",
    url: `http://localhost/api/dashboard${path}`,
  }) as unknown as RequestEvent;
  return {
    event,
    cms: {
      collections: { getSchema: vi.fn(), find: vi.fn() },
    } as unknown as LocalCMS,
    tenantId,
    segments: opts.segments ?? ["dashboard", "analytics"],
    query: { method: opts.method ?? "dashboard", limit: opts.limit },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSync.mockReturnValue(undefined);
  mocks.coalesceQuery.mockImplementation((_key: string, fn: () => Promise<unknown>) => fn());
});

describe("handleDashboardCommerceOrders", () => {
  it("returns the empty snapshot when the orders collection is missing", async () => {
    const context = ctx();
    (context.cms.collections.getSchema as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const res = await handleDashboardCommerceOrders(context as never);
    const body = await res.json();

    expect(body).toEqual({ available: false, orders: [] });
    expect(context.cms.collections.find).not.toHaveBeenCalled();
  });

  it("queries the orders collection with a minimum page of 20 rows", async () => {
    const context = ctx();
    (context.cms.collections.getSchema as ReturnType<typeof vi.fn>).mockResolvedValue({
      _id: "c-orders",
    });
    (context.cms.collections.find as ReturnType<typeof vi.fn>).mockResolvedValue({
      documents: [{ id: "o1" }],
    });

    const body = await (await handleDashboardCommerceOrders(context as never)).json();

    expect(context.cms.collections.find).toHaveBeenCalledWith(
      "c-orders",
      expect.objectContaining({ limit: 20, sortField: "createdAt", sortDirection: "desc" }),
    );
    expect(mocks.commerceRows).toHaveBeenCalledWith({ documents: [{ id: "o1" }] });
    expect(body).toEqual({ rows: [{ id: "o1" }], limit: 5 });
  });

  it("honours a larger requested limit", async () => {
    const context = ctx("", { limit: 40 });
    (context.cms.collections.getSchema as ReturnType<typeof vi.fn>).mockResolvedValue({
      _id: "c-orders",
    });
    (context.cms.collections.find as ReturnType<typeof vi.fn>).mockResolvedValue({ documents: [] });

    const body = await (await handleDashboardCommerceOrders(context as never)).json();

    expect(context.cms.collections.find).toHaveBeenCalledWith(
      "c-orders",
      expect.objectContaining({ limit: 40 }),
    );
    expect(body.limit).toBe(40);
  });

  it("treats a failing schema probe as a missing collection", async () => {
    const context = ctx();
    (context.cms.collections.getSchema as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("db down"),
    );

    const body = await (await handleDashboardCommerceOrders(context as never)).json();

    expect(body).toEqual({ available: false, orders: [] });
  });
});

describe("handleDashboardCommerceInventory", () => {
  it("returns the empty snapshot when the products collection is missing", async () => {
    const context = ctx();
    (context.cms.collections.getSchema as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const body = await (await handleDashboardCommerceInventory(context as never)).json();

    expect(body).toEqual({ available: false, items: [] });
  });

  it("queries 100 products sorted by updatedAt", async () => {
    const context = ctx();
    (context.cms.collections.getSchema as ReturnType<typeof vi.fn>).mockResolvedValue({
      _id: "c-products",
    });
    (context.cms.collections.find as ReturnType<typeof vi.fn>).mockResolvedValue({
      documents: [{ id: "p1" }],
    });

    const body = await (await handleDashboardCommerceInventory(context as never)).json();

    expect(context.cms.collections.getSchema).toHaveBeenCalledWith("products", tenantId);
    expect(context.cms.collections.find).toHaveBeenCalledWith(
      "c-products",
      expect.objectContaining({ limit: 100, sortField: "updatedAt", sortDirection: "desc" }),
    );
    expect(body).toEqual({ rows: [{ id: "p1" }], limit: 8 });
  });
});

describe("handleDashboardAnalytics — sources", () => {
  it("returns the sources and caches them for 15 seconds", async () => {
    const sources = [{ name: "posts", count: 3 }];
    mocks.getCollectionSources.mockResolvedValue(sources);

    const body = await (await handleDashboardAnalytics(ctx() as never)).json();

    expect(body).toEqual(sources);
    expect(mocks.getCollectionSources).toHaveBeenCalledWith(expect.anything(), tenantId);
    expect(mocks.set).toHaveBeenCalledWith(
      "dashboard:analytics:sources:tenant-1",
      sources,
      15,
      tenantId,
    );
  });

  it("serves a cached source list without calling the service", async () => {
    mocks.getSync.mockReturnValue([{ name: "cached" }]);

    const body = await (await handleDashboardAnalytics(ctx() as never)).json();

    expect(body).toEqual([{ name: "cached" }]);
    expect(mocks.getCollectionSources).not.toHaveBeenCalled();
  });

  it("derives the subaction from the method name", async () => {
    mocks.getCollectionSources.mockResolvedValue([]);

    await handleDashboardAnalytics(ctx("", { method: "analytics-sources" }) as never);

    expect(mocks.getCollectionSources).toHaveBeenCalled();
  });
});

describe("handleDashboardAnalytics — metric", () => {
  it("rejects a missing collection id", async () => {
    const call = handleDashboardAnalytics(
      ctx("", { segments: ["dashboard", "analytics", "metric"] }) as never,
    );
    await expect(call).rejects.toMatchObject({ status: 400 });
    await expect(call).rejects.toThrow("collectionId is required for analytics");
    expect(mocks.getMetricData).not.toHaveBeenCalled();
  });

  it("passes the parsed metric parameters and caches for 5 seconds", async () => {
    mocks.getMetricData.mockResolvedValue({ value: 42 });

    const body = await (
      await handleDashboardAnalytics(
        ctx(
          "?collectionId=c1&sub=metric&measure=sum&field=price&period=last7&dateField=createdAt&startDate=2026-01-01&endDate=2026-01-07&compare=none&goal=100",
          { segments: ["dashboard", "analytics", "metric"] },
        ) as never,
      )
    ).json();

    expect(body).toEqual({ value: 42 });
    expect(mocks.getMetricData).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        collectionId: "c1",
        tenantId,
        measure: "sum",
        field: "price",
        period: "last7",
        dateField: "createdAt",
        startDate: "2026-01-01",
        endDate: "2026-01-07",
        compare: "none",
        goal: 100,
      }),
    );
    expect(mocks.set).toHaveBeenCalledWith(
      expect.stringContaining("dashboard:analytics:metric:tenant-1:c1:sum:price:last7"),
      { value: 42 },
      5,
      tenantId,
    );
  });

  it("uses defaults and drops a non-numeric goal", async () => {
    mocks.getMetricData.mockResolvedValue({ value: 1 });

    await handleDashboardAnalytics(
      ctx("?collectionId=c1&goal=lots", {
        segments: ["dashboard", "analytics", "metric"],
      }) as never,
    );

    expect(mocks.getMetricData).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        measure: "count",
        period: "all",
        compare: "previous",
        goal: undefined,
      }),
    );
  });

  it("passes a valid filter object and ignores malformed or non-object filters", async () => {
    mocks.getMetricData.mockResolvedValue({ value: 1 });
    const call = () =>
      handleDashboardAnalytics(
        ctx("?collectionId=c1", { segments: ["dashboard", "analytics", "metric"] }) as never,
      );

    await handleDashboardAnalytics(
      ctx("?collectionId=c1&filter=%7B%22status%22%3A%22published%22%7D", {
        segments: ["dashboard", "analytics", "metric"],
      }) as never,
    );
    expect(mocks.getMetricData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ filter: { status: "published" } }),
    );

    await call();
    expect(mocks.getMetricData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ filter: undefined }),
    );

    await handleDashboardAnalytics(
      ctx("?collectionId=c1&filter=not-json", {
        segments: ["dashboard", "analytics", "metric"],
      }) as never,
    );
    expect(mocks.getMetricData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ filter: undefined }),
    );

    for (const bad of ["%5B1%2C2%5D", "%22text%22", "5"]) {
      await handleDashboardAnalytics(
        ctx(`?collectionId=c1&filter=${bad}`, {
          segments: ["dashboard", "analytics", "metric"],
        }) as never,
      );
      expect(mocks.getMetricData).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ filter: undefined }),
      );
    }
  });

  it("serves a cached metric", async () => {
    mocks.getSync.mockReturnValue({ value: 7 });

    const body = await (
      await handleDashboardAnalytics(
        ctx("?collectionId=c1", { segments: ["dashboard", "analytics", "metric"] }) as never,
      )
    ).json();

    expect(body).toEqual({ value: 7 });
    expect(mocks.getMetricData).not.toHaveBeenCalled();
  });
});

describe("handleDashboardAnalytics — chart", () => {
  it("uses the chart defaults and caches for 5 seconds", async () => {
    mocks.getChartData.mockResolvedValue({ series: [] });

    await handleDashboardAnalytics(
      ctx("?collectionId=c1", { segments: ["dashboard", "analytics", "chart"] }) as never,
    );

    expect(mocks.getChartData).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        collectionId: "c1",
        groupBy: "time",
        timeGranularity: "day",
        measure: "count",
        period: "last30",
        limit: 12,
      }),
    );
    expect(mocks.set).toHaveBeenCalledWith(
      expect.stringContaining("dashboard:analytics:chart:tenant-1:c1:time"),
      { series: [] },
      5,
      tenantId,
    );
  });

  it("caps the limit at 50 and clamps a negative limit to 1", async () => {
    mocks.getChartData.mockResolvedValue({ series: [] });

    await handleDashboardAnalytics(
      ctx("?collectionId=c1&limit=500", { segments: ["dashboard", "analytics", "chart"] }) as never,
    );
    expect(mocks.getChartData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ limit: 50 }),
    );

    await handleDashboardAnalytics(
      ctx("?collectionId=c1&limit=-3", { segments: ["dashboard", "analytics", "chart"] }) as never,
    );
    expect(mocks.getChartData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ limit: 1 }),
    );
  });

  it("passes custom grouping parameters", async () => {
    mocks.getChartData.mockResolvedValue({ series: [] });

    await handleDashboardAnalytics(
      ctx(
        "?collectionId=c1&groupBy=field&groupField=category&timeGranularity=month&measure=avg&metricField=price&period=last90",
        { segments: ["dashboard", "analytics", "chart"] },
      ) as never,
    );

    expect(mocks.getChartData).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupBy: "field",
        groupField: "category",
        timeGranularity: "month",
        measure: "avg",
        metricField: "price",
        period: "last90",
      }),
    );
  });
});

describe("handleDashboardAnalytics — list", () => {
  it("uses the list defaults and splits custom fields", async () => {
    mocks.getListData.mockResolvedValue([]);

    await handleDashboardAnalytics(
      ctx("?collectionId=c1", { segments: ["dashboard", "analytics", "list"] }) as never,
    );
    expect(mocks.getListData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        limit: 5,
        sortDirection: "desc",
        fields: undefined,
        sortField: undefined,
      }),
    );

    await handleDashboardAnalytics(
      ctx(
        "?collectionId=c1&limit=-2&sortField=title&sortDirection=asc&fields=title%2C%20slug%2C%20",
        {
          segments: ["dashboard", "analytics", "list"],
        },
      ) as never,
    );
    expect(mocks.getListData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        limit: 1,
        sortField: "title",
        sortDirection: "asc",
        fields: ["title", "slug"],
      }),
    );
    expect(mocks.set).toHaveBeenCalledWith(
      expect.stringContaining("dashboard:analytics:list:tenant-1:c1"),
      [],
      5,
      tenantId,
    );
  });

  it("serves a cached list", async () => {
    mocks.getSync.mockReturnValue([{ id: "cached" }]);

    const body = await (
      await handleDashboardAnalytics(
        ctx("?collectionId=c1", { segments: ["dashboard", "analytics", "list"] }) as never,
      )
    ).json();

    expect(body).toEqual([{ id: "cached" }]);
    expect(mocks.getListData).not.toHaveBeenCalled();
  });
});

describe("handleDashboardAnalytics — unknown subaction", () => {
  it("rejects an unknown subaction with 400", async () => {
    const call = handleDashboardAnalytics(
      ctx("?collectionId=c1", { segments: ["dashboard", "analytics", "bogus"] }) as never,
    );
    await expect(call).rejects.toMatchObject({ status: 400 });
    await expect(call).rejects.toThrow("Unknown analytics subaction: bogus");
    expect(mocks.getMetricData).not.toHaveBeenCalled();
    expect(mocks.getChartData).not.toHaveBeenCalled();
    expect(mocks.getListData).not.toHaveBeenCalled();
  });

  it("honours the type parameter as a subaction alias", async () => {
    mocks.getListData.mockResolvedValue([]);

    await handleDashboardAnalytics(
      ctx("?collectionId=c1&type=list", { segments: ["dashboard", "analytics"] }) as never,
    );

    expect(mocks.getListData).toHaveBeenCalled();
  });
});
