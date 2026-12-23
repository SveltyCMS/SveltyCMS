#!/usr/bin/env bun
/**
 * @file scripts/check/check-integration-status-strictness.ts
 * @description Ratchet gate against loose HTTP status assertions in API integration tests.
 *
 * A security negative test written as `expect([401, 403]).toContain(res.status)`
 * cannot distinguish a real auth rejection from a 404/missing-resource accident.
 * The hardened `tests/integration/api/security-negative.test.ts` pinned exact
 * codes; this gate stops the loose pattern from creeping back into the rest of
 * `tests/integration/api/`.
 *
 * Detection is AST-based (TypeScript parser) and deliberately narrow: an
 * `expect(<array literal | array variable>).toContain(<expr containing .status>)`
 * call. Exact `.toBe(403)` assertions, `toContain` over non-status values, and
 * comments/string fixtures are ignored.
 *
 * Baseline semantics (`scripts/check/baselines/integration-status-strictness.json`):
 * - per-file counts, sorted keys, plus a metadata `total`
 * - any file's count increasing — or a new file with a loose assertion — fails
 * - counts dropping are allowed (and encouraged)
 * - `--update` snapshots current counts; use it only after reviewing the change
 *   (it can raise counts if new loose assertions exist, so raise deliberately)
 *
 * Usage:
 *   bun run scripts/check/check-integration-status-strictness.ts [--check]
 *   bun run scripts/check/check-integration-status-strictness.ts --update
 *
 * Exit: 0 when counts are at or below baseline (or after `--update`), 1 otherwise.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as ts from "typescript";

/** Directory scanned, relative to the repository root. */
export const INTEGRATION_API_DIR = "tests/integration/api";

/** Default baseline path, relative to the repository root. */
export const DEFAULT_BASELINE_PATH = "scripts/check/baselines/integration-status-strictness.json";

const BASELINE_DESCRIPTION =
  "Per-file loose status assertions in tests/integration/api (expect([..]).toContain(*.status)). Ratchet: counts may drop, never rise.";

export interface LooseStatusAssertion {
  /** Repo-relative, forward-slash path. */
  file: string;
  /** 1-based line of the assertion. */
  line: number;
  /** Collapsed assertion text for the report. */
  assertion: string;
}

export interface IntegrationStatusStrictnessBaseline {
  version: 1;
  description: string;
  total: number;
  files: Record<string, number>;
}

export interface StrictnessOffense {
  file: string;
  line?: number;
  message: string;
}

export interface StrictnessComparison {
  ok: boolean;
  offenses: StrictnessOffense[];
  improved: Array<{ file: string; baseline: number; current: number }>;
}

export interface IntegrationStatusStrictnessResult {
  exitCode: number;
  updated: boolean;
  baselinePath: string;
  baseline: IntegrationStatusStrictnessBaseline;
  current: IntegrationStatusStrictnessBaseline;
  findings: LooseStatusAssertion[];
  offenses: StrictnessOffense[];
  improved: Array<{ file: string; baseline: number; current: number }>;
  missingBaseline: boolean;
}

export interface IntegrationStatusStrictnessOptions {
  /** Repository root. Defaults to `process.cwd()`. */
  rootDir?: string;
  /** Baseline path (absolute, or relative to `rootDir`). */
  baselinePath?: string;
  /** Write current counts to the baseline instead of comparing. */
  update?: boolean;
}

/** Collapse whitespace and trim a source snippet for display. */
function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isExpectCall(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee) && callee.text === "expect") return true;
  if (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "soft" &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "expect"
  ) {
    return true;
  }
  return false;
}

/** True when the expression reads a `.status` property anywhere in its tree. */
function referencesStatus(node: ts.Node): boolean {
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === "status"
  ) {
    return true;
  }
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === "status"
  ) {
    return true;
  }
  let found = false;
  node.forEachChild((child) => {
    if (!found && referencesStatus(child)) found = true;
  });
  return found;
}

