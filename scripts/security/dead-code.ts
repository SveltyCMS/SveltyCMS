/**
 * @file scripts/security/dead-code.ts
 * @description File-local stale-code detectors and the AST linkmap dead-code formatter.
 *
 * Features:
 * - Flags commented-out code: 3+ consecutive line comments or multi-line block comments
 *   whose contents parse as statements, while ignoring license/JSDoc headers, TODO
 *   markers, URLs, and prose comments.
 * - Flags deprecated stubs: `@deprecated`/`@legacy`/`@unused` declarations whose body is
 *   empty, returns `undefined`/`null`, or throws a "removed/not implemented" error.
 * - Flags debug leftovers: `debugger` statements anywhere in `src/`, and
 *   `console.log/debug/dir/trace` in application code (CLI, logger, benchmark,
 *   compile, and Vite-plugin entry points are excluded; `logger.*` is never flagged).
 * - Formats the AST linkmap report: orphan modules, runtime-dead exports (not
 *   test-only), and same-directory single-caller modules.
 *
 * Every detector is pure and reports through a caller-supplied sink, so the scanner's
 * `.slop-suppress.json` and inline `slop:suppress` policy stays in one place.
 */

import type { LinkmapReport } from "../check/analyze-linkmap";

export type DeadCodeSeverity = "error" | "warning" | "info";

export type DeadCodeReportFn = (
  file: string,
  line: number,
  category: string,
  message: string,
  severity?: DeadCodeSeverity,
) => void;

// ---------------------------------------------------------------------------
// Shared heuristics
// ---------------------------------------------------------------------------

/** A line that starts a declaration/statement in JS/TS or common Svelte markup. */
const CODE_START_RE =
  /^(?:import\s+(?:\{|[\w$"']|\*)|export\s+(?:default|const|let|var|function|class|interface|type|enum|async|\{|[A-Za-z_$]|\*)|(?:const|let|var)\s+(?:[A-Za-z_$]|\{|\[)|(?:function|class|interface|enum|namespace)\s+[A-Za-z_$]|type\s+[A-Za-z_$][\w$]*\s*(?:=|<)|(?:if|for|while|switch|catch)\s*\(|else\s*(?:\{|if\b)|return(?:\s|;|$)|throw\s+(?:new|[A-Za-z_$"'])|case\s+[^:]+:|default:|do\s*\{|(?:declare|async)\s+(?:function|const|let|var|class|module|namespace))/;

/** Punctuation/shape that only code (not prose) normally carries. */
const CODE_SIGNAL_RE =
  /(?:=>|===|!==|\?\.|\)\s*\{|\{\s*$|\}\s*$|;\s*$|^\}\s*$|<\/?[A-Za-z][\w.-]*|^[A-Za-z_$][\w$]*\s*\([^)]*\);?$|:\s*(?:string|number|boolean|void|unknown|never|Record|Promise|Array|Map|Set)\b|\[[^\]]*\]\s*=)/;

/** License banners, JSDoc tags, lint directives — never commented-out code. */
const HEADER_OR_TAG_RE =
  /(?:copyright|spdx-license-identifier|@file\b|@description\b|@component\b|@props\b|@example\b|@param\b|@returns?\b|@see\b|@link\b|eslint-|@ts-(?:ignore|expect-error|nocheck)|codeql\[|slop:suppress|istanbul ignore)/i;

/** TODO/FIXME lines are tracked by scanTodos, not by the commented-out-code rule. */
const TODO_LINE_RE = /^(?:TODO|FIXME|HACK|XXX|NOTE|WARN)\b/i;

/** A prose sentence: several words and no code shape. */
function isProseLine(line: string): boolean {
  const words = line.split(/\s+/).filter(Boolean);
  if (words.length < 6) return false;
  return !CODE_START_RE.test(line) && !CODE_SIGNAL_RE.test(line);
}

/** Section banners (`// =====`, `// -----`) carry no code meaning. */
function isSeparatorLine(line: string): boolean {
  return /^[=\-*#_~+\s]{3,}$/.test(line);
}

/** True when a comment body reads like code (majority code-shaped lines). */
function looksLikeCode(text: string): boolean {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !isSeparatorLine(line));
  if (lines.length < 2) return false;
  const codeLines = lines.filter(
    (line) => CODE_START_RE.test(line) || CODE_SIGNAL_RE.test(line),
  ).length;
  if (codeLines < 2) return false;
  // Require at least one statement/markup opener: prose that merely ends with
  // `;` or `===` (e.g. "never call foo();") must not count as disabled code.
  const hasStatementStart = lines.some(
    (line) => CODE_START_RE.test(line) || /^(?:<[A-Za-z]|[}\])])/.test(line),
  );
  if (!hasStatementStart) return false;
  const proseLines = lines.filter(isProseLine).length;
  return codeLines / lines.length >= 0.5 && proseLines < codeLines;
}

