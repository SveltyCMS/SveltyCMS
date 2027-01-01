/**
 * @file tests/unit/scripts/check-e2e-coverage-budget.test.ts
 * @description Unit coverage for the E2E coverage budget ratchet.
 *
 * Features:
 * - Summary parsing maps metric percentages and rejects malformed totals
 * - Merged per-file report parsing maps covered/total counts per file
 * - Baseline parsing rejects invalid shapes and falls back on missing tolerance
 * - Missing baseline seeds the first observation; drops beyond tolerance fail
 * - A passing run never lowers the baseline (ratchet upward only)
 * - Per-file mode compares only files present in both runs: a new file (e.g. a
 *   lazily loaded component) is reported and never reddens the gate
 * - Legacy aggregate baselines migrate once instead of failing
 * - A run-to-run noise band (spread of the last HISTORY_LIMIT passing samples,
 *   capped at MAX_NOISE_BAND_PP) widens the tolerance so an unchanged tree does
 *   not fail against a best-ever baseline
 * - The CLI entry point: --help, argument validation, seed, ratchet, --update
 *   reseed and the aggregate fallback when the merged report is missing
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TOLERANCE_PP,
  HISTORY_LIMIT,
  MAX_NOISE_BAND_PP,
  evaluateE2ECoverageBudget,
  main,
  noiseBandFor,
  parseE2EBudgetBaseline,
  parseE2EMergedCoverage,
  parseE2ESummary,
  type E2EBudgetBaseline,
  type E2EFileMap,
  type MetricCounts,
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

function fileMetrics(
  lines: MetricCounts,
  statements: MetricCounts,
  functions: MetricCounts,
  branches: MetricCounts,
): Record<"lines" | "statements" | "functions" | "branches", MetricCounts> {
  return { lines, statements, functions, branches };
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

describe("parseE2EMergedCoverage", () => {
  it("maps the merged per-file report into covered/total counts", () => {
    const merged = JSON.stringify({
      "src/a.svelte": {
        path: "src/a.svelte",
        statementMap: {
          "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          "1": { start: { line: 3, column: 0 }, end: { line: 3, column: 5 } },
        },
        fnMap: {},
        branchMap: {},
        s: { "0": 1, "1": 0 },
        f: { "0": 0 },
        b: {},
      },
    });
    const map = parseE2EMergedCoverage(merged);
    expect(map["src/a.svelte"]).toEqual({
      lines: [1, 2],
      statements: [1, 2],
      functions: [0, 1],
      branches: [0, 0],
    });
  });

  it("rejects an empty or non-object report", () => {
    expect(() => parseE2EMergedCoverage("{}")).toThrow(/no file entries/);
    expect(() => parseE2EMergedCoverage("[]")).toThrow(/expected a JSON object/);
  });
});

describe("parseE2EBudgetBaseline", () => {
  it("parses a valid baseline and falls back to the default tolerance", () => {
    const parsed = parseE2EBudgetBaseline(
      JSON.stringify({ metrics: { lines: 30, statements: 30, functions: 25, branches: 20 } }),
    );
    expect(parsed.metrics.lines).toBe(30);
    expect(parsed.tolerance).toBe(DEFAULT_TOLERANCE_PP);
    expect(parsed.files).toBeUndefined();
  });

  it("parses the per-file map and rejects malformed counts", () => {
    const parsed = parseE2EBudgetBaseline(
      JSON.stringify({
        metrics: { lines: 30, statements: 30, functions: 25, branches: 20 },
        files: { "src/a.svelte": fileMetrics([1, 2], [1, 2], [0, 1], [0, 0]) },
      }),
    );
    expect(parsed.files?.["src/a.svelte"]?.lines).toEqual([1, 2]);
    expect(() =>
      parseE2EBudgetBaseline(
        JSON.stringify({
          metrics: { lines: 30, statements: 30, functions: 25, branches: 20 },
          files: { "src/a.svelte": { lines: [5, 2] } },
        }),
      ),
    ).toThrow(/covered <= total/);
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

describe("evaluateE2ECoverageBudget per-file mode", () => {
  const steady = { lines: 10, statements: 10, functions: 10, branches: 10 };
  const perFileBaseline: E2EBudgetBaseline = {
    ...baseline,
    metrics: steady,
    files: {
      "src/a.svelte": fileMetrics([10, 100], [10, 100], [1, 10], [1, 10]),
    },
  };

  it("ignores files only the current run reports (new lazily loaded component)", () => {
    const files: E2EFileMap = {
      "src/a.svelte": fileMetrics([10, 100], [10, 100], [1, 10], [1, 10]),
      "src/new.svelte": fileMetrics([1, 393], [1, 393], [0, 0], [0, 0]),
    };
    const result = evaluateE2ECoverageBudget(
      perFileBaseline,
      parseE2ESummary(summaryJson(steady)),
      undefined,
      files,
    );
    expect(result.ok).toBe(true);
    expect(result.mode).toBe("files");
    expect(result.comparedFiles).toBe(1);
    expect(result.newFiles).toEqual(["src/new.svelte"]);
    expect(result.rows.find((row) => row.metric === "lines")?.delta).toBeCloseTo(0);
  });

  it("fails when a common file drops beyond the tolerance", () => {
    const files: E2EFileMap = {
      "src/a.svelte": fileMetrics([9, 100], [10, 100], [1, 10], [1, 10]),
    };
    const result = evaluateE2ECoverageBudget(
      perFileBaseline,
      parseE2ESummary(summaryJson(steady)),
      undefined,
      files,
    );
    expect(result.ok).toBe(false);
    expect(result.rows.find((row) => row.metric === "lines")?.delta).toBeCloseTo(-1);
    expect(result.nextBaseline.files).toEqual(perFileBaseline.files);
  });

  it("retains baseline files the run did not report and skips them in the ratio", () => {
    const withSecond: E2EBudgetBaseline = {
      ...perFileBaseline,
      files: {
        ...perFileBaseline.files,
        "src/b.svelte": fileMetrics([0, 50], [0, 50], [0, 0], [0, 0]),
      },
    };
    const files: E2EFileMap = {
      "src/a.svelte": fileMetrics([10, 100], [10, 100], [1, 10], [1, 10]),
    };
    const result = evaluateE2ECoverageBudget(
      withSecond,
      parseE2ESummary(summaryJson(steady)),
      undefined,
      files,
    );
    expect(result.ok).toBe(true);
    expect(result.comparedFiles).toBe(1);
    expect(result.removedFiles).toEqual(["src/b.svelte"]);
    expect(result.nextBaseline.files?.["src/b.svelte"]).toBeDefined();
  });

  it("ratchets per file upward on pass", () => {
    const files: E2EFileMap = {
      "src/a.svelte": fileMetrics([12, 100], [10, 100], [1, 10], [1, 10]),
    };
    const result = evaluateE2ECoverageBudget(
      perFileBaseline,
      parseE2ESummary(summaryJson(steady)),
      undefined,
      files,
    );
    expect(result.ok).toBe(true);
    expect(result.nextBaseline.files?.["src/a.svelte"]?.lines).toEqual([12, 100]);
    // A lower metric keeps the better baseline counts.
    expect(result.nextBaseline.files?.["src/a.svelte"]?.branches).toEqual([1, 10]);
  });

  it("migrates a legacy aggregate baseline once instead of failing", () => {
    const current = parseE2ESummary(
      summaryJson({ lines: 29, statements: 29, functions: 25, branches: 20 }),
    );
    const files: E2EFileMap = {
      "src/a.svelte": fileMetrics([29, 100], [29, 100], [25, 100], [20, 100]),
    };
    const result = evaluateE2ECoverageBudget(baseline, current, undefined, files);
    expect(result.ok).toBe(true);
    expect(result.mode).toBe("migrated");
    expect(result.nextBaseline.files).toEqual(files);
    // Aggregate floor from the legacy baseline is preserved.
    expect(result.nextBaseline.metrics).toEqual({
      lines: 30,
      statements: 30,
      functions: 25,
      branches: 20,
    });
  });
});

describe("evaluateE2ECoverageBudget noise band", () => {
  const market = { statements: 57.12, functions: 56.94, branches: 32.72 };

  it("widens the tolerance by the observed run-to-run spread and records the sample", () => {
    const noisy: E2EBudgetBaseline = {
      ...baseline,
      metrics: { lines: 56.86, ...market },
      history: { lines: [56.26, 56.54, 56.86] },
    };
    const current = parseE2ESummary(summaryJson({ lines: 56.26, ...market }));
    const result = evaluateE2ECoverageBudget(noisy, current);
    expect(result.ok).toBe(true);
    const lines = result.rows.find((row) => row.metric === "lines");
    expect(lines?.delta).toBeCloseTo(-0.6);
    expect(lines?.noiseBand).toBeCloseTo(0.6);
    expect(result.nextBaseline.history?.lines).toEqual([56.26, 56.54, 56.86, 56.26]);
  });

  it("keeps failing a drop beyond tolerance plus band and leaves the history untouched", () => {
    const noisy: E2EBudgetBaseline = {
      ...baseline,
      metrics: { lines: 56.86, ...market },
      history: { lines: [56.26, 56.54, 56.86] },
    };
    const current = parseE2ESummary(summaryJson({ lines: 55.2, ...market }));
    const result = evaluateE2ECoverageBudget(noisy, current);
    expect(result.ok).toBe(false);
    expect(result.rows.find((row) => row.metric === "lines")?.dropped).toBe(true);
    expect(result.nextBaseline.history).toEqual(noisy.history);
  });

  it("caps the band at MAX_NOISE_BAND_PP and keeps only HISTORY_LIMIT samples", () => {
    expect(noiseBandFor([50, 60])).toBe(MAX_NOISE_BAND_PP);
    expect(noiseBandFor([56.86])).toBe(0);
    expect(noiseBandFor(undefined)).toBe(0);
    const capped: E2EBudgetBaseline = {
      ...baseline,
      metrics: { lines: 56.86, ...market },
      history: { lines: [52, 54, 55.5, 56.2, 56.86] },
    };
    const current = parseE2ESummary(summaryJson({ lines: 55.7, ...market }));
    const result = evaluateE2ECoverageBudget(capped, current);
    const lines = result.rows.find((row) => row.metric === "lines");
    expect(lines?.noiseBand).toBe(MAX_NOISE_BAND_PP);
    expect(result.ok).toBe(true);
    expect(result.nextBaseline.history?.lines).toHaveLength(HISTORY_LIMIT);
  });

  it("rejects a malformed history instead of ignoring it", () => {
    expect(() =>
      parseE2EBudgetBaseline(
        JSON.stringify({
          metrics: { lines: 30, statements: 30, functions: 25, branches: 20 },
          history: { lines: [101] },
        }),
      ),
    ).toThrow(/history\.lines/);
  });
});

describe("check-e2e-coverage-budget CLI", () => {
  let dir: string;
  let logs: string[];
  let errors: string[];

  function summaryFile(totals: {
    lines: number;
    statements: number;
    functions: number;
    branches: number;
  }): string {
    const path = join(dir, "coverage-summary.json");
    writeFileSync(path, summaryJson(totals), "utf8");
    return path;
  }

  function mergedFile(entries: Record<string, { covered: number; total: number }>): string {
    const report: Record<string, unknown> = {};
    for (const [file, { covered, total }] of Object.entries(entries)) {
      const statementMap: Record<string, unknown> = {};
      const s: Record<string, number> = {};
      for (let index = 0; index < total; index++) {
        statementMap[String(index)] = {
          start: { line: index + 1, column: 0 },
          end: { line: index + 1, column: 1 },
        };
        s[String(index)] = index < covered ? 1 : 0;
      }
      report[file] = { path: file, statementMap, fnMap: {}, branchMap: {}, s, f: {}, b: {} };
    }
    const path = join(dir, "coverage-merged.json");
    writeFileSync(path, JSON.stringify(report), "utf8");
    return path;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "e2e-coverage-budget-"));
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("prints the usage text for --help", () => {
    expect(main(["--help"])).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("Usage: bun run scripts/test/check-e2e-coverage-budget.ts");
    expect(out).toContain("--tolerance=<pp>");
    expect(errors).toEqual([]);
  });

  it("rejects unknown arguments and out-of-range tolerances before reading files", () => {
    expect(main(["--bogus"])).toBe(1);
    expect(errors.join("\n")).toContain("Unknown argument: --bogus");
    expect(main(["--tolerance=abc"])).toBe(1);
    expect(errors.join("\n")).toContain("--tolerance must be a number between 0 and 100");
    expect(main(["--tolerance=101"])).toBe(1);
  });

  it("fails with a pointer to the merge step when the summary is missing", () => {
    const baselinePath = join(dir, "coverage-baseline.json");
    expect(main([`--current=${join(dir, "missing.json")}`, `--baseline=${baselinePath}`])).toBe(1);
    expect(errors.join("\n")).toContain("E2E coverage summary not found");
    expect(errors.join("\n")).toContain("e2e-coverage.ts --merge");
    expect(existsSync(baselinePath)).toBe(false);
  });

  it("fails on a malformed summary instead of treating it as zero coverage", () => {
    const currentPath = join(dir, "coverage-summary.json");
    writeFileSync(currentPath, "{}", "utf8");
    expect(main([`--current=${currentPath}`, `--baseline=${join(dir, "b.json")}`])).toBe(1);
    expect(errors.join("\n")).toContain("missing totals");
  });

  it("seeds the baseline on the first run with per-file counts and history", () => {
    const currentPath = summaryFile({ lines: 50, statements: 50, functions: 50, branches: 50 });
    const filesPath = mergedFile({ "src/a.svelte": { covered: 5, total: 10 } });
    const baselinePath = join(dir, "coverage-baseline.json");
    const code = main([
      `--current=${currentPath}`,
      `--current-files=${filesPath}`,
      `--baseline=${baselinePath}`,
    ]);
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(baselinePath, "utf8"));
    expect(written.metrics.lines).toBeCloseTo(50);
    expect(written.files["src/a.svelte"].statements).toEqual([5, 10]);
    expect(written.history.lines).toEqual([50]);
    expect(logs.join("\n")).toContain("E2E coverage baseline seeded (first run)");
  });

  it("ratchets a passing run and appends the sample to the history", () => {
    const currentPath = summaryFile({ lines: 42, statements: 50, functions: 50, branches: 50 });
    const baselinePath = join(dir, "coverage-baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify({
        metrics: { lines: 40, statements: 50, functions: 50, branches: 50 },
        tolerance: 0.5,
        history: { lines: [40], statements: [50], functions: [50], branches: [50] },
      }),
      "utf8",
    );
    const code = main([
      `--current=${currentPath}`,
      `--current-files=${join(dir, "coverage-merged.json")}`,
      `--baseline=${baselinePath}`,
    ]);
    expect(code).toBe(0);
    expect(logs.join("\n")).toContain("falling back to aggregate comparison");
    const written = JSON.parse(readFileSync(baselinePath, "utf8"));
    expect(written.metrics.lines).toBeCloseTo(42);
    expect(written.history.lines).toEqual([40, 42]);
    expect(logs.join("\n")).toContain("ratcheted upward");
  });

  it("leaves the baseline byte-identical when the run fails", () => {
    const currentPath = summaryFile({ lines: 20, statements: 50, functions: 50, branches: 50 });
    const baselinePath = join(dir, "coverage-baseline.json");
    const original = JSON.stringify({
      metrics: { lines: 50, statements: 50, functions: 50, branches: 50 },
      tolerance: 0.5,
    });
    writeFileSync(baselinePath, original, "utf8");
    const code = main([
      `--current=${currentPath}`,
      `--current-files=${join(dir, "coverage-merged.json")}`,
      `--baseline=${baselinePath}`,
    ]);
    expect(code).toBe(1);
    expect(readFileSync(baselinePath, "utf8")).toBe(original);
    expect(errors.join("\n")).toContain("E2E coverage dropped more than 0.5 pp");
    expect(errors.join("\n")).toContain("allowed -0.50 pp");
  });

  it("honours --tolerance for a drop inside the override", () => {
    const currentPath = summaryFile({ lines: 48.5, statements: 50, functions: 50, branches: 50 });
    const baselinePath = join(dir, "coverage-baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify({
        metrics: { lines: 50, statements: 50, functions: 50, branches: 50 },
        tolerance: 0.5,
      }),
      "utf8",
    );
    const args = [
      `--current=${currentPath}`,
      `--current-files=${join(dir, "coverage-merged.json")}`,
      `--baseline=${baselinePath}`,
    ];
    expect(main(args)).toBe(1);
    expect(main([...args, "--tolerance=2"])).toBe(0);
  });

  it("reseeds the baseline with --update even against a higher baseline", () => {
    const currentPath = summaryFile({ lines: 40, statements: 40, functions: 40, branches: 40 });
    const baselinePath = join(dir, "coverage-baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify({
        metrics: { lines: 90, statements: 90, functions: 90, branches: 90 },
        tolerance: 0.5,
        history: { lines: [90], statements: [90], functions: [90], branches: [90] },
      }),
      "utf8",
    );
    const code = main([
      "--update",
      `--current=${currentPath}`,
      `--current-files=${join(dir, "coverage-merged.json")}`,
      `--baseline=${baselinePath}`,
    ]);
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(baselinePath, "utf8"));
    expect(written.metrics.lines).toBeCloseTo(40);
    expect(written.history.lines).toEqual([40]);
    expect(logs.join("\n")).toContain("E2E coverage baseline written");
  });
});
