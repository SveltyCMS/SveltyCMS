/**
 * @file tests/benchmarks/precheck-hot-path.test.ts
 * @description Quick (~5-10 s) performance pre-check for the pre-commit hook.
 * No build, no server, no Docker: an in-process SQLite adapter on a throw-away
 * temp file runs the hot persistence paths and compares them with a rolling
 * machine-local baseline.
 *
 * ### Features:
 * - Hot paths: insert, findOne by id, update, find page (limit 50)
 * - Median of 5 rounds per op, normalised by a CPU calibration loop so a busy
 *   or slower machine does not read as a code regression
 * - Rolling baseline window (last 5 samples per op, gitignored, hardware
 *   specific): the gate compares the window median against the prior window
 *   median, so a single noisy run is tolerated while a sustained slowdown fails
 * - Fails above `PRECHECK_MAX_SLOWDOWN_PCT` (default 30%) over the rolling median
 * - First run on a machine seeds the window; legacy single-snapshot files are
 *   migrated transparently on the next run
 * - Reset the window to the current run with `PRECHECK_SAVE_BASELINE=1`
 * - Never touches live config or data: temp directory only
 *
 * ### Run
 *   bun run perf:precheck
 */

import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nowISODateString } from "@utils/date";
import { createKernelHarness, type KernelHarness } from "../kernel/kernel-harness";
import type { Schema } from "@src/content/types";
import {
  evaluatePrecheck,
  median,
  parsePrecheckBaseline,
  ROLLING_WINDOW_SIZE,
  type RollingPrecheckBaseline,
} from "../../scripts/test/lib/precheck-baseline";

const PRECHECK_SCHEMA = {
  _id: "precheck_articles",
  name: "precheck_articles",
  label: "Precheck Articles",
  status: "published",
  fields: [
    { label: "Title", db_fieldName: "title", widget: { Name: "Input" }, required: true },
    { label: "Body", db_fieldName: "body", widget: { Name: "Input" } },
  ],
} as unknown as Schema;
const MAX_SLOWDOWN_PCT = Number(process.env.PRECHECK_MAX_SLOWDOWN_PCT) || 30;
const ROUNDS = 5;
const COLLECTION = "precheck_articles";
const BASELINE_PATH = path.resolve(
  process.cwd(),
  "tests/benchmarks/results/baselines/precheck-hot-path-baseline.json",
);

/** Fixed CPU workload; its duration scales every measurement on this machine. */
function calibrateMs(): number {
  const samples: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    let acc = 0;
    for (let i = 0; i < 3_000_000; i++) acc = (acc + i * 31) % 1_000_003;
    if (acc < 0) throw new Error("unreachable");
    samples.push(performance.now() - t0);
  }
  return median(samples);
}

describe("pre-commit hot-path performance pre-check", () => {
  let kernel: KernelHarness;

  beforeAll(async () => {
    kernel = await createKernelHarness({ schemas: [PRECHECK_SCHEMA], bindGlobals: true });
  }, 60_000);

  afterAll(async () => {
    await kernel?.dispose();
  });

  it("stays within the baseline budget", async () => {
    const ids: string[] = [];
    const pick = () => ids[Math.floor(Math.random() * ids.length)]!;

    const ops: Record<string, () => Promise<unknown>> = {
      create: async () => {
        const row = await kernel.createEntry<{ _id: string }>(COLLECTION, {
          title: `Precheck ${ids.length}`,
          body: "x".repeat(64),
        });
        ids.push(row._id);
      },
      findById: () => kernel.getEntry(COLLECTION, pick()),
      update: () => kernel.updateEntry(COLLECTION, pick(), { body: "updated" }),
      findPage: async () => {
        const res = (await kernel.collections.find(COLLECTION, {
          user: kernel.defaultUser,
          limit: 50,
          bypassCache: true,
          bypassRequestCache: true,
        })) as { success: boolean; message?: string };
        if (!res.success) throw new Error(`findPage failed: ${res.message}`);
      },
    };
    const iterations: Record<string, number> = {
      create: 200,
      findById: 5000,
      update: 500,
      findPage: 300,
    };
    // ≥1k warm-up on the microsecond paths: findById is ~5µs/op, so a short
    // warm-up let JIT/GC noise swing the normalised median past the 30% gate.
    const warmupIterations: Record<string, number> = {
      create: 50,
      findById: 1000,
      update: 200,
      findPage: 100,
    };

    for (const [name, run] of Object.entries(ops)) {
      for (let i = 0; i < warmupIterations[name]!; i++) await run();
    }

    const calibration = calibrateMs();
    const normalised: Record<string, number> = {};
    for (const [name, run] of Object.entries(ops)) {
      const perRound: number[] = [];
      for (let r = 0; r < ROUNDS; r++) {
        const t0 = performance.now();
        for (let i = 0; i < iterations[name]!; i++) await run();
        perRound.push((performance.now() - t0) / iterations[name]!);
      }
      normalised[name] = +(median(perRound) / calibration).toFixed(6);
      console.log(
        `precheck ${name.padEnd(9)} ${median(perRound).toFixed(4)} ms/op (norm ${normalised[name]})`,
      );
    }

    let existing: RollingPrecheckBaseline | null = null;
    try {
      if (fs.existsSync(BASELINE_PATH)) {
        existing = parsePrecheckBaseline(fs.readFileSync(BASELINE_PATH, "utf8"));
        if (!existing) console.warn("precheck: unreadable baseline, re-recording");
      }
    } catch (err) {
      console.warn("precheck: unreadable baseline, re-recording", err);
    }

    const evaluation = evaluatePrecheck(existing, normalised, {
      isoTimestamp: nowISODateString(),
      maxSlowdownPct: MAX_SLOWDOWN_PCT,
      windowSize: ROLLING_WINDOW_SIZE,
      saveBaseline: process.env.PRECHECK_SAVE_BASELINE === "1",
    });

    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(evaluation.baseline, null, 2)}\n`);

    if (evaluation.mode !== "evaluated") {
      const label = evaluation.mode === "reset" ? "reset" : "seeded";
      console.log(`precheck: rolling baseline ${label} → ${BASELINE_PATH}`);
      return;
    }

    for (const op of evaluation.evaluations) {
      const sign = op.slowdownPct >= 0 ? "+" : "";
      console.log(
        `precheck ${op.name.padEnd(9)} rolling median ${op.windowMedian.toFixed(6)} ` +
          `vs reference ${op.reference.toFixed(6)} (${sign}${op.slowdownPct.toFixed(1)}%, ` +
          `n=${op.samples}${op.recorded ? "" : ", rejected"})`,
      );
    }

    expect(
      evaluation.regressions,
      `Performance regression (> ${MAX_SLOWDOWN_PCT}% over rolling median):\n  ` +
        evaluation.regressions.join("\n  "),
    ).toEqual([]);
  }, 120_000);
});
