#!/usr/bin/env bun
/**
 * @file scripts/test/check-e2e-coverage-budget.ts
 * @description Ratchet for E2E `src/**` coverage using a cached baseline.
 *
 * The `e2e-coverage` job merges every shard's raw V8 coverage through the
 * sourcemapped E2E build, but had no floor: a lost sourcemap, a dropped shard
 * or a deleted spec could silently lower browser coverage. E2E coverage is
 * run-dependent, so the baseline lives in the GitHub Actions cache (the same
 * pattern as the benchmark gate):
 * - first run (no restored baseline) records the measured totals and passes;
 * - later runs compare the files present in BOTH runs, taken from the merged
 *   per-file report (`coverage-e2e/coverage-merged.json`). A file that only
 *   shows up in the current run — a new component first visited by a spec, or
 *   a lazily loaded tab — is reported but not ratcheted: before, the file set
 *   of a single run decided the ratio (measured 2026-12-31: one lazily loaded
 *   393-line component with a single hit line cost -0.68 pp and reddened every
 *   PR, while the same 585 files moved only -0.14 pp);
 * - a drop beyond `--tolerance` percentage points (default 0.5) PLUS the
 *   observed run-to-run noise band over the common files fails the gate. The
 *   band is the spread (max - min) of the last HISTORY_LIMIT passing
 *   measurements per metric, capped at MAX_NOISE_BAND_PP: the same tree
 *   measured 56.26, 56.54 and 56.86 % in three runs (measured 2027-01-01),
 *   so a best-ever baseline with a flat 0.5 pp tolerance reddened PRs that
 *   had changed nothing;
 * - on pass the baseline ratchets upward only: per file and metric the better
 *   observation wins, aggregate totals never lower;
 * - a legacy aggregate-only baseline is migrated once (reported as
 *   "migrated", never as a drop).
 *
 * Features:
 * - Pure `parseE2ESummary`, `parseE2EMergedCoverage`, `parseE2EBudgetBaseline`,
 *   `evaluateE2ECoverageBudget`
 * - Fail-closed on a missing or malformed summary/baseline (missing baseline seeds)
 * - `--update` seeds/reseeds the baseline explicitly
 * - Prints baseline, current value and delta for every metric
 *
 * Usage:
 *   bun run scripts/test/check-e2e-coverage-budget.ts
 *   bun run scripts/test/check-e2e-coverage-budget.ts --update
 *   bun run scripts/test/check-e2e-coverage-budget.ts \
 *     --current=coverage-e2e/coverage-summary.json \
 *     --current-files=coverage-e2e/coverage-merged.json \
 *     --baseline=coverage-e2e/coverage-baseline.json
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { nowISODateString } from "@utils/date";
import { computeFileMetrics, type IstanbulFileCoverage } from "./e2e-coverage";

export const DEFAULT_TOLERANCE_PP = 0.5;

/** How many passing measurements the noise band remembers per metric. */
export const HISTORY_LIMIT = 5;

/** Upper bound for the observed run-to-run noise band in percentage points. */
export const MAX_NOISE_BAND_PP = 1;

export type E2EMetricKey = "lines" | "statements" | "functions" | "branches";

export const E2E_METRIC_KEYS: readonly E2EMetricKey[] = [
  "lines",
  "statements",
  "functions",
  "branches",
];

const ROOT = join(import.meta.dirname, "../..");
const DEFAULT_CURRENT = join(ROOT, "coverage-e2e", "coverage-summary.json");
const DEFAULT_CURRENT_FILES = join(ROOT, "coverage-e2e", "coverage-merged.json");
const DEFAULT_BASELINE = join(ROOT, "coverage-e2e", "coverage-baseline.json");
const BASELINE_NOTE =
  "E2E src/** coverage ratchet (cached). Per-file baseline: compared on files present in both runs; --update reseeds.";

/** `[covered, total]` counts for one metric of one source file. */
export type MetricCounts = [covered: number, total: number];

export type E2EFileMap = Record<string, Record<E2EMetricKey, MetricCounts>>;

