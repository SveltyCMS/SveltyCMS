#!/usr/bin/env bun
/**
 * @file scripts/runs/run-e2e.ts
 * @description Unified E2E runner — CI-parity or dev mode.
 *
 * Default (CI mode): builds with COMPILE_ALL_ADAPTERS=true, starts production
 * preview on :4173, runs wizard → auth-setup → chromium.
 *
 * --dev mode:       starts Vite dev server on :5173, runs Playwright directly.
 *                   Faster for local iteration (no build), but not CI-identical.
 *
 * Usage:
 *   bun run test:e2e                              # CI mode (full run)
 *   bun run test:e2e --shards=4                   # parallel sharded CI-mode run (isolated port/DB/media/collections/sync/auth per shard)
 *   bun run test:e2e --shards=auto                # auto-select shard count from CPU budget
 *   bun run test:e2e --dev                        # Vite dev server
 *   bun run test:e2e --no-build                   # reuse existing build
 *   bun run test:e2e --grep="webhooks"            # filter tests
 *   bun run test:e2e --dev --grep="login"         # dev mode + filter
 *   bun run test:e2e -- --project=chromium-csp    # CSP-enforced Chromium smoke
 *   bun run test:e2e -- --project=firefox-smoke   # Gecko smoke (install Firefox first)
 *   E2E_COVERAGE=true bun run test:e2e            # collect Chromium V8 coverage (needs BUILD_SOURCEMAP maps)
 *
 * Naming a project keeps control: run-e2e only appends `--project=chromium`
 * when the caller did not choose one, so dedicated projects (`chromium-csp`,
 * `firefox-smoke`, `webkit-smoke`, `mobile`) run without dragging in the suite.
 */

import { spawn, spawnSync, execSync, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupTestArtifacts,
  ensureIntegrationBuild,
  isIntegrationBuildStale,
} from "./integration-harness.ts";
import {
  checkSetupSnapshot,
  computeSetupFingerprint,
  evaluateSetupSnapshotEligibility,
  serializeSetupSnapshotMeta,
} from "./e2e-setup-snapshot.ts";
import {
  mergePlaywrightJsonReports,
  parseShardCount,
  rewriteStorageStateOrigin,
} from "./shard-utils.ts";
import { E2E_AUTH_DIR, E2E_MEDIA_FOLDER } from "../../tests/e2e/harness-paths.ts";
import {
  isE2ECoverageEnabled,
  prepareRawCoverageDirectory,
} from "../../tests/e2e/helpers/coverage.ts";

// import.meta.dirname needs Node ≥20.11/Bun — fall back for older runtimes.
const __dirname =
  typeof import.meta.dirname !== "undefined"
    ? import.meta.dirname
    : dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "../..");

// Test uploads live in the harness-owned root. `tests/e2e/global.setup.ts` empties
// that root before every run; pointing it at the developer's `mediaFolder` deleted
// their local media while the dev DB rows survived.
process.env.MEDIA_FOLDER = E2E_MEDIA_FOLDER;

/**
 * Resolve the shared test API secret exactly like playwright.config.ts and
 * the benchmark scripts: env → tests/e2e/.auth/test-secret.txt → local default.
 * Both the preview server and the Playwright process must agree on this value
 * or every /api/testing call 401s ("Blocked unauthorized test-worker context").
 */
function resolveTestSecret(): string {
  if (process.env.TEST_API_SECRET) return process.env.TEST_API_SECRET;
  const secretPath = join(ROOT, "tests", "e2e", ".auth", "test-secret.txt");
  if (existsSync(secretPath)) {
    const fromFile = readFileSync(secretPath, "utf8").trim();
    if (fromFile) return fromFile;
  }
  return "SVELTYCMS_TEST_SECRET_2026";
}
const args = process.argv.slice(2);
const DEV_MODE = args.includes("--dev");
const SKIP_BUILD = args.includes("--no-build");
const PORT = DEV_MODE ? 5173 : 4173;
const BASE_URL = `http://127.0.0.1:${PORT}`;

