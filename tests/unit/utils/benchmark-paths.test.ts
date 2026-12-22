/**
 * @file tests/unit/utils/benchmark-paths.test.ts
 * @description Benchmark path isolation contract tests.
 *
 * Exercises the root-override seam with temporary sandbox roots only — never
 * writes into the live `.compiledCollections` tree.
 *
 * Features:
 * - Default workspace resolution stays under `test-collections/`
 * - Relative/absolute benchmark path detection
 * - Prepare/cleanup touches only the workspace, never a sibling user marker
 * - cleanupAllBenchmarkWorkspaces removes benchmark trees only
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BENCHMARK_COMPILED_DIR,
  cleanupAllBenchmarkWorkspaces,
  cleanupBenchmarkCompiledWorkspace,
  getBenchmarkWorkspace,
  isBenchmarkRelativePath,
  isUnderBenchmarkPath,
  prepareBenchmarkCompiledWorkspace,
  USER_COMPILED_DIR,
} from "@utils/benchmark-paths";

async function makeSandbox() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sveltycms-benchmark-paths-"));
  const compiledRoot = path.join(root, ".compiledCollections", "test-collections");
  const collectionsRoot = path.join(root, "config", "test-collections");
  const userMarker = path.join(root, ".compiledCollections", "user_live_marker.js");
  await fs.mkdir(compiledRoot, { recursive: true });
  await fs.writeFile(userMarker, "export default {};", "utf-8");
  return { root, compiledRoot, collectionsRoot, userMarker };
}

async function exists(target: string): Promise<boolean> {
  return fs
    .access(target)
    .then(() => true)
    .catch(() => false);
}

describe("benchmark-paths", () => {
  it("resolves workspace under test-collections/ trees", () => {
    const ws = getBenchmarkWorkspace("scan");
    expect(ws.compiled).toBe(
      path.join(process.cwd(), ".compiledCollections", "test-collections", "scan"),
    );
    expect(ws.source).toBe(path.join(process.cwd(), "config", "test-collections", "scan"));
  });

  it("detects benchmark relative and absolute paths", () => {
    expect(isBenchmarkRelativePath("test-collections/scan/foo.ts")).toBe(true);
    expect(isBenchmarkRelativePath("posts.ts")).toBe(false);
    expect(isUnderBenchmarkPath(path.join(BENCHMARK_COMPILED_DIR, "scan", "a.js"))).toBe(true);
    expect(isUnderBenchmarkPath(path.join(USER_COMPILED_DIR, "posts.js"))).toBe(false);
  });

  it("prepares and cleans workspace without touching user root marker", async () => {
    const sandbox = await makeSandbox();
    try {
      const ws = await prepareBenchmarkCompiledWorkspace("paths-test", {
        compiledRoot: sandbox.compiledRoot,
        collectionsRoot: sandbox.collectionsRoot,
      });
      expect(ws.compiled).toBe(path.join(sandbox.compiledRoot, "paths-test"));
      await fs.writeFile(path.join(ws.compiled, "bench_fixture.js"), "export default {};", "utf-8");

      expect(await exists(path.join(ws.compiled, "bench_fixture.js"))).toBe(true);
      expect(await exists(sandbox.userMarker)).toBe(true);

      await cleanupBenchmarkCompiledWorkspace("paths-test", {
        compiledRoot: sandbox.compiledRoot,
        collectionsRoot: sandbox.collectionsRoot,
      });
      expect(await exists(path.join(ws.compiled, "bench_fixture.js"))).toBe(false);
      expect(await exists(sandbox.userMarker)).toBe(true);
    } finally {
      await fs.rm(sandbox.root, { recursive: true, force: true });
    }
  });

  it("cleanupAllBenchmarkWorkspaces removes test trees only", async () => {
    const sandbox = await makeSandbox();
    try {
      await fs.writeFile(
        path.join(sandbox.compiledRoot, "bench.js"),
        "export default {};",
        "utf-8",
      );

      await cleanupAllBenchmarkWorkspaces({
        compiledRoot: sandbox.compiledRoot,
        collectionsRoot: sandbox.collectionsRoot,
      });

      expect(await exists(path.join(sandbox.compiledRoot, "bench.js"))).toBe(false);
      expect(await exists(sandbox.userMarker)).toBe(true);
    } finally {
      await fs.rm(sandbox.root, { recursive: true, force: true });
    }
  });
});
