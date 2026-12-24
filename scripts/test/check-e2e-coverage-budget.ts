#!/usr/bin/env bun
/**
 * @file scripts/test/check-e2e-coverage-budget.ts
 * @description Ratchet for E2E `src/**` coverage using a cached baseline.
 *
 * The `e2e-coverage` job merges every shard's raw V8 coverage through the
 * sourcemapped E2E build, but had no floor: a lost sourcemap, a dropped shard
 * or a deleted spec could silently lower browser coverage. E2E coverage is
 * run-dependent, so the baseline lives in the GitHub Actions cache (the same
 * pattern as the benchmark gate) instead of a committed number:
 * - first run (no restored baseline) records the measured totals and passes;
 * - later runs fail when any metric drops more than `--tolerance` percentage
 *   points (default 0.5);
 * - on pass the baseline ratchets upward only — a sub-threshold drop never
 *   rewrites it downward, so repeated regressions cannot accumulate.
 *
 * Features:
 * - Pure `parseE2ESummary`, `parseE2EBudgetBaseline`, `evaluateE2ECoverageBudget`
 * - Fail-closed on a missing or malformed summary/baseline (missing baseline seeds)
 * - `--update` seeds/reseeds the baseline explicitly
 * - Prints baseline, current value and delta for every metric
 *
 * Usage:
 *   bun run scripts/test/check-e2e-coverage-budget.ts
 *   bun run scripts/test/check-e2e-coverage-budget.ts --update
 *   bun run scripts/test/check-e2e-coverage-budget.ts \
 *     --current=coverage-e2e/coverage-summary.json --baseline=coverage-e2e/coverage-baseline.json
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { nowISODateString } from "@utils/date";

export const DEFAULT_TOLERANCE_PP = 0.5;

export type E2EMetricKey = "lines" | "statements" | "functions" | "branches";

export const E2E_METRIC_KEYS: readonly E2EMetricKey[] = [
  "lines",
  "statements",
  "functions",
  "branches",
];

const ROOT = join(import.meta.dirname, "../..");
const DEFAULT_CURRENT = join(ROOT, "coverage-e2e", "coverage-summary.json");
const DEFAULT_BASELINE = join(ROOT, "coverage-e2e", "coverage-baseline.json");
const BASELINE_NOTE =
  "E2E src/** coverage ratchet (cached). Ratchets upward only on pass; --update reseeds.";

export interface ParsedE2ESummary {
  files: number;
  totals: Record<E2EMetricKey, number>;
}

export interface E2EBudgetBaseline {
  generatedAt: string;
  note: string;
  tolerance: number;
  metrics: Record<E2EMetricKey, number>;
}

export interface E2EBudgetRow {
  metric: E2EMetricKey;
  baseline: number | null;
  current: number;
  delta: number | null;
  dropped: boolean;
}

export interface E2EBudgetResult {
  ok: boolean;
  rows: E2EBudgetRow[];
  nextBaseline: E2EBudgetBaseline;
  tolerance: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function percentOf(metric: unknown, context: string): number {
  if (!isRecord(metric) || typeof metric.pct !== "number" || !Number.isFinite(metric.pct)) {
    throw new Error(`Invalid E2E coverage ${context}: missing numeric pct`);
  }
  if (metric.pct < 0 || metric.pct > 100) {
    throw new Error(`Invalid E2E coverage ${context}: pct ${metric.pct} is outside 0-100`);
  }
  return metric.pct;
}

function numericPercent(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid E2E budget baseline ${context}: expected a numeric percentage`);
  }
  if (value < 0 || value > 100) {
    throw new Error(`Invalid E2E budget baseline ${context}: ${value} is outside 0-100`);
  }
  return value;
}

/** Parses the `coverage-summary.json` written by `scripts/test/e2e-coverage.ts`. */
export function parseE2ESummary(raw: string): ParsedE2ESummary {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("Invalid E2E coverage summary: expected a JSON object");
  const totals = parsed.totals;
  if (!isRecord(totals)) throw new Error("Invalid E2E coverage summary: missing totals");
  const files = typeof parsed.files === "number" ? parsed.files : 0;
  return {
    files,
    totals: {
      lines: percentOf(totals.lines, "totals.lines"),
      statements: percentOf(totals.statements, "totals.statements"),
      functions: percentOf(totals.functions, "totals.functions"),
      branches: percentOf(totals.branches, "totals.branches"),
    },
  };
}

