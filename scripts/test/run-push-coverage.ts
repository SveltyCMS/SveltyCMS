#!/usr/bin/env bun
/**
 * @file scripts/test/run-push-coverage.ts
 * @description One instrumented unit-test pass per push that satisfies the
 * changed-path unit gate, the P0 coverage budget and patch coverage together.
 *
 * Selection is planned from the push diff (never two coverage passes):
 * - full: `--full`, FULL_GATE/PREPUSH_FULL, or a coverage-tooling path changed
 *   (Vitest configs, `tests/config/`, `tests/unit/setup*`, coverage / patch /
 *   budget tooling) → whole unit suite, all P0 areas, patch surface included.
 *   Manifest-only changes (`package.json`, `bun.lock`) stay scoped: the CI
 *   full tier enforces all P0 areas + budget.
 * - p0-scoped: P0-covered source changed → Vitest `--changed=<base>` (only the
 *   tests related to the diff), coverage union of P0 + patch files, only the
 *   touched P0 areas are checked against the baseline.
 * - patch-only: other `src/**` changed → related tests, patch surface only.
 * - scoped: only tests changed → related plain unit run, no coverage.
 *
 * Usage:
 *   bun run scripts/test/run-push-coverage.ts [--full] [--base=<ref>]
 *   bun run scripts/test/run-push-coverage.ts --run-only --mode=patch
 */

import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import {
  ROOT,
  collectAddedLines,
  collectChangedPaths,
  patchTargetAdditions,
  resolveDiffBase,
} from "./lib/diff-scope.ts";
import { P0_TEST_DIRS, isP0SourceFile } from "./lib/p0-coverage.ts";
import {
  DEFAULT_TOLERANCE_PP,
  aggregateCoverage,
  classifyArea,
  evaluateBudget,
  formatBudgetTable,
  loadBudgetBaseline,
  loadCoverageReport,
  toRepoRelative,
  type CoverageReport,
} from "./check-coverage-budget.ts";
import { evaluatePatchCoverage, formatPatchCoverage } from "./check-patch-coverage.ts";

const P0_REPORT_PATH = ".vitest/coverage/coverage-final.json";
const PATCH_REPORT_PATH = ".vitest/patch-coverage/coverage-final.json";
const BASELINE_PATH = "scripts/test/coverage-budget.json";
const PATCH_THRESHOLD = 80;

/**
 * Tooling whose own behaviour decides coverage measurements or budgets. A
 * change here makes a scoped coverage verdict untrustworthy, so the planner
 * falls back to the full unit suite; other `scripts/test/` helpers stay scoped.
 * The dependency manifest (`package.json` / `bun.lock`) is deliberately absent
 * — a dependency bump keeps the diff-scoped plan locally because CI's full tier
 * enforces every P0 area + the coverage budget.
 */
export const COVERAGE_TOOLING_FILES = [
  "check-coverage-budget.ts",
  "check-patch-coverage.ts",
  "run-push-coverage.ts",
  "coverage-budget.json",
  "lib/p0-coverage.ts",
  "lib/diff-scope.ts",
] as const;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const FULL_SUITE_PATH_RE = new RegExp(
  [
    "^tests/config/",
    "^tests/unit/setup[^/]*\\.(?:ts|js)",
    "^vitest[^/]*\\.config\\.ts",
    `^scripts/test/(?:${COVERAGE_TOOLING_FILES.map(escapeRegExp).join("|")})`,
  ].join("|"),
);

/** `--full`, FULL_GATE=1 or PREPUSH_FULL=1 request the complete P0 gate. */
export function fullGateRequested(
  options: { full?: boolean },
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return options.full === true || env.FULL_GATE === "1" || env.PREPUSH_FULL === "1";
}

export type PushCoverageMode = "full" | "p0-scoped" | "patch-only" | "scoped";

export interface PushCoveragePlan {
  mode: PushCoverageMode;
  /** Positional Vitest test paths (P0 dirs); empty = let Vitest select. */
  testArgs: string[];
  /** Select tests related to the diff via `--changed=<base>`. */
  changedSelection: boolean;
  coverage: boolean;
  /** Patch targets (file → added lines); empty = not a patch run. */
  addPatchTargets: boolean;
  /** P0 areas to compare against the baseline; empty = no budget check. */
  budgetAreas: string[];
  /** Include the P0 globs in the coverage report (for the budget gate). */
  includeP0: boolean;
}

