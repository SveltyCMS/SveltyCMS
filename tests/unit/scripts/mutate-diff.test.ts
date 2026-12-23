/**
 * @file tests/unit/scripts/mutate-diff.test.ts
 * @description Pins the diff-scoped mutation generator and its CLI contract.
 *
 * Enterprise mutation testing must be mechanical and diff-local: each operator
 * flip or condition negation targets an added line, refuses ambiguous patches,
 * and honours per-file/total caps. Pure generator + parseArgs only — no Vitest
 * spawn, no filesystem access.
 */

import { describe, expect, it } from "vitest";
import {
  findRelatedTests,
  generateDiffMutations,
  parseArgs,
} from "../../../scripts/test/mutate-diff";

const lines = (start: number, end: number) =>
  new Set(Array.from({ length: end - start + 1 }, (_, i) => start + i));

describe("generateDiffMutations", () => {
  it("flips comparison operators only on added lines", () => {
    const content = "const a = x === y;\nconst b = x !== y;";
    const mutations = generateDiffMutations({
      file: "src/lib/a.ts",
      content,
      addedLines: new Set([2]),
    });
    expect(mutations).toHaveLength(1);
    expect(mutations[0].kind).toBe("comparison");
    expect(mutations[0].line).toBe(2);
    expect(mutations[0].find).toBe("x !== y");
    expect(mutations[0].replace).toBe("x === y");
    expect(mutations[0].id).toContain("diff:src/lib/a.ts:2:comparison");
  });

  it("classifies logical operators separately", () => {
    const mutations = generateDiffMutations({
      file: "src/lib/a.ts",
      content: "const ok = a && b;",
      addedLines: new Set([1]),
    });
    expect(mutations.some((m) => m.kind === "logical" && m.replace === "a || b")).toBe(true);
  });

  it("negates if conditions", () => {
    const mutations = generateDiffMutations({
      file: "src/lib/a.ts",
      content: "if (ready) {\n  run();\n}",
      addedLines: new Set([1]),
    });
    const condition = mutations.find((m) => m.kind === "condition");
    expect(condition?.replace).toContain("if (!(ready))");
  });

  it("removes await and prefix negation", () => {
    const mutations = generateDiffMutations({
      file: "src/lib/a.ts",
      content: "const v = await load();\nconst x = !flag;",
      addedLines: lines(1, 2),
      maxPerFile: 10,
    });
    expect(mutations.find((m) => m.kind === "await")?.replace).toBe("(load())");
    expect(mutations.find((m) => m.kind === "negation")?.replace).toBe("(flag)");
  });

  it("ignores unchanged lines and non-TS constructs", () => {
    const mutations = generateDiffMutations({
      file: "src/lib/a.ts",
      content: "const a = x === y;",
      addedLines: new Set([2]),
    });
    expect(mutations).toEqual([]);
  });

  it("skips candidates that cannot be patched unambiguously", () => {
    const mutations = generateDiffMutations({
      file: "src/lib/a.ts",
      content: "const a = x === y;\nconst b = x === y;",
      addedLines: lines(1, 2),
      maxPerFile: 10,
    });
    expect(mutations.every((m) => m.find !== "x === y")).toBe(true);
  });

  it("enforces maxPerFile and emits stable unique ids", () => {
    const content = "const a = x === y;\nconst b = p && q;\nif (ok) done();";
    const mutations = generateDiffMutations({
      file: "src/lib/a.ts",
      content,
      addedLines: lines(1, 3),
      maxPerFile: 2,
    });
    expect(mutations).toHaveLength(2);
    expect(new Set(mutations.map((m) => m.id)).size).toBe(2);
  });
});

describe("findRelatedTests", () => {
  it("maps source files to tests that import them through an @ path alias", () => {
    expect(findRelatedTests("src/plugins/smart-importer/schema-aware.ts")).toContain(
      "tests/unit/plugins/smart-importer-schema-aware.test.ts",
    );
    expect(findRelatedTests("src/plugins/smart-importer/migration-page.server.ts")).toContain(
      "tests/unit/plugins/smart-importer-permissions.test.ts",
    );
  });

  it("maps top-level source files to tests that import them", () => {
    expect(findRelatedTests("src/hooks.ws.ts")).toContain("tests/unit/auth/ws-mfa-amr.test.ts");
  });
});

describe("parseArgs", () => {
  it("applies defaults", () => {
    const options = parseArgs(["--dry-run"]);
    expect(options.dryRun).toBe(true);
    expect(options.base).toBeNull();
    expect(options.maxPerFile).toBe(3);
    expect(options.max).toBe(12);
    expect(options.report).toBe(".mutation/diff-report.json");
  });

  it("parses inline and space-separated values", () => {
    const options = parseArgs([
      "--base=origin/next",
      "--max",
      "5",
      "--max-per-file=2",
      "--report",
      "reports/mutants.json",
    ]);
    expect(options.base).toBe("origin/next");
    expect(options.max).toBe(5);
    expect(options.maxPerFile).toBe(2);
    expect(options.report).toBe("reports/mutants.json");
  });

  it("supports --no-report and --help", () => {
    expect(parseArgs(["--no-report"]).report).toBeNull();
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  it("rejects malformed values and unknown flags", () => {
    expect(() => parseArgs(["--max=0"])).toThrow("positive integer");
    expect(() => parseArgs(["--max-per-file=abc"])).toThrow("positive integer");
    expect(() => parseArgs(["--wat"])).toThrow("Unknown argument");
    expect(() => parseArgs(["--base"])).toThrow("requires a value");
  });
});
