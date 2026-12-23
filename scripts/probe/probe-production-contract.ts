#!/usr/bin/env bun
/**
 * @file scripts/probe/probe-production-contract.ts
 * @description
 * Production-contract probe: boots the built app in production-like mode against
 * an isolated temp sandbox and asserts the real HTTP contracts that the functional
 * CI lanes (which all run with TEST_MODE=true) never exercise.
 *
 * What it asserts:
 * - `/api/testing` is refused for an anonymous production client with the exact
 *   401 UNAUTHORIZED envelope (no TEST_MODE bypass; the handler stays bundled
 *   so an authenticated caller reaches its own 403 production gate)
 * - `/setup` no longer renders after setup completion (redirect chain to /login)
 * - `/api/setup` is refused with 403 SETUP_ALREADY_COMPLETE
 * - a protected API route still returns 401 UNAUTHORIZED
 * - the mutation rate limiter enforces `RATE_LIMIT_MAX_REQUESTS` at HTTP level:
 *   control request below the limit (401, x-ratelimit-*), then 429 with
 *   Retry-After + x-ratelimit-* headers and the exact JSON rate-limit envelope
 *
 * Isolation:
 * - Every server runs with cwd = an OS temp sandbox; sandbox-relative
 *   `config/private.test.ts` / `config/private.ts`, SQLite DB, media and sync
 *   directories never touch the repository config or live data.
 * - Phase 1 boots with TEST_MODE=true only to seed the sandbox DB via
 *   `/api/testing` `action=seed`; phase 2 boots on the same SQLite file with
 *   NODE_ENV=production and TEST_MODE / PLAYWRIGHT_TEST unset.
 *
 * Usage:
 *   bun run scripts/probe/probe-production-contract.ts --skip-build
 *   bun run scripts/probe/probe-production-contract.ts --port=4177 --skip-build
 *   bun run scripts/probe/probe-production-contract.ts            # rebuilds harness build first
 *
 * Features:
 * - Pure arg/env/config/render/observation helpers exported for unit tests
 * - CSPRNG-generated per-run secrets; no hardcoded credentials
 * - Harness-build marker check (COMPILE_ALL_ADAPTERS) before spawning
 * - Health polling with early-exit detection (no fixed sleeps)
 * - Process-tree teardown + sandbox cleanup on success, failure and signals
 */

import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const DEFAULT_PROBE_PORT = "4176";
export const DEFAULT_PROBE_DB_NAME = "sveltycms_probe_contract_test";
export const RATE_LIMIT_LIMIT = 5;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const LOGIN_PROBE_PATH = "/api/auth/login";
export const PROTECTED_PROBE_PATH = "/api/config";
export const TESTING_PROBE_PATH = "/api/testing";
export const SETUP_PAGE_PATH = "/setup";
export const SETUP_API_PATH = "/api/setup";
export const PROBE_HARNESS_MARKER = "[TestingHandler]";
export const PROBE_USER_AGENT = "SveltyCMS-Contract-Probe/1.0";

const PROBE_LOG_LIMIT = 12_000;
const READY_TIMEOUT_MS = 120_000;
const HTTP_TIMEOUT_MS = 30_000;

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

export interface ProbeArgs {
  skipBuild: boolean;
  help: boolean;
  port: string;
}

/** Parse CLI arguments. Unknown flags fail closed so typos cannot silently skip work. */
export function parseProbeArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ProbeArgs {
  let skipBuild = false;
  let help = false;
  let port: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--skip-build") {
      skipBuild = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--port") {
      const next = argv[index + 1];
      if (!next || next.startsWith("-")) throw new Error("--port requires a value");
      port = next;
      index++;
      continue;
    }
    if (arg.startsWith("--port=")) {
      const value = arg.slice("--port=".length);
      if (!value) throw new Error("--port requires a value");
      port = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  const resolved = port ?? (env.PROBE_PORT?.trim() || DEFAULT_PROBE_PORT);
  if (!/^\d+$/.test(resolved) || Number(resolved) < 1 || Number(resolved) > 65535) {
    throw new Error(`Invalid probe port: ${resolved}`);
  }

  return { skipBuild, help, port: resolved };
}