export function planPushCoverage(options: {
  changedPaths: readonly string[];
  additions: ReadonlyMap<string, ReadonlySet<number>>;
  full?: boolean;
  /** `--run-only --mode=patch`: only run the patch-instrumented related tests. */
  patchOnly?: boolean;
}): PushCoveragePlan {
  const changed = [...options.changedPaths];
  const targets = patchTargetAdditions(options.additions);
  const hasPatch = targets.size > 0;

  if (options.patchOnly) {
    return {
      mode: "patch-only",
      testArgs: [],
      changedSelection: true,
      coverage: true,
      addPatchTargets: hasPatch,
      budgetAreas: [],
      includeP0: false,
    };
  }

  const full = options.full === true || changed.some((file) => FULL_SUITE_PATH_RE.test(file));
  if (full) {
    return {
      mode: "full",
      testArgs: [],
      changedSelection: false,
      coverage: true,
      addPatchTargets: hasPatch,
      budgetAreas: [], // full run → no area filter (all areas + total)
      includeP0: true,
    };
  }

  const p0Areas = [
    ...new Set(changed.filter(isP0SourceFile).map((file) => classifyArea(file))),
  ].sort();
  if (p0Areas.length > 0) {
    // Run the P0 test directories rather than `--changed`: a changed-scoped
    // vitest run instruments only the modules its selected tests loaded, so the
    // P0 area report collapses to the patch targets (measured 2026-12-26:
    // databases/auth reported 1 file, 88.46% vs the 91.48% baseline — a false
    // failure). The P0 directories load the whole P0 surface, so the touched
    // area can be compared with its baseline.
    return {
      mode: "p0-scoped",
      testArgs: [...P0_TEST_DIRS],
      changedSelection: false,
      coverage: true,
      addPatchTargets: hasPatch,
      budgetAreas: p0Areas,
      includeP0: true,
    };
  }

  if (hasPatch) {
    return {
      mode: "patch-only",
      testArgs: [],
      changedSelection: true,
      coverage: true,
      addPatchTargets: true,
      budgetAreas: [],
      includeP0: false,
    };
  }

  return {
    mode: "scoped",
    testArgs: [],
    changedSelection: true,
    coverage: false,
    addPatchTargets: false,
    budgetAreas: [],
    includeP0: false,
  };
}

interface RunOptions {
  full: boolean;
  base: string | null;
  runOnly: boolean;
  patchOnly: boolean;
  help: boolean;
}

function parseArgv(argv: readonly string[]): RunOptions {
  const opts: RunOptions = {
    full: false,
    base: null,
    runOnly: false,
    patchOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--full") opts.full = true;
    else if (arg === "--run-only") opts.runOnly = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg.startsWith("--mode=")) opts.patchOnly = arg.slice("--mode=".length) === "patch";
    else if (arg === "--mode") {
      const next = argv[++i];
      opts.patchOnly = next === "patch";
    } else if (arg.startsWith("--base=")) opts.base = arg.slice("--base=".length);
    else if (arg === "--base") opts.base = argv[++i] ?? null;
  }
  return opts;
}

function usage(): string {
  return [
    "Usage: bun run scripts/test/run-push-coverage.ts [options]",
    "",
    "  --full            Run the whole unit suite with coverage (all gates in one pass)",
    "  --base=<ref>      Diff base (default: DIFF_BASE, GitHub event, origin/next merge-base)",
    "  --run-only        Only run the scoped instrumented tests (no gate evaluation)",
    "  --mode=patch      With --run-only: select only the patch-instrumented related tests",
    "  --help            Show this help",
    "",
    "Exit codes: 0 pass, 1 test or coverage gate failure, 2 usage/setup error.",
  ].join("\n");
}

function vitestArgs(plan: PushCoveragePlan, base: string): string[] {
  const args = ["run"];
  if (plan.changedSelection) args.push(`--changed=${base}`);
  else args.push(...plan.testArgs);
  if (plan.coverage) args.push("--coverage");
  if (plan.changedSelection) args.push("--passWithNoTests");
  return args;
}

function runVitest(plan: PushCoveragePlan, base: string, patchFiles: string[]): number {
  const args = vitestArgs(plan, base);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (plan.addPatchTargets && patchFiles.length > 0)
    env.PATCH_COVERAGE_FILES = patchFiles.join(",");
  else delete env.PATCH_COVERAGE_FILES;
  if (plan.includeP0 && patchFiles.length > 0) env.PATCH_COVERAGE_INCLUDE_P0 = "1";
  else delete env.PATCH_COVERAGE_INCLUDE_P0;

  const reportPath = join(ROOT, plan.addPatchTargets ? PATCH_REPORT_PATH : P0_REPORT_PATH);
  if (plan.coverage) rmSync(reportPath, { force: true });

  const label =
    plan.mode === "full"
      ? "full unit suite"
      : `${plan.mode} unit tests${plan.changedSelection ? " (changed paths)" : plan.testArgs.length ? ` (${plan.testArgs.length} P0 dirs)` : ""}`;
  console.log(`🧪 ${label} → vitest ${args.join(" ")}`);
  const run = spawnSync("node", ["./node_modules/vitest/vitest.mjs", ...args], {
    cwd: ROOT,
    stdio: "inherit",
    shell: false,
    env,
  });
  if (run.error) {
    console.error(`❌ could not start vitest: ${String(run.error)}`);
    return 2;
  }
  return run.status ?? 1;
}

/**
 * The coverage budget baseline is defined over the P0 surface only. A combined
 * full pass also instruments the changed non-P0 files (patch targets) into the
 * same report; counting them in `total` compares a wider file set against the
 * P0-only baseline and fails falsely.
 */
