/**
 * @file tests/unit/benchmarks/precheck-baseline-roll.test.ts
 * @description Unit tests for the rolling pre-check baseline policy
 * (`scripts/test/lib/precheck-baseline.ts`).
 *
 * Pure logic only (no filesystem, no kernel): pins legacy migration, first-run
 * seeding, window append/cap, the lower-median robust statistic, single-outlier
 * tolerance, sustained-regression detection, `PRECHECK_SAVE_BASELINE=1` reset,
 * and malformed-file recovery.
 *
 * ### Features:
 * - Legacy `{ recordedAt, ops: { op: number } }` migrates to one-sample windows
 * - A single +60% spike is tolerated and recorded; three sustained runs fail
 * - A regressed sample is not persisted, so the next slow run keeps failing
 * - Malformed/invalid baseline shapes return `null` and re-seed instead of throwing
 */

import { describe, expect, it } from "vitest";
import {
  appendSample,
  BASELINE_VERSION,
  evaluatePrecheck,
  median,
  normalizePrecheckBaseline,
  parsePrecheckBaseline,
  ROLLING_WINDOW_SIZE,
  type EvaluatePrecheckResult,
  type RollingPrecheckBaseline,
} from "../../../scripts/test/lib/precheck-baseline";

const NOW = "2026-12-25T16:00:00.000Z";
const OLD = "2026-12-21T09:00:00.000Z";

function rolling(ops: Record<string, number[]>, recordedAt: string = OLD): RollingPrecheckBaseline {
  return { version: BASELINE_VERSION, recordedAt, ops };
}

function flat(value: number, count = ROLLING_WINDOW_SIZE): number[] {
  return Array.from({ length: count }, () => value);
}

describe("precheck-baseline median", () => {
  it("computes the middle value for odd sample counts", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([5])).toBe(5);
  });

  it("picks the lower middle value for even sample counts", () => {
    expect(median([1, 2, 3, 4])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2);
    expect(median([10, 5])).toBe(5);
  });

  it("rejects an empty sample set", () => {
    expect(() => median([])).toThrow(RangeError);
  });
});

describe("precheck-baseline legacy migration", () => {
  it("migrates a legacy scalar snapshot to one-sample windows", () => {
    const legacy = JSON.stringify({
      recordedAt: OLD,
      ops: { create: 0.008, findById: 0.0006, update: 0.007, findPage: 0.025 },
    });

    const parsed = parsePrecheckBaseline(legacy);

    expect(parsed).toEqual({
      version: BASELINE_VERSION,
      recordedAt: OLD,
      ops: {
        create: [0.008],
        findById: [0.0006],
        update: [0.007],
        findPage: [0.025],
      },
    });
  });

  it("preserves an existing rolling window array", () => {
    const parsed = normalizePrecheckBaseline({
      version: BASELINE_VERSION,
      recordedAt: OLD,
      ops: { findById: [0.001, 0.002, 0.0015] },
    });

    expect(parsed?.ops.findById).toEqual([0.001, 0.002, 0.0015]);
  });

  it("rejects an unknown future schema version", () => {
    expect(
      normalizePrecheckBaseline({ version: 3, recordedAt: OLD, ops: { findById: [1] } }),
    ).toBeNull();
  });
});

describe("precheck-baseline first-run seeding", () => {
  it("seeds one-sample windows from the current run", () => {
    const current = { create: 0.008, findById: 0.0006, update: 0.007, findPage: 0.025 };

    const result = evaluatePrecheck(null, current, { isoTimestamp: NOW });

    expect(result.mode).toBe("seeded");
    expect(result.baseline).toEqual({
      version: BASELINE_VERSION,
      recordedAt: NOW,
      ops: {
        create: [0.008],
        findById: [0.0006],
        update: [0.007],
        findPage: [0.025],
      },
    });
    expect(result.evaluations).toEqual([]);
    expect(result.regressions).toEqual([]);
  });
});

describe("precheck-baseline rolling window", () => {
  it("appends samples in order and caps at the window size", () => {
    expect(appendSample([1, 2, 3], 4, 5)).toEqual([1, 2, 3, 4]);
    expect(appendSample([1, 2, 3, 4, 5], 6)).toEqual([2, 3, 4, 5, 6]);
    expect(appendSample(flat(1, 7), 2, 7)).toEqual([1, 1, 1, 1, 1, 1, 2]);
  });

  it("keeps the last five samples across an evaluated run sequence", () => {
    let baseline: RollingPrecheckBaseline = rolling({ findById: flat(1) });
    const values = [1.01, 1.02, 1.0, 1.01, 1.02, 1.01];

    for (const value of values) {
      const result = evaluatePrecheck(baseline, { findById: value }, { isoTimestamp: NOW });
      expect(result.regressions).toEqual([]);
      baseline = result.baseline;
    }

    expect(baseline.ops.findById).toEqual([1.02, 1.0, 1.01, 1.02, 1.01]);
    expect(baseline.recordedAt).toBe(NOW);
  });
});