export interface ProbeSecrets {
  jwtSecretKey: string;
  encryptionKey: string;
  rateLimitSecret: string;
  previewSecret: string;
  testApiSecret: string;
  adminEmail: string;
  adminPassword: string;
  loginProbeEmail: string;
  loginProbePassword: string;
}

/** Per-run CSPRNG secrets — never hardcoded. */
export function createProbeSecrets(): ProbeSecrets {
  return {
    jwtSecretKey: `probe-jwt-${randomBytes(24).toString("hex")}`,
    encryptionKey: `probe-enc-${randomBytes(24).toString("hex")}`,
    rateLimitSecret: `probe-rl-${randomBytes(24).toString("hex")}`,
    previewSecret: `probe-preview-${randomBytes(24).toString("hex")}`,
    testApiSecret: `probe-test-${randomBytes(24).toString("hex")}`,
    adminEmail: "probe-admin@example.com",
    adminPassword: `Probe-${randomBytes(12).toString("base64url")}-Aa1!`,
    loginProbeEmail: "probe-login@example.com",
    loginProbePassword: randomBytes(12).toString("hex"),
  };
}

export interface ProbeConfigInput {
  dbName: string;
  dbHost: string;
  jwtSecretKey: string;
  encryptionKey: string;
  previewSecret: string;
  hostProd: string;
  passwordMinLength: number;
  testApiSecret?: string;
}

/**
 * Render the sandbox bootstrap config file. The seed config is written to
 * `config/private.test.ts`; the production config to `config/private.ts`.
 * Both live only inside the temp sandbox cwd — never in the repository.
 */
export function renderProbeConfig(input: ProbeConfigInput, mode: "seed" | "production"): string {
  const lines = [
    "/**",
    ` * @file config/private.${mode === "seed" ? "test.ts" : "ts"}`,
    ` * @description Generated by scripts/probe/probe-production-contract.ts (${mode} phase).`,
    " * Lives only inside the probe's OS temp sandbox; never written to the repository.",
    " */",
    "export const privateEnv = {",
    '  DB_TYPE: "sqlite",',
    `  DB_HOST: ${JSON.stringify(input.dbHost)},`,
    "  DB_PORT: undefined,",
    `  DB_NAME: ${JSON.stringify(input.dbName)},`,
    '  DB_USER: "",',
    '  DB_PASSWORD: "",',
    `  JWT_SECRET_KEY: ${JSON.stringify(input.jwtSecretKey)},`,
    `  ENCRYPTION_KEY: ${JSON.stringify(input.encryptionKey)},`,
    `  PREVIEW_SECRET: ${JSON.stringify(input.previewSecret)},`,
    `  PASSWORD_MIN_LENGTH: ${input.passwordMinLength},`,
    "  USE_REDIS: false,",
    "  MULTI_TENANT: false,",
    "  DEMO: false,",
    `  HOST_PROD: ${JSON.stringify(input.hostProd)},`,
  ];
  if (mode === "seed") {
    lines.push(`  TEST_API_SECRET: ${JSON.stringify(input.testApiSecret ?? "")},`);
  }
  lines.push("};", "export const privateConfig = privateEnv;", "export default privateEnv;", "");
  return lines.join("\n");
}

/** OS-level variables a spawned Node process may need (nothing app/test related). */
const OS_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
]);

