/**
 * @file scripts/check/check-flake-budget.ts
 * @description Enforce an explicit flake-rate budget for Playwright runs.
 *
 * CI currently retries failed specs, which hides a retried-pass ("flaky")
 * result. This script turns the JSON report into a gate: a run may recover at
 * most `--max-flaky` tests, (for suites large enough to make a rate meaningful)
 * at most `--max-flake-rate` percent of executed tests, and skip at most
 * `--max-skipped` tests. A missing report or a report with zero executed tests
 * fails — an empty run is not a pass.
 *
 * Usage:
 *   bun run flake:budget
 *   bun run flake:budget -- --json=tests/playwright-results.json --max-flaky=2
 *   bun run flake:budget -- --summary-dir=tests/test-results --max-flake-rate=2
 *
 * Features:
 * - reads a single Playwright JSON report or all `playwright-summary-*.json`
 * - falls back to walking suites when `stats` is absent
 * - writes a Markdown table to GITHUB_STEP_SUMMARY when running in CI
 * - fails when the report is missing (CI never passes `--allow-missing`)
 * - fails when nothing executed (empty report / all skipped)
 * - enforces `--max-skipped` (default 10: covers the environment-gated
 *   `visual-regression` and multi-tenancy-off specs that legitimately skip)
 * - `--allow-missing` stays available for explicit manual/pre-push use only
 */

