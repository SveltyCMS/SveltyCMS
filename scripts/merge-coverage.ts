#!/usr/bin/env bun
/**
 * @file scripts/merge-coverage.ts
 * @description Union the unit (SSR) and component (client/jsdom) coverage reports.
 *
 * The two Vitest configs transform the same source with different builds, so
 * their Istanbul statement maps are not compatible. Merging statement-by-statement
 * would double-count and corrupt percentages. This script therefore unions at the
 * FILE level: a file covered by the unit run keeps that report (SSR is the more
 * complete path for server modules); files only reachable from the client DOM
 * build are added from the component report.
 *
 * Features:
 * - Deterministic file-level union (sorted keys, best line ratio wins, ties → unit)
 * - Fails loudly when the DOM report is empty or drops a DOM-only file
 * - Reports DOM-only / unit-only / shared counts and an honest UI-scope summary
 *   (all Svelte + component/widget TS — the DOM suite's measured surface)
 * - Pure `mergeReports()` / `buildMergedSummary()` exports for unit tests
 *
 * Usage:
 *   bun run test:coverage        # unit → .vitest/coverage/coverage-final.json
 *   bun run test:coverage:dom    # components → .vitest/coverage-dom/coverage-final.json
 *   bun run coverage:merge       # prints and writes the union summary
 *
 * Output: .vitest/coverage-merged/coverage-summary.json
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOM_COVERAGE_UI_SCOPE, isDomUiSourceFile } from "./test/lib/dom-coverage-scope.ts";

export type FileCoverage = {
  path?: string;
  statementMap?: Record<string, { start?: { line?: number } }>;
  s?: Record<string, number>;
  f?: Record<string, number>;
  b?: Record<string, number[]>;
};

export type Totals = { total: number; covered: number };

export type CoverageSource = "unit" | "dom" | "kernel" | "extensions" | "browser" | "e2e";
type ExtraLayerName = Exclude<CoverageSource, "unit" | "dom">;

export interface FileMetrics {
  statements: Totals;
  functions: Totals;
  branches: Totals;
  lines: Totals;
}

export interface MergedFile {
  path: string;
  file: FileCoverage;
  source: CoverageSource;
}

export interface MergeStats {
  files: number;
  unitOnly: number;
  domOnly: number;
  both: number;
  domPreferred: number;
}

export interface MergeResult {
  files: MergedFile[];
  stats: MergeStats;
}

export interface ExtraLayer {
  name: ExtraLayerName;
  report: Record<string, FileCoverage>;
}

const METRIC_KEYS = ["statements", "functions", "branches", "lines"] as const;
type MetricKey = (typeof METRIC_KEYS)[number];

const ROOT = join(import.meta.dirname, "..");
const UNIT = join(ROOT, ".vitest", "coverage", "coverage-final.json");
const DOM = join(ROOT, ".vitest", "coverage-dom", "coverage-final.json");
const OPTIONAL_LAYERS: ReadonlyArray<{ name: ExtraLayerName; path: string }> = [
  { name: "kernel", path: join(ROOT, ".vitest", "coverage-kernel", "coverage-final.json") },
  {
    name: "extensions",
    path: join(ROOT, ".vitest", "coverage-extensions", "coverage-final.json"),
  },
  { name: "browser", path: join(ROOT, ".vitest", "coverage-browser", "coverage-final.json") },
  // Browser-route coverage collected by Playwright (`E2E_COVERAGE=true` + scripts/test/e2e-coverage.ts).
  { name: "e2e", path: join(ROOT, "coverage-e2e", "coverage-final.json") },
];
const OUT_DIR = join(ROOT, ".vitest", "coverage-merged");

function load(path: string): Record<string, FileCoverage> {
  if (!existsSync(path)) {
    throw new Error(
      `Missing coverage report: ${path}\n` +
        `Run the matching suite first (unit: bun run test:coverage, dom: bun run test:coverage:dom).`,
    );
  }
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, FileCoverage>;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

/** Normalize an absolute or relative report key to the `src/…` repo path. */
export function repoRelativeKey(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.indexOf("src/");
  return index >= 0 ? normalized.slice(index) : normalized;
}

export function metricsFor(file: FileCoverage): FileMetrics {
  const statements = Object.values(file.s ?? {});
  const functions = Object.values(file.f ?? {});
  const branches = Object.values(file.b ?? {}).flat();

  const lineHits = new Map<number, boolean>();
  for (const [id, stmt] of Object.entries(file.statementMap ?? {})) {
    const line = stmt.start?.line;
    if (line === undefined) continue;
    const hit = (file.s?.[id] ?? 0) > 0;
    lineHits.set(line, (lineHits.get(line) ?? false) || hit);
  }

  const count = (values: Array<number | boolean>): Totals => ({
    total: values.length,
    covered: values.filter((value) => (typeof value === "boolean" ? value : value > 0)).length,
  });

  return {
    statements: count(statements),
    functions: count(functions),
    branches: count(branches),
    lines: count([...lineHits.values()]),
  };
}

