/**
 * @file tests/unit/services/memory-governor.test.ts
 * @description Unit tests for the memory governor's trigger, pass, backoff and
 * hardware-profile target logic.
 *
 * The governor runs against an injected process sample, so every case is
 * deterministic — no real GC, no timing dependence. The behaviours under test are
 * the ones that left a 671 MB bench container at its high-water mark after a burst:
 * a heap-only trigger, a single collection pass, and a one-minute cadence. The
 * profile-target suite pins that the governor adopts the HARDWARE PROFILE's
 * derived RSS target, so the boot line and governor cannot drift apart.
 */

import os from "node:os";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  guardedConstrainedBytes,
  MemoryGovernor,
  type MemoryGovernorDeps,
  type MemorySnapshot,
} from "@src/services/system/memory-governor";

const MB = 1024 * 1024;

interface Harness {
  governor: MemoryGovernor;
  setSnapshot: (snap: Partial<MemorySnapshot>) => void;
  memory: MemorySnapshot;
  gc: ReturnType<typeof vi.fn>;
  trim: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  advance: (ms: number, cpuDeltaMs?: number) => void;
}

/**
 * The sample is mutable state: the `gc` stub frees `releasePerPass` bytes, which
 * is what a real `process.memoryUsage()` would report on the next pass.
 * `advance` defaults to a *busy* tick (CPU time == wall time, i.e. requests in
 * flight); pass an explicit CPU delta to model an idle loop.
 */
function createHarness(
  options: {
    releasePerPass?: number;
    gcUnavailable?: boolean;
    config?: Record<string, number>;
  } = {},
): Harness {
  const releasePerPass = options.releasePerPass ?? 100 * MB;
  const state = {
    snap: {
      rss: 100 * MB,
      heapUsed: 20 * MB,
      heapLimit: 576 * MB,
      external: 2 * MB,
      arrayBuffers: 1 * MB,
      cpuMs: 0,
      constrained: 0,
    } as MemorySnapshot,
  };
  let clock = 1_000_000;

  const gc = vi.fn(async () => {
    if (options.gcUnavailable) throw new Error("no gc");
    const freed = Math.min(releasePerPass, Math.max(0, state.snap.rss - 60 * MB));
    if (freed <= 0) return;
    state.snap = {
      ...state.snap,
      rss: state.snap.rss - freed,
      external: Math.max(2 * MB, state.snap.external - freed),
    };
  });

  const trim = vi.fn(() => {
    state.snap = { ...state.snap, heapUsed: 20 * MB };
  });

  const log = vi.fn();
  const governor = new MemoryGovernor(
    {
      read: () => state.snap,
      gc,
      yieldToLoop: async () => {},
      trimCaches: trim,
      now: () => clock,
      log,
    },
    { cooldownMs: 5_000, ...options.config },
  );

  return {
    governor,
    gc,
    trim,
    log,
    get memory() {
      return state.snap;
    },
    setSnapshot: (snap) => {
      state.snap = { ...state.snap, ...snap };
    },
    advance: (ms, cpuDeltaMs) => {
      clock += ms;
      state.snap = { ...state.snap, cpuMs: state.snap.cpuMs + (cpuDeltaMs ?? ms) };
    },
  };
}

