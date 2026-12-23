/**
 * @file tests/unit/scripts/merge-coverage.test.ts
 * @description Pins the unit ∪ DOM coverage union logic without running a suite.
 *
 * Fixtures cover the rules that keep the merged report honest: DOM-only files
 * survive the union, the better line measurement wins per file (ties stay with
 * SSR unit), report key order cannot change the result, an empty DOM report
 * fails instead of passing vacuously, optional layers fold in only on
 * improvement, and the summary reports DOM-only counts plus the UI scope.
 *
 * Features:
 * - Pure-function tests for `mergeReports`, `buildMergedSummary`, `metricsFor`
 * - Determinism check across reversed report key order
 * - Verifies the UI summary counts Svelte + component/widget TS only
 */

import { describe, expect, it } from "vitest";
import {
  buildMergedSummary,
  mergeReports,
  metricsFor,
  repoRelativeKey,
  type FileCoverage,
} from "../../../scripts/merge-coverage.ts";

function fileWithLines(filePath: string, hits: readonly number[]): FileCoverage {
  const statementMap: Record<string, { start: { line: number } }> = {};
  const s: Record<string, number> = {};
  hits.forEach((hit, index) => {
    statementMap[String(index)] = { start: { line: index + 1 } };
    s[String(index)] = hit;
  });
  return {
    path: filePath,
    statementMap,
    s,
    f: { "0": hits[0] ?? 0 },
    b: { "0": [hits[0] ?? 0] },
  };
}

const UNIT = {
  "/repo/src/hooks/a.ts": fileWithLines("/repo/src/hooks/a.ts", [1, 0]),
  "/repo/src/components/button.svelte": fileWithLines("/repo/src/components/button.svelte", [0, 0]),
  "/repo/src/widgets/core/input/index.ts": fileWithLines(
    "/repo/src/widgets/core/input/index.ts",
    [1, 1],
  ),
};

const DOM = {
  "/repo/src/components/button.svelte": fileWithLines("/repo/src/components/button.svelte", [1, 1]),
  "/repo/src/components/dom-only.svelte": fileWithLines(
    "/repo/src/components/dom-only.svelte",
    [1, 0],
  ),
  "/repo/src/widgets/core/input/index.ts": fileWithLines(
    "/repo/src/widgets/core/input/index.ts",
    [1, 0],
  ),
};

describe("mergeReports", () => {
  it("retains DOM-only files and prefers the better measurement per file", () => {
    const result = mergeReports(UNIT, DOM);
    expect(result.files.map((file) => file.path)).toEqual([
      "src/components/button.svelte",
      "src/components/dom-only.svelte",
      "src/hooks/a.ts",
      "src/widgets/core/input/index.ts",
    ]);
    expect(result.stats).toEqual({ files: 4, unitOnly: 1, domOnly: 1, both: 2, domPreferred: 1 });

    const byPath = new Map(result.files.map((file) => [file.path, file]));
    expect(byPath.get("src/components/button.svelte")?.source).toBe("dom");
    expect(byPath.get("src/components/dom-only.svelte")?.source).toBe("dom");
    expect(byPath.get("src/hooks/a.ts")?.source).toBe("unit");
    expect(byPath.get("src/widgets/core/input/index.ts")?.source).toBe("unit");
    expect(metricsFor(byPath.get("src/components/button.svelte")!.file).lines).toEqual({
      total: 2,
      covered: 2,
    });
    expect(metricsFor(byPath.get("src/widgets/core/input/index.ts")!.file).lines).toEqual({
      total: 2,
      covered: 2,
    });
  });

  it("is deterministic regardless of report key order", () => {
    const reversedUnit = Object.fromEntries(Object.entries(UNIT).reverse());
    const reversedDom = Object.fromEntries(Object.entries(DOM).reverse());
    expect(mergeReports(reversedUnit, reversedDom)).toEqual(mergeReports(UNIT, DOM));
  });

  it("keeps unit on a tie (SSR is authoritative for shared files)", () => {
    const tied = { "/repo/src/components/tie.svelte": fileWithLines("tie.svelte", [1, 0]) };
    const result = mergeReports(tied, tied);
    expect(result.files[0]?.source).toBe("unit");
    expect(result.stats.domPreferred).toBe(0);
  });

  it("throws when the DOM report is empty instead of passing vacuously", () => {
    expect(() => mergeReports(UNIT, {})).toThrow(/DOM coverage report contains no files/);
  });

  it("normalizes Windows separators and repo-relative keys", () => {
    expect(repoRelativeKey("D:\\repo\\src\\components\\button.svelte")).toBe(
      "src/components/button.svelte",
    );
    expect(repoRelativeKey("src/widgets/core/input/index.ts")).toBe(
      "src/widgets/core/input/index.ts",
    );
  });

  it("folds optional layers only when they improve line coverage", () => {
    const result = mergeReports(UNIT, DOM, [
      {
        name: "kernel",
        report: {
          "/repo/src/hooks/a.ts": fileWithLines("/repo/src/hooks/a.ts", [1, 1]),
        },
      },
    ]);
    const hooks = result.files.find((file) => file.path === "src/hooks/a.ts");
    expect(hooks?.source).toBe("kernel");
    expect(metricsFor(hooks!.file).lines).toEqual({ total: 2, covered: 2 });
  });
});

describe("buildMergedSummary", () => {
  it("reports deterministic totals, file counts and an honest UI scope", () => {
    const merged = mergeReports(UNIT, DOM);
    const summary = buildMergedSummary(merged.files, merged.stats, "2026-12-23T00:00:00.000Z");

    expect(summary.files).toBe(4);
    expect(summary.domOnlyFiles).toBe(1);
    expect(summary.unitOnlyFiles).toBe(1);
    expect(summary.sharedFiles).toBe(2);
    expect(summary.domPreferredFiles).toBe(1);
    expect(summary.totals.statements).toEqual({ total: 8, covered: 6, pct: 75 });
    expect(summary.totals.lines).toEqual({ total: 8, covered: 6, pct: 75 });

    // UI scope: button + dom-only (dom) + widget input (unit); hooks is server TS.
    expect(summary.ui.files).toBe(3);
    expect(summary.ui.domMeasuredFiles).toBe(2);
    expect(summary.ui.scope).toContain("src/**/*.svelte");
    expect(summary.ui.totals.lines).toEqual({ total: 6, covered: 5, pct: 83.33 });
    expect(Object.keys(summary.byArea)).toEqual(["src/components", "src/hooks", "src/widgets"]);
    expect(summary.byArea["src/components"]?.files).toBe(2);
  });
});
