/**
 * @file tests/unit/services/ai-client/runtime.test.ts
 * @description Unit tests for the AI Client Worker manager and RPC bridge.
 *
 * Tests the non-Worker parts (timeouts, tree-shaking, error paths).
 * The Worker creation path is covered by E2E tests in a real browser.
 *
 * ### Test Strategy
 * - Unit tests cover fallback logic, timeout behavior, and tree-shaking safety
 * - E2E tests (in Playwright with a real browser) cover Worker creation + LiteRT.js
 * - jsdom does not support real Workers; we test the error path
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ai, configureAiClient } from "@src/services/ai-client";
import { getWorker, isWorkerReady, rpc, terminateWorker } from "@src/services/ai-client/runtime";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AI Client Runtime", () => {
  describe("getWorker() — unsupported browser path", () => {
    it("throws a clear error when Worker is unsupported", async () => {
      // In jsdom, Worker is undefined — this simulates:
      // 1. SSR (Node.js runtime)
      // 2. Very old browsers
      // 3. CSP-blocked Worker creation
      await expect(getWorker()).rejects.toThrow("Web Workers not supported");
    });

    it("isWorkerReady returns false when no Worker exists", () => {
      expect(isWorkerReady()).toBe(false);
    });
  });

  describe("rpc() — request/response protocol", () => {
    it("rejects on timeout with a descriptive error", async () => {
      vi.useFakeTimers();
      try {
        // Create a minimal mock Worker that never responds
        const mockWorker = {
          postMessage: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          terminate: vi.fn(),
        } as unknown as Worker;

        const rpcPromise = rpc(mockWorker, { type: "ping", payload: undefined }, 100);

        vi.advanceTimersByTime(150);

        await expect(rpcPromise).rejects.toThrow("RPC timed out");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("terminateWorker() — cleanup safety", () => {
    it("is safe to call when no Worker exists", () => {
      // Should not throw
      terminateWorker();
      expect(isWorkerReady()).toBe(false);
    });
  });

  describe("configuration API", () => {
    it("configureAiClient accepts options", () => {
      configureAiClient({ preferServerSide: true });
      // No crash — options stored internally
    });
  });

  describe("Tree-shaking safety (SSR)", () => {
    it("can be imported server-side without crashing", () => {
      // Simulate SSR: Worker is undefined (jsdom default)
      expect(ai).toBeDefined();
      expect(ai.isAvailable()).toBe(false);
    });

    it("generateAltText falls back to ollama when Worker unavailable", async () => {
      // Worker is unavailable in jsdom — should fall back gracefully
      // The fallback will try to fetch Ollama (which won't be running)
      // but it should not throw — it should return a "failed" result
      const result = await ai.generateAltText(new ArrayBuffer(8), "image/png");
      expect(result.backend).toBe("failed");
      expect(result.altText).toBe("");
      expect(typeof result.confidence).toBe("number");
    });
  });

  // ─── Auto-restart / dispose lifecycle ───────────────────────────────────────
  describe("Worker crash auto-restart", () => {
    /** Minimal Worker boundary mock — responds to the ping handshake. */
    class FakeWorker {
      static instances: FakeWorker[] = [];
      static handshakeOk = true;

      #listeners = new Map<string, Set<(event: unknown) => void>>();

      static reset(): void {
        FakeWorker.instances = [];
        FakeWorker.handshakeOk = true;
      }

      constructor() {
        FakeWorker.instances.push(this);
      }

      addEventListener(type: string, listener: (event: unknown) => void): void {
        const set = this.#listeners.get(type) ?? new Set();
        set.add(listener);
        this.#listeners.set(type, set);
      }

      removeEventListener(type: string, listener: (event: unknown) => void): void {
        this.#listeners.get(type)?.delete(listener);
      }

      postMessage(message: { id?: string; type?: string }): void {
        const id = message.id ?? "";
        const response = FakeWorker.handshakeOk
          ? { id, type: "pong", ok: true, data: { ready: true } }
          : { id, type: "error", ok: false, error: "boom" };
        queueMicrotask(() => this.fire("message", { data: response }));
      }

      terminate(): void {}

      fire(type: string, event: unknown): void {
        for (const listener of this.#listeners.get(type) ?? []) listener(event);
      }

      /** The crash listener registered by the runtime — captured before dispose. */
      getErrorListener(): ((event: unknown) => void) | undefined {
        return this.#listeners.get("error")?.values().next().value;
      }
    }

    const originalWorker = globalThis.Worker;

    beforeEach(() => {
      vi.resetModules();
      FakeWorker.reset();
      (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
    });

    afterEach(() => {
      (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
    });

    it("auto-restarts a crashed worker for the next request", async () => {
      const {
        getWorker: getFreshWorker,
        isWorkerReady: isFreshWorkerReady,
        terminateWorker: disposeFresh,
      } = await import("@src/services/ai-client/runtime");

      await getFreshWorker();
      expect(FakeWorker.instances.length).toBe(1);
      expect(isFreshWorkerReady()).toBe(true);

      // Simulate an uncaught worker crash after a successful handshake.
      FakeWorker.instances[0].fire("error", { message: "crash" });

      await vi.waitFor(() => expect(FakeWorker.instances.length).toBe(2));
      await vi.waitFor(() => expect(isFreshWorkerReady()).toBe(true));

      disposeFresh();
    });

    it("stops restarting at MAX_RESTART_COUNT when restarts keep failing", async () => {
      const { restartWorker: restartFresh } = await import("@src/services/ai-client/runtime");
      FakeWorker.handshakeOk = false;

      await expect(restartFresh()).rejects.toThrow("Handshake failed");
      await expect(restartFresh()).rejects.toThrow("Handshake failed");
      await expect(restartFresh()).rejects.toThrow("Handshake failed");
      // 4th consecutive failure exceeds the cap of 3 — no worker is created.
      await expect(restartFresh()).rejects.toThrow("crashed 3 times consecutively");
      expect(FakeWorker.instances.length).toBe(3);
    });

    it("does not restart after dispose", async () => {
      const {
        getWorker: getFreshWorker,
        restartWorker: restartFresh,
        terminateWorker: disposeFresh,
      } = await import("@src/services/ai-client/runtime");

      await getFreshWorker();
      const crashed = FakeWorker.instances[0];
      const lateErrorListener = crashed.getErrorListener();

      disposeFresh();

      // A late error event from the disposed worker must not trigger a restart.
      lateErrorListener?.({ message: "late crash" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(FakeWorker.instances.length).toBe(1);

      // Explicit restarts are refused once disposed.
      await expect(restartFresh()).rejects.toThrow("disposed");
      expect(FakeWorker.instances.length).toBe(1);
    });
  });
});