describe("MemoryGovernor — triggers", () => {
  it("fires on an external-heavy burst where heapUsed stays low (the 671 MB case)", async () => {
    // 60/576 MB heap = 10% — a heap-only trigger never fires here.
    const h = createHarness({ releasePerPass: 500 * MB });
    h.setSnapshot({ rss: 700 * MB, heapUsed: 60 * MB, external: 480 * MB, arrayBuffers: 60 * MB });
    h.advance(2_000);

    await h.governor.tick();

    expect(h.gc).toHaveBeenCalled();
    expect(h.memory.rss).toBeLessThan(700 * MB);
    expect(h.log.mock.calls[0][0]).toContain("live-set");
  });

  it("does not double-count arrayBuffers in the live-set ratio", async () => {
    const h = createHarness();
    // Node's `external` already includes `arrayBuffers`: live = 20 + 360 = 380 MB
    // (below 70 % of 576 MB), whereas adding arrayBuffers again gave 680 MB and
    // fired live-set at half the real threshold.
    h.setSnapshot({
      rss: 420 * MB,
      heapUsed: 20 * MB,
      external: 360 * MB,
      arrayBuffers: 300 * MB,
    });
    h.advance(2_000);

    await h.governor.tick();

    expect(h.gc).not.toHaveBeenCalled();
  });

  it("fires on RSS against a container limit, independent of heap", async () => {
    const h = createHarness({ releasePerPass: 200 * MB });
    // Constrained to 512 MB → pressure above 384 MB; heap is nowhere near its limit.
    h.setSnapshot({ rss: 420 * MB, heapUsed: 30 * MB, constrained: 512 * MB, external: 40 * MB });
    h.advance(2_000);

    await h.governor.tick();

    expect(h.gc).toHaveBeenCalled();
    expect(h.log.mock.calls[0][0]).toContain("rss");
  });

  it("fires on real heap pressure", async () => {
    const h = createHarness({ releasePerPass: 60 * MB });
    h.setSnapshot({ rss: 500 * MB, heapUsed: 480 * MB });
    h.advance(2_000);

    await h.governor.tick();

    expect(h.gc).toHaveBeenCalled();
    expect(h.log.mock.calls[0][0]).toContain("heap");
  });

  it("stays idle when the process is small and quiet", async () => {
    const h = createHarness();
    h.setSnapshot({ rss: 90 * MB, heapUsed: 25 * MB });
    h.advance(2_000);

    await h.governor.tick();

    expect(h.gc).not.toHaveBeenCalled();
  });

  it("reclaims on idle once the loop is quiet, even below every limit", async () => {
    const h = createHarness({ releasePerPass: 150 * MB });
    // Busy tick at a low RSS: establishes the low-water floor.
    h.setSnapshot({ rss: 200 * MB, heapUsed: 40 * MB });
    h.advance(1_000);
    await h.governor.tick();
    expect(h.gc).not.toHaveBeenCalled();

    // Burst left committed pages behind, and the loop is idle now (no CPU).
    h.setSnapshot({ rss: 420 * MB, external: 30 * MB });
    h.advance(2_000, 0);
    await h.governor.tick();

    expect(h.gc).toHaveBeenCalled();
    expect(h.log.mock.calls.at(-1)?.[0]).toContain("idle");
  });

  it("does not reclaim while the loop is saturated (burst in flight)", async () => {
    const h = createHarness({ releasePerPass: 10 * MB });
    h.setSnapshot({ rss: 220 * MB, heapUsed: 30 * MB });
    h.advance(2_000);
    await h.governor.tick();

    // Middle of a burst: RSS grew, CPU busy, heap medium → no signal above threshold.
    h.setSnapshot({ rss: 240 * MB, heapUsed: 35 * MB });
    h.advance(2_000);
    await h.governor.tick();

    expect(h.gc).not.toHaveBeenCalled();
  });
});

describe("guardedConstrainedBytes", () => {
  it("treats Node's 0 and Bun's host-total report as unconstrained", () => {
    expect(guardedConstrainedBytes(0, 65536 * MB)).toBe(0);
    expect(guardedConstrainedBytes(8192 * MB, 8192 * MB)).toBe(0);
  });

  it("keeps a real cgroup limit below the host total", () => {
    expect(guardedConstrainedBytes(1024 * MB, 8192 * MB)).toBe(1024 * MB);
  });
});