export function restrictReportToP0(report: CoverageReport, root: string): CoverageReport {
  const p0: CoverageReport = {};
  for (const [key, entry] of Object.entries(report)) {
    if (isP0SourceFile(toRepoRelative(entry.path ?? key, root))) p0[key] = entry;
  }
  return p0;
}

function budgetGate(areas: string[], reportPath: string): number {
  if (!existsSync(reportPath)) {
    console.error(`❌ coverage report missing: ${relative(ROOT, reportPath)}`);
    return 1;
  }
  const report = restrictReportToP0(loadCoverageReport(reportPath), ROOT);
  const summary = aggregateCoverage(report, ROOT);
  if (summary.files === 0) {
    console.error("❌ coverage report contains no file entries");
    return 1;
  }
  const baseline = loadBudgetBaseline(join(ROOT, BASELINE_PATH));
  const tolerance = Number.isFinite(baseline.tolerance) ? baseline.tolerance : DEFAULT_TOLERANCE_PP;
  const result = evaluateBudget(summary, baseline, tolerance, areas.length > 0 ? areas : undefined);
  console.log(
    `Coverage budget — ${summary.files} files, ${Object.keys(summary.areas).length} areas` +
      (areas.length > 0 ? ` (scoped to: ${areas.join(", ")})` : ""),
  );
  console.log(formatBudgetTable(result.rows, tolerance));
  if (!result.ok) {
    console.error(`❌ coverage budget: ${result.violations.length} area(s) below baseline`);
    for (const row of result.violations) {
      const missing = row.missing ? " (area missing from the report)" : "";
      console.error(
        `   ${row.area}: ${row.currentPercent.toFixed(2)}% vs baseline ${row.baselinePercent?.toFixed(2)}%${missing}`,
      );
    }
    return 1;
  }
  console.log(`✅ coverage budget: within ${tolerance.toFixed(2)} pp of baseline.`);
  return 0;
}

function patchGate(targets: Map<string, Set<number>>, reportPath: string, base: string): number {
  if (!existsSync(reportPath)) {
    console.error(`❌ patch coverage report missing: ${relative(ROOT, reportPath)}`);
    return 1;
  }
  const report = loadCoverageReport(reportPath);
  const result = evaluatePatchCoverage({
    additions: targets,
    report,
    root: ROOT,
    threshold: PATCH_THRESHOLD,
  });
  console.log(formatPatchCoverage(result, { base, reportPath: relative(ROOT, reportPath) }));
  if (!result.passed) {
    for (const violation of result.violations) console.error(`   • ${violation}`);
    return 1;
  }
  return 0;
}

function main(): number {
  const opts = parseArgv(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return 0;
  }

  let base: string;
  let changedPaths: string[];
  let additions: Map<string, Set<number>>;
  try {
    base = resolveDiffBase(opts.base);
    changedPaths = collectChangedPaths(base);
    additions = collectAddedLines(base);
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const targets = patchTargetAdditions(additions);
  const plan = planPushCoverage({
    changedPaths,
    additions,
    full: fullGateRequested(opts),
    patchOnly: opts.patchOnly,
  });
  const patchFiles = [...targets.keys()].sort();

  if (opts.runOnly && !plan.coverage) {
    console.log("Push coverage: nothing to run for --run-only.");
    return 0;
  }

  if (opts.runOnly) {
    return runVitest(plan, base, patchFiles);
  }

  if (
    plan.mode === "scoped" &&
    changedPaths.every((file) => file.startsWith("docs/") || !file.match(/^(src\/|tests\/)/))
  ) {
    console.log(
      `Push coverage — no src/tests changes since ${base.slice(0, 12)} (nothing to run).`,
    );
    return 0;
  }

  console.log(
    `Push coverage plan: mode=${plan.mode}, base=${base.slice(0, 12)}, changed=${changedPaths.length}` +
      `${patchFiles.length > 0 ? `, patch targets=${patchFiles.length}` : ""}` +
      `${plan.budgetAreas.length > 0 ? `, P0 areas=${plan.budgetAreas.join(",")}` : ""}`,
  );

  const runStatus = runVitest(plan, base, patchFiles);
  if (runStatus !== 0) {
    console.error(`❌ unit run failed (exit ${runStatus})`);
    return runStatus;
  }
  if (!plan.coverage) return 0;

  const reportPath = join(ROOT, plan.addPatchTargets ? PATCH_REPORT_PATH : P0_REPORT_PATH);
  const wantsBudget = plan.includeP0;
  const wantsPatch = plan.addPatchTargets && targets.size > 0;

  let status = 0;
  if (wantsBudget) {
    const budget = budgetGate(plan.budgetAreas, reportPath);
    if (budget !== 0) status = budget;
  }
  if (wantsPatch) {
    const patch = patchGate(targets, reportPath, base);
    if (patch !== 0) status = patch;
  }
  if (!wantsBudget && !wantsPatch && plan.coverage) {
    // p0-scoped with only patch files? Covered above; keep a clear message for empty gates.
    console.log("Push coverage: instrumentation ran, no gate applied.");
  }
  return status;
}

if (import.meta.main) process.exit(main());
