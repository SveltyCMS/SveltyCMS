/**
 * @file tests/unit/ci/ci-tier-contract.test.ts
 * @description Structural contract for the two-tier `ci.yml` split.
 *
 * The workflow runs a FAST tier (docs/unit-only pull requests, plus same-repo
 * promotion PRs whose head SHA already ran FULL on the push to `next`) and a FULL
 * tier (merge queue, nightly, manual dispatch, every push to `next` or `main`).
 * Two mistakes are silent and expensive, so they are pinned here:
 *
 * 1. A gated job that references `needs.plan.outputs.tier` **without** `plan` in
 *    its `needs` list. The expression evaluates to an empty string, the job is
 *    always skipped, and the full matrix stops running without any red check.
 * 2. `paths-ignore` on `pull_request`. GitHub never reports a required check for
 *    a workflow that path filters skip, so docs-only PRs become unmergeable.
 *
 * @see .github/workflows/ci.yml
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyChangedPaths,
  classifyCiTier,
  isFullTierPath,
} from "../../../scripts/ci/ci-tier-classifier.mjs";

const ROOT = join(import.meta.dirname, "../../..");
const CI_YML = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
const POLICY_RUNNER = readFileSync(
  new URL("../../../scripts/runs/run-policy-gates.ts", import.meta.url),
  "utf8",
);
const SECURITY_YML = readFileSync(
  new URL("../../../.github/workflows/security-assurance.yml", import.meta.url),
  "utf8",
);

/** Real top-level entries in a directory, mapped to representative file paths. */
function realTopLevelPaths(relativeDir: string): string[] {
  const dir = join(ROOT, relativeDir);
  return readdirSync(dir)
    .sort()
    .map((entry) => {
      const isDirectory = statSync(join(dir, entry)).isDirectory();
      return isDirectory ? `${relativeDir}/${entry}/index.ts` : `${relativeDir}/${entry}`;
    });
}

/** Split the file into top-level two-space keys (`on:` children and jobs alike). */
function blocks(text: string): Map<string, string> {
  const result = new Map<string, string>();
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (current) result.set(current, buffer.join("\n"));
  };
  for (const line of text.split("\n")) {
    const key = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (key) {
      flush();
      current = key[1]!;
      buffer = [line];
      continue;
    }
    if (current) buffer.push(line);
  }
  flush();
  return result;
}

/** Job dependencies, accepting both `needs: [a, b]` and the block-list form. */
function needsOf(body: string): string[] {
  const inline = /needs: \[([^\]]*)\]/.exec(body);
  if (inline) {
    return inline[1]!
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  const block = /needs:\s*\n((?:\s*-\s*[a-z0-9-]+\s*\n)+)/.exec(`${body}\n`);
  if (!block) return [];
  return [...block[1]!.matchAll(/-\s*([a-z0-9-]+)/g)].map((match) => match[1]!);
}

const jobs = blocks(CI_YML);

