/**
 * @file tests/unit/rate-limit/system-pressure-ram.test.ts
 * @description RAM-pressure denominator for `system-pressure.ts`.
 *
 * Features:
 * - Scores process RSS against effective memory, not `heapTotal × 1.5`
 * - Bare-metal hosts (macOS, no cgroup) are not falsely throttled when native
 *   buffers/SQLite mmap push RSS above the heap proxy
 * - A real cgroup limit still drives the score
 */

import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MB = 1024 * 1024;
const HW_KEY = "__SVELTY_HARDWARE_PROFILE__";

/** Fresh module graph + cleared global profile so the mocks define effective memory. */
async function loadPressure() {
  vi.resetModules();
  const nativeUtils = await import("@utils/native-utils");
  nativeUtils.setGlobal(HW_KEY, null);
  return import("@utils/rate-limit/system-pressure");
}

function memoryUsage(rssBytes: number, heapTotalBytes = 100 * MB) {
  return {
    rss: rssBytes,
    heapTotal: heapTotalBytes,
    heapUsed: 40 * MB,
    external: 10 * MB,
    arrayBuffers: 5 * MB,
  };
}

describe("system-pressure RAM denominator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not falsely throttle an old Mac whose RSS exceeds heapTotal * 1.5", async () => {
    vi.spyOn(os, "platform").mockReturnValue("darwin");
    vi.spyOn(os, "totalmem").mockReturnValue(8192 * MB);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage(400 * MB));
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
    vi.spyOn(os, "loadavg").mockReturnValue([0, 0, 0]);

    const pressure = await loadPressure();
    pressure.startPressureMonitor();
    vi.advanceTimersByTime(5000);

    // Old proxy denominator = 100 MB × 1.5 = 150 MB → 400/150 clamped to 1.
    // New denominator = 8192 MB host total → 400/8192 ≈ 0.049.
    expect(pressure.getPressureScore()).toBeLessThan(0.3);
    expect(pressure.getPressureScale("guest")).toBe(1);
    pressure.stopPressureMonitor();
  });

  it("still throttles against a real cgroup limit", async () => {
    vi.spyOn(os, "platform").mockReturnValue("linux");
    vi.spyOn(os, "totalmem").mockReturnValue(8192 * MB);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(512 * MB);
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage(480 * MB));
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
    vi.spyOn(os, "loadavg").mockReturnValue([0, 0, 0]);

    const pressure = await loadPressure();
    pressure.startPressureMonitor();
    // Raw score 480/512 = 0.9375; the EWMA (α=0.25) needs several polls to cross 0.85.
    vi.advanceTimersByTime(60_000);

    expect(pressure.getPressureScore()).toBeGreaterThan(0.8);
    expect(pressure.getPressureScale("guest")).toBeLessThan(1);
    pressure.stopPressureMonitor();
  });

  it("uses the hardware-profile limit when the host total is unavailable", async () => {
    vi.spyOn(os, "platform").mockReturnValue("linux");
    vi.spyOn(os, "totalmem").mockReturnValue(0);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage(256 * MB));
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
    vi.spyOn(os, "loadavg").mockReturnValue([0, 0, 0]);
    vi.doMock("@utils/hardware-profile", () => ({
      getHardwareProfile: () => ({ effectiveMemoryBytes: 512 * MB }),
      isMemoryConstrained: () => false,
    }));

    try {
      const pressure = await loadPressure();
      pressure.startPressureMonitor();
      vi.advanceTimersByTime(5000);

      // RAW 256 MB / 512 MB = 0.5 → one EWMA poll (α=0.25) yields 0.125.
      expect(pressure.getPressureScore()).toBeGreaterThan(0);
      pressure.stopPressureMonitor();
    } finally {
      vi.doUnmock("@utils/hardware-profile");
    }
  });

  it("falls back to host total and yields zero RAM score when no denominator exists", async () => {
    vi.spyOn(os, "platform").mockReturnValue("linux");
    vi.spyOn(os, "totalmem").mockReturnValue(0);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage(100 * MB));
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
    vi.spyOn(os, "loadavg").mockReturnValue([0, 0, 0]);
    vi.doMock("@utils/hardware-profile", () => ({
      getHardwareProfile: () => {
        throw new Error("profile unavailable");
      },
      isMemoryConstrained: (reported: number, host: number) =>
        reported > 0 && host > 0 && reported < host * 0.9,
    }));

    try {
      const pressure = await loadPressure();
      pressure.startPressureMonitor();
      vi.advanceTimersByTime(5000);

      expect(pressure.getPressureScore()).toBe(0);
      pressure.stopPressureMonitor();
    } finally {
      vi.doUnmock("@utils/hardware-profile");
    }
  });
});