function add(a: Totals, b: Totals): Totals {
  return { total: a.total + b.total, covered: a.covered + b.covered };
}

function lineRatio(file: FileCoverage): number {
  const lines = metricsFor(file).lines;
  return lines.covered / Math.max(1, lines.total);
}

/**
 * Index a report by repo-relative path in deterministic order. Duplicate keys
 * resolve to the first entry after sorting by raw path, never by JSON key order.
 */
function indexReport(report: Record<string, FileCoverage>): Map<string, FileCoverage> {
  const entries = Object.entries(report)
    .map(([key, file]) => {
      const raw = normalizePath(file.path ?? key);
      return { key: repoRelativeKey(file.path ?? key), raw, file };
    })
    .sort((a, b) => {
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      if (a.raw !== b.raw) return a.raw < b.raw ? -1 : 1;
      return 0;
    });
  const map = new Map<string, FileCoverage>();
  for (const entry of entries) {
    if (!map.has(entry.key)) map.set(entry.key, entry.file);
  }
  return map;
}

/**
 * Union the unit and DOM reports (and any optional extra layers) per file.
 * Best line ratio wins; ties keep the earlier source (unit over DOM). Both
 * reports are required, and an empty DOM report throws: a zero-file DOM report
 * would otherwise let a broken include pass every threshold vacuously.
 */
export function mergeReports(
  unit: Record<string, FileCoverage>,
  dom: Record<string, FileCoverage>,
  extraLayers: readonly ExtraLayer[] = [],
): MergeResult {
  const unitByFile = indexReport(unit);
  const domByFile = indexReport(dom);
  if (domByFile.size === 0) {
    throw new Error(
      "DOM coverage report contains no files. Check vitest.dom.config.ts coverage.include " +
        "and confirm the DOM suite ran with --coverage.",
    );
  }

  const union = new Map<string, { file: FileCoverage; source: CoverageSource }>();
  const keys = [...new Set([...unitByFile.keys(), ...domByFile.keys()])].sort();
  let unitOnly = 0;
  let domOnly = 0;
  let both = 0;
  let domPreferred = 0;
  const domOnlyKeys: string[] = [];

  for (const key of keys) {
    const unitFile = unitByFile.get(key);
    const domFile = domByFile.get(key);
    if (!unitFile && domFile) {
      union.set(key, { file: domFile, source: "dom" });
      domOnly += 1;
      domOnlyKeys.push(key);
      continue;
    }
    if (unitFile && !domFile) {
      union.set(key, { file: unitFile, source: "unit" });
      unitOnly += 1;
      continue;
    }
    if (!unitFile || !domFile) continue;
    both += 1;
    // Best-of-both per FILE: the two reports transform the source differently, so
    // statement IDs cannot be merged. Pick the measurement with the higher line
    // ratio (ties → SSR unit, the authoritative server path). Never add the two.
    const useDom = lineRatio(domFile) > lineRatio(unitFile);
    union.set(key, { file: useDom ? domFile : unitFile, source: useDom ? "dom" : "unit" });
    if (useDom) domPreferred += 1;
  }

  // Optionally fold in kernel / extensions / browser coverage when present (best-of-file).
  for (const layer of extraLayers) {
    for (const [key, file] of indexReport(layer.report)) {
      if (!key.startsWith("src/")) continue;
      const previous = union.get(key);
      if (!previous) {
        union.set(key, { file, source: layer.name });
        continue;
      }
      if (lineRatio(file) > lineRatio(previous.file)) {
        union.set(key, { file, source: layer.name });
      }
    }
  }

  // Invariant: every file measured only by the DOM run must survive the union.
  for (const key of domOnlyKeys) {
    const entry = union.get(key);
    if (!entry) throw new Error(`Merged coverage dropped DOM-only file: ${key}`);
  }

  const files: MergedFile[] = [...union.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, entry]) => ({ path, file: entry.file, source: entry.source }));

  return {
    files,
    stats: { files: files.length, unitOnly, domOnly, both, domPreferred },
  };
}

interface MetricTotalsWithPct extends Totals {
  pct: number;
}

export interface MergedSummary {
  generatedAt: string;
  mode: "best-of-both-per-file";
  files: number;
  domPreferredFiles: number;
  domOnlyFiles: number;
  unitOnlyFiles: number;
  sharedFiles: number;
  totals: Record<MetricKey, MetricTotalsWithPct>;
  ui: {
    scope: string;
    files: number;
    domMeasuredFiles: number;
    totals: Record<MetricKey, MetricTotalsWithPct>;
  };
  byArea: Record<string, { files: number; statements: Totals; lines: Totals }>;
}

const percent = (totals: Totals): number =>
  totals.total === 0 ? 0 : Number(((totals.covered / totals.total) * 100).toFixed(2));

function withPct(metrics: Record<MetricKey, Totals>): Record<MetricKey, MetricTotalsWithPct> {
  return Object.fromEntries(
    METRIC_KEYS.map((key) => [key, { ...metrics[key], pct: percent(metrics[key]) }]),
  ) as Record<MetricKey, MetricTotalsWithPct>;
}

