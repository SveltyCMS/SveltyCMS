#!/usr/bin/env bun
/**
 * @file scripts/test/e2e-coverage.ts
 * @description Convert raw Chromium V8 E2E coverage into Istanbul coverage for `src/`.
 *
 * Playwright specs (via `tests/e2e/helpers/coverage.ts`, enabled with
 * `E2E_COVERAGE=true`) write one raw JSON file per test under
 * `coverage-e2e/raw/`. This CLI:
 * 1. Ingests and validates every raw file (malformed JSON fails loudly).
 * 2. Maps each script URL to the built client file in `build/client` and merges
 *    V8 function ranges per script across all tests/workers.
 * 3. Converts V8 ranges to Istanbul coverage with `ast-v8-to-istanbul` + `vite`'s
 *    `parseAstAsync`, using the built `.js.map` sourcemaps to resolve `src/` paths.
 * 4. Filters to `src/**` (excluding generated paraglide, declarations, tests) and
 *    writes `coverage-e2e/coverage-final.json` plus a human + JSON summary.
 *
 * Features:
 * - `--merge` unions the E2E report with existing unit/DOM/kernel/extensions/browser
 *   reports at file level (best line ratio per file, matching scripts/merge-coverage.ts)
 *   and writes `coverage-e2e/coverage-merged.json` + summary.
 * - `--min-lines=<n>` optional floor on E2E `src/**` line coverage (no default floor).
 * - `--allow-empty` permits a missing/empty raw directory (writes an empty report, exit 0).
 * - Missing sourcemaps on built app chunks fail with an actionable rebuild hint.
 * - Pure helpers exported for unit tests: raw ingestion, V8 merge, URL->path mapping,
 *   Istanbul file/report merges, metrics and summary math.
 *
 * Usage:
 *   E2E_COVERAGE=true BUILD_SOURCEMAP=true bun run test:e2e
 *   bun run scripts/test/e2e-coverage.ts [--merge] [--min-lines=0] [--allow-empty]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { convert, type Options } from "ast-v8-to-istanbul";
import { parseAstAsync } from "vite";
import {
  RAW_COVERAGE_VERSION,
  isCollectableScriptUrl,
  type RawCoverageFile,
  type RawV8FunctionCoverage,
  type RawV8Range,
  type RawV8ScriptCoverage,
} from "../../tests/e2e/helpers/coverage.ts";

const ROOT = resolve(import.meta.dirname, "../..");

export type MetricKey = "lines" | "statements" | "functions" | "branches";

export interface IstanbulPosition {
  line: number;
  column: number | null;
}

export interface IstanbulRange {
  start: IstanbulPosition;
  end: IstanbulPosition;
}

export interface IstanbulFunctionMapping {
  name: string;
  decl: IstanbulRange;
  loc: IstanbulRange;
  line: number;
}

export interface IstanbulBranchMapping {
  loc: IstanbulRange;
  type: string;
  locations: IstanbulRange[];
  line: number;
}

export interface IstanbulFileCoverage {
  path: string;
  statementMap: Record<string, IstanbulRange>;
  fnMap: Record<string, IstanbulFunctionMapping>;
  branchMap: Record<string, IstanbulBranchMapping>;
  s: Record<string, number>;
  f: Record<string, number>;
  b: Record<string, number[]>;
}

export type IstanbulCoverageReport = Record<string, IstanbulFileCoverage>;

export interface MetricTotals {
  total: number;
  covered: number;
}

export interface CoverageTotals extends MetricTotals {
  pct: number;
}

export interface FileMetrics {
  lines: MetricTotals;
  statements: MetricTotals;
  functions: MetricTotals;
  branches: MetricTotals;
}

export interface AreaCoverageSummary {
  files: number;
  totals: Record<MetricKey, CoverageTotals>;
}

export interface E2ECoverageSummary {
  generatedAt: string;
  mode: "e2e" | "merged";
  files: number;
  totals: Record<MetricKey, CoverageTotals>;
  byArea: Record<string, AreaCoverageSummary>;
  rawFiles?: number;
  scriptsConverted?: number;
  scriptsSkipped?: number;
}

export interface RawSourceMap {
  version: 3;
  file?: string | null;
  sourceRoot?: string;
  sources: Array<string | null>;
  sourcesContent?: Array<string | null>;
  names: string[];
  mappings: string;
  ignoreList?: number[];
}

export interface RawLoadResult {
  files: RawCoverageFile[];
  errors: string[];
  rawFileCount: number;
}

export interface AggregateCoverageResult {
  scripts: Array<{
    localPath: string;
    url: string;
    functions: RawV8FunctionCoverage[];
  }>;
  skippedNonCollectable: number;
  skippedMissingLocal: number;
}

export interface ConversionOptions {
  rawFiles: readonly RawCoverageFile[];
  buildClientDir: string;
  root: string;
}

export interface ConversionResult {
  report: IstanbulCoverageReport;
  scriptsTotal: number;
  scriptsConverted: number;
  scriptsSkipped: number;
  missingSourceMaps: string[];
  /** Map-less `_app/` runtime-stub chunks tolerated instead of failing the gate. */
  skippedStubChunks: string[];
  /** True when the tolerated stub share exceeded STUB_RATIO_MAX (build lost its maps). */
  stubRatioExceeded: boolean;
  errors: string[];
}

export interface NamedCoverageLayer {
  name: string;
  report: IstanbulCoverageReport;
}

export interface MergedCoverageStats {
  files: number;
  sources: Record<string, number>;
  replaced: number;
}

export interface MergedCoverageResult {
  report: IstanbulCoverageReport;
  stats: MergedCoverageStats;
}

export interface CliArguments {
  help: boolean;
  merge: boolean;
  allowEmpty: boolean;
  minLines?: number;
  rawDir?: string;
  out?: string;
  buildDir?: string;
  root?: string;
  errors: string[];
}

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

export const EXISTING_COVERAGE_REPORTS: ReadonlyArray<{ name: string; relativePath: string }> = [
  { name: "unit", relativePath: ".vitest/coverage/coverage-final.json" },
  { name: "dom", relativePath: ".vitest/coverage-dom/coverage-final.json" },
  { name: "kernel", relativePath: ".vitest/coverage-kernel/coverage-final.json" },
  { name: "extensions", relativePath: ".vitest/coverage-extensions/coverage-final.json" },
  { name: "browser", relativePath: ".vitest/coverage-browser/coverage-final.json" },
  { name: "coverage", relativePath: "coverage/coverage-final.json" },
];

