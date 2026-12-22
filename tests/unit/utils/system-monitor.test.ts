/**
 * @file tests/unit/utils/system-monitor.test.ts
 * @description Platform-aware memory usage in the system monitor.
 *
 * Features:
 * - macOS uses the process RSS share (reclaimable pages are not "used")
 * - Linux/Windows keep the historical `(total - free) / total` semantics
 * - Snapshot shape stays compatible with `system-info.server.ts`
 */

import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLatestSnapshot, systemMonitor } from "@utils/system-monitor";

const MB = 1024 * 1024;

function memoryUsage(rssBytes: number) {
  return {
    rss: rssBytes,
    heapTotal: 64 * MB,
    heapUsed: 32 * MB,
    external: 8 * MB,
    arrayBuffers: 2 * MB,
  };
}

describe("system-monitor memory usage", () => {
  afterEach(() => {
    systemMonitor.stop();
    vi.restoreAllMocks();
  });

  it("uses process RSS share on darwin (freemem excludes reclaimable pages)", () => {
    vi.spyOn(os, "platform").mockReturnValue("darwin");
    vi.spyOn(os, "totalmem").mockReturnValue(8192 * MB);
    // macOS freemem is tiny even when most pages are reclaimable → old formula read ~99%.
    vi.spyOn(os, "freemem").mockReturnValue(100 * MB);
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage(512 * MB));

    const snapshot = getLatestSnapshot();

    expect(snapshot?.memory).toBe(6);
    expect(snapshot?.pressure).not.toBe("critical");
  });

  it("keeps total-free semantics on linux/windows", () => {
    vi.spyOn(os, "platform").mockReturnValue("linux");
    vi.spyOn(os, "totalmem").mockReturnValue(8192 * MB);
    vi.spyOn(os, "freemem").mockReturnValue(2048 * MB);
    vi.spyOn(process, "memoryUsage").mockReturnValue(memoryUsage(512 * MB));

    const snapshot = getLatestSnapshot();

    expect(snapshot?.memory).toBe(75);
  });
});
