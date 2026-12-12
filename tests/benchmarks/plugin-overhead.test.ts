/**
 * @file tests/benchmarks/plugin-overhead.test.ts
 * @description Measures what the extension registry costs on the hot paths.
 *
 * The pre-commit perf pre-check runs the kernel harness with **zero plugins**
 * (`tests/benchmarks/precheck-hot-path.test.ts`), so it can never see plugin
 * overhead. This suite fills that gap with the real `PluginRegistry` and 18
 * registered packages (the shipped count), asserting only upper bounds that are
 * wide enough for CI variance:
 *
 * - registration of 18 plugins
 * - `hasAnyHook()` — the sync bail the SDK write path calls on every mutation
 * - `getLifecycleHooks()` — the write path with 4 hook owners
 * - `getSSRHooks()` — the list-read path with no SSR-hook owner
 *
 * ### Run
 *   bun run benchmark:plugin-overhead
 */

import { describe, expect, it } from "vitest";
import { PluginRegistry } from "@src/plugins/registry";
import type { Plugin } from "@src/plugins/types";

const PLUGIN_COUNT = 18;
const HOOK_OWNERS = 4;

function calibrationMs(n: number): number {
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < n; i++) acc = (acc + i * 31) % 1_000_003;
  if (acc < 0) throw new Error("unreachable");
  return performance.now() - t0;
}

function makePlugin(index: number): Plugin {
  const hooks =
    index < HOOK_OWNERS
      ? { beforeSave: async (_c: unknown, _col: string, d: unknown) => d }
      : undefined;
  return {
    metadata: {
      id: `bench-plugin-${index}`,
      name: `Bench Plugin ${index}`,
      version: "1.0.0",
      description: "Benchmark fixture",
      author: "SveltyCMS",
      icon: "mdi:flask",
      category: "content",
      capabilities: [],
      // Hook owners are enabled; the rest mix enabled/disabled to model the
      // real state lookup.
      enabled: index < HOOK_OWNERS || index % 3 !== 0,
    },
    hooks,
  } as unknown as Plugin;
}

async function buildRegistry(): Promise<PluginRegistry> {
  const registry = new PluginRegistry();
  for (let i = 0; i < PLUGIN_COUNT; i++) {
    await registry.register(makePlugin(i));
  }
  return registry;
}

describe("extension registry overhead", () => {
  it("registers 18 plugins within the boot budget", async () => {
    // Warm the JIT on a throw-away registry.
    await buildRegistry();
    const start = performance.now();
    const registry = await buildRegistry();
    const elapsed = performance.now() - start;

    expect(registry.getAll()).toHaveLength(PLUGIN_COUNT);
    expect(elapsed).toBeLessThan(250);
  });

  it("answers the per-mutation hasAnyHook() bail in microseconds", async () => {
    const registry = await buildRegistry();
    registry.invalidateHookPresence();

    // Cold: first call walks the plugins once.
    expect(registry.hasAnyHook("beforeSave")).toBe(true);

    const iterations = 200_000;
    const start = performance.now();
    let hits = 0;
    for (let i = 0; i < iterations; i++) {
      if (registry.hasAnyHook("beforeSave")) hits++;
    }
    const elapsed = performance.now() - start;

    expect(hits).toBe(iterations);
    // 200k cached lookups must stay well under 100 ms (~0.5 µs each).
    expect(elapsed).toBeLessThan(100);
  });

  it("walks the lifecycle hooks for 18 plugins without a DB round-trip", async () => {
    const registry = await buildRegistry();
    const iterations = 200;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const hooks = await registry.getLifecycleHooks("bench_collection", "beforeSave", "default");
      expect(hooks).toHaveLength(HOOK_OWNERS);
    }
    const elapsed = performance.now() - start;

    // 200 walks over 18 plugins stay under 250 ms even on a slow CI runner.
    expect(elapsed).toBeLessThan(250);
  });

  it("walks the SSR-hook list path without an SSR-hook owner", async () => {
    const registry = await buildRegistry();
    expect(registry.hasAnySSRHook()).toBe(false);

    const iterations = 500;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const hooks = await registry.getSSRHooks("bench_collection", "default");
      expect(hooks).toHaveLength(0);
    }
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(500);
  });

  it("keeps the calibration loop stable (guards the budgets above)", () => {
    // If this machine is pathologically slow the budgets above would flake, so
    // keep the signal visible in the report.
    expect(calibrationMs(1_000_000)).toBeLessThan(50);
  });
});
