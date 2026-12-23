/**
 * @file tests/unit/scripts/check-flake-trend.test.ts
 * @description Pins the rolling flake-trend gate and the single-run flake-budget
 * gate, including both in-process CLI contracts.
 *
 * The trend gate exists so one retry in a 29-test shard is absorbed by the
 * window while a recurring flake still fails; the budget has two caps (absolute
 * retry count and retry rate). These fixtures cover the parsing rules (stats
 * and suite walk), the window boundary, the strict "above budget fails"
 * comparison — a rate exactly at budget must pass — plus what the CI job
 * actually invokes: flag parsing, `--baseline` / `--no-baseline`, the exit codes
 * of `--check`, the fail-closed empty window, the `--allow-missing` interaction,
 * `--max-skipped`, the table shape and the `GITHUB_STEP_SUMMARY` body.
 *
 * The CLI run happens in-process (`main(argv, io, env)`) because a child spawned
 * from the vitest worker returns no captured output — the process boundary
 * itself is covered by the CI job that runs this script for real.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_SKIPPED,
  evaluate as evaluateFlakeBudget,
  main as runFlakeBudgetCli,
  type Budget,
  type Totals,
} from "../../../scripts/check/check-flake-budget";
import {
  applyBaseline,
  entriesInWindow,
  evaluateTrend,
  main,
  parseBaselineContent,
  parseHistoryContent,
  parsePlaywrightReport,
  summariseWindow,
  type HistoryEntry,
  type TrendBaseline,
  type TrendIo,
  type WindowStats,
} from "../../../scripts/check/check-flake-trend";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
} from "./scripts-policy-test-fixtures";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-11-13T00:00:00.000Z");

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    at: new Date(NOW).toISOString(),
    label: "E2E — shard 1",
    executed: 25,
    flaky: 0,
    failed: 0,
    ...overrides,
  };
}

function windowStats(overrides: Partial<WindowStats> = {}): WindowStats {
  return { runs: 1, executed: 100, failed: 0, flaky: 0, rate: 0, ...overrides };
}

describe("parsePlaywrightReport", () => {
  it("reads Playwright stats when present", () => {
    const raw = JSON.stringify({
      stats: { expected: 10, unexpected: 1, flaky: 2, skipped: 3 },
      suites: [{ specs: [{ tests: [{ results: [{ status: "failed" }] }] }] }],
    });

    expect(parsePlaywrightReport(raw)).toEqual({
      passed: 10,
      failed: 1,
      flaky: 2,
      skipped: 3,
    });
  });

  it("tolerates a UTF-8 BOM", () => {
    const raw = `\uFEFF${JSON.stringify({ stats: { expected: 4 } })}`;

    expect(parsePlaywrightReport(raw)).toEqual({ passed: 4, failed: 0, flaky: 0, skipped: 0 });
  });

  it("walks suites when stats is absent", () => {
    const raw = JSON.stringify({
      suites: [
        {
          specs: [
            // retried pass → flaky
            { tests: [{ results: [{ status: "failed" }, { status: "passed" }] }] },
            { tests: [{ results: [{ status: "passed" }] }] },
            { tests: [{ results: [{ status: "failed" }] }] },
            { tests: [{ status: "skipped", results: [] }] },
          ],
        },
        {
          suites: [
            {
              specs: [
                // timeout then pass → flaky
                { tests: [{ results: [{ status: "timedOut" }, { status: "passed" }] }] },
              ],
            },
          ],
        },
      ],
    });

    expect(parsePlaywrightReport(raw)).toEqual({
      passed: 1,
      failed: 1,
      flaky: 2,
      skipped: 1,
    });
  });

  it("treats a non-object report as empty", () => {
    expect(parsePlaywrightReport("[]")).toEqual({
      passed: 0,
      failed: 0,
      flaky: 0,
      skipped: 0,
    });
  });
});

describe("parseHistoryContent", () => {
  it("keeps valid lines and counts corrupt ones", () => {
    const raw = [
      JSON.stringify(entry({ label: "first" })),
      "",
      "not json",
      JSON.stringify({ at: "not-a-date", executed: 1, flaky: 0, failed: 0 }),
      JSON.stringify({ at: "2026-11-12T00:00:00.000Z", executed: "25", flaky: 0, failed: 0 }),
      JSON.stringify({
        at: "2026-11-12T01:00:00.000Z",
        executed: 25,
        flaky: 1,
        failed: 0,
      }),
    ].join("\n");

    const { entries, malformed } = parseHistoryContent(raw);

    expect(malformed).toBe(3);
    expect(entries).toHaveLength(2);
    expect(entries[1]).toEqual({
      at: "2026-11-12T01:00:00.000Z",
      label: "unknown",
      executed: 25,
      flaky: 1,
      failed: 0,
    });
  });

  it("strips a leading BOM before parsing the first line", () => {
    const raw = `\uFEFF${JSON.stringify(entry())}`;

    expect(parseHistoryContent(raw).malformed).toBe(0);
  });

  it("returns nothing for an empty file", () => {
    expect(parseHistoryContent("")).toEqual({ entries: [], malformed: 0 });
  });

  it("keeps the sha of a run when the line carries one", () => {
    const raw = JSON.stringify({ ...entry(), sha: "579ce8b07e61318a9933ac53faa2c0bb77bd50b3" });

    expect(parseHistoryContent(raw).entries[0]?.sha).toBe(
      "579ce8b07e61318a9933ac53faa2c0bb77bd50b3",
    );
  });

  it("omits the sha for legacy lines instead of inventing one", () => {
    const raw = JSON.stringify({
      at: "2026-11-12T01:00:00.000Z",
      executed: 25,
      flaky: 0,
      failed: 0,
    });

    expect(parseHistoryContent(raw).entries[0]).not.toHaveProperty("sha");
  });
});

describe("parseBaselineContent", () => {
  it("reads at, sha and reason", () => {
    const raw = JSON.stringify({
      at: "2026-11-24T06:00:00.000Z",
      sha: "579ce8b07e61318a9933ac53faa2c0bb77bd50b3",
      reason: "post-fix baseline",
    });

    expect(parseBaselineContent(raw)).toEqual({
      at: "2026-11-24T06:00:00.000Z",
      sha: "579ce8b07e61318a9933ac53faa2c0bb77bd50b3",
      reason: "post-fix baseline",
    });
  });

  it("needs only a valid timestamp", () => {
    expect(parseBaselineContent(JSON.stringify({ at: "2026-11-24T06:00:00.000Z" }))).toEqual({
      at: "2026-11-24T06:00:00.000Z",
    });
  });

  it("returns null for a missing, invalid or non-object baseline", () => {
    expect(parseBaselineContent("")).toBeNull();
    expect(parseBaselineContent("not json")).toBeNull();
    expect(parseBaselineContent("[]")).toBeNull();
    expect(parseBaselineContent(JSON.stringify({ at: "not-a-date" }))).toBeNull();
    expect(parseBaselineContent(JSON.stringify({ sha: "579ce8b" }))).toBeNull();
  });
});

describe("applyBaseline", () => {
  const baseline: TrendBaseline = { at: "2026-11-20T00:00:00.000Z" };

  it("drops entries recorded before the baseline and keeps the rest", () => {
    const before = entry({ at: "2026-11-19T23:59:59.999Z", label: "before" });
    const atBaseline = entry({ at: "2026-11-20T00:00:00.000Z", label: "at-baseline" });
    const after = entry({ at: "2026-11-21T00:00:00.000Z", label: "after" });

    expect(applyBaseline([before, atBaseline, after], baseline).map((item) => item.label)).toEqual([
      "at-baseline",
      "after",
    ]);
  });

  it("keeps an empty list empty", () => {
    expect(applyBaseline([], baseline)).toEqual([]);
  });
});

describe("entriesInWindow", () => {
  it("includes an entry exactly at the cutoff and excludes older ones", () => {
    const atCutoff = entry({ at: new Date(NOW - 7 * DAY_MS).toISOString(), label: "cutoff" });
    const tooOld = entry({ at: new Date(NOW - 7 * DAY_MS - 1).toISOString(), label: "old" });
    const fresh = entry({ at: new Date(NOW - DAY_MS).toISOString(), label: "fresh" });

    const windowed = entriesInWindow([fresh, tooOld, atCutoff], NOW, 7);

    expect(windowed.map((item) => item.label)).toEqual(["cutoff", "fresh"]);
  });

  it("sorts the window oldest first regardless of append order", () => {
    const third = entry({ at: new Date(NOW - DAY_MS).toISOString(), label: "third" });
    const first = entry({ at: new Date(NOW - 3 * DAY_MS).toISOString(), label: "first" });
    const second = entry({ at: new Date(NOW - 2 * DAY_MS).toISOString(), label: "second" });

    const windowed = entriesInWindow([third, first, second], NOW, 7);

    expect(windowed.map((item) => item.label)).toEqual(["first", "second", "third"]);
  });

  it("returns an empty window when every run is older", () => {
    const old = entry({ at: new Date(NOW - 30 * DAY_MS).toISOString() });

    expect(entriesInWindow([old], NOW, 7)).toEqual([]);
  });
});

describe("summariseWindow", () => {
  it("sums runs, executed, flaky and failed, and derives the rate", () => {
    const summary = summariseWindow([
      entry({ executed: 100, flaky: 1, failed: 2 }),
      entry({ executed: 100, flaky: 2, failed: 0 }),
    ]);

    expect(summary).toEqual({ runs: 2, executed: 200, failed: 2, flaky: 3, rate: 1.5 });
  });

  it("reports a zero rate for an empty window instead of NaN", () => {
    expect(summariseWindow([])).toEqual({ runs: 0, executed: 0, failed: 0, flaky: 0, rate: 0 });
  });
});

describe("evaluateTrend", () => {
  const budget = { maxFlaky: 2, maxRate: 1 };

  it("passes an empty window", () => {
    expect(evaluateTrend(windowStats(), budget)).toEqual({ ok: true, reasons: [] });
  });

  it("passes when flaky count and rate are exactly at budget", () => {
    const verdict = evaluateTrend(windowStats({ flaky: 2, rate: 1 }), budget);

    expect(verdict.ok).toBe(true);
    expect(verdict.reasons).toEqual([]);
  });

  it("fails on the absolute flaky budget", () => {
    const verdict = evaluateTrend(windowStats({ flaky: 3, rate: 0.5 }), budget);

    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toEqual(["flaky 3 > budget 2"]);
  });

  it("fails on the rolling rate and formats it to two decimals", () => {
    const verdict = evaluateTrend(windowStats({ flaky: 2, rate: 1.234 }), budget);

    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toEqual(["flake rate 1.23% > budget 1%"]);
  });

  it("reports both reasons when both budgets are exceeded", () => {
    const verdict = evaluateTrend(windowStats({ flaky: 4, rate: 4 }), budget);

    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toEqual(["flaky 4 > budget 2", "flake rate 4.00% > budget 1%"]);
  });

  it("fails any flake when the budget is zero", () => {
    const verdict = evaluateTrend(windowStats({ flaky: 1, rate: 0.33 }), {
      maxFlaky: 0,
      maxRate: 100,
    });

    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toEqual(["flaky 1 > budget 0"]);
  });

  it("fails a gated window that measured nothing", () => {
    const verdict = evaluateTrend(windowStats({ runs: 0, executed: 0 }), budget, {
      requireRuns: true,
    });

    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toEqual([
      "no runs inside the window — a gate without data is not a pass",
    ]);
  });

  it("keeps an empty window green in report-only mode", () => {
    expect(evaluateTrend(windowStats({ runs: 0, executed: 0 }), budget).ok).toBe(true);
  });

  it("lets the caller name the missing data", () => {
    const verdict = evaluateTrend(windowStats({ runs: 0, executed: 0 }), budget, {
      requireRuns: true,
      noDataReason: "no report and no history — the probe produced no measurement",
    });

    expect(verdict.reasons).toEqual([
      "no report and no history — the probe produced no measurement",
    ]);
  });

  it("fails a gated window when the fresh report is missing even with history", () => {
    const verdict = evaluateTrend(windowStats({ runs: 1, executed: 270 }), budget, {
      requireRuns: true,
      missingReport: true,
    });

    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toEqual([
      "report missing for this run — a gate without a fresh report is not a pass",
    ]);
  });
});

interface Capture extends TrendIo {
  logged: string[];
  errored: string[];
  warned: string[];
}

function capture(): Capture {
  const logged: string[] = [];
  const errored: string[] = [];
  const warned: string[] = [];

  return {
    logged,
    errored,
    warned,
    log: (line) => logged.push(line),
    error: (line) => errored.push(line),
    warn: (line) => warned.push(line),
  };
}

function output(io: Capture): string {
  return [...io.logged, ...io.errored, ...io.warned].join("\n");
}

function workdir(): string {
  return createPolicyTempWorkspace("flake-trend-cli-");
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

function writeHistory(dir: string, lines: HistoryEntry[]): string {
  const path = join(dir, ".flake-history.jsonl");
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return path;
}

function writeBaseline(dir: string, baseline: unknown): string {
  const path = join(dir, ".flake-baseline.json");
  writeFileSync(path, typeof baseline === "string" ? baseline : JSON.stringify(baseline), "utf8");
  return path;
}

/** Five flakes over five nightly runs — the shape the real window had. */
function flakyHistory(): HistoryEntry[] {
  // Ages stay well inside the 7-day window: an entry at exactly `now - 7 days`
  // flips in and out with the clock, which made this fixture pass locally and
  // fail in CI by one run.
  return [6, 5, 4, 3, 2].map((age) => ({
    at: daysAgo(age),
    label: "nightly probe",
    executed: 270,
    flaky: 1,
    failed: 6,
  }));
}