/** Local identifiers initialized with an array literal (e.g. `validStatuses = [...]`). */
function collectArrayVariables(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isArrayLiteralExpression(unwrapExpression(node.initializer))
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

/**
 * Pure core: find loose status assertions in one test source string.
 *
 * Matches `expect([200, 201]).toContain(res.status)` (including a second message
 * argument, multi-line calls, optional chaining, and array variables declared as
 * array literals). Exact `.toBe(...)` checks and non-status `toContain` calls
 * are not reported.
 */
export function findLooseStatusAssertions(
  content: string,
  file = "<source>",
): LooseStatusAssertion[] {
  const sourceFile = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const arrayVariables = collectArrayVariables(sourceFile);
  const findings: LooseStatusAssertion[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "toContain" &&
      node.arguments.length > 0
    ) {
      const target = node.arguments[0];
      const receiver = unwrapExpression(node.expression.expression);
      let isAcceptedStatusList = false;
      if (ts.isCallExpression(receiver) && isExpectCall(receiver)) {
        const accepted = receiver.arguments[0]
          ? unwrapExpression(receiver.arguments[0])
          : undefined;
        if (accepted && ts.isArrayLiteralExpression(accepted)) {
          isAcceptedStatusList = true;
        } else if (accepted && ts.isIdentifier(accepted) && arrayVariables.has(accepted.text)) {
          isAcceptedStatusList = true;
        }
      }

      if (isAcceptedStatusList && target && referencesStatus(target)) {
        const start = node.getStart(sourceFile);
        const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1;
        findings.push({
          file,
          line,
          assertion: flatten(node.getText(sourceFile)).slice(0, 180),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return findings.sort((left, right) => left.line - right.line);
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function collectTestFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Scan `tests/integration/api/**` under `rootDir` and return every loose assertion. */
export function scanIntegrationApiStatusAssertions(
  rootDir = process.cwd(),
): LooseStatusAssertion[] {
  const root = resolve(rootDir);
  const apiDir = join(root, ...INTEGRATION_API_DIR.split("/"));
  const findings: LooseStatusAssertion[] = [];
  for (const absolute of collectTestFiles(apiDir).sort()) {
    const file = toPosix(relative(root, absolute));
    const content = readFileSync(absolute, "utf8");
    findings.push(...findLooseStatusAssertions(content, file));
  }
  return findings;
}

/** Build a sorted, metadata-bearing baseline snapshot from findings. */
export function buildIntegrationStatusStrictnessBaseline(
  findings: readonly LooseStatusAssertion[],
): IntegrationStatusStrictnessBaseline {
  const counts = new Map<string, number>();
  for (const finding of findings) {
    counts.set(finding.file, (counts.get(finding.file) ?? 0) + 1);
  }
  const files: Record<string, number> = {};
  for (const file of [...counts.keys()].sort()) {
    files[file] = counts.get(file) ?? 0;
  }
  return {
    version: 1,
    description: BASELINE_DESCRIPTION,
    total: findings.length,
    files,
  };
}

/** Parse and validate a baseline document; returns null when malformed. */
export function parseIntegrationStatusStrictnessBaseline(
  raw: string,
): IntegrationStatusStrictnessBaseline | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !record.files || typeof record.files !== "object") return null;
  const files: Record<string, number> = {};
  for (const [file, value] of Object.entries(record.files as Record<string, unknown>)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
    files[file] = value;
  }
  const total =
    typeof record.total === "number" && Number.isInteger(record.total) && record.total >= 0
      ? record.total
      : Object.values(files).reduce((sum, count) => sum + count, 0);
  return {
    version: 1,
    description: typeof record.description === "string" ? record.description : BASELINE_DESCRIPTION,
    total,
    files,
  };
}

/** Compare current findings against the baseline; fails on per-file increases or new files. */
export function compareIntegrationStatusStrictness(
  baseline: IntegrationStatusStrictnessBaseline,
  findings: readonly LooseStatusAssertion[],
): StrictnessComparison {
  const current = buildIntegrationStatusStrictnessBaseline(findings);
  const offenses: StrictnessOffense[] = [];
  const improved: Array<{ file: string; baseline: number; current: number }> = [];
  const findingsByFile = new Map<string, LooseStatusAssertion[]>();
  for (const finding of findings) {
    const list = findingsByFile.get(finding.file) ?? [];
    list.push(finding);
    findingsByFile.set(finding.file, list);
  }

  const allFiles = new Set([...Object.keys(baseline.files), ...Object.keys(current.files)]);
  for (const file of [...allFiles].sort()) {
    const baseCount = baseline.files[file] ?? 0;
    const currentCount = current.files[file] ?? 0;
    if (currentCount < baseCount) {
      improved.push({ file, baseline: baseCount, current: currentCount });
      continue;
    }
    if (currentCount <= baseCount) continue;

    const fileFindings = findingsByFile.get(file) ?? [];
    if (baseCount === 0 && !(file in baseline.files)) {
      offenses.push({
        file,
        message: `new file introduces ${currentCount} loose status assertion(s) (baseline has none)`,
      });
    } else {
      offenses.push({
        file,
        message: `loose status assertions increased from ${baseCount} to ${currentCount}`,
      });
    }
    for (const finding of fileFindings) {
      offenses.push({
        file,
        line: finding.line,
        message: finding.assertion,
      });
    }
  }

  return { ok: offenses.length === 0, offenses, improved };
}

function writeBaselineFile(
  baselinePath: string,
  baseline: IntegrationStatusStrictnessBaseline,
): void {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
}

/**
 * Full check/update run. Exported so unit tests can exercise `--update` and the
 * ratchet against temporary repositories without spawning the CLI.
 */
export function runIntegrationStatusStrictness(
  options: IntegrationStatusStrictnessOptions = {},
): IntegrationStatusStrictnessResult {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const baselinePath = options.baselinePath
    ? resolve(rootDir, options.baselinePath)
    : join(rootDir, DEFAULT_BASELINE_PATH);
  const findings = scanIntegrationApiStatusAssertions(rootDir);
  const current = buildIntegrationStatusStrictnessBaseline(findings);

  if (options.update) {
    writeBaselineFile(baselinePath, current);
    return {
      exitCode: 0,
      updated: true,
      baselinePath,
      baseline: current,
      current,
      findings,
      offenses: [],
      improved: [],
      missingBaseline: false,
    };
  }

  if (!existsSync(baselinePath)) {
    return {
      exitCode: 1,
      updated: false,
      baselinePath,
      baseline: buildIntegrationStatusStrictnessBaseline([]),
      current,
      findings,
      offenses: [],
      improved: [],
      missingBaseline: true,
    };
  }

  const baseline = parseIntegrationStatusStrictnessBaseline(readFileSync(baselinePath, "utf8"));
  if (!baseline) {
    return {
      exitCode: 1,
      updated: false,
      baselinePath,
      baseline: buildIntegrationStatusStrictnessBaseline([]),
      current,
      findings,
      offenses: [{ file: baselinePath, message: "baseline file is malformed" }],
      improved: [],
      missingBaseline: false,
    };
  }

  const comparison = compareIntegrationStatusStrictness(baseline, findings);
  return {
    exitCode: comparison.ok ? 0 : 1,
    updated: false,
    baselinePath,
    baseline,
    current,
    findings,
    offenses: comparison.offenses,
    improved: comparison.improved,
    missingBaseline: false,
  };
}

/** CLI entry point: parses `--check`, `--update`, `--baseline=<path>`. */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const args = argv.slice();
  const update = args.includes("--update");
  const baselineArg = args.find((arg) => arg.startsWith("--baseline="));
  const baselinePath = baselineArg ? baselineArg.slice("--baseline=".length) : undefined;
  const result = runIntegrationStatusStrictness({ baselinePath, update });
  const displayPath = toPosix(relative(process.cwd(), result.baselinePath)) || result.baselinePath;
  const fileCount = Object.keys(result.current.files).length;

  if (result.updated) {
    console.log(
      `✅ Updated integration status strictness baseline at ${displayPath} ` +
        `(${result.current.total} loose assertion(s) across ${fileCount} file(s)).`,
    );
    return 0;
  }

  if (result.missingBaseline) {
    console.error(
      `❌ Integration status strictness baseline not found at ${displayPath}.\n` +
        `   Run: bun run scripts/check/check-integration-status-strictness.ts --update`,
    );
    return 1;
  }

  if (result.exitCode !== 0) {
    console.error(
      `❌ Integration status strictness ratchet failed — ${result.current.total} loose status ` +
        `assertion(s) across ${fileCount} file(s) vs baseline ${result.baseline.total}:`,
    );
    for (const offense of result.offenses) {
      if (offense.line !== undefined) {
        console.error(`   - ${offense.file}:${offense.line} — ${offense.message}`);
      } else {
        console.error(`   - ${offense.file} — ${offense.message}`);
      }
    }
    console.error(
      `\n   Replace each loose check with the exact expected status (.toBe(...)) or an explicit` +
        `\n   documented contract. If the addition/raise is intentional and reviewed, snapshot` +
        `\n   the current counts with: bun run scripts/check/check-integration-status-strictness.ts --update`,
    );
    return 1;
  }

  for (const improvement of result.improved) {
    console.log(
      `  ↓ ${improvement.file}: ${improvement.baseline} → ${improvement.current} loose assertion(s)` +
        ` (run --update to lower the baseline)`,
    );
  }
  console.log(
    `✅ Integration status strictness ratchet passed (${result.current.total} loose assertion(s) ` +
      `across ${fileCount} file(s); baseline ${result.baseline.total}).`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
