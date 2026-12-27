#!/usr/bin/env bun
/**
 * @file scripts/runs/run-integration.ts
 * @description Windows-safe integration orchestrator with Valibot-validated args,
 *   reusable command executor, and phased lifecycle (Parse → Build → Setup → Run → Report).
 *
 * ## Why this script exists (harness history)
 * Bun on Windows cannot reliably spawn a long-lived preview server *from inside*
 * `bun test` (Job Object / child_process quirks). Working approach:
 *   **Start preview OUTSIDE bun test → then run bun test → kill preview.**
 *
 * ## Usage
 *   bun run scripts/runs/run-integration.ts                  # build + one DB_TYPE (default sqlite)
 *   bun run scripts/runs/run-integration.ts --no-build       # reuse harness-enabled build/
 *   bun run scripts/runs/run-integration.ts --diff           # run only tests for changed files
 *   bun run scripts/runs/run-integration.ts --retry          # retry failed tests up to 2 times
 *   bun run scripts/runs/run-integration.ts --shards=4       # run SQLite integration across 4 isolated shards
 *   bun run scripts/runs/run-integration.ts --shards=auto    # auto-select shard count from CPU count
 *   bun run scripts/runs/run-integration.ts --diff --retry   # combine flags
 *   DB_TYPE=postgresql bun run scripts/runs/run-integration.ts
 *
 * ## Build / harness
 * Integration seed/reset need /api/testing. A normal `bun run build` strips that handler.
 * This orchestrator always verifies the harness; with --no-build a deploy-stripped
 * build is auto-rebuilt locally (CI fails closed so artifact bugs surface).
 */
import { spawn, execSync, type ChildProcess } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  type WriteStream,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";
import {
  buildIntegrationServerEnv,
  cleanSqliteTestFiles,
  cleanupTestArtifacts,
  createIntegrationContext,
  detectDockerAdapterHints,
  ensureIntegrationBuild,
  ensurePortAvailable,
  stopChildProcessTree,
  waitForIntegrationHealth,
  writePrivateTestConfig,
  type IntegrationRunContext,
} from "./integration-harness.ts";
import { parseShardCount, partitionItemsRoundRobin } from "./shard-utils.ts";

const ROOT = join(import.meta.dirname, "../..");
const entryPoint = join(ROOT, "build", "index.js");
/** Preview server stdout/stderr is mirrored here so CI can upload it as an artifact. */
const PREVIEW_LOG_PATH = join(ROOT, "preview.log");
/** Opened in phaseSetup, closed in phaseCleanup. */
let previewLogStream: WriteStream | null = null;
/** GitHub Actions / CI_QUIET: compact test output (failures + summary only). */
const isCIQuiet =
  process.env.CI === "true" ||
  process.env.CI === "1" ||
  process.env.CI_QUIET === "1" ||
  process.env.CI_QUIET === "true";

// ═══════════════════════════════════════════════════════════════════════════════
// §1 — Valibot Schemas
// ═══════════════════════════════════════════════════════════════════════════════

/** Validated CLI arguments — fails fast on invalid input. */
const ParsedArgsSchema = v.object({
  noBuild: v.optional(v.boolean(), false),
  /** Refuse auto-rebuild when --no-build and harness missing (CI default). */
  strictNoBuild: v.optional(v.boolean(), false),
  diff: v.optional(v.boolean(), false),
  diffBase: v.optional(v.pipe(v.string(), v.minLength(1)), "HEAD"),
  retryCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(5)), 0),
  shards: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(16)), 1),
  summary: v.optional(v.boolean(), false),
  testPaths: v.optional(v.array(v.string()), []),
  bunFlags: v.optional(v.array(v.string()), []),
});

type ParsedArgs = v.InferOutput<typeof ParsedArgsSchema>;

/** Validated integration context — ensures all required fields exist before spawn. */
const ContextSchema = v.object({
  root: v.string(),
  port: v.pipe(v.string(), v.minLength(1)),
  apiBaseUrl: v.pipe(v.string(), v.startsWith("http")),
  dbType: v.pipe(v.string(), v.minLength(1)),
  dbName: v.pipe(v.string(), v.minLength(1)),
  secrets: v.object({
    jwt: v.pipe(v.string(), v.minLength(8)),
    encryption: v.pipe(v.string(), v.minLength(16)),
    testApiSecret: v.pipe(v.string(), v.minLength(10)),
    adminPassword: v.pipe(v.string(), v.minLength(6)),
  }),
});

type ValidatedContext = v.InferOutput<typeof ContextSchema>;

function hasBunFlag(flags: string[], name: string): boolean {
  return flags.some((flag) => flag === name || flag.startsWith(`${name}=`));
}

function serialIntegrationBunFlags(flags: string[]): string[] {
  if (hasBunFlag(flags, "--max-concurrency")) return flags;
  return ["--max-concurrency=1", ...flags];
}

// ═══════════════════════════════════════════════════════════════════════════════
// §2 — Command Execution Engine
// ═══════════════════════════════════════════════════════════════════════════════

interface ExecOptions {
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  label?: string;
  /** Pipe stdio and capture output (for parsing test results). */
  capture?: boolean;
  /** Tee output to the parent process. */
  tee?: boolean;
  /** Exit codes that are considered successful (default: [0]). */
  okCodes?: number[];
}

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  ok: boolean;
}

class Exec {
  /**
   * Spawn a child process with consistent logging, error handling, and optional capture.
   */
  static async run(opts: ExecOptions): Promise<ExecResult> {
    const {
      cmd,
      args,
      cwd = ROOT,
      env = process.env as Record<string, string>,
      label,
      capture = false,
      tee = true,
      okCodes = [0],
    } = opts;

    const prefix = label ? `[${label}]` : "";
    if (label && !capture) {
      console.log(`${prefix} Running: ${cmd} ${args.join(" ")}`);
    }

    return new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd,
        env,
        stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
        shell: process.platform === "win32" && !capture,
      });

      let stdout = "";
      let stderr = "";

      if (capture) {
        child.stdout?.on("data", (d: Buffer) => {
          const text = d.toString();
          stdout += text;
          if (tee) process.stdout.write(text);
        });
        child.stderr?.on("data", (d: Buffer) => {
          const text = d.toString();
          stderr += text;
          if (tee) process.stderr.write(text);
        });
      }

      child.on("close", (code) => {
        const exitCode = code ?? 1;
        const ok = okCodes.includes(exitCode);
        if (!ok && label) {
          console.error(`${prefix} exited with code ${exitCode}`);
        }
        resolve({ exitCode, stdout, stderr, ok });
      });

      child.on("error", (err) => {
        console.error(`${prefix} spawn error: ${err.message}`);
        resolve({ exitCode: 1, stdout, stderr, ok: false });
      });
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// §3 — Argument Parsing (Valibot-validated)
// ═══════════════════════════════════════════════════════════════════════════════

