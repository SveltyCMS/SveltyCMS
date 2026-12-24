/**
 * @file tests/unit/scripts/check-e2e-coverage-budget.test.ts
 * @description Unit coverage for the E2E coverage budget ratchet.
 *
 * Features:
 * - Summary parsing maps metric percentages and rejects malformed totals
 * - Baseline parsing rejects invalid shapes and falls back on missing tolerance
 * - Missing baseline seeds the first observation; drops beyond tolerance fail
 * - A passing run never lowers the baseline (ratchet upward only)
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOLERANCE_PP,
  evaluateE2ECoverageBudget,
  parseE2EBudgetBaseline,
  parseE2ESummary,
  type E2EBudgetBaseline,
} from "../../../scripts/test/check-e2e-coverage-budget";

function summaryJson(totals: {
  lines: number;
  statements: number;
  functions: number;
  branches: number;
}): string {
  return JSON.stringify({
    generatedAt: "2026-12-24T00:00:00.000Z",
    mode: "merged",
    files: 420,
    totals: {
      lines: { total: 100, covered: totals.lines, pct: totals.lines },
      statements: { total: 100, covered: totals.statements, pct: totals.statements },
      functions: { total: 100, covered: totals.functions, pct: totals.functions },
      branches: { total: 100, covered: totals.branches, pct: totals.branches },
    },
    byArea: {},
  });
}

const baseline: E2EBudgetBaseline = {
  generatedAt: "2026-12-24",
  note: "test",
  tolerance: DEFAULT_TOLERANCE_PP,
  metrics: { lines: 30, statements: 30, functions: 25, branches: 20 },
};

describe("parseE2ESummary", () => {
  it("maps the totals percentages and file count", () => {
    const parsed = parseE2ESummary(
      summaryJson({ lines: 31.5, statements: 32, functions: 26, branches: 21 }),
    );
    expect(parsed.files).toBe(420);
    expect(parsed.totals).toEqual({ lines: 31.5, statements: 32, functions: 26, branches: 21 });
  });

  it("rejects a malformed summary instead of treating it as zero coverage", () => {
    expect(() => parseE2ESummary("{}")).toThrow(/missing totals/);
    expect(() =>
      parseE2ESummary(JSON.stringify({ files: 1, totals: { lines: { pct: 10 } } })),
    ).toThrow(/totals\.statements/);
    expect(() => parseE2ESummary("not json")).toThrow();
  });
});

describe("parseE2EBudgetBaseline", () => {
  it("parses a valid baseline and falls back to the default tolerance", () => {
    const parsed = parseE2EBudgetBaseline(
      JSON.stringify({ metrics: { lines: 30, statements: 30, functions: 25, branches: 20 } }),
    );
    expect(parsed.metrics.lines).toBe(30);
    expect(parsed.tolerance).toBe(DEFAULT_TOLERANCE_PP);
  });

  it("rejects a baseline without metrics or with out-of-range percentages", () => {
    expect(() => parseE2EBudgetBaseline("{}")).toThrow(/missing metrics/);
    expect(() =>
      parseE2EBudgetBaseline(
        JSON.stringify({
          metrics: { lines: 101, statements: 30, functions: 25, branches: 20 },
        }),
      ),
    ).toThrow(/outside 0-100/);
  });
});

describe("evaluateE2ECoverageBudget", () => {
  it("seeds the first observation when no baseline exists", () => {
    const current = parseE2ESummary(
      summaryJson({ lines: 31, statements: 32, functions: 26, branches: 21 }),
    );
    const result = evaluateE2ECoverageBudget(null, current);
    expect(result.ok).toBe(true);
    expect(result.rows.every((row) => row.baseline === null && row.delta === null)).toBe(true);
    expect(result.nextBaseline.metrics).toEqual(current.totals);
  });

  it("fails when any metric drops more than the tolerance", () => {
    const current = parseE2ESummary(
      summaryJson({ lines: 29, statements: 30, functions: 25, branches: 20 }),
    );
    const result = evaluateE2ECoverageBudget(baseline, current);
    expect(result.ok).toBe(false);
    const lines = result.rows.find((row) => row.metric === "lines");
    expect(lines?.dropped).toBe(true);
    expect(lines?.delta).toBeCloseTo(-1);
    // A failing run never rewrites the baseline.
    expect(result.nextBaseline.metrics).toEqual(baseline.metrics);
  });

  it("passes within tolerance but never lowers the baseline", () => {
    const current = parseE2ESummary(
      summaryJson({ lines: 29.8, statements: 30.4, functions: 24.7, branches: 20.2 }),
    );
    const result = evaluateE2ECoverageBudget(baseline, current);
    expect(result.ok).toBe(true);
    expect(result.nextBaseline.metrics).toEqual({
      lines: 30,
      statements: 30.4,
      functions: 25,
      branches: 20.2,
    });
  });
});
