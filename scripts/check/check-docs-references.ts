#!/usr/bin/env bun
/**
 * @file scripts/check/check-docs-references.ts
 * @description Verifies inline code paths referenced by contributor-facing docs.
 *
 * A stale path in prose is invisible until someone follows it. This checker
 * extracts single-backtick spans from MDX/Markdown files, keeps the ones that
 * look like repository paths, and checks that they exist on disk. Strict
 * contributor docs fail `--check`; every other doc is reported as an advisory
 * warning so generated ledgers and historical notes do not red the fast tier.
 *
 * ### Features:
 * - Pure `findBrokenDocReferences` core shared by the CLI and the unit suite
 * - Fenced code blocks are skipped (a fence closes only on the same marker)
 * - Glob/placeholder/example paths and `config/…` references are ignored
 * - `docs/foo` resolves through `.mdx` / `.md` fallbacks; route fragments are exact-only
 * - Strict set: `docs/contributing/`, `docs/reference/generated/`,
 *   `docs/development/index.mdx`, `docs/development/svelte-inspector.mdx`,
 *   `CONTRIBUTING.md`, and `README.md`
 *
 * Usage:
 *   bun run scripts/check/check-docs-references.ts            # inspect, exit 0
 *   bun run scripts/check/check-docs-references.ts --check    # exit 1 on strict issues
 *   bun run scripts/check/check-docs-references.ts --check --verbose
 *   bun run scripts/check/check-docs-references.ts --json
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface DocReferenceIssue {
  /** Repository-relative path of the doc file, POSIX separators. */
  file: string;
  /** 1-based line number of the inline code span. */
  line: number;
  /** Normalized candidate path that did not resolve. */
  path: string;
  /** True when the doc is contributor-facing (fails `--check`). */
  strict: boolean;
  /** Human-readable explanation of the failed resolution. */
  reason: string;
}

export interface FindBrokenDocReferencesOptions {
  /** Repository root that candidate paths are resolved against. */
  root: string;
  /** Repo-relative doc files; defaults to all docs + root contributor docs. */
  files?: string[];
  /** Force every issue to be strict, regardless of the doc's location. */
  strict?: boolean;
  /** Emit scan diagnostics to stderr. */
  verbose?: boolean;
}

const DEFAULT_ROOT_FILES = ["CONTRIBUTING.md", "README.md", "AGENTS.md"] as const;
const DOCS_DIRECTORY = "docs";
const DOC_EXTENSION = ".mdx";

const PATH_PREFIXES = [
  "src/",
  "docs/",
  "scripts/",
  "tests/",
  "packages/",
  "static/",
  "project.inlang/",
  ".github/",
] as const;

const ROOT_FILES = new Set([
  "package.json",
  "vite.config.ts",
  "tsconfig.json",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "README.md",
  "SECURITY.md",
  "CODE-OF-CONDUCT.md",
  "bun.lock",
  "vitest.config.ts",
  "playwright.config.ts",
]);

const STRICT_PREFIXES = ["docs/contributing/", "docs/reference/generated/"] as const;
const STRICT_FILES = new Set([
  "docs/development/index.mdx",
  "docs/development/svelte-inspector.mdx",
  "CONTRIBUTING.md",
  "README.md",
]);

const EXAMPLE_PATH_PREFIXES = [
  "src/plugins/my-plugin",
  "src/widgets/marketplace",
  "src/components/image-editor/widgets/your-tool",
] as const;