// Strip known script flags so remaining args pass through to Playwright
let rawShards: string | undefined;
const EXTRA_PW_ARGS: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--dev" || arg === "--no-build") continue;
  if (arg === "--shards") {
    rawShards = args[++i];
    if (!rawShards) {
      console.error("❌ --shards requires a value (e.g. --shards=2 or --shards=auto).");
      process.exit(2);
    }
    continue;
  }
  if (arg.startsWith("--shards=")) {
    rawShards = arg.slice("--shards=".length);
    continue;
  }
  EXTRA_PW_ARGS.push(arg);
}
const SHARDS = parseShardCount(rawShards);
if (SHARDS > 1) {
  if (DEV_MODE) {
    console.error("❌ --shards requires CI/preview mode (cannot combine with --dev).");
    process.exit(2);
  }
  if (EXTRA_PW_ARGS.some((arg) => arg === "--shard" || arg.startsWith("--shard="))) {
    console.error("❌ Do not combine --shards=N with manual Playwright --shard=i/N.");
    process.exit(2);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function freePort(port: number): void {
  try {
    if (process.platform === "win32") {
      execSync(
        `powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue; foreach ($x in $c) { $o = $x.OwningProcess; if ($o -and $o -ne $PID) { Stop-Process -Id $o -Force -ErrorAction SilentlyContinue } }"`,
        { stdio: "ignore" },
      );
    } else {
      // Portable POSIX: BSD xargs (macOS) has no -r flag, so guard with an
      // explicit non-empty PID check instead of `xargs -r`.
      execSync(
        `pids=$(lsof -ti:${port} 2>/dev/null); if [ -n "$pids" ]; then kill -9 $pids 2>/dev/null || true; fi`,
        { stdio: "ignore", shell: "/bin/sh" },
      );
    }
  } catch {
    /* non-fatal */
  }
}

async function waitForServer(url: string, timeoutMs = 120_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url + "/api/system/health", { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await sleep(500);
  }
  throw new Error(`Server did not become ready at ${url} within ${timeoutMs}ms`);
}

/**
 * Confirm the port is actually released after `freePort`.
 *
 * Stop-Process/lsof are asynchronous at the OS level: without this check the
 * newly spawned preview can die with EADDRINUSE while the readiness probe is
 * happily answered by the STALE server — Playwright then tests an old bundle
 * (the classic "changed UI looks like a product failure" trap).
 */
async function waitForPortFree(port: number, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/system/health`, {
        signal: AbortSignal.timeout(500),
      });
    } catch {
      return; // connection refused → port is free
    }
    await sleep(150);
  }
  throw new Error(
    `Port ${port} is still accepting connections after cleanup — a stale preview server survived. Kill it and rerun.`,
  );
}

/** Fail fast when the spawned server exits before the readiness probe answers. */
async function waitForServerOrExit(server: ChildProcess, url: string): Promise<void> {
  const exited = new Promise<never>((_, reject) => {
    server.once("exit", (code, signal) => {
      reject(
        new Error(
          `Preview server exited before becoming ready (code ${code}, signal ${signal}). ` +
            `The port is likely held by a stale server; kill it and rerun.`,
        ),
      );
    });
  });
  await Promise.race([waitForServer(url), exited]);
}

/** Remove stale Playwright artifacts so a crashed prior run cannot leak traces/results. */
function cleanRunArtifacts(): void {
  for (const rel of [
    "tests/test-results",
    "tests/playwright-report",
    "tests/playwright-results.json",
  ]) {
    try {
      rmSync(join(ROOT, rel), { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
  }
}

/**
 * Remove test-owned collections/database/media after a successful run.
 * Never touches live `config/collections`, `config/database`, `config/private.ts`
 * or `mediaFolder`. Set `KEEP_E2E_ARTIFACTS=1` to inspect a run.
 */
function cleanHarnessArtifacts(): void {
  if (process.env.KEEP_E2E_ARTIFACTS === "1" || process.env.KEEP_TEST_ARTIFACTS === "1") {
    console.log("ℹ️  KEEP_E2E_ARTIFACTS=1 — test-owned artifacts kept.");
    return;
  }
  cleanupTestArtifacts(ROOT);
}

async function runCmd(cmd: string, cargs: string[], env: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, cargs, {
      cwd: ROOT,
      stdio: "inherit",
      shell: false,
      env: { ...process.env, ...env },
    });
    proc.on("close", (code) => resolve(code ?? 1));
    proc.on("error", (err) => {
      console.error(`Failed to spawn ${cmd}:`, err);
      resolve(1);
    });
  });
}

async function buildIfNeeded(): Promise<void> {
  if (DEV_MODE) return;

  try {
    // Local --no-build: auto-rebuild if deploy-stripped OR source is newer than
    // build/. Without the freshness check, `test:e2e:smoke` silently tests a
    // stale bundle (a changed testid/UI can look like a product failure).
    // CI: fail closed (strict) — artifacts must already be current.
    const strict =
      process.env.CI === "true" || process.env.CI === "1" || process.env.CI_STRICT_BUILD === "1";
    const stale = !strict && SKIP_BUILD && isIntegrationBuildStale(ROOT);
    await ensureIntegrationBuild(ROOT, {
      noBuild: SKIP_BUILD && !stale,
      strictNoBuild: SKIP_BUILD && strict,
    });
    console.log("");
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

async function startDevServer(): Promise<ChildProcess> {
  freePort(PORT);
  await sleep(400);
  const proc = spawn(
    "bun",
    ["x", "vite", "dev", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: {
        ...process.env,
        TEST_MODE: process.env.TEST_MODE || "true",
        TEST_API_SECRET: resolveTestSecret(),
        MEDIA_FOLDER: E2E_MEDIA_FOLDER,
        SVELTY_CONFIG_SYNC_DIR: process.env.SVELTY_CONFIG_SYNC_DIR || "test-config-sync",
        // The login E2E drives the in-page reset form, which only renders while the server may
        // return the reset link (off by default since the B1 fix). Harness opt-in, like a dev's.
        ALLOW_PASSWORD_RESET_LINK_IN_RESPONSE: "true",
        // Keep E2E offline from external GitHub API polling (prevents 600+ 403/429 rate-limit calls).
        SVELTY_OFFLINE_VERSION_CHECK: "true",
        // 🛡️ CI-PARITY: without DB_TYPE/DB_NAME/JWT/ENCRYPTION keys, the private
        // config validation fails and the SQLite adapter refuses to boot
        // (fail-closed guard) — and after a wizard reset the re-init gets an
        // empty connection string, leaving the adapter down (worker isolation
        // 503s). Match the e2e-prep CI env exactly.
        DB_TYPE: "sqlite",
        DB_HOST: "127.0.0.1",
        // MUST match the setup wizard's DB_NAME default (setup-wizard.spec.ts
        // fills `#db-name` with env.DB_NAME || "e2e_auth_test") — when the
        // runner env and the wizard-written private.test.ts disagree, the
        // adapter re-init flips the base connection between two files
        // (sveltycms_test.sqlite empty vs e2e_auth_test.sqlite seeded),
        // producing intermittent empty reads (roles=0 → permissions matrix
        // broken, stale sessions, etc.).
        DB_NAME: "e2e_auth_test",
        DB_USER: "",
        DB_PASSWORD: "",
        JWT_SECRET_KEY: "Integration-Test-JWT-Secret-Key-2026",
        ENCRYPTION_KEY: "Integration-Encryption-Key-2026-32ch",
        ADMIN_PASSWORD: "Password123!",
        PASSWORD_MIN_LENGTH: "8",
        PREVIEW_SECRET: "Integration-Preview-Secret-2026",
        // Tests must never be throttled. Configuration only — the limiter still
        // runs and still enforces the configured ceiling.
        RATE_LIMIT_MAX_REQUESTS: "1000000",
        RATE_LIMIT_COMMERCE_MAX_REQUESTS: "1000000",
      },
    },
  );
  proc.stdout?.on("data", (d: Buffer) => process.stdout.write(`[vite] ${d}`));
  proc.stderr?.on("data", (d: Buffer) => process.stderr.write(`[vite] ${d}`));
  return proc;
}