describe("ci.yml two-tier contract", () => {
  it("declares the full-tier triggers and keeps pull_request unfiltered", () => {
    expect(CI_YML).toMatch(/^ {2}merge_group:\s*$/m);
    expect(CI_YML).toMatch(/^ {2}schedule:\s*$/m);
    expect(CI_YML).toMatch(/^ {2}workflow_dispatch:\s*$/m);

    const pullRequest = blocks(CI_YML).get("pull_request") ?? "";
    expect(pullRequest).not.toMatch(/paths-ignore/);
  });

  it("gate every tier-aware job on plan being a direct dependency", () => {
    const tierAware = [...jobs.entries()].filter(([, body]) =>
      body.includes("needs.plan.outputs.tier"),
    );
    // The gate must actually exist, otherwise this test is vacuous.
    expect(tierAware.length).toBeGreaterThanOrEqual(5);

    for (const [name, body] of tierAware) {
      expect(
        needsOf(body),
        `${name} references needs.plan.outputs but does not need plan`,
      ).toContain("plan");
    }
  });

  it("keeps the full matrix on the events that can merge or release", () => {
    for (const job of [
      "docker-cache",
      "db-tests",
      "bench-core",
      "bench-summary",
      "e2e-build",
      "e2e-prep",
      "e2e",
      "e2e-coverage",
      "production-contract",
    ]) {
      const body = jobs.get(job);
      expect(body, `missing job ${job}`).toBeDefined();
      expect(body!, `${job} must be gated to the full tier`).toContain(
        "needs.plan.outputs.tier == 'full'",
      );
    }
  });

  it("fails the gate only on failure or cancellation, never on skipped", () => {
    const gate = jobs.get("all-green");
    expect(gate, "missing all-green job").toBeDefined();
    expect(gate!).toContain("if: always()");
    expect(gate!).toMatch(/contains\(needs\.\*\.result, 'failure'\)/);
    expect(gate!).toMatch(/contains\(needs\.\*\.result, 'cancelled'\)/);
    expect(gate!).not.toMatch(/contains\(needs\.\*\.result, 'skipped'\)/);
  });

  it("invokes the tested tier classifier instead of an inline path regex", () => {
    expect(CI_YML).toContain("run: node scripts/ci/ci-tier-classifier.mjs");
  });

  it("passes promotion-PR metadata to the tier classifier", () => {
    const plan = jobs.get("plan") ?? "";
    expect(plan).toContain("PR_HEAD_REF: ${{ github.event.pull_request.head.ref }}");
    expect(plan).toContain("PR_BASE_REF: ${{ github.event.pull_request.base.ref }}");
    expect(plan).toContain("PR_HEAD_REPO: ${{ github.event.pull_request.head.repo.full_name }}");
    expect(plan).toContain("REPO: ${{ github.repository }}");
  });

  it("gives E2E shards retry headroom and caps the summary/gate jobs", () => {
    expect(jobs.get("e2e")!).toContain("timeout-minutes: 8");
    expect(jobs.get("bench-summary")!).toContain("timeout-minutes: 5");
    expect(jobs.get("all-green")!).toContain("timeout-minutes: 5");
  });

  it("runs the per-area budget and PR patch-coverage gates in the unit job", () => {
    expect(CI_YML).toContain("bun run test:coverage:budget");
    expect(CI_YML).toContain("bun run test:coverage:patch");
    expect(CI_YML).toMatch(/fetch-depth: 0/);
    expect(CI_YML).toContain("PR_BASE_SHA");
    expect(CI_YML).toMatch(
      /github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/,
    );
  });

  it("splits the DOM component suite onto its own parallel whitebox runner", () => {
    const whitebox = jobs.get("whitebox");
    expect(whitebox!).toContain("task: 04-components");
    expect(whitebox!).toContain("if: matrix.task == '04-components'");
    expect(whitebox!).toContain("bun run test:unit:components:coverage");
    expect(whitebox!).toContain("if: matrix.task == '01-policy' || matrix.task == '01-deploy'");
  });

  it("splits extension certification and the SQLite kernel onto their own whitebox runners", () => {
    const whitebox = jobs.get("whitebox");
    expect(whitebox, "missing whitebox job").toBeDefined();
    expect(whitebox!).toContain("task: 04-extensions");
    expect(whitebox!).toContain("task: 04-kernel");

    const extensionsStep = whitebox!.slice(
      whitebox!.indexOf("- name: Extension certification & sandbox tests"),
      whitebox!.indexOf("- name: SQLite kernel & property-fuzz tests"),
    );
    expect(extensionsStep).toContain("if: matrix.task == '04-extensions'");
    expect(extensionsStep).toContain("bun run test:extensions");
    expect(extensionsStep).toContain("/tmp/unit-extensions.log");

    const kernelStep = whitebox!.slice(
      whitebox!.indexOf("- name: SQLite kernel & property-fuzz tests"),
      whitebox!.indexOf("- name: Mutation harness"),
    );
    expect(kernelStep).toContain("if: matrix.task == '04-kernel'");
    expect(kernelStep).toContain("bun run test:kernel");
    expect(kernelStep).toContain("/tmp/unit-kernel.log");

    // 04-unit no longer serially runs either suite.
    const unitMatrixEntry = whitebox!.slice(
      whitebox!.indexOf("task: 04-unit"),
      whitebox!.indexOf("task: 04-components"),
    );
    expect(unitMatrixEntry).not.toContain("test:extensions");
    expect(unitMatrixEntry).not.toContain("test:kernel");

    // The failure annotation covers both new runners and their logs.
    const annotate = whitebox!.slice(
      whitebox!.indexOf("- name: Annotate unit failure"),
      whitebox!.indexOf("- name: CVE Audit Summary"),
    );
    expect(annotate).toContain("matrix.task == '04-extensions'");
    expect(annotate).toContain("matrix.task == '04-kernel'");
    expect(annotate).toContain("/tmp/unit-extensions.log");
    expect(annotate).toContain("/tmp/unit-kernel.log");
  });

  it("forks 04-unit coverage by tier while keeping patch coverage and the upload gated", () => {
    const whitebox = jobs.get("whitebox");
    expect(whitebox, "missing whitebox job").toBeDefined();

    const fastUnit = whitebox!.slice(
      whitebox!.indexOf("- name: Unit tests (fast tier)"),
      whitebox!.indexOf("- name: Unit + coverage (full tier)"),
    );
    expect(fastUnit).toContain("if: matrix.task == '04-unit' && needs.plan.outputs.tier != 'full'");
    expect(fastUnit).toContain("bun run test:unit 2>&1");
    expect(fastUnit).not.toContain("test:unit:coverage");

    const fullUnit = whitebox!.slice(
      whitebox!.indexOf("- name: Unit + coverage (full tier)"),
      whitebox!.indexOf("- name: Coverage budget (per-area ratchet)"),
    );
    expect(fullUnit).toContain("if: matrix.task == '04-unit' && needs.plan.outputs.tier == 'full'");
    expect(fullUnit).toContain("bun run test:unit:coverage 2>&1");

    const budget = whitebox!.slice(
      whitebox!.indexOf("- name: Coverage budget (per-area ratchet)"),
      whitebox!.indexOf("- name: Patch coverage (80% added statements)"),
    );
    expect(budget).toContain("if: matrix.task == '04-unit' && needs.plan.outputs.tier == 'full'");
    expect(budget).toContain("bun run test:coverage:budget");

    // Patch coverage stays on every PR/merge_group event, unchanged.
    expect(whitebox!).toContain(
      "if: matrix.task == '04-unit' && (github.event_name == 'pull_request' || github.event_name == 'merge_group')",
    );
    expect(whitebox!).toContain("PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}");
    expect(whitebox!).toContain("MERGE_GROUP_BASE_SHA: ${{ github.event.merge_group.base_sha }}");
    expect(whitebox!).toContain("fetch-depth: 0");

    // The Codecov unit upload belongs to the full-tier coverage run.
    const upload = whitebox!.slice(
      whitebox!.indexOf("- name: Upload coverage"),
      whitebox!.indexOf("- name: Upload component coverage"),
    );
    expect(upload).toContain(
      "if: matrix.task == '04-unit' && needs.plan.outputs.tier == 'full' && success()",
    );
    // Redis stays wired to the unit entry only.
    expect(whitebox!).toContain(
      "TEST_REDIS_URL: ${{ matrix.task == '04-unit' && 'redis://127.0.0.1:6379' || '' }}",
    );
  });

  it("wires the contract, chaos-soak and upgrade-snapshot harnesses", () => {
    expect(CI_YML + POLICY_RUNNER).toContain("bun run test:contract");
    expect(CI_YML).toContain("bun run test:chaos-soak");
    expect(CI_YML).toContain("bun run test:upgrade-snapshot");
  });

  it("enforces the benchmark gate on PR/next and keeps the 4-DB matrix for merge events", () => {
    expect(CI_YML).toContain("github.event_name == 'pull_request'");
    expect(CI_YML).toMatch(/BENCHMARK_GATE_POLICY:.*'fail'.*'warn'/);
  });

  it("runs the full fast-check registry in the always-on policy job", () => {
    const whitebox = jobs.get("whitebox");
    expect(whitebox, "missing whitebox job").toBeDefined();
    expect(whitebox!).toContain("task: 01-policy");
    expect(whitebox!).toContain("bun run scripts/runs/run-policy-gates.ts");
    // The deploy backdoor probe builds without the harness and rewrites
    // `build/` + `.svelte-kit`; it runs as its own parallel matrix entry so it
    // never serializes after the policy lanes or overlaps typecheck.
    expect(whitebox!).toContain("task: 01-deploy");
    expect(whitebox!).toContain("bun run scripts/probe/probe-deploy-testing-api.ts");
    expect(POLICY_RUNNER).toContain("bun run scripts/check/run-fast-checks.ts");
    // Always-on: no job-level `if:`. It needs `plan` only so the internal 04-unit
    // steps can fork fast (plain suite) vs full (coverage + budget) — never to gate
    // the job itself, which would silently skip the fast checks.
    expect(needsOf(whitebox!)).toEqual(["plan", "bootstrap"]);
    expect(whitebox!).not.toMatch(/^ {4}if:/m);
  });

  it("wires E2E coverage collection and the merge job", () => {
    // The deploy-strict build artifact must stay free of client sourcemaps.
    const build = jobs.get("build");
    expect(build).toBeDefined();
    expect(build!).not.toContain('BUILD_SOURCEMAP: "true"');

    const e2eBuild = jobs.get("e2e-build");
    expect(e2eBuild, "missing e2e-build job").toBeDefined();
    expect(e2eBuild!).toContain("needs.plan.outputs.tier == 'full'");
    expect(e2eBuild!).toContain('BUILD_SOURCEMAP: "true"');
    expect(e2eBuild!).toContain("build-e2e-coverage-output");

    const e2e = jobs.get("e2e");
    expect(e2e).toBeDefined();
    expect(e2e!).toContain("E2E_COVERAGE");
    expect(e2e!).toContain("firefox-smoke");
    expect(e2e!).toContain("e2e-coverage-${{ matrix.shardId }}");

    const e2ePrep = jobs.get("e2e-prep");
    expect(e2ePrep).toBeDefined();
    expect(e2ePrep!).toContain("build-e2e-coverage-output");
    expect(needsOf(e2ePrep!)).toContain("e2e-build");

    const coverage = jobs.get("e2e-coverage");
    expect(coverage, "missing e2e-coverage job").toBeDefined();
    expect(coverage!).toContain("needs.plan.outputs.tier == 'full'");
    expect(coverage!).toContain("build-e2e-coverage-output");
    expect(coverage!).toContain("pattern: e2e-coverage-*");
    expect(coverage!).toContain("merge-multiple: true");
    expect(coverage!).toContain("bun run scripts/test/e2e-coverage.ts --merge");
    expect(coverage!).toContain("e2e-cov-report");
    // The report artifact must not match the raw-coverage download glob
    // `e2e-coverage-*`: a re-run would otherwise merge its summary JSONs
    // into coverage-e2e/raw and fail the conversion as malformed.
    expect(coverage!).not.toContain("name: e2e-coverage-report");
    expect(needsOf(coverage!)).toEqual([
      "plan",
      "bootstrap",
      "e2e-build",
      "e2e-prep",
      "e2e",
      "e2e-demo-mt",
    ]);
    const allGreenNeeds = needsOf(jobs.get("all-green")!);
    expect(allGreenNeeds).toContain("e2e-coverage");
    expect(allGreenNeeds).toContain("e2e-build");
  });

  it("runs the production-contract probe against the harness build in the full tier", () => {
    const probe = jobs.get("production-contract");
    expect(probe, "missing production-contract job").toBeDefined();
    expect(probe!).toContain("needs.plan.outputs.tier == 'full'");
    expect(probe!).toContain('restore-build: "true"');
    expect(probe!).toContain("bun run scripts/probe/probe-production-contract.ts --skip-build");
    expect(needsOf(probe!)).toEqual(["plan", "bootstrap", "build"]);
    expect(needsOf(jobs.get("all-green")!)).toContain("production-contract");
  });

  it("runs the Redis and multi-tenant integration lanes without changing defaults", () => {
    const dbTests = jobs.get("db-tests");
    expect(dbTests, "missing db-tests job").toBeDefined();
    expect(dbTests!).toContain(
      "docker compose -f tests/docker-compose.yml --profile redis up -d --wait",
    );
    expect(dbTests!).toContain("tests/integration/rate-limit-redis.test.ts");
    expect(dbTests!).toContain("tests/integration/multi-node-redis-revocation.test.ts");
    expect(dbTests!).toContain('USE_REDIS: "true"');
    expect(dbTests!).toContain('MULTI_TENANT: "true"');
    for (const path of [
      "tests/integration/api/graphql.test.ts",
      "tests/integration/databases/health-contract.test.ts",
      "tests/integration/databases/content-nodes-contract.test.ts",
    ]) {
      expect(dbTests!).toContain(path);
    }
    // The default integration run still leaves Redis and multi-tenancy off.
    const mainRun = dbTests!.slice(
      dbTests!.indexOf("name: Run Integration Tests"),
      dbTests!.indexOf("# Redis rate-limit store lane"),
    );
    expect(mainRun).not.toContain("USE_REDIS");
    expect(mainRun).not.toContain("MULTI_TENANT");
  });
});

