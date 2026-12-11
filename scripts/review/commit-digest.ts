#!/usr/bin/env bun
/**
 * @file scripts/review/commit-digest.ts
 * @description
 * Verdict engine for a competitor commit digest (card t_6039eaff).
 *
 * A grep that reports "no identifier in our tree" cannot answer "would this
 * help us"; it defers the judgement and hides that it never probed. This tool
 * reads a `.patch`, extracts probe tokens (changed file paths, declarations,
 * import targets, distinctive string literals), runs every probe against our
 * source tree, and emits exactly ONE verdict per commit:
 *
 *   - PORT            a matching subsystem exists (file or symbol hit, with
 *                     `file:line` evidence) — carry the change over.
 *   - RULE            no direct match, but a distinctive concept token appears
 *                     — adopt the underlying rule/pattern.
 *   - NOT-APPLICABLE  every probe ran and returned zero hits — the subsystem is
 *                     genuinely absent; the zero-hit probe list is the evidence.
 *   - UNPROVEN        the patch was unreadable or yielded no probe tokens, so
 *                     no probe could run — this fails the run (fail-closed).
 *
 * The phrase "no identifier — judgement needed" is banned as an outcome: the
 * verdict union has no such state, and this tool never emits it. UNPROVEN is
 * the only "could not decide" bucket and it is actionable (fix the input).
 *
 * ### Usage
 *   bun run scripts/review/commit-digest.ts --dir path/to/patches
 *   bun run scripts/review/commit-digest.ts --patch one.patch
 *   bun run scripts/review/commit-digest.ts --manifest commits.json
 *   bun run scripts/review/commit-digest.ts --dir patches --json
 *
 * Flags: `--root <dir>` (default `src`), `--json`, `--allow-unproven`.
 * Exit codes: 0 all verdicts resolved, 1 at least one UNPROVEN (unless allowed).
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";

export type VerdictKind = "PORT" | "RULE" | "NOT-APPLICABLE" | "UNPROVEN";
export type ProbeKind = "file" | "symbol" | "concept";

export interface TreeFile {
  /** Forward-slash path relative to the probe root. */
  path: string;
  content: string;
}

export interface TreeIndex {
  files: TreeFile[];
  /** Lowercased basename → every matching forward-slash path. */
  byBasename: Map<string, string[]>;
}

export interface Probe {
  token: string;
  kind: ProbeKind;
  /** Up to {@link MAX_HITS_PER_PROBE} `path:line` (file probes carry no line). */
  hits: string[];
}

export interface Verdict {
  id: string;
  subject?: string;
  verdict: VerdictKind;
  reason: string;
  probes: Probe[];
}

const MAX_HITS_PER_PROBE = 5;
const MAX_TOKENS_PER_KIND = 60;

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".svelte",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".mdx",
  ".yml",
  ".yaml",
  ".css",
  ".sql",
]);

/**
 * Basenames so common that a match says nothing about the subsystem (every
 * package has an `index.ts`). They are not probed as files; the patch must
 * carry a real symbol or concept to earn a verdict.
 */
const GENERIC_BASENAMES = new Set([
  "index.ts",
  "index.tsx",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.svelte",
  "index.css",
  "index.mdx",
  "main.ts",
  "main.js",
  "mod.ts",
  "types.ts",
  "utils.ts",
  "helpers.ts",
  "constants.ts",
  "config.ts",
  "package.json",
  "tsconfig.json",
  "bun.lock",
  "readme.md",
]);

/** Default probe roots: runtime source plus the CI/script surfaces. */
const DEFAULT_ROOTS = ["src", ".github", "scripts"];

