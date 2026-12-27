/**
 * @file tests/unit/rate-limit/memory-store.test.ts
 * @description Token-bucket algorithm, in-memory rate-limit store contracts, and bounded-map eviction/prune behavior.
 *
 * Features:
 * - memory-store: original suite (kept verbatim)
 * - token-bucket: merged suite preserved verbatim under its stem describe
 * - memory-store-prune: merged suite preserved verbatim under its stem describe
 */

import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { MemoryRateLimitStore } from "@utils/rate-limit/memory-store";
import { createBucket, refillBucket, consumeToken } from "@utils/rate-limit/token-bucket";
import type { TokenBucketConfig, TokenBucketState } from "@utils/rate-limit/token-bucket";

const CFG: TokenBucketConfig = { capacity: 10, refillPerSecond: 1 };

describe("MemoryRateLimitStore — checkAndConsume", () => {
  it("konsumiert vom vollen Bucket und liefert die Ergebnisform", () => {
    const store = new MemoryRateLimitStore();
    const res = store.checkAndConsume("k", CFG);
    expect(res.allowed).toBe(true);
    expect(res.tokens).toBe(9);
    expect(res.retryAfterSeconds).toBe(0);
  });

  it("verweigert ab Kapazitaetsueberschreitung ohne Zustandsaenderung", () => {
    const store = new MemoryRateLimitStore();
    const one: TokenBucketConfig = { capacity: 1, refillPerSecond: 1 };
    // Gepinnter Timestamp: ohne ihn kann ein Refill zwischen den beiden
    // Aufrufen greifen (Event-Loop-Stall unter Last), dann waere der zweite
    // Aufruf erlaubt und der Test flaky.
    const t0 = Date.now();
    expect(store.checkAndConsume("k", one, 1, false, t0).allowed).toBe(true);
    const denied = store.checkAndConsume("k", one, 1, false, t0);
    expect(denied.allowed).toBe(false);
    expect(denied.tokens).toBe(0);
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("laesst nach Refill wieder durch (kontrolliert via restore)", () => {
    const store = new MemoryRateLimitStore();
    const fast: TokenBucketConfig = { capacity: 1, refillPerSecond: 2 };
    // 1s zurueckliegender leerer Zustand → +2 Tokens → wieder erlaubt.
    store.restore({ k: { tokens: 0, lastRefillMs: Date.now() - 1000 } });
    expect(store.checkAndConsume("k", fast).allowed).toBe(true);
  });

  it("overdraft bucht trotz Ablehnung ab (WAF-Paritaet)", () => {
    const store = new MemoryRateLimitStore();
    const one: TokenBucketConfig = { capacity: 1, refillPerSecond: 1 };
    // Gepinnter Timestamp — sonst flaky unter Last (Refill zwischen den Aufrufen).
    const t0 = Date.now();
    expect(store.checkAndConsume("k", one, 1, false, t0).allowed).toBe(true);
    const denied = store.checkAndConsume("k", one, 1, true, t0);
    expect(denied.allowed).toBe(false);
    expect(denied.tokens).toBe(-1);
  });
});

describe("MemoryRateLimitStore — Verwaltung", () => {
  it("trackt size und setzt reset() alles zurueck", () => {
    const store = new MemoryRateLimitStore();
    store.checkAndConsume("a", CFG);
    store.checkAndConsume("b", CFG);
    expect(store.size()).toBe(2);
    store.reset();
    expect(store.size()).toBe(0);
  });

  it("dump/restore-Roundtrip erhaelt den Bucket-Zustand", () => {
    const store = new MemoryRateLimitStore();
    store.checkAndConsume("a", CFG);
    store.checkAndConsume("b", CFG);
    const dump = store.dump();
    expect(Object.keys(dump).sort()).toEqual(["a", "b"]);

    const store2 = new MemoryRateLimitStore();
    store2.restore(dump);
    expect(store2.size()).toBe(2);
    // Zustand fortgefuehrt: "a" wurde einmal konsumiert → 9 Tokens.
    expect(store2.dump()["a"]!.tokens).toBe(9);
  });

  it("dumpWithPrefix filtert nach Key-Praefix", () => {
    const store = new MemoryRateLimitStore();
    store.checkAndConsume("waf:x", CFG);
    store.checkAndConsume("api:y", CFG);
    expect(Object.keys(store.dumpWithPrefix("waf:"))).toEqual(["waf:x"]);
    expect(store.dumpWithPrefix("api:")["api:y"]).toBeDefined();
  });

  it("restore ignoriert ungueltige Zustaende", () => {
    const store = new MemoryRateLimitStore();
    const bad = { tokens: "x", lastRefillMs: 1 } as unknown as Record<string, TokenBucketState>;
    store.restore(bad);
    expect(store.size()).toBe(0);
  });
});

describe("MemoryRateLimitStore — gedrosselter LRU-Refresh", () => {
  it("frischt die Insertion-Position erst nach 16 Touches auf", () => {
    const big: TokenBucketConfig = { capacity: 1000, refillPerSecond: 0 };
    const store = new MemoryRateLimitStore();
    store.checkAndConsume("a", big); // Insertion #1 (Touch-Zaehler = 1)
    store.checkAndConsume("b", big); // Insertion #2

    // 14 weitere Touches → Zaehler = 15: noch KEIN Re-Insert, "a" bleibt aeltester Key.
    for (let i = 0; i < 14; i++) store.checkAndConsume("a", big);
    expect(Object.keys(store.dump())[0]).toBe("a");

    // 16. Touch → Re-Insert: "a" wandert ans Ende der Insertion-Reihenfolge.
    store.checkAndConsume("a", big);
    expect(Object.keys(store.dump())).toEqual(["b", "a"]);
  });
});

describe("token-bucket", () => {
  const BASE: TokenBucketConfig = { capacity: 10, refillPerSecond: 1 };
  const T0 = 1_000_000_000; // feste Uhrzeit in ms

  describe("createBucket", () => {
    it("startet voll (Burst = capacity)", () => {
      const bucket = createBucket(BASE, T0);
      expect(bucket.tokens).toBe(10);
      expect(bucket.lastRefillMs).toBe(T0);
    });
  });

  describe("refillBucket", () => {
    it("fuellt proportional zur verstrichenen Zeit auf", () => {
      const bucket = createBucket(BASE, T0);
      // 3 Sekunden später, capacity 10, refill 1/s → wieder voll (war schon voll)
      const refilled = refillBucket(bucket, T0 + 3000, BASE);
      expect(refilled.tokens).toBe(10);
    });

    it("deckelt auf capacity (kein Ueberlauf)", () => {
      const bucket: TokenBucketConfig = { capacity: 5, refillPerSecond: 2 };
      const start = createBucket(bucket, T0);
      const refilled = refillBucket(start, T0 + 10_000, bucket); // 10s × 2/s = 20
      expect(refilled.tokens).toBe(5);
    });

    it("refillt nach Teilverbrauch korrekt nach", () => {
      const start = createBucket(BASE, T0);
      // Verbrauche 4 → 6 übrig
      const after = consumeToken(start, T0, BASE);
      expect(after.tokens).toBe(9); // 1 verbraucht
      // 2s später → +2 → wieder voll (10)
      const refilled = refillBucket(after.state, T0 + 2000, BASE);
      expect(refilled.tokens).toBe(10);
    });
  });

  describe("consumeToken", () => {
    it("erlaubt bis zur Kapazitaet", () => {
      const bucket = createBucket({ capacity: 3, refillPerSecond: 1 }, T0);
      expect(consumeToken(bucket, T0, { capacity: 3, refillPerSecond: 1 }).allowed).toBe(true);
      // Verbrauch nacheinander: 3 erlaubt
      const c1 = consumeToken(bucket, T0, { capacity: 3, refillPerSecond: 1 });
      const c2 = consumeToken(c1.state, T0, { capacity: 3, refillPerSecond: 1 });
      const c3 = consumeToken(c2.state, T0, { capacity: 3, refillPerSecond: 1 });
      expect(c1.allowed).toBe(true);
      expect(c2.allowed).toBe(true);
      expect(c3.allowed).toBe(true);
      expect(c3.tokens).toBe(0);

      // 4. sofort → verweigert, Zustand unveraendert (kein Double-Penalty)
      const denied = consumeToken(c3.state, T0, { capacity: 3, refillPerSecond: 1 });
      expect(denied.allowed).toBe(false);
      expect(denied.tokens).toBe(0);
    });

    it("liefert retryAfterSeconds bei Ablehnung", () => {
      const cfg: TokenBucketConfig = { capacity: 1, refillPerSecond: 1 };
      const start = createBucket(cfg, T0);
      const first = consumeToken(start, T0, cfg);
      expect(first.allowed).toBe(true);
      const denied = consumeToken(first.state, T0, cfg);
      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    });

    it("laesst nach Refill wieder durch", () => {
      const cfg: TokenBucketConfig = { capacity: 1, refillPerSecond: 2 };
      const start = createBucket(cfg, T0);
      const first = consumeToken(start, T0, cfg);
      const denied = consumeToken(first.state, T0, cfg);
      expect(denied.allowed).toBe(false);
      // Nach 1s → +2 Tokens → wieder erlaubt
      const later = consumeToken(denied.state, T0 + 1000, cfg);
      expect(later.allowed).toBe(true);
    });

    it("laesst Aktualschritt auf verwaistem/leerem Zustand korrekt laufen", () => {
      const cfg: TokenBucketConfig = { capacity: 5, refillPerSecond: 1 };
      // Empty state direkt konstruieren
      const empty = { tokens: 0, lastRefillMs: T0 };
      expect(consumeToken(empty, T0, cfg).allowed).toBe(false);
      // Nach 5s → +5 → erlaubt
      expect(consumeToken(empty, T0 + 5000, cfg).allowed).toBe(true);
    });

    it("clamps a non-positive cost to one token", () => {
      const cfg: TokenBucketConfig = { capacity: 3, refillPerSecond: 1 };
      const start = createBucket(cfg, T0);

      const res = consumeToken(start, T0, cfg, 0);

      expect(res.allowed).toBe(true);
      expect(res.tokens).toBe(2);
    });
  });

  describe("fixed-window mode", () => {
    const windowCfg: TokenBucketConfig = { capacity: 3, refillPerSecond: 1, windowMs: 60_000 };

    it("does not refill during the window", () => {
      const start = createBucket(windowCfg, T0);
      const after = consumeToken(start, T0, windowCfg);

      const during = consumeToken(after.state, T0 + 59_999, windowCfg);

      expect(during.allowed).toBe(true);
      expect(during.tokens).toBe(1);
    });

    it("resets to full capacity once the window elapses", () => {
      const empty = { tokens: 0, lastRefillMs: T0 };

      const refilled = refillBucket(empty, T0 + 60_000, windowCfg);

      expect(refilled.tokens).toBe(3);
      expect(refilled.lastRefillMs).toBe(T0 + 60_000);
    });

    it("reports the remaining window as retry delay for overdraft denials", () => {
      const cfg: TokenBucketConfig = { capacity: 1, refillPerSecond: 0, windowMs: 60_000 };
      const start = createBucket(cfg, T0);
      const first = consumeToken(start, T0, cfg);

      const denied = consumeToken(first.state, T0, cfg, 1, true);

      expect(denied.allowed).toBe(false);
      expect(denied.tokens).toBe(-1);
      expect(denied.retryAfterSeconds).toBe(60);
    });
  });

  describe("retry timing without refill", () => {
    it("falls back to 60s when refillPerSecond is zero", () => {
      const cfg: TokenBucketConfig = { capacity: 1, refillPerSecond: 0 };
      const start = createBucket(cfg, T0);
      const first = consumeToken(start, T0, cfg);

      const denied = consumeToken(first.state, T0, cfg);

      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterSeconds).toBe(60);
    });

    it("computes the overdraft retry delay from the negative balance", () => {
      const cfg: TokenBucketConfig = { capacity: 2, refillPerSecond: 2 };
      const empty = { tokens: 0, lastRefillMs: T0 };

      const denied = consumeToken(empty, T0, cfg, 4, true);

      expect(denied.allowed).toBe(false);
      expect(denied.tokens).toBe(-4);
      expect(denied.retryAfterSeconds).toBe(4);
    });
  });
});

describe("memory-store-prune", () => {
  const CFG: TokenBucketConfig = { capacity: 5, refillPerSecond: 1 };
  const CLEANUP_KEY = Symbol.for("svelty.ratelimit.memory.cleanup");
  const MAX_BUCKETS = 10_000;

  type GlobalWithTimer = Record<symbol, ReturnType<typeof setInterval> | undefined>;

  function cleanupTimer(): GlobalWithTimer {
    return globalThis as unknown as GlobalWithTimer;
  }

  describe("MemoryRateLimitStore — eviction and cleanup", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      const timer = cleanupTimer()[CLEANUP_KEY];
      if (timer) {
        clearInterval(timer);
        cleanupTimer()[CLEANUP_KEY] = undefined;
      }
    });

    afterEach(() => {
      const timer = cleanupTimer()[CLEANUP_KEY];
      if (timer) {
        clearInterval(timer);
        cleanupTimer()[CLEANUP_KEY] = undefined;
      }
      vi.clearAllTimers();
      vi.useRealTimers();
    });

    it("evicts the oldest bucket when MAX_BUCKETS is reached", () => {
      const store = new MemoryRateLimitStore();
      const seed: Record<string, { tokens: number; lastRefillMs: number }> = {};
      for (let i = 0; i < MAX_BUCKETS; i++) {
        seed[`k${i}`] = { tokens: 5, lastRefillMs: 1_000_000 };
      }
      store.restore(seed);
      expect(store.size()).toBe(MAX_BUCKETS);

      store.checkAndConsume("new-key", CFG, 1, false, 1_000_000);

      expect(store.size()).toBe(MAX_BUCKETS);
      expect(store.dump()["k0"]).toBeUndefined();
      expect(store.dump()["new-key"]).toBeDefined();
    });

    it("prunes idle buckets once the cleanup timer fires past the idle window", () => {
      const store = new MemoryRateLimitStore();
      store.checkAndConsume("idle", CFG, 1, false, 1_000_000);
      expect(store.size()).toBe(1);

      // 11 minutes later the idle entry exceeds IDLE_EVICT_MS (10 min).
      vi.advanceTimersByTime(11 * 60_000);

      expect(store.size()).toBe(0);
    });

    it("keeps recently active buckets when cleanup runs with nothing to evict", () => {
      const store = new MemoryRateLimitStore();
      store.checkAndConsume("active", CFG, 1, false, 1_000_000);

      vi.advanceTimersByTime(60_000);

      expect(store.size()).toBe(1);
    });
  });
});
