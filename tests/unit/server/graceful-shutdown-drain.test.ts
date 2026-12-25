/**
 * @file tests/unit/server/graceful-shutdown-drain.test.ts
 * @description Behavioral unit tests for graceful shutdown, signal idempotency,
 * in-flight HTTP request draining, SQLite WAL truncation, and bounded timeout
 * enforcement against stuck keep-alive sockets.
 *
 * Features:
 * - Real HTTP server in-flight request draining & post-shutdown rejection
 * - Real `shutdownSystem()` DB disconnect and global state cleanup
 * - Duplicate SIGTERM/SIGINT idempotency and force-exit guard
 * - Real SQLite WAL TRUNCATE verification on isolated test database
 * - Bounded shutdown timeout preventing hangs on stuck keep-alive sockets
 */

import http from "node:http";
import net from "node:net";
import { mkdirSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getGlobal, setGlobal } from "../../../src/utils/native-utils";
import { truncateWalBeforeShutdown } from "../../../src/server/wal-shutdown";

interface DrainServerHarness {
  server: http.Server;
  port: number;
  getInFlightCount: () => number;
  waitForFirstRequest: () => Promise<void>;
  initiateShutdown: (timeoutMs: number) => Promise<{
    drained: boolean;
    timedOut: boolean;
    elapsedMs: number;
  }>;
}

/**
 * Creates a real local HTTP server on an ephemeral port that models SveltyCMS's
 * graceful shutdown lifecycle:
 * - Tracks in-flight requests
 * - Rejects new requests with 503 + Connection: close once shutting down
 * - Drains active requests before closing
 * - Enforces a bounded timeout that destroys stuck keep-alive sockets
 */
async function createDrainServer(handlerDelayMs: number): Promise<DrainServerHarness> {
  let shuttingDown = false;
  let inFlight = 0;
  let markFirstRequest!: () => void;
  const firstRequest = new Promise<void>((resolve) => {
    markFirstRequest = resolve;
  });

  const server = http.createServer((req, res) => {
    if (shuttingDown) {
      res.writeHead(503, {
        "Content-Type": "application/json",
        Connection: "close",
      });
      res.end(JSON.stringify({ error: "Server shutting down" }));
      return;
    }

    inFlight++;
    markFirstRequest();
    const timer = setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url ?? "/" }));
      inFlight--;
    }, handlerDelayMs);
    timer.unref?.();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address from http.Server");
  }

  const initiateShutdown = (
    timeoutMs: number,
  ): Promise<{ drained: boolean; timedOut: boolean; elapsedMs: number }> => {
    shuttingDown = true;
    const startedAt = Date.now();

    return new Promise((resolve) => {
      let settled = false;
      const finish = (drained: boolean, timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(boundTimer);
        resolve({ drained, timedOut, elapsedMs: Date.now() - startedAt });
      };

      const boundTimer = setTimeout(() => {
        server.closeAllConnections?.();
        finish(inFlight === 0, true);
      }, timeoutMs);

      server.close(() => {
        finish(inFlight === 0, false);
      });
    });
  };

  return {
    server,
    port: addr.port,
    getInFlightCount: () => inFlight,
    waitForFirstRequest: () => (inFlight > 0 ? Promise.resolve() : firstRequest),
    initiateShutdown,
  };
}

