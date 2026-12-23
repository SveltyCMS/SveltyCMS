/**
 * @file tests/unit/setup/setup-token.test.ts
 * @description Unit tests for the optional `SETUP_TOKEN` gate and completion lock.
 *
 * The environment token is read at call time, so every case sets/deletes
 * `process.env.SETUP_TOKEN` via the shared `withEnv` helper, which restores the
 * previous value (or deletes the key) once the case completes.
 *
 * ### Features:
 * - Backward compatibility: unset token ⇒ every verification succeeds
 * - Raw-token verification: exact match true; wrong/short/missing false
 * - `assertSetupToken` raises the 403 `SETUP_TOKEN_INVALID` contract
 * - HMAC proof-cookie round-trip, tamper rejection, and no-env passthrough
 * - `readSetupTokenFromRequest` header precedence and proof resolution
 * - `withSetupCompletionLock` serializes mutators (order, no overlap) and
 *   survives a rejected critical section
 */

import { describe, expect, it, vi } from "vitest";
import { withEnv } from "@tests/helpers/env-restore";
import {
  assertSetupToken,
  createSetupTokenProof,
  isSetupTokenRequired,
  readSetupTokenFromRequest,
  SETUP_TOKEN_COOKIE,
  verifySetupToken,
  verifySetupTokenProof,
  withSetupCompletionLock,
} from "@src/services/setup/setup-token.server";

const TOKEN = "correct-horse-battery-staple";

describe("verifySetupToken", () => {
  it("is backward compatible when SETUP_TOKEN is unset", async () => {
    await withEnv({ SETUP_TOKEN: undefined }, () => {
      expect(isSetupTokenRequired()).toBe(false);
      expect(verifySetupToken(null)).toBe(true);
      expect(verifySetupToken(undefined)).toBe(true);
      expect(verifySetupToken("")).toBe(true);
      expect(verifySetupToken("anything")).toBe(true);
    });
  });

  it("accepts the configured token and rejects wrong/short/missing values", async () => {
    await withEnv({ SETUP_TOKEN: TOKEN }, () => {
      expect(isSetupTokenRequired()).toBe(true);
      expect(verifySetupToken(TOKEN)).toBe(true);

      expect(verifySetupToken("wrong-token")).toBe(false);
      expect(verifySetupToken(TOKEN.slice(0, -1))).toBe(false);
      expect(verifySetupToken(`${TOKEN}x`)).toBe(false);
      expect(verifySetupToken("")).toBe(false);
      expect(verifySetupToken(null)).toBe(false);
      expect(verifySetupToken(undefined)).toBe(false);
    });
  });

  it("assertSetupToken raises the 403 SETUP_TOKEN_INVALID contract", async () => {
    await withEnv({ SETUP_TOKEN: TOKEN }, () => {
      expect(() => assertSetupToken(TOKEN)).not.toThrow();
      expect(() => assertSetupToken("wrong-token")).toThrow(/Invalid setup token/);

      try {
        assertSetupToken(null);
        expect.unreachable("assertSetupToken should have thrown");
      } catch (error) {
        expect(error).toMatchObject({ status: 403, code: "SETUP_TOKEN_INVALID" });
      }
    });
  });
});

describe("setup token proof cookie", () => {
  it("round-trips an HMAC proof and rejects tampering", async () => {
    await withEnv({ SETUP_TOKEN: TOKEN }, () => {
      const proof = createSetupTokenProof(TOKEN);
      expect(proof).toMatch(/^[a-f0-9]{64}$/);
      expect(verifySetupTokenProof(proof)).toBe(true);

      const tampered = `${proof.slice(0, -1)}${proof.endsWith("0") ? "1" : "0"}`;
      expect(verifySetupTokenProof(tampered)).toBe(false);
      expect(verifySetupTokenProof("")).toBe(false);
      expect(verifySetupTokenProof(null)).toBe(false);
      expect(verifySetupTokenProof(undefined)).toBe(false);
    });
  });

  it("refuses to mint a proof for a token that does not match the env", async () => {
    await withEnv({ SETUP_TOKEN: TOKEN }, () => {
      expect(createSetupTokenProof("wrong-token")).toBe("");
    });
  });

  it("is a no-op when no token is configured", async () => {
    await withEnv({ SETUP_TOKEN: undefined }, () => {
      expect(verifySetupTokenProof(null)).toBe(true);
      expect(verifySetupTokenProof("stale-proof")).toBe(true);
      expect(createSetupTokenProof(TOKEN)).toBe("");
    });
  });
});

describe("readSetupTokenFromRequest", () => {
  it("prefers the x-setup-token header", async () => {
    await withEnv({ SETUP_TOKEN: TOKEN }, () => {
      const request = new Request("https://cms.example.test/setup", {
        headers: { "x-setup-token": TOKEN },
      });

      expect(readSetupTokenFromRequest(request)).toBe(TOKEN);
    });
  });

  it("resolves a valid proof cookie to a credential verifySetupToken accepts", async () => {
    await withEnv({ SETUP_TOKEN: TOKEN }, () => {
      const proof = createSetupTokenProof(TOKEN);
      const request = new Request("https://cms.example.test/setup");
      const cookies = { get: (name: string) => (name === SETUP_TOKEN_COOKIE ? proof : undefined) };

      const credential = readSetupTokenFromRequest(request, cookies);
      expect(credential).toBe(TOKEN);
      expect(verifySetupToken(credential)).toBe(true);
    });
  });

  it("returns null for absent and invalid credentials", async () => {
    await withEnv({ SETUP_TOKEN: TOKEN }, () => {
      const request = new Request("https://cms.example.test/setup");

      expect(readSetupTokenFromRequest(request)).toBeNull();
      expect(
        readSetupTokenFromRequest(request, {
          get: (name: string) => (name === SETUP_TOKEN_COOKIE ? "tampered" : undefined),
        }),
      ).toBeNull();
    });
  });
});

describe("withSetupCompletionLock", () => {
  it("serializes two async mutators without overlap and preserves call order", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let active = 0;
      let maxActive = 0;

      const mutate = (name: string, delayMs: number) =>
        withSetupCompletionLock(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          events.push(`${name}:start`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          events.push(`${name}:end`);
          active -= 1;
          return name;
        });

      const resultsPromise = Promise.all([mutate("first", 25), mutate("second", 1)]);
      // Advance past both critical-section delays (25 ms + the queued 1 ms) so the
      // promise chain runs to completion under the fake clock.
      await vi.advanceTimersByTimeAsync(100);
      const results = await resultsPromise;

      expect(results).toEqual(["first", "second"]);
      expect(maxActive).toBe(1);
      expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the chain usable after a rejected critical section", async () => {
    await expect(
      withSetupCompletionLock(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    await expect(withSetupCompletionLock(async () => "ok")).resolves.toBe("ok");
  });
});
