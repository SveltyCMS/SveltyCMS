#!/usr/bin/env bun
/**
 * @file scripts/check/check-skip-inventory.ts
 * @description Ratchet for skipped and focused test declarations.
 *
 * `check-test-inventory.ts` fails when a test file stops executing; this gate
 * closes the sibling hole — tests that still execute but are marked
 * `skip`/`todo`/`fixme`/`skipIf` or `ctx.skip(...)`. Conditional engine or
 * feature skips are legitimate, so they are allowed against a reviewed per-file
 * baseline in `scripts/check/baselines/test-skip-baseline.json`. Adding a skip
 * fails; removing one is always allowed. Focused `.only` declarations (which
 * silently drop the rest of a suite) are never allowed and are not baselined.
 *
 * Features:
 * - Static scan of `tests/**\/*.ts` and co-located `src/**\/*.{test,spec}.ts`
 * - Per-file count ratchet: growth fails, shrinkage passes
 * - `--update` rewrites the baseline explicitly (never implicit)
 * - Pure `scanTestSkips` / `evaluateSkipAudit` / `parseSkipBaseline` core shared
 *   by the CLI and `scripts/test/test-contract.ts`
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { nowISODateString } from "@utils/date";

const ROOT = join(import.meta.dirname, "../..");
const BASELINE_RELATIVE = "scripts/check/baselines/test-skip-baseline.json";
const BASELINE_NOTE =
  "Reviewed conditional test skips. Adding a skip/todo/fixme/skipIf/ctx.skip declaration fails test:contract; remove it or run --update after review. Focused .only declarations are never allowed.";

export interface SkipScan {
  /** Repo-relative file -> number of skip declarations (comments stripped). */
  files: Record<string, number>;
  /** Files containing focused `.only` declarations — always a failure. */
  focused: Array<{ file: string; count: number }>;
}

export interface SkipBaseline {
  generatedAt: string;
  note: string;
  files: Record<string, number>;
}

export interface SkipFinding {
  file: string;
  baseline: number;
  current: number;
}

export interface SkipAudit {
  ok: boolean;
  baselineFound: boolean;
  error?: string;
  files: Record<string, number>;
  total: number;
  countedFiles: number;
  increased: SkipFinding[];
  decreased: SkipFinding[];
  focused: Array<{ file: string; count: number }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Removes block and line comments so prose mentioning `test.skip` is not counted. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

function collectTestFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string, onlyTestFiles: boolean): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".svelte-kit") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, onlyTestFiles);
        continue;
      }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
      if (onlyTestFiles && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".spec.ts")) {
        continue;
      }
      files.push(full);
    }
  };
  visit(join(root, "tests"), false);
  visit(join(root, "src"), true);
  return files.sort();
}

function countMatches(source: string, pattern: RegExp): number {
  return source.match(pattern)?.length ?? 0;
}

/** Scans every test file under `root` for skip and focused declarations. */
export function scanTestSkips(root: string): SkipScan {
  const files: Record<string, number> = {};
  const focused: Array<{ file: string; count: number }> = [];

  for (const absolutePath of collectTestFiles(root)) {
    const repoPath = relative(root, absolutePath).replaceAll("\\", "/");
    const stripped = stripComments(readFileSync(absolutePath, "utf8"));
    const skips = countMatches(
      stripped,
      /\b(?:it|test|describe)\.(?:skip|skipIf|todo|fixme)\b|\bctx\.skip\s*\(/g,
    );
    if (skips > 0) files[repoPath] = skips;
    const only = countMatches(
      stripped,
      /\b(?:it|test|describe)(?:\.(?:serial|parallel|configure|describe))*\.only\b/g,
    );
    if (only > 0) focused.push({ file: repoPath, count: only });
  }

  return { files, focused };
}

/** Parses and validates a committed skip baseline; throws on an unusable shape. */
export function parseSkipBaseline(raw: string): SkipBaseline {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("Invalid skip baseline: expected a JSON object");
  const files = parsed.files;
  if (!isRecord(files)) throw new Error("Invalid skip baseline: missing files map");
  const normalized: Record<string, number> = {};
  for (const [file, count] of Object.entries(files)) {
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      throw new Error(`Invalid skip baseline entry for ${file}: expected a non-negative integer`);
    }
    if (count > 0) normalized[file] = count;
  }
  return {
    generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : "",
    note: typeof parsed.note === "string" ? parsed.note : BASELINE_NOTE,
    files: normalized,
  };
}