export type E2ERatchetMode = "seed" | "totals" | "files" | "migrated";

export interface ParsedE2ESummary {
  files: number;
  totals: Record<E2EMetricKey, number>;
}

export type E2EMetricHistory = Partial<Record<E2EMetricKey, number[]>>;

export interface E2EBudgetBaseline {
  generatedAt: string;
  note: string;
  tolerance: number;
  metrics: Record<E2EMetricKey, number>;
  files?: E2EFileMap;
  /** Recent passing observations per metric — drives the run-to-run noise band. */
  history?: E2EMetricHistory;
}

export interface E2EBudgetRow {
  metric: E2EMetricKey;
  baseline: number | null;
  current: number;
  delta: number | null;
  dropped: boolean;
  /** Extra allowance (pp) from the observed run-to-run spread of this metric. */
  noiseBand: number;
}

export interface E2EBudgetResult {
  ok: boolean;
  rows: E2EBudgetRow[];
  nextBaseline: E2EBudgetBaseline;
  tolerance: number;
  mode: E2ERatchetMode;
  comparedFiles: number;
  newFiles: string[];
  removedFiles: string[];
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

function parseCounts(value: unknown, context: string): MetricCounts {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new Error(`Invalid E2E budget baseline ${context}: expected [covered, total]`);
  }
  const covered: unknown = value[0];
  const total: unknown = value[1];
  if (
    typeof covered !== "number" ||
    typeof total !== "number" ||
    !Number.isFinite(covered) ||
    !Number.isFinite(total) ||
    covered < 0 ||
    total < 0 ||
    covered > total
  ) {
    throw new Error(`Invalid E2E budget baseline ${context}: expected covered <= total`);
  }
  return [covered, total];
}

function parseBaselineFiles(value: unknown): E2EFileMap | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("Invalid E2E budget baseline: files must be an object");
  const files: E2EFileMap = {};
  for (const path of Object.keys(value).sort()) {
    const entry = value[path];
    if (!isRecord(entry)) {
      throw new Error(`Invalid E2E budget baseline files.${path}: expected an object`);
    }
    files[path] = {
      lines: parseCounts(entry.lines, `files.${path}.lines`),
      statements: parseCounts(entry.statements, `files.${path}.statements`),
      functions: parseCounts(entry.functions, `files.${path}.functions`),
      branches: parseCounts(entry.branches, `files.${path}.branches`),
    };
  }
  return files;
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

/**
 * Parses the merged per-file V8→Istanbul report (`coverage-merged.json`) into
 * `[covered, total]` counts per file and metric, using the same metric
 * definitions as the aggregate summary.
 */
export function parseE2EMergedCoverage(raw: string): E2EFileMap {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("Invalid merged E2E coverage: expected a JSON object");
  const files: E2EFileMap = {};
  for (const path of Object.keys(parsed).sort()) {
    const entry = parsed[path];
    if (!isRecord(entry)) continue;
    const metrics = computeFileMetrics(entry as unknown as IstanbulFileCoverage);
    files[path] = {
      lines: [metrics.lines.covered, metrics.lines.total],
      statements: [metrics.statements.covered, metrics.statements.total],
      functions: [metrics.functions.covered, metrics.functions.total],
      branches: [metrics.branches.covered, metrics.branches.total],
    };
  }
  if (Object.keys(files).length === 0) {
    throw new Error("Invalid merged E2E coverage: no file entries");
  }
  return files;
}

function parseHistory(value: unknown): E2EMetricHistory | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error("Invalid E2E budget baseline history: expected an object");
  }
  const history: E2EMetricHistory = {};
  for (const metric of E2E_METRIC_KEYS) {
    const raw = value[metric];
    if (raw === undefined) continue;
    if (
      !Array.isArray(raw) ||
      raw.some(
        (entry) => typeof entry !== "number" || !Number.isFinite(entry) || entry < 0 || entry > 100,
      )
    ) {
      throw new Error(
        `Invalid E2E budget baseline history.${metric}: expected percentages within 0-100`,
      );
    }
    history[metric] = raw as number[];
  }
  return history;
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
  const files = parseBaselineFiles(parsed.files);
  const history = parseHistory(parsed.history);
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
    ...(files ? { files } : {}),
    ...(history ? { history } : {}),
  };
}

