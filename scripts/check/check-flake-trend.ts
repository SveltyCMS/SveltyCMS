#!/usr/bin/env bun
/**
 * @file scripts/check/check-flake-trend.ts
 * @description Rolling flake-rate gate over the last N days of Playwright runs.
 *
 * `check-flake-budget.ts` gates a single run, which makes a small shard
 * statistically meaningless: 1 flaky test out of 29 executed is 3.45 % and
 * trips a 3 % budget even though it is noise. This script records every run in
 * `tests/e2e/.flake-history.jsonl` and gates the *rolling* rate instead, so a
 * one-off retry is absorbed by the window while a persistent flake is not.
 *
 * Usage:
 *   bun run scripts/check/check-flake-trend.ts --append=tests/playwright-results.json --label="E2E — shard 3"
 *   bun run scripts/check/check-flake-trend.ts --check
 *   bun run scripts/check/check-flake-trend.ts --check --window-days=7 --max-rate=1 --max-flaky=0
 *   bun run scripts/check/check-flake-trend.ts --allow-missing --check
 *
 * Features:
 * - one JSONL line per run: `{ at, sha, label, executed, flaky, failed }`
 * - rolling window (`--window-days`, default 7) with per-run + total table
 * - fail-closed only when `--check` is passed (append-only runs never gate)
 * - `--check` also fails when the window holds no run at all: a moved baseline
 *   must not turn "nothing measured" into a green gate
 * - tolerates a missing or corrupt history (warns, keeps the valid lines)
 * - `--allow-missing` treats an absent/unparseable report as "no new data"
 *   (the accumulated window is still gated by `--check`; if the history is empty
 *   as well the gate fails with "no report and no history" — deliberate, a probe
 *   that measured nothing must not read as clean)
 * - appends a Markdown table to GITHUB_STEP_SUMMARY when set
 * - reads Playwright JSON with the same stats/suite-walk strategy as
 *   `check-flake-budget.ts`
 * - `tests/e2e/.flake-baseline.json` moves the start of the window forward
 *   after a fix wave: entries recorded against the tree that still contained
 *   the bug stop counting (`--baseline=<path>` to point elsewhere,
 *   `--no-baseline` to ignore it). The file stays the audit trail — it names
 *   the baseline sha and the reason, and nothing is deleted from the history.
 * - every appended line records the commit (`--sha=`, else `GITHUB_SHA`), so a
 *   later report can attribute a flake to a tree instead of guessing
 * - pure `parseHistoryContent` / `parseBaselineContent` / `applyBaseline` /
 *   `entriesInWindow` / `evaluateTrend` cores
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname =
  typeof import.meta.dirname !== "undefined"
    ? import.meta.dirname
    : dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "../..");

const DEFAULT_HISTORY = join(ROOT, "tests", "e2e", ".flake-history.jsonl");
const DEFAULT_BASELINE = join(ROOT, "tests", "e2e", ".flake-baseline.json");
const DAY_MS = 86_400_000;
/** Keep the console/Markdown table readable when the window holds many shards. */
const MAX_TABLE_ROWS = 40;

export interface Totals {
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
}

export interface HistoryEntry {
  at: string;
  /** Commit the run measured; absent on lines written before this field existed. */
  sha?: string;
  label: string;
  executed: number;
  flaky: number;
  failed: number;
}

/**
 * Committed marker (`tests/e2e/.flake-baseline.json`).
 *
 * A baseline exists because the history is append-only and spans trees: after a
 * wave of fixes, flakes recorded against the tree that still held the bug are
 * not evidence about the current one. Moving the baseline forward starts the
 * window clean without deleting a single history line, and the marker carries
 * the sha and the reason so the decision stays reviewable.
 */
export interface TrendBaseline {
  at: string;
  sha?: string;
  reason?: string;
}

export interface WindowStats {
  runs: number;
  executed: number;
  failed: number;
  flaky: number;
  rate: number;
}

export interface TrendBudget {
  maxFlaky: number;
  maxRate: number;
}

export interface TrendVerdict {
  ok: boolean;
  reasons: string[];
}

