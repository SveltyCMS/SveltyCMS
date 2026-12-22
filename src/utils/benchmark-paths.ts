/**
 * @file src/utils/benchmark-paths.ts
 * @description Canonical filesystem boundaries for benchmark/test fixtures.
 *
 * ### Architecture (audit 2026-07):
 * All path constants now delegate to `path-resolver.ts` — single source of truth.
 * This file exists for backward compatibility with 10+ existing consumers.
 *
 * ### User live data (never touched by benchmarks)
 * - `config/collections/*.ts`
 * - `.compiledCollections/*.js`
 *
 * ### Benchmark/test fixtures
 * - `config/test-collections/`
 * - `.compiledCollections/test-collections/`
 */

import fs from "node:fs/promises";
import path from "node:path";
import { paths } from "./path-resolver.ts";

// ─── Backward-compatible re-exports from path-resolver ────────────────

export const USER_COLLECTIONS_DIR = paths.collections;
export const BENCHMARK_COLLECTIONS_DIR = paths.benchmark.collections;
export const USER_COMPILED_DIR = paths.compiledCollections;
export const BENCHMARK_COMPILED_DIR = paths.benchmark.compiled;

export interface BenchmarkWorkspace {
  name: string;
  source: string;
  compiled: string;
}

/** Optional sandbox roots for tests/fixtures; omission keeps the production paths. */
export interface BenchmarkWorkspaceRoots {
  compiledRoot?: string;
  collectionsRoot?: string;
}

function resolveWorkspaceRoots(options: BenchmarkWorkspaceRoots = {}): {
  compiledRoot: string;
  collectionsRoot: string;
} {
  return {
    compiledRoot: options.compiledRoot ?? BENCHMARK_COMPILED_DIR,
    collectionsRoot: options.collectionsRoot ?? BENCHMARK_COLLECTIONS_DIR,
  };
}

/** 🛡️ Sanitizes workspace name to prevent path traversal via `../` */
export function getBenchmarkWorkspace(
  name: string,
  options: BenchmarkWorkspaceRoots = {},
): BenchmarkWorkspace {
  const safe = path
    .basename(name)
    .replace(/[^a-z0-9_-]/gi, "_")
    .toLowerCase();
  const { compiledRoot, collectionsRoot } = resolveWorkspaceRoots(options);
  return {
    name: safe,
    source: path.join(collectionsRoot, safe),
    compiled: path.join(compiledRoot, safe),
  };
}

export function isUnderBenchmarkPath(filePath: string): boolean {
  return (
    paths.isSafe(BENCHMARK_COMPILED_DIR, filePath) ||
    paths.isSafe(BENCHMARK_COLLECTIONS_DIR, filePath)
  );
}

export function isBenchmarkRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  return normalized === "test-collections" || normalized.startsWith("test-collections/");
}

export async function prepareBenchmarkCompiledWorkspace(
  name: string,
  options: BenchmarkWorkspaceRoots = {},
): Promise<BenchmarkWorkspace> {
  const ws = getBenchmarkWorkspace(name, options);
  await fs.mkdir(path.dirname(ws.compiled), { recursive: true });
  await fs.rm(ws.compiled, { recursive: true, force: true }).catch(() => {});
  await fs.mkdir(ws.compiled, { recursive: true });
  return ws;
}

export async function cleanupBenchmarkCompiledWorkspace(
  name: string,
  options: BenchmarkWorkspaceRoots = {},
): Promise<void> {
  const ws = getBenchmarkWorkspace(name, options);
  const { compiledRoot } = resolveWorkspaceRoots(options);
  if (paths.isSafe(compiledRoot, ws.compiled)) {
    await fs.rm(ws.compiled, { recursive: true, force: true }).catch(() => {});
  }
}

export async function cleanupAllBenchmarkWorkspaces(
  options: BenchmarkWorkspaceRoots = {},
): Promise<number> {
  const { compiledRoot, collectionsRoot } = resolveWorkspaceRoots(options);
  let removed = 0;
  // Windows holds transient locks on files a concurrent worker (or a lingering
  // server/probe process) is still touching: `fs.rm` then throws
  // EBUSY/EPERM/ENOTEMPTY. Purge is best-effort cleanup, so retry briefly
  // before giving up — otherwise a shared benchmark tree is left behind.
  const TRANSIENT_RM_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);
  async function safeRemove(target: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rm(target, { recursive: true, force: true });
        removed++;
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? "";
        if (attempt >= 4 || !TRANSIENT_RM_CODES.has(code)) return;
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  }
  if (paths.isSafe(compiledRoot, compiledRoot) || compiledRoot.includes("test")) {
    try {
      const entries = await fs.readdir(compiledRoot);
      for (const entry of entries) {
        if (entry.startsWith(".loader-test-")) continue;
        await safeRemove(path.join(compiledRoot, entry));
      }
    } catch {
      await fs.mkdir(compiledRoot, { recursive: true }).catch(() => {});
    }
  }
  if (paths.isSafe(collectionsRoot, collectionsRoot) || collectionsRoot.includes("test")) {
    await safeRemove(collectionsRoot);
    await fs.mkdir(collectionsRoot, { recursive: true }).catch(() => {});
  }
  return removed;
}
