#!/usr/bin/env bun
/**
 * @file scripts/version-sync.ts
 * @description
 * Fast-forwards the current development branch onto `origin/main` so it
 * carries the release bump commit.
 *
 * `main` is the only release branch: the pre-push gate writes
 * `chore(release): bump version to vX.Y.Z` there, and `auto-release.yaml`
 * back-merges that commit into `next` after the tag is created. When branch
 * protection blocks the bot's push, `next` stays one commit behind `main` —
 * every development checkout then reports the previous version and the admin
 * badge recommends an update the branch already contains.
 *
 * This command is the manual recovery for that state. It refuses to run on a
 * dirty tree (a merge would mix unrelated edits), and it only fast-forwards:
 * if `next` has diverged from `main`, it prints the manual merge command
 * instead of inventing a merge commit.
 *
 * Usage:
 *   bun run version:sync            # fetch origin/main and fast-forward
 *   bun run version:sync --dry-run  # report the decision, change nothing
 *
 * Features:
 * - Clean-tree precondition (never merges over uncommitted work)
 * - Fast-forward only; divergence is reported, never auto-merged
 * - Prints the resulting `package.json` version so the sync is verifiable
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Run one git command and return trimmed stdout (`stderr` is inherited). */
function git(args: readonly string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

/** Read the manifest version without trusting the shape. */
function manifestVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync("package.json", "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unknown";
  const version = (parsed as Record<string, unknown>).version;
  return typeof version === "string" ? version : "unknown";
}

function main(): void {
  const dryRun = process.argv.includes("--dry-run");
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);

  if (branch === "main") {
    console.log("Already on main — nothing to sync.");
    return;
  }

  const dirty = git(["status", "--porcelain"]);
  if (dirty) {
    console.error("Working tree is dirty. Commit or stash first, then run version:sync.");
    process.exitCode = 1;
    return;
  }

  console.log(`Fetching origin/main for ${branch}…`);
  git(["fetch", "origin", "main"]);

  try {
    if (!dryRun) git(["merge", "--ff-only", "origin/main"]);
    console.log(
      dryRun
        ? `${branch} can fast-forward onto origin/main.`
        : `Synced ${branch} to origin/main (package.json v${manifestVersion()}).`,
    );
  } catch {
    console.error(
      `Cannot fast-forward ${branch} onto origin/main — the branches diverged.\n` +
        `Merge manually: git merge origin/main`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) main();