/**
 * Replaces quoted strings and `//` line comments with spaces, preserving length
 * and newlines. Block-comment detection runs on the masked text so `"image/*"`
 * or `'./widgets/*\/*.svelte'` cannot open a fake 500-line comment.
 */
function maskNonCode(content: string): string {
  const out: string[] = [];
  let quote: "'" | '"' | "`" | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inBlockComment) {
      out.push(ch);
      if (ch === "*" && content[i + 1] === "/") {
        out.push("/");
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (ch === "\n") {
      // Single/double-quoted strings cannot span lines; templates can.
      if (quote !== "`") quote = null;
      inLineComment = false;
      out.push(ch);
      continue;
    }
    if (inLineComment) {
      out.push(" ");
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        out.push(" ");
        if (i + 1 < content.length && content[i + 1] !== "\n") {
          out.push(" ");
          i++;
        }
        continue;
      }
      if (ch === quote) quote = null;
      out.push(" ");
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out.push(" ");
      continue;
    }
    if (ch === "/" && content[i + 1] === "/") {
      inLineComment = true;
      out.push(" ");
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      inBlockComment = true;
      out.push("/");
      continue;
    }
    out.push(ch);
  }
  return out.join("");
}

/** Removes quoted string contents on one line so examples inside strings are ignored. */
function stripStringLiterals(line: string): string {
  return line
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, "``");
}

// ---------------------------------------------------------------------------
// Commented-out code
// ---------------------------------------------------------------------------

function scanLineCommentBlocks(file: string, content: string, report: DeadCodeReportFn): void {
  const lines = content.split("\n");
  let block: { start: number; body: string[] } | null = null;

  const flush = () => {
    const current = block;
    block = null;
    if (!current || current.body.length < 3) return;
    if (!looksLikeCode(current.body.join("\n"))) return;
    report(
      file,
      current.start,
      "commented-out-code",
      `Commented-out code (${current.body.filter(Boolean).length} lines) — delete it or restore it`,
      "info",
    );
  };

  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*\/\/(.*)$/.exec(lines[i]);
    if (!match) {
      flush();
      continue;
    }
    const body = match[1].trim();
    if (HEADER_OR_TAG_RE.test(body) || TODO_LINE_RE.test(body)) {
      flush();
      continue;
    }
    if (!block) block = { start: i + 1, body: [] };
    block.body.push(body);
  }
  flush();
}

function scanBlockComments(file: string, content: string, report: DeadCodeReportFn): void {
  // Find `/* … */` against string/line-comment-masked text, but read the body
  // from the real source so indentation is preserved in the report.
  const masked = maskNonCode(content);
  const blockRe = new RegExp("/\\*([\\s\\S]*?)\\*/", "g");
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(masked)) !== null) {
    const raw = content.slice(match.index + 2, match.index + match[0].length - 2);
    // Only a comment that owns its line can be a disabled code block. Inline
    // annotations (`ch === 34 /* " */`) span real code until the next `*/`.
    const lineStart = content.lastIndexOf("\n", match.index) + 1;
    if (content.slice(lineStart, match.index).trim() !== "") continue;
    // JSDoc (`/** … */`) documents the declaration below it, even when the text
    // contains code snippets in an @example tag.
    if (raw.trimStart().startsWith("*")) continue;
    if (!raw.includes("\n")) continue;
    if (HEADER_OR_TAG_RE.test(raw)) continue;

    const cleaned = raw
      .split("\n")
      .map((line) => line.replace(/^\s*\*?\s?/, "").trim())
      .filter(Boolean)
      .join("\n");
    if (cleaned.split("\n").length < 3) continue;
    if (!looksLikeCode(cleaned)) continue;

    const line = content.slice(0, match.index).split("\n").length;
    report(
      file,
      line,
      "commented-out-code",
      `Block-commented code (${cleaned.split("\n").length} lines) — delete it or restore it`,
      "info",
    );
  }
}

