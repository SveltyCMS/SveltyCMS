/**
 * @file tests/unit/ci/quality-gate-smoke.test.ts
 * @description Ensures hooks and package gate scripts stay wired to the real pipeline.
 *
 * Ghost scripts (quality-gate.ts, run-integration-tests.ts, security-regression.ts)
 * must not reappear as the source of truth — hooks + package.json are canonical.
 */
import { existsSync, readFileSync as readTextFile } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAST_CHECKS } from "../../../scripts/check/rule-registry";

const ROOT = join(import.meta.dirname, "../../..");

// Tests read package.json, hooks and workflow text repeatedly; cache by path so
// each repository file is read from disk once per suite.
const repoTextCache = new Map<string, string>();
function readFileSync(filePath: string, encoding: BufferEncoding = "utf8"): string {
  const cached = repoTextCache.get(filePath);
  if (cached !== undefined) return cached;
  const text = readTextFile(filePath, encoding);
  repoTextCache.set(filePath, text);
  return text;
}

let cachedPkgScripts: Record<string, string> | undefined;
function readPkgScripts(): Record<string, string> {
  if (!cachedPkgScripts) {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    cachedPkgScripts = pkg.scripts;
  }
  return cachedPkgScripts;
}

describe("package gate scripts", () => {
  it("gate runs pre-push hook (not a missing quality-gate.ts)", () => {
    const scripts = readPkgScripts();
    expect(scripts.gate).toMatch(/pre-push|\.githooks/);
    expect(existsSync(join(ROOT, "scripts/quality-gate.ts"))).toBe(false);
  });

  it("exposes test:doctor and test:security", () => {
    const scripts = readPkgScripts();
    expect(scripts["test:doctor"]).toContain("test-doctor.ts");
    expect(scripts["test:security"]).toMatch(/vitest(?:\.mjs)? run/);
    expect(existsSync(join(ROOT, "scripts/test/test-doctor.ts"))).toBe(true);
  });

  it("exposes the DOM interaction and E2E smoke gates", () => {
    const scripts = readPkgScripts();
    expect(scripts["test:unit:components"]).toContain("tests/config/vitest.dom.config.ts");
    expect(scripts["test:e2e:smoke"]).toContain("tests/e2e/smoke.spec.ts");
    expect(existsSync(join(ROOT, "tests/config/vitest.dom.config.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "tests/e2e/smoke.spec.ts"))).toBe(true);
  });

  it("exposes the E2E coverage and security fuzzer entrypoints", () => {
    const scripts = readPkgScripts();
    expect(scripts["build:e2e:coverage"]).toBe(
      "BUILD_SOURCEMAP=true COMPILE_ALL_ADAPTERS=true vite build",
    );
    expect(scripts["test:e2e:coverage"]).toBe(
      "E2E_COVERAGE=true BUILD_SOURCEMAP=true bun run scripts/runs/run-e2e.ts",
    );
    expect(scripts["coverage:e2e"]).toBe("bun run scripts/test/e2e-coverage.ts");
    expect(scripts["coverage:e2e:merge"]).toBe("bun run scripts/test/e2e-coverage.ts --merge");
    expect(scripts["coverage:merge"]).toBe("bun run scripts/merge-coverage.ts");
    expect(scripts["security:fuzz"]).toBe("bun run scripts/security/fuzzer.ts");
    expect(existsSync(join(ROOT, "scripts/test/e2e-coverage.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "scripts/security/fuzzer.ts"))).toBe(true);
  });

  it("runs the type gates concurrently without dropping the warning gate", () => {
    const scripts = readPkgScripts();
    expect(scripts.typecheck).toContain("svelte-kit sync");
    expect(scripts.typecheck).toContain("scripts/check/run-typecheck.ts");
    const runner = readFileSync(join(ROOT, "scripts/check/run-typecheck.ts"), "utf8");
    expect(runner).toContain("node_modules/typescript/lib/tsc.js");
    expect(runner).toContain("scripts/check/check-svelte-diagnostics.ts");
  });

  it("does not ship deleted ghost entrypoints", () => {
    expect(existsSync(join(ROOT, "scripts/run-integration-tests.ts"))).toBe(false);
    expect(existsSync(join(ROOT, "scripts/security-regression.ts"))).toBe(false);
    expect(existsSync(join(ROOT, "scripts/precheck-shared.ts"))).toBe(false);
  });
});

describe("pre-commit hook", () => {
  it("runs format + lint", () => {
    const hook = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    expect(hook).toMatch(/(pm_run|\$RUN_CMD|bun run) check/);
  });

  it("runs unit tests", () => {
    const hook = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    expect(hook).toContain("test:unit");
  });

  it("runs database safety check", () => {
    const hook = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    expect(hook).toContain("check-test-db-safety.ts");
  });

  it("runs the real-DOM component interaction suite", () => {
    const hook = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    expect(hook).toContain("test:unit:components");
  });

  it("keeps Stage 1 fast (white-box only) and leaves the harness build + integration to Stage 2", () => {
    const hook = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    expect(hook).not.toContain("run-integration.ts");
    expect(prePush).toContain("--ensure-build");
    expect(prePush).toContain("run-integration.ts --no-build --diff");
  });
});

describe("pre-push hook", () => {
  it("re-runs the CI unit job and build/integration", () => {
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    // The harness build verifies/reuses the 4-adapter artifact; it sets
    // COMPILE_ALL_ADAPTERS internally, so assert the entry point rather than a
    // literal env assignment in the hook.
    expect(prePush).toContain("--ensure-build");
    // CI Unit parity: coverage + components + mutation, because a suite can be
    // 100 % green and still exit 1 on unhandled errors under the CI reporter.
    expect(prePush).toContain("test:push:coverage");
    expect(prePush).toContain("test:unit:components");
    expect(prePush).toContain("scripts/test/mutate-core.ts");
    // Pre-commit runs changed-only unit tests for speed; pre-push runs the
    // diff-scoped coverage plan (full suite only for coverage tooling/flags).
    expect(prePush).toContain("test:push:coverage");
    expect(prePush).toContain("run-integration.ts");
    expect(prePush).not.toContain("run-integration-tests");
  });

  it("has no opt-out environment variable", () => {
    for (const hook of ["pre-commit", "pre-push"]) {
      const source = readFileSync(join(ROOT, ".githooks", hook), "utf8");
      expect(source, `${hook} must not exit early`).not.toContain("Local gates disabled");
      expect(source, `${hook} must not gate on an env var`).not.toMatch(/SVELTY_LOCAL_GATES:-0/);
    }
  });

  it("enforces the CI flake budget and the full static gates", () => {
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    const group = readFileSync(join(ROOT, "scripts/runs/run-probe-group.ts"), "utf8");
    expect(prePush).toContain("check-flake-budget.ts");
    expect(prePush).toContain("--max-flaky=0");
    // The static policy probes moved into the parallel group; assert the job
    // list there so dropping one from the group fails this test.
    expect(group).toContain("probe-hardware-tiers.ts");
    expect(group).toContain("scan-secret-misuse.ts");
    expect(group).toContain("lint:tenant");
  });

  it("diagnoses unhandled errors instead of swallowing them", () => {
    const lib = readFileSync(join(ROOT, ".githooks/lib.sh"), "utf8");
    expect(lib).toContain("Unhandled Errors");
    expect(lib).toContain("Uncaught Exception");
    expect(lib).toContain("ERROR: Coverage");
  });

  it("runs the E2E smoke gate against a harness build", () => {
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    expect(prePush).toContain('E2E_TARGETS="tests/e2e/smoke.spec.ts"');
    expect(prePush).toContain("tests/e2e/routes/collection-builder/kitchen-sink.spec.ts");
    expect(prePush).toContain("scripts/runs/run-e2e.ts --no-build $E2E_TARGETS");
    expect(prePush).toContain("SKIP_E2E_SMOKE");
  });

  it("reuses gates already proven for the same tree", () => {
    const preCommit = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    const lib = readFileSync(join(ROOT, ".githooks/lib.sh"), "utf8");

    expect(lib).toContain("scripts/runs/gate-cache.ts");
    expect(preCommit).toContain("record_gate --index check");
    expect(prePush).toContain("gate_cached check");
    // The unit gate is split into diff-scoped full/scoped names (see the
    // dedicated test below) so a scoped run can never satisfy a full-suite key.
    expect(prePush).toContain('gate_cached "$UNIT_GATE"');
    // Diff-scoped gates must key on the diff base as well as the tree, so a
    // rebase re-runs them instead of borrowing a result from another diff.
    expect(prePush).toContain('gate_cached "integration@${DIFF_SCOPE}"');
    expect(prePush).toContain('gate_cached "e2e@${DIFF_SCOPE}"');
    expect(prePush).toContain("No source or test changes");
  });

  it("splits the unit gate into diff-scoped full and scoped names", () => {
    const preCommit = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");

    expect(prePush).toContain('UNIT_GATE="unit-full@${DIFF_SCOPE}"');
    expect(prePush).toContain('UNIT_GATE="unit-scoped@${DIFF_SCOPE}"');
    expect(prePush).toContain('record_gate "$UNIT_GATE"');
    // The pre-commit full-unit run has no coverage budget / patch coverage, so
    // it must not be recorded under the pre-push coverage gate's key.
    expect(preCommit).not.toContain("record_gate --index unit");
    // The genuinely equivalent pre-commit gates stay reusable.
    expect(preCommit).toContain("record_gate --index check");
    expect(preCommit).toContain("record_gate --index risk");
    expect(preCommit).toContain("record_gate --index components");
  });

  it("keeps manifest-only pushes on the diff-scoped coverage plan", () => {
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    const unitCorePaths = /UNIT_CORE_PATHS='([^']+)'/.exec(prePush)?.[1] ?? "";
    expect(unitCorePaths).not.toBe("");

    // Coverage tooling and the test harness still force the full P0 suite.
    expect(unitCorePaths).toContain("tests/config/");
    expect(unitCorePaths).toContain("tests/unit/setup");
    expect(unitCorePaths).toContain("vitest");
    for (const tooling of [
      "check-coverage-budget",
      "check-patch-coverage",
      "run-push-coverage",
      "coverage-budget",
      "lib/p0-coverage",
      "lib/diff-scope",
    ]) {
      expect(unitCorePaths, `missing coverage tooling ${tooling}`).toContain(tooling);
    }

    // A dependency/script manifest bump or another scripts/test helper does
    // not: CI's full tier enforces all P0 areas + the coverage budget.
    expect(unitCorePaths).not.toContain("package");
    expect(unitCorePaths).not.toContain("bun");
    expect(unitCorePaths).not.toContain("scripts/test/|");
    expect(unitCorePaths).not.toContain("src/");

    // The default branch keeps the diff-scoped invocation; `--full` is reserved
    // for the explicit full branch (PREPUSH_FULL/FULL_GATE/coverage tooling).
    expect(prePush).toContain("pm_run test:push:coverage --full");
    expect(prePush).toMatch(/pm_run test:push:coverage\s*; then/);
  });

  it("runs the independent read-only gates in parallel before mutation", () => {
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    const lib = readFileSync(join(ROOT, ".githooks/lib.sh"), "utf8");

    expect(lib).toContain("run_parallel()");
    expect(lib).toContain("run_parallel_queued()");
    expect(lib).toContain("report_failure");
    expect(lib).toContain("ACTIVE_CHILD_PIDS");
    expect(lib).toContain("cleanup_on_interrupt");

    for (const spec of [
      'queue_parallel_job "tenant|',
      'queue_parallel_job "components|',
      'queue_parallel_job "marketplace|',
      'queue_parallel_job "extensions|',
      'queue_parallel_job "kernel|',
    ]) {
      expect(prePush).toContain(spec);
    }
    // Mutation rewrites `src/`, so it must never be queued into the parallel group.
    expect(prePush).not.toMatch(/queue_parallel_job "[^"]*mutat/i);

    const parallelAt = prePush.indexOf("run_parallel_queued");
    expect(parallelAt).toBeGreaterThan(prePush.indexOf("test:push:coverage"));
    expect(parallelAt).toBeLessThan(prePush.indexOf("Deploy Backdoor Probe (A01)"));
    expect(parallelAt).toBeLessThan(prePush.indexOf("Mutation (changed seams)"));
  });

  it("runs the independent probes concurrently and keeps the deploy probe late", () => {
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    expect(prePush).toContain("scripts/runs/run-probe-group.ts");
    // The deploy probe rebuilds `build/` without the testing harness. Running it
    // before the browser gate would leave E2E/integration on a stripped build;
    // running it beside the bundle scan deleted a chunk mid-scan.
    const deployAt = prePush.indexOf("Deploy Backdoor Probe (A01)");
    expect(deployAt).toBeGreaterThan(prePush.indexOf("E2E Browser Gate"));
    expect(deployAt).toBeLessThan(prePush.indexOf("Mutation (changed seams)"));
    const group = readFileSync(join(ROOT, "scripts/runs/run-probe-group.ts"), "utf8");
    expect(group).not.toContain('bunRun("scripts/check/check-bundle-size.ts")');
    expect(group).not.toContain('bunRun("scripts/probe/probe-deploy-testing-api.ts")');
  });

  it("runs mutation last and restores a dirty target", () => {
    const prePush = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    // The mutation harness rewrites source files. If it ran before the build,
    // integration or browser gate, an interrupted write would make every later
    // step fail on a mutated tree (observed locally as a cascade of unrelated
    // `includeDeleted` / `db.crud` errors).
    expect(prePush.indexOf("scripts/test/mutate-core.ts")).toBeGreaterThan(
      prePush.indexOf("E2E Browser Gate"),
    );
    expect(prePush).toContain("scripts/test/mutate-diff.ts");
    expect(prePush).toContain("MUTATION_BEFORE");
    expect(prePush).toContain("git checkout -- src");
  });
});

describe("hook parity with CI gates", () => {
  it("wires frozen-lockfile, workflow-yaml, docs lint, and risk-audit parity into .githooks", () => {
    const preCommit = readFileSync(join(ROOT, ".githooks", "pre-commit"), "utf8");
    const prePush = readFileSync(join(ROOT, ".githooks", "pre-push"), "utf8");
    const hooksLib = readFileSync(join(ROOT, ".githooks", "lib.sh"), "utf8");

    expect(existsSync(join(ROOT, ".githooks", "pre-commit"))).toBe(true);
    // Hooks are PM-agnostic: the frozen-lockfile check lives in the shared lib helper.
    expect(preCommit).toContain("pm_check_lockfile");
    expect(preCommit).toContain("lint:docs");
    expect(preCommit).toContain("paraglide");

    expect(prePush).toContain("pm_check_lockfile");
    expect(hooksLib).toContain("bun install --frozen-lockfile --dry-run");
    expect(prePush).toContain("scripts/check/check-workflow-yaml.ts");
    expect(prePush).toContain("lint:docs");
    expect(prePush).toContain("gate_cached risk");
    expect(prePush).toContain("pm_run risk:audit");
    expect(prePush).toContain("tests/e2e/routes/system/permission-enforcement.spec.ts");
  });
});

describe("CI wiring", () => {
  it("runs the DOM interaction suite on its own component runner", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("task: 04-components");
    expect(ci).toContain("bun run test:unit:components:coverage");
    // The DOM coverage step and its Codecov upload belong to 04-components, not
    // 04-unit — otherwise the DOM wall clock serializes after the coverage run.
    const componentStep = ci.slice(ci.indexOf("- name: Component interactions + coverage"));
    expect(componentStep.slice(0, 200)).toContain("if: matrix.task == '04-components'");
    const uploadStep = ci.slice(ci.indexOf("- name: Upload component coverage"));
    expect(uploadStep.slice(0, 200)).toContain("if: matrix.task == '04-components' && success()");
  });

  it("runs the E2E coverage ratchet and hard-fails the UDH Postgres shard", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("bun run scripts/test/check-e2e-coverage-budget.ts");
    expect(ci).toContain("e2e-coverage-baseline-");
    // Only the optionalInfra shard starts the fixture; REQUIRE_OPTIONAL_INFRA
    // turns the [optional-infra:POSTGRES] soft-skip into a hard failure there.
    expect(ci).toContain("matrix.optionalInfra == true");
    expect(ci).toContain("REQUIRE_OPTIONAL_INFRA:");
    expect(ci).toContain("Start UDH External Postgres Fixture");
  });

  it("wires the skip ledger into the test quality contract", () => {
    const contract = readFileSync(join(ROOT, "scripts/test/test-contract.ts"), "utf8");
    expect(contract).toContain("auditTestSkips");
    expect(contract).toContain("Skip ledger");
  });

  it("runs the full fast-check registry in the always-on policy job", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const policyRunner = readFileSync(join(ROOT, "scripts/runs/run-policy-gates.ts"), "utf8");
    expect(ci).toContain("bun run scripts/runs/run-policy-gates.ts");
    // Every gate that used to be an individual 01-policy command — plus the 12
    // rule ids that previously had no workflow step — must live in FAST_CHECKS.
    const ids = new Set(FAST_CHECKS.map((check) => check.id));
    for (const id of [
      "consolidate-shades",
      "lint-widgets",
      "lint-e2e-hydration",
      "lint-trivial-assertions",
      "lint-e2e-actionability",
      "marketplace-conformance",
      "marketplace-safety",
      "marketplace-catalog",
      "check-route-behaviour",
      "check-route-manifest",
      "check-integration-isolation",
      "check-lockfile-sync",
      "check-seam-assertions",
      "version-verify",
      "security-assurance",
      "check-ast-gates",
      "check-route-efficiency",
      "check-translations",
      "check-hardcoded-copy",
      "check-pinned-actions",
      "check-workflow-yaml",
      "check-api-breaking",
      "check-auth-session-creation",
      "check-source-lints",
      "docs-source-map",
      "docs-references",
    ]) {
      expect(ids.has(id), `FAST_CHECKS is missing ${id}`).toBe(true);
    }
    const runner = readFileSync(join(ROOT, "scripts/check/run-fast-checks.ts"), "utf8");
    expect(runner).toContain("FAST_CHECKS");
    // The gate commands live in the policy runner plan (sequential fast phase +
    // parallel lanes); assert the full list there so dropping one fails this test.
    for (const gate of [
      "node scripts/security/check-node-runtime.ts",
      "bun run format --check",
      "bun run lint:ci",
      "bun run test:contract",
      "bun run security:fuzz",
      "bun run typecheck",
      "bun run scripts/security/check-dependency-audit.ts",
      "bun run scripts/security/scan-security-risk.ts --strict",
      "bun run scripts/security/scan-secret-misuse.ts --strict --full",
      "bun run scripts/security/slop-scanner.ts --strict",
      "bun run scripts/probe/probe-hardware-tiers.ts",
      "bun run lint:tenant -- --full",
      "bun run test:tenant",
    ]) {
      expect(policyRunner, `run-policy-gates.ts 01-policy is missing: ${gate}`).toContain(gate);
    }
    // The deploy backdoor probe rebuilds `build/` + `.svelte-kit` without the
    // testing harness; it stays a separate whitebox matrix entry on its own runner.
    expect(ci).toContain("bun run scripts/probe/probe-deploy-testing-api.ts");
    expect(ci).toContain("task: 01-deploy");
    expect(ci).not.toContain("matrix.task == '01-static'");
  });

  it("keeps every CI flake gate fail-closed and caps skipped tests", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const flakeLines = ci
      .split("\n")
      .filter(
        (line) => line.includes("check-flake-budget.ts") || line.includes("check-flake-trend.ts"),
      );
    expect(flakeLines.length).toBeGreaterThanOrEqual(5);
    for (const line of flakeLines) {
      expect(line, `CI flake gate must not pass --allow-missing: ${line}`).not.toContain(
        "--allow-missing",
      );
    }
    expect(ci).toContain("--max-skipped=10");
    expect(ci).toContain("--max-skipped=5");
    expect(ci).toContain("--max-skipped=0");
  });

  it("wires E2E coverage from the sourcemap build through the merge job", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain('BUILD_SOURCEMAP: "true"');
    expect(ci).toContain("e2e-build");
    expect(ci).toContain("build-e2e-coverage-output");
    expect(ci).toContain("E2E_COVERAGE");
    expect(ci).toContain("e2e-coverage-prep");
    expect(ci).toContain("e2e-coverage-${{ matrix.shardId }}");
    expect(ci).toContain("e2e-coverage-demo-mt");
    expect(ci).toContain("bun run scripts/test/e2e-coverage.ts --merge");
    expect(ci).toContain("coverage-e2e/raw/");
  });

  it("docs-lint triggers cover the source roots checked by bun run check", () => {
    const docsLint = readFileSync(join(ROOT, ".github/workflows/docs-lint.yml"), "utf8");
    for (const glob of [
      '"src/routes/**"',
      '"src/services/**"',
      '"src/hooks/**"',
      '"src/stores/**"',
      '"src/components/**"',
    ]) {
      expect(docsLint).toContain(glob);
    }
  });

  it("enforces relative benchmark drift on PRs, next, merge queue, main and nightly", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain(
      "BENCHMARK_GATE_POLICY: ${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || github.ref == 'refs/heads/main' || github.ref == 'refs/heads/next') && 'fail' || 'warn' }}",
    );
    // The CVE summary must target the task that exists.
    expect(ci).toContain("if: matrix.task == '01-policy'");
  });
});
