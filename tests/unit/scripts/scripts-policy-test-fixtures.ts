/**
 * @file tests/unit/scripts/scripts-policy-test-fixtures.ts
 * @description Shared fixtures for policy-script unit tests: repo-root file reads,
 * cached source scans, recursive file collection, and temp-workspace lifecycle.
 *
 * Features:
 * - Repo root resolved from this helper, independent of the worker cwd
 * - Temp-workspace registry cleaned by `cleanupPolicyTempWorkspaces()` in `afterEach`
 * - Hierarchical fixture writers that create parent directories
 * - Extension-filtered recursive walker plus a cached multi-pattern source scanner
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

/** Repository root (`tests/unit/scripts/` → repo root). */
export const POLICY_REPO_ROOT = resolve(import.meta.dirname, "../../..");

const tempWorkspaces: string[] = [];

/** Creates an OS temp workspace and registers it for `cleanupPolicyTempWorkspaces()`. */
export function createPolicyTempWorkspace(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempWorkspaces.push(dir);
  return dir;
}

/** Removes every workspace registered through `createPolicyTempWorkspace()`. */
export function cleanupPolicyTempWorkspaces(): void {
  for (const dir of tempWorkspaces.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Writes `content` under `root` at `relativePath` (creating parents); returns the absolute path. */
export function writePolicyFixture(root: string, relativePath: string, content: string): string {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
  return absolute;
}

/** Writes a pretty-printed JSON fixture; returns the absolute path. */
export function writePolicyJsonFixture(root: string, relativePath: string, value: unknown): string {
  return writePolicyFixture(root, relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** Reads a repo-relative file as UTF-8. */
export function readPolicyRepoFile(relativePath: string): string {
  return readFileSync(join(POLICY_REPO_ROOT, relativePath), "utf8");
}

/** Reads and parses a repo-relative JSON file. */
export function readPolicyRepoJson<T>(relativePath: string): T {
  return JSON.parse(readPolicyRepoFile(relativePath)) as T;
}

export interface CollectPolicyFilesOptions {
  /** Directory names skipped during the walk (e.g. `node_modules`, `generated`). */
  readonly skipDirs?: ReadonlySet<string>;
}

/** Recursively collects files under `dir` whose name ends with one of `extensions`. */
export function collectPolicyFiles(
  dir: string,
  extensions: readonly string[],
  options: CollectPolicyFilesOptions = {},
): string[] {
  if (!existsSync(dir)) return [];
  const skip = options.skipDirs ?? new Set<string>();
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(join(current, entry.name));
      } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
        out.push(join(current, entry.name));
      }
    }
  };
  walk(dir);
  return out;
}

export interface PolicySourceScan {
  /** Repo-relative POSIX paths, in the order they were collected. */
  readonly files: readonly string[];
  /** Repo-relative paths whose cached content matches `pattern`. */
  matching(pattern: RegExp): string[];
}

/**
 * Reads each file once so several rules can be evaluated over the same tree
 * without re-walking or re-reading it. Results are repo-relative POSIX paths.
 */
export function createPolicyScan(
  files: readonly string[],
  root: string = POLICY_REPO_ROOT,
): PolicySourceScan {
  const entries = files.map((file) => ({
    relativePath: relative(root, file).replaceAll("\\", "/"),
    source: readFileSync(file, "utf8"),
  }));
  return {
    files: entries.map((entry) => entry.relativePath),
    matching(pattern: RegExp): string[] {
      const matcher = new RegExp(pattern.source, pattern.flags.replaceAll("g", ""));
      return entries
        .filter((entry) => matcher.test(entry.source))
        .map((entry) => entry.relativePath);
    },
  };
}
