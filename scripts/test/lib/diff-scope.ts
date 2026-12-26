/**
 * @file scripts/test/lib/diff-scope.ts
 * @description Shared git-diff helpers for the two diff-driven gates:
 * `scripts/test/check-patch-coverage.ts` (statement coverage of added lines)
 * and `scripts/test/mutate-diff.ts` (mechanical mutants on added lines).
 *
 * Base resolution and the added-line parser live in one module so both gates
 * agree on what "changed" means for the same push.
 */

import { spawnSync as nodeSpawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Unit-test setup mocks `node:child_process`; git helpers must keep working
// there, so prefer the real builtin when the runtime exposes it.
const spawnSync: typeof nodeSpawnSync =
  (process as any).getBuiltinModule?.("node:child_process")?.spawnSync ?? nodeSpawnSync;

export const ROOT = join(import.meta.dirname, "../../..");

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Unified diffs for large pushes exceed spawnSync's 1 MiB default output cap. */
const GIT_MAX_BUFFER_BYTES = 128 * 1024 * 1024;

/** Run `git` in `cwd` (defaults to the repo root) without a shell. */
export function git(args: readonly string[], cwd: string = ROOT): GitResult {
  // A git hook (pre-commit/pre-push) exports GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE.
  // Those override `cwd`, so a diff-scope query aimed at another directory would
  // silently read the hook's own repository instead. Scrub them: `cwd` is the
  // only authority for which repo a call targets.
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    env,
  });
  const stderr = result.stderr?.trim() || (result.error ? String(result.error) : "");
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr };
}

function revExists(ref: string, cwd: string): boolean {
  return git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd).status === 0;
}

/** Base SHA GitHub Actions checked out against (PR base or push `before`). */
function githubEventBase(cwd: string): string | null {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) return null;
  try {
    const event = JSON.parse(readFileSync(eventPath, "utf8")) as {
      before?: string;
      pull_request?: { base?: { sha?: string } };
    };
    const base = event.pull_request?.base?.sha ?? event.before;
    if (!base || /^0+$/.test(base)) return null;
    return revExists(base, cwd) ? base : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the commit a diff is computed against:
 * explicit `--base` > `DIFF_BASE` env > GitHub event base > merge-base with
 * `origin/next` > merge-base with `@{upstream}` > `HEAD~1`.
 */
export function resolveDiffBase(
  explicitBase: string | null | undefined,
  cwd: string = ROOT,
): string {
  const explicit = explicitBase?.trim();
  if (explicit) {
    if (!revExists(explicit, cwd)) {
      throw new Error(`Diff base "${explicit}" is not a commit in this clone`);
    }
    return explicit;
  }
  const envBase = process.env.DIFF_BASE?.trim();
  if (envBase) {
    if (!revExists(envBase, cwd)) {
      throw new Error(`DIFF_BASE "${envBase}" is not a commit in this clone`);
    }
    return envBase;
  }
  const eventBase = githubEventBase(cwd);
  if (eventBase) return eventBase;
  for (const upstream of ["origin/next", "@{upstream}"]) {
    if (!revExists(upstream, cwd)) continue;
    const mergeBase = git(["merge-base", "HEAD", upstream], cwd);
    const sha = mergeBase.stdout.trim();
    if (mergeBase.status === 0 && sha) return sha;
  }
  if (revExists("HEAD~1", cwd)) return "HEAD~1";
  throw new Error("Cannot resolve a diff base — pass --base=<ref> or set DIFF_BASE");
}

/**
 * Parse a unified diff (`git diff -U0`) into `new-file path → added line numbers`.
 * Only the new-side hunk coordinate matters; removed lines consume no new-side line.
 */
export function parseAddedLinesFromDiff(diffText: string): Map<string, Set<number>> {
  const additions = new Map<string, Set<number>>();
  let current: Set<number> | null = null;
  let nextLine = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        current = null;
        continue;
      }
      const path = target.startsWith("b/") ? target.slice(2) : target;
      current = additions.get(path) ?? new Set<number>();
      additions.set(path, current);
      continue;
    }
    if (line.startsWith("@@ ")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) nextLine = Number(hunk[1]);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+")) {
      current.add(nextLine);
      nextLine += 1;
    } else if (line.startsWith(" ")) {
      nextLine += 1;
    }
    // "-" (removed) and "\" (no newline marker) consume no new-side line.
  }
  return additions;
}

