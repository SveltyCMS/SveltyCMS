/**
 * @file tests/unit/plugins/ab-testing-metrics.test.ts
 * @description Bounded per-arm metrics used by the automatic guardrail sweep:
 * request/error tallies, nearest-rank p95, per-experiment clearing, bounded size.
 */

import { describe, expect, it } from "vitest";
import { GuardrailMetrics } from "../../../src/plugins/ab-testing/metrics";

describe("ab-testing guardrail metrics", () => {
  it("tallies requests and errors per arm", () => {
    const metrics = new GuardrailMetrics();
    metrics.record("exp", "control", 10, false);
    metrics.record("exp", "control", 20, true);
    metrics.record("exp", "variant", 30, false);

    expect(metrics.snapshot("exp", "control")).toMatchObject({ requests: 2, errors: 1 });
    expect(metrics.snapshot("exp", "variant")).toMatchObject({ requests: 1, errors: 0 });
    expect(metrics.snapshot("exp", "missing")).toEqual({ errors: 0, requests: 0, p95Ms: 0 });
  });

  it("computes a nearest-rank p95 from the retained window", () => {
    const metrics = new GuardrailMetrics();
    for (let i = 1; i <= 20; i += 1) metrics.record("exp", "v", i, false);
    expect(metrics.snapshot("exp", "v").p95Ms).toBe(19);
  });

  it("clears one experiment without touching another", () => {
    const metrics = new GuardrailMetrics();
    metrics.record("exp-a", "v", 5, false);
    metrics.record("exp-b", "v", 5, false);
    metrics.clearExperiment("exp-a");

    expect(metrics.snapshot("exp-a", "v").requests).toBe(0);
    expect(metrics.snapshot("exp-b", "v").requests).toBe(1);
  });

  it("stays bounded across many arms", () => {
    const metrics = new GuardrailMetrics();
    for (let i = 0; i < 5000; i += 1) metrics.record(`exp-${i}`, "v", 1, false);

    expect(metrics.snapshot("exp-0", "v").requests).toBe(0);
    expect(metrics.snapshot("exp-4999", "v").requests).toBe(1);
  });
});