/** Copy only OS essentials from the parent env so harness flags cannot leak into child servers. */
export function pickBaseEnv(parentEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (typeof value !== "string") continue;
    if (OS_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

export interface ProbeRuntimeInput {
  parentEnv: NodeJS.ProcessEnv;
  port: string;
  sandboxDir: string;
  dbName: string;
  secrets: ProbeSecrets;
}

function commonServerEnv(input: ProbeRuntimeInput): Record<string, string> {
  const baseUrl = `http://127.0.0.1:${input.port}`;
  return {
    ...pickBaseEnv(input.parentEnv),
    PORT: input.port,
    HOST: "127.0.0.1",
    ORIGIN: baseUrl,
    HOST_PROD: baseUrl,
    DB_TYPE: "sqlite",
    DB_HOST: "127.0.0.1",
    DB_NAME: input.dbName,
    DB_USER: "",
    DB_PASSWORD: "",
    JWT_SECRET_KEY: input.secrets.jwtSecretKey,
    ENCRYPTION_KEY: input.secrets.encryptionKey,
    PREVIEW_SECRET: input.secrets.previewSecret,
    PASSWORD_MIN_LENGTH: "8",
    USE_REDIS: "false",
    MULTI_TENANT: "false",
    DEMO: "false",
    MEDIA_FOLDER: join(input.sandboxDir, "media"),
    SVELTY_CONFIG_SYNC_DIR: join(input.sandboxDir, "config-sync"),
    SVELTY_BACKGROUND_MODE: "disabled",
    LOG_LEVEL: "error",
  };
}

/** Seed phase: isolated TEST_MODE server used only to create the admin/roles/settings. */
export function buildSeedServerEnv(input: ProbeRuntimeInput): Record<string, string> {
  return {
    ...commonServerEnv(input),
    NODE_ENV: "test",
    TEST_MODE: "true",
    TEST_API_SECRET: input.secrets.testApiSecret,
    RATE_LIMIT_MAX_REQUESTS: "1000000",
    RATE_LIMIT_WINDOW_MS: String(RATE_LIMIT_WINDOW_MS),
  };
}

/** Production phase: TEST_MODE / PLAYWRIGHT_TEST / harness flags are completely absent. */
export function buildProductionServerEnv(input: ProbeRuntimeInput): Record<string, string> {
  return {
    ...commonServerEnv(input),
    NODE_ENV: "production",
    RATE_LIMIT_SECRET: input.secrets.rateLimitSecret,
    RATE_LIMIT_MAX_REQUESTS: String(RATE_LIMIT_LIMIT),
    RATE_LIMIT_WINDOW_MS: String(RATE_LIMIT_WINDOW_MS),
    // Keep adaptive capacity deterministic: no pressure poll during the probe and
    // no host-load fallback (a busy CI runner must not shrink the bucket).
    RATE_PRESSURE_POLL_MS: "600000",
    RATE_PRESSURE_USE_LOADAVG: "0",
    RATE_PRESSURE_CPU_THRESHOLD: "0.99",
    RATE_PRESSURE_RAM_THRESHOLD: "0.99",
    RATE_HEAP_REJECT: "0.99",
  };
}

const FORBIDDEN_PRODUCTION_ENV_KEYS: readonly string[] = [
  "TEST_MODE",
  "VITE_TEST_MODE",
  "PLAYWRIGHT_TEST",
  "PLAYWRIGHT_TEST_BASE_URL",
  "COMPILE_ALL_ADAPTERS",
  "BENCHMARK",
  "BENCHMARK_PROFILE",
  "BENCHMARK_DEBUG",
  "BENCH_VERIFY_RAW",
  "SVELTY_BENCHMARK_SUITE",
  "SVELTY_PRECHECK",
  "VITEST",
  "BUN_TEST",
  "TEST_API_SECRET",
  "VITE_TEST_API_SECRET",
  "ALLOW_TEST_MODE_IN_PROD",
  "SKIP_GATEKEEPER",
  "STRICT_SETUP_CHECK",
];

/** Returns any env key/condition that would weaken production parity. */
export function findProductionEnvViolations(env: Record<string, string | undefined>): string[] {
  const violations: string[] = [];
  if (env.NODE_ENV !== "production") violations.push("NODE_ENV must be production");
  for (const key of FORBIDDEN_PRODUCTION_ENV_KEYS) {
    if (env[key] !== undefined) violations.push(`${key} must not be set`);
  }
  return violations;
}

export interface ProbeHttpObservation {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
}

export function normalizeProbeResponse(res: Response, text: string): ProbeHttpObservation {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // catch-allow: non-JSON bodies (redirects/pages) are reported via status + text
    }
  }
  return { status: res.status, headers, text, json };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pushEquality(problems: string[], label: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    problems.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectJsonObject(
  problems: string[],
  label: string,
  json: unknown,
): Record<string, unknown> {
  if (!isRecord(json)) {
    problems.push(`${label}: expected a JSON object body`);
    return {};
  }
  return json;
}

function expectSortedKeys(
  problems: string[],
  label: string,
  body: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(body).sort();
  const wanted = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    problems.push(
      `${label}: expected keys ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function expectJsonContentType(
  problems: string[],
  label: string,
  headers: Record<string, string>,
): void {
  const contentType = (headers["content-type"] ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    problems.push(
      `${label}: expected application/json content-type, got ${JSON.stringify(contentType)}`,
    );
  }
}

/**
 * `/api/testing` production refusal: without test mode the traversal's terminal
 * bypass is off and the ephemeral-test bypass is disabled in production, so the
 * fail-closed dispatcher auth gate rejects the anonymous request with 401 before
 * the handler's own production gate (`TESTING_DISABLED_PRODUCTION`, 403) is
 * reached. Pin the exact runtime response observed on this path.
 */
export function evaluateTestingRefusal(obs: ProbeHttpObservation): string[] {
  const problems: string[] = [];
  pushEquality(problems, "status", obs.status, 401);
  expectJsonContentType(problems, "content-type", obs.headers);
  const body = expectJsonObject(problems, "body", obs.json);
  expectSortedKeys(problems, "body", body, ["success", "message", "code"]);
  pushEquality(problems, "body.success", body.success, false);
  pushEquality(problems, "body.code", body.code, "UNAUTHORIZED");
  pushEquality(problems, "body.message", body.message, "Authentication required");
  return problems;
}

/** `/api/setup` after completion must be refused by the system-state gate. */
export function evaluateSetupRefusal(obs: ProbeHttpObservation): string[] {
  const problems: string[] = [];
  pushEquality(problems, "status", obs.status, 403);
  expectJsonContentType(problems, "content-type", obs.headers);
  const body = expectJsonObject(problems, "body", obs.json);
  expectSortedKeys(problems, "body", body, ["success", "message", "code"]);
  pushEquality(problems, "body.success", body.success, false);
  pushEquality(problems, "body.code", body.code, "SETUP_ALREADY_COMPLETE");
  pushEquality(problems, "body.message", body.message, "Setup already complete");
  return problems;
}

/** Unauthenticated protected API route must return the static 401 envelope. */
export function evaluateProtectedApiUnauthorized(obs: ProbeHttpObservation): string[] {
  const problems: string[] = [];
  pushEquality(problems, "status", obs.status, 401);
  expectJsonContentType(problems, "content-type", obs.headers);
  const body = expectJsonObject(problems, "body", obs.json);
  expectSortedKeys(problems, "body", body, ["success", "message", "code"]);
  pushEquality(problems, "body.success", body.success, false);
  pushEquality(problems, "body.code", body.code, "UNAUTHORIZED");
  pushEquality(problems, "body.message", body.message, "Unauthorized");
  return problems;
}

/** Exact redirect assertion (302 + Location + empty body). */
export function evaluateRedirect(
  obs: ProbeHttpObservation,
  expectedLocation: string,
  expectedStatus = 302,
): string[] {
  const problems: string[] = [];
  pushEquality(problems, "status", obs.status, expectedStatus);
  pushEquality(problems, "location", obs.headers["location"], expectedLocation);
  if (obs.text.trim().length > 0) {
    problems.push(`redirect body must be empty, got ${JSON.stringify(obs.text.slice(0, 120))}`);
  }
  return problems;
}

/** First mutation below the rate limit: expected 401 + x-ratelimit-* telemetry. */
export function evaluateRateLimitControl(
  obs: ProbeHttpObservation,
  limit: number = RATE_LIMIT_LIMIT,
): string[] {
  const problems: string[] = [];
  pushEquality(problems, "status", obs.status, 401);
  if (obs.status === 429) problems.push("control request must not be rate-limited");
  expectJsonContentType(problems, "content-type", obs.headers);
  pushEquality(problems, "x-ratelimit-limit", obs.headers["x-ratelimit-limit"], String(limit));
  const remaining = obs.headers["x-ratelimit-remaining"];
  if (!remaining || !/^\d+$/.test(remaining) || Number(remaining) > limit) {
    problems.push(
      `x-ratelimit-remaining: expected integer in 0..${limit}, got ${JSON.stringify(remaining)}`,
    );
  }
  const reset = obs.headers["x-ratelimit-reset"];
  if (!reset || !/^\d+$/.test(reset)) {
    problems.push(`x-ratelimit-reset: expected numeric, got ${JSON.stringify(reset)}`);
  }
  pushEquality(problems, "x-ratelimit-lane", obs.headers["x-ratelimit-lane"], "default");
  const body = expectJsonObject(problems, "body", obs.json);
  pushEquality(problems, "body.success", body.success, false);
  return problems;
}

/** Exceeded mutation limit: exact 429 status, headers and JSON envelope. */
export function evaluateRateLimitRejection(
  obs: ProbeHttpObservation,
  limit: number = RATE_LIMIT_LIMIT,
): string[] {
  const problems: string[] = [];
  pushEquality(problems, "status", obs.status, 429);
  const retryAfter = obs.headers["retry-after"];
  if (!retryAfter || !/^[1-9]\d*$/.test(retryAfter)) {
    problems.push(`Retry-After: expected positive integer, got ${JSON.stringify(retryAfter)}`);
  }
  pushEquality(problems, "x-ratelimit-limit", obs.headers["x-ratelimit-limit"], String(limit));
  pushEquality(problems, "x-ratelimit-remaining", obs.headers["x-ratelimit-remaining"], "0");
  pushEquality(problems, "x-ratelimit-reset", obs.headers["x-ratelimit-reset"], retryAfter);
  pushEquality(problems, "x-ratelimit-lane", obs.headers["x-ratelimit-lane"], "default");
  expectJsonContentType(problems, "content-type", obs.headers);

  const body = expectJsonObject(problems, "body", obs.json);
  expectSortedKeys(problems, "body", body, [
    "success",
    "error",
    "code",
    "retryAfter",
    "lane",
    "scope",
  ]);
  pushEquality(problems, "body.success", body.success, false);
  pushEquality(problems, "body.error", body.error, "Too Many Requests");
  pushEquality(problems, "body.code", body.code, "RATE_LIMITED");
  pushEquality(problems, "body.lane", body.lane, "default");
  pushEquality(problems, "body.scope", body.scope, "ip");
  const retryNumber = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : NaN;
  if (body.retryAfter !== retryNumber) {
    problems.push(
      `body.retryAfter: expected ${String(retryNumber)} (matches Retry-After), got ${JSON.stringify(body.retryAfter)}`,
    );
  }
  return problems;
}

/** Create the sandbox directory layout (config, test DB dir, empty collections, media, sync). */
export function createSandboxDirs(sandboxDir: string): void {
  const dirs = [
    "config/test-database",
    "config/test-collections",
    "config/collections",
    ".compiledCollections",
    ".compiledCollections/test-collections",
    "media",
    "config-sync",
  ];
  for (const relative of dirs) {
    mkdirSync(join(sandboxDir, relative), { recursive: true });
  }
}

/** True when build/ contains the kept /api/testing handler (COMPILE_ALL_ADAPTERS build). */
export function buildHasTestingHarness(root: string): boolean {
  const stack = [join(root, "build", "server")];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      let stats;
      try {
        stats = statSync(full);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        stack.push(full);
      } else if (stats.isFile() && name.endsWith(".js")) {
        try {
          if (readFileSync(full, "utf8").includes(PROBE_HARNESS_MARKER)) return true;
        } catch {
          // catch-allow: unreadable chunk is skipped; marker scan continues
        }
      }
    }
  }
  return false;
}

// ─── Runtime helpers ─────────────────────────────────────────────────────────

interface ServerHandle {
  child: ChildProcess;
  logs: () => string;
  stop: () => Promise<void>;
}

function baseUrlFor(port: string): string {
  return `http://127.0.0.1:${port}`;
}

function runHarnessBuild(root: string): void {
  console.log("  Building harness artifact (COMPILE_ALL_ADAPTERS=true)...");
  const result = spawnSync("bun", ["run", "build"], {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      COMPILE_ALL_ADAPTERS: "true",
      BUILD_SOURCEMAP: process.env.BUILD_SOURCEMAP ?? "false",
    },
  });
  if (result.status !== 0) {
    throw new Error(`Harness build failed with exit code ${result.status ?? 1}`);
  }
}

function ensureHarnessBuild(root: string, skipBuild: boolean): void {
  const entry = join(root, "build", "index.js");
  if (!skipBuild) {
    runHarnessBuild(root);
  } else if (!existsSync(entry)) {
    throw new Error(
      "build/index.js missing. Run `COMPILE_ALL_ADAPTERS=true bun run build` or drop --skip-build.",
    );
  }
  if (!existsSync(entry)) throw new Error("Missing build/index.js after build");
  if (!buildHasTestingHarness(root)) {
    throw new Error(
      "build/ is a deploy-stripped artifact (no testing handler marker). " +
        "Rebuild with COMPILE_ALL_ADAPTERS=true bun run build: the probe asserts the " +
        "production-mode refusal of the kept /api/testing route (401 without test bypass, not 404).",
    );
  }
}

function isPortListening(port: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: Number(port) });
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function ensurePortFree(port: string): Promise<void> {
  if (await isPortListening(port)) {
    throw new Error(`Port ${port} is already in use. Stop the listener or pass --port <port>.`);
  }
}

async function waitForPortClosed(port: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!(await isPortListening(port))) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for port ${port} to close after stopping the seed server`);
}

function killProcessTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  try {
    if (process.platform === "win32") {
      // Graceful first so SQLite WAL/shm settle; /F fallback below covers hung trees.
      execFileSync("taskkill", ["/pid", String(pid), "/T"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // catch-allow: process may already have exited between the check and the signal
  }
  return Promise.race([exited, delay(3000)]).then(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (process.platform === "win32") {
          execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // catch-allow: force-kill on an already-exited process is a no-op
      }
    }
  });
}

function startServer(entry: string, sandboxDir: string, env: Record<string, string>): ServerHandle {
  const nodeBin = process.env.PROBE_NODE_BIN || "node";
  const child = spawn(nodeBin, [entry], {
    cwd: sandboxDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
  let logBuffer = "";
  const append = (chunk: Buffer) => {
    logBuffer = `${logBuffer}${chunk.toString("utf8")}`.slice(-PROBE_LOG_LIMIT);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  child.on("error", (err) => {
    logBuffer = `${logBuffer}[spawn error] ${err.message}\n`.slice(-PROBE_LOG_LIMIT);
  });
  return {
    child,
    logs: () => logBuffer,
    stop: () => killProcessTree(child),
  };
}

async function waitForReady(base: string, server: ServerHandle): Promise<void> {
  const started = Date.now();
  let lastObservation = "no response";
  while (Date.now() - started < READY_TIMEOUT_MS) {
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error(`Server exited before becoming ready.\n${server.logs()}`);
    }
    try {
      const res = await fetch(`${base}/api/system/health`, {
        signal: AbortSignal.timeout(3000),
      });
      const text = await res.text();
      lastObservation = `${res.status} ${text.slice(0, 200)}`;
      if (res.ok) {
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          // catch-allow: non-JSON health body falls through to retry
        }
        if (isRecord(json) && json.ready === true) {
          console.log(`  Server ready at ${base} (${base}/api/system/health ready=true)`);
          return;
        }
      }
    } catch (error) {
      lastObservation = error instanceof Error ? error.message : String(error);
    }
    await delay(500);
  }
  throw new Error(
    `Timed out waiting for ${base}/api/system/health ready=true (last: ${lastObservation}).\n${server.logs()}`,
  );
}

async function seedDatabase(base: string, secrets: ProbeSecrets): Promise<void> {
  let lastError = "";
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(`${base}/api/testing`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-mode": "true",
          "x-test-secret": secrets.testApiSecret,
          origin: base,
          "user-agent": PROBE_USER_AGENT,
        },
        body: JSON.stringify({
          action: "seed",
          email: secrets.adminEmail,
          password: secrets.adminPassword,
          username: "probeadmin",
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const text = await res.text();
      if (res.ok) {
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          // catch-allow: handled as a failure below
        }
        if (isRecord(json) && json.success === true) {
          console.log("  Seeded admin, roles, settings and theme via /api/testing action=seed");
          return;
        }
        throw new Error(`seed returned ${res.status} without success=true: ${text.slice(0, 400)}`);
      }
      lastError = `HTTP ${res.status}: ${text.slice(0, 400)}`;
      if (res.status === 503 && attempt < 5) {
        await delay(1000);
        continue;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt < 5) {
        await delay(1000);
        continue;
      }
    }
    break;
  }
  throw new Error(`Failed to seed sandbox database via /api/testing: ${lastError}`);
}

async function requestObservation(
  url: string,
  init: RequestInit = {},
): Promise<ProbeHttpObservation> {
  const res = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    ...init,
  });
  const text = await res.text();
  return normalizeProbeResponse(res, text);
}

async function assertContract(
  label: string,
  problems: string[],
  obs: ProbeHttpObservation,
): Promise<void> {
  if (problems.length > 0) {
    throw new Error(
      `${label} contract failed:\n  - ${problems.join("\n  - ")}\n` +
        `  observed: status=${obs.status} headers=${JSON.stringify(obs.headers)} body=${obs.text.slice(0, 500)}`,
    );
  }
  console.log(`  ✓ ${label}`);
}

async function postLoginProbe(base: string, secrets: ProbeSecrets): Promise<ProbeHttpObservation> {
  return requestObservation(`${base}${LOGIN_PROBE_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: base,
      "user-agent": PROBE_USER_AGENT,
    },
    body: JSON.stringify({
      email: secrets.loginProbeEmail,
      password: secrets.loginProbePassword,
    }),
  });
}