function emptyMetrics(): Record<MetricKey, Totals> {
  return {
    statements: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
    lines: { total: 0, covered: 0 },
  };
}

/** Build the deterministic merged summary (input files are already sorted). */
export function buildMergedSummary(
  files: readonly MergedFile[],
  stats: MergeStats,
  generatedAt: string,
): MergedSummary {
  const totals = emptyMetrics();
  const uiTotals = emptyMetrics();
  let uiFiles = 0;
  let domMeasuredFiles = 0;
  const byArea = new Map<string, { files: number; statements: Totals; lines: Totals }>();

  for (const entry of files) {
    const metrics = metricsFor(entry.file);
    for (const key of METRIC_KEYS) totals[key] = add(totals[key], metrics[key]);

    if (isDomUiSourceFile(entry.path)) {
      uiFiles += 1;
      if (entry.source === "dom") domMeasuredFiles += 1;
      for (const key of METRIC_KEYS) uiTotals[key] = add(uiTotals[key], metrics[key]);
    }

    const parts = entry.path.split("/");
    const area = parts.length > 2 ? `${parts[0]}/${parts[1]}` : entry.path;
    const row = byArea.get(area) ?? {
      files: 0,
      statements: { total: 0, covered: 0 },
      lines: { total: 0, covered: 0 },
    };
    row.files += 1;
    row.statements = add(row.statements, metrics.statements);
    row.lines = add(row.lines, metrics.lines);
    byArea.set(area, row);
  }

  const sortedAreas = [...byArea.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    generatedAt,
    mode: "best-of-both-per-file",
    files: stats.files,
    domPreferredFiles: stats.domPreferred,
    domOnlyFiles: stats.domOnly,
    unitOnlyFiles: stats.unitOnly,
    sharedFiles: stats.both,
    totals: withPct(totals),
    ui: {
      scope: DOM_COVERAGE_UI_SCOPE,
      files: uiFiles,
      domMeasuredFiles,
      totals: withPct(uiTotals),
    },
    byArea: Object.fromEntries(sortedAreas),
  };
}

function pctText(value: number): string {
  return value.toFixed(2);
}

function printSummary(summary: MergedSummary, activeExtraLayers: readonly string[]): void {
  const layerLabel = ["unit", "component DOM", ...activeExtraLayers].join(" ∪ ");
  console.log(`\n== Merged coverage (${layerLabel}, best measurement per file) ==`);
  console.log(
    `Files: ${summary.files} (${summary.domOnlyFiles} DOM-only, ${summary.unitOnlyFiles} unit-only, ` +
      `${summary.sharedFiles} in both; ${summary.domPreferredFiles} measured better by the DOM report)`,
  );
  console.log(
    `Lines ${pctText(summary.totals.lines.pct)}% · Statements ${pctText(summary.totals.statements.pct)}% · ` +
      `Functions ${pctText(summary.totals.functions.pct)}% · Branches ${pctText(summary.totals.branches.pct)}%`,
  );
  console.log(
    `UI scope (${summary.ui.scope}): ${summary.ui.files} files ` +
      `(${summary.ui.domMeasuredFiles} measured best by DOM) · ` +
      `Lines ${pctText(summary.ui.totals.lines.pct)}% · Statements ${pctText(summary.ui.totals.statements.pct)}% · ` +
      `Functions ${pctText(summary.ui.totals.functions.pct)}% · Branches ${pctText(summary.ui.totals.branches.pct)}%`,
  );
  console.log("\nBy area (lines):");
  for (const [area, row] of Object.entries(summary.byArea).sort(([areaA, a], [areaB, b]) => {
    if (b.lines.total !== a.lines.total) return b.lines.total - a.lines.total;
    return areaA < areaB ? -1 : areaA > areaB ? 1 : 0;
  })) {
    const rowPct = row.lines.total === 0 ? 0 : (row.lines.covered / row.lines.total) * 100;
    console.log(
      `${pctText(rowPct).padStart(6)}%  ${String(row.lines.total).padStart(6)} lines  ` +
        `${String(row.files).padStart(4)} files  ${area}`,
    );
  }
}

export function runMerge(): MergedSummary {
  const unit = load(UNIT);
  const dom = load(DOM);
  const activeExtraLayers: string[] = [];
  const extraLayers: ExtraLayer[] = [];
  for (const layer of OPTIONAL_LAYERS) {
    if (!existsSync(layer.path)) continue;
    activeExtraLayers.push(layer.name);
    extraLayers.push({ name: layer.name, report: load(layer.path) });
  }

  const merged = mergeReports(unit, dom, extraLayers);
  const summary = buildMergedSummary(merged.files, merged.stats, new Date().toISOString());
  printSummary(summary, activeExtraLayers);

  mkdirSync(OUT_DIR, { recursive: true });
  const summaryPath = join(OUT_DIR, "coverage-summary.json");
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`\nWrote ${normalizePath(summaryPath)}`);
  return summary;
}

if (import.meta.main) {
  runMerge();
}