function arg(argv: readonly string[], name: string, fallback = ""): string {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

function numberArg(argv: readonly string[], name: string, fallback: number): number {
  const value = Number.parseFloat(arg(argv, name, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Count test outcomes from suite nodes when `stats` is unavailable. */
function walkSuites(node: unknown, totals: Totals): void {
  if (!isRecord(node)) return;

  if (Array.isArray(node.specs)) {
    for (const spec of node.specs) {
      if (!isRecord(spec)) continue;
      const tests = Array.isArray(spec.tests) ? spec.tests : [];

      for (const test of tests) {
        if (!isRecord(test)) continue;
        const results = Array.isArray(test.results) ? test.results : [];
        const last = results.length > 0 ? results[results.length - 1] : undefined;
        const lastStatus =
          isRecord(last) && typeof last.status === "string" ? last.status : undefined;
        const status = lastStatus ?? (typeof test.status === "string" ? test.status : "unknown");
        const retried = results.some(
          (result) =>
            isRecord(result) && (result.status === "failed" || result.status === "timedOut"),
        );

        if (status === "passed" || status === "expected") {
          if (retried) totals.flaky += 1;
          else totals.passed += 1;
        } else if (status === "skipped") {
          totals.skipped += 1;
        } else {
          totals.failed += 1;
        }
      }
    }
  }

  if (Array.isArray(node.suites)) {
    for (const suite of node.suites) walkSuites(suite, totals);
  }
}

/**
 * Parses a Playwright JSON report body.
 *
 * Mirrors the report parsing in `check-flake-budget.ts` (that module exits on import).
 * `passed` intentionally excludes `flaky` in both branches so `executed`
 * (`passed + failed + flaky`) stays consistent — Playwright's `stats.expected`
 * already omits flaky, while the suite walk counts it separately. The resulting
 * rate is identical to the per-run budget's stats path.
 */
export function parsePlaywrightReport(raw: string): Totals {
  const data: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));

  if (!isRecord(data)) return { passed: 0, failed: 0, flaky: 0, skipped: 0 };

  const stats = isRecord(data.stats) ? data.stats : undefined;
  if (stats && typeof stats.expected === "number") {
    return {
      passed: count(stats.expected),
      failed: count(stats.unexpected),
      flaky: count(stats.flaky),
      skipped: count(stats.skipped),
    };
  }

  const totals: Totals = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
  if (Array.isArray(data.suites)) {
    for (const suite of data.suites) walkSuites(suite, totals);
  }
  return totals;
}

function readReport(path: string): Totals {
  return parsePlaywrightReport(readFileSync(path, "utf8"));
}

/**
 * Parses the JSONL history, keeping every valid line.
 *
 * A corrupt line is counted (`malformed`) but never aborts the gate: losing the
 * whole window because one CI job wrote a truncated line would hide a real
 * trend.
 */
export function parseHistoryContent(raw: string): {
  entries: HistoryEntry[];
  malformed: number;
} {
  const entries: HistoryEntry[] = [];
  let malformed = 0;

  for (const line of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) throw new Error("line is not an object");

      const at = parsed.at;
      const executed = parsed.executed;
      const flaky = parsed.flaky;
      const failed = parsed.failed;
      if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
        throw new Error("invalid `at`");
      }
      if (
        typeof executed !== "number" ||
        typeof flaky !== "number" ||
        typeof failed !== "number" ||
        !Number.isFinite(executed) ||
        !Number.isFinite(flaky) ||
        !Number.isFinite(failed)
      ) {
        throw new Error("invalid counters");
      }

      entries.push({
        at,
        ...(typeof parsed.sha === "string" && parsed.sha ? { sha: parsed.sha } : {}),
        label: typeof parsed.label === "string" && parsed.label ? parsed.label : "unknown",
        executed,
        flaky,
        failed,
      });
    } catch {
      malformed += 1;
    }
  }

  return { entries, malformed };
}

function readHistory(path: string): { entries: HistoryEntry[]; malformed: number } {
  if (!existsSync(path)) return { entries: [], malformed: 0 };

  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    console.warn(`[flake-trend] cannot read ${path} — treating as empty (${String(error)})`);
    return { entries: [], malformed: 0 };
  }

  return parseHistoryContent(raw);
}

/**
 * Parses the committed baseline marker.
 *
 * Anything unparseable yields `null` (no baseline): a broken marker must never
 * silently widen the window, and it must never fail the gate either — the
 * history alone then decides, exactly as before this feature existed.
 */
