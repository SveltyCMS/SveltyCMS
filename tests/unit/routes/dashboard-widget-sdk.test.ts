/**
 * @file tests/unit/routes/dashboard-widget-sdk.test.ts
 * @description Unit coverage for the dashboard widget developer SDK surface.
 *
 * The SDK (`widget-sdk.ts`) re-exports the sandbox contracts and exposes
 * `createWidgetSandbox` plus SSR-safe formatters. Boundaries mocked: per-widget
 * storage and the sandboxed fetcher (network). The formatters run for real.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createWidgetStorage: vi.fn(() => ({
    get: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
    clear: vi.fn(),
  })),
  sandboxedWidgetFetch: vi.fn(async (): Promise<unknown> => ({})),
  isValidDashboardEndpoint: vi.fn(() => true),
}));

vi.mock("../../../src/routes/(app)/dashboard/widget-storage", () => ({
  createWidgetStorage: mocks.createWidgetStorage,
}));

vi.mock("../../../src/routes/(app)/dashboard/widget-sandbox", () => ({
  sandboxedWidgetFetch: mocks.sandboxedWidgetFetch,
  isValidDashboardEndpoint: mocks.isValidDashboardEndpoint,
}));

import {
  createWidgetSandbox,
  formatBytes,
  formatNumber,
  formatPercent,
  formatWidgetTime,
} from "../../../src/routes/(app)/dashboard/widget-sdk";

describe("dashboard widget SDK formatters", () => {
  it("formats bytes with the sandbox zero label", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
  });

  it("formats numbers with locale grouping and clamps non-finite values", () => {
    expect(formatNumber(1234)).toBe("1,234");
    expect(formatNumber(Number.NaN)).toBe("0");
    expect(formatNumber(Number.POSITIVE_INFINITY)).toBe("0");
  });

  it("formats percentages and clamps non-finite values", () => {
    expect(formatPercent(0.5)).toBe("0.5%");
    expect(formatPercent(1, 0)).toBe("1%");
    expect(formatPercent(Number.NaN)).toBe("0%");
  });

  it("formats widget timestamps from Date, number, and ISO string inputs", () => {
    const fromDate = formatWidgetTime(new Date("2026-01-01T10:30:00Z"));
    const fromNumber = formatWidgetTime(new Date("2026-01-01T10:30:00Z").getTime());
    const fromString = formatWidgetTime("2026-01-01T10:30:00Z");

    expect(typeof fromDate).toBe("string");
    expect(fromDate.length).toBeGreaterThan(0);
    expect(typeof fromNumber).toBe("string");
    expect(fromNumber.length).toBeGreaterThan(0);
    expect(typeof fromString).toBe("string");
    expect(fromString.length).toBeGreaterThan(0);
  });
});

describe("createWidgetSandbox", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("builds a sandbox context scoped to the widget/tenant/user", () => {
    const ctx = createWidgetSandbox("widget-1", "MyWidget", "t1", "u1");

    expect(ctx.widgetId).toBe("widget-1");
    expect(ctx.component).toBe("MyWidget");
    expect(typeof ctx.fetch).toBe("function");
    expect(ctx.storage).toBeDefined();
    expect(typeof ctx.notify).toBe("function");
    expect(typeof ctx.requestRefresh).toBe("function");
    expect(typeof ctx.updateSettings).toBe("function");

    expect(mocks.createWidgetStorage).toHaveBeenCalledWith("widget-1", "t1", "u1");
  });

  it("delegates fetch to the sandboxed fetcher", async () => {
    const ctx = createWidgetSandbox("widget-1", "MyWidget");
    mocks.sandboxedWidgetFetch.mockResolvedValueOnce({ data: [1, 2, 3] });

    await expect(ctx.fetch("/api/dashboard/status")).resolves.toEqual({ data: [1, 2, 3] });
    expect(mocks.sandboxedWidgetFetch).toHaveBeenCalledWith("/api/dashboard/status", undefined);
  });

  it("notifies via callback and dispatches a toast event", () => {
    const onNotify = vi.fn();
    const dispatch = vi.fn();
    vi.stubGlobal("window", { dispatchEvent: dispatch });
    const ctx = createWidgetSandbox("widget-1", "MyWidget", "global", "anon", { onNotify });

    ctx.notify("Saved", "success");

    expect(onNotify).toHaveBeenCalledWith("Saved", "success");
    expect(dispatch).toHaveBeenCalledTimes(1);
    const event = dispatch.mock.calls[0][0] as CustomEvent;
    expect(event.type).toBe("svelty:toast");
    expect(event.detail).toEqual({ message: "Saved", type: "success" });
  });

  it("invokes requestRefresh and updateSettings callbacks when provided", async () => {
    const onRequestRefresh = vi.fn(async () => {});
    const onUpdateSettings = vi.fn();
    const ctx = createWidgetSandbox("widget-1", "MyWidget", "global", "anon", {
      onRequestRefresh,
      onUpdateSettings,
    });

    await ctx.requestRefresh();
    expect(onRequestRefresh).toHaveBeenCalledTimes(1);

    ctx.updateSettings({ theme: "dark" });
    expect(onUpdateSettings).toHaveBeenCalledWith({ theme: "dark" });
  });

  it("does nothing when callbacks are omitted", async () => {
    const ctx = createWidgetSandbox("widget-1", "MyWidget");

    await expect(ctx.requestRefresh()).resolves.toBeUndefined();
    expect(() => ctx.updateSettings({ theme: "dark" })).not.toThrow();
  });
});
