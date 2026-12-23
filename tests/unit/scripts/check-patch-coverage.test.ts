/**
 * @file tests/unit/scripts/check-patch-coverage.test.ts
 * @description Pins the patch-coverage gate's pure surfaces: the child-run argv
 * builder (which must forward the resolved diff base so the instrumented run
 * targets the same diff it is scored against) and the added-line scorer
 * (unmeasured / below-threshold / ok statuses).
 */

import { describe, expect, it } from "vitest";
import {
  buildPatchRunArgs,
  evaluatePatchCoverage,
  type PatchCoverageResult,
} from "../../../scripts/test/check-patch-coverage.ts";

describe("buildPatchRunArgs", () => {
  it("forwards the resolved diff base to the child instrumented run", () => {
    expect(buildPatchRunArgs("main")).toEqual([
      "run",
      "scripts/test/run-push-coverage.ts",
      "--run-only",
      "--mode=patch",
      "--base=main",
    ]);
  });

  it("keeps a SHA base verbatim", () => {
    const sha = "a".repeat(40);
    expect(buildPatchRunArgs(sha)).toContain(`--base=${sha}`);
  });
});

function reportEntry(
  statements: ReadonlyArray<{ line: number; hits: number }>,
  path = "/repo/src/lib/foo.ts",
): Record<string, unknown> {
  return {
    path,
    statementMap: Object.fromEntries(
      statements.map((entry, id) => [String(id), { start: { line: entry.line } }]),
    ),
    s: Object.fromEntries(statements.map((entry, id) => [String(id), entry.hits])),
  };
}

describe("evaluatePatchCoverage", () => {
  const root = "/repo";
  const additions = new Map([["src/lib/foo.ts", new Set([10, 11])]]);

  it("scores statements that start on added lines and fails below threshold", () => {
    const result: PatchCoverageResult = evaluatePatchCoverage({
      additions,
      report: {
        "/repo/src/lib/foo.ts": reportEntry([
          { line: 10, hits: 1 },
          { line: 11, hits: 0 },
        ]),
      },
      root,
      threshold: 80,
    });
    const row = result.files.find((file) => file.file === "src/lib/foo.ts");
    expect(row?.status).toBe("below-threshold");
    expect(row?.covered).toBe(1);
    expect(row?.statements).toBe(2);
    expect(row?.percent).toBe(50);
    expect(result.passed).toBe(false);
    expect(result.violations.some((v) => v.includes("src/lib/foo.ts"))).toBe(true);
  });

  it("passes when every added statement is covered", () => {
    const result = evaluatePatchCoverage({
      additions,
      report: {
        "/repo/src/lib/foo.ts": reportEntry([
          { line: 10, hits: 1 },
          { line: 11, hits: 1 },
        ]),
      },
      root,
      threshold: 80,
    });
    expect(result.files.find((file) => file.file === "src/lib/foo.ts")?.status).toBe("ok");
    expect(result.passed).toBe(true);
  });

  it("marks a changed file absent from the report as unmeasured", () => {
    const result = evaluatePatchCoverage({
      additions,
      report: {},
      root,
    });
    const row = result.files.find((file) => file.file === "src/lib/foo.ts");
    expect(row?.status).toBe("unmeasured");
    expect(result.passed).toBe(false);
  });

  it("marks no-statements when an added line carries no executable statement", () => {
    const result = evaluatePatchCoverage({
      additions,
      report: {
        "/repo/src/lib/foo.ts": reportEntry([{ line: 5, hits: 1 }]),
      },
      root,
    });
    expect(result.files.find((file) => file.file === "src/lib/foo.ts")?.status).toBe(
      "no-statements",
    );
    expect(result.passed).toBe(true);
  });

  it("ignores non-patch targets such as tests and generated files", () => {
    const result = evaluatePatchCoverage({
      additions: new Map([
        ["src/lib/foo.test.ts", new Set([1])],
        ["src/paraglide/messages.ts", new Set([1])],
      ]),
      report: {},
      root,
    });
    expect(result.files).toEqual([]);
    expect(result.passed).toBe(true);
  });
});