export function parseBaselineContent(raw: string): TrendBaseline | null {
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) return null;

    const at = parsed.at;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return null;

    return {
      at,
      ...(typeof parsed.sha === "string" && parsed.sha ? { sha: parsed.sha } : {}),
      ...(typeof parsed.reason === "string" && parsed.reason ? { reason: parsed.reason } : {}),
    };
  } catch {
    return null;
  }
}

function readBaseline(path: string, warn: (line: string) => void): TrendBaseline | null {
  if (!existsSync(path)) return null;

  try {
    const baseline = parseBaselineContent(readFileSync(path, "utf8"));
    if (!baseline) {
      warn(`[flake-trend] ignoring unparseable baseline ${path}`);
      return null;
    }
    if (!baseline.sha) {
      warn(`[flake-trend] baseline ${path} has no sha — it cannot be tied to a tree`);
    } else if (!/^[0-9a-f]{7,40}$/i.test(baseline.sha)) {
      warn(`[flake-trend] baseline ${path} sha "${baseline.sha}" is not a commit sha`);
    }
    if (!baseline.reason) {
      warn(`[flake-trend] baseline ${path} has no reason — a reset without one is not reviewable`);
    }
    return baseline;
  } catch (error) {
    warn(`[flake-trend] cannot read baseline ${path} (${String(error)})`);
    return null;
  }
}

/** Drops every entry recorded before the baseline; nothing older counts. */
export function applyBaseline(
  entries: readonly HistoryEntry[],
  baseline: TrendBaseline,
): HistoryEntry[] {
  const since = Date.parse(baseline.at);
  return entries.filter((entry) => Date.parse(entry.at) >= since);
}

function appendEntry(path: string, entry: HistoryEntry): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
}

function rate(flaky: number, executed: number): number {
  return executed > 0 ? (flaky / executed) * 100 : 0;
}

/** Runs inside the rolling window, oldest first. */
export function entriesInWindow(
  entries: readonly HistoryEntry[],
  nowMs: number,
  windowDays: number,
): HistoryEntry[] {
  const cutoff = nowMs - windowDays * DAY_MS;
  return entries
    .filter((entry) => Date.parse(entry.at) >= cutoff)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function summariseWindow(entries: readonly HistoryEntry[]): WindowStats {
  const executed = entries.reduce((sum, entry) => sum + entry.executed, 0);
  const flaky = entries.reduce((sum, entry) => sum + entry.flaky, 0);
  const failed = entries.reduce((sum, entry) => sum + entry.failed, 0);
  return { runs: entries.length, executed, flaky, failed, rate: rate(flaky, executed) };
}

/** Gate decision: a value exactly at budget passes, above it fails. */
export function evaluateTrend(
  window: WindowStats,
  budget: TrendBudget,
  options: { requireRuns?: boolean; noDataReason?: string; missingReport?: boolean } = {},
): TrendVerdict {
  const reasons: string[] = [];
  // A gate that saw nothing must not report green: that is the shape a moved or
  // misspelled baseline would take, and "no data" is not a clean window.
  if (options.requireRuns && window.runs === 0) {
    reasons.push(
      options.noDataReason ?? "no runs inside the window — a gate without data is not a pass",
    );
  } else if (options.requireRuns && options.missingReport) {
    // Existing history must not mask a probe that produced no fresh report:
    // `--allow-missing` may quiet an append, never the gate itself.
    reasons.push("report missing for this run — a gate without a fresh report is not a pass");
  }
  if (window.flaky > budget.maxFlaky) {
    reasons.push(`flaky ${window.flaky} > budget ${budget.maxFlaky}`);
  }
  if (window.rate > budget.maxRate) {
    reasons.push(`flake rate ${formatRate(window.rate)} > budget ${budget.maxRate}%`);
  }
  return { ok: reasons.length === 0, reasons };
}

function formatRate(value: number): string {
  return `${value.toFixed(2)}%`;
}

/** Keep a label from breaking the Markdown table. */
function mdCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function shortSha(entry: HistoryEntry): string {
  return entry.sha ? entry.sha.slice(0, 9) : "—";
}

function printTable(
  entries: HistoryEntry[],
  window: WindowStats,
  log: (line: string) => void,
): void {
  const omitted = Math.max(0, entries.length - MAX_TABLE_ROWS);
  const shown = omitted > 0 ? entries.slice(-MAX_TABLE_ROWS) : entries;

  const header = ["At", "Sha", "Label", "Executed", "Failed", "Flaky", "Rate"];
  const rows = shown.map((entry) => [
    entry.at,
    shortSha(entry),
    entry.label,
    String(entry.executed),
    String(entry.failed),
    String(entry.flaky),
    formatRate(rate(entry.flaky, entry.executed)),
  ]);
  rows.push([
    "TOTAL",
    "—",
    `${window.runs} run${window.runs === 1 ? "" : "s"}`,
    String(window.executed),
    String(window.failed),
    String(window.flaky),
    formatRate(window.rate),
  ]);

  const all = [header, ...rows];
  const widths = header.map((_, column) =>
    Math.max(...all.map((row) => (row[column] ?? "").length)),
  );

  if (omitted > 0) log(`   … ${omitted} earlier run(s) omitted\n`);
  for (const row of all) {
    log(
      row
        .map((cell, column) =>
          column <= 2 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]),
        )
        .join("  "),
    );
  }
}

