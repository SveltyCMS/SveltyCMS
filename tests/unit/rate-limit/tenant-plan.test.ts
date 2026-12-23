/**
 * @file tests/unit/rate-limit/tenant-plan.test.ts
 * @description Tenant rate-limit plan cache: plan → scale mapping, TTL
 * expiry, global/missing tenant fallback, and bounded-entry eviction.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _resetTenantPlans,
  getTenantPlanScale,
  seedTenantPlan,
} from "@utils/rate-limit/tenant-plan";

afterEach(() => {
  _resetTenantPlans();
  vi.restoreAllMocks();
});

describe("tenant plan scale cache", () => {
  it("maps enterprise, pro, free, unknown and null plans", () => {
    seedTenantPlan("ent", "enterprise");
    seedTenantPlan("pro", "pro");
    seedTenantPlan("free", "free");
    seedTenantPlan("custom", "custom");
    seedTenantPlan("none", null);

    expect(getTenantPlanScale("ent")).toBe(3);
    expect(getTenantPlanScale("pro")).toBe(1.5);
    expect(getTenantPlanScale("free")).toBe(1);
    expect(getTenantPlanScale("custom")).toBe(1);
    expect(getTenantPlanScale("none")).toBe(1);
  });

  it("ignores missing and global tenant ids", () => {
    seedTenantPlan(null, "enterprise");
    seedTenantPlan(undefined, "enterprise");
    seedTenantPlan("", "enterprise");
    seedTenantPlan("global", "enterprise");

    expect(getTenantPlanScale("global")).toBe(1);
    expect(getTenantPlanScale(null)).toBe(1);
    expect(getTenantPlanScale(undefined)).toBe(1);
    expect(getTenantPlanScale("")).toBe(1);
  });

  it("returns 1 for misses and stale entries and keeps the 60s TTL boundary", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    seedTenantPlan("acme", "pro");

    expect(getTenantPlanScale("acme", 1_000_000)).toBe(1.5);
    expect(getTenantPlanScale("acme", 1_059_999)).toBe(1.5);
    expect(getTenantPlanScale("acme", 1_060_000)).toBe(1);
    expect(getTenantPlanScale("missing", 1_000_000)).toBe(1);
    expect(now).toHaveBeenCalled();
  });

  it("evicts the oldest entry when the cache reaches its bound", () => {
    for (let i = 0; i < 4_096; i++) seedTenantPlan(`t${i}`, "pro");
    expect(getTenantPlanScale("t0")).toBe(1.5);

    seedTenantPlan("t2048", "enterprise");
    expect(getTenantPlanScale("t0")).toBe(1.5);
    expect(getTenantPlanScale("t2048")).toBe(3);

    seedTenantPlan("t4096", "enterprise");
    expect(getTenantPlanScale("t0")).toBe(1);
    expect(getTenantPlanScale("t1")).toBe(1.5);
    expect(getTenantPlanScale("t4096")).toBe(3);
  });

  it("reset clears every seeded plan", () => {
    seedTenantPlan("acme", "enterprise");
    expect(getTenantPlanScale("acme")).toBe(3);
    _resetTenantPlans();
    expect(getTenantPlanScale("acme")).toBe(1);
  });
});