interface PreviewServerOverrides {
  port?: number;
  dbName?: string;
  mediaFolder?: string;
  syncDir?: string;
  shardId?: string;
  authDir?: string;
  logPrefix?: string;
}

async function startPreviewServer(overrides: PreviewServerOverrides = {}): Promise<ChildProcess> {
  const entry = join(ROOT, "build", "index.js");
  if (!existsSync(entry)) {
    console.error(`❌ Missing ${entry}`);
    process.exit(1);
  }
  const serverPort = overrides.port ?? PORT;
  const serverBaseUrl = `http://127.0.0.1:${serverPort}`;
  const dbName = overrides.dbName ?? "e2e_auth_test";
  const mediaFolder = overrides.mediaFolder ?? E2E_MEDIA_FOLDER;
  const syncDir = overrides.syncDir ?? (process.env.SVELTY_CONFIG_SYNC_DIR || "test-config-sync");
  const logPrefix = overrides.logPrefix ?? "[server]";

  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
    ),
    TEST_MODE: "true",
    // Strict setup gate: TEST_MODE relaxes the /setup→/login redirect by
    // design; the wizard project re-enables it so the seeded-ready exit
    // contract is verified locally exactly like CI (setup-wizard.spec.ts).
    STRICT_SETUP_CHECK: "true",
    TEST_API_SECRET: resolveTestSecret(),
    MEDIA_FOLDER: mediaFolder,
    SVELTY_CONFIG_SYNC_DIR: syncDir,
    SKIP_TEST_CLEANUP: "true",
    // Harness opt-in for the in-page reset form (see startDevServer above): the link is only
    // returned when the service opts in, and the built preview server publishes no NODE_ENV.
    ALLOW_PASSWORD_RESET_LINK_IN_RESPONSE: "true",
    // Keep E2E offline from external GitHub API polling (prevents 600+ 403/429 rate-limit calls).
    SVELTY_OFFLINE_VERSION_CHECK: "true",
    // 🛡️ CI-PARITY SECRETS: privateConfigSchema requires JWT_SECRET_KEY +
    // ENCRYPTION_KEY (≥32 chars). Without them the private config validation
    // fails after a wizard reset → re-init gets an empty connection string →
    // SQLite fail-closed guard → adapter stays down → worker isolation 503s.
    JWT_SECRET_KEY: "Integration-Test-JWT-Secret-Key-2026",
    ENCRYPTION_KEY: "Integration-Encryption-Key-2026-32ch",
    ADMIN_PASSWORD: "Password123!",
    PASSWORD_MIN_LENGTH: "8",
    PREVIEW_SECRET: "E2E-Preview-Secret-2026",
    HOST: "127.0.0.1",
    PORT: String(serverPort),
    ORIGIN: serverBaseUrl,
    PLAYWRIGHT_TEST_BASE_URL: serverBaseUrl,
    DB_TYPE: "sqlite",
    DB_HOST: "127.0.0.1",
    // MUST match the wizard's DB_NAME default (see startDevServer comment).
    DB_NAME: dbName,
    DB_USER: "",
    DB_PASSWORD: "",
    // Tests must never be throttled. Configuration only — the limiter still
    // runs and still enforces the configured ceiling.
    RATE_LIMIT_MAX_REQUESTS: "1000000",
    RATE_LIMIT_COMMERCE_MAX_REQUESTS: "1000000",
  };
  if (overrides.shardId) env.TEST_SHARD_ID = overrides.shardId;
  if (overrides.authDir) env.E2E_AUTH_DIR = overrides.authDir;

  const proc = spawn("node", [entry], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    env,
  });
  proc.stdout?.on("data", (d: Buffer) => process.stdout.write(`${logPrefix} ${d}`));
  proc.stderr?.on("data", (d: Buffer) => process.stderr.write(`${logPrefix} ${d}`));
  return proc;
}

