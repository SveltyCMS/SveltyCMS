/**
 * @file tests/unit/scripts/dead-code.test.ts
 * @description Unit tests for the stale-code detectors and the AST-linkmap dead-code
 * formatter — commented-out code, deprecated stubs, debug leftovers, and the opt-in
 * `--dead-code` report projection.
 */

import { describe, expect, it } from "vitest";
import {
  formatDeadCodeReport,
  scanCommentedOutCode,
  scanDebugLeftovers,
  scanDeprecatedStubs,
  type DeadCodeReportFn,
} from "../../../scripts/security/dead-code";
import type { LinkmapReport } from "../../../scripts/check/analyze-linkmap";

interface Finding {
  file: string;
  line: number;
  category: string;
  message: string;
  severity: string;
}

function collect(run: (report: DeadCodeReportFn) => void): Finding[] {
  const findings: Finding[] = [];
  run((file, line, category, message, severity) => {
    findings.push({ file, line, category, message, severity: severity ?? "info" });
  });
  return findings;
}

function emptyReport(overrides: Partial<LinkmapReport> = {}): LinkmapReport {
  return {
    summary: {
      generatedAt: "2026-12-05T00:00:00.000Z",
      totalFiles: 0,
      totalLoc: 0,
      totalBytes: 0,
      runtimeEdgeCount: 0,
      typeEdgeCount: 0,
      barrelCount: 0,
      passThroughBarrelCount: 0,
      reExportBridgeCount: 0,
      microFileCount: 0,
      singleCallerCount: 0,
      sameDirUntestedSingleCallerCount: 0,
      orphanFileCount: 0,
      unusedRuntimeExportCount: 0,
      testOnlyRuntimeExportCount: 0,
      runtimeCycleCount: 0,
      clientServerLeakCount: 0,
      clientReachableFiles: 0,
      clientReachableKB: 0,
      byArea: {},
      publicApiBarrelPaths: [],
    },
    barrels: [],
    singleCallers: [],
    orphanFiles: [],
    unusedExports: [],
    runtimeCycles: [],
    clientServerLeaks: [],
    clientBoundaryReviewCandidates: [],
    smells: [],
    ...overrides,
  };
}

describe("dead-code — commented-out code", () => {
  it("flags a run of three or more line-commented statements", () => {
    const code = [
      "export function live() {",
      "  return 1;",
      "}",
      "// const old = 1;",
      "// const older = 2;",
      "// return old + older;",
      "const keep = 2;",
    ].join("\n");

    const findings = collect((report) => scanCommentedOutCode("src/foo.ts", code, report));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: "src/foo.ts",
      line: 4,
      category: "commented-out-code",
      severity: "info",
    });
  });

  it("flags multi-line block-commented code", () => {
    const code = ["/*", "const old = 1;", "if (old) {", "  return old;", "}", "*/"].join("\n");

    const findings = collect((report) => scanCommentedOutCode("src/foo.ts", code, report));

    expect(findings).toHaveLength(1);
    expect(findings[0].category).toBe("commented-out-code");
  });

  it("ignores prose comments, license headers, TODOs, and JSDoc examples", () => {
    const prose = [
      "// This module composes the header.",
      "// The layout stays stable across routes.",
      "// All spacing comes from design tokens.",
    ].join("\n");
    const license = [
      "// Copyright (c) 2026 SveltyCMS",
      "// SPDX-License-Identifier: MIT",
      "// Licensed under the MIT License",
    ].join("\n");
    const todos = [
      "// TODO: remove the old API",
      "// TODO: migrate callers",
      "// TODO: delete this file",
    ].join("\n");
    const jsdoc = ["/**", " * @example", " * const x = 1;", " * return x;", " */"].join("\n");

    for (const sample of [prose, license, todos, jsdoc]) {
      const findings = collect((report) => scanCommentedOutCode("src/foo.ts", sample, report));
      expect(findings).toEqual([]);
    }
  });
});

describe("dead-code — deprecated stubs", () => {
  it("flags a deprecated declaration with an empty body", () => {
    const code = [
      "/**",
      " * @deprecated Use newThing instead.",
      " */",
      "export function oldThing(): void {}",
    ].join("\n");

    const findings = collect((report) => scanDeprecatedStubs("src/foo.ts", code, report));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      line: 2,
      category: "deprecated-stub",
      severity: "info",
    });
  });

  it("flags a stub that only throws a removed/not-implemented error", () => {
    const code = [
      "// @legacy",
      "export function oldThing() {",
      "  throw new Error('oldThing was removed; use newThing instead');",
      "}",
    ].join("\n");

    const findings = collect((report) => scanDeprecatedStubs("src/foo.ts", code, report));

    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("@legacy");
  });

  it("leaves a documented deprecation with a real implementation alone", () => {
    const code = [
      "/** @deprecated Use newThing instead. */",
      "export function oldThing() {",
      "  return computeLegacyValue();",
      "}",
    ].join("\n");

    const findings = collect((report) => scanDeprecatedStubs("src/foo.ts", code, report));

    expect(findings).toEqual([]);
  });
});

