/**
 * @file tests/benchmarks/precheck-hot-path.test.ts
 * @description Quick (~5-10 s) performance pre-check for the pre-commit hook.
 * No build, no server, no Docker: an in-process SQLite adapter on a throw-away
 * temp file runs the hot persistence paths and compares them with a
 * machine-local baseline.
 *
 * ### Features:
 * - Hot paths: insert, findOne by id, update, find page (limit 50)
 * - Median of 3 rounds per op, normalised by a CPU calibration loop so a busy
 *   or slower machine does not read as a code regression
 * - Fails above `PRECHECK_MAX_SLOWDOWN_PCT` (default 30%) vs the baseline
 * - First run on a machine records the baseline (gitignored, hardware specific)
 * - Re-record after an intentional change with `PRECHECK_SAVE_BASELINE=1`
 * - Never touches live config or data: temp directory only
 *
 * ### Run
 *   bun run perf:precheck
 */

import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKernelHarness, type KernelHarness } from "../kernel/kernel-harness";
import type { Schema } from "@src/content/types";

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

interface PrecheckBaseline {
  recordedAt: string;
  /** Normalised cost per op (op time / calibration time). Lower is better. */
  ops: Record<string, number>;
}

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

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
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

    let baseline: PrecheckBaseline | null = null;
    try {
      if (fs.existsSync(BASELINE_PATH)) {
        baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as PrecheckBaseline;
      }
    } catch (err) {
      console.warn("precheck: unreadable baseline, re-recording", err);
    }

    if (!baseline || process.env.PRECHECK_SAVE_BASELINE === "1") {
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(
        BASELINE_PATH,
        `${JSON.stringify({ recordedAt: new Date().toISOString(), ops: normalised }, null, 2)}\n`,
      );
      console.log(`precheck: baseline recorded → ${BASELINE_PATH}`);
      return;
    }

    const regressions = Object.entries(normalised)
      .map(([name, value]) => {
        const base = baseline!.ops[name];
        return base ? { name, base, value, pct: ((value - base) / base) * 100 } : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null && r.pct > MAX_SLOWDOWN_PCT)
      .map((r) => `${r.name}: +${r.pct.toFixed(1)}% slower than baseline ${baseline!.recordedAt}`);

    expect(
      regressions,
      `Performance regression (> ${MAX_SLOWDOWN_PCT}%):\n  ${regressions.join("\n  ")}`,
    ).toEqual([]);
  }, 120_000);
});
