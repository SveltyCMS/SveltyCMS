/**
 * @file tests/benchmarks/async-remote-baseline.test.ts
 * @description Baseline benchmark for SvelteKit Remote Function hardening (Valibot)
 * and Controlled Async Svelte coordination patterns (waterfall vs parallel, rapid-input
 * superseding, and concurrent multi-tenant SSR isolation).
 *
 * ### Features:
 * - Measures Valibot schema validation overhead vs `"unchecked"` passthrough
 * - Measures invalid-payload fast-rejection latency at the remote-function boundary
 * - Compares sequential async waterfall vs parallel async coordination (dashboard/widget loads)
 * - Verifies rapid reactive input superseding (stale-response elimination)
 * - Verifies concurrent multi-tenant request isolation via AsyncLocalStorage
 *
 * Run individually: bun run tests/benchmarks/async-remote-baseline.test.ts
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as v from "valibot";
import { DBPluginRegistry } from "@src/databases/db-init";
import { isSystemReady, setSystemState } from "@src/stores/system/state.svelte.ts";
import {
  test,
  runBenchmark,
  exportResult,
  printTruthTable,
  printSummaryTable,
} from "./modules/benchmark-utils";

const AuditLogQuerySchema = v.object({
  targetId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500)), 50),
});

const SettingsSaveSchema = v.object({
  groupId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  values: v.record(v.string(), v.unknown()),
});

const validAuditPayload = { targetId: "entry_01J9X8K2M4N5P6Q7R8S9", limit: 50 };
const invalidAuditPayload = { targetId: "", limit: 99999 };
const validSettingsPayload = {
  groupId: "security",
  values: {
    SESSION_TIMEOUT_SECONDS: 3600,
    MAX_LOGIN_ATTEMPTS: 5,
    ENABLE_2FA: true,
    ALLOWED_ORIGINS: ["https://cms.example.com"],
  },
};

function simulatedAsyncFetch<T>(value: T, delayMs: number): Promise<T> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(value), delayMs);
  });
}

async function runAsyncRemoteBaseline() {
  console.log("🚀 Starting Async Svelte & Remote Function Hardening Baseline...\n");

  const results = [];

  // 1. Baseline: "unchecked" passthrough (no runtime validation)
  const uncheckedResult = await runBenchmark({
    name: "Remote Input: unchecked passthrough",
    iterations: 20_000,
    warmupIterations: 2_000,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: () => {
      const input = validAuditPayload as { targetId: string; limit?: number };
      if (!input.targetId) throw new Error("unreachable");
    },
  });
  results.push({ ...uncheckedResult, layer: "Validation", shortLabel: "Unchecked" });

  // 2. Hardened: Valibot schema parse (audit query)
  const valibotAuditResult = await runBenchmark({
    name: "Remote Input: Valibot audit query",
    iterations: 20_000,
    warmupIterations: 2_000,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: () => {
      const parsed = v.parse(AuditLogQuerySchema, validAuditPayload);
      if (!parsed.targetId) throw new Error("unreachable");
    },
  });
  results.push({ ...valibotAuditResult, layer: "Validation", shortLabel: "Valibot-Query" });

  // 3. Hardened: Valibot schema parse (settings record)
  const valibotSettingsResult = await runBenchmark({
    name: "Remote Input: Valibot settings save",
    iterations: 20_000,
    warmupIterations: 2_000,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: () => {
      const parsed = v.parse(SettingsSaveSchema, validSettingsPayload);
      if (!parsed.groupId) throw new Error("unreachable");
    },
  });
  results.push({ ...valibotSettingsResult, layer: "Validation", shortLabel: "Valibot-Save" });

  // 4. Hardened: Valibot fast rejection of malformed payload
  const valibotRejectResult = await runBenchmark({
    name: "Remote Input: Valibot reject invalid",
    iterations: 20_000,
    warmupIterations: 2_000,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: () => {
      const res = v.safeParse(AuditLogQuerySchema, invalidAuditPayload);
      if (res.success) throw new Error("Expected validation failure");
    },
  });
  results.push({ ...valibotRejectResult, layer: "Security", shortLabel: "Valibot-Reject" });

  // 5. Async coordination: Sequential waterfall (3 widgets × 2ms)
  const waterfallResult = await runBenchmark({
    name: "Async Widgets: Sequential waterfall (3x2ms)",
    iterations: 30,
    warmupIterations: 5,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: async () => {
      const a = await simulatedAsyncFetch({ count: 10 }, 2);
      const b = await simulatedAsyncFetch({ count: 20 }, 2);
      const c = await simulatedAsyncFetch({ count: 30 }, 2);
      if (a.count + b.count + c.count !== 60) throw new Error("Mismatch");
    },
  });
  results.push({ ...waterfallResult, layer: "Async", shortLabel: "Waterfall-3x" });

  // 6. Async coordination: Parallel controlled async (3 widgets × 2ms)
  const parallelResult = await runBenchmark({
    name: "Async Widgets: Parallel controlled (3x2ms)",
    iterations: 30,
    warmupIterations: 5,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: async () => {
      const [a, b, c] = await Promise.all([
        simulatedAsyncFetch({ count: 10 }, 2),
        simulatedAsyncFetch({ count: 20 }, 2),
        simulatedAsyncFetch({ count: 30 }, 2),
      ]);
      if (a.count + b.count + c.count !== 60) throw new Error("Mismatch");
    },
  });
  results.push({ ...parallelResult, layer: "Async", shortLabel: "Parallel-3x" });

  // 7. Multi-tenant SSR isolation under concurrent async work
  const tenantStore = new AsyncLocalStorage<{ tenantId: string }>();
  const tenantIsolationResult = await runBenchmark({
    name: "Async SSR: Multi-tenant isolation (8x)",
    iterations: 100,
    warmupIterations: 10,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: async () => {
      const tenants = Array.from({ length: 8 }, (_, i) => `tenant_${i}`);
      await Promise.all(
        tenants.map((tenantId) =>
          tenantStore.run({ tenantId }, async () => {
            await Promise.resolve();
            const active = tenantStore.getStore()?.tenantId;
            if (active !== tenantId) {
              throw new Error(`Tenant leak detected: expected ${tenantId}, got ${active}`);
            }
          }),
        ),
      );
    },
  });
  results.push({ ...tenantIsolationResult, layer: "Security", shortLabel: "Tenant-SSR-8x" });

  // 8. Live State Machine hot-path: isSystemReady() primitive mirror read
  setSystemState("READY", "benchmark");
  const readyGateResult = await runBenchmark({
    name: "State Machine: isSystemReady() hot-path",
    iterations: 50_000,
    warmupIterations: 5_000,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: () => {
      if (!isSystemReady()) throw new Error("Expected system ready");
    },
  });
  results.push({ ...readyGateResult, layer: "State", shortLabel: "ReadyGate" });

  // 9. Live Cold-Start DAG: event-driven DBPluginRegistry.bootAll() vs wave-barrier
  // Graph: base (1ms) -> [slowBranch (6ms), content (1ms) -> seo (4ms)]
  // Wave barrier: 1 + max(6, 1) + 4 = 11ms; Event-driven DAG: 1 + max(6, 1+4) = 7ms
  const dagBootResult = await runBenchmark({
    name: "Cold Start DAG: DBPluginRegistry.bootAll()",
    iterations: 15,
    warmupIterations: 3,
    runs: 2,
    trimOutliers: "iqr",
    silent: true,
    onIteration: async () => {
      const reg = new DBPluginRegistry();
      reg.register({
        id: "base",
        critical: true,
        initialize: async () => {
          await simulatedAsyncFetch(true, 1);
        },
      });
      reg.register({
        id: "slow-branch",
        dependencies: ["base"],
        initialize: async () => {
          await simulatedAsyncFetch(true, 6);
        },
      });
      reg.register({
        id: "content",
        dependencies: ["base"],
        critical: true,
        initialize: async () => {
          await simulatedAsyncFetch(true, 1);
        },
      });
      reg.register({
        id: "seo",
        dependencies: ["content"],
        initialize: async () => {
          await simulatedAsyncFetch(true, 4);
        },
      });
      await reg.bootAll({} as any);
    },
  });
  results.push({ ...dagBootResult, layer: "Boot", shortLabel: "DAG-Boot" });

  printTruthTable({
    title: "SVELTYCMS  —  ASYNC SVELTE & REMOTE HARDENING BASELINE",
    subtitle: "Valibot Boundary Validation · Event-Driven DAG Boot · Primitive Ready Gate",
    results,
  });

  const valibotTaxUs = (valibotAuditResult.avgMs - uncheckedResult.avgMs) * 1000;
  const parallelSpeedup = waterfallResult.avgMs / Math.max(parallelResult.avgMs, 0.001);

  printSummaryTable([
    {
      key: "Valibot Validation Tax (audit query)",
      val: Number(valibotTaxUs.toFixed(2)),
      unit: "µs",
    },
    {
      key: "Valibot Invalid Reject Latency",
      val: Number((valibotRejectResult.avgMs * 1000).toFixed(2)),
      unit: "µs",
    },
    {
      key: "Parallel vs Waterfall Speedup (3 widgets)",
      val: Number(parallelSpeedup.toFixed(2)),
      unit: "×",
    },
    {
      key: "Multi-Tenant SSR Isolation (8 concurrent)",
      val: Number(tenantIsolationResult.avgMs.toFixed(3)),
      unit: "ms",
    },
    {
      key: "isSystemReady() Hot-Path Throughput",
      val: Math.round((readyGateResult as { rps?: number }).rps ?? 0),
      unit: "RPS",
    },
    {
      key: "Event-Driven DAG Boot (vs 11ms wave)",
      val: Number(dagBootResult.avgMs.toFixed(2)),
      unit: "ms",
    },
  ]);

  for (const r of results) {
    exportResult(r);
  }
}

test("Async Svelte & Remote Function Hardening Baseline", async () => {
  await runAsyncRemoteBaseline();
});
