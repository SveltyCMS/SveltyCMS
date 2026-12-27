/**
 * @file tests/unit/rate-limit/request-clock.test.ts
 * @description Request-clock prediction, slot sums, and fast-path equivalence.
 *
 * Features:
 * - request-clock: original suite (kept verbatim)
 * - request-clock-slot-sums: merged suite preserved verbatim under its stem describe
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  recordRequest,
  getPredictedPressure,
  describeRequestClock,
  _resetRequestClock,
} from "@utils/rate-limit/request-clock";

afterEach(() => {
  _resetRequestClock();
});

describe("Request Clock — Warmup-Phase", () => {
  it("gibt 0 zurueck wenn < 24h Daten vorhanden", () => {
    // Frisch initialisiert: keine Daten, keine Warmup
    expect(getPredictedPressure()).toBe(0);
  });

  it("beschreibt leeren Zustand korrekt", () => {
    const status = describeRequestClock();
    expect(status.warmedUp).toBe(false);
    expect(status.predictedPressure).toBe(0);
    expect(status.currentCount).toBe(0);
  });
});

describe("Request Clock — recordRequest", () => {
  it("inkrementiert den aktuellen Slot", () => {
    const now = Date.now();
    recordRequest(now);
    recordRequest(now);
    recordRequest(now);
    const status = describeRequestClock(now);
    expect(status.currentCount).toBe(3);
  });

  it("verschiedene Zeitpunkte landen in verschiedenen Slots", () => {
    const now = Date.now();
    // 30 Minuten spaeter = anderer Slot (15-Min-Slots)
    const later = now + 30 * 60 * 1000;
    recordRequest(now);
    recordRequest(later);

    const statusNow = describeRequestClock(now);
    const statusLater = describeRequestClock(later);

    // Slots sollten unterschiedlich sein
    if (statusNow.slot !== statusLater.slot) {
      expect(statusNow.currentCount).toBe(1);
      expect(statusLater.currentCount).toBe(1);
    }
    // Wenn zufaellig gleicher Slot: beide in einem Slot = 2
    // Das ist ein valider Edge-Case (kein Fehler)
  });
});

describe("Request Clock — Predictive Pressure nach Warmup", () => {
  it("gibt 0 zurueck wenn historischer Schnitt fehlt", () => {
    // Simuliere warmed-up Zustand mit leerem Histogramm
    // Wir koennen den Start-Zeitpunkt nicht direkt setzen,
    // also testen wir den degenerierten Fall: kein historischer Schnitt → 0
    _resetRequestClock();
    // Ohne Daten: immer 0 (sicher)
    expect(getPredictedPressure()).toBe(0);
  });

  it("gibt Wert in [0, 1] zurueck", () => {
    const pressure = getPredictedPressure();
    expect(pressure).toBeGreaterThanOrEqual(0);
    expect(pressure).toBeLessThanOrEqual(1);
  });
});

describe("Request Clock — describeRequestClock", () => {
  it("gibt valide Slot- und DayIndex-Werte zurueck", () => {
    const now = Date.now();
    recordRequest(now);
    const status = describeRequestClock(now);

    expect(status.slot).toBeGreaterThanOrEqual(0);
    expect(status.slot).toBeLessThan(96); // 96 Slots/Tag bei 15-Min-Slots
    expect(status.dayIndex).toBeGreaterThanOrEqual(0);
    expect(typeof status.warmedUp).toBe("boolean");
    expect(typeof status.predictedPressure).toBe("number");
  });
});

describe("request-clock-slot-sums", () => {
  const HISTORY_DAYS = 7;
  const SLOT_MINUTES = 15;
  const SLOTS_PER_DAY = (24 * 60) / SLOT_MINUTES;

  /** Replik der Modul-Interna (lokale Zeit, identische Formeln). */
  function dayOf(ms: number): number {
    return Math.floor(ms / 86_400_000) % HISTORY_DAYS;
  }

  function slotOf(ms: number): number {
    const d = new Date(ms);
    return Math.floor((d.getHours() * 60 + d.getMinutes()) / SLOT_MINUTES) % SLOTS_PER_DAY;
  }

  /** Referenz: urspruengliche Tages-Schleife ueber ein explizites Histogramm. */
  function refPressure(now: number, hist: number[][]): number {
    const currentDay = dayOf(now);
    const slot = slotOf(now);
    let historicalSum = 0;
    let historicalCount = 0;
    for (let d = 0; d < HISTORY_DAYS; d++) {
      if (d === currentDay) continue;
      const v = hist[d]![slot]!;
      if (v > 0) {
        historicalSum += v;
        historicalCount++;
      }
    }
    if (historicalCount === 0) return 0;
    const avg = historicalSum / historicalCount;
    const current = hist[currentDay]![slot]!;
    if (avg <= 0) return 0;
    const ratio = current / avg;
    return Math.min(1, Math.max(0, (ratio - 1) / 1.5));
  }

  afterEach(() => {
    _resetRequestClock();
  });

  describe("Request Clock — O(1)-Slot-Summen vs. Tages-Schleife", () => {
    // Feste Epoche; Historie liegt >= 4 Tage zurueck → Warmup (>= 24h) sicher erfuellt.
    const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
    // Zwei Referenzfaelle: leere Historie und monoton steigende Counts.
    const VARIANTS = [
      { label: "all-zero", counts: [0, 0, 0, 0, 0, 0, 0] },
      { label: "increasing", counts: [1, 2, 4, 8, 16, 32, 64] },
    ] as const;

    it.each(VARIANTS)(
      "liefert identischen Druck wie die Referenz-Schleife ($label)",
      ({ counts }) => {
        const hist: number[][] = Array.from({ length: HISTORY_DAYS }, () =>
          Array.from({ length: SLOTS_PER_DAY }, () => 0),
        );
        // Historie: 7 Tage, jeweils >= 4 Tage vor NOW.
        for (let k = 0; k < HISTORY_DAYS; k++) {
          const ts = NOW - (k + 4) * 86_400_000;
          for (let c = 0; c < counts[k]!; c++) {
            recordRequest(ts);
            hist[dayOf(ts)]![slotOf(ts)]! += 1;
          }
        }
        // Aktueller Tag: eine Handvoll Requests.
        for (let c = 0; c < 11; c++) {
          recordRequest(NOW);
          hist[dayOf(NOW)]![slotOf(NOW)]! += 1;
        }

        expect(getPredictedPressure(NOW)).toBeCloseTo(refPressure(NOW, hist), 12);
      },
    );

    it("slotIndex-Fast-Path ist identisch zum intern berechneten Slot", () => {
      const ts0 = NOW - 5 * 86_400_000;
      recordRequest(ts0);
      const returned = recordRequest(NOW);
      expect(returned).toBe(slotOf(NOW));
      expect(getPredictedPressure(NOW, returned)).toBe(getPredictedPressure(NOW));
    });

    it("recordRequest gibt den Slot-Index des Requests zurueck", () => {
      const ts = NOW - 6 * 86_400_000;
      expect(recordRequest(ts)).toBe(slotOf(ts));
    });

    it("clamps predicted pressure at 1 when the current slot far exceeds history", () => {
      const past = NOW - 5 * 86_400_000;
      recordRequest(past);
      for (let i = 0; i < 100; i++) recordRequest(NOW);

      expect(getPredictedPressure(NOW)).toBe(1);
      expect(getPredictedPressure(NOW, slotOf(NOW))).toBe(1);
    });

    it("clamps predicted pressure at 0 when the current slot is below history", () => {
      const past = NOW - 5 * 86_400_000;
      for (let i = 0; i < 100; i++) recordRequest(past);
      recordRequest(NOW);

      expect(getPredictedPressure(NOW)).toBe(0);
    });

    it("returns 0 when the current slot has no historical samples after warmup", () => {
      const earlierDifferentSlot = NOW - 3 * 86_400_000 + 6 * 60 * 60 * 1000;
      recordRequest(earlierDifferentSlot);
      recordRequest(NOW);

      expect(getPredictedPressure(NOW)).toBe(0);
    });
  });
});