describe("dead-code — debug leftovers", () => {
  it("flags console.log in application code and debugger statements", () => {
    const code = [
      "export function hydrate() {",
      "  console.log('hydrated');",
      "  debugger;",
      "  return true;",
      "}",
    ].join("\n");

    const findings = collect((report) => scanDebugLeftovers("src/services/data.ts", code, report));

    expect(findings.map((finding) => finding.category)).toEqual([
      "debug-leftover",
      "debug-leftover",
    ]);
  });

  it("ignores logger, console.error, comments, and string examples", () => {
    const code = [
      "logger.debug('kept');",
      "console.error('kept');",
      "// console.log('commented');",
      'const hint = "node -e \\"console.log(\'x\')\\"";',
      "const debuggerMode = true;",
      "export const hintValue = hint + debuggerMode;",
    ].join("\n");

    const findings = collect((report) => scanDebugLeftovers("src/services/data.ts", code, report));

    expect(findings).toEqual([]);
  });

  it("does not flag human-output CLI entry points", () => {
    const code = "console.log('importing…');\n";
    const findings = collect((report) =>
      scanDebugLeftovers("src/plugins/smart-importer/cli.ts", code, report),
    );

    expect(findings).toEqual([]);
  });

  it("does not flag Svelte component documentation examples", () => {
    const code = [
      "<!--",
      " @example",
      " <ModalPrompt response={(value) => console.log(value)} />",
      "-->",
      '<script lang="ts">',
      "  const value = 1;",
      "</script>",
    ].join("\n");

    const findings = collect((report) =>
      scanDebugLeftovers("src/components/modal-prompt.svelte", code, report),
    );

    expect(findings).toEqual([]);
  });
});

describe("dead-code — linkmap report formatter", () => {
  it("prints orphan modules, runtime-dead exports, and same-directory single callers", () => {
    const report = emptyReport({
      orphanFiles: [
        { relPath: "src/services/old.ts", loc: 120, area: "services", testImporterCount: 0 },
        { relPath: "src/services/tiny.ts", loc: 10, area: "services", testImporterCount: 2 },
      ],
      unusedExports: [
        {
          relPath: "src/services/old.ts",
          symbolName: "deadRuntime",
          line: 12,
          usedInTestsOnly: false,
        },
        { relPath: "src/services/old.ts", symbolName: "testSeam", line: 20, usedInTestsOnly: true },
      ],
      singleCallers: [
        {
          childPath: "src/services/helper.ts",
          childLoc: 30,
          parentPath: "src/services/parent.ts",
          parentLoc: 80,
          sameDirectory: true,
          sameArea: true,
          testImporterCount: 0,
        },
        {
          childPath: "src/services/cross.ts",
          childLoc: 30,
          parentPath: "src/routes/page.ts",
          parentLoc: 80,
          sameDirectory: false,
          sameArea: false,
          testImporterCount: 0,
        },
        {
          childPath: "src/services/large.ts",
          childLoc: 120,
          parentPath: "src/services/parent.ts",
          parentLoc: 80,
          sameDirectory: true,
          sameArea: true,
          testImporterCount: 0,
        },
      ],
    });

    const output = formatDeadCodeReport(report);

    expect(output).toContain("src/services/old.ts (120 LOC)");
    expect(output).toContain("src/services/old.ts:12 deadRuntime");
    expect(output).not.toContain("testSeam");
    expect(output).toContain("src/services/helper.ts (30 LOC) → src/services/parent.ts");
    expect(output).not.toContain("src/services/cross.ts");
    expect(output).not.toContain("src/services/large.ts");
  });

  it("caps long lists and reports a clean linkmap", () => {
    const report = emptyReport({
      orphanFiles: Array.from({ length: 5 }, (_, index) => ({
        relPath: `src/services/orphan-${index}.ts`,
        loc: 5 - index,
        area: "services",
        testImporterCount: 0,
      })),
    });

    const capped = formatDeadCodeReport(report, { limit: 2 });
    expect(capped).toContain("… +3 more");

    const clean = formatDeadCodeReport(emptyReport());
    expect(clean).toContain("No actionable dead modules");
  });
});
