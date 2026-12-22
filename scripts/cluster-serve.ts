/**
 * @file scripts/cluster-serve.ts
 * @description One-host multi-process server.
 *
 * The primary forks `SVELTY_CLUSTER_WORKERS` copies of the built server onto
 * one shared port and does not serve traffic itself. Each worker is its own
 * event loop. Sessions, the database, and Redis cache epochs are shared.
 * In-process pub/sub does not cross workers. Unset or `1` boots a single
 * process, the same as `bun index.cjs`.
 *
 * ### Features:
 * - Shared listening socket via `node:cluster`
 * - Restarts a worker that exits until the primary is stopped, with bounded
 *   exponential backoff so a crash-looping worker cannot fork-bomb the host
 * - Clamps `SVELTY_CLUSTER_WORKERS` to the host's available parallelism and a
 *   per-worker memory floor (`512 MB` each), warning when it clamps
 *
 * Run: `SVELTY_CLUSTER_WORKERS=4 bun run start:cluster`
 */

import cluster from "node:cluster";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getHardwareProfile } from "../src/utils/hardware-profile.ts";

const MIN_MEMORY_PER_WORKER_MB = 512;
const RESTART_BACKOFF_BASE_MS = 250;
const RESTART_BACKOFF_MAX_MS = 30_000;
const CRASH_WINDOW_MS = 10_000;

function serverEntry(): string {
  const built = path.resolve(process.cwd(), "build/index.js");
  if (existsSync(built)) return built;
  const root = path.resolve(process.cwd(), "index.cjs");
  if (existsSync(root)) return root;
  throw new Error("cluster-serve: build/index.js is missing. Run bun run build first.");
}

async function bootServer(): Promise<void> {
  const entry = serverEntry();
  const loaded: {
    startServer?: () => Promise<void> | void;
    default?: () => Promise<void> | void;
  } = await import(pathToFileURL(entry).href);
  if (typeof loaded.startServer === "function") {
    await loaded.startServer();
    return;
  }
  if (typeof loaded.default === "function") {
    await loaded.default();
  }
}

function workerCount(): number {
  const raw = Number(process.env.SVELTY_CLUSTER_WORKERS || "1");
  if (!Number.isInteger(raw) || raw < 1) return 1;
  if (raw === 1) return 1;
  const profile = getHardwareProfile();
  const cores = Math.max(1, profile.cores);
  const memoryMb = Math.floor(profile.effectiveMemoryBytes / (1024 * 1024));
  const memoryBound = Math.max(1, Math.floor(memoryMb / MIN_MEMORY_PER_WORKER_MB));
  const maxWorkers = Math.max(1, Math.min(cores, memoryBound));
  if (raw > maxWorkers) {
    console.warn(
      `[cluster] SVELTY_CLUSTER_WORKERS=${raw} exceeds this host's safe ceiling ${maxWorkers} ` +
        `(cores=${cores}, effectiveMemory=${memoryMb}MB, memTier=${profile.memTier}); clamping to ${maxWorkers}.`,
    );
    return maxWorkers;
  }
  return raw;
}

let shuttingDown = false;
let consecutiveCrashes = 0;
let lastCrashAt = 0;

function scheduleWorkerRestart(pid: number | string, signal: string | null, code: number | null) {
  const now = Date.now();
  consecutiveCrashes = now - lastCrashAt < CRASH_WINDOW_MS ? consecutiveCrashes + 1 : 1;
  lastCrashAt = now;
  const delayMs = Math.min(
    RESTART_BACKOFF_MAX_MS,
    RESTART_BACKOFF_BASE_MS * 2 ** (consecutiveCrashes - 1),
  );
  console.error(`[cluster] worker ${pid} exited (${signal || code}); restarting in ${delayMs}ms`);
  setTimeout(() => {
    if (!shuttingDown) cluster.fork();
  }, delayMs);
}

function stop(): void {
  shuttingDown = true;
  const workers = cluster.workers;
  if (workers) {
    for (const worker of Object.values(workers)) worker?.kill();
  }
  process.exit(0);
}

if (!cluster.isPrimary) {
  bootServer().catch((err: unknown) => {
    console.error("[cluster] worker boot failed:", err);
    process.exit(1);
  });
} else {
  const count = workerCount();
  if (count <= 1) {
    bootServer().catch((err: unknown) => {
      console.error("[cluster] boot failed:", err);
      process.exit(1);
    });
  } else {
    console.log(`[cluster] forking ${count} workers`);
    for (let i = 0; i < count; i++) cluster.fork();
    cluster.on("exit", (worker, code, signal) => {
      if (shuttingDown) return;
      const pid = worker.process.pid ?? "?";
      scheduleWorkerRestart(pid, signal, code);
    });
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
}