/** The same window plus one clean probe twelve hours ago. */
function flakyHistoryPlusClean(): HistoryEntry[] {
  return [
    ...flakyHistory(),
    { at: daysAgo(0.5), label: "nightly probe", executed: 330, flaky: 0, failed: 0 },
  ];
}

const BUDGET = ["--window-days=7", "--max-rate=1", "--max-flaky=2"];

afterEach(() => {
  cleanupPolicyTempWorkspaces();
});

describe("check-flake-trend CLI", () => {
  it("fails the gate on the rolling count and names the budget", () => {
    const dir = workdir();
    const history = writeHistory(dir, flakyHistory());
    const io = capture();

    const code = main(["--check", ...BUDGET, `--history=${history}`, "--no-baseline"], io, {});

    expect(code).toBe(1);
    expect(output(io)).toContain("flaky 5 > budget 2");
    expect(output(io)).toContain("::error title=Flake trend::");
  });

  it("passes with a baseline that starts after those runs", () => {
    const dir = workdir();
    const history = writeHistory(dir, flakyHistoryPlusClean());
    const baseline = writeBaseline(dir, {
      at: daysAgo(1),
      sha: "579ce8b07e61318a9933ac53faa2c0bb77bd50b3",
      reason: "test baseline",
    });
    const io = capture();

    const code = main(
      ["--check", ...BUDGET, `--history=${history}`, `--baseline=${baseline}`],
      io,
      {},
    );

    expect(code).toBe(0);
    expect(output(io)).toContain("Baseline:");
    expect(output(io)).toContain("within budget");
  });

  it("keeps the runs the baseline leaves inside the window", () => {
    const dir = workdir();
    const history = writeHistory(dir, flakyHistoryPlusClean());
    const baseline = writeBaseline(dir, { at: daysAgo(1), reason: "after the fix wave" });
    const io = capture();

    main(["--check", ...BUDGET, `--history=${history}`, `--baseline=${baseline}`], io, {});

    // one run kept, 330 executed, zero flakes: the window is not empty
    expect(output(io)).toContain("1 run · 330 executed · 0 flaky");
    // the five nightly runs inside the window were removed by the marker
    expect(output(io)).toContain("5 earlier runs excluded");
  });

  it("fails closed when a gated window holds no run", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);
    const io = capture();

    expect(main(["--check", ...BUDGET, `--history=${history}`], io, {})).toBe(1);
    expect(output(io)).toContain("a gate without data is not a pass");
  });

  it("stays green in report-only mode on an empty window", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);

    expect(main([...BUDGET, `--history=${history}`], capture(), {})).toBe(0);
  });

  it("names a missing report instead of claiming an empty window", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);
    const io = capture();

    const code = main(
      [
        "--check",
        "--allow-missing",
        `--append=${join(dir, "no-report.json")}`,
        ...BUDGET,
        `--history=${history}`,
      ],
      io,
      {},
    );

    expect(code).toBe(1);
    expect(output(io)).toContain("no report and no history");
  });

  it("fails a missing append report by default", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);
    const io = capture();

    const code = main(
      [`--append=${join(dir, "no-report.json")}`, ...BUDGET, `--history=${history}`],
      io,
      {},
    );

    expect(code).toBe(1);
    expect(output(io)).toContain("report not found");
  });

  it("fails an append report with zero executed tests", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);
    const report = join(dir, "playwright-results.json");
    writeFileSync(
      report,
      JSON.stringify({ stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 12 } }),
      "utf8",
    );
    const io = capture();

    const code = main([`--append=${report}`, ...BUDGET, `--history=${history}`], io, {});

    expect(code).toBe(1);
    expect(output(io)).toContain("zero executed tests");
  });

  it("fails a gated run when --allow-missing hides a missing report despite history", () => {
    const dir = workdir();
    const history = writeHistory(dir, [
      { at: daysAgo(1), label: "nightly probe", executed: 270, flaky: 0, failed: 0 },
    ]);
    const io = capture();

    const code = main(
      [
        "--check",
        "--allow-missing",
        `--append=${join(dir, "no-report.json")}`,
        ...BUDGET,
        `--history=${history}`,
      ],
      io,
      {},
    );

    expect(code).toBe(1);
    expect(output(io)).toContain("report missing for this run");
  });

  it("falls back to the full history when the baseline is corrupt", () => {
    const dir = workdir();
    const history = writeHistory(dir, flakyHistory());
    const baseline = writeBaseline(dir, "not json");
    const io = capture();

    expect(
      main(["--check", ...BUDGET, `--history=${history}`, `--baseline=${baseline}`], io, {}),
    ).toBe(1);
    expect(output(io)).toContain("ignoring unparseable baseline");
    expect(output(io)).toContain("flaky 5 > budget 2");
  });

  it("warns when the baseline carries no sha or reason", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);
    const baseline = writeBaseline(dir, { at: daysAgo(1) });
    const io = capture();

    main(["--check", ...BUDGET, `--history=${history}`, `--baseline=${baseline}`], io, {});

    expect(output(io)).toContain("has no sha");
    expect(output(io)).toContain("has no reason");
  });

  it("writes the sha into the history line and into the summary table", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);
    const report = join(dir, "playwright-results.json");
    const summary = join(dir, "summary.md");
    writeFileSync(
      report,
      JSON.stringify({ stats: { expected: 330, unexpected: 0, flaky: 0, skipped: 39 } }),
      "utf8",
    );
    const io = capture();

    const code = main(
      [
        `--append=${report}`,
        "--label=nightly probe",
        "--sha=579ce8b07e61318a9933ac53faa2c0bb77bd50b3",
        ...BUDGET,
        `--history=${history}`,
      ],
      io,
      { GITHUB_STEP_SUMMARY: summary },
    );

    expect(code).toBe(0);
    expect(output(io)).toContain("579ce8b07");
    expect(JSON.parse(readFileSync(history, "utf8").trim())).toMatchObject({
      sha: "579ce8b07e61318a9933ac53faa2c0bb77bd50b3",
      executed: 330,
      flaky: 0,
    });
    expect(readFileSync(summary, "utf8")).toContain("| Sha |");
  });

  it("escapes a non-hex sha so the Markdown row keeps seven columns", () => {
    const dir = workdir();
    const history = writeHistory(dir, []);
    const report = join(dir, "playwright-results.json");
    const summary = join(dir, "summary.md");
    writeFileSync(report, JSON.stringify({ stats: { expected: 4, unexpected: 0 } }), "utf8");

    main(
      [`--append=${report}`, "--label=lab|el", "--sha=a|b0", ...BUDGET, `--history=${history}`],
      capture(),
      {},
    );
    main([...BUDGET, `--history=${history}`], capture(), { GITHUB_STEP_SUMMARY: summary });

    const body = readFileSync(summary, "utf8");
    const lines = body.split("\n");
    const header = lines.find((line) => line.startsWith("| At"));
    const row = lines.find((line) => line.startsWith("| 2"));

    // an escaped pipe must not become a column: strip the escapes, then count
    const columns = (line: string | undefined): number =>
      (line ?? "").replaceAll("\\|", "").split("|").length;

    expect(columns(row)).toBe(columns(header));
    expect(columns(header)).toBe(9); // 7 cells + 2 edge pipes
    expect(body).toContain("a\\|b0");
  });
});