async function runProductionAssertions(base: string, secrets: ProbeSecrets): Promise<void> {
  const headers = { "user-agent": PROBE_USER_AGENT };

  const protectedObs = await requestObservation(`${base}${PROTECTED_PROBE_PATH}`, { headers });
  await assertContract(
    `protected API GET ${PROTECTED_PROBE_PATH} returns 401 UNAUTHORIZED`,
    evaluateProtectedApiUnauthorized(protectedObs),
    protectedObs,
  );

  const testingObs = await requestObservation(`${base}${TESTING_PROBE_PATH}`, { headers });
  await assertContract(
    `GET ${TESTING_PROBE_PATH} refused in production (401, no test bypass)`,
    evaluateTestingRefusal(testingObs),
    testingObs,
  );

  // Production READY: the turbo setup gate intercepts non-mutation /api/setup
  // requests with the same 302 -> / as /setup; the mutation completion path is
  // explicitly let through to the system-state gate, which must refuse with 403.
  const setupApiGet = await requestObservation(`${base}${SETUP_API_PATH}`, { headers });
  await assertContract(
    `GET ${SETUP_API_PATH} redirects to / (production setup gate)`,
    evaluateRedirect(setupApiGet, "/"),
    setupApiGet,
  );

  const setupApiPost = await requestObservation(`${base}${SETUP_API_PATH}/completeSetup`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      origin: base,
    },
    body: JSON.stringify({}),
  });
  await assertContract(
    `POST ${SETUP_API_PATH}/completeSetup refused after setup completion`,
    evaluateSetupRefusal(setupApiPost),
    setupApiPost,
  );

  // Production READY: handleTurboPipeline sends /setup -> / (production-only gate),
  // and the unauthenticated / request falls through handleAuthorization to /login
  // (SITE_STARTER_ENABLED defaults to false). Pin both hops exactly.
  const setupPageObs = await requestObservation(`${base}${SETUP_PAGE_PATH}`, { headers });
  await assertContract(
    `GET ${SETUP_PAGE_PATH} redirects to / (production setup gate)`,
    evaluateRedirect(setupPageObs, "/"),
    setupPageObs,
  );

  const rootObs = await requestObservation(`${base}/`, { headers });
  await assertContract(
    "GET / redirects to /login when unauthenticated",
    evaluateRedirect(rootObs, "/login"),
    rootObs,
  );

  const controlObs = await postLoginProbe(base, secrets);
  await assertContract(
    `rate-limit control: first POST ${LOGIN_PROBE_PATH} is below the limit`,
    evaluateRateLimitControl(controlObs),
    controlObs,
  );

  let rejectionObs: ProbeHttpObservation | null = null;
  const maxAttempts = RATE_LIMIT_LIMIT + 2;
  for (let attempt = 2; attempt <= maxAttempts; attempt++) {
    const obs = await postLoginProbe(base, secrets);
    if (obs.status === 429) {
      rejectionObs = obs;
      break;
    }
    const controlProblems = evaluateRateLimitControl(obs);
    if (controlProblems.length > 0) {
      await assertContract(
        `rate-limit attempt ${attempt}: expected non-429 401 control or 429`,
        controlProblems,
        obs,
      );
    }
  }

  if (!rejectionObs) {
    throw new Error(
      `Rate limiter never returned 429 within ${maxAttempts - 1} requests at limit ${RATE_LIMIT_LIMIT}`,
    );
  }

  await assertContract(
    `rate-limit rejection: POST ${LOGIN_PROBE_PATH} returns 429 RATE_LIMITED`,
    evaluateRateLimitRejection(rejectionObs),
    rejectionObs,
  );
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/probe/probe-production-contract.ts [options]

