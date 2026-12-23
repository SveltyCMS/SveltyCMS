/**
 * @file scripts/ci/ci-tier-classifier.mjs
 * @description Dependency-free FAST/FULL tier classifier for `.github/workflows/ci.yml`.
 *
 * Features:
 * - Pure `classifyCiTier` / `classifyCiEvent` / `classifyChangedPaths` core, importable by unit tests
 * - Same-repo promotion PRs (`next` → `main`) run FAST: the head SHA already ran
 *   the full matrix on the push to `next`, so the PR does not duplicate it
 * - Fails safe to FULL when the diff base is missing, the diff fails, or a
 *   runtime/security/gate path changed
 * - Runs under plain `node` in the plan job (before Bun or svelte-kit setup)
 * - Writes `tier`/`reason` to `$GITHUB_OUTPUT` and renders `$GITHUB_STEP_SUMMARY`
 *
 * Usage:
 *   EVENT=pull_request REF=refs/pull/1/merge PR_BASE=<sha> AFTER=<sha> \
 *     node scripts/ci/ci-tier-classifier.mjs
 */

import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {"fast" | "full"} CiTier
 * @typedef {{ tier: CiTier, reason: string }} TierDecision
 * @typedef {{
 *   eventName?: string,
 *   ref?: string,
 *   base?: string,
 *   diffFailed?: boolean,
 *   changedPaths?: readonly string[],
 *   headRef?: string,
 *   baseRef?: string,
 *   sameRepoHead?: boolean,
 * }} ClassifyInput
 */

/**
 * Path prefixes that require the FULL matrix. Any runtime source, gate tooling,
 * workflow wiring, or cross-layer test surface lives here; adding a new top-level
 * area under `src/` or `scripts/` is covered automatically by the directory rules.
 */
export const FULL_TIER_PREFIXES = Object.freeze([
  "src/",
  "scripts/",
  "packages/",
  ".github/",
  ".githooks/",
  "project.inlang/",
  "tests/integration/",
  "tests/benchmarks/",
  "tests/e2e/",
  "tests/extensions/",
  "tests/kernel/",
  "tests/browser/",
  "tests/config/",
  "tests/harness/",
  "tests/mutation/",
  "tests/security-corpus/",
  "tests/verification/",
]);

/** Root-level files whose change invalidates the fast tier's assumptions. */
export const FULL_TIER_FILES = Object.freeze([
  "package.json",
  "bun.lock",
  "bunfig.toml",
  ".npmrc",
  ".node-version",
  "vite.config.ts",
  "svelte.config.js",
  "vitest.config.ts",
  "vitest.browser.config.ts",
  "vitest.dom.config.ts",
  "playwright.config.ts",
  "tsconfig.json",
  "path-aliases.ts",
  "semgrep.yml",
  "tests/docker-compose.yml",
  "tests/critical-test-paths.ts",
  "tests/route-test-coverage.ts",
]);

const FULL_TIER_FILE_SET = new Set(FULL_TIER_FILES);

/**
 * Normalizes a git path to forward slashes and strips a leading `./`.
 * @param {string} file
 * @returns {string}
 */