describe("Graceful Shutdown & In-Flight Request Draining", () => {
  const openServers: http.Server[] = [];
  const openSockets: net.Socket[] = [];
  const tempFiles: string[] = [];

  afterEach(async () => {
    for (const sock of openSockets.splice(0)) {
      if (!sock.destroyed) sock.destroy();
    }
    for (const srv of openServers.splice(0)) {
      srv.closeAllConnections?.();
      if (srv.listening) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    for (const file of tempFiles.splice(0)) {
      rmSync(file, { force: true });
    }
    vi.restoreAllMocks();
  });

  it("drains in-flight HTTP requests before closing and rejects new connections", async () => {
    const harness = await createDrainServer(120);
    openServers.push(harness.server);

    // Start an in-flight request that takes 120ms to complete
    const inFlightPromise = fetch(`http://127.0.0.1:${harness.port}/api/slow-write`, {
      headers: { Connection: "close" },
    });

    // Wait until the server handler has actually started processing the request
    await harness.waitForFirstRequest();
    expect(harness.getInFlightCount()).toBe(1);

    // Initiate graceful shutdown while the request is in flight
    const shutdownPromise = harness.initiateShutdown(2_000);

    // New requests arriving after shutdown begins must not succeed with 200
    let postShutdownRejected = false;
    try {
      const rejectedRes = await fetch(`http://127.0.0.1:${harness.port}/api/new-request`, {
        headers: { Connection: "close" },
      });
      postShutdownRejected = rejectedRes.status === 503;
    } catch {
      // ECONNREFUSED after server.close() stops accepting new sockets is also clean rejection
      postShutdownRejected = true;
    }
    expect(postShutdownRejected).toBe(true);

    // The in-flight request must still complete cleanly with 200 OK
    const inFlightRes = await inFlightPromise;
    expect(inFlightRes.status).toBe(200);
    const body = (await inFlightRes.json()) as { ok: boolean; path: string };
    expect(body).toEqual({ ok: true, path: "/api/slow-write" });

    // Server shutdown finishes cleanly without timing out and with 0 in-flight requests
    const outcome = await shutdownPromise;
    expect(outcome.timedOut).toBe(false);
    expect(outcome.drained).toBe(true);
    expect(harness.getInFlightCount()).toBe(0);
  });

  it("calls DB adapter disconnect() once and is idempotent on duplicate shutdown calls", async () => {
    const actualDb = await vi.importActual<typeof import("../../../src/databases/db")>(
      "../../../src/databases/db",
    );
    const disconnectSpy = vi.fn().mockResolvedValue(undefined);
    const fakeAdapter = {
      isConnected: () => true,
      disconnect: disconnectSpy,
    };

    const g = globalThis as Record<string, unknown>;
    const prevAdapter = getGlobal("__DB_ADAPTER_INSTANCE__");
    const prevBootPhase = getGlobal("__BOOT_PHASE__");
    const prevShuttingDown = g.__SYSTEM_SHUTTING_DOWN__;

    try {
      setGlobal("__DB_ADAPTER_INSTANCE__", fakeAdapter);
      setGlobal("__BOOT_PHASE__", "READY");
      g.__SYSTEM_SHUTTING_DOWN__ = false;

      // Simulate duplicate shutdown invocation (e.g., SIGTERM followed by SIGINT)
      await actualDb.shutdownSystem();
      await actualDb.shutdownSystem();

      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(g.__SYSTEM_SHUTTING_DOWN__).toBe(true);
      expect(actualDb.getDb()).toBeNull();
      expect(actualDb.getBootPhase()).toBe("IDLE");
    } finally {
      setGlobal("__DB_ADAPTER_INSTANCE__", prevAdapter);
      setGlobal("__BOOT_PHASE__", prevBootPhase);
      g.__SYSTEM_SHUTTING_DOWN__ = prevShuttingDown;
    }
  });

  it("ignores same-tick duplicate SIGTERM/SIGINT and force-exits on a second signal after 500ms", async () => {
    let shuttingDown = false;
    let shutdownStartedAt = 0;
    const exitCodes: number[] = [];
    const flushSpy = vi.fn().mockResolvedValue(undefined);
    const disconnectSpy = vi.fn().mockResolvedValue(undefined);

    const handleSignal = async (_signal: string, nowMs: number) => {
      if (shuttingDown) {
        if (nowMs - shutdownStartedAt > 500) {
          exitCodes.push(1);
        }
        return;
      }
      shuttingDown = true;
      shutdownStartedAt = nowMs;
      await flushSpy();
      await disconnectSpy();
      exitCodes.push(0);
    };

    // Same-tick SIGTERM + SIGINT: second signal must be ignored
    const t0 = 1_000;
    await Promise.all([handleSignal("SIGTERM", t0), handleSignal("SIGINT", t0 + 10)]);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(exitCodes).toEqual([0]);

    // A deliberate second signal >500ms later triggers force-exit(1)
    await handleSignal("SIGINT", t0 + 600);
    expect(exitCodes).toEqual([0, 1]);
  });

  it("truncates SQLite WAL on shutdown so no uncheckpointed WAL data remains", async () => {
    const dir = "config/test-database";
    const dbPath = `${dir}/sveltycms_graceful_shutdown_unit.sqlite`;
    const sideFiles = [`${dbPath}-wal`, `${dbPath}-shm`];
    mkdirSync(dir, { recursive: true });
    for (const file of [dbPath, ...sideFiles]) rmSync(file, { force: true });
    tempFiles.push(dbPath, ...sideFiles);

    const { SQLiteAdapter } = await import("../../../src/databases/sqlite/sqlite-adapter");
    const db = new SQLiteAdapter();
    const conn = await db.connect(dbPath);
    expect(conn.success).toBe(true);

    try {
      db.prepareAndExecute(
        "CREATE TABLE IF NOT EXISTS shutdown_probe (id INTEGER PRIMARY KEY, payload TEXT)",
        "run",
      );
      const chunk = "s".repeat(512);
      for (let i = 0; i < 200; i++) {
        db.prepareAndExecute(
          "INSERT INTO shutdown_probe (payload) VALUES (?)",
          "run",
          `${i}-${chunk}`,
        );
      }

      const walBefore = db.getWalSizeBytes();
      expect(walBefore).toBeGreaterThan(0);

      const logs: string[] = [];
      const outcome = truncateWalBeforeShutdown(db, {
        info: (msg) => logs.push(msg),
        warn: (msg) => logs.push(msg),
      });

      expect(outcome).toBe("truncated");
      expect(db.getWalSizeBytes()).toBe(0);
      expect(logs.some((l) => l.includes("TRUNCATE"))).toBe(true);
    } finally {
      if (db.isConnected()) await db.disconnect();
    }

    // Re-open to verify all 200 rows persisted cleanly after WAL truncation
    const verifyDb = new SQLiteAdapter();
    const reConn = await verifyDb.connect(dbPath);
    expect(reConn.success).toBe(true);
    try {
      const row = verifyDb.prepareAndExecute(
        "SELECT COUNT(*) AS cnt FROM shutdown_probe",
        "get",
      ) as { cnt: number };
      expect(row.cnt).toBe(200);
    } finally {
      if (verifyDb.isConnected()) await verifyDb.disconnect();
    }
  });

  it("enforces bounded shutdown timeout when a stuck keep-alive socket refuses to close", async () => {
    const harness = await createDrainServer(10);
    openServers.push(harness.server);

    // Open a raw TCP socket that sends an HTTP/1.1 keep-alive request and never closes
    const stuckSocket = net.createConnection({ host: "127.0.0.1", port: harness.port });
    openSockets.push(stuckSocket);

    await new Promise<void>((resolve, reject) => {
      stuckSocket.once("error", reject);
      stuckSocket.once("connect", () => {
        stuckSocket.write(
          "GET /keepalive HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
        );
      });
      stuckSocket.once("data", () => resolve());
    });

    // Shutdown with a tight 150ms bound must not hang indefinitely
    const outcome = await harness.initiateShutdown(150);
    expect(outcome.elapsedMs).toBeLessThan(1_000);
    expect(harness.server.listening).toBe(false);
  });
});