describe("MemoryGovernor — passes and cooldown", () => {
  it("runs a second pass when the first hands nothing back", async () => {
    let calls = 0;
    const h = createHarness();
    h.gc.mockImplementation(async () => {
      calls++;
      if (calls === 1) return;
      h.setSnapshot({ rss: h.memory.rss - 400 * MB });
    });
    h.setSnapshot({ rss: 700 * MB, heapUsed: 60 * MB, external: 480 * MB });
    h.advance(2_000);

    await h.governor.tick();

    expect(h.gc).toHaveBeenCalledTimes(2);
    expect(h.log.mock.calls[0][0]).toContain("pass 1/2");
    expect(h.log.mock.calls[1][0]).toContain("pass 2/2");
  });

  it("stops after one productive pass", async () => {
    const h = createHarness({ releasePerPass: 500 * MB });
    h.setSnapshot({ rss: 700 * MB, heapUsed: 60 * MB, external: 480 * MB });
    h.advance(2_000);

    await h.governor.tick();

    expect(h.gc).toHaveBeenCalledTimes(1);
  });

  it("respects the cooldown after a productive sweep", async () => {
    const h = createHarness({ releasePerPass: 500 * MB });
    h.setSnapshot({ rss: 700 * MB, heapUsed: 60 * MB, external: 480 * MB });
    h.advance(2_000);
    await h.governor.tick();
    const afterFirst = h.gc.mock.calls.length;

    // Still over the trigger, but only 1 s later — must not sweep again yet.
    h.setSnapshot({ rss: 700 * MB, external: 480 * MB });
    h.advance(1_000);
    await h.governor.tick();
    expect(h.gc.mock.calls.length).toBe(afterFirst);

    // Past the cooldown → allowed again.
    h.advance(6_000);
    await h.governor.tick();
    expect(h.gc.mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it("backs off exponentially while sweeps keep reclaiming nothing", async () => {
    const h = createHarness();
    h.gc.mockImplementation(async () => {}); // nothing to free
    h.setSnapshot({ rss: 700 * MB, heapUsed: 60 * MB, external: 480 * MB });

    h.advance(2_000);
    await h.governor.tick();
    const first = h.governor.state.cooldownMs;

    // Past the (now longer) cooldown → another unproductive sweep doubles it again.
    h.advance(first + 1_000);
    await h.governor.tick();
    const second = h.governor.state.cooldownMs;

    expect(first).toBeGreaterThan(5_000);
    expect(second).toBeGreaterThan(first);
  });

  it("resets the backoff after a productive sweep", async () => {
    const h = createHarness();
    h.gc.mockImplementation(async () => {});
    h.setSnapshot({ rss: 700 * MB, heapUsed: 60 * MB, external: 480 * MB });
    h.advance(2_000);
    await h.governor.tick();
    expect(h.governor.state.unproductive).toBeGreaterThan(0);

    // Burst garbage is finally collectable.
    h.gc.mockImplementation(async () => h.setSnapshot({ rss: 120 * MB, external: 2 * MB }));
    h.advance(200_000);
    await h.governor.tick();

    expect(h.governor.state.unproductive).toBe(0);
  });

  it("trims the bounded cache only when real heap pressure remains", async () => {
    const h = createHarness();
    // External-heavy: collecting frees RSS while the heap itself stays under the ratio.
    h.setSnapshot({ rss: 700 * MB, heapUsed: 120 * MB, external: 480 * MB });
    h.advance(2_000);
    await h.governor.tick();
    expect(h.trim).not.toHaveBeenCalled();

    // Now the live heap is over 70% of the limit even after collecting.
    h.gc.mockImplementation(async () => {});
    h.setSnapshot({ rss: 700 * MB, heapUsed: 500 * MB, external: 100 * MB });
    h.advance(200_000);
    await h.governor.tick();

    expect(h.trim).toHaveBeenCalled();
  });

  it("awaits an async cache handle before trimming (no-op window on the first sweep)", async () => {
    const h = createHarness();
    let handleReady = false;
    // The first pressured sweep can arrive before the cache module resolved.
    h.trim.mockImplementation(async () => {
      await Promise.resolve();
      handleReady = true;
      h.setSnapshot({ heapUsed: 20 * MB });
    });
    h.gc.mockImplementation(async () => {});
    h.setSnapshot({ rss: 700 * MB, heapUsed: 500 * MB, external: 100 * MB });
    h.advance(2_000);

    await h.governor.tick();

    expect(handleReady).toBe(true);
    expect(h.trim).toHaveBeenCalledTimes(1);
    // The post-trim reading must be taken after the awaited handle resolved.
    expect(h.memory.heapUsed).toBe(20 * MB);
  });

  it("never throws when no GC is available and backs off instead of spinning", async () => {
    const h = createHarness({ gcUnavailable: true });
    h.setSnapshot({ rss: 700 * MB, heapUsed: 60 * MB, external: 480 * MB });
    h.advance(2_000);

    await expect(h.governor.tick()).resolves.toBeUndefined();
    expect(h.governor.state.unproductive).toBeGreaterThan(0);
  });
});

describe("memory-governor-profile-target", () => {
  const MB = 1024 * 1024;
  const HW_KEY = "__SVELTY_HARDWARE_PROFILE__";

  /**
   * Fresh module graph + cleared global registry, so the profile rebuilds from the
   * env this test sets (the profile is memoized per process by design).
   */
  async function loadFresh() {
    vi.resetModules();
    const nativeUtils = await import("@utils/native-utils");
    nativeUtils.setGlobal(HW_KEY, null);
    const hw = await import("@utils/hardware-profile");
    const gov = await import("@src/services/system/memory-governor");
    return { hw, gov };
  }

  function busyDeps(snap: MemorySnapshot): MemoryGovernorDeps & { log: ReturnType<typeof vi.fn> } {
    let clock = 1_000_000;
    const log = vi.fn();
    return {
      read: () => snap,
      gc: vi.fn(async () => {}),
      yieldToLoop: async () => {},
      trimCaches: vi.fn(),
      now: () => (clock += 2_000),
      log,
    };
  }

  afterEach(() => {
    delete process.env.HARDWARE_MEM_LIMIT_MB;
    delete process.env.NODE_HEAP_MB;
    delete process.env.SVELTY_MEMORY_RSS_MB;
    delete process.env.SVELTY_MEMORY_CONSTRAINED_RATIO;
    vi.restoreAllMocks();
  });

  describe("governor ↔ hardware profile RSS target", () => {
    it("exposes the derived target for a simulated 1 GB container", async () => {
      process.env.HARDWARE_MEM_LIMIT_MB = "1024";
      const { hw } = await loadFresh();

      const profile = hw.getHardwareProfile();
      expect(profile.memTier).toBe("medium");
      // 1024 × 0.75 — the SAME ratio knob the governor reads.
      expect(profile.rssTargetMb).toBe(768);
    });

    it("fires on RSS against the profile target, not the heap-limit fallback", async () => {
      process.env.HARDWARE_MEM_LIMIT_MB = "1024";
      const { gov } = await loadFresh();

      // rss 900 MB > profile target 768 MB, but far below heapLimit × 1.25
      // (5120 MB) — and `constrained: 0` removes the cgroup branch entirely, so
      // only the profile target can trigger here.
      const snap: MemorySnapshot = {
        rss: 900 * MB,
        heapUsed: 20 * MB,
        heapLimit: 4096 * MB,
        external: 2 * MB,
        arrayBuffers: 1 * MB,
        cpuMs: 0,
        constrained: 0,
      };
      const deps = busyDeps(snap);
      const governor = new gov.MemoryGovernor(deps, {});

      await governor.tick();

      expect(deps.gc).toHaveBeenCalled();
      expect(deps.log.mock.calls[0]?.[0]).toContain("rss");
    });

    it("keeps an explicit SVELTY_MEMORY_RSS_MB as the operator override", async () => {
      process.env.HARDWARE_MEM_LIMIT_MB = "1024";
      process.env.SVELTY_MEMORY_RSS_MB = "2000";
      const { hw } = await loadFresh();

      expect(hw.getHardwareProfile().rssTargetMb).toBe(2000);
    });

    it("does not treat Bun's host-total constrainedMemory as a cgroup target", async () => {
      // Bun reports the host total (8192 MB) from constrainedMemory(); with a
      // 1024 MB heap cap the old constrained branch targeted 6144 MB (75% of RAM).
      vi.spyOn(os, "totalmem").mockReturnValue(8192 * MB);
      vi.spyOn(process, "constrainedMemory").mockReturnValue(8192 * MB);
      process.env.NODE_HEAP_MB = "1024";
      const { hw, gov } = await loadFresh();

      expect(hw.getHardwareProfile().rssTargetMb).toBe(1280);

      const snap: MemorySnapshot = {
        rss: 2000 * MB,
        heapUsed: 20 * MB,
        heapLimit: 1024 * MB,
        external: 2 * MB,
        arrayBuffers: 1 * MB,
        cpuMs: 0,
        constrained: 8192 * MB,
      };
      const deps = busyDeps(snap);
      const governor = new gov.MemoryGovernor(deps, {});

      await governor.tick();

      // The guard drops the host-total value and the 1280 MB profile target fires.
      expect(deps.gc).toHaveBeenCalled();
    });
  });
});
