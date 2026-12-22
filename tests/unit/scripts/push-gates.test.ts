/**
 * @file tests/unit/scripts/push-gates.test.ts
 * @description Covers the shared diff collector, the scoped budget evaluation
 * and the rule that every gate script referenced by the push hook is tested.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { collectAddedLines, collectChangedPaths } from "../../../scripts/test/lib/diff-scope.ts";
import { evaluateBudget } from "../../../scripts/test/check-coverage-budget.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// setup.ts mocks node:child_process globally; reach the real module directly.
const realChildProcess = (process as any).getBuiltinModule("node:child_process");

function git(cwd: string, ...args: string[]): string {
  return realChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "diff-scope-"));
  tempDirs.push(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Test");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "gone.ts"), "export const g = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "init");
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

function summary(areas: Record<string, number>, total: number) {
  const toArea = (percent: number) => ({
    percent,
    covered: percent,
    total: 100,
    lines: percent,
  });
  return {
    files: Object.keys(areas).length + 1,
    areas: Object.fromEntries(Object.entries(areas).map(([k, v]) => [k, toArea(v)])),
    total: toArea(total),
  } as any;
}

function baseline(areas: Record<string, number>, total: number) {
  const out: Record<string, unknown> = {
    areas: Object.fromEntries(Object.entries(areas).map(([k, v]) => [k, { percent: v }])),
    total: { percent: total },
  };
  return out as any;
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
