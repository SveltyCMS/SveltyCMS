/**
 * @file tests/unit/routes/monitor-helpers.test.ts
 * @description Pure presentation helpers for /config/monitor: attention-first
 * ordering, health summaries, badge token mapping, and honest empty-window formatting.
 */

import { describe, it, expect } from "vitest";
import {
  formatAvgResponseTime,
  formatErrorRate,
  getAttentionSignature,
  getLatestServiceCheck,
  getOverallStateBadgeVariant,
  getServiceStatusBadge,
  getServiceStatusDotClass,
  getThreatBadgeProps,
  getWebhookActivePercent,
  isAttentionStatus,
  sortMonitorServices,
  summarizeMonitorServices,
} from "../../../src/routes/(app)/config/monitor/monitor-helpers";

describe("monitor helpers", () => {
  describe("isAttentionStatus", () => {
    it("treats healthy and skipped as non-attention, everything else as attention", () => {
      expect(isAttentionStatus("healthy")).toBe(false);
      expect(isAttentionStatus("skipped")).toBe(false);
      expect(isAttentionStatus("unhealthy")).toBe(true);
      expect(isAttentionStatus("initializing")).toBe(true);
      expect(isAttentionStatus("maintenance")).toBe(true);
      expect(isAttentionStatus("unknown-state")).toBe(true);
    });
  });

  describe("sortMonitorServices", () => {
    it("orders unhealthy → maintenance → initializing → healthy → skipped, stable within a rank", () => {
      const input = [
        { name: "database", status: "healthy" },
        { name: "search", status: "skipped" },
        { name: "cacheWarming", status: "initializing" },
        { name: "cache", status: "unhealthy" },
        { name: "media", status: "healthy" },
        { name: "auth", status: "maintenance" },
      ];

      expect(sortMonitorServices(input).map((svc) => svc.name)).toEqual([
        "cache",
        "auth",
        "cacheWarming",
        "database",
        "media",
        "search",
      ]);
      // Original array is untouched.
      expect(input[0].name).toBe("database");
    });
  });

  describe("summarizeMonitorServices", () => {
    it("counts healthy, skipped, and attention services", () => {
      const summary = summarizeMonitorServices([
        { status: "healthy" },
        { status: "healthy" },
        { status: "skipped" },
        { status: "unhealthy" },
        { status: "mystery" },
      ]);
      expect(summary).toEqual({ total: 5, healthy: 2, skipped: 1, attention: 2 });
    });

    it("returns zero attention for an empty list", () => {
      expect(summarizeMonitorServices([])).toEqual({
        total: 0,
        healthy: 0,
        skipped: 0,
        attention: 0,
      });
    });
  });

  describe("getAttentionSignature", () => {
    it("changes only when the attention set changes", () => {
      const healthy = [{ name: "db", status: "healthy" }];
      const degraded = [
        { name: "db", status: "healthy" },
        { name: "cache", status: "unhealthy" },
      ];
      const alsoDegraded = [
        { name: "cache", status: "unhealthy" },
        { name: "db", status: "healthy" },
      ];
      const worse = [
        { name: "db", status: "unhealthy" },
        { name: "cache", status: "unhealthy" },
      ];

      expect(getAttentionSignature(healthy)).toBe("");
      expect(getAttentionSignature(degraded)).toBe("cache:unhealthy");
      expect(getAttentionSignature(alsoDegraded)).toBe(getAttentionSignature(degraded));
      expect(getAttentionSignature(worse)).not.toBe(getAttentionSignature(degraded));
    });
  });

  describe("getLatestServiceCheck", () => {
    it("returns the most recent valid timestamp, ignoring missing values", () => {
      expect(getLatestServiceCheck([])).toBeNull();
      expect(
        getLatestServiceCheck([
          { lastChecked: null },
          { lastChecked: 1_000 },
          { lastChecked: 2_500 },
        ]),
      ).toBe(2_500);
    });
  });

  describe("badge mapping", () => {
    it("maps service health to tokens without erroring skipped/maintenance services", () => {
      expect(getServiceStatusBadge("healthy")).toEqual({ variant: "primary" });
      expect(getServiceStatusBadge("unhealthy")).toEqual({ variant: "error" });
      expect(getServiceStatusBadge("initializing")).toEqual({
        preset: "tonal",
        color: "primary",
      });
      expect(getServiceStatusBadge("maintenance")).toEqual({ preset: "tonal", color: "warning" });
      expect(getServiceStatusBadge("skipped")).toEqual({ preset: "tonal", color: "surface" });
    });

    it("maps overall system state honestly", () => {
      expect(getOverallStateBadgeVariant("READY")).toBe("success");
      expect(getOverallStateBadgeVariant("WARMED")).toBe("success");
      expect(getOverallStateBadgeVariant("FAILED")).toBe("error");
      expect(getOverallStateBadgeVariant("DEGRADED")).toBe("warning");
      expect(getOverallStateBadgeVariant("IDLE")).toBe("warning");
    });

    it("maps threat levels to severity tokens", () => {
      expect(getThreatBadgeProps("critical")).toEqual({ variant: "error" });
      expect(getThreatBadgeProps("high")).toEqual({ variant: "error" });
      expect(getThreatBadgeProps("medium")).toEqual({ variant: "warning" });
      expect(getThreatBadgeProps("low")).toEqual({ preset: "tonal", color: "surface" });
    });

    it("returns a dot class for every status", () => {
      expect(getServiceStatusDotClass("healthy")).toBe("bg-success-500");
      expect(getServiceStatusDotClass("unhealthy")).toBe("bg-error-500");
      expect(getServiceStatusDotClass("initializing")).toBe("bg-tertiary-500");
      expect(getServiceStatusDotClass("maintenance")).toBe("bg-warning-500");
      expect(getServiceStatusDotClass("skipped")).toBe("bg-surface-500/40");
    });
  });

  describe("metric formatting", () => {
    it("clamps the active webhook ratio", () => {
      expect(getWebhookActivePercent({ total: 0, active: 0 })).toBe(0);
      expect(getWebhookActivePercent({ total: 4, active: 1 })).toBe(25);
      expect(getWebhookActivePercent({ total: 3, active: 3 })).toBe(100);
      expect(getWebhookActivePercent({ total: 2, active: 10 })).toBe(100);
    });

    it("reports N/A for empty request windows", () => {
      expect(formatErrorRate({ total: 0, errorRate: 0 })).toBe("N/A");
      expect(formatAvgResponseTime({ total: 0, avgResponseTime: 0 })).toBe("N/A");
    });

    it("formats populated request windows", () => {
      expect(formatErrorRate({ total: 10, errorRate: 12.345 })).toBe("12.3%");
      expect(formatAvgResponseTime({ total: 10, avgResponseTime: 12.6 })).toBe("13ms");
    });
  });
});
