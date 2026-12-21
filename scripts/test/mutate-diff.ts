#!/usr/bin/env bun
/**
 * @file scripts/test/mutate-diff.ts
 * @description Diff-scoped mutation gate for the pre-push hook. Delegates to
 * the curated mutation pool in mutate-core.ts with `--changed`, which selects
 * seams whose target or test file appears in the push diff (base resolved by
 * mutate-core: explicit base, origin/next, or @{upstream}).
 *
 * Usage: bun run scripts/test/mutate-diff.ts [--base=<ref>] [--dry-run] [--max=<n>]
 * Pass --full to run the whole curated pool instead of the changed subset.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
const args = process.argv.slice(2).filter((arg) => arg !== "--full");
const full = process.argv.includes("--full");

const result = spawnSync(
  "bun",
  ["run", "scripts/test/mutate-core.ts", ...(full ? [] : ["--changed"]), ...args],
  { cwd: ROOT, stdio: "inherit", shell: false },
);

process.exit(result.status ?? 1);