function normalizePath(file) {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * @param {string} file
 * @returns {boolean}
 */
export function isFullTierPath(file) {
  const normalized = normalizePath(file);
  if (!normalized) return false;
  if (FULL_TIER_FILE_SET.has(normalized)) return true;
  return FULL_TIER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * @param {readonly string[]} changedPaths
 * @returns {TierDecision}
 */
export function classifyChangedPaths(changedPaths) {
  const matched = changedPaths.find((file) => isFullTierPath(file));
  if (matched) {
    return {
      tier: "full",
      reason: `runtime, security, or gate path changed: ${matched}`,
    };
  }
  return {
    tier: "fast",
    reason: "docs or unit-only change — fast checks only",
  };
}

/**
 * @param {string | undefined} base
 * @returns {boolean}
 */
export function isValidDiffBase(base) {
  if (typeof base !== "string") return false;
  if (!/^[0-9a-f]{40}$/i.test(base)) return false;
  return !/^0+$/.test(base);
}

/**
 * Event-driven tier decision that short-circuits before diffing. Returns null
 * when the diff must be inspected.
 * @param {ClassifyInput} input
 * @returns {TierDecision | null}
 */
export function classifyCiEvent(input) {
  const eventName = input.eventName ?? "";
  const ref = input.ref ?? "";

  if (eventName === "merge_group") return { tier: "full", reason: "merge queue" };
  if (eventName === "schedule") return { tier: "full", reason: "nightly" };
  if (eventName === "workflow_dispatch") return { tier: "full", reason: "manual dispatch" };
  // Every push to an integration/release branch runs the full matrix. `next` is
  // the branch the merge queue and release promote from, so a fast-only push
  // could land DB/E2E regressions while showing a green required check.
  if (eventName === "push" && ref === "refs/heads/main") {
    return { tier: "full", reason: "push to main" };
  }
  if (eventName === "push" && ref === "refs/heads/next") {
    return { tier: "full", reason: "push to next" };
  }
  // Promotion PR (`next` → `main`, same repository): the head SHA was already
  // pushed to `next`, where the push event ran the full matrix. Re-running the
  // identical job matrix on the PR would double CI cost for no new evidence.
  // Fork PRs never qualify (`head.repo` differs from the target repo), and
  // merge-queue/main runs cover the merged tree.
  if (
    eventName === "pull_request" &&
    input.sameRepoHead === true &&
    input.headRef === "next" &&
    input.baseRef === "main"
  ) {
    return {
      tier: "fast",
      reason:
        "promotion PR (next → main) — the head SHA already ran the full matrix on push to next",
    };
  }
  return null;
}

/**
 * Pure tier decision. Event-driven triggers short-circuit before diffing; an
 * absent/invalid base or a failed `git diff` fails safe to FULL.
 * @param {ClassifyInput} input
 * @returns {TierDecision}
 */
export function classifyCiTier(input) {
  const eventDecision = classifyCiEvent(input);
  if (eventDecision) return eventDecision;

  if (!isValidDiffBase(input.base)) {
    return {
      tier: "full",
      reason: `no diff base (${input.eventName || "unknown"}) — fail-safe`,
    };
  }
  if (input.diffFailed) {
    return { tier: "full", reason: "diff failed — fail-safe" };
  }
  return classifyChangedPaths(input.changedPaths ?? []);
}

/**
 * @param {string} base
 * @param {string} after
 * @returns {{ failed: boolean, paths: string[] }}
 */
function readChangedPaths(base, after) {
  const diff = spawnSync("git", ["diff", "--name-only", base, after], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (diff.error || diff.status !== 0) return { failed: true, paths: [] };
  return {
    failed: false,
    paths: diff.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  };
}

/**
 * @param {TierDecision} decision
 */
function announce(decision) {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `tier=${decision.tier}\nreason=${decision.reason}\n`);
  } else {
    console.log(JSON.stringify(decision));
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const fastDetail = decision.reason.startsWith("promotion PR")
      ? "Fast checks only — the head SHA already ran the full matrix on the push to `next`; merge queue and main pushes still run the full matrix."
      : "Fast checks only — no runtime, security, or gate path changed. The merge queue and nightly still run the full matrix.";
    const lines = [
      `### 🧭 CI tier: **${decision.tier}**`,
      "",
      `Reason: ${decision.reason}.`,
      "",
      decision.tier === "full" ? "DB ×4, Bench and E2E matrix are enabled." : fastDetail,
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  }
}

function main() {
  const eventName = process.env.EVENT ?? "";
  const ref = process.env.REF ?? "";
  const base =
    eventName === "pull_request" ? (process.env.PR_BASE ?? "") : (process.env.BEFORE ?? "");
  const after = process.env.AFTER || "HEAD";
  const headRef = process.env.PR_HEAD_REF ?? "";
  const baseRef = process.env.PR_BASE_REF ?? "";
  const sameRepoHead =
    eventName === "pull_request" &&
    Boolean(process.env.PR_HEAD_REPO) &&
    process.env.PR_HEAD_REPO === process.env.REPO;

  let decision = classifyCiEvent({ eventName, ref, headRef, baseRef, sameRepoHead });
  if (!decision) {
    if (!isValidDiffBase(base)) {
      decision = { tier: "full", reason: `no diff base (${eventName || "unknown"}) — fail-safe` };
    } else {
      const diff = readChangedPaths(base, after);
      decision = diff.failed
        ? { tier: "full", reason: "diff failed — fail-safe" }
        : classifyChangedPaths(diff.paths);
    }
  }
  announce(decision);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = resolve(fileURLToPath(import.meta.url));
if (invokedPath === modulePath) main();
