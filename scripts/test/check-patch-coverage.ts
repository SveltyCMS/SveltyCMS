#!/usr/bin/env bun
/**
 * @file scripts/test/check-patch-coverage.ts
 * @description Diff coverage gate: the executable statements added on changed
 * lines of `src/**` must be exercised by the unit suite.
 *
 * Reads the v8 `coverage-final.json` produced by Vitest (`statementMap` + `s`)
 * and the added lines from `git diff -U0 <base>`, then scores every statement
 * whose start line is an added line. Files below the threshold (default 80 %)
 * fail the gate.
 *
 * With `--run` the diff-related unit tests are executed through
 * `scripts/test/run-push-coverage.ts --run-only --mode=patch`, which sets
 * `PATCH_COVERAGE_FILES` so `vitest.config.ts` instruments exactly the changed
 * files into `.vitest/patch-coverage/coverage-final.json`, leaving the P0
 * coverage report untouched.
 *
 * Usage:
 *   bun run scripts/test/check-patch-coverage.ts --run
 *   bun run scripts/test/check-patch-coverage.ts --base=origin/next --report=.vitest/patch-coverage/coverage-final.json
 *   bun run scripts/test/check-patch-coverage.ts --run --threshold=90
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  type CoverageReport,
  type RawCoverageEntry,
  loadCoverageReport,
  toRepoRelative,
} from "./check-coverage-budget.ts";
import {
  ROOT,
  collectAddedLines,
  isPatchTarget,
  patchTargetAdditions,
  resolveDiffBase,
} from "./lib/diff-scope.ts";

const DEFAULT_REPORT_PATH = ".vitest/patch-coverage/coverage-final.json";
const DEFAULT_THRESHOLD = 80;

export interface FilePatchCoverage {
  file: string;
  addedLines: number;
  statements: number;
  covered: number;
  percent: number | null;
  uncoveredLines: number[];
  status: "ok" | "below-threshold" | "unmeasured" | "no-statements";
}

export interface PatchCoverageResult {
  threshold: number;
  files: FilePatchCoverage[];
  statements: number;
  covered: number;
  percent: number | null;
  passed: boolean;
  violations: string[];
}

/**
 * Score the added lines of every patch target against a coverage report.
 * Pure — the caller supplies the diff additions and the parsed report.
 */
export function evaluatePatchCoverage(options: {
  additions: ReadonlyMap<string, ReadonlySet<number>>;
  report: CoverageReport | null;
  root: string;
  threshold?: number;
}): PatchCoverageResult {
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const byFile = new Map<string, RawCoverageEntry>();
  if (options.report) {
    for (const [key, entry] of Object.entries(options.report)) {
      byFile.set(toRepoRelative(key, options.root), entry);
    }
  }

  const files: FilePatchCoverage[] = [];
  for (const [file, lines] of [...options.additions].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isPatchTarget(file) || lines.size === 0) continue;
    const entry = byFile.get(file);
    if (!entry) {
      files.push({
        file,
        addedLines: lines.size,
        statements: 0,
        covered: 0,
        percent: null,
        uncoveredLines: [],
        status: "unmeasured",
      });
      continue;
    }
    const statements = entry.statementMap ?? {};
    const counts = entry.s ?? {};
    let total = 0;
    let covered = 0;
    const uncovered = new Set<number>();
    for (const [id, location] of Object.entries(statements)) {
      const line = location.start?.line;
      if (line === undefined || !lines.has(line)) continue;
      total += 1;
      if ((counts[id] ?? 0) > 0) covered += 1;
      else uncovered.add(line);
    }
    const status: FilePatchCoverage["status"] =
      total === 0 ? "no-statements" : covered * 100 >= threshold * total ? "ok" : "below-threshold";
    files.push({
      file,
      addedLines: lines.size,
      statements: total,
      covered,
      percent: total === 0 ? null : (covered / total) * 100,
      uncoveredLines: [...uncovered].sort((a, b) => a - b),
      status,
    });
  }

  const measured = files.filter((row) => row.status === "ok" || row.status === "below-threshold");
  const statements = measured.reduce((sum, row) => sum + row.statements, 0);
  const covered = measured.reduce((sum, row) => sum + row.covered, 0);
  const violations = files
    .filter((row) => row.status === "below-threshold" || row.status === "unmeasured")
    .map((row) => {
      if (row.status === "unmeasured") {
        return `${row.file}: no entry in the coverage report — add unit tests for it (or the patch run did not instrument it)`;
      }
      return `${row.file}: ${row.covered}/${row.statements} added statements covered (${(row.percent ?? 0).toFixed(1)}% < ${threshold}%) — uncovered lines ${row.uncoveredLines.join(", ")}`;
    });

  return {
    threshold,
    files,
    statements,
    covered,
    percent: statements === 0 ? null : (covered / statements) * 100,
    passed: violations.length === 0,
    violations,
  };
}