/** Generic programming words that would make every probe "match". */
const STOPWORDS = new Set([
  "this",
  "that",
  "function",
  "class",
  "const",
  "let",
  "var",
  "interface",
  "type",
  "enum",
  "return",
  "import",
  "export",
  "default",
  "true",
  "false",
  "null",
  "undefined",
  "value",
  "values",
  "data",
  "name",
  "names",
  "props",
  "state",
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "async",
  "await",
  "then",
  "catch",
  "error",
  "errors",
  "options",
  "params",
  "result",
  "response",
  "request",
  "stringify",
  "console",
  "window",
  "document",
  "process",
  "module",
  "exports",
  "require",
  "create",
  "update",
  "delete",
  "find",
  "list",
  "get",
  "set",
  "add",
  "remove",
  "length",
  "index",
  "key",
  "keys",
  "item",
  "items",
  "node",
  "nodes",
  "file",
  "files",
  "path",
  "paths",
  "test",
  "spec",
  "mock",
  "fixture",
]);

/** Low-signal words that must never force a RULE verdict on their own. */
const CONCEPT_STOPWORDS = new Set([
  ...STOPWORDS,
  "search",
  "plugin",
  "plugins",
  "component",
  "components",
  "render",
  "server",
  "client",
  "build",
  "config",
  "settings",
  "field",
  "fields",
  "collection",
  "collections",
  "widget",
  "widgets",
  "admin",
  "route",
  "routes",
  "api",
  "database",
  "schema",
  "migration",
  "hook",
  "hooks",
  "cache",
  "token",
  "auth",
  "user",
  "media",
  "content",
  "page",
  "pages",
  "entry",
  "entries",
]);

const DECLARATION_RE =
  /(?:^|\s)(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]{2,})/g;
