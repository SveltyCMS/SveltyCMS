/**
 * @file tests/unit/rate-limit/adaptive-pressure.test.ts
 * @description Adaptive bucket pressure branches driven by deterministic
 * system-pressure and predictive-clock doubles.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pressureScale: 1,
  predicted: 0,
}));

vi.mock("@utils/rate-limit/system-pressure", () => ({
  getPressureScale: (tier: string) => (tier === "admin" ? 1 : mocks.pressureScale),
}));

vi.mock("@utils/rate-limit/request-clock", () => ({
  getPredictedPressure: () => mocks.predicted,
}));

import { computeAdaptiveBucket, type BaseRateLimitConfig } from "@utils/rate-limit/adaptive";

const BASE: BaseRateLimitConfig = {
  capacity: 100,
  refillPerSecond: 10,
  maxRequests: 100,
  windowMs: 60_000,
};

beforeEach(() => {
  mocks.pressureScale = 1;
  mocks.predicted = 0;
});

describe("computeAdaptiveBucket pressure branches", () => {
  it("applies hard system pressure to non-admin tiers only", () => {
    mocks.pressureScale = 0.5;

    expect(computeAdaptiveBucket(BASE, { userId: "u1" }).capacity).toBe(100);
    expect(computeAdaptiveBucket(BASE, {}).capacity).toBe(50);
    expect(computeAdaptiveBucket(BASE, { role: "admin" }).capacity).toBe(1_000);
  });

  it("applies predictive pressure per tier when hard pressure is idle", () => {
    mocks.predicted = 0.9;

    expect(computeAdaptiveBucket(BASE, { userId: "u1" }, "staff").capacity).toBe(170);
    expect(computeAdaptiveBucket(BASE, { userId: "u1" }, "guest").capacity).toBe(140);
    expect(computeAdaptiveBucket(BASE, {}, "anonymous").capacity).toBe(55);
    expect(computeAdaptiveBucket(BASE, { role: "admin" }, "admin").capacity).toBe(1_000);
  });

  it("keeps full capacity when predicted pressure is at the trigger threshold", () => {
    mocks.predicted = 0.75;

    expect(computeAdaptiveBucket(BASE, {}, "anonymous").capacity).toBe(100);
    expect(computeAdaptiveBucket(BASE, { userId: "u1" }, "guest").capacity).toBe(200);
  });

  it("resolves the tier from context when it is not pre-resolved", () => {
    expect(computeAdaptiveBucket(BASE, { role: "admin" }).capacity).toBe(1_000);
    expect(computeAdaptiveBucket(BASE, { userId: "u1" }).capacity).toBe(200);
  });

  it("floors tiny capacities at 1 and keeps refill positive", () => {
    mocks.pressureScale = 0.001;

    const bucket = computeAdaptiveBucket({ ...BASE, capacity: 1, refillPerSecond: 0 }, {});

    expect(bucket.capacity).toBe(1);
    expect(bucket.refillPerSecond).toBeGreaterThan(0);
  });
});
