/**
 * @file tests/unit/scripts/e2e-coverage.test.ts
 * @description Pins the E2E V8→Istanbul coverage pipeline without a browser run.
 *
 * Synthetic V8 coverage + a hand-written source map exercise the full helper
 * chain: raw ingestion/validation, URL→build path mapping, V8 range merging,
 * ast-v8-to-istanbul conversion, `src/**` filtering, Istanbul file/report
 * unions, summary math and CLI empty/malformed/threshold behavior.
 *
 * Features:
 * - Pure tests for `parseRawCoverageFile`, `mergeV8FunctionCoverage`,
 *   `resolveScriptLocalPath`, `mergeIstanbulFileCoverage`, `summarizeCoverage`
 * - Synthetic source-map conversion maps a built chunk back to `src/math.ts`
 * - Temporary-directory CLI tests for missing/empty raw, malformed JSON,
 *   missing sourcemaps, `--allow-empty`, `--merge` and `--min-lines`
 * - Also pins the fixture-side helpers (`isCollectableScriptUrl`, file naming)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  aggregateScriptCoverage,
  computeFileMetrics,
  convertScriptCoverage,
  formatSummary,
  isIncludedSourcePath,
  isRuntimeStubChunk,
  mergeIstanbulFileCoverage,
  mergeReportLayers,
  mergeV8FunctionCoverage,
  parseCliArgs,
  parseCoverageReport,
  parseRawCoverageFile,
  runCli,
  summarizeCoverage,
  toRepoRelativeSourcePath,
  loadRawCoverageDirectory,
  resolveScriptLocalPath,
  type CliIo,
  type IstanbulCoverageReport,
  type IstanbulFileCoverage,
  type RawSourceMap,
} from "../../../scripts/test/e2e-coverage.ts";
import {
  buildRawCoverageFileName,
  filterCollectableEntries,
  isCollectableScriptUrl,
  isE2ECoverageEnabled,
  sanitizeCoverageFilePart,
  type RawCoverageFile,
  type RawV8FunctionCoverage,
  type RawV8ScriptCoverage,
} from "../../../tests/e2e/helpers/coverage.ts";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
} from "./scripts-policy-test-fixtures";

const CODE = [
  "function add(a, b) {",
  "  return a + b;",
  "}",
  "function unused(x) {",
  "  return x * 2;",
  "}",
  "add(1, 2);",
].join("\n");

// Line-start identity mapping: generated line N -> original line N.
const MAPPINGS = "AAAA;AACA;AACA;AACA;AACA;AACA;AACA";

function syntheticFunctions(): RawV8FunctionCoverage[] {
  const addStart = CODE.indexOf("function add");
  const addEnd = CODE.indexOf("\n}", addStart) + 2;
  const unusedStart = CODE.indexOf("function unused");
  const unusedEnd = CODE.indexOf("\n}", unusedStart) + 2;
  return [
    {
      functionName: "",
      isBlockCoverage: false,
      ranges: [{ startOffset: 0, endOffset: CODE.length, count: 1 }],
    },
    {
      functionName: "add",
      isBlockCoverage: true,
      ranges: [{ startOffset: addStart, endOffset: addEnd, count: 1 }],
    },
    {
      functionName: "unused",
      isBlockCoverage: true,
      ranges: [{ startOffset: unusedStart, endOffset: unusedEnd, count: 0 }],
    },
  ];
}

function syntheticSourceMap(): RawSourceMap {
  return {
    version: 3,
    sources: ["../../../../../src/math.ts"],
    sourcesContent: [CODE],
    names: [],
    mappings: MAPPINGS,
  };
}

function makeRawFile(
  entries: RawV8ScriptCoverage[],
  overrides: Partial<RawCoverageFile> = {},
): RawCoverageFile {
  return {
    version: 1,
    project: "chromium",
    testTitle: "synthetic test",
    testFile: "tests/e2e/synthetic.spec.ts",
    testId: "synthetic-id",
    workerIndex: 0,
    retry: 0,
    repeatEachIndex: 0,
    baseURL: "http://127.0.0.1:4173",
    browserName: "chromium",
    collectedAt: "2026-12-23T00:00:00.000Z",
    entries,
    ...overrides,
  };
}

function makeFileCoverage(
  filePath: string,
  lineHits: ReadonlyArray<readonly [line: number, hit: number]>,
  extras: { functions?: readonly number[]; branches?: ReadonlyArray<readonly number[]> } = {},
): IstanbulFileCoverage {
  const statementMap: IstanbulFileCoverage["statementMap"] = {};
  const s: Record<string, number> = {};
  lineHits.forEach(([line, hit], index) => {
    const id = String(index);
    statementMap[id] = {
      start: { line, column: 0 },
      end: { line, column: 1 },
    };
    s[id] = hit;
  });
  const fnMap: IstanbulFileCoverage["fnMap"] = {};
  const f: Record<string, number> = {};
  (extras.functions ?? []).forEach((hit, index) => {
    const id = String(index);
    fnMap[id] = {
      name: `fn${index}`,
      decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
      loc: { start: { line: 1, column: 0 }, end: { line: 2, column: 0 } },
      line: 1,
    };
    f[id] = hit;
  });
  const branchMap: IstanbulFileCoverage["branchMap"] = {};
  const b: Record<string, number[]> = {};
  (extras.branches ?? []).forEach((hits, index) => {
    const id = String(index);
    const locations = hits.map((_, branchIndex) => ({
      start: { line: 1, column: branchIndex },
      end: { line: 1, column: branchIndex + 1 },
    }));
    branchMap[id] = {
      loc: locations[0] ?? {
        start: { line: 1, column: 0 },
        end: { line: 1, column: 1 },
      },
      type: "binary-expr",
      locations,
      line: 1,
    };
    b[id] = [...hits];
  });
  return { path: filePath, statementMap, fnMap, branchMap, s, f, b };
}

function makeIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
    stdout,
    stderr,
  };
}

const makeTempDir = (): string => createPolicyTempWorkspace("svelty-e2e-coverage-");

afterEach(() => {
  cleanupPolicyTempWorkspaces();
});

describe("fixture-side coverage helpers", () => {
  it("enables coverage only with E2E_COVERAGE=true", () => {
    expect(isE2ECoverageEnabled({ E2E_COVERAGE: "true" } as NodeJS.ProcessEnv)).toBe(true);
    expect(isE2ECoverageEnabled({ E2E_COVERAGE: "1" } as NodeJS.ProcessEnv)).toBe(false);
    expect(isE2ECoverageEnabled({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("filters script URLs to collectable http(s)/file entries", () => {
    expect(isCollectableScriptUrl("http://127.0.0.1:4173/_app/immutable/entry/app.js")).toBe(true);
    expect(isCollectableScriptUrl("https://example.test/chunk.js")).toBe(true);
    expect(isCollectableScriptUrl("file:///tmp/chunk.js")).toBe(true);
    expect(isCollectableScriptUrl("")).toBe(false);
    expect(isCollectableScriptUrl("data:text/javascript,void 0")).toBe(false);
    expect(isCollectableScriptUrl("chrome-extension://abc/content.js")).toBe(false);
    expect(isCollectableScriptUrl("extensions::abc")).toBe(false);

    const entries: RawV8ScriptCoverage[] = [
      { url: "http://127.0.0.1:4173/_app/app.js", functions: [] },
      { url: "extensions::devtools", functions: [] },
    ];
    expect(filterCollectableEntries(entries).map((entry) => entry.url)).toEqual([
      "http://127.0.0.1:4173/_app/app.js",
    ]);
  });

  it("builds safe, unique raw file names", () => {
    expect(sanitizeCoverageFilePart("Chromium / CSP: main")).toBe("chromium-csp-main");
    expect(sanitizeCoverageFilePart("   ")).toBe("unknown");
    const name = buildRawCoverageFileName(
      {
        project: "chromium",
        testTitle: "renders /dashboard",
        testId: "abc/def:1",
        workerIndex: 2,
        retry: 1,
        repeatEachIndex: 0,
      },
      7,
      1234,
    );
    expect(name).toBe("chromium-w2-abc-def-1-r1-x0-p1234-7.json");
    expect(name).not.toMatch(/[\\/]/);
  });
});

describe("raw coverage ingestion", () => {
  it("parses a valid raw coverage file and preserves V8 ranges", () => {
    const raw = parseRawCoverageFile(
      JSON.stringify(
        makeRawFile([
          {
            scriptId: "42",
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
        ]),
      ),
    );
    expect(raw.version).toBe(1);
    expect(raw.project).toBe("chromium");
    expect(raw.testTitle).toBe("synthetic test");
    expect(raw.baseURL).toBe("http://127.0.0.1:4173");
    expect(raw.entries).toHaveLength(1);
    expect(raw.entries[0]?.scriptId).toBe("42");
    expect(raw.entries[0]?.functions[1]).toEqual({
      functionName: "add",
      isBlockCoverage: true,
      ranges: expect.arrayContaining([expect.objectContaining({ count: 1 })]),
    });
  });

  it("rejects malformed JSON, wrong versions and bad shapes with file context", () => {
    expect(() => parseRawCoverageFile("{not json", "bad.json")).toThrow(
      /Invalid JSON in bad\.json/,
    );
    expect(() =>
      parseRawCoverageFile(JSON.stringify({ version: 2, entries: [] }), "v2.json"),
    ).toThrow(/unsupported version 2/);
    expect(() => parseRawCoverageFile(JSON.stringify({ version: 1 }), "no-entries.json")).toThrow(
      /entries array/,
    );
    expect(() =>
      parseRawCoverageFile(
        JSON.stringify({
          version: 1,
          entries: [{ url: "http://x/app.js", functions: [{ functionName: "f", ranges: [{}] }] }],
        }),
        "bad-range.json",
      ),
    ).toThrow(/numeric startOffset\/endOffset\/count/);
  });

  it("reads nested raw directories and reports malformed files instead of dropping them", () => {
    const rawDir = makeTempDir();
    const nested = join(rawDir, "worker-1");
    mkdirSync(nested, { recursive: true });
    writeFileSync(
      join(nested, "ok.json"),
      JSON.stringify(makeRawFile([{ url: "http://127.0.0.1:4173/app.js", functions: [] }])),
    );
    writeFileSync(join(nested, "broken.json"), "{broken");
    const loaded = loadRawCoverageDirectory(rawDir);
    expect(loaded.rawFileCount).toBe(2);
    expect(loaded.files).toHaveLength(1);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]).toContain("broken.json");
    expect(loaded.errors[0]).toContain("Invalid JSON");
  });
});

describe("path filtering and mapping", () => {
  it("maps script URLs into the built client directory", () => {
    const buildDir = resolve("/repo/build/client");
    expect(
      resolveScriptLocalPath("http://127.0.0.1:4173/_app/immutable/entry/app.js?v=1", buildDir),
    ).toBe(resolve(buildDir, "_app/immutable/entry/app.js"));
    expect(resolveScriptLocalPath("http://x/app.js", buildDir, "/base")).toBe(
      resolve(buildDir, "app.js"),
    );
    expect(resolveScriptLocalPath("data:text/javascript,1", buildDir)).toBeNull();
    expect(resolveScriptLocalPath("file:///etc/passwd", buildDir)).toBeNull();
    // A root-URL inline script must not resolve to the build directory itself.
    expect(resolveScriptLocalPath("http://127.0.0.1:4173/", buildDir)).toBeNull();
  });

  it("normalizes source paths and filters non-src/excluded files", () => {
    const root = resolve("/repo");
    expect(toRepoRelativeSourcePath("/repo/src/routes/+page.svelte", root)).toBe(
      "src/routes/+page.svelte",
    );
    expect(toRepoRelativeSourcePath("D:\\repo\\src\\utils\\a.ts", root)).toBe("src/utils/a.ts");
    expect(toRepoRelativeSourcePath("src/widgets/button.ts", root)).toBe("src/widgets/button.ts");

    expect(isIncludedSourcePath("src/routes/+page.svelte")).toBe(true);
    expect(isIncludedSourcePath("src/utils/a.ts")).toBe(true);
    expect(isIncludedSourcePath("src/paraglide/messages.js")).toBe(false);
    expect(isIncludedSourcePath("src/types/api.d.ts")).toBe(false);
    expect(isIncludedSourcePath("src/utils/a.test.ts")).toBe(false);
    expect(isIncludedSourcePath("node_modules/pkg/index.js")).toBe(false);
    expect(isIncludedSourcePath("build/client/_app/chunk.js")).toBe(false);
  });

  it("aggregates raw entries by local built file, merging V8 hit counts", () => {
    const buildDir = resolve("/repo/build/client");
    const url = "http://127.0.0.1:4173/_app/immutable/chunks/app.js";
    const first = makeRawFile([
      {
        url,
        functions: [
          {
            functionName: "add",
            isBlockCoverage: true,
            ranges: [{ startOffset: 0, endOffset: 10, count: 1 }],
          },
        ],
      },
      { url: "extensions::internal", functions: [] },
    ]);
    const second = makeRawFile([
      {
        url: "http://localhost:4173/_app/immutable/chunks/app.js",
        functions: [
          {
            functionName: "add",
            isBlockCoverage: true,
            ranges: [{ startOffset: 0, endOffset: 10, count: 2 }],
          },
        ],
      },
    ]);
    const localPath = resolve(buildDir, "_app/immutable/chunks/app.js");
    const result = aggregateScriptCoverage([first, second], buildDir, {
      isFile: (candidate) => candidate === localPath,
    });
    expect(result.skippedNonCollectable).toBe(1);
    expect(result.skippedMissingLocal).toBe(0);
    expect(result.scripts).toHaveLength(1);
    expect(result.scripts[0]?.functions).toEqual([
      {
        functionName: "add",
        isBlockCoverage: true,
        ranges: [{ startOffset: 0, endOffset: 10, count: 3 }],
      },
    ]);
  });

  it("skips root-URL and directory entries instead of treating them as scripts", () => {
    const buildDir = resolve("/repo/build/client");
    const raw = makeRawFile([
      { url: "http://127.0.0.1:4173/", functions: [] },
      { url: "http://127.0.0.1:4173/assets/", functions: [] },
    ]);
    const result = aggregateScriptCoverage([raw], buildDir, { isFile: () => false });
    expect(result.scripts).toEqual([]);
    expect(result.skippedMissingLocal).toBe(2);
  });

  it("merges only matching function structures and sums range counts", () => {
    const merged = mergeV8FunctionCoverage([
      {
        functions: [
          {
            functionName: "f",
            isBlockCoverage: true,
            ranges: [
              { startOffset: 0, endOffset: 20, count: 1 },
              { startOffset: 4, endOffset: 10, count: 2 },
            ],
          },
        ],
      },
      {
        functions: [
          {
            functionName: "f",
            isBlockCoverage: true,
            ranges: [
              { startOffset: 0, endOffset: 20, count: 3 },
              { startOffset: 4, endOffset: 10, count: 4 },
            ],
          },
        ],
      },
    ]);
    expect(merged).toEqual([
      {
        functionName: "f",
        isBlockCoverage: true,
        ranges: [
          { startOffset: 0, endOffset: 20, count: 4 },
          { startOffset: 4, endOffset: 10, count: 6 },
        ],
      },
    ]);
  });
});

describe("V8 to Istanbul conversion", () => {
  it("maps a built chunk and sourcemap back to src/ with covered/uncovered functions", async () => {
    const root = resolve(process.cwd(), "virtual-e2e-root");
    const localPath = join(root, "build", "client", "_app", "immutable", "chunks", "fake.js");
    const report = await convertScriptCoverage({
      localPath,
      code: CODE,
      sourceMap: syntheticSourceMap(),
      functions: syntheticFunctions(),
      root,
    });
    expect(Object.keys(report)).toEqual(["src/math.ts"]);
    const file = report["src/math.ts"]!;
    const metrics = computeFileMetrics(file);
    expect(metrics.functions).toEqual({ total: 2, covered: 1 });
    expect(metrics.lines.total).toBeGreaterThan(0);
    expect(metrics.lines.covered).toBeGreaterThan(0);
    expect(metrics.lines.covered).toBeLessThan(metrics.lines.total);
    expect(Object.values(file.fnMap).map((fn) => fn.name)).toEqual(
      expect.arrayContaining(["add", "unused"]),
    );
  });

  it("sums counts when compatible maps for the same source merge, else keeps the better file", () => {
    const first = makeFileCoverage("src/a.ts", [
      [1, 1],
      [2, 0],
    ]);
    const second = makeFileCoverage("src/a.ts", [
      [1, 0],
      [2, 2],
    ]);
    const merged = mergeIstanbulFileCoverage(first, second);
    expect(merged.s).toEqual({ "0": 1, "1": 2 });
    expect(computeFileMetrics(merged).lines).toEqual({ total: 2, covered: 2 });

    const better = makeFileCoverage("src/a.ts", [
      [1, 1],
      [2, 1],
      [3, 1],
    ]);
    expect(mergeIstanbulFileCoverage(first, better)).toBe(better);
    expect(mergeIstanbulFileCoverage(better, first)).toBe(better);
  });
});

describe("report merge and summary math", () => {
  const report: IstanbulCoverageReport = {
    "src/widgets/button.ts": makeFileCoverage(
      "src/widgets/button.ts",
      [
        [1, 1],
        [2, 0],
      ],
      { functions: [1], branches: [[1, 0]] },
    ),
    "src/routes/page.svelte": makeFileCoverage(
      "src/routes/page.svelte",
      [
        [1, 1],
        [2, 1],
        [3, 0],
      ],
      { functions: [0] },
    ),
    "build/client/app.js": makeFileCoverage("build/client/app.js", [[1, 1]]),
  };

  it("computes lines/functions/branches/statements per file", () => {
    const metrics = computeFileMetrics(report["src/widgets/button.ts"]!);
    expect(metrics).toEqual({
      lines: { total: 2, covered: 1 },
      statements: { total: 2, covered: 1 },
      functions: { total: 1, covered: 1 },
      branches: { total: 2, covered: 1 },
    });
  });

  it("summarizes src/** totals, percentages and top-level areas deterministically", () => {
    const summary = summarizeCoverage(report, {
      generatedAt: "2026-12-23T00:00:00.000Z",
      mode: "e2e",
      rawFiles: 2,
      scriptsConverted: 3,
      scriptsSkipped: 1,
    });
    expect(summary.files).toBe(2);
    expect(summary.totals.lines).toEqual({ total: 5, covered: 3, pct: 60 });
    expect(summary.totals.statements).toEqual({ total: 5, covered: 3, pct: 60 });
    expect(summary.totals.functions).toEqual({ total: 2, covered: 1, pct: 50 });
    expect(summary.totals.branches).toEqual({ total: 2, covered: 1, pct: 50 });
    expect(Object.keys(summary.byArea)).toEqual(["src/routes", "src/widgets"]);
    expect(summary.byArea["src/widgets"]).toEqual({
      files: 1,
      totals: {
        lines: { total: 2, covered: 1, pct: 50 },
        statements: { total: 2, covered: 1, pct: 50 },
        functions: { total: 1, covered: 1, pct: 100 },
        branches: { total: 2, covered: 1, pct: 50 },
      },
    });
    const text = formatSummary(summary);
    expect(text).toContain("E2E coverage (src/**) — 2 files");
    expect(text).toContain("Lines 60.00% (3/5)");
    expect(text).toContain("src/widgets");
  });

  it("merges layers per file by best line ratio, keeping earlier layers on ties", () => {
    const root = resolve("/repo");
    const unit: IstanbulCoverageReport = {
      "/repo/src/shared.ts": makeFileCoverage("/repo/src/shared.ts", [
        [1, 1],
        [2, 0],
      ]),
      "/repo/src/tie.ts": makeFileCoverage("/repo/src/tie.ts", [[1, 1]]),
      "/repo/src/unit-only.ts": makeFileCoverage("/repo/src/unit-only.ts", [[1, 0]]),
    };
    const dom: IstanbulCoverageReport = {
      "/repo/src/shared.ts": makeFileCoverage("/repo/src/shared.ts", [
        [1, 1],
        [2, 1],
      ]),
      "/repo/src/tie.ts": makeFileCoverage("/repo/src/tie.ts", [[1, 1]]),
      "/repo/src/dom-only.svelte": makeFileCoverage("/repo/src/dom-only.svelte", [[1, 1]]),
    };
    const e2e: IstanbulCoverageReport = {
      "src/e2e-only.ts": makeFileCoverage("src/e2e-only.ts", [[1, 1]]),
      "src/unit-only.ts": makeFileCoverage("src/unit-only.ts", [[1, 1]]),
    };
    const merged = mergeReportLayers(
      [
        { name: "unit", report: unit },
        { name: "dom", report: dom },
        { name: "e2e", report: e2e },
      ],
      root,
    );
    expect(Object.keys(merged.report)).toEqual([
      "src/dom-only.svelte",
      "src/e2e-only.ts",
      "src/shared.ts",
      "src/tie.ts",
      "src/unit-only.ts",
    ]);
    expect(merged.stats.files).toBe(5);
    expect(merged.stats.replaced).toBe(2);
    expect(merged.stats.sources).toEqual({
      dom: 2,
      e2e: 2,
      unit: 1,
    });
    expect(computeFileMetrics(merged.report["src/shared.ts"]!).lines).toEqual({
      total: 2,
      covered: 2,
    });
    expect(computeFileMetrics(merged.report["src/tie.ts"]!).lines).toEqual({
      total: 1,
      covered: 1,
    });
    expect(computeFileMetrics(merged.report["src/unit-only.ts"]!).lines).toEqual({
      total: 1,
      covered: 1,
    });
  });

  it("parses existing Istanbul reports and rejects malformed entries", () => {
    const parsed = parseCoverageReport(
      JSON.stringify({
        "/repo/src/a.ts": makeFileCoverage("/repo/src/a.ts", [[1, 1]]),
      }),
      "fixture.json",
    );
    expect(Object.keys(parsed)).toEqual(["/repo/src/a.ts"]);
    expect(() => parseCoverageReport("{bad", "bad.json")).toThrow(/Invalid coverage report/);
    expect(() => parseCoverageReport(JSON.stringify({ a: {} }), "bad-shape.json")).toThrow(
      /needs statementMap and s/,
    );
  });
});

describe("isRuntimeStubChunk", () => {
  it("accepts the real Rollup remote-function re-export shell", () => {
    // Verified against the CI build artifact's chunk (56 bytes, no .map).
    expect(isRuntimeStubChunk('import{n as t}from"./CIXGwYqK.js";export{t as default};\n')).toBe(
      true,
    );
  });

  it("accepts re-export shells with multiple specifiers and multiple clauses", () => {
    expect(isRuntimeStubChunk('import{a,b}from"./x.js";export{a as default,b};')).toBe(true);
    expect(isRuntimeStubChunk('import{a}from"./x.js";import{b}from"./y.js";export{a,b};')).toBe(
      true,
    );
  });

  it("rejects a shell-shaped chunk that also computes anything", () => {
    expect(
      isRuntimeStubChunk('import{n as t}from"./app.js";const x=t();export{x as default};'),
    ).toBe(false);
    expect(isRuntimeStubChunk('import{n as t}from"./app.js";export{t as default};const z=1;')).toBe(
      false,
    );
  });

  it("rejects executable code inside an export list", () => {
    // The export clause is a specifier list, not a wildcard: an assignment, a call or a
    // second statement inside the braces means the chunk computes and must stay fatal.
    expect(isRuntimeStubChunk("export{a=b(),c}")).toBe(false);
    expect(isRuntimeStubChunk("export{a;b}")).toBe(false);
    expect(isRuntimeStubChunk("export{a()};")).toBe(false);
    expect(isRuntimeStubChunk("export{a=b}")).toBe(false);
    expect(isRuntimeStubChunk('import{a}from"./x.js";export{a=b(),c};')).toBe(false);
  });

  it("rejects executable code inside an import clause", () => {
    expect(isRuntimeStubChunk('import{a=b()}from"./x.js";export{a};')).toBe(false);
    expect(isRuntimeStubChunk('import{a;b}from"./x.js";export{a};')).toBe(false);
  });

  it("accepts aliased specifiers and the side-effect import form", () => {
    expect(isRuntimeStubChunk('import{a as b}from"./x.js";export{b};')).toBe(true);
    expect(isRuntimeStubChunk("export{default as x}")).toBe(true);
    expect(isRuntimeStubChunk('import"./DgrK8UCQ.js";')).toBe(true);
  });

  it("never tolerates a re-export shell that declares a sourceMappingURL", () => {
    expect(
      isRuntimeStubChunk(
        'import{n as t}from"./app.js";export{t as default};\n//# sourceMappingURL=shell.js.map\n',
      ),
    ).toBe(false);
  });
});

describe("CLI behavior", () => {
  it("parses options and rejects invalid --min-lines", () => {
    const parsed = parseCliArgs([
      "--merge",
      "--allow-empty",
      "--min-lines=25",
      "--raw-dir=raw",
      "--out=out.json",
    ]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.merge).toBe(true);
    expect(parsed.allowEmpty).toBe(true);
    expect(parsed.minLines).toBe(25);
    expect(parsed.rawDir).toBe("raw");
    expect(parsed.out).toBe("out.json");

    expect(parseCliArgs(["--min-lines=abc"]).errors[0]).toContain("--min-lines must be a number");
    expect(parseCliArgs(["--nope"]).errors).toEqual(["Unknown argument: --nope"]);
  });

  it("fails non-zero on a missing raw directory unless --allow-empty is passed", async () => {
    const root = makeTempDir();
    const missing = makeIo();
    expect(await runCli(["--root", root], missing.io)).toBe(1);
    expect(missing.stderr.join("\n")).toContain("Raw coverage directory not found");
    expect(existsSync(join(root, "coverage-e2e", "coverage-final.json"))).toBe(false);

    const allowed = makeIo();
    expect(await runCli(["--root", root, "--allow-empty"], allowed.io)).toBe(0);
    const outPath = join(root, "coverage-e2e", "coverage-final.json");
    expect(JSON.parse(readFileSync(outPath, "utf8"))).toEqual({});
    const summary = JSON.parse(
      readFileSync(join(root, "coverage-e2e", "coverage-summary.json"), "utf8"),
    ) as { files: number; totals: { lines: { pct: number } } };
    expect(summary.files).toBe(0);
    expect(summary.totals.lines.pct).toBe(0);
  });

  it("reports malformed JSON files with their path and exits non-zero", async () => {
    const root = makeTempDir();
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, "broken.json"), "{broken");
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(1);
    const stderr = captured.stderr.join("\n");
    expect(stderr).toContain("1 malformed raw coverage file(s)");
    expect(stderr).toContain("broken.json");
    expect(stderr).toContain("Invalid JSON in");
    expect(existsSync(join(root, "coverage-e2e", "coverage-final.json"))).toBe(false);
  });

  it("fails with a clear missing-sourcemap error for built app chunks", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "app.js"), CODE);
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          {
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
        ]),
      ),
    );
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(1);
    const stderr = captured.stderr.join("\n");
    expect(stderr).toContain("Missing source maps for 1 built app chunk(s)");
    expect(stderr).toContain("_app/immutable/chunks/app.js");
    expect(stderr).toContain("BUILD_SOURCEMAP=true");
  });

  it("tolerates map-less runtime-stub chunks and reports them as skipped", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "app.js"), CODE);
    writeFileSync(join(chunkDir, "app.js.map"), JSON.stringify(syntheticSourceMap()));
    writeFileSync(join(chunkDir, "stub.js"), "export{load_css,start};");
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          {
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
          { url: "http://127.0.0.1:4173/_app/immutable/chunks/stub.js", functions: [] },
        ]),
      ),
    );
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(0);
    expect(captured.stdout.join("\n")).toContain("Skipped 1 map-less runtime-stub app chunk(s)");
    const summary = JSON.parse(
      readFileSync(join(root, "coverage-e2e", "coverage-summary.json"), "utf8"),
    ) as { scriptsSkipped: number; files: number };
    expect(summary.scriptsSkipped).toBe(1);
    expect(summary.files).toBe(1);
  });

  it("tolerates a pure re-export shell chunk (Rollup remote-function wrapper) and names it as skipped", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "app.js"), CODE);
    writeFileSync(join(chunkDir, "app.js.map"), JSON.stringify(syntheticSourceMap()));
    // Exactly the shape Rollup emits for a lazily imported remote function:
    // no statements of its own, so there is nothing to map.
    const shell = 'import{n as t}from"./CIXGwYqK.js";export{t as default};';
    writeFileSync(join(chunkDir, "shell.js"), shell);
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          {
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
          { url: "http://127.0.0.1:4173/_app/immutable/chunks/shell.js", functions: [] },
        ]),
      ),
    );
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(0);
    expect(captured.stdout.join("\n")).toContain("Skipped 1 map-less runtime-stub app chunk(s)");
    expect(captured.stdout.join("\n")).toContain("shell.js");
    const summary = JSON.parse(
      readFileSync(join(root, "coverage-e2e", "coverage-summary.json"), "utf8"),
    ) as { scriptsSkipped: number; files: number };
    expect(summary.scriptsSkipped).toBe(1);
    expect(summary.files).toBe(1);
  });

  it("keeps a small chunk with its own statements fatal (only a pure re-export shell is a stub)", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "app.js"), CODE);
    writeFileSync(join(chunkDir, "app.js.map"), JSON.stringify(syntheticSourceMap()));
    // Tiny, under the byte cap, but it runs real code -> must stay fatal.
    writeFileSync(
      join(chunkDir, "real.js"),
      'import{n as t}from"./app.js";const x=t();export{x as default};',
    );
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          {
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
          { url: "http://127.0.0.1:4173/_app/immutable/chunks/real.js", functions: [] },
        ]),
      ),
    );
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(1);
    const stderr = captured.stderr.join("\n");
    expect(stderr).toContain("Missing source maps for 1 built app chunk(s)");
    expect(stderr).toContain("_app/immutable/chunks/real.js");
  });

  it("does not tolerate a re-export shell that also declares a sourceMappingURL", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "app.js"), CODE);
    writeFileSync(join(chunkDir, "app.js.map"), JSON.stringify(syntheticSourceMap()));
    writeFileSync(
      join(chunkDir, "shell.js"),
      'import{n as t}from"./app.js";export{t as default};\n//# sourceMappingURL=shell.js.map\n',
    );
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          {
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
          { url: "http://127.0.0.1:4173/_app/immutable/chunks/shell.js", functions: [] },
        ]),
      ),
    );
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(1);
    expect(captured.stderr.join("\n")).toContain("_app/immutable/chunks/shell.js");
  });

  it("still fails when a chunk declares a sourceMappingURL but the map is missing", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "app.js"), `${CODE}\n//# sourceMappingURL=app.js.map\n`);
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          {
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
        ]),
      ),
    );
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(1);
    const stderr = captured.stderr.join("\n");
    expect(stderr).toContain("Missing source maps for 1 built app chunk(s)");
    expect(stderr).toContain("_app/immutable/chunks/app.js");
  });

  it("fails when map-less stubs exceed the app-chunk ratio (build lost its maps)", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    for (let index = 0; index < 6; index += 1) {
      writeFileSync(join(chunkDir, `app${index}.js`), CODE);
      writeFileSync(join(chunkDir, `app${index}.js.map`), JSON.stringify(syntheticSourceMap()));
    }
    writeFileSync(join(chunkDir, "stub1.js"), "export{load_css,start};");
    writeFileSync(
      join(chunkDir, "stub2.js"),
      "var s=class{constructor(){this.window={}}};export{s as JSDOM,s as default};",
    );
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          ...Array.from({ length: 6 }, (_, index) => ({
            url: `http://127.0.0.1:4173/_app/immutable/chunks/app${index}.js`,
            functions: syntheticFunctions(),
          })),
          { url: "http://127.0.0.1:4173/_app/immutable/chunks/stub1.js", functions: [] },
          { url: "http://127.0.0.1:4173/_app/immutable/chunks/stub2.js", functions: [] },
        ]),
      ),
    );
    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(1);
    const stderr = captured.stderr.join("\n");
    expect(stderr).toContain("of the _app/ chunks have no source map");
    expect(stderr).toContain("Missing source maps for 2 built app chunk(s)");
  });

  it("converts synthetic raw coverage end-to-end and enforces --min-lines", async () => {
    const root = makeTempDir();
    const chunkDir = join(root, "build", "client", "_app", "immutable", "chunks");
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "app.js"), CODE);
    writeFileSync(join(chunkDir, "app.js.map"), JSON.stringify(syntheticSourceMap()));
    const rawDir = join(root, "coverage-e2e", "raw");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "test.json"),
      JSON.stringify(
        makeRawFile([
          {
            url: "http://127.0.0.1:4173/_app/immutable/chunks/app.js",
            functions: syntheticFunctions(),
          },
        ]),
      ),
    );

    const captured = makeIo();
    expect(await runCli(["--root", root], captured.io)).toBe(0);
    const report = JSON.parse(
      readFileSync(join(root, "coverage-e2e", "coverage-final.json"), "utf8"),
    ) as IstanbulCoverageReport;
    expect(Object.keys(report)).toEqual(["src/math.ts"]);
    const summary = JSON.parse(
      readFileSync(join(root, "coverage-e2e", "coverage-summary.json"), "utf8"),
    ) as { files: number; totals: { lines: { pct: number } } };
    expect(summary.files).toBe(1);
    const measuredLines = summary.totals.lines.pct;
    expect(measuredLines).toBeGreaterThan(0);
    expect(measuredLines).toBeLessThanOrEqual(100);
    expect(captured.stdout.join("\n")).toContain("E2E coverage written");

    const threshold = makeIo();
    expect(await runCli(["--root", root, "--merge", "--min-lines=99"], threshold.io)).toBe(
      measuredLines < 99 ? 1 : 0,
    );
    if (measuredLines < 99) {
      expect(threshold.stderr.join("\n")).toContain(
        `E2E src/** line coverage ${measuredLines.toFixed(2)}% is below --min-lines=99%`,
      );
    }

    // --merge unions an existing unit report with the E2E report.
    const unitDir = join(root, ".vitest", "coverage");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      join(unitDir, "coverage-final.json"),
      JSON.stringify({
        [resolve(root, "src", "unit-only.ts")]: makeFileCoverage(
          resolve(root, "src", "unit-only.ts"),
          [[1, 1]],
        ),
      }),
    );
    const mergedRun = makeIo();
    expect(await runCli(["--root", root, "--merge"], mergedRun.io)).toBe(0);
    const merged = JSON.parse(
      readFileSync(join(root, "coverage-e2e", "coverage-merged.json"), "utf8"),
    ) as IstanbulCoverageReport;
    expect(Object.keys(merged)).toEqual(["src/math.ts", "src/unit-only.ts"]);
    expect(existsSync(join(root, "coverage-e2e", "coverage-merged-summary.json"))).toBe(true);
  });

  it("fails --min-lines on an empty report when the floor is above zero", async () => {
    const root = makeTempDir();
    const captured = makeIo();
    expect(await runCli(["--root", root, "--allow-empty", "--min-lines=1"], captured.io)).toBe(1);
    expect(captured.stderr.join("\n")).toContain("0.00% is below --min-lines=1%");
  });
});
