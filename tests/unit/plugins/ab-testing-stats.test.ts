/**
 * @file tests/unit/plugins/ab-testing-stats.test.ts
 * @description A/B Testing plugin — statistical engine. Pins the always-valid
 * guarantee under repeated peeking (the whole reason for the plugin), the SRM
 * diagnostic, sample-size planning, CUPED and guardrails.
 */

import { describe, expect, it } from "vitest";
import {
  adjustedVariance,
  confidenceSequence,
  cupedTheta,
  guardrailDecision,
  logGamma,
  postVariance,
  sampleSizePerArm,
  srmPValue,
  summarizeSequential,
  type CupedPair,
  type VariantSample,
} from "@src/plugins/ab-testing/stats";

/** Deterministic PRNG so the simulation is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("ab-testing statistics", () => {
  it("computes logGamma at known points", () => {
    expect(logGamma(1)).toBeCloseTo(0, 10);
    expect(logGamma(2)).toBeCloseTo(0, 10);
    expect(logGamma(0.5)).toBeCloseTo(Math.log(Math.sqrt(Math.PI)), 10);
  });

  it("confidence sequence contains the MLE and narrows with more data", () => {
    const small = confidenceSequence(5, 10, 1, 0.05);
    const large = confidenceSequence(500, 1000, 1, 0.05);
    expect(small).not.toBeNull();
    expect(large).not.toBeNull();
    expect(small!.lower).toBeLessThanOrEqual(0.5);
    expect(small!.upper).toBeGreaterThanOrEqual(0.5);
    expect(large!.upper - large!.lower).toBeLessThan(small!.upper - small!.lower);
  });

  it("is always-valid: repeated peeking of two identical arms rarely crosses zero", () => {
    // Twelve independent two-arm streams is 12 × peeks tests of the
    // simultaneous difference interval; alpha = 0.05 must cover all of them.
    const alpha = 0.05;
    const trials = 300;
    const maxSamples = 200;
    const peekEvery = 10;
    let falsePositives = 0;
    const rng = mulberry32(0xabc123);

    for (let trial = 0; trial < trials; trial++) {
      let controlS = 0;
      let controlN = 0;
      let variantS = 0;
      let variantN = 0;
      for (let i = 1; i <= maxSamples; i++) {
        // Both arms drawn from the SAME p = 0.5 — any "winner" is a false positive.
        if (rng() < 0.5) controlS++;
        if (rng() < 0.5) variantS++;
        controlN++;
        variantN++;
        if (i % peekEvery !== 0) continue;
        const samples: VariantSample[] = [
          { id: "control", weight: 50, visitors: controlN, convertedVisitors: controlS },
          { id: "variant", weight: 50, visitors: variantN, convertedVisitors: variantS },
        ];
        const report = summarizeSequential(samples, alpha);
        if (report?.comparisons.some((c) => c.significant)) {
          falsePositives++;
          break;
        }
      }
    }

    const rate = falsePositives / trials;
    expect(rate).toBeLessThanOrEqual(alpha + 0.03);
  });

  it("detects a real difference once the evidence is strong", () => {
    const report = summarizeSequential(
      [
        { id: "control", weight: 50, visitors: 5000, convertedVisitors: 500 },
        { id: "variant", weight: 50, visitors: 5000, convertedVisitors: 800 },
      ],
      0.05,
    );
    expect(report).not.toBeNull();
    const variant = report!.comparisons.find((c) => c.id === "variant");
    expect(variant?.significant).toBe(true);
    expect(variant?.difference).toBeGreaterThan(0);
  });

  it("SRM flags imbalanced splits and passes balanced ones", () => {
    expect(srmPValue([100, 100], [0.5, 0.5])).toBeGreaterThan(0.9);
    expect(srmPValue([200, 50], [0.5, 0.5])!).toBeLessThan(0.01);
    expect(srmPValue([0, 10], [0, 1])).toBeGreaterThan(0.5);
    expect(srmPValue([10, 0], [0, 1])).toBe(0);
    expect(srmPValue([1], [1])).toBeNull();
  });

  it("plans a fixed-horizon sample size close to Fleiss", () => {
    // 10% → 12%, α=0.05, power=0.8, even split is ~3,841 per arm.
    const n = sampleSizePerArm(0.1, 0.12);
    expect(n).toBeGreaterThan(3600);
    expect(n).toBeLessThan(4100);
  });

  it("CUPED reduces post-outcome variance", () => {
    const pairs: CupedPair[] = Array.from({ length: 400 }, (_, i) => {
      const pre = i % 37;
      const post = pre * 0.8 + ((i * 13) % 11);
      return { pre, post };
    });
    const theta = cupedTheta(pairs);
    const globalPreMean = pairs.reduce((sum, p) => sum + p.pre, 0) / pairs.length;
    const raw = postVariance(pairs);
    const adjusted = adjustedVariance(pairs, theta, globalPreMean);
    expect(theta).toBeGreaterThan(0);
    expect(adjusted).not.toBeNull();
    expect(adjusted!).toBeLessThan(raw!);
  });

  it("guardrail pauses on a clearly worse error rate or p95", () => {
    const errorBreach = guardrailDecision({
      control: { errors: 5, requests: 2000, p95Ms: 100 },
      variant: { errors: 120, requests: 2000, p95Ms: 100 },
      latencyTolerance: 1.2,
    });
    expect(errorBreach.pause).toBe(true);

    const latencyBreach = guardrailDecision({
      control: { errors: 5, requests: 2000, p95Ms: 100 },
      variant: { errors: 5, requests: 2000, p95Ms: 180 },
      latencyTolerance: 1.2,
    });
    expect(latencyBreach.pause).toBe(true);

    const healthy = guardrailDecision({
      control: { errors: 5, requests: 2000, p95Ms: 100 },
      variant: { errors: 4, requests: 2000, p95Ms: 105 },
      latencyTolerance: 1.2,
    });
    expect(healthy.pause).toBe(false);
  });

  it("guardrail honours the configured absolute error gap", () => {
    // A wide confidence bound (tiny alpha) cannot fire, so only errorDelta can.
    const breach = guardrailDecision({
      control: { errors: 1, requests: 100, p95Ms: 10 },
      variant: { errors: 10, requests: 100, p95Ms: 10 },
      latencyTolerance: 1.2,
      errorDelta: 0.02,
      alpha: 1e-6,
    });
    expect(breach.pause).toBe(true);
    expect(breach.reasons.join(" ")).toContain("points above control");

    const withinTolerance = guardrailDecision({
      control: { errors: 1, requests: 100, p95Ms: 10 },
      variant: { errors: 2, requests: 100, p95Ms: 10 },
      latencyTolerance: 1.2,
      errorDelta: 0.05,
      alpha: 1e-6,
    });
    expect(withinTolerance.pause).toBe(false);
  });
});