function markdownTable(entries: HistoryEntry[], window: WindowStats, windowDays: number): string {
  const omitted = Math.max(0, entries.length - MAX_TABLE_ROWS);
  const shown = omitted > 0 ? entries.slice(-MAX_TABLE_ROWS) : entries;
  const lines = [
    `| At | Sha | Label | Executed | Failed | Flaky | Rate |`,
    `|---|---|---|---:|---:|---:|---:|`,
    ...(omitted > 0 ? [`| … | | *${omitted} earlier run(s) omitted* | | | | |`] : []),
    ...shown.map(
      (entry) =>
        `| ${mdCell(entry.at)} | ${mdCell(shortSha(entry))} | ${mdCell(entry.label)} | ${entry.executed} | ${entry.failed} | ${entry.flaky} | ${formatRate(rate(entry.flaky, entry.executed))} |`,
    ),
    `| **Total** | | **${window.runs} run${window.runs === 1 ? "" : "s"} / ${windowDays}d** | **${window.executed}** | **${window.failed}** | **${window.flaky}** | **${formatRate(window.rate)}** |`,
  ];
  return lines.join("\n");
}

function writeSummary(
  markdown: string,
  env: NodeJS.ProcessEnv,
  warn: (line: string) => void,
): void {
  const target = env.GITHUB_STEP_SUMMARY;
  if (target) {
    try {
      appendFileSync(target, markdown, "utf8");
    } catch (error) {
      warn(`[flake-trend] cannot write GITHUB_STEP_SUMMARY (${String(error)})`);
    }
  }
}

/** Console surface `main` writes to; the tests pass a recorder instead. */
export interface TrendIo {
  log: (line: string) => void;
  error: (line: string) => void;
  warn: (line: string) => void;
}

/**
 * Entry point. Exported so the CLI contract (flags, exit codes, table shape,
 * summary body) can be tested in-process — spawning a child from the vitest
 * worker returns no captured output, so the process boundary is not testable
 * here.
 */
