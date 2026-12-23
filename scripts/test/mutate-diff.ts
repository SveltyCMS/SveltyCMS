#!/usr/bin/env bun
/**
 * @file scripts/test/mutate-diff.ts
 * @description Diff-driven mutation gate: generate mechanical mutants on the
 * lines a push adds to `src/**` and require the related unit tests to kill
 * them.
 *
 * The curated pool in `scripts/test/mutate-core.ts` only knows its hand-listed
 * seams, so new logic is never mutated by it. This gate closes the gap: for
 * every changed source file it derives mutants from the TypeScript AST on the
 * added lines only, maps the file to its related unit tests and runs each
 * mutant through the same persistent Vitest runner (`runMutationPool`). A
 * surviving mutant (or a changed file without any related unit test) fails the
 * gate.
 *
 * Only added lines are touched, and only added lines carry a mutant — existing
 * code that already survived the curated pool does not change this verdict.
 *
 * Usage:
 *   bun run scripts/test/mutate-diff.ts --dry-run
 *   bun run scripts/test/mutate-diff.ts --base=origin/next --max-per-file=3 --max=12
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  ROOT,
  collectAddedLines,
  git,
  patchTargetAdditions,
  resolveDiffBase,
} from "./lib/diff-scope.ts";
import {
  MUTATIONS,
  SECURITY_TARGETS,
  type Mutation,
  type Outcome,
  type Status,
  runMutationPool,
} from "./mutate-core.ts";

const DEFAULT_REPORT_PATH = ".mutation/diff-report.json";
const DEFAULT_MAX_PER_FILE = 3;
const DEFAULT_MAX_TOTAL = 12;

export type MutantKind = "comparison" | "logical" | "await" | "condition" | "negation";

export interface GeneratedMutation extends Mutation {
  /** 1-based line in the changed file the mutation targets. */
  line: number;
  /** Mechanical rule that produced the mutant. */
  kind: MutantKind;
}

interface Candidate {
  start: number;
  end: number;
  kind: MutantKind;
  label: string;
  replacement: string;
}

/** Operator flips that are semantically meaningful for coverage (no arithmetic noise). */
const OPERATOR_SWAPS: ReadonlyMap<ts.SyntaxKind, string> = new Map([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, "!=="],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, "==="],
  [ts.SyntaxKind.EqualsEqualsToken, "!="],
  [ts.SyntaxKind.ExclamationEqualsToken, "=="],
  [ts.SyntaxKind.LessThanToken, ">="],
  [ts.SyntaxKind.LessThanEqualsToken, ">"],
  [ts.SyntaxKind.GreaterThanToken, "<="],
  [ts.SyntaxKind.GreaterThanEqualsToken, "<"],
  [ts.SyntaxKind.AmpersandAmpersandToken, "||"],
  [ts.SyntaxKind.BarBarToken, "&&"],
]);

