/**
 * @file tests/unit/rate-limit/system-pressure-config.test.ts
 * @description Env opt-out for the host-load fallback in system pressure.
 */

import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("system-pressure loadavg opt-out", () => {
  afterEach(() => {
    delete process.env.RATE_PRESSURE_USE_LOADAVG;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("ignores host load when RATE_PRESSURE_USE_LOADAVG is disabled", async () => {
    process.env.RATE_PRESSURE_USE_LOADAVG = "off";
    vi.resetModules();
    vi.spyOn(os, "loadavg").mockReturnValue([64, 64, 64]);

    const mod = await import("@utils/rate-limit/system-pressure");

    expect(mod.hostLoadScore()).toBeNull();
  });
});