export function main(
  argv: readonly string[] = process.argv,
  io: TrendIo = console,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const reportArg = arg(argv, "append", "");
  const historyPath = resolve(arg(argv, "history", DEFAULT_HISTORY));
  const baselinePath = resolve(arg(argv, "baseline", DEFAULT_BASELINE));
  const windowDays = Math.max(0, numberArg(argv, "window-days", 7));
  const maxRate = numberArg(argv, "max-rate", 1);
  const maxFlaky = numberArg(argv, "max-flaky", 0);
  const gate = hasFlag(argv, "check");
  const allowMissing = hasFlag(argv, "allow-missing");
  const sha = arg(argv, "sha", env.GITHUB_SHA ?? "").trim();
  const label = arg(argv, "label", env.FLAKE_LABEL || env.GITHUB_JOB || "local").trim() || "local";
  let reportSkipped = false;

  if (reportArg) {
    const reportPath = resolve(reportArg);
    if (!existsSync(reportPath)) {
      if (!allowMissing) {
        io.error(`[flake-trend] report not found: ${reportPath}`);
        return 1;
      }
      reportSkipped = true;
      io.warn(`[flake-trend] no report at ${reportPath} — not appending`);
    } else {
      let totals: Totals | null = null;
      try {
        totals = readReport(reportPath);
      } catch (error) {
        if (!allowMissing) {
          io.error(`[flake-trend] cannot parse ${reportPath}: ${String(error)}`);
          return 1;
        }
        reportSkipped = true;
        io.warn(`[flake-trend] cannot parse ${reportPath} — not appending`);
      }

      if (totals) {
        const executed = totals.passed + totals.failed + totals.flaky;
        if (executed === 0) {
          io.error(`[flake-trend] report has zero executed tests: ${reportPath}`);
          return 1;
        }
        const entry: HistoryEntry = {
          // Standalone script: `@utils/date` pulls `$app/state`, which does not
          // resolve under plain `bun` — keep the history self-contained.
          at: new Date().toISOString(),
          ...(sha ? { sha } : {}),
          label,
          executed,
          flaky: totals.flaky,
          failed: totals.failed,
        };
        appendEntry(historyPath, entry);
        io.log(
          `[flake-trend] appended ${label}: ${entry.flaky} flaky / ${entry.executed} executed (${formatRate(rate(entry.flaky, entry.executed))})`,
        );
      }
    }
  }

  const { entries, malformed } = readHistory(historyPath);
  if (malformed > 0) {
    io.warn(`[flake-trend] ignored ${malformed} corrupt line(s) in ${historyPath}`);
  }

  // A baseline only ever shortens the window: entries recorded before it belong
  // to a tree that no longer exists in the working set.
  const baseline = hasFlag(argv, "no-baseline") ? null : readBaseline(baselinePath, io.warn);
  const eligible = baseline ? applyBaseline(entries, baseline) : entries;

  const windowed = entriesInWindow(eligible, Date.now(), windowDays);
  // Report how much of the *window* the marker removed, not how many old lines
  // happen to sit in the cache.
  const excluded = baseline
    ? entriesInWindow(entries, Date.now(), windowDays).length - windowed.length
    : 0;

  const window = summariseWindow(windowed);
  const verdict = evaluateTrend(
    window,
    { maxFlaky, maxRate },
    {
      requireRuns: gate,
      missingReport: reportSkipped,
      ...(reportSkipped
        ? { noDataReason: "no report and no history — the probe produced no measurement" }
        : {}),
    },
  );
  const reasons = verdict.reasons;

  const icon = verdict.ok ? "✅" : "❌";
  io.log(
    `\n${icon} Flake trend — ${windowDays}-day window · ${window.runs} run${window.runs === 1 ? "" : "s"} · ` +
      `${window.executed} executed · ${window.flaky} flaky · ${window.failed} failed · ${formatRate(window.rate)}`,
  );
  io.log(`   Budget: ≤${maxFlaky} flaky · ≤${maxRate}% (${gate ? "gating" : "report only"})\n`);
  if (baseline) {
    const origin = `${baseline.at}${baseline.sha ? ` @ ${baseline.sha.slice(0, 9)}` : ""}`;
    io.log(
      `   Baseline: ${origin}${baseline.reason ? ` — ${baseline.reason}` : ""}` +
        ` (${excluded} earlier run${excluded === 1 ? "" : "s"} excluded)\n`,
    );
  }

  if (windowed.length > 0) {
    printTable(windowed, window, io.log);
  } else {
    io.log("   (no runs inside the window)");
  }
  io.log("");

  const body =
    `## ${icon} Flake trend (${windowDays}-day rolling)\n\n` +
    (windowed.length > 0
      ? `${markdownTable(windowed, window, windowDays)}\n\n`
      : "_No runs inside the window._\n\n") +
    (baseline
      ? `**Baseline:** ${baseline.at}${baseline.sha ? ` @ \`${baseline.sha.slice(0, 9)}\`` : ""}` +
        `${baseline.reason ? ` — ${baseline.reason}` : ""} · ${excluded} earlier run(s) excluded\n\n`
      : "") +
    `**Budget:** ≤${maxFlaky} flaky · ≤${maxRate}% over ${windowDays} days — ` +
    (reasons.length > 0 ? `exceeded: ${reasons.join("; ")}` : "within budget") +
    `\n`;
  writeSummary(body, env, io.warn);

  if (!gate) return 0;

  if (reasons.length > 0) {
    io.error(`[flake-trend] budget exceeded — ${reasons.join("; ")}`);
    io.log(`::error title=Flake trend::${reasons.join("; ")}`);
    return 1;
  }

  io.log(`[flake-trend] within budget (${window.flaky} flaky, ${formatRate(window.rate)})`);
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
