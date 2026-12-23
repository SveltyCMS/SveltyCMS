/**
 * @file tests/unit/scripts/check-flake-budget.test.ts
 * @description Pins the flake-budget arithmetic and CLI contract.
 *
 * The budget has two caps: an absolute retry count and a retry rate. The rate is
 * only meaningful once the shard is large enough that the rate budget allows at
 * least as many retries as the absolute budget — otherwise a 25-test shard fails
 * on a single retry (1/25 = 4 % > 3 %) even though `--max-flaky=2` permits it.
 * That false positive reded multiple CI runs (40081783303, 40079196911,
 * 40075323360, 40036613206).
 *
 * The CLI is fail-closed: a missing report fails unless `--allow-missing` is
 * passed explicitly (manual/pre-push only; CI never passes it), a report with
 * zero executed tests fails, and skipped tests are capped by `--max-skipped`.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_SKIPPED,
  evaluate,
  main,
  type Budget,
  type FlakeIo,
  type Totals,
} from "../../../scripts/check/check-flake-budget";

const budget: Budget = {
  maxFlaky: 2,
  maxFlakeRate: 3,
  maxSkipped: DEFAULT_MAX_SKIPPED,
};

function totals(overrides: Partial<Totals> = {}): Totals {
  return { passed: 0, failed: 0, flaky: 0, skipped: 0, ...overrides };
}

interface Capture extends FlakeIo {
  logged: string[];
  errored: string[];
}

function capture(): Capture {
  const logged: string[] = [];
  const errored: string[] = [];
  return {
    logged,
    errored,
    log: (line) => logged.push(line),
    error: (line) => errored.push(line),
  };
}

function workdir(): string {
  return mkdtempSync(join(tmpdir(), "flake-budget-"));
}

function writeReport(dir: string, value: unknown): string {
  const path = join(dir, "playwright-results.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  return path;
}

describe("flake budget", () => {
  it("allows a single retry in a small shard when maxFlaky permits it", () => {
    const result = evaluate(totals({ passed: 24, flaky: 1 }), budget);

    expect(result.ok).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it("allows two retries only while the rate stays within budget", () => {
    // The parser folds flaky into `passed`, so executed = 67 here: 2/67 = 2.99 %.
    expect(evaluate(totals({ passed: 67, flaky: 2 }), budget).ok).toBe(true);
    // 2/66 = 3.03 % — two retries in a small shard are a real signal.
    expect(evaluate(totals({ passed: 66, flaky: 2 }), budget).ok).toBe(false);
  });

  it("fails on the absolute cap even when the rate is small", () => {
    const result = evaluate(totals({ passed: 197, flaky: 3 }), budget);

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("flaky 3 > budget 2");
  });

  it("fails on the rate once the shard is large and the rate is exceeded", () => {
    const result = evaluate(totals({ passed: 96, flaky: 4 }), {
      maxFlaky: 5,
      maxFlakeRate: 3,
      maxSkipped: DEFAULT_MAX_SKIPPED,
    });

    expect(result.ok).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("flake rate"))).toBe(true);
  });

  it("fails any retry when the budget is zero (local pre-push)", () => {
    const result = evaluate(totals({ passed: 25, flaky: 1 }), {
      maxFlaky: 0,
      maxFlakeRate: 3,
      maxSkipped: DEFAULT_MAX_SKIPPED,
    });

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("flaky 1 > budget 0");
  });

  it("fails an empty report (zero executed tests)", () => {
    const result = evaluate(totals(), budget);

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("no tests executed — an empty report is not a pass");
  });

  it("fails a report where every test was skipped (zero executed)", () => {
    const result = evaluate(totals({ skipped: 3 }), budget);

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("no tests executed — an empty report is not a pass");
  });

  it("fails when skipped exceeds the budget", () => {
    const result = evaluate(totals({ passed: 20, skipped: 11 }), {
      maxFlaky: 2,
      maxFlakeRate: 3,
      maxSkipped: 10,
    });

    expect(result.ok).toBe(false);
    expect(result.reasons).toContain("skipped 11 > budget 10");
  });

  it("passes a run within the skipped budget", () => {
    const result = evaluate(totals({ passed: 20, skipped: 10 }), budget);

    expect(result.ok).toBe(true);
    expect(result.reasons).toEqual([]);
  });
});

describe("flake budget CLI", () => {
  it("fails when the report is missing by default", () => {
    const dir = workdir();
    const io = capture();

    const code = main([`--json=${join(dir, "missing.json")}`], io, {});

    expect(code).toBe(1);
    expect(io.errored.join("\n")).toContain("report not found");
  });

  it("skips a missing report only when --allow-missing is passed explicitly", () => {
    const dir = workdir();
    const io = capture();

    const code = main([`--json=${join(dir, "missing.json")}`, "--allow-missing"], io, {});

    expect(code).toBe(0);
    expect(io.logged.join("\n")).toContain("skipped (--allow-missing)");
  });

  it("fails when the summary directory is missing by default", () => {
    const dir = workdir();
    const io = capture();

    expect(main([`--summary-dir=${join(dir, "missing-dir")}`], io, {})).toBe(1);
    expect(io.errored.join("\n")).toContain("report directory not found");
  });

  it("fails an empty report with zero executed tests", () => {
    const dir = workdir();
    const io = capture();
    const report = writeReport(dir, {
      stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
    });

    const code = main([`--json=${report}`], io, {});

    expect(code).toBe(1);
    expect(io.errored.join("\n")).toContain("no tests executed");
  });

  it("fails a malformed report instead of crashing", () => {
    const dir = workdir();
    const io = capture();
    const report = writeReport(dir, "{not json");

    const code = main([`--json=${report}`], io, {});

    expect(code).toBe(1);
    expect(io.errored.join("\n")).toContain("cannot parse");
  });

  it("fails when skipped exceeds --max-skipped", () => {
    const dir = workdir();
    const io = capture();
    const report = writeReport(dir, {
      stats: { expected: 20, unexpected: 0, flaky: 0, skipped: 4 },
    });

    const code = main([`--json=${report}`, "--max-skipped=2"], io, {});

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

    const code = main(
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