// ── Small type guards / formatting ───────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ── Raw ingestion ────────────────────────────────────────────────────────────

function parseV8Range(value: unknown, label: string): RawV8Range {
  if (!isRecord(value)) throw new Error(`${label}: coverage range must be an object`);
  const { startOffset, endOffset, count } = value;
  if (
    typeof startOffset !== "number" ||
    !Number.isFinite(startOffset) ||
    typeof endOffset !== "number" ||
    !Number.isFinite(endOffset) ||
    typeof count !== "number" ||
    !Number.isFinite(count)
  ) {
    throw new Error(`${label}: coverage range needs numeric startOffset/endOffset/count`);
  }
  return { startOffset, endOffset, count };
}

function parseV8Function(value: unknown, label: string): RawV8FunctionCoverage {
  if (!isRecord(value)) throw new Error(`${label}: function coverage must be an object`);
  const functionName = typeof value.functionName === "string" ? value.functionName : "";
  const isBlockCoverage =
    typeof value.isBlockCoverage === "boolean" ? value.isBlockCoverage : false;
  if (!Array.isArray(value.ranges))
    throw new Error(`${label}: function coverage needs a ranges array`);
  return {
    functionName,
    isBlockCoverage,
    ranges: value.ranges.map((range, index) => parseV8Range(range, `${label}.ranges[${index}]`)),
  };
}

function parseV8Script(value: unknown, label: string): RawV8ScriptCoverage {
  if (!isRecord(value)) throw new Error(`${label}: script coverage must be an object`);
  if (typeof value.url !== "string")
    throw new Error(`${label}: script coverage needs a url string`);
  if (!Array.isArray(value.functions)) {
    throw new Error(`${label}: script coverage needs a functions array`);
  }
  const script: RawV8ScriptCoverage = {
    url: value.url,
    functions: value.functions.map((fn, index) =>
      parseV8Function(fn, `${label}.functions[${index}]`),
    ),
  };
  if (typeof value.scriptId === "string") script.scriptId = value.scriptId;
  return script;
}

