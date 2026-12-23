/**
 * @file tests/unit/rate-limit/system-pressure.test.ts
 * @description Unit-Tests fuer das System-Pressure-Modul (EWMA CPU/RAM).
 */

import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

// Stabile Zeit: setTimeout nicht wirklich warten lassen.
vi.useFakeTimers();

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