Options:
  --skip-build     Reuse the existing COMPILE_ALL_ADAPTERS harness build/ (required in CI)
  --port <port>    Probe port (default: PROBE_PORT env or ${DEFAULT_PROBE_PORT})
  --help, -h       Show this help

The probe writes only to an OS temp sandbox (cwd for both server phases) and removes it on exit.
`);
}

async function main(): Promise<void> {
  const args = parseProbeArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const root = process.cwd();
  ensureHarnessBuild(root, args.skipBuild);

  const port = args.port;
  const base = baseUrlFor(port);
  await ensurePortFree(port);

  const secrets = createProbeSecrets();
  const sandboxDir = mkdtempSync(join(tmpdir(), "sveltycms-prod-contract-"));
  createSandboxDirs(sandboxDir);

  const configInput: ProbeConfigInput = {
    dbName: DEFAULT_PROBE_DB_NAME,
    dbHost: "127.0.0.1",
    jwtSecretKey: secrets.jwtSecretKey,
    encryptionKey: secrets.encryptionKey,
    previewSecret: secrets.previewSecret,
    hostProd: base,
    passwordMinLength: 8,
    testApiSecret: secrets.testApiSecret,
  };
  writeFileSync(
    join(sandboxDir, "config", "private.test.ts"),
    renderProbeConfig(configInput, "seed"),
    "utf8",
  );

  const runtimeInput: ProbeRuntimeInput = {
    parentEnv: process.env,
    port,
    sandboxDir,
    dbName: DEFAULT_PROBE_DB_NAME,
    secrets,
  };
  const seedEnv = buildSeedServerEnv(runtimeInput);
  const productionEnv = buildProductionServerEnv(runtimeInput);
  const envViolations = findProductionEnvViolations(productionEnv);
  if (envViolations.length > 0) {
    throw new Error(`Refusing to boot production phase: ${envViolations.join("; ")}`);
  }

  const entry = join(root, "build", "index.js");
  let activeServer: ServerHandle | null = null;
  let cleaningUp = false;

  const cleanup = async () => {
    if (cleaningUp) return;
    cleaningUp = true;
    if (activeServer) {
      await activeServer.stop();
      activeServer = null;
    }
    try {
      rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      console.warn(
        `⚠️ Failed to remove probe sandbox ${sandboxDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let exitCode = 1;
  try {
    console.log("\n🔒 Production Contract Probe (TEST_MODE off, low rate limits)\n");
    console.log(`  Sandbox: ${sandboxDir}`);
    console.log("  Phase 1/2: seeding isolated SQLite database (TEST_MODE=true)...");
    activeServer = startServer(entry, sandboxDir, seedEnv);
    await waitForReady(base, activeServer);
    await seedDatabase(base, secrets);
    await activeServer.stop();
    activeServer = null;
    await waitForPortClosed(port);

    // Write the live production config only after the test-mode seed phase has
    // finished: the test-DB safety guard rejects a test DB_NAME matching the
    // live config, and the sandbox intentionally shares one SQLite file across
    // both phases.
    writeFileSync(
      join(sandboxDir, "config", "private.ts"),
      renderProbeConfig(configInput, "production"),
      "utf8",
    );

    console.log("  Phase 2/2: starting production-mode server (TEST_MODE unset)...");
    activeServer = startServer(entry, sandboxDir, productionEnv);
    await waitForReady(base, activeServer);
    await runProductionAssertions(base, secrets);
    console.log("\n✅ Production contract probe passed\n");
    exitCode = 0;
  } catch (error) {
    console.error(
      "\n❌ Production contract probe failed:",
      error instanceof Error ? error.message : error,
    );
    if (activeServer) {
      const logs = activeServer.logs().trim();
      if (logs) console.error(`\n--- server logs (tail) ---\n${logs}`);
    }
  } finally {
    await cleanup();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  process.exit(exitCode);
}

if (import.meta.main) {
  void main().catch((error) => {
    console.error("Fatal:", error);
    process.exit(1);
  });
}
