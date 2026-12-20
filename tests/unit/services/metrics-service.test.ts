/**
 * @file tests/unit/services/metrics-service.test.ts
 * @description Metrics uptime semantics: uptime is process uptime (ms) and must
 * stay monotonic across the hourly request-counter rollover and explicit resets.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe("metrics-service uptime", () => {
  it("survives the hourly counter rollover", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    vi.resetModules();

    const { metricsService } = await import("@src/services/observability/metrics-service");

    metricsService.incrementRequests();
    const initial = metricsService.getReport();
    expect(initial.uptime).toBe(0);
    expect(initial.requests.total).toBe(1);

    // Past the 60-minute window: request counters roll over, process uptime continues.
    vi.advanceTimersByTime(61 * 60 * 1000);
    const rolled = metricsService.getReport();
    expect(rolled.requests.total).toBe(0);
    expect(rolled.uptime).toBe(61 * 60 * 1000);

    metricsService.destroy();
  });

  it("keeps uptime monotonic across an explicit reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    vi.resetModules();

    const { metricsService } = await import("@src/services/observability/metrics-service");

    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(metricsService.getReport().uptime).toBe(5 * 60 * 1000);

    metricsService.reset();
    expect(metricsService.getReport().uptime).toBe(5 * 60 * 1000);

    metricsService.destroy();
  });
});