/**
 * Synchronous process cleanup — safe inside the 'exit' event (and SIGINT/
 * SIGTERM handlers), where async spawn() is cancelled before it can run.
 */
function cleanupSync(proc: ChildProcess | null) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") {
      // /T kills the whole process tree; spawnSync is mandatory here.
      spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {
    /* ok */
  }
}

const SNAPSHOT_DIR = join(ROOT, "tests", "e2e", ".auth", ".snapshot");
const SNAPSHOT_META = join(SNAPSHOT_DIR, "meta.json");
const SNAPSHOT_META_TMP = join(SNAPSHOT_DIR, "meta.json.tmp");

/**
 * Mirrors explicit `MULTI_TENANT=true` / `DEMO=true` runner flags into `config/private.test.ts`
 * after the setup wizard creates the default single-tenant test file. Never touches `config/private.ts`.
 */
function syncModesIntoPrivateTestConfig(): boolean {
  const mt = process.env.MULTI_TENANT === "true";
  const demo = process.env.DEMO === "true";
  if (!mt && !demo) return false;

  const privateTestPath = join(ROOT, "config", "private.test.ts");
  if (!existsSync(privateTestPath)) return false;

  let content = readFileSync(privateTestPath, "utf8");
  const updatedMt = content.replace(/\bMULTI_TENANT\s*:\s*(true|false)/, `MULTI_TENANT: ${mt}`);
  const updatedDemo = updatedMt.replace(/\bDEMO\s*:\s*(true|false)/, `DEMO: ${demo}`);
  if (updatedDemo !== content) {
    writeFileSync(privateTestPath, updatedDemo, "utf8");
    return true;
  }
  return false;
}