/**
 * Flags comment blocks that are disabled code, not documentation.
 *
 * Line-comment blocks must be at least three consecutive `//` lines; block comments
 * must span at least three content lines. License headers, JSDoc, lint directives,
 * TODO markers, URLs, and prose are ignored.
 */
export function scanCommentedOutCode(
  file: string,
  content: string,
  report: DeadCodeReportFn,
): void {
  scanLineCommentBlocks(file, content, report);
  scanBlockComments(file, content, report);
}

// ---------------------------------------------------------------------------
// Deprecated / legacy stubs
// ---------------------------------------------------------------------------

const DEPRECATION_TAG_RE = /@(deprecated|legacy|unused)\b/;

const STUB_BODY_PATTERNS: readonly RegExp[] = [
  // Empty function/method/arrow body: `function f() {}`, `x(): void {}`, `() => {}`.
  /(?:function\s+[\w$]+|\([^)]*\)|\b[\w$]+)\s*\([^)]*\)\s*(?::\s*[^{=;]+)?(?:=>\s*)?\{\s*\}/,
  // A stub that only returns a sentinel.
  /\breturn\s+(?:undefined|null|void 0)\s*;/,
  // A stub that exists only to tell callers it is gone.
  /throw\s+new\s+(?:Error|AppError|TypeError)\s*\([^)]*(?:removed|no longer|not implemented|deprecated|instead)[^)]*\)/i,
];

/** True when the declaration following a deprecation tag has no real behaviour. */
function isStubBody(window: string): boolean {
  return STUB_BODY_PATTERNS.some((pattern) => pattern.test(window));
}

const STUB_LOOKAHEAD_LINES = 25;

/**
 * Flags `@deprecated`/`@legacy`/`@unused` declarations that are behavioural stubs.
 * A documented deprecation with a real implementation is left alone: the tag is
 * useful migration information, not dead code.
 */
export function scanDeprecatedStubs(file: string, content: string, report: DeadCodeReportFn): void {
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const tag = DEPRECATION_TAG_RE.exec(lines[i]);
    if (!tag) continue;

    const window = lines.slice(i, i + STUB_LOOKAHEAD_LINES).join("\n");
    if (!isStubBody(window)) continue;

    report(
      file,
      i + 1,
      "deprecated-stub",
      `@${tag[1]} stub has no behaviour — delete it or point callers at the replacement`,
      "info",
    );
  }
}

// ---------------------------------------------------------------------------
// Debug leftovers
// ---------------------------------------------------------------------------

/**
 * Entry points whose job is human terminal output, not application logging.
 * `logger.ts` intentionally wraps `console.dir`; CLI/compiler/benchmark modules
 * print progress by design.
 */
const DEBUG_TOOLING_ALLOWLIST =
  /(?:^|\/)cli\.ts$|^src\/utils\/logger\.ts$|^src\/utils\/benchmark-sandbox\.ts$|^src\/utils\/compilation\/compile\.ts$|^src\/utils\/vite-plugin-[\w-]+\.ts$/;

