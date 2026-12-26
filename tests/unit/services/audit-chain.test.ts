/**
 * @file tests/unit/services/audit-chain.test.ts
 * @description Audit chain anchor, checkpoint health, and writer verification.
 *
 * WHY: the checkpoint catches a deleted chain tail — unless the actor also
 * deletes the checkpoint row, which sits in the same database. The anchor is
 * written to a filesystem path the database cannot reach, so a chain shortened
 * in the DB still disagrees with it. An empty table has nothing to verify and
 * must stay valid without tamper wording.
 *
 * ### Features:
 * - the anchor is written on every committed checkpoint, atomically
 * - an unwritable anchor is counted and logged, never thrown
 * - verification fails when the anchor head is no longer in the chain, even if
 *   the DB checkpoint was deleted with the tail
 * - no configured anchor (or none on disk yet) is not an integrity failure
 * - an empty chain with a stale checkpoint or anchor stays valid, while a
 *   corrupted non-empty chain still fails verification
 * - checkpoint persistence failures are counted, logged at error level and
 *   reported as unhealthy; a later successful write clears the state
 * - `verifyChain()` carries the same status so the UI can refuse a bare "valid"
 * - writer: appends link tenant-scoped, genesis-anchored chain hashes and
 *   `verifyChain()` agrees with them; tampering breaks verification at that entry
 * - concurrent appends produce exactly one linear chain; a full buffer evicts
 *   the oldest entries and counts them; append stays in the microsecond range
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The global unit setup replaces the audit service with a no-op mock; the writer
// suite exercises the real writer, so opt out before importing it.
vi.unmock("@src/services/security/audit-service");

import type { DatabaseId } from "@src/databases/db-interface";
import { AuditChainService, GENESIS_HASH, resetAuditAnchorCache } from "@src/services/audit-chain";
import { AuditService, AuditEventType } from "@src/services/security/audit-service";
import {
  auditMockDb,
  installAuditRows,
  resetAuditPreferences,
  storedAuditEntry as storedEntry,
  type AuditRow,
} from "./helpers/audit-chain-fixtures";

describe("audit-chain-anchor", () => {
  const HEAD = "b".repeat(64);
  const EMPTY_HEAD = "e".repeat(64);
  let anchorDir = "";

  describe("audit chain independent anchor", () => {
    beforeEach(async () => {
      anchorDir = await mkdtemp(join(tmpdir(), "svelty-audit-anchor-"));
      process.env.AUDIT_ANCHOR_PATH = anchorDir;
      resetAuditAnchorCache();
      resetAuditPreferences();
      installAuditRows([]);
    });

    afterEach(async () => {
      delete process.env.AUDIT_ANCHOR_PATH;
      resetAuditAnchorCache();
      await rm(anchorDir, { recursive: true, force: true });
    });

    it("writes an anchor atomically on every committed checkpoint", async () => {
      const service = new AuditChainService();
      await service.commitCheckpoint("tenant-a", HEAD, 7);

      const raw = await readFile(join(anchorDir, "audit-anchor-tenant-a.json"), "utf8");
      const anchor = JSON.parse(raw);
      expect(anchor).toMatchObject({ headHash: HEAD, entryCount: 7, scope: "tenant-a" });
      expect(anchor.updatedAt).toBeTypeOf("string");

      expect(await service.readAnchor("tenant-a")).toMatchObject({ headHash: HEAD, entryCount: 7 });
      expect(service.getAnchorStatus("tenant-a").healthy).toBe(true);
    });

    it("counts an unwritable anchor instead of failing the write", async () => {
      process.env.AUDIT_ANCHOR_PATH = join(anchorDir, "not-a-directory");
      await writeFile(process.env.AUDIT_ANCHOR_PATH, "occupied");
      resetAuditAnchorCache();

      const service = new AuditChainService();
      await expect(service.commitCheckpoint("tenant-a", HEAD, 3)).resolves.toBeUndefined();

      const status = service.getAnchorStatus("tenant-a");
      expect(status.healthy).toBe(false);
      expect(status.consecutiveFailures).toBe(1);
      expect(status.lastMessage).toBeTruthy();
    });

    it("keeps one anchor file per tenant scope", async () => {
      const service = new AuditChainService();
      await service.commitCheckpoint("tenant-a", "a".repeat(64), 1);
      await service.commitCheckpoint("tenant-b", "c".repeat(64), 2);
      await service.commitCheckpoint(null, "d".repeat(64), 3);

      expect((await service.readAnchor("tenant-a"))?.entryCount).toBe(1);
      expect((await service.readAnchor("tenant-b"))?.entryCount).toBe(2);
      expect((await service.readAnchor(null))?.entryCount).toBe(3);
    });

    it("reports 'present: false' when no anchor exists yet", async () => {
      const service = new AuditChainService();
      const result = await service.verifyChain("tenant-a");

      expect(result.valid).toBe(true);
      expect(result.anchor).toMatchObject({ configured: true, present: false, matched: false });
    });

    it("fails verification when the chain was shortened and the DB checkpoint is gone", async () => {
      const service = new AuditChainService();
      // One chained row survives, so the chain is NOT empty — the anchor is the only
      // remaining evidence that more entries existed. (An empty chain is reported as
      // empty rather than tampered: see the empty-chain suite below.)
      const surviving = await service.append({
        action: "login",
        tenantId: "tenant-a",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await service.commitCheckpoint("tenant-a", HEAD, 9);
      // The actor deleted the newest rows *and* the checkpoint row; the anchor survives.
      resetAuditPreferences();
      installAuditRows([surviving]);

      const result = await service.verifyChain("tenant-a");

      expect(result.valid).toBe(false);
      expect(result.anchor).toMatchObject({ present: true, expectedHead: HEAD, matched: false });
      expect(result.details?.some((line) => line.includes("anchor head"))).toBe(true);
    });

    it("does not report tampering for an empty chain with a surviving anchor", async () => {
      const service = new AuditChainService();
      await service.commitCheckpoint("tenant-a", HEAD, 9);
      // A reset (fresh database, same install directory) leaves the anchor behind.
      installAuditRows([]);

      const result = await service.verifyChain("tenant-a");

      expect(result.valid).toBe(true);
      expect(result.totalEntries).toBe(0);
      expect(result.brokenAt).toBeNull();
      expect(result.anchor).toMatchObject({ present: true, expectedHead: HEAD, matched: false });
      const details = (result.details ?? []).join(" ").toLowerCase();
      expect(details).toContain("empty");
      expect(details).not.toContain("tamper");
      expect(details).not.toContain("truncat");
    });
  });

  describe("audit chain — empty chain", () => {
    beforeEach(() => {
      delete process.env.AUDIT_ANCHOR_PATH;
      resetAuditAnchorCache();
      resetAuditPreferences();
      installAuditRows([]);
    });

    it("reports an empty chain as valid when no checkpoint exists", async () => {
      const result = await new AuditChainService().verifyChain("tenant-fresh");

      expect(result.valid).toBe(true);
      expect(result.totalEntries).toBe(0);
      expect(result.tamperedEntries).toBe(0);
      expect(result.brokenAt).toBeNull();
      expect(result.checkpoint).toBeNull();
      expect(result.details).toBeUndefined();
      expect(result.anchor?.present).toBe(false);
    });

    it("keeps a stale checkpoint from a reset chain out of the tamper verdict", async () => {
      auditMockDb().system.preferences.get = vi.fn(async () => ({
        success: true,
        data: {
          headHash: EMPTY_HEAD,
          entryCount: 12,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      }));

      const result = await new AuditChainService().verifyChain("tenant-reset");

      expect(result.valid).toBe(true);
      expect(result.totalEntries).toBe(0);
      expect(result.tamperedEntries).toBe(0);
      expect(result.brokenAt).toBeNull();
      expect(result.checkpoint).toMatchObject({
        expectedEntries: 12,
        foundEntries: 0,
        expectedHead: EMPTY_HEAD,
        matched: false,
      });

      const details = (result.details ?? []).join(" ").toLowerCase();
      expect(details).toContain("empty");
      expect(details).not.toContain("tamper");
      expect(details).not.toContain("truncat");
    });

    it("still fails a non-empty chain whose payload was corrupted", async () => {
      const chain = new AuditChainService();
      installAuditRows([]);
      const first = await chain.append({
        action: "login",
        tenantId: "tenant-tamper",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      const second = await chain.append({
        action: "update",
        tenantId: "tenant-tamper",
        timestamp: "2026-01-01T00:00:01.000Z",
      });

      // The second row's stored chainHash no longer matches its payload.
      installAuditRows([first, { ...second, action: "deleted" }]);

      const result = await chain.verifyChain("tenant-tamper");

      expect(result.valid).toBe(false);
      expect(result.totalEntries).toBe(2);
      expect(result.tamperedEntries).toBe(1);
      expect(result.brokenAt).toBe(2);
      expect(result.details?.[0]).toContain("Entry #2");
    });
  });
});

describe("audit-chain-checkpoint-health", () => {
  const db = auditMockDb();
  const HEAD = "a".repeat(64);

  describe("audit chain checkpoint health", () => {
    beforeEach(() => {
      resetAuditPreferences();
      installAuditRows([]);
    });

    it("reports healthy before any failure", () => {
      const service = new AuditChainService();
      expect(service.getCheckpointStatus("tenant-a")).toEqual({
        healthy: true,
        consecutiveFailures: 0,
        lastFailureAt: null,
        lastMessage: null,
      });
    });

    it("counts consecutive failures instead of only warning", async () => {
      const service = new AuditChainService();
      db.system.preferences.set = vi.fn(async () => ({ success: false, message: "disk full" }));

      await service.commitCheckpoint("tenant-a", HEAD, 3);
      await service.commitCheckpoint("tenant-a", HEAD, 2);

      const status = service.getCheckpointStatus("tenant-a");
      expect(status.healthy).toBe(false);
      expect(status.consecutiveFailures).toBe(2);
      expect(status.lastMessage).toBe("disk full");
      expect(status.lastFailureAt).toBeTruthy();
    });

    it("clears the state on the next successful write", async () => {
      const service = new AuditChainService();
      db.system.preferences.set = vi.fn(async () => ({ success: false, message: "unavailable" }));
      await service.commitCheckpoint("tenant-a", HEAD, 1);
      expect(service.getCheckpointStatus("tenant-a").healthy).toBe(false);

      db.system.preferences.set = vi.fn(async () => ({ success: true }));
      await service.commitCheckpoint("tenant-a", HEAD, 1);
      expect(service.getCheckpointStatus("tenant-a").healthy).toBe(true);
    });

    it("keeps tenant state separate", async () => {
      const service = new AuditChainService();
      db.system.preferences.set = vi.fn(async (_key: string, _value: unknown, options: unknown) => {
        const tenantId = (options as { tenantId?: string } | undefined)?.tenantId;
        return tenantId === "tenant-b" ? { success: false, message: "locked" } : { success: true };
      });

      await service.commitCheckpoint("tenant-a", HEAD, 1);
      await service.commitCheckpoint("tenant-b", HEAD, 1);

      expect(service.getCheckpointStatus("tenant-a").healthy).toBe(true);
      expect(service.getCheckpointStatus("tenant-b").healthy).toBe(false);
    });

    it("carries the status into the verification result", async () => {
      const service = new AuditChainService();
      db.system.preferences.set = vi.fn(async () => ({ success: false, message: "read-only" }));
      await service.commitCheckpoint("tenant-a", HEAD, 4);

      const result = await service.verifyChain("tenant-a");

      expect(result.valid).toBe(true);
      expect(result.checkpointPersistence).toMatchObject({
        healthy: false,
        consecutiveFailures: 1,
        lastMessage: "read-only",
      });
    });
  });
});

describe("audit-chain-writer", () => {
  interface FakeStore {
    rows: AuditRow[];
  }

  /** The global mock adapter is the object `audit-chain`/`audit-service` import. */
  const db = auditMockDb();

  /**
   * In-memory stand-in for the `auditLogs` table. Sorting mirrors the verifier's
   * query (`timestamp asc|desc`) and is stable, so rows written in one
   * millisecond keep their insertion order — the same assumption the writer makes
   * via the per-ms timestamp cache.
   */
  function installFakeStore(): FakeStore {
    const store: FakeStore = { rows: [] };

    db.crud.findMany = vi.fn(async (_collection: string, filter: unknown, options: unknown) => {
      const filterRecord = (filter ?? {}) as { tenantId?: string };
      const opts = (options ?? {}) as {
        sort?: Record<string, unknown>;
        limit?: number;
      };
      let rows = store.rows.filter(
        (row) => !filterRecord.tenantId || row.tenantId === filterRecord.tenantId,
      );
      const direction = opts.sort?.timestamp;
      if (direction !== undefined) {
        const desc = direction === "desc" || direction === -1;
        rows = [...rows].sort((a, b) => {
          if (a.timestamp === b.timestamp) return 0;
          const less = String(a.timestamp) < String(b.timestamp);
          return (less ? -1 : 1) * (desc ? -1 : 1);
        });
      }
      return { success: true, data: rows.slice(0, opts.limit ?? rows.length) };
    });

    db.crud.insertMany = vi.fn(async (_collection: string, entries: AuditRow[]) => {
      for (const entry of entries) {
        // Copy like a real adapter round-trip would (no shared references).
        store.rows.push({ ...entry, details: { ...(entry.details as AuditRow) } });
      }
      return { success: true, data: entries };
    });

    db.crud.insert = vi.fn(async () => ({ success: true, data: {} }));

    return store;
  }

  describe("audit chain writer (AuditService.log → AuditChainService → verifyChain)", () => {
    beforeEach(() => {
      // Default: an enabled, async audit pipeline.
      delete process.env.DISABLE_AUDIT_LOGS;
      delete process.env.AUDIT_CHAIN_SYNC;
      installFakeStore();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("appends three entries and verifyChain() accepts the chain", async () => {
      const store = installFakeStore();
      const chain = new AuditChainService();

      const first = await chain.append(
        storedEntry("login", "tenant-a", "2026-01-01T00:00:00.000Z"),
      );
      const second = await chain.append(
        storedEntry("update", "tenant-a", "2026-01-01T00:00:01.000Z"),
      );
      const third = await chain.append(
        storedEntry("logout", "tenant-a", "2026-01-01T00:00:02.000Z"),
      );

      expect(first.previousHash).toBe(GENESIS_HASH);
      expect(second.previousHash).toBe(first.chainHash);
      expect(third.previousHash).toBe(second.chainHash);
      for (const entry of [first, second, third]) {
        expect(entry.chainHash).toMatch(/^[0-9a-f]{64}$/);
      }

      // Persist through the same adapter call AuditService.flush() uses, then
      // verify from what the database would return — not from the return values.
      await db.crud.insertMany("auditLogs", [first, second, third]);
      expect(store.rows).toHaveLength(3);

      const result = await chain.verifyChain("tenant-a");
      expect(result.valid).toBe(true);
      expect(result.brokenAt).toBeNull();
      expect(result.totalEntries).toBe(3);
      expect(result.tamperedEntries).toBe(0);
    });

    it("fails verification at the tampered entry index when a payload changes", async () => {
      const store = installFakeStore();
      const chain = new AuditChainService();

      // Use the real writer so the test also covers `AuditService.log()`.
      const service = new AuditService({ flushIntervalMs: 60_000, microBatchMs: 60_000 });
      try {
        for (const action of ["login", "update", "logout"]) {
          await service.log(
            action,
            { id: "usr_1" as DatabaseId, email: "admin@example.com", role: "admin" },
            { type: "auth", id: "auth_1" as DatabaseId },
            AuditEventType.USER_LOGIN,
            "low",
            { session: action },
            "tenant-a" as DatabaseId,
          );
        }
        await service.flush();
      } finally {
        await service.shutdown();
      }

      expect(store.rows).toHaveLength(3);
      expect((await chain.verifyChain("tenant-a")).valid).toBe(true);

      // Tamper with the SECOND entry's payload only; its stored chainHash no
      // longer matches the canonical payload.
      store.rows[1].details = { session: "forged" };

      const result = await chain.verifyChain("tenant-a");
      expect(result.valid).toBe(false);
      expect(result.brokenAt).toBe(2);
      expect(result.tamperedEntries).toBe(1);
      expect(result.details?.[0]).toContain("Entry #2");
    });

    it("50 concurrent appends form one linear chain with no duplicate previousHash", async () => {
      installFakeStore();
      const chain = new AuditChainService();
      const CONCURRENCY = 50;
      // Same millisecond: the audit writer caches timestamps per ms, so this is
      // the realistic shape and it makes the persisted order unambiguous.
      const timestamp = "2026-02-02T00:00:00.000Z";

      const entries = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, i) =>
          chain.append(storedEntry(`concurrent_${i}`, "tenant-c", timestamp, { i })),
        ),
      );

      const previousHashes = entries.map((entry) => entry.previousHash as string);
      expect(new Set(previousHashes).size).toBe(CONCURRENCY);
      expect(previousHashes.filter((hash) => hash === GENESIS_HASH)).toHaveLength(1);
      expect(new Set(entries.map((entry) => entry.chainHash)).size).toBe(CONCURRENCY);

      // Walk the links: every chainHash except the last must be some entry's
      // previousHash, and the walk must visit every entry exactly once.
      const byPrevious = new Map(entries.map((entry) => [entry.previousHash as string, entry]));
      const ordered: typeof entries = [];
      let cursor = GENESIS_HASH;
      while (byPrevious.has(cursor) && ordered.length <= CONCURRENCY) {
        const next = byPrevious.get(cursor)!;
        ordered.push(next);
        cursor = next.chainHash as string;
      }
      expect(ordered).toHaveLength(CONCURRENCY);

      for (const entry of ordered) {
        await db.crud.insertMany("auditLogs", [entry]);
      }
      const result = await chain.verifyChain("tenant-c");
      expect(result.valid).toBe(true);
      expect(result.totalEntries).toBe(CONCURRENCY);
      expect(result.tamperedEntries).toBe(0);
    });

    it("drops the oldest entries when the buffer is full and counts every drop", async () => {
      installFakeStore();
      const service = new AuditService({
        maxBufferSize: 100, // never auto-flush during the test
        maxTotalBuffer: 3,
        flushIntervalMs: 60_000,
        microBatchMs: 60_000,
      });

      try {
        for (let i = 0; i < 5; i++) {
          await service.log(
            `overflow_${i}`,
            { id: `usr_${i}` as DatabaseId, email: "admin@example.com" },
            { type: "test", id: `res_${i}` as DatabaseId },
            AuditEventType.DATA_EXPORT,
            "low",
            {},
            "tenant-d" as DatabaseId,
          );
        }

        const buffered = (service as unknown as { buffer: Array<{ action: string }> }).buffer;
        expect(buffered.map((entry) => entry.action)).toEqual([
          "overflow_2",
          "overflow_3",
          "overflow_4",
        ]);
        expect(service.getDroppedEntryCount()).toBe(2);
      } finally {
        await service.shutdown();
      }
    });

    it("keeps tenants on separate chains (no cross-tenant previousHash)", async () => {
      installFakeStore();
      const chain = new AuditChainService();

      const a1 = await chain.append(storedEntry("a1", "tenant-x", "2026-04-04T00:00:00.000Z"));
      const b1 = await chain.append(storedEntry("b1", "tenant-y", "2026-04-04T00:00:00.000Z"));
      const a2 = await chain.append(storedEntry("a2", "tenant-x", "2026-04-04T00:00:01.000Z"));

      expect(a1.previousHash).toBe(GENESIS_HASH);
      expect(b1.previousHash).toBe(GENESIS_HASH);
      expect(a2.previousHash).toBe(a1.chainHash);

      for (const entry of [a1, b1, a2]) {
        await db.crud.insertMany("auditLogs", [entry]);
      }
      expect((await chain.verifyChain("tenant-x")).valid).toBe(true);
      expect((await chain.verifyChain("tenant-y")).valid).toBe(true);

      // An untenanted verification must not swallow tenanted rows.
      const global = await chain.verifyChain();
      expect(global.valid).toBe(true);
      expect(global.totalEntries).toBe(0);
    });

    it("keeps the append hot path in the microsecond range (100k iterations)", async () => {
      installFakeStore();
      const chain = new AuditChainService();
      const tenantId = "tenant-perf";
      const timestamp = "2026-03-03T00:00:00.000Z";

      // Warm the per-tenant head cache so the measurement is the steady state,
      // not one DB round-trip.
      await chain.append(storedEntry("warmup", tenantId, timestamp));

      const ITERATIONS = 100_000;
      const start = process.hrtime.bigint();
      for (let i = 0; i < ITERATIONS; i++) {
        await chain.append(storedEntry("perf", tenantId, timestamp, { i }));
      }
      const elapsedNs = Number(process.hrtime.bigint() - start);
      const usPerEntry = elapsedNs / 1000 / ITERATIONS;

      console.log(
        `[audit-chain] append cost: ${usPerEntry.toFixed(3)} µs/entry (${ITERATIONS} iterations, ${(elapsedNs / 1e6).toFixed(1)} ms total)`,
      );

      // Generous ceiling: this guards against a DB round-trip (or async crypto)
      // creeping back onto the hot path; the measured value is far lower.
      expect(usPerEntry).toBeLessThan(250);
    }, 120_000);
  });
});