/** Parses and validates a cached baseline; throws when the shape is unusable. */
export function parseE2EBudgetBaseline(raw: string): E2EBudgetBaseline {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("Invalid E2E budget baseline: expected a JSON object");
  const metrics = parsed.metrics;
  if (!isRecord(metrics)) throw new Error("Invalid E2E budget baseline: missing metrics");
  const tolerance =
    typeof parsed.tolerance === "number" &&
    Number.isFinite(parsed.tolerance) &&
    parsed.tolerance >= 0
      ? parsed.tolerance
      : DEFAULT_TOLERANCE_PP;
  return {
    generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : "",
    note: typeof parsed.note === "string" ? parsed.note : BASELINE_NOTE,
    tolerance,
    metrics: {
      lines: numericPercent(metrics.lines, "baseline.lines"),
      statements: numericPercent(metrics.statements, "baseline.statements"),
      functions: numericPercent(metrics.functions, "baseline.functions"),
      branches: numericPercent(metrics.branches, "baseline.branches"),
    },
  };
}

/**
 * Compares current E2E totals against a baseline. A missing baseline seeds the
 * first observation (always ok). On pass, each metric ratchets to the higher of
 * baseline/current; on failure the baseline is returned unchanged.
 */
export function evaluateE2ECoverageBudget(
  baseline: E2EBudgetBaseline | null,
  current: ParsedE2ESummary,
  toleranceOverride?: number,
): E2EBudgetResult {
  const tolerance = toleranceOverride ?? baseline?.tolerance ?? DEFAULT_TOLERANCE_PP;
  const rows: E2EBudgetRow[] = E2E_METRIC_KEYS.map((metric) => {
    const currentValue = current.totals[metric];
    if (!baseline) {
      return { metric, baseline: null, current: currentValue, delta: null, dropped: false };
    }
    const baselineValue = baseline.metrics[metric];
    const delta = currentValue - baselineValue;
    return {
      metric,
      baseline: baselineValue,
      current: currentValue,
      delta,
      dropped: delta < -tolerance,
    };
  });

  const ok = rows.every((row) => !row.dropped);
  const ratcheted = Object.fromEntries(
    E2E_METRIC_KEYS.map((metric) => {
      const currentValue = current.totals[metric];
      const previous = baseline?.metrics[metric];
      return [metric, previous === undefined ? currentValue : Math.max(previous, currentValue)];
    }),
  ) as Record<E2EMetricKey, number>;

  return {
    ok,
    rows,
    tolerance,
    nextBaseline: {
      generatedAt: nowISODateString(),
      note: BASELINE_NOTE,
      tolerance,
      metrics: baseline && !ok ? baseline.metrics : ratcheted,
    },
  };
}

interface CliOptions {
  currentPath: string;
  baselinePath: string;
  tolerance?: number;
  update: boolean;
  help: boolean;
  errors: string[];
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    currentPath: DEFAULT_CURRENT,
    baselinePath: DEFAULT_BASELINE,
    update: false,
    help: false,
    errors: [],
  };
  for (const arg of argv) {
    if (arg === "--update") {
      options.update = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg.startsWith("--current=")) {
      options.currentPath = resolveFromRoot(arg.slice("--current=".length));
      continue;
    }
    if (arg.startsWith("--baseline=")) {
      options.baselinePath = resolveFromRoot(arg.slice("--baseline=".length));
      continue;
    }
    if (arg.startsWith("--tolerance=")) {
      const numeric = Number(arg.slice("--tolerance=".length));
      if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) {
        options.errors.push(`--tolerance must be a number between 0 and 100 (got ${arg})`);
      } else {
        options.tolerance = numeric;
      }
      continue;
    }
    options.errors.push(`Unknown argument: ${arg}`);
  }
  return options;
}