const DEBUGGER_RE = /\bdebugger\b\s*;?/;
const CONSOLE_DEBUG_RE = /\bconsole\.(log|debug|dir|trace)\s*\(/;

/**
 * Flags `debugger` statements and application-scope debug logging.
 *
 * `console.error`/`console.warn` remain legitimate error surfacing, and
 * `logger.*` is the project's structured logging API. String contents are masked
 * so documentation examples (`"node -e \"console.log(…)\""`) are not flagged.
 */
export function scanDebugLeftovers(file: string, content: string, report: DeadCodeReportFn): void {
  if (DEBUG_TOOLING_ALLOWLIST.test(file)) return;

  const lines = content.split("\n");
  let inHtmlComment = false;
  for (let i = 0; i < lines.length; i++) {
    // Svelte/HTML comments are documentation (component @example blocks included),
    // not executable code.
    if (inHtmlComment) {
      if (lines[i].includes("-->")) inHtmlComment = false;
      continue;
    }
    const htmlOpen = lines[i].indexOf("<!--");
    if (htmlOpen !== -1) {
      if (lines[i].indexOf("-->", htmlOpen + 4) === -1) inHtmlComment = true;
      continue;
    }

    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    const code = stripStringLiterals(lines[i]);
    if (DEBUGGER_RE.test(code)) {
      report(
        file,
        i + 1,
        "debug-leftover",
        "debugger statement left in source — remove before shipping",
        "info",
      );
      continue;
    }
    const consoleMatch = CONSOLE_DEBUG_RE.exec(code);
    if (consoleMatch) {
      report(
        file,
        i + 1,
        "debug-leftover",
        `console.${consoleMatch[1]}() left in application code — use logger or remove`,
        "info",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// AST linkmap report (opt-in `--dead-code`)
// ---------------------------------------------------------------------------

export interface DeadCodeFormatOptions {
  /** Maximum rows printed per section (default 25). */
  limit?: number;
}

const DEFAULT_REPORT_LIMIT = 25;

function cappedRows<T>(items: readonly T[], limit: number, format: (item: T) => string): string[] {
  const rows = items.slice(0, limit).map(format);
  if (items.length > limit) rows.push(`  … +${items.length - limit} more`);
  return rows;
}

/**
 * Deterministic human report for the AST linkmap's actionable dead-module data.
 *
 * `unusedExports` rows marked `usedInTestsOnly` are excluded: a test seam is not
 * dead runtime code. Orphans already exclude framework/registry allowlist entries.
 */
export function formatDeadCodeReport(
  report: LinkmapReport,
  options: DeadCodeFormatOptions = {},
): string {
  const limit = Math.max(1, options.limit ?? DEFAULT_REPORT_LIMIT);

  const orphans = [...report.orphanFiles].sort(
    (a, b) => b.loc - a.loc || a.relPath.localeCompare(b.relPath),
  );
  const deadExports = report.unusedExports
    .filter((entry) => !entry.usedInTestsOnly)
    .sort((a, b) => a.relPath.localeCompare(b.relPath) || a.line - b.line);
  const singleCallers = report.singleCallers
    .filter((entry) => entry.sameDirectory && entry.testImporterCount === 0 && entry.childLoc <= 60)
    .sort((a, b) => a.childPath.localeCompare(b.childPath));

  const out: string[] = [
    "🧹 Dead code (AST linkmap — runtime modules, not file-local text)",
    `   ${orphans.length} orphan module(s) · ${deadExports.length} runtime-dead export(s) · ${singleCallers.length} actionable single-caller module(s)`,
  ];

  if (orphans.length) {
    out.push("", "Orphan modules (no runtime importer):");
    out.push(
      ...cappedRows(orphans, limit, (entry) => {
        const tests = entry.testImporterCount
          ? `, ${entry.testImporterCount} test importer(s)`
          : "";
        return `  ${entry.relPath} (${entry.loc} LOC${tests})`;
      }),
    );
  }

  if (deadExports.length) {
    out.push("", "Runtime-dead exports (test-only usages are excluded):");
    out.push(
      ...cappedRows(
        deadExports,
        limit,
        (entry) => `  ${entry.relPath}:${entry.line} ${entry.symbolName}`,
      ),
    );
  }

  if (singleCallers.length) {
    out.push("", "Actionable same-directory single-caller modules (<60 LOC, no tests):");
    out.push(
      ...cappedRows(
        singleCallers,
        limit,
        (entry) => `  ${entry.childPath} (${entry.childLoc} LOC) → ${entry.parentPath}`,
      ),
    );
  }

  if (orphans.length === 0 && deadExports.length === 0 && singleCallers.length === 0) {
    out.push("", "✅ No actionable dead modules or runtime-dead exports found.");
  } else {
    out.push(
      "",
      "These are advisory migrations: verify intent before deleting, then remove imports and run `bun run check:linkmap`.",
    );
  }

  const reportText = out.join("\n");
  return reportText;
}