/**
 * Compares the scan against a reviewed baseline. Growth or any focused `.only`
 * fails; removed skips pass. A missing baseline fails closed.
 */
export function evaluateSkipAudit(baseline: SkipBaseline | null, scan: SkipScan): SkipAudit {
  const increased: SkipFinding[] = [];
  const decreased: SkipFinding[] = [];

  for (const [file, current] of Object.entries(scan.files)) {
    const previous = baseline?.files[file] ?? 0;
    if (current > previous) increased.push({ file, baseline: previous, current });
    if (current < previous) decreased.push({ file, baseline: previous, current });
  }
  if (baseline) {
    for (const [file, previous] of Object.entries(baseline.files)) {
      if (!(file in scan.files)) {
        decreased.push({ file, baseline: previous, current: 0 });
      }
    }
  }

  const total = Object.values(scan.files).reduce((sum, count) => sum + count, 0);
  return {
    ok: baseline !== null && increased.length === 0 && scan.focused.length === 0,
    baselineFound: baseline !== null,
    files: scan.files,
    total,
    countedFiles: Object.keys(scan.files).length,
    increased,
    decreased,
    focused: scan.focused,
  };
}

/** Scans `root` and audits it against the baseline file at `baselinePath`. */
export function auditTestSkips(
  root: string,
  baselinePath = join(root, BASELINE_RELATIVE),
): SkipAudit {
  const scan = scanTestSkips(root);
  if (!existsSync(baselinePath)) return evaluateSkipAudit(null, scan);
  try {
    return evaluateSkipAudit(parseSkipBaseline(readFileSync(baselinePath, "utf8")), scan);
  } catch (error) {
    return {
      ...evaluateSkipAudit(null, scan),
      baselineFound: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Builds the baseline payload from a fresh scan (used by `--update`). */
export function buildSkipBaseline(scan: SkipScan): SkipBaseline {
  return {
    generatedAt: nowISODateString(),
    note: BASELINE_NOTE,
    files: Object.fromEntries(Object.entries(scan.files).sort(([a], [b]) => a.localeCompare(b))),
  };
}

function printAudit(audit: SkipAudit): void {
  console.log(
    `Skip ledger — ${audit.total} skip declaration(s) across ${audit.countedFiles} file(s), ` +
      `${audit.focused.length} focused (.only) file(s)`,
  );
  for (const finding of audit.increased) {
    console.log(`❌ ${finding.file}: ${finding.current} skip(s) vs baseline ${finding.baseline}`);
  }
  for (const finding of audit.focused) {
    console.log(
      `❌ ${finding.file}: ${finding.count} focused .only declaration(s) — never allowed`,
    );
  }
  for (const finding of audit.decreased) {
    console.log(
      `✅ ${finding.file}: ${finding.baseline} → ${finding.current} skip(s) (ratchet down)`,
    );
  }
}

function writeBaseline(root: string, baselinePath: string, baseline: SkipBaseline): void {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  console.log(
    `✅ skip baseline written: ${relative(root, baselinePath).replaceAll("\\", "/")} ` +
      `(${Object.keys(baseline.files).length} file(s))`,
  );
}

function main(argv: readonly string[] = process.argv.slice(2)): number {
  const update = argv.includes("--update");
  const baselinePath = join(ROOT, BASELINE_RELATIVE);

  if (update) {
    writeBaseline(ROOT, baselinePath, buildSkipBaseline(scanTestSkips(ROOT)));
    return 0;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Usage: bun run scripts/check/check-skip-inventory.ts [--update]

Without --update, compares tests/** and co-located src tests against
${BASELINE_RELATIVE}. Adding a skip fails; removing one passes.`);
    return 0;
  }

  const audit = auditTestSkips(ROOT, baselinePath);
  if (audit.error) console.error(`❌ ${audit.error}`);
  printAudit(audit);
  if (!audit.baselineFound && !audit.error) {
    console.error(
      `❌ No skip baseline found. Generate it with: bun run scripts/check/check-skip-inventory.ts --update`,
    );
  }
  if (!audit.ok) {
    console.error(
      `🛑 ${audit.increased.length} file(s) grew past the skip baseline, ${audit.focused.length} focused file(s).`,
    );
    return 1;
  }
  console.log("✅ Skip ledger matches the reviewed baseline.");
  return 0;
}

if (import.meta.main) process.exit(main());