/** Spread (max - min) of the recent passing observations, capped at MAX_NOISE_BAND_PP. */
export function noiseBandFor(history: readonly number[] | undefined): number {
  if (!history || history.length < 2) return 0;
  const spread = Math.max(...history) - Math.min(...history);
  return Math.min(MAX_NOISE_BAND_PP, Math.round(spread * 100) / 100);
}

function appendHistory(
  history: E2EMetricHistory | undefined,
  values: Record<E2EMetricKey, number>,
): E2EMetricHistory {
  const next: E2EMetricHistory = {};
  for (const metric of E2E_METRIC_KEYS) {
    const previous = history?.[metric] ?? [];
    next[metric] = [...previous, Math.round(values[metric] * 100) / 100].slice(-HISTORY_LIMIT);
  }
  return next;
}

function rowValues(rows: readonly E2EBudgetRow[]): Record<E2EMetricKey, number> {
  const values = {} as Record<E2EMetricKey, number>;
  for (const row of rows) values[row.metric] = row.current;
  return values;
}

function toPct(counts: MetricCounts): number {
  return counts[1] === 0 ? 0 : (100 * counts[0]) / counts[1];
}

function sumCounts(map: E2EFileMap, paths: readonly string[]): Record<E2EMetricKey, MetricCounts> {
  const sums: Record<E2EMetricKey, MetricCounts> = {
    lines: [0, 0],
    statements: [0, 0],
    functions: [0, 0],
    branches: [0, 0],
  };
  for (const path of paths) {
    const entry = map[path];
    if (!entry) continue;
    for (const metric of E2E_METRIC_KEYS) {
      const counts = entry[metric];
      sums[metric][0] += counts[0];
      sums[metric][1] += counts[1];
    }
  }
  return sums;
}

function ratchetTotals(
  previous: Record<E2EMetricKey, number> | undefined,
  current: Record<E2EMetricKey, number>,
): Record<E2EMetricKey, number> {
  const next = {} as Record<E2EMetricKey, number>;
  for (const metric of E2E_METRIC_KEYS) {
    const before = previous?.[metric];
    next[metric] = before === undefined ? current[metric] : Math.max(before, current[metric]);
  }
  return next;
}

function ratchetFileMap(baseline: E2EFileMap, current: E2EFileMap): E2EFileMap {
  const files: E2EFileMap = {};
  const paths = new Set([...Object.keys(baseline), ...Object.keys(current)]);
  for (const path of [...paths].sort()) {
    const previous = baseline[path];
    const latest = current[path];
    if (!previous || !latest) {
      const kept = latest ?? previous;
      if (kept) files[path] = kept;
      continue;
    }
    const entry = {} as Record<E2EMetricKey, MetricCounts>;
    for (const metric of E2E_METRIC_KEYS) {
      entry[metric] =
        toPct(latest[metric]) >= toPct(previous[metric]) ? latest[metric] : previous[metric];
    }
    files[path] = entry;
  }
  return files;
}

function buildBaseline(
  tolerance: number,
  metrics: Record<E2EMetricKey, number>,
  files?: E2EFileMap,
  history?: E2EMetricHistory,
): E2EBudgetBaseline {
  return {
    generatedAt: nowISODateString(),
    note: BASELINE_NOTE,
    tolerance,
    metrics,
    ...(files ? { files } : {}),
    ...(history ? { history } : {}),
  };
}

function seedRows(current: ParsedE2ESummary): E2EBudgetRow[] {
  return E2E_METRIC_KEYS.map((metric) => ({
    metric,
    baseline: null,
    current: current.totals[metric],
    delta: null,
    dropped: false,
    noiseBand: 0,
  }));
}