function resolveFromRoot(value: string): string {
  return isAbsolute(value) ? value : join(ROOT, value);
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function printRows(result: E2EBudgetResult, fileCount: number): void {
  console.log(`E2E coverage ratchet — ${fileCount} src files (tolerance ${result.tolerance} pp)`);
  console.log("| Metric     | Baseline | Current |  Delta |");
  console.log("| :--------- | -------: | ------: | -----: |");
  for (const row of result.rows) {
    const baseline = row.baseline === null ? "seed" : `${row.baseline.toFixed(2)}%`;
    const delta =
      row.delta === null ? "—" : `${row.delta >= 0 ? "+" : ""}${row.delta.toFixed(2)} pp`;
    console.log(
      `| ${row.metric.padEnd(10)} | ${baseline.padStart(8)} | ${`${row.current.toFixed(2)}%`.padStart(7)} | ${delta.padStart(6)} |`,
    );
  }
}

function main(argv: readonly string[] = process.argv.slice(2)): number {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(`Usage: bun run scripts/test/check-e2e-coverage-budget.ts [options]

Options:
  --update                      Reseed the baseline from the current summary
  --current=<path>              Summary JSON (default coverage-e2e/coverage-summary.json)
  --baseline=<path>             Baseline JSON (default coverage-e2e/coverage-baseline.json)
  --tolerance=<pp>              Max allowed drop in percentage points (default 0.5)`);
    return 0;
  }
  if (options.errors.length > 0) {
    for (const error of options.errors) console.error(`❌ ${error}`);
    return 1;
  }

  if (!existsSync(options.currentPath)) {
    console.error(`❌ E2E coverage summary not found: ${options.currentPath}`);
    console.error(
      "   Run `bun run scripts/test/e2e-coverage.ts --merge` first (CI: the Convert and merge step).",
    );
    return 1;
  }
  let current: ParsedE2ESummary;
  try {
    current = parseE2ESummary(readFileSync(options.currentPath, "utf8"));
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (options.update) {
    const seeded = evaluateE2ECoverageBudget(null, current, options.tolerance);
    writeJson(options.baselinePath, seeded.nextBaseline);
    console.log(
      `✅ E2E coverage baseline written: ${options.baselinePath} (${current.files} src files)`,
    );
    printRows(seeded, current.files);
    return 0;
  }

  let baseline: E2EBudgetBaseline | null = null;
  if (existsSync(options.baselinePath)) {
    try {
      baseline = parseE2EBudgetBaseline(readFileSync(options.baselinePath, "utf8"));
    } catch (error) {
      console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  const result = evaluateE2ECoverageBudget(baseline, current, options.tolerance);
  printRows(result, current.files);

  const dropped = result.rows.filter((row) => row.dropped);
  if (dropped.length > 0) {
    console.error(
      `\n❌ E2E coverage dropped more than ${result.tolerance} pp below the cached baseline:`,
    );
    for (const row of dropped) {
      console.error(
        `   - ${row.metric}: ${row.current.toFixed(2)}% vs baseline ${row.baseline?.toFixed(2)}% (${row.delta?.toFixed(2)} pp)`,
      );
    }
    console.error(
      "   Fix the regression (lost shard, missing sourcemap, deleted spec) or reseed with --update after review.",
    );
    return 1;
  }

  writeJson(options.baselinePath, result.nextBaseline);
  console.log(
    baseline
      ? "\n✅ E2E coverage meets the cached baseline (ratcheted upward)."
      : "\n✅ E2E coverage baseline seeded (first run).",
  );
  return 0;
}

if (import.meta.main) process.exit(main());