describe("ci tier classifier", () => {
  it("classifies event-driven full tiers, missing bases, and diff failures", () => {
    const base = "a".repeat(40);
    const table = [
      { eventName: "merge_group", ref: "refs/heads/main", base, expected: "full" },
      { eventName: "schedule", ref: "refs/heads/main", base, expected: "full" },
      { eventName: "workflow_dispatch", ref: "refs/heads/next", base, expected: "full" },
      { eventName: "push", ref: "refs/heads/main", base, expected: "full" },
      {
        // Pushes to `next` are the integration signal: even a docs/unit-only
        // push runs the full DB/E2E matrix so a skipped lane can never land a
        // green required check on the promotion branch.
        eventName: "push",
        ref: "refs/heads/next",
        base,
        changedPaths: ["docs/a.mdx"],
        expected: "full",
      },
      {
        eventName: "pull_request",
        ref: "refs/pull/1/merge",
        base,
        changedPaths: ["README.md"],
        expected: "fast",
      },
      {
        // Same-repo promotion PR (next → main): the head SHA already ran the
        // full matrix on the push to `next`, so the PR must not repeat it even
        // though its diff against main touches runtime paths.
        eventName: "pull_request",
        ref: "refs/pull/621/merge",
        base,
        headRef: "next",
        baseRef: "main",
        sameRepoHead: true,
        changedPaths: ["src/services/media/foo.ts"],
        expected: "fast",
        reasonIncludes: "promotion PR",
      },
      {
        // A fork PR with a branch named `next` must not take the shortcut.
        eventName: "pull_request",
        ref: "refs/pull/2/merge",
        base,
        headRef: "next",
        baseRef: "main",
        sameRepoHead: false,
        changedPaths: ["src/services/media/foo.ts"],
        expected: "full",
      },
      {
        eventName: "pull_request",
        ref: "refs/pull/3/merge",
        base,
        headRef: "next",
        baseRef: "deploy",
        sameRepoHead: true,
        changedPaths: ["src/services/media/foo.ts"],
        expected: "full",
      },
      {
        eventName: "pull_request",
        ref: "refs/pull/1/merge",
        base: "0".repeat(40),
        expected: "full",
      },
      { eventName: "pull_request", ref: "refs/pull/1/merge", base: "", expected: "full" },
      {
        eventName: "pull_request",
        ref: "refs/pull/1/merge",
        base,
        diffFailed: true,
        expected: "full",
      },
      {
        eventName: "pull_request",
        ref: "refs/pull/1/merge",
        base,
        changedPaths: ["src/services/media/foo.ts"],
        expected: "full",
      },
      {
        eventName: "pull_request",
        ref: "refs/pull/1/merge",
        base,
        changedPaths: ["scripts/security/scan-secret-misuse.ts"],
        expected: "full",
      },
    ] as const;

    for (const row of table) {
      const decision = classifyCiTier({
        eventName: row.eventName,
        ref: row.ref,
        base: row.base,
        headRef: "headRef" in row ? row.headRef : undefined,
        baseRef: "baseRef" in row ? row.baseRef : undefined,
        sameRepoHead: "sameRepoHead" in row ? row.sameRepoHead : false,
        diffFailed: "diffFailed" in row ? row.diffFailed : false,
        changedPaths: "changedPaths" in row ? row.changedPaths : [],
      });
      expect(decision.tier, `${row.eventName} ${row.ref}`).toBe(row.expected);
      if ("reasonIncludes" in row) {
        expect(decision.reason).toContain(row.reasonIncludes);
      }
    }
  });

  it("classifies every real src top-level entry as full-tier", () => {
    const entries = realTopLevelPaths("src");
    expect(entries.length).toBeGreaterThanOrEqual(15);
    for (const path of entries) {
      expect(isFullTierPath(path), path).toBe(true);
      expect(classifyChangedPaths([path]).tier, path).toBe("full");
    }
    // Runtime dirs that the old inline regex missed.
    for (const path of [
      "src/services/media/foo.ts",
      "src/services/sdk/client.ts",
      "src/server/foo.ts",
      "src/stores/foo.svelte.ts",
      "src/params/foo.ts",
      "src/types/foo.ts",
    ]) {
      expect(classifyChangedPaths([path]).tier, path).toBe("full");
    }
  });

  it("classifies every real scripts top-level entry and gate tooling as full-tier", () => {
    const entries = realTopLevelPaths("scripts");
    expect(entries.length).toBeGreaterThanOrEqual(15);
    for (const path of entries) {
      expect(isFullTierPath(path), path).toBe(true);
      expect(classifyChangedPaths([path]).tier, path).toBe("full");
    }
    for (const path of ["scripts/security", "scripts/check", "scripts/test"]) {
      expect(classifyChangedPaths([`${path}/some-script.ts`]).tier, path).toBe("full");
    }
  });

  it("classifies cross-layer, benchmark, workflow, and root-config paths as full-tier", () => {
    const fullPaths = [
      "tests/integration/foo.test.ts",
      "tests/benchmarks/truth-latency.test.ts",
      "tests/e2e/foo.spec.ts",
      "tests/kernel/foo.test.ts",
      "tests/config/vitest.dom.config.ts",
      ".github/workflows/ci.yml",
      ".githooks/pre-push",
      "packages/sdk/src/index.ts",
      "package.json",
      "bun.lock",
      "vitest.config.ts",
      "playwright.config.ts",
      "path-aliases.ts",
      "tests/docker-compose.yml",
    ];
    for (const path of fullPaths) {
      expect(isFullTierPath(path), path).toBe(true);
      expect(classifyChangedPaths([path]).tier, path).toBe("full");
    }
  });

  it("keeps docs and unit-only pull-request changes on the fast tier", () => {
    for (const path of [
      "docs/guides/getting-started.mdx",
      "README.md",
      "static/logo.png",
      "tests/unit/ci/ci-tier-contract.test.ts",
    ]) {
      expect(classifyChangedPaths([path]).tier, path).toBe("fast");
    }
    expect(classifyChangedPaths(["docs/a.mdx", "src/utils/date.ts"]).tier).toBe("full");
  });
});

describe("security-assurance workflow triggers", () => {
  it("runs on pull_request, merge_group, push main, nightly and manual dispatch", () => {
    expect(SECURITY_YML).toMatch(/^ {2}pull_request:\s*$/m);
    expect(SECURITY_YML).toMatch(/^ {2}merge_group:\s*$/m);
    expect(SECURITY_YML).toMatch(/^ {2}push:\s*$/m);
    expect(SECURITY_YML).toMatch(/^ {2}schedule:\s*$/m);
    expect(SECURITY_YML).toMatch(/^ {2}workflow_dispatch:\s*$/m);
    expect(SECURITY_YML).toContain("run: bun run security:assurance");
    expect(SECURITY_YML).not.toMatch(/paths-ignore|paths:/);
  });
});