const PLACEHOLDER_CHARACTERS = ["<", ">", "*", "?", "{", "}", "…", "|", "$"] as const;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const INLINE_CODE_RE = /`([^`\n]+)`/g;
const LINE_SUFFIX_RE = /:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;
const IGNORED_PATH_PATTERNS = [
  /^tests\/(?:e2e|integration)\/\.media(?:\/|$)/,
  /^tests\/e2e\/\.flake-history\.jsonl$/,
  /^tests\/benchmarks\/results(?:\/|$)/,
  /^logs(?:\/|$)/,
  /^media(?:\/|$)/,
  /^build(?:\/|$)/,
  /^\.svelte-kit(?:\/|$)/,
];
const TRAILING_PUNCTUATION_RE = /[.,;:]+$/;

/** Normalizes a repo-relative path for matching and reporting. */
function normalizeFilePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Returns true when a candidate still contains a placeholder or glob marker. */
function containsPlaceholder(candidate: string): boolean {
  if (candidate.includes("...")) return true;
  return PLACEHOLDER_CHARACTERS.some((character) => candidate.includes(character));
}

/**
 * Normalizes an inline code span into a candidate path.
 *
 * Returns `null` when the span is empty or still looks like a placeholder.
 * Commands keep their first token, so ``scripts/foo.ts --check`` resolves the
 * script rather than the flags.
 */
function normalizeCandidate(raw: string): string | null {
  let candidate = raw.replace(/\\/g, "/").trim();
  if (candidate.length === 0) return null;
  if (containsPlaceholder(candidate)) return null;

  const firstToken = candidate.split(/\s+/)[0];
  if (!firstToken) return null;
  candidate = firstToken;

  // Strip punctuation first so `src/foo.ts:42.` still loses its line suffix.
  candidate = candidate.replace(TRAILING_PUNCTUATION_RE, "");
  candidate = candidate.replace(LINE_SUFFIX_RE, "");
  candidate = candidate.replace(TRAILING_PUNCTUATION_RE, "");
  candidate = candidate.replace(/\/+$/, "");
  if (candidate.length === 0 || containsPlaceholder(candidate)) return null;

  return candidate;
}

/** Returns true when a candidate is an obvious example rather than a real path. */
function isExamplePath(candidate: string): boolean {
  if (candidate.includes("my-") || candidate.includes("your-")) return true;
  return EXAMPLE_PATH_PREFIXES.some(
    (prefix) => candidate === prefix || candidate.startsWith(`${prefix}/`),
  );
}

/**
 * Returns true when a normalized span is worth resolving.
 *
 * `config/` is excluded entirely: docs use it both for route-relative fragments
 * (`config/migration/+page.svelte`) and for the gitignored live config
 * (`config/private.ts`), so checking it produces false positives.
 */
function isCandidatePath(candidate: string): boolean {
  if (candidate.startsWith("config/")) return false;
  if (IGNORED_PATH_PATTERNS.some((pattern) => pattern.test(candidate))) return false;
  if (ROOT_FILES.has(candidate)) return true;
  return PATH_PREFIXES.some((prefix) => candidate.startsWith(prefix));
}

/** Whether a candidate resolves on disk, including the docs extension fallback. */
function referenceExists(root: string, candidate: string): boolean {
  if (existsSync(join(root, candidate))) return true;
  if (!candidate.startsWith("docs/")) return false;
  // Route fragments (`+page.svelte`, `+layout.server.ts`) are exact-only.
  if (candidate.includes("/+")) return false;
  return existsSync(join(root, `${candidate}.mdx`)) || existsSync(join(root, `${candidate}.md`));
}

/** Why a candidate did not resolve, including the fallbacks that were tried. */
function missingReason(candidate: string): string {
  if (candidate.startsWith("docs/") && !candidate.includes("/+")) {
    return "inline code path does not exist (checked as-is, .mdx, and .md)";
  }
  return "inline code path does not exist";
}

/** Strictness is a property of the doc's location; `options.strict` overrides it. */
function isStrictFile(file: string): boolean {
  const normalized = normalizeFilePath(file);
  return (
    STRICT_PREFIXES.some((prefix) => normalized.startsWith(prefix)) || STRICT_FILES.has(normalized)
  );
}

/** Recursively collects `.mdx` files under `docs/` with POSIX-relative paths. */
function collectDocsFiles(absoluteDir: string, relativeDir: string, files: Set<string>): void {
  if (!existsSync(absoluteDir)) return;

  const entries = readdirSync(absoluteDir, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  for (const entry of entries) {
    const relativePath = `${relativeDir}/${entry.name}`;
    const absolutePath = join(absoluteDir, entry.name);
    if (entry.isDirectory()) {
      collectDocsFiles(absolutePath, relativePath, files);
    } else if (entry.isFile() && entry.name.endsWith(DOC_EXTENSION)) {
      files.add(relativePath);
    }
  }
}

/** Default scan set: all docs plus the root contributor-facing files. */
function collectDefaultFiles(root: string): string[] {
  const files = new Set<string>();
  for (const file of DEFAULT_ROOT_FILES) {
    if (existsSync(join(root, file))) files.add(file);
  }
  collectDocsFiles(join(root, DOCS_DIRECTORY), DOCS_DIRECTORY, files);
  return [...files].sort((left, right) => left.localeCompare(right));
}

/**
 * Scans one doc's content for broken inline code references.
 *
 * Fenced blocks are tracked with the opening marker's character, so a `~~~`
 * line inside a ``` block is content, not a closing fence.
 */