/** Human-readable verdict block printed by the CLI and the hook log. */
export function formatPatchCoverage(
  result: PatchCoverageResult,
  meta: { base: string; reportPath: string },
): string {
  const lines = [
    `Patch coverage — base ${meta.base.slice(0, 12)}, threshold ${result.threshold}%, ${result.files.length} changed source file(s)`,
  ];
  for (const row of result.files) {
    const detail =
      row.status === "unmeasured"
        ? "missing from report"
        : row.status === "no-statements"
          ? "no executable statements on added lines"
          : `${row.covered}/${row.statements} statements (${(row.percent ?? 0).toFixed(1)}%)${
              row.uncoveredLines.length > 0 ? ` — uncovered: ${row.uncoveredLines.join(", ")}` : ""
            }`;
    const icon = row.status === "ok" ? "✅" : row.status === "no-statements" ? "➖" : "❌";
    lines.push(`  ${icon} ${row.file} — ${detail}`);
  }
  const totalPct = result.percent === null ? "n/a" : `${result.percent.toFixed(1)}%`;
  lines.push("");
  if (result.passed) {
    lines.push(
      `✅ Patch coverage passed: ${result.covered}/${result.statements} added statements covered (${totalPct}).`,
    );
  } else {
    lines.push(
      `❌ Patch coverage failed: ${result.violations.length} file(s) below threshold ${result.threshold}% (${totalPct} overall).`,
    );
  }
  return lines.join("\n");
}

export interface CliOptions {
  base: string | null;
  threshold: number;
  report: string | null;
  run: boolean;
  help: boolean;
}

function parseFlagValue(argv: readonly string[], index: number, flag: string): string {
  const inline = argv[index].slice(flag.length + 1);
  if (inline.length > 0) return inline;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) throw new Error(`${flag} requires a value`);
  return next;
}

const VALUE_FLAGS = new Set(["--base", "--threshold", "--report"]);

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    base: null,
    threshold: DEFAULT_THRESHOLD,
    report: null,
    run: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--run") {
      options.run = true;
      continue;
    }
    const flag = arg.split("=", 1)[0];
    if (!VALUE_FLAGS.has(flag)) throw new Error(`Unknown argument: ${arg}`);
    const value = parseFlagValue(argv, index, flag);
    if (arg === flag) index += 1;
    if (flag === "--base") options.base = value;
    else if (flag === "--report") options.report = value;
    else {
      const threshold = Number(value);
      if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) {
        throw new Error(`--threshold must be an integer between 0 and 100 (got "${value}")`);
      }
      options.threshold = threshold;
    }
  }
  return options;
}

function usage(): string {
  return [
    "Usage: bun run scripts/test/check-patch-coverage.ts [options]",
    "",
    "  --run                 Run the unit suite with patch instrumentation first",
    "  --base=<ref>          Diff base (default: DIFF_BASE, GitHub event, origin/next merge-base)",
    "  --threshold=<0-100>   Minimum statement coverage of added lines (default: 80)",
    "  --report=<path>       Coverage report (default: .vitest/patch-coverage/coverage-final.json)",
    "  --help                Show this help",
    "",
    "Exit codes: 0 pass, 1 coverage violations, 2 usage or setup error.",
  ].join("\n");
}

/**
 * argv for the child `run-push-coverage.ts --run-only --mode=patch` that
 * instruments the same diff. The resolved `base` MUST be forwarded: the child
 * re-resolves its own diff base, so without it a local `--base=main` run would
 * select tests and instrument files against `HEAD~1` (or the merge-base) while
 * this gate scores the report against `main` — an under-selected/"unmeasured"
 * run that fails for the wrong reason.
 */
export function buildPatchRunArgs(base: string): string[] {
  return [
    "run",
    "scripts/test/run-push-coverage.ts",
    "--run-only",
    "--mode=patch",
    `--base=${base}`,
  ];
}

function main(): number {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    console.error(usage());
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  let base: string;
  let additions: Map<string, Set<number>>;
  try {
    base = resolveDiffBase(options.base);
    additions = collectAddedLines(base);
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const targets = patchTargetAdditions(additions);
  if (targets.size === 0) {
    console.log(
      `Patch coverage — no added lines in src TypeScript files since ${base.slice(0, 12)} (nothing to check).`,
    );
    return 0;
  }
  const files = [...targets.keys()].sort();
  const reportPath = options.report
    ? resolve(ROOT, options.report)
    : join(ROOT, DEFAULT_REPORT_PATH);

  if (options.run) {
    console.log(
      `🧪 Related unit tests with patch coverage for ${files.length} file(s): ${files.join(", ")}`,
    );
    const run = spawnSync("bun", buildPatchRunArgs(base), {
      cwd: ROOT,
      stdio: "inherit",
      shell: false,
    });
    if (run.error) {
      console.error(`❌ could not start the unit suite: ${String(run.error)}`);
      return 2;
    }
    if (run.status !== 0) {
      console.error(
        `❌ unit suite failed (exit ${run.status ?? 1}) — fix the tests before scoring patch coverage.`,
      );
      return run.status === 0 ? 1 : (run.status ?? 1);
    }
  }

  if (!existsSync(reportPath)) {
    console.error(
      `❌ coverage report missing: ${relative(ROOT, reportPath)} — run with --run or pass --report=<path>`,
    );
    return 2;
  }
  let report: CoverageReport;
  try {
    report = loadCoverageReport(reportPath);
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const result = evaluatePatchCoverage({
    additions: targets,
    report,
    root: ROOT,
    threshold: options.threshold,
  });
  console.log(formatPatchCoverage(result, { base, reportPath: relative(ROOT, reportPath) }));
  if (!result.passed) {
    for (const violation of result.violations) console.error(`   • ${violation}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(main());
