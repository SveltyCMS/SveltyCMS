/**
 * @file tests/unit/scripts/run-policy-gates.test.ts
 * @description Contract for the parallel 01-policy gate runner plan.
 *
 * Features:
 * - Fast-fail phase keeps runtime floor + format + lint + FAST_CHECKS first
 * - Independent gates run in separate parallel lanes
 * - Deploy backdoor probe stays out of the policy plan (separate CI job: build race)
 * - `toArgv` resolves `bun` to the running binary and preserves `--` arguments
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  POLICY_PLAN,
  runPolicyPlan,
  toArgv,
  type PolicyGate,
  type PolicyLane,
} from "../../../scripts/runs/run-policy-gates";

// The unit setup mocks `node:child_process` with a stub that only emits `exit`.
// The runner waits on `close`, so restore the real module for these plan tests.
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, default: actual };
});

const parallelGates = POLICY_PLAN.parallel.flatMap((lane) => lane.gates);
const allGates = [...POLICY_PLAN.fast, ...parallelGates];

describe("POLICY_PLAN", () => {
  it("keeps runtime floor, format, lint and fast-checks as the sequential fast phase", () => {
    expect(POLICY_PLAN.fast.map((gate) => gate.command)).toEqual([
      "node scripts/security/check-node-runtime.ts",
      "bun run format --check",
      "bun run lint:ci",
      "bun run scripts/check/run-fast-checks.ts",
    ]);
  });

  it("splits the independent gates into distinct parallel lanes", () => {
    expect(POLICY_PLAN.parallel.map((lane) => lane.id)).toEqual([
      "typecheck",
      "contract-fuzz",
      "dependency-audit",
      "security-scanners",
      "hardware-tiers",
      "tenant",
    ]);
    for (const lane of POLICY_PLAN.parallel) {
      expect(lane.gates.length, `${lane.id} has no gates`).toBeGreaterThan(0);
    }
  });

  it("keeps the deploy backdoor probe out of the policy plan", () => {
    // The deploy probe rebuilds `build/` and rewrites `.svelte-kit`; CI runs it
    // as its own `whitebox` matrix entry (`01-deploy`) on a separate runner, so
    // it must never be added to a policy lane beside typecheck/build readers.
    expect(allGates.some((gate) => gate.command.includes("probe-deploy-testing-api"))).toBe(false);
  });

  it("keeps every gate id and command unique", () => {
    const commands = allGates.map((gate) => gate.command);
    expect(new Set(commands).size).toBe(commands.length);
    const ids = allGates.map((gate) => gate.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("writes the dependency audit output to bun-audit.log for the CVE summary step", () => {
    const audit = allGates.find((gate) => gate.command.includes("check-dependency-audit"));
    expect(audit?.logFile).toBe("bun-audit.log");
  });
});

describe("toArgv", () => {
  it("resolves bun commands to the running binary and preserves flags", () => {
    expect(toArgv("bun run lint:tenant -- --full", "/opt/bun")).toEqual([
      "/opt/bun",
      "run",
      "lint:tenant",
      "--",
      "--full",
    ]);
  });

  it("passes non-bun commands through unchanged", () => {
    expect(toArgv("node scripts/security/check-node-runtime.ts")).toEqual([
      "node",
      "scripts/security/check-node-runtime.ts",
    ]);
  });

  it("rejects an empty command", () => {
    expect(() => toArgv("   ")).toThrow(/empty command/);
  });
});

function gate(label: string, command: string): PolicyGate {
  return { id: label, label, command };
}

function lane(id: string, command: string): PolicyLane {
  return { id, gates: [gate(id, command)] };
}

describe("runPolicyPlan", () => {
  it("returns the failing fast gate exit code without starting parallel lanes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "policy-plan-"));
    const marker = join(dir, "lane-ran");
    try {
      const exitCode = await runPolicyPlan({
        fast: [gate("fast", "node -e process.exit(3)")],
        parallel: [lane("later", markerGate(marker))],
      });
      expect(exitCode).toBe(3);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails the plan when any parallel lane fails", async () => {
    const exitCode = await runPolicyPlan({
      fast: [],
      parallel: [lane("ok", "node -e process.exit(0)"), lane("bad", "node -e process.exit(4)")],
    });
    expect(exitCode).toBe(1);
  });

  it("passes when the fast gate and every parallel lane succeed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "policy-plan-"));
    const marker = join(dir, "lane-ran");
    try {
      const exitCode = await runPolicyPlan({
        fast: [gate("fast", "node -e process.exit(0)")],
        parallel: [lane("ok", markerGate(marker))],
      });
      expect(exitCode).toBe(0);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A `node -e` command that writes a marker file (no spaces, so `toArgv` keeps it intact). */
function markerGate(marker: string): string {
  const target = marker.replaceAll("\\", "/");
  return `node -e require('fs').writeFileSync('${target}','1')`;
}