function parseArgs(): ParsedArgs {
  const raw = process.argv.slice(2);
  const parsed: Record<string, unknown> = {
    testPaths: [] as string[],
    bunFlags: [] as string[],
  };

  const parseShardsArg = (rawVal: string | undefined): number => {
    const trimmed = rawVal?.trim();
    if (!trimmed) {
      console.error("  ❌ Missing value for --shards (expected positive integer 1–16 or 'auto')");
      process.exit(2);
    }
    if (trimmed.toLowerCase() !== "auto") {
      if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
        console.error(
          `  ❌ Invalid --shards value "${trimmed}" (expected positive integer 1–16 or 'auto')`,
        );
        process.exit(2);
      }
    }
    try {
      return parseShardCount(trimmed, { maxShards: 16 });
    } catch (err) {
      console.error(
        `  ❌ Invalid --shards value "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(2);
    }
  };

  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!;
    if (a === "--no-build") parsed.noBuild = true;
    else if (a === "--strict-no-build") {
      parsed.noBuild = true;
      parsed.strictNoBuild = true;
    } else if (a === "--diff" || a === "--changed") parsed.diff = true;
    else if (a.startsWith("--diff-base=")) parsed.diffBase = a.slice("--diff-base=".length);
    else if (a === "--shards") {
      const next = raw[i + 1];
      if (!next || next.startsWith("-")) {
        parseShardsArg(undefined);
      }
      parsed.shards = parseShardsArg(next);
      i++;
    } else if (a.startsWith("--shards=")) {
      parsed.shards = parseShardsArg(a.slice("--shards=".length));
    } else if (a === "--retry") {
      parsed.retryCount = 2;
      parsed.summary = true;
    } else if (a.startsWith("--retry=")) {
      parsed.retryCount = parseInt(a.slice("--retry=".length), 10) || 2;
      parsed.summary = true;
    } else if (a === "--report" || a === "--summary") parsed.summary = true;
    else if (a === "--no-summary" || a === "--no-report") parsed.summary = false;
    else if (a.endsWith("run-integration.ts")) {
      /* skip self */
    } else if (
      a.includes("tests/") ||
      a.includes("tests\\") ||
      a.endsWith(".test.ts") ||
      a.endsWith(".spec.ts")
    )
      (parsed.testPaths as string[]).push(a);
    else if (a.startsWith("-")) (parsed.bunFlags as string[]).push(a);
  }

  // CI artifact path: never silently rebuild a stripped bundle (masking bad uploads)
  if (
    parsed.noBuild &&
    !parsed.strictNoBuild &&
    (process.env.CI === "true" || process.env.CI === "1")
  ) {
    parsed.strictNoBuild = true;
  }

  const result = v.safeParse(ParsedArgsSchema, parsed);
  if (!result.success) {
    for (const issue of result.issues) {
      console.error(`  ❌ ${issue.message}`);
    }
    process.exit(2);
  }
  return result.output;
}

function validateContext(ctx: IntegrationRunContext): ValidatedContext {
  const result = v.safeParse(ContextSchema, ctx);
  if (!result.success) {
    for (const issue of result.issues) {
      console.error(`  ❌ ${issue.message}`);
    }
    process.exit(2);
  }
  return result.output;
}

// ═══════════════════════════════════════════════════════════════════════════════
// §4 — Smart Filtering (git diff)
// ═══════════════════════════════════════════════════════════════════════════════

const MEDIA_INTEGRATION_TESTS = [
  "tests/integration/api/media.test.ts",
  "tests/integration/api/media-batch-process.test.ts",
  "tests/integration/api/media-dedupe-derivatives.test.ts",
  "tests/integration/api/media-folder-rbac.test.ts",
  "tests/integration/api/media-jsonpath.test.ts",
  "tests/integration/api/media-manipulate.test.ts",
  "tests/integration/api/media-tus.test.ts",
  "tests/integration/routes/share-password.test.ts",
];

const AUTH_INTEGRATION_TESTS = [
  "tests/integration/api/auth-2fa.test.ts",
  "tests/integration/api/auth-lockout.test.ts",
  "tests/integration/api/auth-mfa-login.test.ts",
  "tests/integration/api/user.test.ts",
  "tests/integration/api/user-extended.test.ts",
  "tests/integration/api/token.test.ts",
  "tests/integration/api/session-page-load.test.ts",
  "tests/integration/auth/oidc-live.test.ts",
  "tests/integration/databases/auth-session-amr-contract.test.ts",
  "tests/integration/routes/login/signup.test.ts",
];

const COLLECTION_INTEGRATION_TESTS = [
  "tests/integration/api/collections.test.ts",
  "tests/integration/api/collections-mutations.test.ts",
  "tests/integration/api/collections-keyset-cursor.test.ts",
  "tests/integration/api/drafts-security.test.ts",
  "tests/integration/api/collections-export-trash-security.test.ts",
  "tests/integration/api/optimistic-lock.test.ts",
  "tests/integration/api/workflow-enterprise-parity.test.ts",
  "tests/integration/routes/collection-page-load.test.ts",
  "tests/integration/sdk/local-cms.test.ts",
];

/**
 * Map a single changed repository file path to the targeted integration test
 * files or directories it affects. Returns `["tests/integration/"]` when a
 * harness or shared root file changed.
 */
export function mapChangedFileToIntegrationPaths(file: string): string[] {
  const n = file.replace(/\\/g, "/");

  // Harness or shared test helpers affect every integration suite — never narrow.
  if (
    n === "scripts/runs/integration-harness.ts" ||
    n === "scripts/runs/run-integration.ts" ||
    n === "tests/integration/harness.ts" ||
    n.startsWith("tests/integration/helpers/")
  ) {
    return ["tests/integration/"];
  }

  if (n.startsWith("tests/integration/")) {
    if (n.endsWith(".test.ts") || n.endsWith(".spec.ts")) {
      return [n];
    }
    if (n.startsWith("tests/integration/databases/")) {
      return ["tests/integration/databases/"];
    }
    return ["tests/integration/"];
  }

  // Domain-specific API handlers & services (narrowed to exact integration contracts)
  if (n.startsWith("src/routes/api/graphql/")) {
    return ["tests/integration/api/graphql.test.ts"];
  }
  if (
    n.startsWith("src/routes/api/collaboration/") ||
    n.startsWith("src/services/collaboration/")
  ) {
    return ["tests/integration/api/rtc.test.ts"];
  }
  if (
    n.startsWith("src/routes/api/theme/") ||
    n === "src/routes/api/[...path]/handlers/system/system-theme.ts" ||
    n === "src/services/core/admin-theme-service.ts" ||
    n === "src/services/core/theme-file-sync.ts"
  ) {
    return ["tests/integration/api/theme.test.ts"];
  }
  if (
    n.startsWith("src/routes/api/[...path]/handlers/media") ||
    n.startsWith("src/utils/media/") ||
    n.startsWith("src/services/media/") ||
    n === "src/services/sdk/namespaces/media-namespace.ts"
  ) {
    return MEDIA_INTEGRATION_TESTS;
  }
  if (
    n === "src/routes/api/[...path]/handlers/auth.ts" ||
    n.startsWith("src/routes/api/[...path]/handlers/auth") ||
    n.startsWith("src/routes/login/") ||
    n.startsWith("src/databases/auth/") ||
    n === "src/services/sdk/namespaces/auth-namespace.ts"
  ) {
    return AUTH_INTEGRATION_TESTS;
  }
  if (n.startsWith("src/utils/egress-guard")) {
    return [
      "tests/integration/auth/oidc-live.test.ts",
      "tests/integration/api/security-negative.test.ts",
    ];
  }
  if (
    n === "src/routes/api/[...path]/handlers/collections.ts" ||
    n === "src/routes/api/[...path]/handlers/content.ts" ||
    n.startsWith("src/services/sdk/namespaces/collections") ||
    n.startsWith("src/services/core/collection-")
  ) {
    return COLLECTION_INTEGRATION_TESTS;
  }
  if (
    n === "src/routes/api/[...path]/handlers/config.ts" ||
    n === "src/routes/api/[...path]/handlers/content-sync.ts" ||
    n === "src/services/core/config-service.ts" ||
    n === "src/services/core/content-sync-service.ts"
  ) {
    return [
      "tests/integration/api/config-sync.test.ts",
      "tests/integration/api/config-admin-surface.test.ts",
    ];
  }
  if (n === "src/routes/api/[...path]/handlers/dashboard.ts") {
    return ["tests/integration/api/dashboard.test.ts"];
  }
  if (n === "src/routes/api/[...path]/handlers/tokens.ts" || n.startsWith("src/services/token/")) {
    return ["tests/integration/api/token.test.ts", "tests/integration/api/website-tokens.test.ts"];
  }
  if (n === "src/routes/api/[...path]/handlers/setup.ts" || n.startsWith("src/routes/setup/")) {
    return [
      "tests/integration/api/setup-actions.test.ts",
      "tests/integration/setup-wizard.test.ts",
      "tests/integration/setup-presets.test.ts",
    ];
  }
  if (
    n === "src/routes/api/[...path]/handlers/system/system-workflows.ts" ||
    n.startsWith("src/services/background/workflow-") ||
    n.startsWith("src/services/messaging/")
  ) {
    return ["tests/integration/api/workflow-enterprise-parity.test.ts"];
  }
  if (
    n === "src/routes/api/[...path]/handlers/system/system-webhooks.ts" ||
    n === "src/services/background/webhook-service.ts"
  ) {
    return ["tests/integration/api/webhooks.test.ts"];
  }
  if (
    n === "src/routes/api/[...path]/handlers/system/system-telemetry.ts" ||
    n === "src/services/observability/telemetry-service.ts"
  ) {
    return ["tests/integration/api/telemetry.test.ts"];
  }
  if (
    n === "src/routes/api/[...path]/handlers/system/system-version.ts" ||
    n === "src/services/core/version-service.ts"
  ) {
    return ["tests/integration/api/version.test.ts"];
  }
  if (
    n === "src/routes/api/[...path]/handlers/system/system-widgets.ts" ||
    n === "src/services/core/widget-registry-service.ts" ||
    n.startsWith("src/widgets/")
  ) {
    return ["tests/integration/api/widgets.test.ts"];
  }
  if (
    n === "src/routes/api/[...path]/handlers/system/system-settings.ts" ||
    n === "src/services/core/settings-service.ts"
  ) {
    return ["tests/integration/api/settings.test.ts"];
  }
  if (
    n === "src/routes/api/[...path]/handlers/system/system-security.ts" ||
    n.startsWith("src/services/security/") ||
    n.startsWith("src/utils/security/")
  ) {
    return [
      "tests/integration/api/security.test.ts",
      "tests/integration/api/security-negative.test.ts",
      "tests/integration/api/permissions.test.ts",
    ];
  }
  if (n.startsWith("src/services/background/automation/")) {
    return ["tests/integration/api/automations.test.ts"];
  }
  if (n.startsWith("src/services/outbox/") || n.startsWith("src/routes/api/plugins/")) {
    return ["tests/integration/api/outbox-plugin-storage.test.ts"];
  }
  if (
    n === "src/services/core/marketplace-service.ts" ||
    n.startsWith("src/services/intelligence/marketplace")
  ) {
    return ["tests/integration/api/marketplace.test.ts"];
  }
  if (n === "src/services/observability/metrics-service.ts") {
    return ["tests/integration/api/metrics.test.ts"];
  }
  if (n === "src/services/system/api-spec-service.ts") {
    return ["tests/integration/api/openapi.test.ts"];
  }
  if (n.startsWith("src/services/cache/") || n.startsWith("src/databases/cache")) {
    return [
      "tests/integration/api/cache.test.ts",
      "tests/integration/databases/cache-contract.test.ts",
      "tests/integration/databases/cache-integration.test.ts",
    ];
  }

  // Adapter-specific database changes narrow to that adapter + core parity contracts
  if (n.startsWith("src/databases/sqlite/")) {
    return [
      "tests/integration/databases/sqlite-adapter.test.ts",
      "tests/integration/databases/contract.test.ts",
      "tests/integration/databases/adapter-parity.test.ts",
    ];
  }
  if (n.startsWith("src/databases/postgresql/")) {
    return [
      "tests/integration/databases/postgresql-adapter.test.ts",
      "tests/integration/databases/contract.test.ts",
      "tests/integration/databases/adapter-parity.test.ts",
    ];
  }
  if (n.startsWith("src/databases/mariadb/")) {
    return [
      "tests/integration/databases/mariadb-adapter.test.ts",
      "tests/integration/databases/contract.test.ts",
      "tests/integration/databases/adapter-parity.test.ts",
    ];
  }
  if (n.startsWith("src/databases/mongodb/")) {
    return [
      "tests/integration/databases/mongodb-adapter.test.ts",
      "tests/integration/databases/contract.test.ts",
      "tests/integration/databases/adapter-parity.test.ts",
    ];
  }

  const matched = new Set<string>();
  if (n.startsWith("src/databases/")) matched.add("tests/integration/databases/");
  if (n.startsWith("src/routes/api/") || n.startsWith("src/hooks/")) {
    matched.add("tests/integration/api/");
  }
  if (n.startsWith("src/routes/")) matched.add("tests/integration/routes/");
  if (n.startsWith("src/services/sdk/")) {
    matched.add("tests/integration/sdk/");
    matched.add("tests/integration/api/");
  }
  if (n.includes("collectionbuilder")) matched.add("tests/integration/collectionbuilder/");
  if (n.startsWith("src/content/")) {
    matched.add("tests/integration/collectionbuilder/");
    matched.add("tests/integration/api/collections.test.ts");
    matched.add("tests/integration/api/drafts-security.test.ts");
    matched.add("tests/integration/databases/collection-schema-contract.test.ts");
  }
  if (n.startsWith("src/services/") || n.startsWith("src/utils/")) {
    matched.add("tests/integration/api/");
    matched.add("tests/integration/databases/contract.test.ts");
  }

  return [...matched];
}

function resolveChangedTestPaths(baseRef: string): string[] {
  const changedFiles: string[] = [];
  const seen = new Set<string>();

  const addUnique = (output: string) => {
    for (const f of output
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (f && !seen.has(f)) {
        seen.add(f);
        changedFiles.push(f);
      }
    }
  };

  const gitOps = [
    ["git", "diff", "--name-only", "--diff-filter=ACMR"],
    ["git", "diff", "--name-only", "--cached", "--diff-filter=ACMR"],
    ["git", "ls-files", "--others", "--exclude-standard"],
  ];

  // Add merge-base diff
  let mergeBase = "";
  try {
    mergeBase = execSync("git merge-base HEAD origin/next", { encoding: "utf8", cwd: ROOT }).trim();
  } catch (err: any) {
    // origin/next may not exist locally; fall back to the caller's base ref.
    console.warn(
      `ℹ️  git merge-base HEAD origin/next unavailable (${err?.message?.split("\n")[0] ?? err}); using --diff-base.`,
    );
  }
  const base = mergeBase || baseRef;
  gitOps.push(["git", "diff", "--name-only", "--diff-filter=ACMR", `${base}...HEAD`]);

  let gitErrors = 0;
  for (const [cmd, ...args] of gitOps) {
    try {
      addUnique(execSync([cmd, ...args].join(" "), { encoding: "utf8", cwd: ROOT }));
    } catch (err: any) {
      gitErrors++;
      console.warn(`⚠️  git ${args.join(" ")} failed: ${err?.message?.split("\n")[0] ?? err}`);
    }
  }

  if (changedFiles.length === 0) {
    if (gitErrors > 0) {
      // A diff run that silently selects nothing reports green while testing zero
      // files — surface it instead of pretending the tree is clean.
      console.warn(
        `⚠️  No changed files detected, but ${gitErrors} git command(s) failed — diff detection is unreliable. Re-run without --diff.`,
      );
    } else {
      console.log("ℹ️  No changed files detected.");
    }
    return [];
  }

  console.log(`📋 Changed files: ${changedFiles.length}`);
  for (const f of changedFiles.slice(0, 8)) console.log(`   ${f}`);
  if (changedFiles.length > 8) console.log(`   ... and ${changedFiles.length - 8} more`);

  const testPaths = new Set<string>();
  for (const file of changedFiles) {
    const mapped = mapChangedFileToIntegrationPaths(file);
    if (mapped.includes("tests/integration/")) {
      console.log("🎯 Integration harness changed — running full integration suite.");
      return ["tests/integration/"];
    }
    for (const p of mapped) {
      testPaths.add(p);
    }
  }

  // Deduplicate specific files if their parent directory is already selected
  const rawPaths = [...testPaths];
  const dirPrefixes = rawPaths.filter((p) => p.endsWith("/"));
  const paths = rawPaths.filter(
    (p) => p.endsWith("/") || !dirPrefixes.some((dir) => p.startsWith(dir)),
  );
  if (paths.length === 0) return [];
  console.log(`🎯 Resolved ${paths.length} test path(s)`);
  for (const p of paths) console.log(`   ${p}`);
  return paths;
}

// ═══════════════════════════════════════════════════════════════════════════════
// §5 — Test Output Parser
// ═══════════════════════════════════════════════════════════════════════════════

interface TestResult {
  suite: string;
  name: string;
  status: "pass" | "fail";
  durationMs: number;
  file: string;
  line?: number;
}

interface FlakyResult {
  test: TestResult;
  retries: number;
  finalStatus: "pass" | "fail";
}

function parseTestOutput(output: string, fileHint: string): TestResult[] {
  const results: TestResult[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*\((pass|fail)\)\s+(.+?)\s*\[([\d.]+)ms\]/);
    if (!match) continue;
    const [, status, fullName, duration] = match;
    const parts = fullName.split(" > ").map((s) => s.trim());
    results.push({
      suite: parts[0] || fullName,
      name: parts.slice(1).join(" > ") || fullName,
      status: status as "pass" | "fail",
      durationMs: parseFloat(duration),
      file: fileHint,
    });
  }
  return results;
}

/** Parse bun's final tally when detailed (pass)/(fail) lines are suppressed (--only-failures). */
function parseBunTally(output: string): { pass: number; fail: number } | null {
  let pass: number | null = null;
  let fail: number | null = null;
  for (const line of output.split(/\r?\n/)) {
    const p = line.match(/^\s*(\d+)\s+pass\b/);
    if (p) pass = Number.parseInt(p[1], 10);
    const f = line.match(/^\s*(\d+)\s+fail\b/);
    if (f) fail = Number.parseInt(f[1], 10);
  }
  if (pass === null && fail === null) return null;
  return { pass: pass ?? 0, fail: fail ?? 0 };
}

function extractTestFilter(test: TestResult): string {
  return test.name || test.suite;
}

// ═══════════════════════════════════════════════════════════════════════════════
// §6 — Flaky Detection & Retry
// ═══════════════════════════════════════════════════════════════════════════════

async function retryFailedTests(
  failures: TestResult[],
  testPaths: string[],
  bunFlags: string[],
  env: Record<string, string>,
  maxRetries: number,
): Promise<FlakyResult[]> {
  const results: FlakyResult[] = [];

  for (const test of failures) {
    let passed = false;
    let retries = 0;
    const filter = extractTestFilter(test);
    const filePath = test.file || testPaths[0];

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      retries = attempt;
      console.log(`\n🔄 Retry ${attempt}/${maxRetries}: ${test.suite} > ${test.name}`);

      const res = await Exec.run({
        cmd: "bun",
        args: [
          "test",
          "--timeout",
          "300000",
          ...serialIntegrationBunFlags(bunFlags),
          filePath,
          "-t",
          filter,
        ],
        env,
        capture: true,
        tee: true,
        label: `retry-${attempt}`,
        okCodes: [0, 1],
      });

      if (res.exitCode === 0) {
        passed = true;
        console.log(`   ✅ Passed on retry ${attempt}!`);
        break;
      }
      console.log(`   ❌ Still failing after retry ${attempt}`);
    }

    results.push({ test, retries, finalStatus: passed ? "pass" : "fail" });
  }

  return results;
}

// ═══════════════════════════════════════════════════════════════════════════════
// §7 — Summary Report
// ═══════════════════════════════════════════════════════════════════════════════

function printSummaryReport(
  results: TestResult[],
  flaky: FlakyResult[],
  totalDurationMs: number,
  tally?: { pass: number; fail: number } | null,
): void {
  // Prefer bun tally when present (accurate under --only-failures); else per-test rows
  const fromRowsPass = results.filter((r) => r.status === "pass").length;
  const fromRowsFail = results.filter((r) => r.status === "fail").length;
  const passed = tally ? tally.pass : fromRowsPass;
  const failed = tally ? tally.fail : fromRowsFail;
  const total = tally ? tally.pass + tally.fail : results.length;
  const recovered = flaky.filter((f) => f.finalStatus === "pass").length;
  const persistent = flaky.filter((f) => f.finalStatus === "fail").length;
  const sec = (totalDurationMs / 1000).toFixed(2);

  console.log("\n╔══════════════════════════════════════════════════════════════════╗");
  console.log("║                    INTEGRATION TEST REPORT                      ║");
  console.log("╠══════════════════════════════════════════════════════════════════╣");
  console.log(
    `║  Total: ${String(total).padEnd(5)} │ Pass: ${String(passed).padEnd(5)} │ Fail: ${String(failed).padEnd(5)} │ ${sec}s`,
  );
  if (flaky.length > 0) console.log(`║  Flaky recovered: ${recovered} │ persistent: ${persistent}`);

  if (failed > 0 && fromRowsFail > 0) {
    console.log("╠══════════════════════════════════════════════════════════════════╣");
    console.log("║  FAILED:                                                        ║");
    for (const r of results.filter((r) => r.status === "fail")) {
      const name = `${r.suite} > ${r.name}`;
      const dur = `${r.durationMs.toFixed(1)}ms`;
      console.log(
        `║  ✗ ${(name.length > 50 ? name.slice(0, 47) + "..." : name).padEnd(50)} ${dur.padStart(8)}  ║`,
      );
    }
  }

  if (flaky.length > 0) {
    console.log("╠══════════════════════════════════════════════════════════════════╣");
    console.log("║  FLAKY:                                                         ║");
    for (const f of flaky) {
      const status = f.finalStatus === "pass" ? "♻ RECOVERED" : "✗ STILL FAILS";
      const name = `${f.test.suite} > ${f.test.name}`;
      console.log(
        `║  ${status.padEnd(14)} ${(name.length > 43 ? name.slice(0, 40) + "..." : name).padEnd(43)} (${f.retries}r) ║`,
      );
    }
  }

  const sorted = [...results].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
  if (sorted.length > 0 && !isCIQuiet) {
    console.log("╠══════════════════════════════════════════════════════════════════╣");
    console.log("║  SLOWEST:                                                       ║");
    for (const r of sorted) {
      const name = `${r.suite} > ${r.name}`;
      console.log(
        `║  ${(name.length > 50 ? name.slice(0, 47) + "..." : name).padEnd(50)} ${r.durationMs.toFixed(0).padStart(6)}ms ║`,
      );
    }
  }

  const finalFailures = Math.max(0, failed - recovered + persistent);
  console.log("╠══════════════════════════════════════════════════════════════════╣");
  if (finalFailures === 0)
    console.log("║  ✅ ALL TESTS PASSED                                            ║");
  else
    console.log(
      `║  ❌ ${finalFailures} TEST(S) FAILED                                            ║`,
    );
  console.log("╚══════════════════════════════════════════════════════════════════╝\n");
}

// ═══════════════════════════════════════════════════════════════════════════════
// §8 — Phased Lifecycle
// ═══════════════════════════════════════════════════════════════════════════════

/** Phase 1: Parse & Validate — fast-fail on bad inputs before any work starts. */
async function phaseParse(): Promise<{
  args: ParsedArgs;
  ctx: ValidatedContext;
  testPaths: string[];
}> {
  const args = parseArgs();
  const rawCtx = createIntegrationContext(ROOT);
  const ctx = validateContext(rawCtx);

  let testPaths = args.testPaths;
  if (args.diff) {
    const changed = resolveChangedTestPaths(args.diffBase);
    if (changed.length > 0) testPaths = [...new Set([...testPaths, ...changed])];
    else if (testPaths.length === 0) testPaths = ["tests/integration/"];
  }
  if (testPaths.length === 0) testPaths = ["tests/integration/"];

  return { args, ctx, testPaths };
}

/** Phase 2: Build — ensure harness-enabled production server. */
async function phaseBuild(args: ParsedArgs): Promise<void> {
  try {
    if (args.noBuild) {
      console.log(
        args.strictNoBuild
          ? "ℹ️  --no-build (strict): reuse artifact; fail if harness missing"
          : "ℹ️  --no-build: reuse build/ if harness present, else auto-rebuild",
      );
    }
    await ensureIntegrationBuild(ROOT, {
      noBuild: args.noBuild,
      strictNoBuild: args.strictNoBuild,
    });
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }

  if (!existsSync(entryPoint)) {
    console.error(`❌ Missing ${entryPoint}. Run without --no-build first.`);
    process.exit(1);
  }
}

/** Phase 3: Setup — config, port, server startup. */
async function phaseSetup(ctx: ValidatedContext): Promise<{
  server: ChildProcess;
  serverLog: string[];
  /** Set by the exit handler — a dead preview must not read as a plain test failure. */
  serverExit: {
    code: number | null;
    at: number | null;
    /** True once the runner itself is stopping the preview (cleanup kill). */
    expected: boolean;
  };
  /** Adapter suites that may run — reused by phaseRun (single docker ps per run). */
  dockerHints: string[];
}> {
  cleanupTestArtifacts(ctx.root);
  writePrivateTestConfig(ctx);
  cleanSqliteTestFiles(ctx.root, ctx.dbType, ctx.dbName);

  await ensurePortAvailable(ctx.port, ctx.apiBaseUrl);

  const { available: dockerHints, detail: dockerDetail } = detectDockerAdapterHints();
  console.log(`🐳 Docker: ${dockerHints.join(", ")}`);
  console.log(`   ${dockerDetail}`);
  console.log(`📌 CMS: DB_TYPE=${ctx.dbType}`);

  console.log(`🚀 Starting preview on :${ctx.port} (DB_TYPE=${ctx.dbType})...`);
  const serverEnv = buildIntegrationServerEnv(ctx);
  /** Ring buffer of server logs — dump only on failure in quiet CI mode. */
  const serverLog: string[] = [];
  /** Keep a short tail so failure dumps stay scannable (not full boot spam). */
  const MAX_LOG_LINES = 40;
  /** Death of the preview process: reported by every phase instead of passing silently. */
  const serverExit: { code: number | null; at: number | null; expected: boolean } = {
    code: null,
    at: null,
    expected: false,
  };

  const server = spawn("node", [entryPoint], {
    cwd: ROOT,
    env: serverEnv,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });

  previewLogStream = createWriteStream(PREVIEW_LOG_PATH, { flags: "w" });
  previewLogStream.on("error", () => {
    previewLogStream = null;
  });

  const pushLog = (chunk: Buffer | string, stream: "stdout" | "stderr") => {
    const text = typeof chunk === "string" ? chunk : chunk.toString();
    // Mirror the real preview output to preview.log — the old in-memory ring buffer
    // dropped everything but the last 40 lines, so the CI "Upload Logs" step had
    // nothing to upload and a failed run lost its server-side evidence.
    previewLogStream?.write(text);
    if (!isCIQuiet) {
      if (stream === "stderr") process.stderr.write(`[srv] ${text}`);
      else process.stdout.write(`[srv] ${text}`);
      return;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      serverLog.push(line);
      if (serverLog.length > MAX_LOG_LINES) serverLog.shift();
    }
  };

  server.stdout?.on("data", (d) => pushLog(d, "stdout"));
  server.stderr?.on("data", (d) => pushLog(d, "stderr"));
  server.on("exit", (code) => {
    serverExit.code = code;
    serverExit.at = performance.now();
    // `taskkill` reports the killed preview as a non-zero exit. That is the
    // runner's own shutdown, not a crash, and logging it as one sent every
    // investigation after the wrong signal.
    if (code !== null && code !== 0 && !serverExit.expected) {
      console.error(`[srv] preview exited unexpectedly code=${code}`);
    }
  });

  try {
    // Fail fast: a preview that dies before it is healthy would otherwise burn the
    // whole health timeout and report a bare timeout instead of the reason
    // (EADDRINUSE, a bad migration, an unhandled rejection).
    await Promise.race([
      waitForIntegrationHealth(ctx.apiBaseUrl, { testApiSecret: ctx.secrets.testApiSecret }),
      new Promise<never>((_, reject) => {
        server.once("exit", (code) =>
          reject(new Error(`Preview server exited with code ${code} before becoming healthy`)),
        );
      }),
    ]);
  } catch (err) {
    if (serverLog.length > 0) {
      console.error("── preview server log (tail) ──");
      for (const line of serverLog) console.error(line);
      console.error("── end preview log ──");
    }
    throw err;
  }
  return { server, serverLog, serverExit, dockerHints };
}

/** Phase 4: Run — execute the test suite with optional retry. */
/** Expand repo-relative files/directories into a deterministic test-file list. */
function expandIntegrationFiles(paths: string[]): string[] {
  const files: string[] = [];
  const walk = (rel: string): void => {
    const abs = join(ROOT, rel);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(abs);
    } catch {
      return;
    }
    if (stats.isDirectory()) {
      for (const entry of readdirSync(abs).sort()) walk(join(rel, entry));
      return;
    }
    if (/\.(?:test|spec)\.ts$/.test(rel)) files.push(rel);
  };
  for (const path of paths) walk(path);
  return [...new Set(files)];
}

async function phaseRun(
  args: ParsedArgs,
  ctx: ValidatedContext,
  testPaths: string[],
  dockerHints: string[],
): Promise<{
  exitCode: number;
  results: TestResult[];
  flaky: FlakyResult[];
  tally: { pass: number; fail: number } | null;
}> {
  const env = {
    ...buildIntegrationServerEnv(ctx),
    BUN_TEST_MOCKS: "false",
    SVELTY_DOCKER_ADAPTERS: dockerHints.join(","),
  };

  if (!isCIQuiet) {
    // Only the length is printed — never the value.
    console.log(`   test-api secret pinned → len=${ctx.secrets.testApiSecret.length}`);
  }

  // Quiet CI: hide passing tests (bun still prints failure details + final tally).
  const quietBunFlags = isCIQuiet ? ["--only-failures"] : [];
  // Allow explicit bunFlags to override quiet defaults if caller already set reporter opts
  const reporterAlreadySet =
    hasBunFlag(args.bunFlags, "--dots") ||
    hasBunFlag(args.bunFlags, "--only-failures") ||
    hasBunFlag(args.bunFlags, "--reporter");

  const primary = await (async () => {
    // Bun runs test FILES concurrently by default, and every file here shares one
    // SQLite database + one preview server. Concurrent writers produced
    // "database is locked" and cross-file module-registry poisoning — the same
    // failure the parity runner documents. One process per file keeps the server
    // shared but isolates the module graph and the write lock.
    const files = expandIntegrationFiles(testPaths);
    const targets = files.length > 0 ? files : testPaths;
    const results: TestResult[] = [];
    let totalPass = 0;
    let totalFail = 0;
    let sawTally = false;
    let exitCode = 0;

    for (let index = 0; index < targets.length; index++) {
      const target = targets[index]!;
      if (targets.length > 1) {
        console.log(`\n▶ [${index + 1}/${targets.length}] ${target}`);
      }
      const run = await Exec.run({
        cmd: "bun",
        args: [
          "test",
          "--timeout",
          "300000",
          ...serialIntegrationBunFlags(args.bunFlags),
          ...(reporterAlreadySet ? [] : quietBunFlags),
          target,
        ],
        env,
        capture: true,
        tee: true,
        label: "test",
        okCodes: [0, 1],
      });

      const out = `${run.stdout}\n${run.stderr}`;
      results.push(...parseTestOutput(out, target));
      const fileTally = parseBunTally(out);
      if (fileTally) {
        sawTally = true;
        totalPass += fileTally.pass;
        totalFail += fileTally.fail;
      }
      if (run.exitCode !== 0) exitCode = 1;
    }

    return {
      exitCode,
      results,
      tally: sawTally ? { pass: totalPass, fail: totalFail } : null,
    };
  })();

  const results = primary.results;
  const tally = primary.tally;
  const failures = results.filter((result) => result.status === "fail");
  const flaky: FlakyResult[] = [];
  let exitCode = primary.exitCode;

  if (args.retryCount > 0 && failures.length > 0) {
    console.log(
      `\n🔍 Flaky detection: ${failures.length} failed — retrying up to ${args.retryCount}x...\n`,
    );
    const expanded = expandIntegrationFiles(testPaths);
    const retried = await retryFailedTests(
      failures,
      expanded.length > 0 ? expanded : testPaths,
      args.bunFlags,
      env,
      args.retryCount,
    );
    flaky.push(...retried);

    const persistent = flaky.filter((f) => f.finalStatus === "fail");
    const recovered = flaky.filter((f) => f.finalStatus === "pass").length;
    if (persistent.length === 0 && recovered > 0) {
      console.log(`\n♻️  All ${recovered} failed test(s) recovered — treating as pass.`);
      exitCode = 0;
    }
  }

  return { exitCode, results, flaky, tally };
}

/** Phase 5: Cleanup — stop server, clean artifacts, release port. */
async function phaseCleanup(
  server: ChildProcess,
  ctx: ValidatedContext,
  serverExit: { expected: boolean },
): Promise<void> {
  // From here on a non-zero exit is the stop, not a crash.
  serverExit.expected = true;
  await stopChildProcessTree(null, { label: "bun test", graceMs: 400 });
  await stopChildProcessTree(server, { label: "preview", graceMs: 800 });
  if (previewLogStream) {
    await new Promise<void>((resolve) => previewLogStream?.end(resolve));
    previewLogStream = null;
  }
  await sleep(200);
  try {
    await ensurePortAvailable(ctx.port, ctx.apiBaseUrl);
  } catch {
    /* ok */
  }
  cleanupTestArtifacts(ctx.root);
  console.log("\n🧹 Server stopped.");
}

// ═══════════════════════════════════════════════════════════════════════════════
// §8b — Sharded SQLite Integration Runner
// ═══════════════════════════════════════════════════════════════════════════════

const SHARD_MAX_LOG_LINES = 40;
const SHARD_FAILURE_MAX_LINES = 200;

interface ShardHandle {
  index: number;
  id: string;
  ctx: ValidatedContext;
  serverEnv: Record<string, string>;
  testEnv: Record<string, string>;
  server: ChildProcess | null;
  logStream: WriteStream | null;
  logPath: string;
  logTail: string[];
  exit: { code: number | null; at: number | null; expected: boolean };
  files: string[];
}

interface ShardRunOutcome {
  shardIndex: number;
  exitCode: number;
  serverDied: boolean;
  results: TestResult[];
  flaky: FlakyResult[];
  pass: number;
  fail: number;
  sawTally: boolean;
}

function killPidTreeSync(pid: number): void {
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: "ignore" });
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    /* catch-allow: process may already have exited during sync shutdown */
  }
}

function dumpShardLogTail(handle: ShardHandle, headline: string): void {
  if (handle.logTail.length === 0) return;
  const interesting = handle.logTail.filter((l) =>
    /error|fail|warn|exception|crash|ECONN|ENOENT|FATAL/i.test(l),
  );
  const dump = (interesting.length > 0 ? interesting : handle.logTail).slice(-25);
  console.error(headline);
  for (const line of dump) console.error(`  [srv-${handle.index}] ${line}`);
  console.error(`── end ${handle.id} log (full log: preview-shard-${handle.index}.log) ──\n`);
}

function printShardFailureOutput(
  shardIndex: number,
  effectiveShards: number,
  file: string,
  stdout: string,
  stderr: string,
): void {
  const combined = `${stdout}${stdout && stderr ? "\n" : ""}${stderr}`.trim();
  if (!combined) return;
  const lines = combined.split(/\r?\n/);
  const truncated = lines.length > SHARD_FAILURE_MAX_LINES;
  const visible = truncated ? lines.slice(-SHARD_FAILURE_MAX_LINES) : lines;
  console.error(`── [shard ${shardIndex}/${effectiveShards}] failure output: ${file} ──`);
  if (truncated) {
    console.error(
      `  … (${lines.length - SHARD_FAILURE_MAX_LINES} earlier line(s) omitted; showing last ${SHARD_FAILURE_MAX_LINES})`,
    );
  }
  for (const line of visible) {
    console.error(`  | ${line}`);
  }
  console.error(`── end failure output (${file}) ──`);
}

async function waitForShardHealth(handle: ShardHandle, totalShards: number): Promise<void> {
  const server = handle.server;
  if (!server) throw new Error(`Shard ${handle.id} server was not spawned`);
  await Promise.race([
    waitForIntegrationHealth(handle.ctx.apiBaseUrl, {
      testApiSecret: handle.ctx.secrets.testApiSecret,
      logPrefix: `[shard ${handle.index}/${totalShards}] `,
    }),
    new Promise<never>((_, reject) => {
      server.once("exit", (code) =>
        reject(
          new Error(`Shard ${handle.id} server exited with code ${code} before becoming healthy`),
        ),
      );
    }),
  ]);
}

async function runSingleShard(
  handle: ShardHandle,
  effectiveShards: number,
  args: ParsedArgs,
): Promise<ShardRunOutcome> {
  const quietBunFlags = isCIQuiet ? ["--only-failures"] : [];
  const reporterAlreadySet =
    hasBunFlag(args.bunFlags, "--dots") ||
    hasBunFlag(args.bunFlags, "--only-failures") ||
    hasBunFlag(args.bunFlags, "--reporter");

  const results: TestResult[] = [];
  let pass = 0;
  let fail = 0;
  let sawTally = false;
  let exitCode = 0;
  let serverDied = false;

  for (let k = 0; k < handle.files.length; k++) {
    if (handle.exit.at !== null && (handle.exit.code ?? 0) !== 0 && !handle.exit.expected) {
      serverDied = true;
      exitCode = 1;
      console.error(
        `❌ [shard ${handle.index}/${effectiveShards}] Server exited unexpectedly (code ${handle.exit.code}) — aborting remaining ${handle.files.length - k} file(s).`,
      );
      dumpShardLogTail(handle, `── ${handle.id} preview log (crash tail) ──`);
      break;
    }

    const file = handle.files[k]!;
    const fileStart = performance.now();
    const run = await Exec.run({
      cmd: "bun",
      args: [
        "test",
        "--timeout",
        "300000",
        ...serialIntegrationBunFlags(args.bunFlags),
        ...(reporterAlreadySet ? [] : quietBunFlags),
        file,
      ],
      env: handle.testEnv,
      capture: true,
      tee: false,
      okCodes: [0, 1],
    });
    const durationMs = Math.round(performance.now() - fileStart);
    const out = `${run.stdout}\n${run.stderr}`;
    const fileResults = parseTestOutput(out, file);
    results.push(...fileResults);
    const fileTally = parseBunTally(out);
    let filePass = 0;
    let fileFail = 0;
    if (fileTally) {
      sawTally = true;
      filePass = fileTally.pass;
      fileFail = fileTally.fail;
      pass += fileTally.pass;
      fail += fileTally.fail;
    } else {
      filePass = fileResults.filter((r) => r.status === "pass").length;
      fileFail = fileResults.filter((r) => r.status === "fail").length;
    }

    console.log(
      `[shard ${handle.index}/${effectiveShards}] [${k + 1}/${handle.files.length}] ${file} → ${filePass} pass, ${fileFail} fail (${durationMs}ms)`,
    );

    if (run.exitCode !== 0) {
      exitCode = 1;
      printShardFailureOutput(handle.index, effectiveShards, file, run.stdout, run.stderr);
    }

    if (handle.exit.at !== null && (handle.exit.code ?? 0) !== 0 && !handle.exit.expected) {
      serverDied = true;
      exitCode = 1;
      console.error(
        `❌ [shard ${handle.index}/${effectiveShards}] Server exited during ${file} (code ${handle.exit.code}).`,
      );
      dumpShardLogTail(handle, `── ${handle.id} preview log (crash tail) ──`);
      break;
    }
  }

  const flaky: FlakyResult[] = [];
  const failures = results.filter((r) => r.status === "fail");
  if (args.retryCount > 0 && failures.length > 0 && !serverDied) {
    console.log(
      `\n🔍 [shard ${handle.index}/${effectiveShards}] Flaky detection: ${failures.length} failed — retrying up to ${args.retryCount}x...\n`,
    );
    const retried = await retryFailedTests(
      failures,
      handle.files,
      args.bunFlags,
      handle.testEnv,
      args.retryCount,
    );
    flaky.push(...retried);
    const persistent = flaky.filter((f) => f.finalStatus === "fail");
    const recovered = flaky.filter((f) => f.finalStatus === "pass").length;
    if (persistent.length === 0 && recovered > 0) {
      console.log(
        `\n♻️  [shard ${handle.index}/${effectiveShards}] All ${recovered} failed test(s) recovered — treating shard as pass.`,
      );
      exitCode = 0;
    }
  }

  return {
    shardIndex: handle.index,
    exitCode,
    serverDied,
    results,
    flaky,
    pass,
    fail,
    sawTally,
  };
}

async function runShardedIntegration(
  args: ParsedArgs,
  ctx: ValidatedContext,
  targets: string[],
  effectiveShards: number,
  totalStart: number,
): Promise<number> {
  // 1. Build ONCE
  await phaseBuild(args);

  // 2. Clean artifacts, write private.test.ts, detect Docker hints ONCE
  cleanupTestArtifacts(ctx.root);
  writePrivateTestConfig(ctx);

  const { available: dockerHints, detail: dockerDetail } = detectDockerAdapterHints();
  console.log(`🐳 Docker: ${dockerHints.join(", ")}`);
  console.log(`   ${dockerDetail}`);
  console.log(
    `📌 CMS: DB_TYPE=${ctx.dbType} | Shards: ${effectiveShards} | Files: ${targets.length}`,
  );

  // 3. Partition test files round-robin across shards
  const partitions = partitionItemsRoundRobin(targets, effectiveShards).filter(
    (part) => part.length > 0,
  );
  const shardCount = partitions.length;

  // 4. Allocate consecutive distinct ports and verify availability
  const basePort = Number(ctx.port);
  if (!Number.isInteger(basePort) || basePort < 1 || basePort + shardCount - 1 > 65535) {
    throw new Error(`Cannot allocate ${shardCount} consecutive ports starting at ${ctx.port}`);
  }

  const handles: ShardHandle[] = partitions.map((files, idx) => {
    const i = idx + 1;
    const shardPort = basePort + idx;
    const shardApiBaseUrl = `http://127.0.0.1:${shardPort}`;
    const shardCtx: ValidatedContext = {
      ...ctx,
      port: String(shardPort),
      apiBaseUrl: shardApiBaseUrl,
      dbName: `${ctx.dbName}_shard_${i}`,
    };
    const shardId = `shard-${i}`;
    const shardMedia = join(ctx.root, "tests", "integration", ".media", shardId);
    const shardSync = join("test-config-sync", shardId);
    const serverEnv = buildIntegrationServerEnv(shardCtx, {
      TEST_SHARD_ID: shardId,
      MEDIA_FOLDER: shardMedia,
      SVELTY_CONFIG_SYNC_DIR: shardSync,
    });
    const testEnv: Record<string, string> = {
      ...serverEnv,
      BUN_TEST_MOCKS: "false",
      SVELTY_DOCKER_ADAPTERS: dockerHints.join(","),
    };
    return {
      index: i,
      id: shardId,
      ctx: shardCtx,
      serverEnv,
      testEnv,
      server: null,
      logStream: null,
      logPath: join(ctx.root, `preview-shard-${i}.log`),
      logTail: [],
      exit: { code: null, at: null, expected: false },
      files,
    };
  });

  // 5. Signal & exit handlers so Ctrl-C / crashes tear down every shard server tree
  let cleanupStarted = false;
  let allPassed = false;

  const cleanupAllShards = async (keepLogs: boolean): Promise<void> => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    for (const h of handles) h.exit.expected = true;
    await Promise.all(
      handles.map((h) =>
        stopChildProcessTree(h.server, { label: `preview-${h.id}`, graceMs: 800 }),
      ),
    );
    await Promise.all(
      handles.map(
        (h) =>
          new Promise<void>((resolve) => {
            if (!h.logStream) {
              resolve();
              return;
            }
            const stream = h.logStream;
            h.logStream = null;
            stream.end(() => resolve());
          }),
      ),
    );
    await sleep(200);
    for (const h of handles) {
      try {
        await ensurePortAvailable(h.ctx.port, h.ctx.apiBaseUrl);
      } catch {
        /* catch-allow: port release check during teardown is best-effort */
      }
    }
    cleanupTestArtifacts(ctx.root, { keepShardLogs: keepLogs });
    if (keepLogs) {
      console.error(
        `📝 Kept shard log(s) for debugging: ${handles.map((h) => `preview-shard-${h.index}.log`).join(", ")}`,
      );
    }
    console.log("\n🧹 All shard servers stopped.");
  };

  const onExitSync = () => {
    for (const h of handles) {
      const pid = h.server?.pid;
      if (pid && h.server?.exitCode === null && !h.server.killed) {
        h.exit.expected = true;
        killPidTreeSync(pid);
      }
    }
  };

  const makeSignalHandler = (signal: "SIGINT" | "SIGTERM", exitCode: number) => () => {
    console.warn(`\n⚠️  Received ${signal} — stopping ${handles.length} shard server(s)...`);
    cleanupAllShards(true)
      .catch((err) => {
        console.error(
          `⚠️  Error during ${signal} cleanup: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        process.exit(exitCode);
      });
  };

  const onSigint = makeSignalHandler("SIGINT", 130);
  const onSigterm = makeSignalHandler("SIGTERM", 143);

  process.on("exit", onExitSync);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  let exitCode = 1;
  let allResults: TestResult[] = [];
  let flakyResults: FlakyResult[] = [];
  let mergedTally: { pass: number; fail: number } | null = null;
  let anyServerDied = false;

  try {
    // Verify all ports are free before spawning any server
    for (const h of handles) {
      await ensurePortAvailable(h.ctx.port, h.ctx.apiBaseUrl);
    }

    // 6. Prepare isolated shard dirs/DBs and spawn all shard servers
    for (const h of handles) {
      const shardMedia = h.serverEnv.MEDIA_FOLDER!;
      mkdirSync(shardMedia, { recursive: true });
      mkdirSync(join(ctx.root, "config", "test-collections", h.id), { recursive: true });
      mkdirSync(join(ctx.root, ".compiledCollections", "test-collections", h.id), {
        recursive: true,
      });
      cleanSqliteTestFiles(ctx.root, h.ctx.dbType, h.ctx.dbName);

      console.log(
        `🚀 [shard ${h.index}/${shardCount}] Starting preview on :${h.ctx.port} (db=${h.ctx.dbName}, files=${h.files.length})...`,
      );

      const logStream = createWriteStream(h.logPath, { flags: "w" });
      logStream.on("error", (err) => {
        console.warn(`⚠️  [${h.id}] preview log stream error: ${err.message}`);
        h.logStream = null;
      });
      h.logStream = logStream;

      const server = spawn("node", [entryPoint], {
        cwd: ROOT,
        env: h.serverEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      h.server = server;

      const pushShardLog = (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString();
        h.logStream?.write(text);
        for (const line of text.split(/\r?\n/)) {
          if (!line) continue;
          h.logTail.push(line);
          if (h.logTail.length > SHARD_MAX_LOG_LINES) h.logTail.shift();
        }
      };

      server.stdout?.on("data", pushShardLog);
      server.stderr?.on("data", pushShardLog);
      server.on("exit", (code) => {
        h.exit.code = code;
        h.exit.at = performance.now();
        if (code !== null && code !== 0 && !h.exit.expected) {
          console.error(`[${h.id}] preview exited unexpectedly code=${code}`);
        }
      });
    }

    // Wait for all shard servers to become healthy in parallel
    try {
      await Promise.all(handles.map((h) => waitForShardHealth(h, shardCount)));
    } catch (err) {
      for (const h of handles) {
        if (h.logTail.length > 0 && h.exit.at !== null && (h.exit.code ?? 0) !== 0) {
          dumpShardLogTail(h, `── ${h.id} preview log (boot failure tail) ──`);
        }
      }
      throw err;
    }

    // 7. Run all shards concurrently
    const outcomes = await Promise.all(handles.map((h) => runSingleShard(h, shardCount, args)));

    let totalPass = 0;
    let totalFail = 0;
    let sawTally = false;
    exitCode = 0;
    for (const outcome of outcomes) {
      allResults.push(...outcome.results);
      flakyResults.push(...outcome.flaky);
      if (outcome.sawTally) {
        sawTally = true;
        totalPass += outcome.pass;
        totalFail += outcome.fail;
      }
      if (outcome.serverDied) anyServerDied = true;
      if (outcome.exitCode !== 0) exitCode = 1;
    }
    for (const h of handles) {
      if (h.exit.at !== null && (h.exit.code ?? 0) !== 0 && !h.exit.expected) {
        anyServerDied = true;
      }
    }
    if (anyServerDied) exitCode = 1;
    mergedTally = sawTally ? { pass: totalPass, fail: totalFail } : null;
    allPassed = exitCode === 0 && !anyServerDied;
  } catch (err) {
    console.error(`❌ Sharded integration failed: ${err instanceof Error ? err.message : err}`);
    exitCode = 1;
    allPassed = false;
  } finally {
    process.off("exit", onExitSync);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    await cleanupAllShards(!allPassed);
  }

  // 9. Print concise sharded summary (+ full report when CI/summary/retry)
  const wallMs = performance.now() - totalStart;
  const wallSec = (wallMs / 1000).toFixed(2);
  const summaryPass = mergedTally
    ? mergedTally.pass
    : allResults.filter((r) => r.status === "pass").length;
  const summaryFail = mergedTally
    ? mergedTally.fail
    : allResults.filter((r) => r.status === "fail").length;
  console.log(
    `\nShards: ${shardCount} | Files: ${targets.length} | Pass: ${summaryPass} | Fail: ${summaryFail} | Wall time: ${wallSec}s`,
  );

  if (isCIQuiet || args.summary || args.retryCount > 0) {
    printSummaryReport(allResults, flakyResults, wallMs, mergedTally);
  }

  return anyServerDied ? 1 : exitCode;
}

// ═══════════════════════════════════════════════════════════════════════════════
// §9 — Main
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
  const totalStart = performance.now();

  // Phase 1: Parse & Validate
  const { args, ctx, testPaths } = await phaseParse();

  if (args.shards > 1) {
    if (ctx.dbType !== "sqlite") {
      console.warn(
        `⚠️  --shards is currently supported for SQLite only (DB_TYPE=${ctx.dbType}); falling back to 1 worker.`,
      );
    } else {
      const expanded = expandIntegrationFiles(testPaths);
      const targets = expanded.length > 0 ? expanded : testPaths;
      const effectiveShards = Math.min(args.shards, targets.length);
      if (effectiveShards > 1) {
        const shardedExit = await runShardedIntegration(
          args,
          ctx,
          targets,
          effectiveShards,
          totalStart,
        );
        process.exit(shardedExit);
      }
    }
  }

  // Phase 2: Build
  await phaseBuild(args);

  // Phase 3: Setup
  const { server, serverLog, serverExit, dockerHints } = await phaseSetup(ctx);

  // Phase 4: Run
  let exitCode = 1;
  let allResults: TestResult[] = [];
  let flakyResults: FlakyResult[] = [];
  let tally: { pass: number; fail: number } | null = null;
  try {
    const run = await phaseRun(args, ctx, testPaths, dockerHints);
    exitCode = run.exitCode;
    allResults = run.results;
    flakyResults = run.flaky;
    tally = run.tally;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
  }

  const dumpServerTail = (headline: string) => {
    if (serverLog.length === 0) return;
    const interesting = serverLog.filter((l) =>
      /error|fail|warn|exception|crash|ECONN|ENOENT|FATAL/i.test(l),
    );
    const dump = (interesting.length > 0 ? interesting : serverLog).slice(-25);
    console.error(headline);
    for (const line of dump) console.error(line);
    console.error("── end preview log ──\n");
  };

  // A preview that died mid-run invalidates the result whatever the tally says:
  // its last requests fail as connection errors, which look like product failures.
  const serverDied = serverExit.at !== null && (serverExit.code ?? 0) !== 0 && !serverExit.expected;
  if (serverDied) {
    console.error(
      `\n❌ Preview server exited during the run (code ${serverExit.code}) — the result is not trustworthy.`,
    );
    dumpServerTail("── preview server log (crash tail) ──");
  } else if (exitCode !== 0 && isCIQuiet) {
    // On failure in quiet CI, surface a short buffered server tail for diagnosis.
    dumpServerTail("── preview server log (failure tail) ──");
  }

  // Phase 5: Cleanup
  await phaseCleanup(server, ctx, serverExit);

  // Report: always in CI (compact gate signal); locally only with --summary/--retry
  if (isCIQuiet || args.summary || args.retryCount > 0) {
    printSummaryReport(allResults, flakyResults, performance.now() - totalStart, tally);
  }

  process.exit(serverDied ? 1 : exitCode);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(2);
  });
}
