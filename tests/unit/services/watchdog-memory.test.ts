/**
 * @file tests/unit/services/watchdog-memory.test.ts
 * @description Watchdog memory sample: Bun's host-total `constrainedMemory()` is
 * not a cgroup limit and must not become the governor's constrained target.
 *
 * Features:
 * - Drops a host-total constrained report (Bun) to 0
 * - Keeps a real cgroup limit below the host total
 */

import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemorySnapshot } from "@src/services/system/memory-governor";

vi.mock("@src/stores/system/state.svelte.ts", () => ({
  getSystemState: vi.fn(),
  updateServiceHealth: vi.fn(),
}));
vi.mock("@src/databases/db", () => ({
  getDbInitPromise: vi.fn(),
  getBootPhase: vi.fn(),
}));
vi.mock("@src/services/system/maintenance-service", () => ({
  maintenanceService: { runMaintenance: vi.fn() },
}));

const MB = 1024 * 1024;

async function readWatchdogMemory(): Promise<MemorySnapshot> {
  const { watchdog } = await import("@src/services/system/watchdog");
  const internals = watchdog as unknown as { readMemory: () => MemorySnapshot };
  return internals.readMemory();
}

describe("watchdog readMemory constrained guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops Bun's host-total constrainedMemory report (8192 MB host)", async () => {
    vi.spyOn(os, "totalmem").mockReturnValue(8192 * MB);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(8192 * MB);

    const snap = await readWatchdogMemory();

    expect(snap.constrained).toBe(0);
  });

  it("keeps a real cgroup limit below the host total", async () => {
    vi.spyOn(os, "totalmem").mockReturnValue(8192 * MB);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(2048 * MB);

    const snap = await readWatchdogMemory();

    expect(snap.constrained).toBe(2048 * MB);
  });
});

describe("watchdog cache trimming", () => {
  it("loads both local cache handles and trims them", async () => {
    const { watchdog } = await import("@src/services/system/watchdog");
    const { responseCache } = await import("@src/services/cache/response-cache");
    const { cacheService } = await import("@src/databases/cache/cache-service");
    const responseTrim = vi.spyOn(responseCache, "trimLocal");
    const l1Trim = vi.spyOn(cacheService, "trimLocal");
    const internals = watchdog as unknown as {
      governor: { deps: { trimCaches: () => Promise<void> } };
      responseCache: { trimLocal: () => void } | null;
      l1Cache: { trimLocal: () => void } | null;
    };

    await internals.governor.deps.trimCaches();

    expect(internals.responseCache).not.toBeNull();
    expect(internals.l1Cache).not.toBeNull();
    expect(responseTrim).toHaveBeenCalledTimes(1);
    expect(l1Trim).toHaveBeenCalledTimes(1);
  });
});