/**
 * Added lines for every path in the working tree relative to `base`
 * (`git diff -U0 base`). Untracked files are not part of `git diff`, so their
 * whole content is reported as added.
 */
export function collectAddedLines(base: string, cwd: string = ROOT): Map<string, Set<number>> {
  const diff = git(["diff", "-U0", "--no-color", "--no-ext-diff", base, "--"], cwd);
  if (diff.status !== 0) throw new Error(`git diff ${base} failed: ${diff.stderr.trim()}`);
  const additions = parseAddedLinesFromDiff(diff.stdout);

  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], cwd);
  for (const file of untracked.stdout.split("\0").filter(Boolean)) {
    if (additions.has(file)) continue;
    try {
      const path = join(cwd, file);
      if (statSync(path).size > 2_000_000) continue;
      const content = readFileSync(path, "utf8");
      if (content.includes("\0")) continue;
      const count = content === "" ? 0 : content.split("\n").length;
      if (count === 0) continue;
      const lines = new Set<number>();
      for (let line = 1; line <= count; line += 1) lines.add(line);
      additions.set(file, lines);
    } catch {
      // Unreadable untracked entry (dangling symlink, device) — nothing to measure.
    }
  }
  return additions;
}

const PATCH_TARGET_RE = /\.(ts|js|mts|cts)$/;

/**
 * Files whose added lines the patch-coverage gate measures: source TypeScript /
 * JavaScript under `src/`, without generated paraglide output, declaration
 * files, `.svelte.ts` rune modules (covered by the DOM suite) and test files.
 */
export function isPatchTarget(file: string): boolean {
  const path = file.replace(/\\/g, "/");
  if (!path.startsWith("src/") || path.startsWith("src/paraglide/")) return false;
  if (!PATCH_TARGET_RE.test(path)) return false;
  if (path.endsWith(".d.ts") || path.endsWith(".svelte.ts")) return false;
  return !/\.(test|spec)\.[cm]?[jt]s$/.test(path);
}

/** Sorted copy of `additions` restricted to patch targets with at least one added line. */
export function patchTargetAdditions(
  additions: ReadonlyMap<string, ReadonlySet<number>>,
): Map<string, Set<number>> {
  const targets = new Map<string, Set<number>>();
  for (const [file, lines] of additions) {
    if (lines.size === 0 || !isPatchTarget(file)) continue;
    targets.set(file, new Set(lines));
  }
  return targets;
}

/**
 * Repo-relative paths changed since `base` (committed + staged + unstaged +
 * untracked), deletions included — the scope input for test selection and for
 * deciding which coverage gates a push needs.
 */
export function collectChangedPaths(base: string, cwd: string = ROOT): string[] {
  // Mirrors Vitest's GitVCSProvider.findChangedFiles: committed since the merge
  // base (`<base>...HEAD`), staged, and unstaged + untracked. Deletions count.
  const paths = new Set<string>();
  const queries: string[][] = [
    ["diff", "--name-only", "-z", `${base}...HEAD`],
    ["diff", "--cached", "--name-only", "-z"],
    ["ls-files", "--other", "--modified", "--exclude-standard", "-z"],
  ];
  for (const args of queries) {
    const out = git(args, cwd);
    if (out.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${out.stderr.trim()}`);
    }
    for (const file of out.stdout.split("\0")) {
      const normalized = file.trim().replace(/\\/g, "/");
      if (normalized) paths.add(normalized);
    }
  }
  return [...paths].sort();
}