describe("precheck-baseline single outlier tolerance", () => {
  it("tolerates one +60% spike and records it in the window", () => {
    const baseline = rolling({ findById: flat(1) });

    const result = evaluatePrecheck(baseline, { findById: 1.6 }, { isoTimestamp: NOW });
    const op = result.evaluations[0]!;

    expect(result.mode).toBe("evaluated");
    expect(result.regressions).toEqual([]);
    expect(op.regressed).toBe(false);
    expect(op.recorded).toBe(true);
    expect(op.reference).toBe(1);
    expect(op.windowMedian).toBe(1);
    expect(op.slowdownPct).toBe(0);
    expect(op.samples).toBe(ROLLING_WINDOW_SIZE);
    expect(result.baseline.ops.findById).toEqual([1, 1, 1, 1, 1.6]);
  });

  it("tolerates a spike immediately after legacy migration", () => {
    const legacy = parsePrecheckBaseline(JSON.stringify({ recordedAt: OLD, ops: { findById: 1 } }));

    const result = evaluatePrecheck(legacy, { findById: 1.6 }, { isoTimestamp: NOW });
    const op = result.evaluations[0]!;

    expect(result.regressions).toEqual([]);
    expect(op.reference).toBe(1);
    // Lower median of [1, 1.6] is 1, so the first spiky run after migration passes.
    expect(op.windowMedian).toBe(1);
    expect(op.recorded).toBe(true);
    expect(result.baseline.ops.findById).toEqual([1, 1.6]);
  });

  it("returns to normal after a tolerated spike resolves", () => {
    const spike = evaluatePrecheck(
      rolling({ findById: flat(1) }),
      { findById: 1.6 },
      { isoTimestamp: NOW },
    );
    const normal = evaluatePrecheck(spike.baseline, { findById: 1.0 }, { isoTimestamp: NOW });

    expect(normal.regressions).toEqual([]);
    expect(normal.evaluations[0]!.windowMedian).toBe(1);
    expect(normal.baseline.ops.findById).toEqual([1, 1, 1, 1.6, 1]);
  });
});

describe("precheck-baseline sustained regression", () => {
  function sustainedSlowRuns(slow: number, count: number) {
    const results: EvaluatePrecheckResult[] = [];
    let baseline: RollingPrecheckBaseline = rolling({ findById: flat(1) });
    for (let i = 0; i < count; i++) {
      const result = evaluatePrecheck(baseline, { findById: slow }, { isoTimestamp: NOW });
      results.push(result);
      baseline = result.baseline;
    }
    return results;
  }

  it("fails once slow samples become the window majority", () => {
    const [first, second, third] = sustainedSlowRuns(1.6, 3);

    expect(first!.regressions).toEqual([]);
    expect(first!.evaluations[0]!.recorded).toBe(true);
    expect(second!.regressions).toEqual([]);
    expect(second!.evaluations[0]!.recorded).toBe(true);

    expect(third!.regressions).toHaveLength(1);
    expect(third!.regressions[0]).toMatch(/findById: \+60\.0% over rolling median/);
    const op = third!.evaluations[0]!;
    expect(op.regressed).toBe(true);
    expect(op.recorded).toBe(false);
    expect(op.reference).toBe(1);
    expect(op.windowMedian).toBe(1.6);
    expect(op.slowdownPct).toBeCloseTo(60, 5);
    expect(op.samples).toBe(ROLLING_WINDOW_SIZE);
    // The failing sample is rejected, so the window does not absorb the regression.
    expect(third!.baseline.ops.findById).toEqual([1, 1, 1, 1.6, 1.6]);
  });

  it("keeps failing on subsequent slow runs instead of re-baselining", () => {
    const [, , third] = sustainedSlowRuns(1.6, 3);
    const fourth = evaluatePrecheck(third!.baseline, { findById: 1.6 }, { isoTimestamp: NOW });

    expect(fourth.regressions).toHaveLength(1);
    expect(fourth.evaluations[0]!.recorded).toBe(false);
    expect(fourth.baseline.ops.findById).toEqual([1, 1, 1, 1.6, 1.6]);
  });

  it("passes again once the slowdown is fixed", () => {
    const [, , third] = sustainedSlowRuns(1.6, 3);
    const fixed = evaluatePrecheck(third!.baseline, { findById: 1.0 }, { isoTimestamp: NOW });
    const next = evaluatePrecheck(fixed.baseline, { findById: 1.0 }, { isoTimestamp: NOW });

    expect(fixed.regressions).toEqual([]);
    expect(fixed.evaluations[0]!.windowMedian).toBe(1);
    expect(next.regressions).toEqual([]);
    expect(next.baseline.ops.findById).toEqual([1, 1.6, 1.6, 1, 1]);
  });

  it("respects a custom slowdown threshold", () => {
    const lenient: EvaluatePrecheckResult[] = [];
    let baseline = rolling({ findById: flat(1) });
    for (let i = 0; i < 4; i++) {
      const result = evaluatePrecheck(
        baseline,
        { findById: 1.6 },
        { isoTimestamp: NOW, maxSlowdownPct: 100 },
      );
      lenient.push(result);
      baseline = result.baseline;
    }

    expect(lenient.every((result) => result.regressions.length === 0)).toBe(true);
  });
});