const IMPORT_RE = /(?:from|require)\s*\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"]/g;
const STRING_RE = /["'`]([^"'`\n]{5,60})["'`]/g;
const DIFF_FILE_RE = /^diff --git a\/(.+?) b\/(.+)$/;
const PLUS_FILE_RE = /^\+\+\+ b\/(.+)$/;

function toForwardSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

function uniq(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function cleanToken(raw: string): string {
  return raw.trim();
}

function isUsefulSymbol(token: string): boolean {
  return token.length >= 3 && !STOPWORDS.has(token) && /[A-Za-z]/.test(token);
}

function isUsefulConcept(token: string): boolean {
  const lowered = token.toLowerCase();
  return (
    token.length >= 5 &&
    /[A-Za-z]/.test(token) &&
    !STOPWORDS.has(lowered) &&
    !CONCEPT_STOPWORDS.has(lowered)
  );
}

/** Build a probe index from the files we may match against (usually `src/`). */
export function buildIndex(files: readonly TreeFile[]): TreeIndex {
  const byBasename = new Map<string, string[]>();
  for (const file of files) {
    const key = basename(file.path).toLowerCase();
    const list = byBasename.get(key);
    if (list) list.push(file.path);
    else byBasename.set(key, [file.path]);
  }
  return { files: [...files], byBasename };
}

/** Walk a root directory and read every text file into memory. */
export function readTree(root: string): TreeFile[] {
  const collected: TreeFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) {
        walk(full);
        continue;
      }
      const dot = entry.lastIndexOf(".");
      const ext = dot >= 0 ? entry.slice(dot).toLowerCase() : "";
      if (!TEXT_EXTENSIONS.has(ext)) continue;
      collected.push({
        path: toForwardSlashes(relative(process.cwd(), full)),
        content: readFileSync(full, "utf8"),
      });
    }
  };
  walk(root);
  return collected;
}

/** Read a set of roots (skipping ones that do not exist). */
export function readRoots(roots: readonly string[]): TreeFile[] {
  const files: TreeFile[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    files.push(...readTree(root));
  }
  return files;
}

interface ParsedPatch {
  changedFiles: string[];
  symbols: string[];
  concepts: string[];
}

/** Extract probe tokens from a unified diff. */
export function parsePatch(patch: string): ParsedPatch {
  const changedFiles: string[] = [];
  const addedLines: string[] = [];

  for (const line of patch.split(/\r?\n/)) {
    const diff = DIFF_FILE_RE.exec(line);
    if (diff) {
      changedFiles.push(diff[2]);
      continue;
    }
    const plus = PLUS_FILE_RE.exec(line);
    if (plus) {
      changedFiles.push(plus[1]);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      addedLines.push(line.slice(1));
    }
  }

  const symbols: string[] = [];
  const concepts: string[] = [];
  const importTargets: string[] = [];

  for (const added of addedLines) {
    for (const match of added.matchAll(DECLARATION_RE)) {
      symbols.push(match[1]);
    }
    for (const match of added.matchAll(IMPORT_RE)) {
      const target = match[1] ?? match[2];
      if (target) importTargets.push(target);
    }
    for (const match of added.matchAll(STRING_RE)) {
      concepts.push(match[1]);
    }
  }

  const fileTokens = uniq(
    changedFiles
      .map((path) => basename(toForwardSlashes(path)))
      .filter((name) => !GENERIC_BASENAMES.has(name.toLowerCase())),
  );
  const symbolTokens = uniq(symbols.map(cleanToken).filter(isUsefulSymbol)).slice(
    0,
    MAX_TOKENS_PER_KIND,
  );
  const conceptCandidates = [...concepts, ...importTargets].map(cleanToken);
  const conceptTokens = uniq(conceptCandidates.filter(isUsefulConcept)).slice(
    0,
    MAX_TOKENS_PER_KIND,
  );

  return { changedFiles: fileTokens, symbols: symbolTokens, concepts: conceptTokens };
}

function findFileProbe(index: TreeIndex, token: string): Probe {
  const hits = index.byBasename.get(token.toLowerCase()) ?? [];
  return { token, kind: "file", hits: hits.slice(0, MAX_HITS_PER_PROBE) };
}

function findLineHits(
  index: TreeIndex,
  fileMatch: (content: string) => boolean,
  lineMatch: (line: string) => boolean,
): string[] {
  const hits: string[] = [];
  for (const file of index.files) {
    if (!fileMatch(file.content)) continue;
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (lineMatch(lines[i])) {
        hits.push(`${file.path}:${i + 1}`);
        break;
      }
    }
    if (hits.length >= MAX_HITS_PER_PROBE) break;
  }
  return hits.slice(0, MAX_HITS_PER_PROBE);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findSymbolProbe(index: TreeIndex, token: string): Probe {
  const pattern = new RegExp(`\\b${escapeRegExp(token)}\\b`);
  const hits = findLineHits(
    index,
    (content) => content.includes(token),
    (line) => pattern.test(line),
  );
  return { token, kind: "symbol", hits };
}

function findConceptProbe(index: TreeIndex, token: string): Probe {
  // One case-insensitive regex per probe; no per-file lowercase copy.
  const pattern = new RegExp(escapeRegExp(token), "i");
  const hits = findLineHits(
    index,
    (content) => pattern.test(content),
    (line) => pattern.test(line),
  );
  return { token, kind: "concept", hits };
}

/**
 * Classify one commit patch against the probe index. Always returns a verdict;
 * there is no "unknown / judgement needed" branch.
 */
export function classifyPatch(
  id: string,
  patch: string,
  index: TreeIndex,
  subject?: string,
): Verdict {
  const parsed = parsePatch(patch);
  const strongProbes: Probe[] = [
    ...parsed.changedFiles.map((token) => findFileProbe(index, token)),
    ...parsed.symbols.map((token) => findSymbolProbe(index, token)),
  ];

  if (strongProbes.length === 0 && parsed.concepts.length === 0) {
    return {
      id,
      subject,
      verdict: "UNPROVEN",
      reason:
        "patch yielded no changed file paths, declarations, imports or string literals — no probe could run",
      probes: [],
    };
  }

  const strong = strongProbes.find((probe) => probe.hits.length > 0);
  if (strong) {
    return {
      id,
      subject,
      verdict: "PORT",
      reason: `${strong.kind} "${strong.token}" exists at ${strong.hits[0]}`,
      probes: strongProbes,
    };
  }

  // Only pay for the substring scan when nothing strong matched.
  const conceptProbes = parsed.concepts.map((token) => findConceptProbe(index, token));
  const probes = [...strongProbes, ...conceptProbes];
  const concept = conceptProbes.find((probe) => probe.hits.length > 0);
  if (concept) {
    return {
      id,
      subject,
      verdict: "RULE",
      reason: `concept "${concept.token}" appears at ${concept.hits[0]} — adopt the rule, not the code`,
      probes,
    };
  }

  const zeroHits = probes.map((probe) => `${probe.kind}:${probe.token}`).join(", ");
  return {
    id,
    subject,
    verdict: "NOT-APPLICABLE",
    reason: `no subsystem match; ${probes.length} probe(s) returned zero hits: ${zeroHits}`,
    probes,
  };
}

interface ManifestEntry {
  id: string;
  subject?: string;
  patch?: string;
  file?: string;
}

function loadManifest(path: string): ManifestEntry[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) return [];
  const entries: ManifestEntry[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string") continue;
    entries.push({
      id: record.id,
      subject: typeof record.subject === "string" ? record.subject : undefined,
      patch: typeof record.patch === "string" ? record.patch : undefined,
      file: typeof record.file === "string" ? record.file : undefined,
    });
  }
  return entries;
}

function loadPatchSources(args: {
  patch?: string;
  dir?: string;
  manifest?: string;
}): { id: string; subject?: string; patch: string }[] {
  const sources: { id: string; subject?: string; patch: string }[] = [];

  if (args.manifest) {
    for (const entry of loadManifest(args.manifest)) {
      const patch = entry.patch ?? (entry.file ? readFileSync(entry.file, "utf8") : "");
      sources.push({ id: entry.id, subject: entry.subject, patch });
    }
  }
  if (args.patch) {
    sources.push({
      id: basename(args.patch).replace(/\.patch$/i, ""),
      patch: readFileSync(args.patch, "utf8"),
    });
  }
  if (args.dir) {
    for (const file of readdirSync(args.dir)) {
      if (!file.toLowerCase().endsWith(".patch")) continue;
      sources.push({
        id: file.replace(/\.patch$/i, ""),
        patch: readFileSync(join(args.dir, file), "utf8"),
      });
    }
  }
  return sources;
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function formatVerdict(verdict: Verdict): string {
  const header = `${verdict.id}  [${verdict.verdict}]${verdict.subject ? `  ${verdict.subject}` : ""}`;
  const detail = verdict.probes
    .filter((probe) => probe.hits.length > 0)
    .map((probe) => `    ${probe.kind}:${probe.token} → ${probe.hits.join(", ")}`);
  return [header, `    ${verdict.reason}`, ...detail].join("\n");
}

function main(argv: readonly string[]): number {
  const patch = flagValue(argv, "--patch");
  const dir = flagValue(argv, "--dir");
  const manifest = flagValue(argv, "--manifest");
  const rootFlag = flagValue(argv, "--root");
  const roots = rootFlag ? rootFlag.split(",").map((r) => r.trim()) : DEFAULT_ROOTS;
  const json = argv.includes("--json");
  const allowUnproven = argv.includes("--allow-unproven");

  if (!patch && !dir && !manifest) {
    console.error(
      "usage: commit-digest --dir <patches> | --patch <file> | --manifest <json> [--root src] [--json] [--allow-unproven]",
    );
    return 2;
  }

  const index = buildIndex(readRoots(roots));
  const sources = loadPatchSources({ patch, dir, manifest });
  if (sources.length === 0) {
    console.error("❌ no patch sources found");
    return 2;
  }

  const verdicts = sources.map((source) =>
    classifyPatch(source.id, source.patch, index, source.subject),
  );

  if (json) {
    console.log(JSON.stringify(verdicts, null, 2));
  } else {
    console.log(
      `Commit digest: ${verdicts.length} commit(s) against ${index.files.length} file(s) under ${roots.join(", ")}/\n`,
    );
    for (const verdict of verdicts) console.log(`${formatVerdict(verdict)}\n`);
  }

  const unproven = verdicts.filter((verdict) => verdict.verdict === "UNPROVEN");
  if (unproven.length > 0) {
    console.error(
      `❌ ${unproven.length} commit(s) UNPROVEN — provide a readable patch so every commit gets a verdict.`,
    );
    return allowUnproven ? 0 : 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
