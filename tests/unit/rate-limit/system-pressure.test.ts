/**
 * @file tests/unit/rate-limit/system-pressure.test.ts
 * @description System pressure monitor (EWMA CPU/RAM/loadavg), host-load env opt-out, and RAM denominator.
 *
 * Features:
 * - system-pressure: merged suite preserved verbatim under its stem describe
 * - system-pressure-config: merged suite preserved verbatim under its stem describe
 * - system-pressure-ram: merged suite preserved verbatim under its stem describe
 */

import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import {
  startPressureMonitor,
  stopPressureMonitor,
  getPressureScore,
  getPressureScale,
  getPressureCostMultiplier,
  shouldRejectMutations,
  describePressure,
  hostLoadScore,
} from "@utils/rate-limit/system-pressure";

describe("system-pressure", () => {
  beforeAll(() => {
    vi.useFakeTimers();
  });

  describe("System Pressure Monitor", () => {
    beforeEach(() => {
      stopPressureMonitor(); // sauberer Zustand
    });

    afterEach(() => {
      stopPressureMonitor();
      vi.clearAllTimers();
    });

    it("liefert Score 0 wenn Monitor nicht gestartet", () => {
      expect(getPressureScore()).toBe(0);
      expect(describePressure()).toBe("monitor_off");
    });

    it("startet Monitor und gibt Score >= 0 zurueck", () => {
      startPressureMonitor();
      expect(getPressureScore()).toBeGreaterThanOrEqual(0);
      expect(describePressure()).toBe("normal"); // frisch gestartet: kein Druck
    });

    it("ist idempotent (doppelter Start = kein Fehler)", () => {
      startPressureMonitor();
      startPressureMonitor(); // darf nicht doppelt starten
      expect(getPressureScore()).toBeGreaterThanOrEqual(0);
    });

    it("Admin-Tier ist immer exempt (Faktor 1.0)", () => {
      startPressureMonitor();
      expect(getPressureScale("admin")).toBe(1.0);
    });

    describe("getPressureScale — ohne aktiven Monitor", () => {
      it("gibt 1.0 fuer alle Tiers zurueck wenn kein Monitor laeuft", () => {
        // Monitor ist nicht gestartet → Score = 0 → unter Threshold → 1.0
        expect(getPressureScale("guest")).toBe(1.0);
        expect(getPressureScale("staff")).toBe(1.0);
        expect(getPressureScale("anonymous")).toBe(1.0);
      });
    });

    describe("getPressureScale — Staffelung nach Tier", () => {
      it("Guest bekommt niedrigsten Multiplikator bei hohem Druck", () => {
        startPressureMonitor();
        // Wir koennen nicht direkt den internen Score setzen, aber wir koennen
        // pruefen dass die Logik korrekt ist durch Beobachtung der Staffelung:
        // Ohne Druck sind alle 1.0.
        const admin = getPressureScale("admin");
        const staff = getPressureScale("staff");
        const guest = getPressureScale("guest");
        const anon = getPressureScale("anonymous");

        // Im normalen Betrieb: alle 1.0
        expect(admin).toBe(1.0);
        expect(staff).toBeGreaterThanOrEqual(0);
        expect(guest).toBeGreaterThanOrEqual(0);
        expect(anon).toBeGreaterThanOrEqual(0);

        // Staffelung: admin >= staff >= guest >= anonymous
        expect(admin).toBeGreaterThanOrEqual(staff);
        expect(staff).toBeGreaterThanOrEqual(guest);
        expect(guest).toBeGreaterThanOrEqual(anon);
      });
    });

    it("stopPressureMonitor verhindert weitere Polls", () => {
      startPressureMonitor();
      stopPressureMonitor();
      expect(getPressureScore()).toBe(0); // nach Stop: kein State mehr
      expect(describePressure()).toBe("monitor_off");
    });

    describe("host loadavg fallback", () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      it("ignores a zero load average (typical on Windows)", () => {
        vi.spyOn(os, "loadavg").mockReturnValue([0, 0, 0]);
        expect(hostLoadScore()).toBeNull();
      });

      it("normalizes 1-minute load by core count", () => {
        vi.spyOn(os, "loadavg").mockReturnValue([8, 8, 8]);
        vi.spyOn(os, "availableParallelism").mockReturnValue(4);
        expect(hostLoadScore()).toBe(1);
      });

      it("raises guest scale when blended host load crosses the threshold", () => {
        vi.spyOn(os, "loadavg").mockReturnValue([8, 8, 8]);
        vi.spyOn(os, "availableParallelism").mockReturnValue(4);
        vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
        startPressureMonitor();
        // EWMA α=0.25: six polls (~0.82) cross the 0.80 throttle threshold
        vi.advanceTimersByTime(30_000);
        expect(getPressureScore()).toBeGreaterThan(0.8);
        expect(getPressureScale("guest")).toBeLessThan(1);
        expect(getPressureScale("admin")).toBe(1);
      });

      it("scales every non-admin tier across the elevated and high zones", () => {
        vi.spyOn(os, "loadavg").mockReturnValue([8, 8, 8]);
        vi.spyOn(os, "availableParallelism").mockReturnValue(4);
        vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
        startPressureMonitor();

        // Six polls → EWMA ≈ 0.822, inside the medium zone [0.80, 0.85).
        vi.advanceTimersByTime(30_000);
        expect(describePressure()).toBe("elevated");
        expect(getPressureScale("staff")).toBe(0.85);
        expect(getPressureScale("guest")).toBe(0.7);
        expect(getPressureScale("anonymous")).toBe(0.55);
        expect(getPressureCostMultiplier()).toBeGreaterThan(1);
        expect(getPressureCostMultiplier()).toBeLessThanOrEqual(2);

        // Three more polls → EWMA ≈ 0.925, above the high-zone boundary.
        vi.advanceTimersByTime(15_000);
        expect(describePressure()).toBe("high");
        expect(getPressureScale("staff")).toBe(0.7);
        expect(getPressureScale("guest")).toBe(0.5);
        expect(getPressureScale("anonymous")).toBe(0.35);
        expect(getPressureCostMultiplier()).toBeGreaterThan(1.5);
      });

      it("returns a neutral cost multiplier below the pressure threshold", () => {
        startPressureMonitor();

        expect(getPressureCostMultiplier()).toBe(1);
        expect(typeof shouldRejectMutations()).toBe("boolean");
      });
    });
  });
  afterAll(() => {
    vi.useRealTimers();
  });
});

describe("system-pressure-config", () => {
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
});

describe("system-pressure-ram", () => {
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
});