/** Parse and validate one raw coverage file. Throws a descriptive error on malformed input. */
export function parseRawCoverageFile(text: string, sourceLabel = "raw coverage"): RawCoverageFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${sourceLabel}: ${errorMessage(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid raw coverage in ${sourceLabel}: expected a JSON object`);
  }
  if (parsed.version !== RAW_COVERAGE_VERSION) {
    throw new Error(
      `Invalid raw coverage in ${sourceLabel}: unsupported version ${String(parsed.version)} (expected ${RAW_COVERAGE_VERSION})`,
    );
  }
  if (!Array.isArray(parsed.entries)) {
    throw new Error(`Invalid raw coverage in ${sourceLabel}: expected an entries array`);
  }
  const entries = parsed.entries.map((entry, index) =>
    parseV8Script(entry, `${sourceLabel}.entries[${index}]`),
  );
  const project = typeof parsed.project === "string" ? parsed.project : "unknown";
  const testTitle = typeof parsed.testTitle === "string" ? parsed.testTitle : "unknown";
  const workerIndex = typeof parsed.workerIndex === "number" ? parsed.workerIndex : 0;
  const retry = typeof parsed.retry === "number" ? parsed.retry : 0;
  const repeatEachIndex = typeof parsed.repeatEachIndex === "number" ? parsed.repeatEachIndex : 0;
  const collectedAt = typeof parsed.collectedAt === "string" ? parsed.collectedAt : "";

  return {
    version: RAW_COVERAGE_VERSION,
    project,
    testTitle,
    ...(typeof parsed.testFile === "string" ? { testFile: parsed.testFile } : {}),
    ...(typeof parsed.testId === "string" ? { testId: parsed.testId } : {}),
    workerIndex,
    retry,
    repeatEachIndex,
    ...(typeof parsed.baseURL === "string" ? { baseURL: parsed.baseURL } : {}),
    ...(typeof parsed.browserName === "string" ? { browserName: parsed.browserName } : {}),
    collectedAt,
    entries,
  };
}

/** Recursively list `.json` files under a raw directory, deterministically sorted. */
export function listRawCoverageFiles(rawDir: string): string[] {
  if (!existsSync(rawDir)) return [];
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".json")) found.push(full);
    }
  };
  walk(rawDir);
  return found.sort(byName);
}

/** Load all raw coverage files; malformed files are reported in `errors` (never silently dropped). */
export function loadRawCoverageDirectory(rawDir: string): RawLoadResult {
  const paths = listRawCoverageFiles(rawDir);
  const files: RawCoverageFile[] = [];
  const errors: string[] = [];
  for (const filePath of paths) {
    try {
      files.push(parseRawCoverageFile(readFileSync(filePath, "utf8"), filePath));
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  return { files, errors, rawFileCount: paths.length };
}

// ── V8 merge + path mapping ──────────────────────────────────────────────────

function rangeKey(range: RawV8Range): string {
  return `${range.startOffset}:${range.endOffset}`;
}

function functionKey(fn: RawV8FunctionCoverage): string {
  const rangeSignature = fn.ranges.map(rangeKey).sort(byName).join(",");
  return `${fn.functionName}|${fn.isBlockCoverage ? 1 : 0}|${rangeSignature}`;
}

/**
 * Merge function/range hit counts from several V8 script-coverage snapshots.
 * Structure is deterministic for one script, so matching functions/ranges sum
 * their `count`; ranges are emitted sorted by offset for deterministic output.
 */
export function mergeV8FunctionCoverage(
  scripts: ReadonlyArray<{ functions: readonly RawV8FunctionCoverage[] }>,
): RawV8FunctionCoverage[] {
  const merged = new Map<
    string,
    { functionName: string; isBlockCoverage: boolean; ranges: Map<string, RawV8Range> }
  >();

  for (const script of scripts) {
    for (const fn of script.functions) {
      const key = functionKey(fn);
      let accumulator = merged.get(key);
      if (!accumulator) {
        accumulator = {
          functionName: fn.functionName,
          isBlockCoverage: fn.isBlockCoverage,
          ranges: new Map(),
        };
        merged.set(key, accumulator);
      }
      for (const range of fn.ranges) {
        const keyForRange = rangeKey(range);
        const previous = accumulator.ranges.get(keyForRange);
        if (previous) previous.count += range.count;
        else accumulator.ranges.set(keyForRange, { ...range });
      }
    }
  }

  return [...merged.values()].map((accumulator) => ({
    functionName: accumulator.functionName,
    isBlockCoverage: accumulator.isBlockCoverage,
    ranges: [...accumulator.ranges.values()].sort(
      (a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset,
    ),
  }));
}

/** Merge repeated reports of one script URL into a single script coverage entry. */
export function mergeV8ScriptCoverage(
  scripts: readonly RawV8ScriptCoverage[],
): RawV8ScriptCoverage | null {
  const first = scripts[0];
  if (!first) return null;
  return {
    ...(first.scriptId ? { scriptId: first.scriptId } : {}),
    url: first.url,
    functions: mergeV8FunctionCoverage(scripts),
  };
}

/**
 * Map a browser script URL to its local built file under `build/client`.
 * Returns null for non-collectable URLs and path traversal outside the build root.
 */
export function resolveScriptLocalPath(
  url: string,
  buildClientDir: string,
  basePath = "",
): string | null {
  if (!isCollectableScriptUrl(url)) return null;
  const buildRoot = resolve(buildClientDir);

  let localPath: string;
  if (url.startsWith("file:")) {
    try {
      localPath = resolve(fileURLToPath(url));
    } catch {
      return null;
    }
  } else {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    let relativePath = pathname.replace(/^\/+/, "");
    const normalizedBase = basePath.replace(/^\/+|\/+$/g, "");
    if (
      normalizedBase &&
      (relativePath === normalizedBase || relativePath.startsWith(`${normalizedBase}/`))
    ) {
      relativePath = relativePath.slice(normalizedBase.length).replace(/^\/+/, "");
    }
    localPath = resolve(buildRoot, relativePath);
  }

  const relativeToBuild = normalizeSlashes(relative(buildRoot, localPath));
  // An empty relative path is the build root itself (e.g. a root-URL inline
  // script) — a directory, never a compiled script file.
  if (!relativeToBuild || relativeToBuild.startsWith("..") || isAbsolute(relativeToBuild))
    return null;
  return localPath;
}

export function isAppChunkPath(localPath: string, buildClientDir: string): boolean {
  const relativePath = normalizeSlashes(relative(resolve(buildClientDir), resolve(localPath)));
  return relativePath.startsWith("_app/");
}

/** Largest chunk still tolerated as a SvelteKit/Vite runtime stub (bytes). */
export const RUNTIME_STUB_MAX_BYTES = 2048;
/** Map-less stubs above this share of all `_app/` chunks mean the build lost its maps. */
export const STUB_RATIO_MAX = 0.2;
/** Below this many `_app/` chunks the ratio is not meaningful (small test sets stay tolerant). */
export const STUB_RATIO_MIN_APP_CHUNKS = 8;

/**
 * A pure re-export shell: Rollup emits these when a dynamic `import()` of a
 * SvelteKit remote function resolves to a lazily loaded module that only
 * forwards named exports, e.g.
 * `import{n as t}from"./CIXGwYqK.js";export{t as default};`.
 * The chunk carries no statements of its own — every statement is an import
 * clause or an export list — so Rollup emits no source map for it: there are
 * no mappings to write. The module it re-exports keeps its own `.map`, so the
 * coverage of the real code is still mapped back to `src/`.
 *
 * The check is structural, not one literal shape: split on `;`, drop empties,
 * and require every remaining statement to be an `import …` or `export …`
 * clause. A chunk that computes anything (`const x=…`, `fn()`, …) is rejected
 * and stays fatal.
 */
const IDENT = String.raw`[A-Za-z_$][\w$]*`;
/** `a` or `a as b` — an import/export specifier with an optional alias, nothing else. */
const SPECIFIER = String.raw`${IDENT}(?:\s+as\s+${IDENT})?`;
const CLAUSE_LIST = String.raw`(?:\s*${SPECIFIER}\s*(?:,\s*${SPECIFIER}\s*)*,?\s*)`;
/**
 * `import{a as b,c}from"./x.js"` or the side-effect form `import"./x.js"`. Only specifiers
 * are allowed inside the braces: an `=`, `(`, `;` or any other operator there is a
 * computed expression, not an import clause, and must keep the chunk fatal.
 */
const IMPORT_CLAUSE = new RegExp(
  String.raw`^import\s*\{${CLAUSE_LIST}\}\s*from\s*["'][^"']+["']$|^import\s*["'][^"']+["']$`,
);
/** `export{a as default,b}` — an export *list* of specifiers, never an expression. */
const EXPORT_CLAUSE = new RegExp(String.raw`^export\s*\{${CLAUSE_LIST}\}$`);
function isReexportShell(code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;
  const statements = trimmed
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (statements.length === 0) return false;
  return statements.every((s) => IMPORT_CLAUSE.test(s) || EXPORT_CLAUSE.test(s));
}

/**
 * A map-less `_app/` chunk is a runtime stub when it carries no app code: a tiny
 * SvelteKit/Vite helper (modulepreload, esm-interop, `load_css` re-export, JSDOM
 * shim), an empty chunk, or a pure re-export shell that only forwards exports
 * from another chunk. A chunk that declares its own `//# sourceMappingURL=`
 * is never a stub — the map is declared but missing, which is a broken build.
 */
export function isRuntimeStubChunk(code: string): boolean {
  if (code.includes("sourceMappingURL=")) return false;
  if (Buffer.byteLength(code, "utf8") > RUNTIME_STUB_MAX_BYTES) return false;
  if (code.trim().length === 0) return true;
  if (isReexportShell(code)) return true;
  return /\b(modulepreload|load_css|JSDOM)\b|Symbol\.toStringTag/.test(code);
}

export interface AggregateScriptOptions {
  basePath?: string;
  /** Injectable regular-file check so unit tests stay filesystem-free. */
  isFile?: (path: string) => boolean;
}

/**
 * Group raw script entries by local built file and merge their V8 hit counts.
 * URLs that are not http(s)/file or do not resolve to an existing built file are skipped.
 */
export function aggregateScriptCoverage(
  rawFiles: readonly RawCoverageFile[],
  buildClientDir: string,
  options: AggregateScriptOptions = {},
): AggregateCoverageResult {
  const isFile =
    options.isFile ??
    ((candidate: string) => {
      try {
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
  const basePath = options.basePath ?? "";
  const grouped = new Map<string, RawV8ScriptCoverage[]>();
  let skippedNonCollectable = 0;
  let skippedMissingLocal = 0;

  for (const rawFile of rawFiles) {
    for (const entry of rawFile.entries) {
      if (!isCollectableScriptUrl(entry.url)) {
        skippedNonCollectable += 1;
        continue;
      }
      const localPath = resolveScriptLocalPath(entry.url, buildClientDir, basePath);
      if (!localPath || !isFile(localPath)) {
        skippedMissingLocal += 1;
        continue;
      }
      const list = grouped.get(localPath);
      if (list) list.push(entry);
      else grouped.set(localPath, [entry]);
    }
  }

  const scripts: AggregateCoverageResult["scripts"] = [];
  for (const localPath of [...grouped.keys()].sort(byName)) {
    const entries = grouped.get(localPath) ?? [];
    const merged = mergeV8ScriptCoverage(entries);
    if (!merged) continue;
    const url = entries.map((entry) => entry.url).sort(byName)[0] ?? merged.url;
    scripts.push({ localPath, url, functions: merged.functions });
  }

  return { scripts, skippedNonCollectable, skippedMissingLocal };
}

// ── Source maps + conversion ─────────────────────────────────────────────────

export function parseSourceMap(text: string, label: string): RawSourceMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid source map (${label}): ${errorMessage(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid source map (${label}): expected an object`);
  }
  if (parsed.version !== 3) {
    throw new Error(
      `Invalid source map (${label}): unsupported version ${String(parsed.version)} (expected 3)`,
    );
  }
  if (
    !Array.isArray(parsed.sources) ||
    !parsed.sources.every((source) => typeof source === "string" || source === null)
  ) {
    throw new Error(`Invalid source map (${label}): sources must be an array of strings`);
  }
  if (typeof parsed.mappings !== "string") {
    throw new Error(`Invalid source map (${label}): mappings must be a string`);
  }
  const names =
    Array.isArray(parsed.names) && parsed.names.every((name) => typeof name === "string")
      ? parsed.names
      : [];
  const map: RawSourceMap = {
    version: 3,
    sources: [...parsed.sources],
    names,
    mappings: parsed.mappings,
  };
  if (typeof parsed.file === "string" || parsed.file === null) map.file = parsed.file;
  if (typeof parsed.sourceRoot === "string") map.sourceRoot = parsed.sourceRoot;
  if (Array.isArray(parsed.sourcesContent)) {
    map.sourcesContent = parsed.sourcesContent.map((content) =>
      typeof content === "string" ? content : null,
    );
  }
  if (
    Array.isArray(parsed.ignoreList) &&
    parsed.ignoreList.every((entry) => typeof entry === "number")
  ) {
    map.ignoreList = parsed.ignoreList;
  }
  return map;
}

/** Resolve an external/inline sourcemap for a built script, or null when none exists. */
export function loadSourceMapForScript(localPath: string, code: string): RawSourceMap | null {
  const externalMapPath = `${localPath}.map`;
  if (existsSync(externalMapPath)) {
    return parseSourceMap(readFileSync(externalMapPath, "utf8"), externalMapPath);
  }

  const references = [...code.matchAll(/#\s*sourceMappingURL=([^\s]+)/g)];
  const reference = references.at(-1)?.[1]?.trim();
  if (!reference) return null;

  if (reference.startsWith("data:")) {
    const comma = reference.indexOf(",");
    if (comma < 0) return null;
    const metadata = reference.slice(5, comma);
    const payload = reference.slice(comma + 1);
    const text = metadata.includes(";base64")
      ? Buffer.from(payload, "base64").toString("utf8")
      : decodeURIComponent(payload);
    return parseSourceMap(text, `${localPath} (inline)`);
  }
  if (reference.startsWith("http://") || reference.startsWith("https://")) return null;

  const referencedPath = resolve(dirname(localPath), decodeURIComponent(reference));
  if (!existsSync(referencedPath)) return null;
  return parseSourceMap(readFileSync(referencedPath, "utf8"), referencedPath);
}

/** Normalize an absolute or relative source path to a repo-relative POSIX path. */
export function toRepoRelativeSourcePath(sourcePath: string, root: string): string {
  const normalized = normalizeSlashes(sourcePath);
  if (isAbsolute(sourcePath) || /^[A-Za-z]:\//.test(normalized)) {
    const rel = normalizeSlashes(relative(root, sourcePath));
    if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
    const srcIndex = normalized.lastIndexOf("/src/");
    if (srcIndex >= 0) return normalized.slice(srcIndex + 1);
    return rel;
  }
  const srcIndex = normalized.lastIndexOf("/src/");
  if (srcIndex >= 0) return normalized.slice(srcIndex + 1);
  if (normalized.startsWith("src/")) return normalized;
  return normalized.replace(/^\.\//, "");
}

/** True for `src/**` sources that E2E coverage reports. */
export function isIncludedSourcePath(repoPath: string): boolean {
  const normalized = normalizeSlashes(repoPath).replace(/^\.\//, "");
  if (!normalized.startsWith("src/")) return false;
  if (normalized.startsWith("src/paraglide/")) return false;
  if (normalized.endsWith(".d.ts")) return false;
  if (normalized.endsWith(".test.ts") || normalized.includes("/tests/")) return false;
  return /\.(ts|js|mjs|cjs|svelte)$/.test(normalized);
}

function asNumberRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "number" && Number.isFinite(entry)) out[key] = entry;
  }
  return out;
}

function asBranchRecord(value: unknown): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (Array.isArray(entry) && entry.every((hit) => typeof hit === "number")) {
      out[key] = entry.map((hit) => (typeof hit === "number" ? hit : 0));
    }
  }
  return out;
}

function asRangeMap(value: unknown): Record<string, IstanbulRange> {
  return isRecord(value) ? (value as Record<string, IstanbulRange>) : {};
}

function asFunctionMap(value: unknown): Record<string, IstanbulFunctionMapping> {
  return isRecord(value) ? (value as Record<string, IstanbulFunctionMapping>) : {};
}

function asBranchMap(value: unknown): Record<string, IstanbulBranchMapping> {
  return isRecord(value) ? (value as Record<string, IstanbulBranchMapping>) : {};
}

/** Strip converter-internal `meta` and normalize the path field. */
export function toIstanbulFileCoverage(value: unknown, pathValue: string): IstanbulFileCoverage {
  if (!isRecord(value)) {
    throw new Error(`Invalid Istanbul file coverage entry for ${pathValue}: expected an object`);
  }
  const source = isRecord(value.data) && !("statementMap" in value) ? value.data : value;
  return {
    path: pathValue,
    statementMap: asRangeMap(source.statementMap),
    fnMap: asFunctionMap(source.fnMap),
    branchMap: asBranchMap(source.branchMap),
    s: asNumberRecord(source.s),
    f: asNumberRecord(source.f),
    b: asBranchRecord(source.b),
  };
}

/**
 * Merge two Istanbul file coverages for the same source file.
 * Compatible maps (same statement/function/branch structure) sum hit counts;
 * incompatible maps keep the better line-ratio measurement (ties keep the first).
 */
export function mergeIstanbulFileCoverage(
  existing: IstanbulFileCoverage,
  incoming: IstanbulFileCoverage,
): IstanbulFileCoverage {
  if (structureKey(existing) === structureKey(incoming)) {
    const s: Record<string, number> = {};
    for (const key of new Set([...Object.keys(existing.s), ...Object.keys(incoming.s)])) {
      s[key] = (existing.s[key] ?? 0) + (incoming.s[key] ?? 0);
    }
    const f: Record<string, number> = {};
    for (const key of new Set([...Object.keys(existing.f), ...Object.keys(incoming.f)])) {
      f[key] = (existing.f[key] ?? 0) + (incoming.f[key] ?? 0);
    }
    const b: Record<string, number[]> = {};
    for (const key of new Set([...Object.keys(existing.b), ...Object.keys(incoming.b)])) {
      const left = existing.b[key] ?? [];
      const right = incoming.b[key] ?? [];
      const length = Math.max(left.length, right.length);
      const merged: number[] = [];
      for (let index = 0; index < length; index += 1) {
        merged.push((left[index] ?? 0) + (right[index] ?? 0));
      }
      b[key] = merged;
    }
    return {
      path: existing.path,
      statementMap: existing.statementMap,
      fnMap: existing.fnMap,
      branchMap: existing.branchMap,
      s,
      f,
      b,
    };
  }
  return lineRatio(incoming) > lineRatio(existing) ? incoming : existing;
}

function structureKey(file: IstanbulFileCoverage): string {
  return JSON.stringify([file.statementMap, file.fnMap, file.branchMap]);
}

function countValues(values: readonly number[]): MetricTotals {
  return {
    total: values.length,
    covered: values.filter((value) => value > 0).length,
  };
}

export function computeFileMetrics(file: IstanbulFileCoverage): FileMetrics {
  const statements = countValues(Object.values(file.s ?? {}));
  const functions = countValues(Object.values(file.f ?? {}));
  const branches = countValues(Object.values(file.b ?? {}).flat());

  const lineHits = new Map<number, boolean>();
  for (const [id, statement] of Object.entries(file.statementMap ?? {})) {
    const line: number | undefined = statement?.start?.line;
    if (typeof line !== "number") continue;
    const hit = (file.s?.[id] ?? 0) > 0;
    lineHits.set(line, (lineHits.get(line) ?? false) || hit);
  }
  const lines: MetricTotals = {
    total: lineHits.size,
    covered: [...lineHits.values()].filter(Boolean).length,
  };

  return { lines, statements, functions, branches };
}

function lineRatio(file: IstanbulFileCoverage): number {
  const lines = computeFileMetrics(file).lines;
  return lines.covered / Math.max(1, lines.total);
}

export interface ConvertScriptOptions {
  localPath: string;
  code: string;
  sourceMap: RawSourceMap;
  functions: readonly RawV8FunctionCoverage[];
  root: string;
}

/** Convert one built script's V8 coverage with a source map to repo-relative Istanbul entries. */
export async function convertScriptCoverage(
  options: ConvertScriptOptions,
): Promise<IstanbulCoverageReport> {
  const converted = await convert({
    code: options.code,
    sourceMap: options.sourceMap as Options["sourceMap"],
    coverage: {
      url: pathToFileURL(options.localPath).href,
      functions: options.functions.map((fn) => ({
        functionName: fn.functionName,
        isBlockCoverage: fn.isBlockCoverage,
        ranges: fn.ranges.map((range) => ({ ...range })),
      })),
    },
    ast: parseAstAsync(options.code),
  });

  const report: IstanbulCoverageReport = {};
  for (const [sourcePath, fileCoverage] of Object.entries(converted)) {
    const repoPath = toRepoRelativeSourcePath(sourcePath, options.root);
    if (!isIncludedSourcePath(repoPath)) continue;
    const normalized = toIstanbulFileCoverage(fileCoverage, repoPath);
    const existing = report[repoPath];
    report[repoPath] = existing ? mergeIstanbulFileCoverage(existing, normalized) : normalized;
  }
  return report;
}

/** Aggregate raw files per built script and convert each script once. */
export async function convertRawCoverageToIstanbul(
  options: ConversionOptions,
): Promise<ConversionResult> {
  const aggregated = aggregateScriptCoverage(options.rawFiles, options.buildClientDir);
  const report: IstanbulCoverageReport = {};
  const missingSourceMaps: string[] = [];
  const skippedStubChunks: string[] = [];
  const errors: string[] = [];
  let scriptsConverted = 0;
  let scriptsSkipped = aggregated.skippedNonCollectable + aggregated.skippedMissingLocal;
  let appChunkCount = 0;

  for (const script of aggregated.scripts) {
    const relScript = normalizeSlashes(relative(options.buildClientDir, script.localPath));
    const isAppChunk = isAppChunkPath(script.localPath, options.buildClientDir);
    if (isAppChunk) appChunkCount += 1;
    let code: string;
    try {
      code = readFileSync(script.localPath, "utf8");
    } catch (error) {
      errors.push(`${relScript}: ${errorMessage(error)}`);
      continue;
    }

    let sourceMap: RawSourceMap | null;
    try {
      sourceMap = loadSourceMapForScript(script.localPath, code);
    } catch (error) {
      errors.push(`${relScript}: ${errorMessage(error)}`);
      continue;
    }
    if (!sourceMap) {
      if (!isAppChunk) {
        scriptsSkipped += 1;
      } else if (isRuntimeStubChunk(code)) {
        skippedStubChunks.push(relScript);
      } else {
        missingSourceMaps.push(relScript);
      }
      continue;
    }

    try {
      const converted = await convertScriptCoverage({
        localPath: script.localPath,
        code,
        sourceMap,
        functions: script.functions,
        root: options.root,
      });
      for (const [repoPath, fileCoverage] of Object.entries(converted)) {
        const existing = report[repoPath];
        report[repoPath] = existing
          ? mergeIstanbulFileCoverage(existing, fileCoverage)
          : fileCoverage;
      }
      scriptsConverted += 1;
    } catch (error) {
      errors.push(`${relScript}: failed to convert V8 coverage: ${errorMessage(error)}`);
    }
  }

  const sortedReport: IstanbulCoverageReport = {};
  for (const key of Object.keys(report).sort(byName)) {
    const entry = report[key];
    if (entry) sortedReport[key] = entry;
  }

  // Tolerance for individual stubs must not hide a build that lost its maps:
  // once the map-less stubs exceed STUB_RATIO_MAX of the app chunks they count
  // as missing source maps again.
  const stubRatioExceeded =
    appChunkCount >= STUB_RATIO_MIN_APP_CHUNKS &&
    skippedStubChunks.length / appChunkCount > STUB_RATIO_MAX;
  if (stubRatioExceeded) {
    missingSourceMaps.push(...skippedStubChunks);
    skippedStubChunks.length = 0;
  }

  return {
    report: sortedReport,
    scriptsTotal: aggregated.scripts.length,
    scriptsConverted,
    scriptsSkipped,
    missingSourceMaps: missingSourceMaps.sort(byName),
    skippedStubChunks: skippedStubChunks.sort(byName),
    stubRatioExceeded,
    errors,
  };
}

// ── Report parsing + report merge ────────────────────────────────────────────

/** Parse an Istanbul coverage-final.json object. */
export function parseCoverageReport(text: string, label: string): IstanbulCoverageReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid coverage report (${label}): ${errorMessage(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid coverage report (${label}): expected a JSON object`);
  }
  const report: IstanbulCoverageReport = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!isRecord(value)) {
      throw new Error(`Invalid coverage report (${label}): entry ${key} is not an object`);
    }
    const source = isRecord(value.data) && !("statementMap" in value) ? value.data : value;
    if (!isRecord(source.statementMap) || !isRecord(source.s)) {
      throw new Error(
        `Invalid coverage report (${label}): entry ${key} needs statementMap and s objects`,
      );
    }
    const pathValue = typeof value.path === "string" ? value.path : key;
    report[key] = toIstanbulFileCoverage(value, pathValue);
  }
  return report;
}

export function loadCoverageReportFile(filePath: string, label: string): IstanbulCoverageReport {
  return parseCoverageReport(readFileSync(filePath, "utf8"), label);
}

/**
 * File-level union of coverage layers, deterministic and source-order aware:
 * the higher line ratio wins per file; ties keep the earlier layer. Mirrors the
 * union semantics in `scripts/merge-coverage.ts`.
 */
export function mergeReportLayers(
  layers: readonly NamedCoverageLayer[],
  root: string,
): MergedCoverageResult {
  const union = new Map<string, { file: IstanbulFileCoverage; source: string }>();
  let replaced = 0;

  for (const layer of layers) {
    const entries = Object.entries(layer.report)
      .map(([key, file]) => {
        const normalized = normalizeSlashes(file.path || key);
        const repoKey = toRepoRelativeSourcePath(normalized, root);
        return { key: repoKey, file: { ...file, path: repoKey } };
      })
      .sort((a, b) => byName(a.key, b.key));

    for (const entry of entries) {
      const previous = union.get(entry.key);
      if (!previous) {
        union.set(entry.key, { file: entry.file, source: layer.name });
        continue;
      }
      if (lineRatio(entry.file) > lineRatio(previous.file)) {
        union.set(entry.key, { file: entry.file, source: layer.name });
        replaced += 1;
      }
    }
  }

  const report: IstanbulCoverageReport = {};
  const sources: Record<string, number> = {};
  for (const key of [...union.keys()].sort(byName)) {
    const entry = union.get(key);
    if (!entry) continue;
    report[key] = entry.file;
    sources[entry.source] = (sources[entry.source] ?? 0) + 1;
  }

  const sortedSources: Record<string, number> = {};
  for (const name of Object.keys(sources).sort(byName)) {
    sortedSources[name] = sources[name] ?? 0;
  }

  return {
    report,
    stats: { files: Object.keys(report).length, sources: sortedSources, replaced },
  };
}

// ── Summary math ─────────────────────────────────────────────────────────────

function emptyMetrics(): Record<MetricKey, MetricTotals> {
  return {
    lines: { total: 0, covered: 0 },
    statements: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
  };
}

function addTotals(a: MetricTotals, b: MetricTotals): MetricTotals {
  return { total: a.total + b.total, covered: a.covered + b.covered };
}

function withPct(totals: MetricTotals): CoverageTotals {
  return {
    ...totals,
    pct: totals.total === 0 ? 0 : round2((totals.covered / totals.total) * 100),
  };
}

function withPctMetrics(
  metrics: Record<MetricKey, MetricTotals>,
): Record<MetricKey, CoverageTotals> {
  return {
    lines: withPct(metrics.lines),
    statements: withPct(metrics.statements),
    functions: withPct(metrics.functions),
    branches: withPct(metrics.branches),
  };
}

export interface SummaryOptions {
  generatedAt: string;
  mode: "e2e" | "merged";
  rawFiles?: number;
  scriptsConverted?: number;
  scriptsSkipped?: number;
}

/** Summarize `src/**` files: overall lines/functions/branches/statements + per top-level area. */
export function summarizeCoverage(
  report: IstanbulCoverageReport,
  options: SummaryOptions,
): E2ECoverageSummary {
  const totals = emptyMetrics();
  const areas = new Map<string, { files: number; metrics: Record<MetricKey, MetricTotals> }>();
  let files = 0;

  for (const key of Object.keys(report).sort(byName)) {
    const normalized = normalizeSlashes(key);
    if (!normalized.startsWith("src/")) continue;
    const file = report[key];
    if (!file) continue;
    files += 1;
    const metrics = computeFileMetrics(file);
    for (const metric of ["lines", "statements", "functions", "branches"] as const) {
      totals[metric] = addTotals(totals[metric], metrics[metric]);
    }
    const parts = normalized.split("/");
    const area = parts.length > 2 ? `${parts[0]}/${parts[1]}` : (parts[0] ?? normalized);
    const row = areas.get(area) ?? { files: 0, metrics: emptyMetrics() };
    row.files += 1;
    for (const metric of ["lines", "statements", "functions", "branches"] as const) {
      row.metrics[metric] = addTotals(row.metrics[metric], metrics[metric]);
    }
    areas.set(area, row);
  }

  const byArea: Record<string, AreaCoverageSummary> = {};
  for (const area of [...areas.keys()].sort(byName)) {
    const row = areas.get(area);
    if (!row) continue;
    byArea[area] = { files: row.files, totals: withPctMetrics(row.metrics) };
  }

  return {
    generatedAt: options.generatedAt,
    mode: options.mode,
    files,
    totals: withPctMetrics(totals),
    byArea,
    ...(options.rawFiles !== undefined ? { rawFiles: options.rawFiles } : {}),
    ...(options.scriptsConverted !== undefined
      ? { scriptsConverted: options.scriptsConverted }
      : {}),
    ...(options.scriptsSkipped !== undefined ? { scriptsSkipped: options.scriptsSkipped } : {}),
  };
}

function formatMetricTotals(totals: CoverageTotals): string {
  return `${totals.pct.toFixed(2)}% (${totals.covered}/${totals.total})`;
}

/** Human-readable summary block for the CLI. */
export function formatSummary(summary: E2ECoverageSummary): string {
  const label = summary.mode === "merged" ? "Merged coverage" : "E2E coverage";
  const lines: string[] = [];
  lines.push(`${label} (src/**) — ${summary.files} files`);
  lines.push(
    `Lines ${formatMetricTotals(summary.totals.lines)} · ` +
      `Functions ${formatMetricTotals(summary.totals.functions)} · ` +
      `Branches ${formatMetricTotals(summary.totals.branches)} · ` +
      `Statements ${formatMetricTotals(summary.totals.statements)}`,
  );
  const areas = Object.entries(summary.byArea).sort(([nameA, rowA], [nameB, rowB]) => {
    if (rowB.totals.lines.total !== rowA.totals.lines.total) {
      return rowB.totals.lines.total - rowA.totals.lines.total;
    }
    return byName(nameA, nameB);
  });
  if (areas.length > 0) {
    lines.push("By area (lines):");
    for (const [area, row] of areas) {
      lines.push(
        `  ${row.totals.lines.pct.toFixed(2).padStart(6)}%  ${String(row.totals.lines.total).padStart(6)} lines  ` +
          `${String(row.files).padStart(4)} files  ${area}`,
      );
    }
  }
  return lines.join("\n");
}

// ── CLI ──────────────────────────────────────────────────────────────────────

export function parseCliArgs(argv: readonly string[]): CliArguments {
  const parsed: CliArguments = {
    help: false,
    merge: false,
    allowEmpty: false,
    errors: [],
  };

  const takeValue = (arg: string, index: number): { value?: string; nextIndex: number } => {
    const equals = arg.indexOf("=");
    if (equals >= 0) return { value: arg.slice(equals + 1), nextIndex: index };
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      parsed.errors.push(`Missing value for ${arg}`);
      return { nextIndex: index };
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--merge") {
      parsed.merge = true;
      continue;
    }
    if (arg === "--allow-empty") {
      parsed.allowEmpty = true;
      continue;
    }
    if (arg === "--min-lines" || arg.startsWith("--min-lines=")) {
      const result = takeValue(arg, index);
      index = result.nextIndex;
      if (result.value !== undefined) {
        const numeric = Number(result.value);
        if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) {
          parsed.errors.push(
            `--min-lines must be a number between 0 and 100 (got ${result.value})`,
          );
        } else {
          parsed.minLines = numeric;
        }
      }
      continue;
    }
    if (arg === "--raw-dir" || arg.startsWith("--raw-dir=")) {
      const result = takeValue(arg, index);
      index = result.nextIndex;
      if (result.value !== undefined) parsed.rawDir = result.value;
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=")) {
      const result = takeValue(arg, index);
      index = result.nextIndex;
      if (result.value !== undefined) parsed.out = result.value;
      continue;
    }
    if (arg === "--build-dir" || arg.startsWith("--build-dir=")) {
      const result = takeValue(arg, index);
      index = result.nextIndex;
      if (result.value !== undefined) parsed.buildDir = result.value;
      continue;
    }
    if (arg === "--root" || arg.startsWith("--root=")) {
      const result = takeValue(arg, index);
      index = result.nextIndex;
      if (result.value !== undefined) parsed.root = result.value;
      continue;
    }
    parsed.errors.push(`Unknown argument: ${arg}`);
  }

  return parsed;
}

export function usage(): string {
  return [
    "Usage: bun run scripts/test/e2e-coverage.ts [options]",
    "",
    "Converts coverage-e2e/raw JSON files (written by E2E_COVERAGE=true Playwright runs)",
    "through build/client sourcemaps into coverage-e2e/coverage-final.json.",
    "",
    "Options:",
    "  --merge             Union E2E with existing unit/DOM/etc. reports (best line ratio per file)",
    "                      and write coverage-e2e/coverage-merged.json + summary",
    "  --min-lines=<n>     Fail when E2E src/** line coverage is below n% (0-100, no default floor)",
    "  --allow-empty       Write an empty report and exit 0 when no raw coverage exists",
    "  --raw-dir=<path>    Raw coverage directory (default: coverage-e2e/raw)",
    "  --out=<path>        Istanbul report output (default: coverage-e2e/coverage-final.json)",
    "  --build-dir=<path>  Built client directory (default: build/client)",
    "  --root=<path>       Repository root (default: this checkout)",
    "  --help              Show this help",
  ].join("\n");
}

function displayPath(path: string, root: string): string {
  const rel = normalizeSlashes(relative(root, path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return normalizeSlashes(path);
  return rel;
}

function writeJsonFile(path: string, value: unknown, pretty = false): void {
  mkdirSync(dirname(path), { recursive: true });
  const serialized = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  writeFileSync(path, `${serialized}\n`, "utf8");
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.help) {
    io.stdout(usage());
    return 0;
  }
  if (args.errors.length > 0) {
    for (const error of args.errors) io.stderr(`❌ ${error}`);
    io.stderr("");
    io.stderr(usage());
    return 1;
  }

  const root = args.root ? resolve(args.root) : ROOT;
  const rawDir = args.rawDir ? resolve(root, args.rawDir) : join(root, "coverage-e2e", "raw");
  const outPath = args.out
    ? resolve(root, args.out)
    : join(root, "coverage-e2e", "coverage-final.json");
  const buildClientDir = args.buildDir
    ? resolve(root, args.buildDir)
    : join(root, "build", "client");

  const loaded = loadRawCoverageDirectory(rawDir);
  if (loaded.errors.length > 0) {
    io.stderr(
      `❌ ${loaded.errors.length} malformed raw coverage file(s) in ${displayPath(rawDir, root)}:`,
    );
    for (const error of loaded.errors) io.stderr(`   - ${error}`);
    return 1;
  }

  const rawEmpty = loaded.files.length === 0;
  let report: IstanbulCoverageReport = {};
  let summary: E2ECoverageSummary;
  let scriptsConverted = 0;
  let scriptsSkipped = 0;

  if (rawEmpty) {
    const message = existsSync(rawDir)
      ? `No raw coverage JSON files found in ${displayPath(rawDir, root)}.`
      : `Raw coverage directory not found: ${displayPath(rawDir, root)}.`;
    if (!args.allowEmpty) {
      io.stderr(`❌ ${message}`);
      io.stderr(
        "   Run E2E with E2E_COVERAGE=true against a build produced with BUILD_SOURCEMAP=true, " +
          "or pass --allow-empty to write an empty report.",
      );
      return 1;
    }
    io.stdout(`⚠️  ${message} Writing an empty report (--allow-empty).`);
  } else {
    if (!existsSync(buildClientDir) || !statSync(buildClientDir).isDirectory()) {
      io.stderr(`❌ Build output directory not found: ${displayPath(buildClientDir, root)}`);
      io.stderr(
        "   E2E coverage maps built chunks through sourcemaps. Build first with " +
          "`BUILD_SOURCEMAP=true bun run build` (or `BUILD_SOURCEMAP=true COMPILE_ALL_ADAPTERS=true bun run build`).",
      );
      return 1;
    }

    const conversion = await convertRawCoverageToIstanbul({
      rawFiles: loaded.files,
      buildClientDir,
      root,
    });

    if (conversion.errors.length > 0) {
      io.stderr(`❌ ${conversion.errors.length} script conversion error(s):`);
      for (const error of conversion.errors) io.stderr(`   - ${error}`);
      return 1;
    }
    if (conversion.stubRatioExceeded) {
      io.stderr(
        `❌ More than ${Math.round(STUB_RATIO_MAX * 100)} % of the _app/ chunks have no source map — ` +
          "the build lost its maps (BUILD_SOURCEMAP=true missing?).",
      );
    }
    if (conversion.missingSourceMaps.length > 0) {
      io.stderr(
        `❌ Missing source maps for ${conversion.missingSourceMaps.length} built app chunk(s):`,
      );
      for (const chunk of conversion.missingSourceMaps.slice(0, 10)) io.stderr(`   - ${chunk}`);
      if (conversion.missingSourceMaps.length > 10) {
        io.stderr(`   ... and ${conversion.missingSourceMaps.length - 10} more`);
      }
      io.stderr(
        "   Rebuild with `BUILD_SOURCEMAP=true` (CI: `BUILD_SOURCEMAP=true bun run build`) " +
          "so coverage maps back to src/.",
      );
      return 1;
    }

    report = conversion.report;
    scriptsConverted = conversion.scriptsConverted;
    scriptsSkipped = conversion.scriptsSkipped + conversion.skippedStubChunks.length;

    if (conversion.skippedStubChunks.length > 0) {
      const listed = conversion.skippedStubChunks.slice(0, 5).join(", ");
      const rest = conversion.skippedStubChunks.length - 5;
      io.stdout(
        `⚠️  Skipped ${conversion.skippedStubChunks.length} map-less runtime-stub app chunk(s) ` +
          `(no sourceMappingURL, <= ${RUNTIME_STUB_MAX_BYTES} bytes): ${listed}` +
          (rest > 0 ? `, +${rest} more` : ""),
      );
    }

    if (Object.keys(report).length === 0) {
      if (!args.allowEmpty) {
        io.stderr(
          `❌ No src/** coverage mapped from ${loaded.files.length} raw file(s) ` +
            `(${conversion.scriptsConverted} built script(s) converted, ${conversion.scriptsTotal} matched).`,
        );
        io.stderr(
          "   Ensure the E2E run used the preview build (not the Vite dev server) and its " +
            "sourcemaps point into src/.",
        );
        return 1;
      }
      io.stdout(
        "⚠️  Raw coverage converted to zero src/** files; writing an empty report (--allow-empty).",
      );
    }
  }

  summary = summarizeCoverage(report, {
    generatedAt: new Date().toISOString(),
    mode: "e2e",
    rawFiles: loaded.files.length,
    scriptsConverted,
    scriptsSkipped,
  });

  writeJsonFile(outPath, report);
  const summaryPath = join(dirname(outPath), "coverage-summary.json");
  writeJsonFile(summaryPath, summary, true);

  io.stdout(
    `✅ E2E coverage written: ${displayPath(outPath, root)} ` +
      `(${summary.files} src files · ${loaded.files.length} raw files · ` +
      `${scriptsConverted} scripts converted · ${scriptsSkipped} skipped)`,
  );
  io.stdout(formatSummary(summary));

  if (args.merge) {
    const layers: NamedCoverageLayer[] = [];
    for (const candidate of EXISTING_COVERAGE_REPORTS) {
      const candidatePath = join(root, candidate.relativePath);
      if (!existsSync(candidatePath)) continue;
      try {
        layers.push({
          name: candidate.name,
          report: loadCoverageReportFile(candidatePath, candidatePath),
        });
      } catch (error) {
        io.stderr(`❌ ${errorMessage(error)}`);
        return 1;
      }
    }
    if (layers.length === 0) {
      io.stdout(
        "ℹ️  No existing unit/DOM coverage reports found; --merge writes the E2E-only union.",
      );
    }
    layers.push({ name: "e2e", report });
    const merged = mergeReportLayers(layers, root);
    const mergedSummary = summarizeCoverage(merged.report, {
      generatedAt: new Date().toISOString(),
      mode: "merged",
    });
    const mergedPath = join(dirname(outPath), "coverage-merged.json");
    const mergedSummaryPath = join(dirname(outPath), "coverage-merged-summary.json");
    writeJsonFile(mergedPath, merged.report);
    writeJsonFile(mergedSummaryPath, mergedSummary, true);
    const layerLabel = Object.entries(merged.stats.sources)
      .map(([name, count]) => `${name}=${count}`)
      .join(", ");
    io.stdout(
      `✅ Merged coverage written: ${displayPath(mergedPath, root)} ` +
        `(${merged.stats.files} files; per-file sources: ${layerLabel || "none"})`,
    );
    io.stdout(formatSummary(mergedSummary));
  }

  if (args.minLines !== undefined) {
    const actual = summary.totals.lines.pct;
    if (actual < args.minLines) {
      io.stderr(
        `❌ E2E src/** line coverage ${actual.toFixed(2)}% is below --min-lines=${args.minLines}%`,
      );
      return 1;
    }
    io.stdout(
      `✅ E2E src/** line coverage ${actual.toFixed(2)}% meets --min-lines=${args.minLines}%`,
    );
  }

  return 0;
}

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