const KIND_PRIORITY: Record<MutantKind, number> = {
  comparison: 0,
  logical: 1,
  await: 2,
  condition: 3,
  negation: 4,
};

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function collectCandidates(
  sourceFile: ts.SourceFile,
  content: string,
  addedLines: ReadonlySet<number>,
): Candidate[] {
  const candidates: Candidate[] = [];
  const lineOf = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)) {
      const replacementOperator = OPERATOR_SWAPS.get(node.operatorToken.kind);
      if (replacementOperator !== undefined && addedLines.has(lineOf(node))) {
        const start = node.getStart(sourceFile);
        const operatorStart = node.operatorToken.getStart(sourceFile);
        const operatorEnd = node.operatorToken.getEnd();
        const originalOperator = content.slice(operatorStart, operatorEnd);
        const replacement =
          content.slice(start, operatorStart) +
          replacementOperator +
          content.slice(operatorEnd, node.getEnd());
        const isLogical = originalOperator === "&&" || originalOperator === "||";
        candidates.push({
          start,
          end: node.getEnd(),
          kind: isLogical ? "logical" : "comparison",
          label: `${originalOperator} → ${replacementOperator}`,
          replacement,
        });
      }
    } else if (ts.isIfStatement(node)) {
      if (addedLines.has(lineOf(node))) {
        const start = node.getStart(sourceFile);
        const end = node.getEnd();
        const conditionStart = node.expression.getStart(sourceFile) - start;
        const conditionEnd = node.expression.getEnd() - start;
        const text = content.slice(start, end);
        candidates.push({
          start,
          end,
          kind: "condition",
          label: "if condition negated",
          replacement: `${text.slice(0, conditionStart)}!(${text.slice(conditionStart, conditionEnd)})${text.slice(conditionEnd)}`,
        });
      }
    } else if (ts.isAwaitExpression(node)) {
      if (addedLines.has(lineOf(node))) {
        candidates.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          kind: "await",
          label: "await removed",
          replacement: `(${node.expression.getText(sourceFile)})`,
        });
      }
    } else if (
      ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.ExclamationToken
    ) {
      if (addedLines.has(lineOf(node))) {
        candidates.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          kind: "negation",
          label: "! removed",
          replacement: `(${node.operand.getText(sourceFile)})`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return candidates;
}

export interface GenerateOptions {
  file: string;
  content: string;
  addedLines: ReadonlySet<number>;
  maxPerFile?: number;
}

/**
 * Mechanical mutants for the added lines of one file. Pure — no filesystem
 * access — so unit tests can exercise the generator on source snippets.
 */
export function generateDiffMutations(options: GenerateOptions): GeneratedMutation[] {
  const maxPerFile = options.maxPerFile ?? DEFAULT_MAX_PER_FILE;
  const scriptKind = options.file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(
    options.file,
    options.content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const candidates = collectCandidates(sourceFile, options.content, options.addedLines);
  candidates.sort((a, b) => a.start - b.start || KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind]);

  const mutations: GeneratedMutation[] = [];
  const usedIds = new Set<string>();
  for (const candidate of candidates) {
    if (mutations.length >= maxPerFile) break;
    const find = options.content.slice(candidate.start, candidate.end);
    if (find.length === 0 || countOccurrences(options.content, find) !== 1) continue;
    const line = sourceFile.getLineAndCharacterOfPosition(candidate.start).line + 1;
    const baseId = `diff:${options.file}:${line}:${candidate.kind}`;
    let id = baseId;
    let suffix = 1;
    while (usedIds.has(id)) {
      suffix += 1;
      id = `${baseId}:${suffix}`;
    }
    usedIds.add(id);
    mutations.push({
      id,
      file: options.file,
      line,
      kind: candidate.kind,
      description: `${candidate.kind} (line ${line}): ${candidate.label}`,
      find,
      replace: candidate.replacement,
      tests: [],
    });
  }
  return mutations;
}

/** Mirror paths for a source file's unit test, when the layout is `tests/unit/<mirror>`. */
function mirrorCandidates(file: string): string[] {
  const stem = file.replace(/^src\//, "").replace(/\.[cm]?[jt]s$/, "");
  return [
    `tests/unit/${stem}.test.ts`,
    `tests/unit/${stem}.spec.ts`,
    `tests/mutation/${stem}.test.ts`,
  ];
}

/** Import suffixes that identify a reference to `file` from a test file. */
function importSuffixes(file: string): string[] {
  const rest = file.replace(/^src\//, "").replace(/\.[cm]?[jt]s$/, "");
  const suffixes = new Set<string>();
  // Top-level files (`src/hooks.ws.ts`) have no directory component but are
  // still importable — keep their stem so importing tests map to them.
  if (rest.length >= 4) suffixes.add(rest);
  const parts = rest.split("/");
  const stem = parts[parts.length - 1];
  const dir = parts.slice(0, -1).join("/");
  // Directory imports resolve to index files; SvelteKit route files are only reachable by directory.
  if (dir.length >= 4 && (stem === "index" || stem === "index.server" || stem.startsWith("+"))) {
    suffixes.add(dir);
  }
  return [...suffixes];
}

/** Test files whose import specifiers reference `file` (path alias or relative path). */
function importingTests(file: string, cwd: string): string[] {
  const found: string[] = [];
  for (const suffix of importSuffixes(file)) {
    const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const grep = git(
      [
        "grep",
        "-l",
        "-E",
        `(^|[/"'@])${escaped}(["'/.]|$)`, // `@` admits `@plugins/...` / `@widgets/...` path-alias imports
        "--",
        "tests/unit",
        "tests/mutation",
        "tests/kernel",
        "src",
      ],
      cwd,
    );
    for (const path of grep.stdout.split("\n")) {
      const trimmed = path.trim();
      if (/\.(test|spec)\.[cm]?[jt]s$/.test(trimmed)) found.push(trimmed);
    }
  }
  return found;
}

/**
 * Unit test files to run against a mutant of `file`: curated seam tests that
 * already name the file, test files whose imports reference it, and the
 * mirrored test path. Only existing files are returned.
 */
export function findRelatedTests(file: string, cwd: string = ROOT): string[] {
  const related = new Set<string>();
  for (const seam of [...MUTATIONS, ...SECURITY_TARGETS]) {
    if (seam.file === file) for (const test of seam.tests) related.add(test);
  }
  for (const test of importingTests(file, cwd)) related.add(test);
  for (const candidate of mirrorCandidates(file)) related.add(candidate);
  return [...related].filter((test) => test.length > 0 && existsSync(join(cwd, test))).sort();
}

export interface CliOptions {
  base: string | null;
  maxPerFile: number;
  max: number;
  dryRun: boolean;
  report: string | null;
  help: boolean;
}

const VALUE_FLAGS = new Set(["--base", "--max-per-file", "--max", "--report"]);

function parseFlagValue(argv: readonly string[], index: number, flag: string): string {
  const inline = argv[index].slice(flag.length + 1);
  if (inline.length > 0) return inline;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) throw new Error(`${flag} requires a value`);
  return next;
}

function parsePositiveInt(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error(`${name} must be a positive integer (got "${value}")`);
  return parsed;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    base: null,
    maxPerFile: DEFAULT_MAX_PER_FILE,
    max: DEFAULT_MAX_TOTAL,
    dryRun: false,
    report: DEFAULT_REPORT_PATH,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--no-report") {
      options.report = null;
      continue;
    }
    const flag = arg.split("=", 1)[0];
    if (!VALUE_FLAGS.has(flag)) throw new Error(`Unknown argument: ${arg}`);
    const value = parseFlagValue(argv, index, flag);
    if (arg === flag) index += 1;
    if (flag === "--base") options.base = value;
    else if (flag === "--report") options.report = value;
    else if (flag === "--max") options.max = parsePositiveInt("--max", value);
    else options.maxPerFile = parsePositiveInt("--max-per-file", value);
  }
  return options;
}