function scanDocContent(
  root: string,
  file: string,
  content: string,
  forceStrict: boolean,
): DocReferenceIssue[] {
  const issues: DocReferenceIssue[] = [];
  const lines = content.split("\n");
  let fenceCharacter: "`" | "~" | null = null;

  for (const [index, line] of lines.entries()) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const character = marker.startsWith("`") ? "`" : "~";
      if (fenceCharacter === null) {
        fenceCharacter = character;
      } else if (fenceCharacter === character) {
        fenceCharacter = null;
      }
      continue;
    }
    if (fenceCharacter !== null) continue;

    for (const match of line.matchAll(INLINE_CODE_RE)) {
      const raw = match[1] ?? "";
      const candidate = normalizeCandidate(raw);
      if (candidate === null || !isCandidatePath(candidate) || isExamplePath(candidate)) continue;
      if (referenceExists(root, candidate)) continue;

      issues.push({
        file,
        line: index + 1,
        path: candidate,
        strict: forceStrict || isStrictFile(file),
        reason: missingReason(candidate),
      });
    }
  }

  return issues;
}

/**
 * Finds inline code paths in docs that do not resolve to a file or directory.
 *
 * Pure apart from read-only filesystem access and the optional `verbose`
 * diagnostics: the returned list is deterministic for a given tree.
 */
export function findBrokenDocReferences(
  options: FindBrokenDocReferencesOptions,
): DocReferenceIssue[] {
  const root = options.root;
  const files = options.files
    ? [...new Set(options.files.map(normalizeFilePath))].filter((file) => file.length > 0)
    : collectDefaultFiles(root);
  const forceStrict = options.strict === true;
  const issues: DocReferenceIssue[] = [];

  for (const file of files) {
    const content = readFileSync(join(root, file), "utf8");
    // Whole-file opt-out for planned/roadmap pages whose paths are intentionally
    // not created yet, and for generated benchmark ledgers whose historical
    // inline paths are records, not live references.
    if (/<!--\s*docs-refs-ignore\b/i.test(content)) continue;
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? "";
    if (/^status:\s*planned\b/im.test(frontmatter)) continue;
    if (/^docs\/project\/benchmarks\/benchmark_[^/]+\.mdx$/.test(file)) continue;
    issues.push(...scanDocContent(root, file, content, forceStrict));
  }

  if (options.verbose) {
    console.error(
      `[docs-references] scanned ${files.length} file(s), found ${issues.length} broken reference(s)`,
    );
  }

  return issues;
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/check/check-docs-references.ts [options]

Checks inline code paths in contributor docs against the repository tree.

Options:
  --check     Exit 1 when a strict reference is broken (warnings never fail)
  --all       Treat every broken reference as strict
  --verbose   Print advisory warnings and scan diagnostics
  --json      Print the issue list as JSON
  --help      Show this help

Default scan: docs/**/*.mdx, CONTRIBUTING.md, README.md, AGENTS.md.`);
}

const KNOWN_FLAGS = new Set(["--check", "--all", "--verbose", "--json", "--help"]);

/**
 * CLI entry point.
 *
 * `--check` is the only flag that changes the exit code. `--json` prints every
 * issue (strict and advisory) so machine consumers never lose the warning set.
 */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  root: string = process.cwd(),
): number {
  const unknownFlags = argv.filter(
    (argument) => argument.startsWith("-") && !KNOWN_FLAGS.has(argument),
  );
  if (unknownFlags.length > 0) {
    console.error(`Unknown option(s): ${unknownFlags.join(", ")}`);
    printUsage();
    return 1;
  }

  if (argv.includes("--help")) {
    printUsage();
    return 0;
  }

  const check = argv.includes("--check");
  const forceStrict = argv.includes("--all");
  const verbose = argv.includes("--verbose");
  const json = argv.includes("--json");

  const issues = findBrokenDocReferences({ root, strict: forceStrict, verbose });
  const strictIssues = issues.filter((issue) => issue.strict);
  const warningCount = issues.length - strictIssues.length;

  if (json) {
    console.log(JSON.stringify(issues, null, 2));
  } else {
    const printedIssues = verbose ? issues : strictIssues;
    for (const issue of printedIssues) {
      const label = issue.strict ? "strict" : "warning";
      console.log(`${issue.file}:${issue.line}  ${issue.path}  (${label})`);
    }
    console.log(`${strictIssues.length} strict issue(s), ${warningCount} warning(s)`);
  }

  return check && strictIssues.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
