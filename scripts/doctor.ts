#!/usr/bin/env bun
/**
 * @file scripts/doctor.ts
 * @description
 * One-command environment doctor for local development and upgrades. It
 * replaces the manual checklist in `docs/troubleshooting.mdx`: ports, setup
 * state, caches, build artifacts and the lockfile are detected, and the two
 * safe repairs (a stale Vite cache) run only with `--fix`.
 *
 * The doctor never touches secrets, never deletes `config/`, never kills a
 * process, and never mutates the database. Those actions are environmental
 * (someone else's port, an external database, a host-level Docker config) and
 * are reported with the exact command to run instead.
 *
 * Usage:
 *   bun run doctor            # diagnose
 *   bun run doctor --fix      # diagnose + remove a stale node_modules/.vite
 *   bun run doctor --json     # machine-readable report
 *
 * Features:
 * - Runtime, version, setup, cache, build and lockfile checks
 * - Port ownership detection (5173 / 4173 / 3000) with the OS-specific command
 * - Safe `--fix`: stale Vite cache only
 * - Exit code 1 when any check fails (CI / scripts can gate on it)
 */

import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { release } from "node:os";
import { join } from "node:path";

export type CheckStatus = "pass" | "warn" | "fail";

export interface CheckResult {
  readonly id: string;
  readonly label: string;
  readonly status: CheckStatus;
  readonly detail?: string;
  /** Exact command a human can run when the doctor cannot fix it. */
  readonly action?: string;
}

const DEV_PORTS = [5173, 4173, 3000] as const;
const ROOT = process.cwd();
const VITE_CACHE = join(ROOT, "node_modules", ".vite");

/** Count failures/warnings; pure so it is unit-testable without touching the OS. */
export function summarizeChecks(results: readonly CheckResult[]): {
  failed: number;
  warned: number;
} {
  let failed = 0;
  let warned = 0;
  for (const result of results) {
    if (result.status === "fail") failed += 1;
    else if (result.status === "warn") warned += 1;
  }
  return { failed, warned };
}

/** True when something is already listening on the loopback port. */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const finish = (inUse: boolean) => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function readManifestVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const version = (parsed as Record<string, unknown>).version;
      if (typeof version === "string") return version;
    }
  } catch {
    // catch-allow: a missing/unreadable manifest is reported by the caller
  }
  return "unknown";
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

async function runChecks(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const bunVersion = typeof Bun !== "undefined" ? Bun.version : "not running under Bun";
  const nodeVersion = process.versions.node ?? "unknown";

  results.push({
    id: "runtime",
    label: "Runtime",
    status: typeof Bun === "undefined" ? "fail" : "pass",
    detail: `Bun ${bunVersion} · Node ${nodeVersion} · ${release()}`,
    ...(typeof Bun === "undefined" ? { action: "Install Bun: https://bun.sh" } : {}),
  });

  results.push({
    id: "version",
    label: "Manifest version",
    status: readManifestVersion() === "unknown" ? "fail" : "pass",
    detail: `package.json v${readManifestVersion()}`,
  });

  const privateConfig = join(ROOT, "config", "private.ts");
  const hasPrivateConfig = existsSync(privateConfig);
  const emptyPrivateConfig = hasPrivateConfig && fileSize(privateConfig) === 0;
  results.push({
    id: "setup",
    label: "Setup state",
    status: emptyPrivateConfig ? "fail" : hasPrivateConfig ? "pass" : "warn",
    detail: !hasPrivateConfig
      ? "config/private.ts is absent — run the setup wizard"
      : emptyPrivateConfig
        ? "config/private.ts is empty"
        : "config/private.ts present",
    ...(hasPrivateConfig && !emptyPrivateConfig
      ? {}
      : { action: "Open /setup and complete the wizard (never hand-create the file)" }),
  });

  results.push({
    id: "collections",
    label: "Collections directory",
    status: existsSync(join(ROOT, "config", "collections")) ? "pass" : "warn",
    detail: existsSync(join(ROOT, "config", "collections"))
      ? "config/collections present"
      : "config/collections missing",
    action: "Create it: mkdir -p config/collections",
  });

  const viteCache = existsSync(VITE_CACHE);
  results.push({
    id: "vite-cache",
    label: "Vite cache",
    status: viteCache ? "warn" : "pass",
    detail: viteCache
      ? "node_modules/.vite exists (safe to clear after a dependency change)"
      : "absent",
    ...(viteCache ? { action: "bun run doctor --fix" } : {}),
  });

  results.push({
    id: "build",
    label: "Build artifacts",
    status: existsSync(join(ROOT, "build")) ? "pass" : "warn",
    detail: existsSync(join(ROOT, "build"))
      ? "build/ present"
      : "build/ absent (run bun run build)",
  });

  results.push({
    id: "lockfile",
    label: "Lockfile",
    status: existsSync(join(ROOT, "bun.lock")) ? "pass" : "fail",
    detail: existsSync(join(ROOT, "bun.lock")) ? "bun.lock present" : "bun.lock missing",
    action: "bun install",
  });

  const portChecks = await Promise.all(
    DEV_PORTS.map(async (port) => ({ port, inUse: await portInUse(port) })),
  );
  for (const { port, inUse } of portChecks) {
    if (!inUse) continue;
    results.push({
      id: `port-${port}`,
      label: `Port ${port}`,
      status: "warn",
      detail: `already in use by another process`,
      action:
        process.platform === "win32"
          ? `netstat -ano | findstr :${port}  then  taskkill /PID <PID> /F`
          : `lsof -i :${port}  then  kill -9 <PID>`,
    });
  }

  return results;
}

function printReport(results: readonly CheckResult[]): void {
  for (const result of results) {
    const icon = result.status === "pass" ? "✅" : result.status === "warn" ? "⚠️ " : "❌";
    console.log(`${icon} ${result.label}${result.detail ? ` — ${result.detail}` : ""}`);
    if (result.action && result.status !== "pass") console.log(`     → ${result.action}`);
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const json = args.has("--json");
  const fix = args.has("--fix");

  const results = await runChecks();
  const { failed, warned } = summarizeChecks(results);

  if (fix && existsSync(VITE_CACHE)) {
    rmSync(VITE_CACHE, { recursive: true, force: true });
    if (!json) console.log("🔧 Removed node_modules/.vite — restart the dev server.");
  }

  if (json) {
    console.log(JSON.stringify({ results, failed, warned }, null, 2));
  } else {
    printReport(results);
    console.log(
      failed > 0
        ? `\n❌ ${failed} failure(s), ${warned} warning(s).`
        : `\n✅ No failures${warned > 0 ? `, ${warned} warning(s)` : ""}.`,
    );
  }

  if (failed > 0) process.exitCode = 1;
}

if (import.meta.main) {
  void main();
}