function canUseAuthSnapshot(sharded: boolean): boolean {
  const eligibility = evaluateSetupSnapshotEligibility({
    devMode: DEV_MODE,
    sharded,
    extraPwArgs: EXTRA_PW_ARGS,
    env: process.env,
  });
  if (!eligibility.eligible) return false;

  let metaText: string | null = null;
  try {
    if (existsSync(SNAPSHOT_META)) metaText = readFileSync(SNAPSHOT_META, "utf8");
  } catch (error) {
    console.debug(
      `[e2e] Snapshot meta unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    metaText = null;
  }

  const fingerprint = computeSetupFingerprint({ root: ROOT, env: process.env });
  const check = checkSetupSnapshot({
    metaText,
    fingerprint,
    exists: (snapshotRelativePath) => existsSync(join(SNAPSHOT_DIR, snapshotRelativePath)),
  });
  if (!check.usable) {
    console.log(`ℹ️  E2E setup snapshot not reusable (${check.reason}) — Phase 1 will run.`);
    return false;
  }
  return true;
}

function restoreAuthSnapshot(): void {
  const authDir = join(ROOT, "tests", "e2e", ".auth");
  mkdirSync(authDir, { recursive: true });
  cpSync(join(SNAPSHOT_DIR, "private.test.ts"), join(ROOT, "config", "private.test.ts"), {
    force: true,
  });
  cpSync(join(SNAPSHOT_DIR, "admin.json"), join(authDir, "admin.json"), { force: true });
  if (existsSync(join(SNAPSHOT_DIR, "editor.json"))) {
    cpSync(join(SNAPSHOT_DIR, "editor.json"), join(authDir, "editor.json"), { force: true });
  }
  if (existsSync(join(SNAPSHOT_DIR, "test-secret.txt"))) {
    cpSync(join(SNAPSHOT_DIR, "test-secret.txt"), join(authDir, "test-secret.txt"), {
      force: true,
    });
  }
  rmSync(join(ROOT, "config", "test-database"), { recursive: true, force: true });
  cpSync(join(SNAPSHOT_DIR, "test-database"), join(ROOT, "config", "test-database"), {
    recursive: true,
    force: true,
  });
  if (existsSync(join(SNAPSHOT_DIR, "test-collections"))) {
    rmSync(join(ROOT, "config", "test-collections"), { recursive: true, force: true });
    cpSync(join(SNAPSHOT_DIR, "test-collections"), join(ROOT, "config", "test-collections"), {
      recursive: true,
      force: true,
    });
  }
  if (existsSync(join(SNAPSHOT_DIR, "compiled-test-collections"))) {
    rmSync(join(ROOT, ".compiledCollections", "test-collections"), {
      recursive: true,
      force: true,
    });
    cpSync(
      join(SNAPSHOT_DIR, "compiled-test-collections"),
      join(ROOT, ".compiledCollections", "test-collections"),
      { recursive: true, force: true },
    );
  }
}

/** Restores the snapshot; a partial/locked copy falls back to a fresh Phase 1 instead of failing. */
function tryRestoreAuthSnapshot(): boolean {
  try {
    restoreAuthSnapshot();
    return true;
  } catch (error) {
    console.debug(
      `[e2e] Snapshot restore failed — running Phase 1 setup: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

function saveAuthSnapshot(): void {
  if (DEV_MODE || process.env.CI === "true" || process.env.CI === "1") return;
  try {
    const authDir = join(ROOT, "tests", "e2e", ".auth");
    const privateTest = join(ROOT, "config", "private.test.ts");
    const adminJson = join(authDir, "admin.json");
    const testDbDir = join(ROOT, "config", "test-database");
    if (!existsSync(privateTest) || !existsSync(adminJson) || !existsSync(testDbDir)) return;

    rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
    mkdirSync(SNAPSHOT_DIR, { recursive: true });
    cpSync(privateTest, join(SNAPSHOT_DIR, "private.test.ts"), { force: true });
    cpSync(adminJson, join(SNAPSHOT_DIR, "admin.json"), { force: true });
    if (existsSync(join(authDir, "editor.json"))) {
      cpSync(join(authDir, "editor.json"), join(SNAPSHOT_DIR, "editor.json"), { force: true });
    }
    if (existsSync(join(authDir, "test-secret.txt"))) {
      cpSync(join(authDir, "test-secret.txt"), join(SNAPSHOT_DIR, "test-secret.txt"), {
        force: true,
      });
    }
    cpSync(testDbDir, join(SNAPSHOT_DIR, "test-database"), { recursive: true, force: true });
    const testColl = join(ROOT, "config", "test-collections");
    if (existsSync(testColl)) {
      cpSync(testColl, join(SNAPSHOT_DIR, "test-collections"), { recursive: true, force: true });
    }
    const compiledTestColl = join(ROOT, ".compiledCollections", "test-collections");
    if (existsSync(compiledTestColl)) {
      cpSync(compiledTestColl, join(SNAPSHOT_DIR, "compiled-test-collections"), {
        recursive: true,
        force: true,
      });
    }
    // Meta is written last via temp+rename: an interrupted copy leaves no valid
    // meta, so the next run treats the partial snapshot as a cache miss.
    writeFileSync(
      SNAPSHOT_META_TMP,
      serializeSetupSnapshotMeta(computeSetupFingerprint({ root: ROOT, env: process.env })),
      "utf8",
    );
    renameSync(SNAPSHOT_META_TMP, SNAPSHOT_META);
  } catch (error) {
    console.debug(
      `[e2e] Snapshot save skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

interface ShardWorkspace {
  index: number;
  port: number;
  baseUrl: string;
  shardId: string;
  dbName: string;
  mediaFolder: string;
  authDir: string;
  syncDir: string;
}

function copyTopLevelWithoutShards(srcDir: string, dstDir: string): void {
  rmSync(dstDir, { recursive: true, force: true });
  mkdirSync(dstDir, { recursive: true });
  if (!existsSync(srcDir)) return;
  for (const entry of readdirSync(srcDir)) {
    if (/^shard-\d+$/.test(entry)) continue;
    cpSync(join(srcDir, entry), join(dstDir, entry), { recursive: true, force: true });
  }
}

function cleanupShardAuthDirs(): void {
  if (!existsSync(E2E_AUTH_DIR)) return;
  for (const entry of readdirSync(E2E_AUTH_DIR)) {
    if (!/^shard-\d+$/.test(entry)) continue;
    try {
      rmSync(join(E2E_AUTH_DIR, entry), { recursive: true, force: true });
    } catch {
      /* catch-allow: non-fatal cleanup of shard auth directory */
    }
  }
}

function pipePrefixed(
  stream: NodeJS.ReadableStream | null,
  target: NodeJS.WriteStream,
  prefix: string,
): void {
  if (!stream) return;
  let remainder = "";
  stream.on("data", (chunk: Buffer | string) => {
    const text = remainder + chunk.toString();
    const lines = text.split(/\r?\n/);
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      target.write(`${prefix}${line}\n`);
    }
  });
  stream.on("end", () => {
    if (remainder.length > 0) {
      target.write(`${prefix}${remainder}\n`);
      remainder = "";
    }
  });
}

async function runCmdPrefixed(
  cmd: string,
  cargs: string[],
  env: Record<string, string>,
  prefix: string,
): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, cargs, {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env,
    });
    pipePrefixed(proc.stdout, process.stdout, prefix);
    pipePrefixed(proc.stderr, process.stderr, prefix);
    proc.on("close", (code) => resolve(code ?? 1));
    proc.on("error", (err) => {
      console.error(`${prefix}Failed to spawn ${cmd}:`, err);
      resolve(1);
    });
  });
}

async function stopPreviewServerGracefully(proc: ChildProcess | null, port: number): Promise<void> {
  if (proc && proc.exitCode === null) {
    const exited = new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      /* catch-allow: process may have already exited before SIGTERM */
    }
    await Promise.race([exited, sleep(3_000)]);
    if (proc.exitCode === null) {
      cleanupSync(proc);
    }
  }
  await waitForPortFree(port);
}

async function runPhase1Setup(): Promise<void> {
  console.log("--- Phase 1: Wizard → Firstuser → Auth Setup ---");
  // Run projects in strict sequence with `--no-deps` on dependent steps so
  // `wizard` runs exactly ONCE (previously `--project=auth-setup` without
  // `--no-deps` re-ran `wizard` a second time via Playwright's dependency chain).
  const phaseEnv: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
    ),
    PLAYWRIGHT_TEST_BASE_URL: BASE_URL,
    TEST_MODE: "true",
    ORIGIN: BASE_URL,
  };

  const setupCode = await runCmd("bun", ["x", "playwright", "test", "--project=wizard"], phaseEnv);
  if (setupCode !== 0) {
    console.error("Setup phase failed");
    process.exit(1);
  }
  const firstUserCode = await runCmd(
    "bun",
    ["x", "playwright", "test", "--project=firstuser", "--no-deps"],
    phaseEnv,
  );
  if (firstUserCode !== 0) {
    console.error("Firstuser phase failed");
    process.exit(1);
  }
  const authCode = await runCmd(
    "bun",
    ["x", "playwright", "test", "--project=auth-setup", "--no-deps"],
    phaseEnv,
  );
  if (authCode !== 0) {
    console.error("Auth setup phase failed");
    process.exit(1);
  }
  if (!process.env.TEST_API_SECRET) {
    // Keep the shared secret file in sync so server-side getTestSecret()
    // and script-based runs agree with the value used for this run.
    const authDir = E2E_AUTH_DIR;
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "test-secret.txt"), resolveTestSecret());
  }
}

async function prepareShardWorkspaces(
  shardCount: number,
  testSecret: string,
): Promise<ShardWorkspace[]> {
  const dbDir = join(ROOT, "config", "test-database");
  const srcCollections = join(ROOT, "config", "test-collections");
  const srcCompiled = join(ROOT, ".compiledCollections", "test-collections");
  const baseAuthDir = E2E_AUTH_DIR;
  const srcSecretFile = join(baseAuthDir, "test-secret.txt");

  const workspaces: ShardWorkspace[] = [];
  for (let i = 1; i <= shardCount; i++) {
    const port = PORT + i;
    freePort(port);
    await waitForPortFree(port);

    const shardId = `shard-${i}`;
    const baseUrl = `http://127.0.0.1:${port}`;
    const dbName = `e2e_auth_test_shard_${i}`;
    const mediaFolder = join(E2E_MEDIA_FOLDER, shardId);
    const authDir = join(baseAuthDir, shardId);
    const syncDir = join("test-config-sync", shardId);

    // Copy seeded SQLite DB variants (including worker-indexed `e2e_auth_test_test_0.sqlite`)
    // plus WAL/SHM sidecars so every shard starts with identical authenticated state.
    mkdirSync(dbDir, { recursive: true });
    for (const entry of readdirSync(dbDir)) {
      if (entry.startsWith("e2e_auth_test_shard_")) continue;
      const match = /^e2e_auth_test((?:_test_\d+)?\.sqlite(?:-(?:wal|shm))?)$/.exec(entry);
      if (!match) continue;
      const dstFile = join(dbDir, `${dbName}${match[1]}`);
      rmSync(dstFile, { force: true });
      cpSync(join(dbDir, entry), dstFile, { force: true });
    }

    // Copy top-level collections & compiled artifacts, skipping nested shard-* directories.
    copyTopLevelWithoutShards(srcCollections, join(srcCollections, shardId));
    copyTopLevelWithoutShards(srcCompiled, join(srcCompiled, shardId));

    // Create isolated media, sync, and auth directories.
    rmSync(mediaFolder, { recursive: true, force: true });
    mkdirSync(mediaFolder, { recursive: true });
    rmSync(join(ROOT, syncDir), { recursive: true, force: true });
    mkdirSync(join(ROOT, syncDir), { recursive: true });
    rmSync(authDir, { recursive: true, force: true });
    mkdirSync(authDir, { recursive: true });

    if (existsSync(srcSecretFile)) {
      cpSync(srcSecretFile, join(authDir, "test-secret.txt"), { force: true });
    } else {
      writeFileSync(join(authDir, "test-secret.txt"), testSecret);
    }

    for (const stateFile of ["admin.json", "editor.json"]) {
      const srcState = join(baseAuthDir, stateFile);
      if (!existsSync(srcState)) continue;
      const rewritten = rewriteStorageStateOrigin(
        readFileSync(srcState, "utf8"),
        BASE_URL,
        baseUrl,
      );
      writeFileSync(join(authDir, stateFile), rewritten);
    }

    workspaces.push({ index: i, port, baseUrl, shardId, dbName, mediaFolder, authDir, syncDir });
  }
  return workspaces;
}

function mergeShardJsonReports(shardCount: number): void {
  const shardJsonPaths: string[] = [];
  const reports: Record<string, unknown>[] = [];
  for (let i = 1; i <= shardCount; i++) {
    const reportPath = join(ROOT, `tests/playwright-results-shard-${i}.json`);
    if (!existsSync(reportPath)) continue;
    shardJsonPaths.push(reportPath);
    try {
      const parsed = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
      reports.push(parsed);
    } catch (err) {
      console.warn(
        `⚠️  Failed to parse ${reportPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (reports.length > 0) {
    const merged = mergePlaywrightJsonReports(reports);
    writeFileSync(join(ROOT, "tests/playwright-results.json"), JSON.stringify(merged, null, 2));
  }
  for (const reportPath of shardJsonPaths) {
    try {
      rmSync(reportPath, { force: true });
    } catch {
      /* catch-allow: non-fatal cleanup of merged per-shard report */
    }
  }
}

async function mainSharded() {
  const wallStart = Date.now();
  console.log(
    `🧪 E2E — CI mode sharded (${SHARDS} parallel shards on :${PORT + 1}..:${PORT + SHARDS})\n`,
  );

  if (isE2ECoverageEnabled()) {
    process.env.BUILD_SOURCEMAP ??= "true";
    process.env.E2E_COVERAGE_KEEP_RAW = "true";
    try {
      prepareRawCoverageDirectory();
      console.log(
        "📊 E2E coverage enabled — cleared coverage-e2e/raw (phases append to this run).",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`⚠️  Failed to prepare coverage-e2e/raw: ${message}`);
    }
  }

  await buildIfNeeded();

  freePort(PORT);
  await waitForPortFree(PORT);
  cleanRunArtifacts();

  const activeServers: ChildProcess[] = [];
  const cleanupAllSync = () => {
    for (const proc of activeServers) cleanupSync(proc);
  };
  process.on("exit", cleanupAllSync);
  process.on("SIGINT", () => {
    cleanupAllSync();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanupAllSync();
    process.exit(143);
  });

  let useSnapshot = canUseAuthSnapshot(true);
  if (useSnapshot) {
    useSnapshot = tryRestoreAuthSnapshot();
    if (useSnapshot) {
      console.log(
        "⚡ Restored cached post-auth E2E state (tests/e2e/.auth/.snapshot) — skipping Phase 1 setup wizard.\n",
      );
    }
  }
  let suitePassed = false;
  let passedCount = 0;
  let failedCount = 0;

  try {
    if (!useSnapshot) {
      const phase1Server = await startPreviewServer();
      activeServers.push(phase1Server);
      await waitForServerOrExit(phase1Server, BASE_URL);
      console.log(`✅ Phase 1 server ready at ${BASE_URL}\n`);

      await runPhase1Setup();
      syncModesIntoPrivateTestConfig();

      // Stop Phase 1 server cleanly and wait for port release so SQLite WAL/SHM flushes before copying.
      await stopPreviewServerGracefully(phase1Server, PORT);
      const idx = activeServers.indexOf(phase1Server);
      if (idx !== -1) activeServers.splice(idx, 1);

      saveAuthSnapshot();
      console.log("");
    }

    const testSecret = resolveTestSecret();
    console.log(`--- Preparing ${SHARDS} isolated shard workspaces ---`);
    const workspaces = await prepareShardWorkspaces(SHARDS, testSecret);

    console.log(`--- Booting ${SHARDS} preview servers in parallel ---`);
    const shardServers: ChildProcess[] = await Promise.all(
      workspaces.map((ws) =>
        startPreviewServer({
          port: ws.port,
          dbName: ws.dbName,
          mediaFolder: ws.mediaFolder,
          syncDir: ws.syncDir,
          shardId: ws.shardId,
          authDir: ws.authDir,
          logPrefix: `[srv-${ws.index}]`,
        }),
      ),
    );
    activeServers.push(...shardServers);
    await Promise.all(
      workspaces.map((ws, idx) => waitForServerOrExit(shardServers[idx]!, ws.baseUrl)),
    );
    console.log(`✅ All ${SHARDS} shard preview servers ready.\n`);

    console.log(`--- Phase 2: Running ${SHARDS} Chromium E2E shards in parallel ---`);
    const callerChoseProject = EXTRA_PW_ARGS.some(
      (arg) => arg === "--project" || arg.startsWith("--project="),
    );
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
    );

    const shardResults = await Promise.all(
      workspaces.map(async (ws) => {
        const pwArgs = ["x", "playwright", "test"];
        if (!callerChoseProject) pwArgs.push("--project=chromium");
        pwArgs.push(...EXTRA_PW_ARGS);
        pwArgs.push(`--shard=${ws.index}/${SHARDS}`);
        pwArgs.push("--workers=1");

        const shardEnv: Record<string, string> = {
          ...baseEnv,
          PLAYWRIGHT_TEST_BASE_URL: ws.baseUrl,
          ORIGIN: ws.baseUrl,
          MEDIA_FOLDER: ws.mediaFolder,
          E2E_AUTH_DIR: ws.authDir,
          TEST_SHARD_ID: ws.shardId,
          TEST_MODE: "true",
          SKIP_TEST_CLEANUP: "true",
          SKIP_E2E_DEPS: "true",
          TEST_API_SECRET: testSecret,
          PLAYWRIGHT_OUTPUT_DIR: `tests/test-results/${ws.shardId}`,
          PLAYWRIGHT_HTML_REPORT: `tests/playwright-report/${ws.shardId}`,
          PLAYWRIGHT_JSON_OUTPUT: `tests/playwright-results-${ws.shardId}.json`,
        };
        const code = await runCmdPrefixed(
          "bun",
          pwArgs,
          shardEnv,
          `[shard ${ws.index}/${SHARDS}] `,
        );
        return { index: ws.index, code };
      }),
    );

    passedCount = shardResults.filter((r) => r.code === 0).length;
    failedCount = shardResults.length - passedCount;
    mergeShardJsonReports(SHARDS);

    suitePassed = failedCount === 0;
  } finally {
    cleanupAllSync();
    cleanupShardAuthDirs();
    if (suitePassed) cleanHarnessArtifacts();
  }

  const wallSec = ((Date.now() - wallStart) / 1000).toFixed(1);
  console.log(
    `\nShards: ${SHARDS} | Passed: ${passedCount} | Failed: ${failedCount} | Wall time: ${wallSec}s`,
  );
  if (!suitePassed) {
    console.error("Some E2E shards failed.");
    process.exit(1);
  }
  console.log("✅ All E2E shards passed.");
}

async function main() {
  if (SHARDS > 1) {
    await mainSharded();
    return;
  }
  console.log(`🧪 E2E — ${DEV_MODE ? "Dev mode (Vite :5173)" : "CI mode (preview :4173)"}\n`);

  if (isE2ECoverageEnabled()) {
    process.env.BUILD_SOURCEMAP ??= "true";
    process.env.E2E_COVERAGE_KEEP_RAW = "true";
    try {
      prepareRawCoverageDirectory();
      console.log(
        "📊 E2E coverage enabled — cleared coverage-e2e/raw (phases append to this run).",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`⚠️  Failed to prepare coverage-e2e/raw: ${message}`);
    }
  }

  await buildIfNeeded();

  freePort(PORT);
  await waitForPortFree(PORT);
  cleanRunArtifacts();

  let useSnapshot = canUseAuthSnapshot(false);
  if (useSnapshot) {
    useSnapshot = tryRestoreAuthSnapshot();
    if (useSnapshot) {
      console.log(
        "⚡ Restored cached post-auth E2E state (tests/e2e/.auth/.snapshot) — skipping Phase 1 setup wizard.\n",
      );
    }
  }

  let server = DEV_MODE ? await startDevServer() : await startPreviewServer();

  process.on("exit", () => cleanupSync(server));
  process.on("SIGINT", () => {
    cleanupSync(server);
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanupSync(server);
    process.exit(143);
  });

  let suitePassed = false;
  try {
    await waitForServerOrExit(server, BASE_URL);
    console.log(`✅ Server ready at ${BASE_URL}\n`);

    if (!DEV_MODE && !useSnapshot) {
      console.log("--- Phase 1: Wizard → Firstuser → Auth Setup ---");
      // Run projects in strict sequence with `--no-deps` on dependent steps so
      // `wizard` runs exactly ONCE (previously `--project=auth-setup` without
      // `--no-deps` re-ran `wizard` a second time via Playwright's dependency chain).
      const phaseEnv = {
        ...process.env,
        PLAYWRIGHT_TEST_BASE_URL: BASE_URL,
        TEST_MODE: "true",
        ORIGIN: BASE_URL,
      } as Record<string, string>;

      const setupCode = await runCmd(
        "bun",
        ["x", "playwright", "test", "--project=wizard"],
        phaseEnv,
      );
      if (setupCode !== 0) {
        console.error("Setup phase failed");
        process.exit(1);
      }
      const firstUserCode = await runCmd(
        "bun",
        ["x", "playwright", "test", "--project=firstuser", "--no-deps"],
        phaseEnv,
      );
      if (firstUserCode !== 0) {
        console.error("Firstuser phase failed");
        process.exit(1);
      }
      const authCode = await runCmd(
        "bun",
        ["x", "playwright", "test", "--project=auth-setup", "--no-deps"],
        phaseEnv,
      );
      if (authCode !== 0) {
        console.error("Auth setup phase failed");
        process.exit(1);
      }
      if (!process.env.TEST_API_SECRET) {
        // Keep the shared secret file in sync so server-side getTestSecret()
        // and script-based runs agree with the value used for this run.
        const authDir = join(ROOT, "tests", "e2e", ".auth");
        mkdirSync(authDir, { recursive: true });
        writeFileSync(join(authDir, "test-secret.txt"), resolveTestSecret());
      }
      if (syncModesIntoPrivateTestConfig()) {
        // Reboot the preview server so bootstrap MULTI_TENANT / DEMO flags take effect before Phase 2.
        cleanupSync(server);
        await waitForPortFree(PORT);
        server = await startPreviewServer();
        await waitForServerOrExit(server, BASE_URL);
        console.log(
          `🔁 Restarted preview server with MULTI_TENANT=${process.env.MULTI_TENANT === "true"}, DEMO=${process.env.DEMO === "true"}`,
        );
      }
      saveAuthSnapshot();
      console.log("");
    }

    console.log("--- Phase 2: Chromium E2E Tests ---");
    const pwArgs = ["x", "playwright", "test"];
    // A caller that names a project (`test:e2e --project=mobile`) keeps control:
    // appending `--project=chromium` regardless made Playwright run the UNION of
    // both projects, so the mobile specs came with the entire chromium suite.
    const callerChoseProject = EXTRA_PW_ARGS.some(
      (arg) => arg === "--project" || arg.startsWith("--project="),
    );
    if (!DEV_MODE && !callerChoseProject) pwArgs.push("--project=chromium");
    pwArgs.push(...EXTRA_PW_ARGS);
    // CI shards run one worker: the SQLite E2E database is shared, so parallel
    // files race on resets/seeds and produce retried-pass flakes. Match CI
    // locally unless the caller chose a worker count explicitly.
    if (!DEV_MODE && !EXTRA_PW_ARGS.some((arg) => arg.startsWith("--workers"))) {
      pwArgs.push("--workers=1");
    }
    const exitCode = await runCmd("bun", pwArgs, {
      ...process.env,
      PLAYWRIGHT_TEST_BASE_URL: BASE_URL,
      TEST_MODE: "true",
      TEST_API_SECRET: resolveTestSecret(),
      SKIP_E2E_DEPS: DEV_MODE ? "" : "true",
      ORIGIN: BASE_URL,
    } as any);

    if (exitCode !== 0) {
      console.error("\nSome E2E tests failed.");
      process.exit(1);
    }
    suitePassed = true;
    console.log("\n✅ All E2E tests passed.");
  } finally {
    // Stop the preview server first: background jobs recreate the test DB
    // directory if cleanup runs while the process is still alive.
    cleanupSync(server);
    if (suitePassed) cleanHarnessArtifacts();
  }
}

main().catch((err) => {
  console.error("E2E runner crashed:", err);
  process.exit(1);
});