import { existsSync, readdirSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

export interface Totals {
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
}

export interface Budget {
  maxFlaky: number;
  maxFlakeRate: number;
  maxSkipped: number;
}

export interface FlakeIo {
  log: (line: string) => void;
  error: (line: string) => void;
}

const DEFAULT_IO: FlakeIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

/**
 * Default skipped-test cap. The E2E suite intentionally skips environment-gated
 * suites: `visual-regression.spec.ts` (8 tests unless RUN_VISUAL=1) and
 * `multi-tenancy/{isolation,demo-mt-smoke}.spec.ts` (7 tests unless
 * MULTI_TENANT=true) plus the off-branch of `routes/config/tenants.spec.ts`
 * (2 tests). 10 keeps those controlled skips green while catching a shard that
 * silently skips its real workload.
 */
export const DEFAULT_MAX_SKIPPED = 10;

function arg(argv: readonly string[], name: string, fallback = ""): string {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

function numberArg(argv: readonly string[], name: string, fallback: number): number {
  const value = Number.parseFloat(arg(argv, name, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
}

/** Count test outcomes from suite nodes when `stats` is unavailable. */
function walkSuites(node: any, totals: Totals): void {
  if (!node) return;

  if (Array.isArray(node.specs)) {
    for (const spec of node.specs) {
      for (const test of Array.isArray(spec.tests) ? spec.tests : []) {
        const results = Array.isArray(test.results) ? test.results : [];
        const last = results[results.length - 1];
        const status: string = last?.status ?? test.status ?? "unknown";
        const retried = results.some((r: any) => r.status === "failed" || r.status === "timedOut");

        if (status === "passed" || status === "expected") {
          // Match the `stats` parser below: `passed` includes retried-pass tests,
          // and `flaky` is the subset that needed a retry.
          totals.passed += 1;
          if (retried) totals.flaky += 1;
        } else if (status === "skipped") {
          totals.skipped += 1;
        } else {
          totals.failed += 1;
        }
      }
    }
  }

  for (const suite of Array.isArray(node.suites) ? node.suites : []) walkSuites(suite, totals);
}

function readReport(path: string): Totals {
  const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  const data = JSON.parse(raw);
  const stats = data.stats ?? {};

  if (
    typeof stats.expected === "number" ||
    typeof stats.unexpected === "number" ||
    typeof stats.skipped === "number" ||
    typeof stats.flaky === "number"
  ) {
    return {
      passed: (stats.expected ?? 0) + (stats.flaky ?? 0),
      failed: stats.unexpected ?? 0,
      flaky: stats.flaky ?? 0,
      skipped: stats.skipped ?? 0,
    };
  }

  const totals: Totals = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
  for (const suite of Array.isArray(data.suites) ? data.suites : []) walkSuites(suite, totals);
  return totals;
}

function sum(a: Totals, b: Totals): Totals {
  return {
    passed: a.passed + b.passed,
    failed: a.failed + b.failed,
    flaky: a.flaky + b.flaky,
    skipped: a.skipped + b.skipped,
  };
}

function writeSummary(md: string, env: NodeJS.ProcessEnv, io: FlakeIo): void {
  const target = env.GITHUB_STEP_SUMMARY;
  if (target) appendFileSync(target, md, "utf8");
  io.log(md);
}

export function evaluate(totals: Totals, budget: Budget): { ok: boolean; reasons: string[] } {
  const executed = totals.passed + totals.failed;
  const rate = executed > 0 ? (totals.flaky / executed) * 100 : 0;
  const reasons: string[] = [];

  if (executed === 0) {
    reasons.push("no tests executed — an empty report is not a pass");
  }
  if (totals.flaky > budget.maxFlaky) {
    reasons.push(`flaky ${totals.flaky} > budget ${budget.maxFlaky}`);
  }
  // A single retry is governed by maxFlaky; the rate adds signal only when a
  // shard retries at least twice. Without that guard a 25-test shard failed on
  // 1/25 = 4 % > 3 %, contradicting `--max-flaky=2` (runs 40079196911,
  // 40081783303, 40075323360). Large shards still fail a high proportional rate.
  if (totals.flaky > 1 && executed >= 20 && rate > budget.maxFlakeRate) {
    reasons.push(`flake rate ${rate.toFixed(2)}% > budget ${budget.maxFlakeRate}%`);
  }
  if (totals.skipped > budget.maxSkipped) {
    reasons.push(`skipped ${totals.skipped} > budget ${budget.maxSkipped}`);
  }

  return { ok: reasons.length === 0, reasons };
}

export function main(
  argv: readonly string[] = process.argv,
  io: FlakeIo = DEFAULT_IO,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const jsonPath = arg(argv, "json", join(process.cwd(), "tests", "playwright-results.json"));
  const summaryDir = arg(argv, "summary-dir", "");
  const maxFlaky = numberArg(argv, "max-flaky", 2);
  const maxFlakeRate = numberArg(argv, "max-flake-rate", 2);
  const maxSkipped = Math.max(0, numberArg(argv, "max-skipped", DEFAULT_MAX_SKIPPED));
  const allowMissing = hasFlag(argv, "allow-missing");

  let totals: Totals = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
  let reports = 0;

  if (summaryDir) {
    if (!existsSync(summaryDir)) {
      if (allowMissing) {
        io.log(`[flake-budget] no report directory at ${summaryDir} — skipped (--allow-missing)`);
        return 0;
      }
      io.error(`[flake-budget] report directory not found: ${summaryDir}`);
      return 1;
    }
    const files = readdirSync(summaryDir).filter(
      (name) => name.startsWith("playwright-summary-") && name.endsWith(".json"),
    );
    if (files.length === 0) {
      if (allowMissing) {
        io.log(`[flake-budget] no report files in ${summaryDir} — skipped (--allow-missing)`);
        return 0;
      }
      io.error(`[flake-budget] no playwright-summary-*.json files in ${summaryDir}`);
      return 1;
    }
    for (const file of files) {
      try {
        totals = sum(totals, readReport(join(summaryDir, file)));
      } catch (error) {
        io.error(
          `[flake-budget] cannot parse ${join(summaryDir, file)}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return 1;
      }
      reports += 1;
    }
  } else {
    if (!existsSync(jsonPath)) {
      if (allowMissing) {
        io.log(`[flake-budget] no report at ${jsonPath} — skipped (--allow-missing)`);
        return 0;
      }
      io.error(`[flake-budget] report not found: ${jsonPath}`);
      return 1;
    }
    try {
      totals = readReport(jsonPath);
    } catch (error) {
      io.error(
        `[flake-budget] cannot parse ${jsonPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
    reports = 1;
  }

  const executed = totals.passed + totals.failed;
  const rate = executed > 0 ? (totals.flaky / executed) * 100 : 0;
  const { ok, reasons } = evaluate(totals, { maxFlaky, maxFlakeRate, maxSkipped });

  const icon = ok ? "✅" : "❌";
  const md =
    `## ${icon} Flake budget\n\n` +
    `| Metric | Value |\n|--------|-------|\n` +
    `| Reports | ${reports} |\n` +
    `| Executed | ${executed} |\n` +
    `| Passed | ${totals.passed} |\n` +
    `| Failed | ${totals.failed} |\n` +
    `| Flaky (retried-pass) | ${totals.flaky} |\n` +
    `| Skipped | ${totals.skipped} |\n` +
    `| Flake rate | ${rate.toFixed(2)}% |\n` +
    `| Budget | ≤${maxFlaky} flaky · ≤${maxFlakeRate}% · ≤${maxSkipped} skipped |\n\n`;

  writeSummary(md, env, io);

  if (!ok) {
    io.error(`[flake-budget] budget exceeded — ${reasons.join("; ")}`);
    io.log(`::error title=Flake budget::${reasons.join("; ")}`);
    return 1;
  }

  io.log(
    `[flake-budget] within budget (${totals.flaky} flaky, ${totals.skipped} skipped, ${rate.toFixed(2)}%)`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