// ── Single-run flake budget ────────────────────────────────────────────────

const FLAKE_BUDGET: Budget = {
  maxFlaky: 2,
  maxFlakeRate: 3,
  maxSkipped: DEFAULT_MAX_SKIPPED,
};

function budgetTotals(overrides: Partial<Totals> = {}): Totals {
  return { passed: 0, failed: 0, flaky: 0, skipped: 0, ...overrides };
}

function writeReport(dir: string, value: unknown): string {
  const path = join(dir, "playwright-results.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  return path;
}

describe("flake budget", () => {
  it("allows a single retry in a small shard when maxFlaky permits it", () => {
    const result = evaluateFlakeBudget(budgetTotals({ passed: 24, flaky: 1 }), FLAKE_BUDGET);

    expect(result.ok).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it("allows two retries only while the rate stays within budget", () => {
    // The parser folds flaky into `passed`, so executed = 67 here: 2/67 = 2.99 %.
    expect(evaluateFlakeBudget(budgetTotals({ passed: 67, flaky: 2 }), FLAKE_BUDGET).ok).toBe(true);
    // 2/66 = 3.03 % — two retries in a small shard are a real signal.
    expect(evaluateFlakeBudget(budgetTotals({ passed: 66, flaky: 2 }), FLAKE_BUDGET).ok).toBe(
      false,
    );
  });

  it("fails on the absolute cap even when the rate is small", () => {
    const result = evaluateFlakeBudget(budgetTotals({ passed: 197, flaky: 3 }), FLAKE_BUDGET);

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("flaky 3 > budget 2");
  });

  it("fails on the rate once the shard is large and the rate is exceeded", () => {
    const result = evaluateFlakeBudget(budgetTotals({ passed: 96, flaky: 4 }), {
      maxFlaky: 5,
      maxFlakeRate: 3,
      maxSkipped: DEFAULT_MAX_SKIPPED,
    });

    expect(result.ok).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("flake rate"))).toBe(true);
  });

  it("fails any retry when the budget is zero (local pre-push)", () => {
    const result = evaluateFlakeBudget(budgetTotals({ passed: 25, flaky: 1 }), {
      maxFlaky: 0,
      maxFlakeRate: 3,
      maxSkipped: DEFAULT_MAX_SKIPPED,
    });

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("flaky 1 > budget 0");
  });

  it("fails an empty report (zero executed tests)", () => {
    const result = evaluateFlakeBudget(budgetTotals(), FLAKE_BUDGET);

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("no tests executed — an empty report is not a pass");
  });

  it("fails a report where every test was skipped (zero executed)", () => {
    const result = evaluateFlakeBudget(budgetTotals({ skipped: 3 }), FLAKE_BUDGET);

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("no tests executed — an empty report is not a pass");
  });

  it("fails when skipped exceeds the budget", () => {
    const result = evaluateFlakeBudget(budgetTotals({ passed: 20, skipped: 11 }), {
      maxFlaky: 2,
      maxFlakeRate: 3,
      maxSkipped: 10,
    });

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("skipped 11 > budget 10");
  });

  it("passes a run within the skipped budget", () => {
    const result = evaluateFlakeBudget(budgetTotals({ passed: 20, skipped: 10 }), FLAKE_BUDGET);

    expect(result.ok).toBe(true);
    expect(result.reasons).toEqual([]);
  });
});

describe("flake budget CLI", () => {
  it("fails when the report is missing by default", () => {
    const dir = workdir();
    const io = capture();

    const code = runFlakeBudgetCli([`--json=${join(dir, "missing.json")}`], io, {});

    expect(code).toBe(1);
    expect(io.errored.join("\n")).toContain("report not found");
  });

  it("skips a missing report only when --allow-missing is passed explicitly", () => {
    const dir = workdir();
    const io = capture();

    const code = runFlakeBudgetCli(
      [`--json=${join(dir, "missing.json")}`, "--allow-missing"],
      io,
      {},
    );

    expect(code).toBe(0);
    expect(io.logged.join("\n")).toContain("skipped (--allow-missing)");
  });

  it("fails when the summary directory is missing by default", () => {
    const dir = workdir();
    const io = capture();

    expect(runFlakeBudgetCli([`--summary-dir=${join(dir, "missing-dir")}`], io, {})).toBe(1);
    expect(io.errored.join("\n")).toContain("report directory not found");
  });

  it("fails an empty report with zero executed tests", () => {
    const dir = workdir();
    const io = capture();
    const report = writeReport(dir, {
      stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
    });

    const code = runFlakeBudgetCli([`--json=${report}`], io, {});

    expect(code).toBe(1);
    expect(io.errored.join("\n")).toContain("no tests executed");
  });

  it("fails a malformed report instead of crashing", () => {
    const dir = workdir();
    const io = capture();
    const report = writeReport(dir, "{not json");

    const code = runFlakeBudgetCli([`--json=${report}`], io, {});

    expect(code).toBe(1);
    expect(io.errored.join("\n")).toContain("cannot parse");
  });

  it("fails when skipped exceeds --max-skipped", () => {
    const dir = workdir();
    const io = capture();
    const report = writeReport(dir, {
      stats: { expected: 20, unexpected: 0, flaky: 0, skipped: 4 },
    });

    const code = runFlakeBudgetCli([`--json=${report}`, "--max-skipped=2"], io, {});

    expect(code).toBe(1);
    expect(io.errored.join("\n")).toContain("skipped 4 > budget 2");
  });

  it("passes a within-budget report and lists skipped/executed in the summary", () => {
    const dir = workdir();
    const io = capture();
    const report = writeReport(dir, {
      stats: { expected: 40, unexpected: 0, flaky: 0, skipped: 2 },
    });
    const summary = join(dir, "summary.md");

    const code = runFlakeBudgetCli(
      [`--json=${report}`, "--max-flaky=2", "--max-flake-rate=3", "--max-skipped=5"],
      io,
      { GITHUB_STEP_SUMMARY: summary },
    );

    expect(code).toBe(0);
    const body = readFileSync(summary, "utf8");
    expect(body).toContain("| Executed | 40 |");
    expect(body).toContain("| Skipped | 2 |");
    expect(body).toContain("≤5 skipped");
    expect(io.logged.join("\n")).toContain("within budget");
  });
});
