#!/usr/bin/env bun
/**
 * @file scripts/runs/run-policy-gates.ts
 * @description Runs the always-on 01-policy CI gates: fast-fail static phase,
 * then independent verification lanes concurrently, then the exclusive deploy
 * backdoor probe.
 *
 * Previously every gate ran serially inside one `bash -e` step (~137s of wall
 * clock on CI). The independent gates (typecheck, contract + fuzz, dependency
 * audit, security scanners, hardware tiers, tenant lint + unit) share no
 * mutable state, so they run as parallel lanes; format/lint/fast-checks stay
 * sequential first so a trivial failure fails in seconds.
 *
 * The deploy backdoor probe rebuilds `build/` without the testing harness and
 * rewrites `.svelte-kit` + compiled collections. It therefore runs alone after
 * every lane has settled — never beside typecheck (`svelte-kit sync`) or a
 * build reader.
 *
 * Features:
 * - Declarative, exported `POLICY_PLAN` (pinned by CI contract tests)
 * - Streamed fast phase; parallel lanes with buffered per-lane output groups
 * - Dependency-audit output is also written to `bun-audit.log` for the CVE summary step
 * - Fail-closed: any non-zero exit fails the gate with a non-zero status
 * - Per-lane duration summary so a future regression is visible in CI logs
 */

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const BUN = process.execPath;

export interface PolicyGate {
  id: string;
  /** Log-group label shown in CI. */
  label: string;
  /** Command exactly as the CI shell would run it. */
  command: string;
  /** Repo-relative file that receives the combined output (read by a later CI step). */
  logFile?: string;
}

export interface PolicyLane {
  id: string;
  /** Commands run in order; the first failure ends the lane. */
  gates: readonly PolicyGate[];
}

export interface PolicyPlan {
  /** Sequential, fail-fast gates run before any parallel lane starts. */
  fast: readonly PolicyGate[];
  /** Independent lanes executed concurrently. */
  parallel: readonly PolicyLane[];
  /** Exclusive lanes that must not overlap anything else (they rebuild artifacts). */
  final: readonly PolicyLane[];
}

export const POLICY_PLAN: PolicyPlan = {
  fast: [
    {
      id: "node-runtime",
      label: "Node runtime security floor",
      command: "node scripts/security/check-node-runtime.ts",
    },
    { id: "format", label: "oxfmt --check", command: "bun run format --check" },
    { id: "lint", label: "oxlint", command: "bun run lint:ci" },
    {
      id: "fast-checks",
      label: "fast checks (full rule-registry suite)",
      command: "bun run scripts/check/run-fast-checks.ts",
    },
  ],
  parallel: [
    {
      id: "typecheck",
      gates: [
        {
          id: "typecheck",
          label: "typecheck (tsc + svelte-check)",
          command: "bun run typecheck",
        },
      ],
    },
    {
      id: "contract-fuzz",
      gates: [
        {
          id: "contract",
          label: "test quality contract (route + P0 + seam assertions)",
          command: "bun run test:contract",
        },
        {
          id: "fuzz",
          label: "API payload fuzzer (WAF must-block contract)",
          command: "bun run security:fuzz",
        },
      ],
    },
    {
      id: "dependency-audit",
      gates: [
        {
          id: "audit",
          label: "dependency audit (new high/critical fail)",
          command: "bun run scripts/security/check-dependency-audit.ts",
          logFile: "bun-audit.log",
        },
      ],
    },
    {
      id: "security-scanners",
      gates: [
        {
          id: "risk-scan",
          label: "risk scanner",
          command: "bun run scripts/security/scan-security-risk.ts --strict",
        },
        {
          id: "secret-misuse",
          label: "secret misuse scanner",
          command: "bun run scripts/security/scan-secret-misuse.ts --strict --full",
        },
        {
          id: "slop-scan",
          label: "slop scanner",
          command: "bun run scripts/security/slop-scanner.ts --strict",
        },
      ],
    },
    {
      id: "hardware-tiers",
      gates: [
        {
          id: "hardware",
          label: "hardware tiers",
          command: "bun run scripts/probe/probe-hardware-tiers.ts",
        },
      ],
    },
    {
      id: "tenant",
      gates: [
        {
          id: "tenant-lint",
          label: "tenant lint",
          command: "bun run lint:tenant -- --full",
        },
        {
          id: "tenant-unit",
          label: "tenant unit",
          command: "bun run test:tenant",
        },
      ],
    },
  ],
  final: [
    {
      id: "deploy-backdoor",
      gates: [
        {
          id: "deploy-probe",
          label: "deploy backdoor probe (A01)",
          command: "bun run scripts/probe/probe-deploy-testing-api.ts",
        },
      ],
    },
  ],
};

/**
 * Splits a shell-style command into argv. The leading `bun` token resolves to the
 * running Bun binary so the lane never depends on PATH resolution.
 */
export function toArgv(command: string, bunPath: string = BUN): readonly [string, ...string[]] {
  const parts = command.trim().split(/\s+/);
  const [program, ...args] = parts;
  if (!program) throw new Error("run-policy-gates: empty command");
  return program === "bun" ? [bunPath, ...args] : [program, ...args];
}