describe("precheck-baseline reset via save flag", () => {
  it("discards the window and seeds from the current run", () => {
    const baseline = rolling({ findById: flat(1) });

    const result = evaluatePrecheck(
      baseline,
      { findById: 10 },
      { isoTimestamp: NOW, saveBaseline: true },
    );

    expect(result.mode).toBe("reset");
    expect(result.regressions).toEqual([]);
    expect(result.evaluations).toEqual([]);
    expect(result.baseline).toEqual({
      version: BASELINE_VERSION,
      recordedAt: NOW,
      ops: { findById: [10] },
    });
  });

  it("resets even when no baseline file exists yet", () => {
    const result = evaluatePrecheck(
      null,
      { findById: 2 },
      { isoTimestamp: NOW, saveBaseline: true },
    );

    expect(result.mode).toBe("reset");
    expect(result.baseline.ops.findById).toEqual([2]);
  });
});

describe("precheck-baseline malformed file recovery", () => {
  it("returns null for malformed JSON or unusable shapes", () => {
    expect(parsePrecheckBaseline("{ not json")).toBeNull();
    expect(parsePrecheckBaseline("[]")).toBeNull();
    expect(parsePrecheckBaseline(JSON.stringify({ recordedAt: OLD }))).toBeNull();
    expect(parsePrecheckBaseline(JSON.stringify({ ops: {} }))).toBeNull();
    expect(
      parsePrecheckBaseline(JSON.stringify({ version: 3, ops: { findById: [1] } })),
    ).toBeNull();
  });

  it("drops invalid entries and keeps valid samples", () => {
    const parsed = normalizePrecheckBaseline({
      recordedAt: OLD,
      ops: {
        wrong: "nope",
        zero: 0,
        negative: -2,
        mixed: [0, -1, "x", 0.5, 1.5],
      },
    });

    expect(parsed?.ops).toEqual({ mixed: [0.5, 1.5] });
  });

  it("re-seeds when given a recovered null baseline", () => {
    const recovered = parsePrecheckBaseline("garbage");
    const result = evaluatePrecheck(
      recovered,
      { create: 0.008, findById: 0.0006, update: 0.007, findPage: 0.025 },
      { isoTimestamp: NOW },
    );

    expect(result.mode).toBe("seeded");
    expect(result.baseline.ops.findById).toEqual([0.0006]);
    expect(result.regressions).toEqual([]);
  });

  it("seeds a new op without failing the gate", () => {
    const baseline = rolling({ findById: flat(1) });

    const result = evaluatePrecheck(baseline, { findById: 1, create: 0.01 }, { isoTimestamp: NOW });
    const created = result.evaluations.find((evaluation) => evaluation.name === "create");

    expect(result.regressions).toEqual([]);
    expect(created).toMatchObject({
      reference: 0.01,
      windowMedian: 0.01,
      slowdownPct: 0,
      regressed: false,
      recorded: true,
      samples: 1,
    });
    expect(result.baseline.ops.create).toEqual([0.01]);
    expect(result.baseline.ops.findById).toEqual([1, 1, 1, 1, 1]);
  });
});