/**
 * Compares current E2E coverage against a baseline.
 *
 * - no baseline: seeds the first observation (always ok);
 * - per-file baseline + merged report: compares the files present in both runs
 *   and reports files only the current run saw (or the baseline still knows);
 * - legacy aggregate baseline + merged report: migrates once to per-file (ok);
 * - aggregate fallback when the merged report is unavailable.
 *
 * On pass the baseline ratchets upward only; on failure it is returned unchanged.
 */
export function evaluateE2ECoverageBudget(
  baseline: E2EBudgetBaseline | null,
  current: ParsedE2ESummary,
  toleranceOverride?: number,
  currentFiles?: E2EFileMap | null,
): E2EBudgetResult {
  const tolerance = toleranceOverride ?? baseline?.tolerance ?? DEFAULT_TOLERANCE_PP;
  const files = currentFiles ?? null;

  if (!baseline) {
    return {
      ok: true,
      rows: seedRows(current),
      tolerance,
      mode: "seed",
      comparedFiles: files ? Object.keys(files).length : 0,
      newFiles: [],
      removedFiles: [],
      nextBaseline: buildBaseline(
        tolerance,
        ratchetTotals(undefined, current.totals),
        files ?? undefined,
        appendHistory(undefined, current.totals),
      ),
    };
  }

  const baselineFiles = baseline.files;

  if (!baselineFiles && files) {
    // Legacy aggregate baseline: one-time migration, never reported as a drop.
    return {
      ok: true,
      rows: seedRows(current),
      tolerance,
      mode: "migrated",
      comparedFiles: Object.keys(files).length,
      newFiles: [],
      removedFiles: [],
      nextBaseline: buildBaseline(
        tolerance,
        ratchetTotals(baseline.metrics, current.totals),
        files,
        appendHistory(baseline.history, current.totals),
      ),
    };
  }

  if (baselineFiles && files) {
    const common = Object.keys(files).filter((path) => path in baselineFiles);
    const baselineSums = sumCounts(baselineFiles, common);
    const currentSums = sumCounts(files, common);
    const rows: E2EBudgetRow[] = E2E_METRIC_KEYS.map((metric) => {
      const baselineValue = toPct(baselineSums[metric]);
      const currentValue = toPct(currentSums[metric]);
      const delta = currentValue - baselineValue;
      const noiseBand = noiseBandFor(baseline.history?.[metric]);
      return {
        metric,
        baseline: baselineValue,
        current: currentValue,
        delta,
        dropped: delta < -(tolerance + noiseBand),
        noiseBand,
      };
    });
    const ok = rows.every((row) => !row.dropped);
    return {
      ok,
      rows,
      tolerance,
      mode: "files",
      comparedFiles: common.length,
      newFiles: Object.keys(files)
        .filter((path) => !(path in baselineFiles))
        .sort(),
      removedFiles: Object.keys(baselineFiles)
        .filter((path) => !(path in files))
        .sort(),
      nextBaseline: buildBaseline(
        tolerance,
        ok ? ratchetTotals(baseline.metrics, current.totals) : baseline.metrics,
        ok ? ratchetFileMap(baselineFiles, files) : baselineFiles,
        ok ? appendHistory(baseline.history, rowValues(rows)) : baseline.history,
      ),
    };
  }

  // Aggregate fallback: per-file baseline exists but the merged report is missing.
  const rows: E2EBudgetRow[] = E2E_METRIC_KEYS.map((metric) => {
    const baselineValue = baseline.metrics[metric];
    const currentValue = current.totals[metric];
    const delta = currentValue - baselineValue;
    const noiseBand = noiseBandFor(baseline.history?.[metric]);
    return {
      metric,
      baseline: baselineValue,
      current: currentValue,
      delta,
      dropped: delta < -(tolerance + noiseBand),
      noiseBand,
    };
  });
  const ok = rows.every((row) => !row.dropped);
  return {
    ok,
    rows,
    tolerance,
    mode: "totals",
    comparedFiles: 0,
    newFiles: [],
    removedFiles: [],
    nextBaseline: buildBaseline(
      tolerance,
      ok ? ratchetTotals(baseline.metrics, current.totals) : baseline.metrics,
      baselineFiles,
      ok ? appendHistory(baseline.history, rowValues(rows)) : baseline.history,
    ),
  };
}