interface GateOutcome {
  gate: PolicyGate;
  exitCode: number;
  output: string;
  durationMs: number;
}

interface LaneOutcome {
  lane: PolicyLane;
  gates: GateOutcome[];
  exitCode: number;
  durationMs: number;
}

function runStreamed(gate: PolicyGate): Promise<number> {
  const [program, ...args] = toArgv(gate.command);
  return new Promise((resolve) => {
    console.log(`::group::${gate.label}`);
    let settled = false;

    const proc = spawn(program, args, {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: process.env,
    });

    proc.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));

    const finish = (exitCode: number, detail?: string): void => {
      if (settled) return;
      settled = true;
      if (detail) console.error(detail);
      console.log("::endgroup::");
      resolve(exitCode);
    };

    proc.on("close", (code) => finish(code ?? 1));
    proc.on("error", (error) => finish(1, `failed to start ${gate.command}: ${error.message}`));
  });
}

function runBuffered(gate: PolicyGate): Promise<GateOutcome> {
  const startedAt = Date.now();
  const [program, ...args] = toArgv(gate.command);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (exitCode: number, extra?: string): void => {
      if (settled) return;
      settled = true;
      const output = Buffer.concat(chunks).toString("utf8").trim();
      resolve({
        gate,
        exitCode,
        output: extra ? `${output}\n${extra}`.trim() : output,
        durationMs: Date.now() - startedAt,
      });
    };

    const proc = spawn(program, args, {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: process.env,
    });

    proc.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));
    proc.on("close", (code) => finish(code ?? 1));
    proc.on("error", (error) => finish(1, `failed to start ${gate.command}: ${error.message}`));
  });
}

async function runLane(lane: PolicyLane): Promise<LaneOutcome> {
  const startedAt = Date.now();
  const outcomes: GateOutcome[] = [];

  for (const gate of lane.gates) {
    const outcome = await runBuffered(gate);
    outcomes.push(outcome);
    if (gate.logFile) {
      writeFileSync(join(process.cwd(), gate.logFile), `${outcome.output}\n`, "utf8");
    }
    if (outcome.exitCode !== 0) {
      return {
        lane,
        gates: outcomes,
        exitCode: outcome.exitCode,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  return { lane, gates: outcomes, exitCode: 0, durationMs: Date.now() - startedAt };
}

function printLane(outcome: LaneOutcome): void {
  const mark = outcome.exitCode === 0 ? "✅" : "❌";
  console.log(`::group::${mark} ${outcome.lane.id} (${outcome.durationMs}ms)`);
  for (const result of outcome.gates) {
    console.log(`\n$ ${result.gate.command} (exit ${result.exitCode}, ${result.durationMs}ms)`);
    if (result.output) console.log(result.output);
  }
  console.log("::endgroup::");
}

function summarize(outcomes: readonly LaneOutcome[], elapsedMs: number): number {
  const failed = outcomes.filter((outcome) => outcome.exitCode !== 0);
  for (const outcome of outcomes) {
    const mark = outcome.exitCode === 0 ? "✅" : "❌";
    console.log(`  ${mark} ${outcome.lane.id} (${outcome.durationMs}ms)`);
  }
  if (failed.length > 0) {
    console.error(
      `\n🛑 ${failed.length}/${outcomes.length} policy lane(s) failed in ${elapsedMs}ms: ${failed
        .map((outcome) => outcome.lane.id)
        .join(", ")}`,
    );
    return 1;
  }
  console.log(`\n✅ ${outcomes.length} policy lanes passed in ${elapsedMs}ms (parallel).`);
  return 0;
}

async function main(): Promise<number> {
  return runPolicyPlan(POLICY_PLAN);
}

/**
 * Executes a plan: fast gates streamed and fail-fast, then parallel lanes,
 * then the exclusive final lanes (skipped when a parallel lane already failed,
 * because the job is red either way). Exported so tests can drive synthetic
 * plans without spawning the real gates.
 */
export async function runPolicyPlan(plan: PolicyPlan = POLICY_PLAN): Promise<number> {
  const startedAt = Date.now();

  for (const gate of plan.fast) {
    const exitCode = await runStreamed(gate);
    if (exitCode !== 0) {
      console.error(`🛑 fast gate failed: ${gate.command} (exit ${exitCode})`);
      return exitCode;
    }
  }
  const fastElapsed = Date.now() - startedAt;

  const parallel = await Promise.all(
    plan.parallel.map(async (lane) => {
      const outcome = await runLane(lane);
      printLane(outcome);
      return outcome;
    }),
  );

  if (parallel.some((outcome) => outcome.exitCode !== 0)) {
    return summarize(parallel, Date.now() - startedAt);
  }

  const final: LaneOutcome[] = [];
  for (const lane of plan.final) {
    const outcome = await runLane(lane);
    printLane(outcome);
    final.push(outcome);
  }

  console.log(`\nfast gates: ${fastElapsed}ms`);
  return summarize([...parallel, ...final], Date.now() - startedAt);
}

if (import.meta.main) process.exit(await main());