function usage(): string {
  return [
    "Usage: bun run scripts/test/mutate-diff.ts [options]",
    "",
    "  --base=<ref>           Diff base (default: DIFF_BASE, GitHub event, origin/next merge-base)",
    "  --max-per-file=<n>     Mutants per changed file (default: 3)",
    "  --max=<n>              Total mutant cap across files (default: 12)",
    "  --dry-run              Print mutants and related tests, run nothing",
    "  --report=<path>        JSON report path (default: .mutation/diff-report.json)",
    "  --no-report            Do not write a report",
    "  --help                 Show this help",
    "",
    "Exit codes: 0 all killed, 1 survived/invalid/untested, 2 usage error, 3 aborted.",
  ].join("\n");
}

interface DiffReportEntry {
  id: string;
  file: string;
  line: number | null;
  kind: MutantKind | null;
  description: string;
  status: Status;
  durationMs: number;
  tests: readonly string[];
  detail: string;
}

function statusIcon(status: Status): string {
  if (status === "killed") return "✅";
  if (status === "aborted") return "🛑";
  if (status === "invalid") return "⚠️";
  return "❌";
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    console.error(usage());
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  let base: string;
  let additions: Map<string, Set<number>>;
  try {
    base = resolveDiffBase(options.base);
    additions = collectAddedLines(base);
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const targets = [...patchTargetAdditions(additions).entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (targets.length === 0) {
    console.log(
      `Diff mutation — no added lines in src TypeScript files since ${base.slice(0, 12)} (nothing to check).`,
    );
    return 0;
  }

  // Generate per file, then interleave so the global cap touches every changed
  // file at least once before any file gets a second mutant.
  const generatedById = new Map<string, GeneratedMutation>();
  const buckets = targets.map(([file, lines]) => {
    let content: string;
    try {
      content = readFileSync(join(ROOT, file), "utf8");
    } catch {
      return [] as GeneratedMutation[];
    }
    return generateDiffMutations({
      file,
      content,
      addedLines: lines,
      maxPerFile: options.maxPerFile,
    });
  });
  const pool: GeneratedMutation[] = [];
  let index = 0;
  while (pool.length < options.max) {
    let progressed = false;
    for (const bucket of buckets) {
      if (index >= bucket.length) continue;
      progressed = true;
      const mutation = bucket[index];
      pool.push(mutation);
      generatedById.set(mutation.id, mutation);
      if (pool.length >= options.max) break;
    }
    if (!progressed) break;
    index += 1;
  }

  for (const mutation of pool) {
    const tests = findRelatedTests(mutation.file);
    (mutation as { tests: readonly string[] }).tests = tests;
  }

  console.log(
    `🧬 Diff mutation — base ${base.slice(0, 12)}, ${targets.length} changed file(s), ${pool.length} mutant(s)`,
  );

  if (options.dryRun) {
    for (const mutation of pool) {
      console.log(`  • ${mutation.id} — ${mutation.description}`);
      console.log(`    tests: ${mutation.tests.length > 0 ? mutation.tests.join(", ") : "(none)"}`);
    }
    return 0;
  }

  const untested: Outcome[] = pool
    .filter((mutation) => mutation.tests.length === 0)
    .map((mutation) => ({
      mutation,
      status: "survived" as const,
      durationMs: 0,
      detail: `no related unit tests found for ${mutation.file} — a change without tests cannot be verified`,
    }));
  const runnable = pool.filter((mutation) => mutation.tests.length > 0);

  let outcomes: Outcome[] = [];
  if (runnable.length > 0) {
    try {
      outcomes = await runMutationPool(runnable);
    } catch (error) {
      console.error(
        `❌ mutation runner failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 2;
    }
  }
  const all = [...outcomes, ...untested];

  const counts: Record<Status, number> = { killed: 0, survived: 0, invalid: 0, aborted: 0 };
  for (const outcome of all) counts[outcome.status] += 1;

  console.log("");
  for (const outcome of all) {
    console.log(
      `  ${statusIcon(outcome.status)} ${outcome.mutation.id} — ${outcome.mutation.description}`,
    );
    if (outcome.status !== "killed") console.log(`     ${outcome.detail}`);
  }
  console.log(
    `\nKilled ${counts.killed}/${all.length}, survived ${counts.survived}, invalid ${counts.invalid}, aborted ${counts.aborted}.`,
  );

  const aborted = all.filter((outcome) => outcome.status === "aborted");
  for (const outcome of aborted) console.error(`🛑 ${outcome.detail}`);

  if (options.report) {
    const reportPath = resolve(ROOT, options.report);
    const entries: DiffReportEntry[] = all.map((outcome) => {
      const generated = generatedById.get(outcome.mutation.id);
      return {
        id: outcome.mutation.id,
        file: outcome.mutation.file,
        line: generated?.line ?? null,
        kind: generated?.kind ?? null,
        description: outcome.mutation.description,
        status: outcome.status,
        durationMs: outcome.durationMs,
        tests: outcome.mutation.tests,
        detail: outcome.detail,
      };
    });
    try {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(
        reportPath,
        `${JSON.stringify(
          {
            base,
            generatedAt: new Date().toISOString(),
            files: targets.map(([file]) => file),
            mutants: entries,
          },
          null,
          2,
        )}\n`,
      );
      console.log(`Report: ${relative(ROOT, reportPath)}`);
    } catch (error) {
      console.error(
        `⚠️ could not write report: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (aborted.length > 0) return 3;
  return counts.killed === all.length ? 0 : 1;
}

if (import.meta.main) {
  if (typeof Bun !== "undefined") {
    // Same re-exec as mutate-core: Vitest's worker runtime needs Node.
    const selfPath = fileURLToPath(import.meta.url);
    const reexec = spawnSync("node", [selfPath, ...process.argv.slice(2)], {
      cwd: ROOT,
      stdio: "inherit",
      env: process.env,
    });
    process.exit(reexec.status ?? 1);
  }
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