interface CliOptions {
  currentPath: string;
  currentFilesPath: string;
  baselinePath: string;
  tolerance?: number;
  update: boolean;
  help: boolean;
  errors: string[];
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    currentPath: DEFAULT_CURRENT,
    currentFilesPath: DEFAULT_CURRENT_FILES,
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
    if (arg.startsWith("--current-files=")) {
      options.currentFilesPath = resolveFromRoot(arg.slice("--current-files=".length));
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

function formatFileList(files: readonly string[]): string {
  const shown = files.slice(0, 3).join(", ");
  return files.length > 3 ? `${shown} (+${files.length - 3} more)` : shown;
}

function printRows(result: E2EBudgetResult, fileCount: number): void {
  const scope =
    result.mode === "files"
      ? `${result.comparedFiles} of ${fileCount} src files compared`
      : `${fileCount} src files`;
  console.log(`E2E coverage ratchet — ${scope} (tolerance ${result.tolerance} pp)`);
  const banded = result.rows.filter((row) => row.noiseBand > 0);
  if (banded.length > 0) {
    console.log(
      `   observed run-to-run noise band added to the tolerance: ${banded
        .map((row) => `${row.metric} +${row.noiseBand.toFixed(2)} pp`)
        .join(", ")}`,
    );
  }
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
  if (result.newFiles.length > 0) {
    console.log(
      `   new files not in the baseline (not ratcheted): ${result.newFiles.length} — ${formatFileList(result.newFiles)}`,
    );
  }
  if (result.removedFiles.length > 0) {
    console.log(
      `   baseline files not reported in this run (retained): ${result.removedFiles.length} — ${formatFileList(result.removedFiles)}`,
    );
  }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(`Usage: bun run scripts/test/check-e2e-coverage-budget.ts [options]

Options:
  --update                      Reseed the baseline from the current summary
  --current=<path>              Summary JSON (default coverage-e2e/coverage-summary.json)
  --current-files=<path>        Merged per-file report (default coverage-e2e/coverage-merged.json)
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

  let currentFiles: E2EFileMap | null = null;
  if (existsSync(options.currentFilesPath)) {
    try {
      currentFiles = parseE2EMergedCoverage(readFileSync(options.currentFilesPath, "utf8"));
    } catch (error) {
      console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  } else {
    console.log(
      `ℹ️  ${options.currentFilesPath} not found — falling back to aggregate comparison.`,
    );
  }

  if (options.update) {
    const seeded = evaluateE2ECoverageBudget(null, current, options.tolerance, currentFiles);
    writeJson(options.baselinePath, seeded.nextBaseline);
    console.log(
      `✅ E2E coverage baseline written: ${options.baselinePath} (${current.files} src files` +
        `${currentFiles ? ", per-file" : ", aggregate only"})`,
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

  const result = evaluateE2ECoverageBudget(baseline, current, options.tolerance, currentFiles);
  printRows(result, current.files);
  if (result.mode === "migrated") {
    console.log(
      `\n↪ Aggregate baseline migrated to the per-file baseline (${Object.keys(result.nextBaseline.files ?? {}).length} files recorded).`,
    );
  }

  const dropped = result.rows.filter((row) => row.dropped);
  if (dropped.length > 0) {
    console.error(
      `\n❌ E2E coverage dropped more than ${result.tolerance} pp below the cached baseline:`,
    );
    for (const row of dropped) {
      console.error(
        `   - ${row.metric}: ${row.current.toFixed(2)}% vs baseline ${row.baseline?.toFixed(2)}% (${row.delta?.toFixed(2)} pp, allowed -${(result.tolerance + row.noiseBand).toFixed(2)} pp)`,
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
