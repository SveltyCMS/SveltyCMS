/**
 * @file tests/unit/scripts/push-gates.test.ts
 * @description Covers the shared diff collector, the scoped budget evaluation
 * and the rule that every gate script referenced by the push hook is tested.
 */

import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { collectAddedLines, collectChangedPaths } from "../../../scripts/test/lib/diff-scope.ts";
import {
  evaluateBudget,
  type AreaCoverage,
  type BudgetBaseline,
  type CoverageSummary,
} from "../../../scripts/test/check-coverage-budget.ts";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
} from "./scripts-policy-test-fixtures";

// setup.ts mocks node:child_process globally; reach the real module directly.
const { execFileSync: realExecFileSync } =
  await vi.importActual<typeof import("node:child_process")>("node:child_process");

function git(cwd: string, ...args: string[]): string {
  // Git exports GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE to hook processes. They
  // override `cwd` and make these fixture commands operate on the real repo
  // (the hook's own worktree), committing throwaway files onto the branch.
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return realExecFileSync("git", args, { cwd, encoding: "utf8", env });
}

let templateRepo = "";

beforeAll(() => {
  templateRepo = createPolicyTempWorkspace("diff-scope-template-");
  git(templateRepo, "init", "-b", "main");
  git(templateRepo, "config", "user.email", "test@example.invalid");
  git(templateRepo, "config", "user.name", "Test");
  writeFileSync(join(templateRepo, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(templateRepo, "gone.ts"), "export const g = 1;\n");
  git(templateRepo, "add", ".");
  git(templateRepo, "commit", "-m", "init");
});

afterAll(() => {
  cleanupPolicyTempWorkspaces();
});

/** Copy the committed template repo into a fresh temp workspace. */
function makeRepo(): string {
  const dir = createPolicyTempWorkspace("diff-scope-");
  cpSync(templateRepo, dir, { recursive: true });
  return dir;
}

describe("collectChangedPaths", () => {
  it("covers unstaged edits, deletions and untracked files", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    rmSync(join(dir, "gone.ts"));
    writeFileSync(join(dir, "new.ts"), "export const n = 1;\n");

    expect(collectChangedPaths("HEAD", dir)).toEqual(["a.ts", "gone.ts", "new.ts"]);
  });

  it("includes committed changes since the base", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
    git(dir, "add", "b.ts");
    git(dir, "commit", "-m", "add b");

    expect(collectChangedPaths("HEAD~1", dir)).toContain("b.ts");
  });

  it("collects added lines from diffs larger than the default spawn buffer", () => {
    const dir = makeRepo();
    const line = (n: number) => `export const line${n} = "${"x".repeat(50)}";`;
    const lines = Array.from({ length: 30_000 }, (_, i) => line(i));
    writeFileSync(join(dir, "big.ts"), `${lines.join("\n")}\n`);
    git(dir, "add", "big.ts");
    git(dir, "commit", "-m", "add big");

    writeFileSync(
      join(dir, "big.ts"),
      `${lines.map((value) => `${value} // changed`).join("\n")}\n`,
    );

    const added = collectAddedLines("HEAD", dir);
    expect(added.get("big.ts")?.size).toBe(30_000);
  });
});

function area(percent: number): AreaCoverage {
  return {
    statements: 100,
    coveredStatements: percent,
    lines: 100,
    coveredLines: percent,
    percent,
    linePercent: percent,
  };
}

function summary(areas: Record<string, number>, total: number): CoverageSummary {
  return {
    files: Object.keys(areas).length + 1,
    areas: Object.fromEntries(Object.entries(areas).map(([k, v]) => [k, area(v)])),
    total: area(total),
  };
}

function baseline(areas: Record<string, number>, total: number): BudgetBaseline {
  return {
    generatedAt: "2026-11-06",
    note: "test fixture",
    tolerance: 0.5,
    areas: Object.fromEntries(Object.entries(areas).map(([k, v]) => [k, area(v)])),
    total: area(total),
  };
}

describe("evaluateBudget scoped areas", () => {
  it("checks only the requested areas and drops the total row", () => {
    const result = evaluateBudget(
      summary({ hooks: 90, "utils/security": 80, "routes/api": 60 }, 70),
      baseline({ hooks: 90, "utils/security": 80, "routes/api": 70 }, 90),
      0.5,
      ["hooks", "utils/security"],
    );
    expect(result.rows.map((r) => r.area)).toEqual(["hooks", "utils/security"]);
    expect(result.ok).toBe(true);
  });

  it("fails when a requested area drops below the baseline beyond tolerance", () => {
    const result = evaluateBudget(summary({ hooks: 85 }, 85), baseline({ hooks: 90 }, 90), 0.5, [
      "hooks",
    ]);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.area)).toEqual(["hooks"]);
  });
});

const GATE_SCRIPTS = [
  "check-patch-coverage.ts",
  "check-coverage-budget.ts",
  "mutate-diff.ts",
  "run-push-coverage.ts",
  "test-unit-changed.ts",
];

describe("gate script test coverage", () => {
  it("references every gate script from at least one unit test", () => {
    const dir = fileURLToPath(new URL("./", import.meta.url));
    const tests = [
      "run-push-coverage.test.ts",
      "push-gates.test.ts",
      "check-coverage-budget.test.ts",
    ]
      .map((file) => readFileSync(join(dir, file), "utf8"))
      .join("\n");
    for (const script of GATE_SCRIPTS) {
      expect(tests, `${script} has no unit test reference`).toContain(script);
    }
  });
});
