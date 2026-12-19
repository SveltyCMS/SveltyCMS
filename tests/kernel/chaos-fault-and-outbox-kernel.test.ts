/**
 * @file tests/kernel/chaos-fault-and-outbox-kernel.test.ts
 * @description Production Chaos, Fault-Injection, Transaction Rollback, Outbox/Job Resilience,
 * and Full BackupService Round-Trip Kernel Test Suite on real `:memory:` SQLite.
 *
 * Features:
 * - Full `BackupService` round-trip (plaintext + `SCHB3`-encrypted) with tamper detection and recovery
 * - Mid-transaction fault injection proving atomic rollback with zero partial/orphan rows
 * - `OutboxService` delivery, exponential backoff retries, DLQ exhaustion, and idempotency
 * - `WebhookCircuitBreaker` state machine (closed → open → half-open → closed) & origin isolation
 * - `JobQueueService` enqueue, retry backoff, permanent failure isolation, and stale-job reaping
 */

import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKernelHarness, unwrapResult, type KernelHarness } from "./kernel-harness";
import { backupService } from "@src/services/core/backup-service";
import {
  OUTBOX_COLLECTION,
  OUTBOX_MAX_ATTEMPTS,
  isOutboxEventReady,
  outboxBackoffMs,
  outboxService,
  type OutboxEvent,
} from "@src/services/outbox/outbox-service";
import { pubSub } from "@src/services/background/pub-sub";
import { jobQueue } from "@src/services/background/jobs/job-queue-service";
import {
  WEBHOOK_BREAKER_OPEN_MS,
  WEBHOOK_BREAKER_THRESHOLD,
  beforeWebhookRequest,
  recordWebhookFailure,
  recordWebhookSuccess,
  resetWebhookCircuitBreaker,
} from "@src/services/background/jobs/webhook-circuit-breaker";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import type { BaseEntity, DatabaseId, Job } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";

const CHAOS_COLLECTION_ID = "chaos_articles";

const CHAOS_ARTICLES_SCHEMA: Schema = {
  _id: CHAOS_COLLECTION_ID,
  name: CHAOS_COLLECTION_ID,
  label: "Chaos Articles",
  status: "published",
  fields: [
    {
      label: "Title",
      db_fieldName: "title",
      widget: { Name: "Input" },
      required: true,
    },
    {
      label: "Body",
      db_fieldName: "body",
      widget: { Name: "Input" },
    },
    {
      label: "Metadata",
      db_fieldName: "metadata",
      widget: { Name: "Input" },
    },
  ],
} as unknown as Schema;

interface ChaosArticleRow extends BaseEntity {
  title: string;
  body?: string;
  metadata?: Record<string, unknown>;
}

interface ContentNodeSeed extends BaseEntity {
  name: string;
  path: string;
  nodeType: string;
  order: number;
}

/** Polls a predicate until it returns truthy or times out (no fixed sleeps). */
async function waitUntil<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe("Production Chaos, Fault-Injection, Outbox/Job Resilience & BackupService Kernel", () => {
  let harness: KernelHarness;
  let tmpBackupDir: string;

  beforeAll(async () => {
    outboxService.stopPolling();
    jobQueue.stopPolling();
    tmpBackupDir = mkdtempSync(path.join(os.tmpdir(), "svelty-chaos-"));
    harness = await createKernelHarness({
      schemas: [CHAOS_ARTICLES_SCHEMA],
      bindGlobals: true,
    });
  });

  afterAll(async () => {
    outboxService.stopPolling();
    jobQueue.stopPolling();
    await harness.dispose();
    rmSync(tmpBackupDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Full BackupService Round-Trip on Real SQLite (Plaintext + SCHB3)
  // =========================================================================
  describe("1. BackupService Round-Trip (Plaintext + SCHB3-Encrypted)", () => {
    beforeEach(async () => {
      // Clear collection rows and content_nodes before each backup test
      await harness.adapter.crud.deleteMany(CHAOS_COLLECTION_ID, {}, { confirmWipe: true });
      await harness.adapter.crud.deleteMany<ContentNodeSeed>(
        "content_nodes",
        { name: CHAOS_COLLECTION_ID },
        { confirmWipe: true },
      );

      // Register collection node so BackupService.getExportableCollections() discovers it
      const nodeRes = await harness.adapter.crud.insert<ContentNodeSeed>("content_nodes", {
        name: CHAOS_COLLECTION_ID,
        path: `/${CHAOS_COLLECTION_ID}`,
        nodeType: "collection",
        order: 0,
      });
      unwrapResult(nodeRes, "seed content_nodes");

      // Seed real entries with Unicode + nested JSON
      await harness.createEntry(CHAOS_COLLECTION_ID, {
        title: "Überschrift 日本語 🚀",
        body: "Resilience test entry #1 with café & naïve accents",
        metadata: {
          nested: { tags: ["chaos", "backup", "日本語"], score: 99.5, active: true },
        },
      });
      await harness.createEntry(CHAOS_COLLECTION_ID, {
        title: "Second Entry — العربية",
        body: "Resilience test entry #2",
        metadata: {
          nested: { tags: ["recovery"], levels: [1, 2, 3] },
        },
      });

      // Seed system_preferences: one exportable setting + one secret setting that MUST be excluded
      await harness.adapter.system.preferences.set("SITE_DISPLAY_TITLE", "SveltyCMS Chaos Kernel", {
        scope: "system",
        tenantId: "global" as DatabaseId,
      });
      await harness.adapter.system.preferences.set(
        "JWT_SECRET_TOKEN",
        "super-secret-must-never-export",
        { scope: "system", tenantId: "global" as DatabaseId },
      );
    });

    it("completes plaintext backup → validate → tamper detection → wipe → restore round-trip", async () => {
      const created = await backupService.createBackup({
        storageDir: tmpBackupDir,
        label: "chaos-plaintext-rt",
        tenantId: "global",
        userId: harness.defaultUser._id,
        background: false,
      });

      expect(created.success).toBe(true);
      expect(created.backupPath).toBeDefined();
      expect(created.manifest).toBeDefined();
      expect(created.manifest?.resources.entries).toBeGreaterThanOrEqual(2);
      expect(created.manifest?.resources.settings).toBeGreaterThanOrEqual(1);

      const backupPath = created.backupPath as string;

      // Verify secrets were stripped from settings.json
      const settingsRaw = await fs.readFile(
        path.join(backupPath, "database", "settings.json"),
        "utf-8",
      );
      const exportedSettings = JSON.parse(settingsRaw) as Record<string, unknown>;
      expect(exportedSettings["SITE_DISPLAY_TITLE"]).toBe("SveltyCMS Chaos Kernel");
      expect(exportedSettings["JWT_SECRET_TOKEN"]).toBeUndefined();

      // Validate intact backup
      const validation = await backupService.validateBackup(backupPath, {
        storageDir: tmpBackupDir,
      });
      expect(validation.valid).toBe(true);
      expect(validation.checksumsValid).toBe(true);
      expect(validation.adapterMatch).toBe(true);
      expect(validation.errors).toEqual([]);

      // Plan restore before mutating
      const planResult = await backupService.createRestorePlan(backupPath, {
        storageDir: tmpBackupDir,
        tenantId: "global",
      });
      expect(planResult.success).toBe(true);
      expect(planResult.plan?.collections.some((c) => c.collection === CHAOS_COLLECTION_ID)).toBe(
        true,
      );

      // Wipe live entries and corrupt live setting
      await harness.adapter.crud.deleteMany(CHAOS_COLLECTION_ID, {}, { confirmWipe: true });
      await harness.adapter.system.preferences.set("SITE_DISPLAY_TITLE", "CORRUPTED_BY_DISASTER", {
        scope: "system",
        tenantId: "global" as DatabaseId,
      });

      expect(await harness.countEntries(CHAOS_COLLECTION_ID)).toBe(0);

      // Restore from plaintext backup
      const restored = await backupService.restoreBackup(backupPath, {
        confirmed: true,
        storageDir: tmpBackupDir,
        tenantId: "global",
        userId: harness.defaultUser._id,
        background: false,
      });
      expect(restored.success).toBe(true);

      // Assert 100% data recovery (entries + Unicode + nested JSON + settings)
      const recoveredRes = await harness.adapter.crud.findMany(CHAOS_COLLECTION_ID, {});
      const recoveredRows = unwrapResult(
        recoveredRes,
        "read restored entries",
      ) as unknown as ChaosArticleRow[];
      expect(recoveredRows).toHaveLength(2);

      const unicodeRow = recoveredRows.find((r) => r.title === "Überschrift 日本語 🚀");
      expect(unicodeRow).toBeDefined();
      expect(unicodeRow?.body).toContain("café & naïve");
      expect(unicodeRow?.metadata).toEqual({
        nested: { tags: ["chaos", "backup", "日本語"], score: 99.5, active: true },
      });

      const arabicRow = recoveredRows.find((r) => r.title === "Second Entry — العربية");
      expect(arabicRow).toBeDefined();
      expect(arabicRow?.metadata).toEqual({
        nested: { tags: ["recovery"], levels: [1, 2, 3] },
      });

      const prefRes = await harness.adapter.system.preferences.get("SITE_DISPLAY_TITLE", {
        scope: "system",
        tenantId: "global" as DatabaseId,
      });
      expect(unwrapResult(prefRes, "read restored setting")).toBe("SveltyCMS Chaos Kernel");

      // Tamper 1 byte in the backed-up .ndjson file and assert fail-closed validation
      const ndjsonPath = path.join(
        backupPath,
        "database",
        "collections",
        `${CHAOS_COLLECTION_ID}.ndjson`,
      );
      const originalBytes = await fs.readFile(ndjsonPath);
      const tamperedBytes = Buffer.from(originalBytes);
      tamperedBytes[0] = tamperedBytes[0] ^ 0x01;
      await fs.writeFile(ndjsonPath, tamperedBytes);

      const tamperedValidation = await backupService.validateBackup(backupPath, {
        storageDir: tmpBackupDir,
      });
      expect(tamperedValidation.valid).toBe(false);
      expect(tamperedValidation.checksumsValid).toBe(false);
      expect(tamperedValidation.errors.length).toBeGreaterThan(0);
    });

    it("creates SCHB3-encrypted backup, validates with key, decrypts collections, and fails closed on 1-byte tamper", async () => {
      const encryptionKey = "chaos-kernel-strong-aes256-gcm-key-2026!";

      const created = await backupService.createBackup({
        storageDir: tmpBackupDir,
        label: "chaos-encrypted-rt",
        tenantId: "global",
        userId: harness.defaultUser._id,
        encryptionKey,
        background: false,
      });

      expect(created.success).toBe(true);
      expect(created.backupPath).toBeDefined();
      const backupPath = created.backupPath as string;

      // Confirm on-disk manifest uses SCHB3 v3 envelope magic
      const manifestDiskBytes = await fs.readFile(path.join(backupPath, "manifest.json"));
      expect(manifestDiskBytes.subarray(0, 5).toString("ascii")).toBe("SCHB3");

      // Validate with correct encryptionKey
      const validation = await backupService.validateBackup(backupPath, {
        storageDir: tmpBackupDir,
        encryptionKey,
      });
      expect(validation.valid).toBe(true);
      expect(validation.checksumsValid).toBe(true);
      expect(validation.errors).toEqual([]);

      // Validate with wrong key must fail closed
      const wrongKeyValidation = await backupService.validateBackup(backupPath, {
        storageDir: tmpBackupDir,
        encryptionKey: "wrong-key-must-fail-closed",
      });
      expect(wrongKeyValidation.valid).toBe(false);

      // Decrypt and verify collection entries round-trip cleanly
      const decryptedCollections = await backupService.readBackupCollections(backupPath, {
        storageDir: tmpBackupDir,
        decryptionKey: encryptionKey,
        collections: [CHAOS_COLLECTION_ID],
      });
      expect(decryptedCollections).toHaveLength(1);
      expect(decryptedCollections[0].entries).toHaveLength(2);
      expect(decryptedCollections[0].entries.some((e) => e.title === "Überschrift 日本語 🚀")).toBe(
        true,
      );

      // Tamper 1 byte in encrypted .ndjson and assert checksumsValid: false
      const encryptedNdjsonPath = path.join(
        backupPath,
        "database",
        "collections",
        `${CHAOS_COLLECTION_ID}.ndjson`,
      );
      const rawEnc = await fs.readFile(encryptedNdjsonPath);
      const tamperedEnc = Buffer.from(rawEnc);
      tamperedEnc[tamperedEnc.length - 1] = tamperedEnc[tamperedEnc.length - 1] ^ 0xff;
      await fs.writeFile(encryptedNdjsonPath, tamperedEnc);

      const tamperedValidation = await backupService.validateBackup(backupPath, {
        storageDir: tmpBackupDir,
        encryptionKey,
      });
      expect(tamperedValidation.valid).toBe(false);
      expect(tamperedValidation.checksumsValid).toBe(false);
    });
  });

  // =========================================================================
  // 2. Mid-Transaction Rollback & Atomicity Under Fault Injection
  // =========================================================================
  describe("2. Mid-Transaction Rollback & Atomicity Under Fault Injection", () => {
    beforeEach(async () => {
      await harness.adapter.crud.deleteMany(CHAOS_COLLECTION_ID, {}, { confirmWipe: true });
      await harness.adapter.crud.deleteMany(
        OUTBOX_COLLECTION,
        {},
        { confirmWipe: true, ...withSystemScope("scheduler") },
      );
    });

    it("rolls back all inserts and updates with zero partial/orphan rows when step 3 throws", async () => {
      const baseline = await harness.createEntry<ChaosArticleRow>(CHAOS_COLLECTION_ID, {
        title: "Baseline Before Tx",
        body: "Untouched",
      });

      const txResult = await harness.adapter.transaction(async (trx) => {
        // Step 1: Insert a new row inside the transaction
        const ins = await harness.adapter.crud.insert<ChaosArticleRow>(
          CHAOS_COLLECTION_ID,
          { title: "Orphan Row That Must Vanish", body: "Should roll back" },
          { transaction: trx },
        );
        unwrapResult(ins, "tx step 1 insert");

        // Step 2: Update the baseline row inside the transaction
        const upd = await harness.adapter.crud.update<ChaosArticleRow>(
          CHAOS_COLLECTION_ID,
          baseline._id as DatabaseId,
          { title: "Mutated Inside Aborted Tx" },
          { transaction: trx },
        );
        unwrapResult(upd, "tx step 2 update");

        // Step 3: Inject fatal mid-transaction fault
        throw new Error("INJECTED_CHAOS_TX_FAULT");
      });

      expect(txResult.success).toBe(false);

      // Verify zero orphan rows and baseline row is completely intact
      const allRes = await harness.adapter.crud.findMany(CHAOS_COLLECTION_ID, {});
      const rows = unwrapResult(allRes, "post-rollback query") as unknown as ChaosArticleRow[];
      expect(rows).toHaveLength(1);
      expect(rows[0]._id).toBe(baseline._id);
      expect(rows[0].title).toBe("Baseline Before Tx");
      expect(rows[0].body).toBe("Untouched");
    });

    it("commits multi-table writes (collection + outbox) atomically on success and rolls both back on fault", async () => {
      // Atomic success across collection + outbox
      const commitRes = await harness.adapter.transaction(async (trx) => {
        const created = unwrapResult(
          await harness.adapter.crud.insert<ChaosArticleRow>(
            CHAOS_COLLECTION_ID,
            { title: "Atomic Commit Row", body: "Committed with outbox" },
            { transaction: trx },
          ),
          "atomic insert",
        );

        const emitted = unwrapResult(
          await outboxService.emit(
            "entry:create",
            "entry",
            created._id,
            { title: created.title },
            null,
            { transaction: trx },
          ),
          "atomic outbox emit",
        );

        return { success: true as const, data: { entryId: created._id, eventId: emitted._id } };
      });

      expect(commitRes.success).toBe(true);
      expect(await harness.countEntries(CHAOS_COLLECTION_ID)).toBe(1);
      const outboxAfterCommit = unwrapResult(
        await harness.adapter.crud.findMany(OUTBOX_COLLECTION, {}, withSystemScope("scheduler")),
        "outbox after commit",
      );
      expect(outboxAfterCommit).toHaveLength(1);

      // Atomic rollback across collection + outbox
      const abortRes = await harness.adapter.transaction(async (trx) => {
        const created = unwrapResult(
          await harness.adapter.crud.insert<ChaosArticleRow>(
            CHAOS_COLLECTION_ID,
            { title: "Aborted Multi-Table Row", body: "Must not persist" },
            { transaction: trx },
          ),
          "aborted insert",
        );

        unwrapResult(
          await outboxService.emit(
            "entry:create",
            "entry",
            created._id,
            { title: created.title },
            null,
            { transaction: trx },
          ),
          "aborted outbox emit",
        );

        throw new Error("MULTI_TABLE_CHAOS_ABORT");
      });

      expect(abortRes.success).toBe(false);
      // Counts must remain at 1 (from the committed tx only)
      expect(await harness.countEntries(CHAOS_COLLECTION_ID)).toBe(1);
      const outboxAfterAbort = unwrapResult(
        await harness.adapter.crud.findMany(OUTBOX_COLLECTION, {}, withSystemScope("scheduler")),
        "outbox after abort",
      );
      expect(outboxAfterAbort).toHaveLength(1);
    });
  });

  // =========================================================================
  // 3. OutboxService Transactional Delivery, Retries & Dead-Letter Queue (DLQ)
  // =========================================================================
  describe("3. OutboxService Delivery, Exponential Backoff & DLQ", () => {
    beforeEach(async () => {
      // Flush and drain any buffered/in-flight outbox work from earlier tests
      // before wiping the table so no background kick races with processBatch().
      await outboxService.waitForIdle();
      await outboxService.processBatch(100);
      await outboxService.waitForIdle();
      await harness.adapter.crud.deleteMany(
        OUTBOX_COLLECTION,
        {},
        { confirmWipe: true, ...withSystemScope("scheduler") },
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("increments retries with backoff on failure and transitions to DLQ (failed) after max attempts", async () => {
      // Insert a pending event directly via transactional emit
      const emitTx = await harness.adapter.transaction<OutboxEvent>(async (trx) =>
        outboxService.emit("chaos.dlq.test", "entry", "agg-dlq-1", { step: "dlq" }, null, {
          transaction: trx,
        }),
      );
      const event = unwrapResult(emitTx, "tx emit dlq event");

      // Inject persistent delivery failure via pubSub.publish
      vi.spyOn(pubSub, "publish").mockRejectedValue(new Error("DOWNSTREAM_BROKER_UNAVAILABLE"));

      let simulatedNow = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => simulatedNow);

      for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt++) {
        // Advance clock past the exponential backoff window before each retry
        if (attempt > 1) {
          simulatedNow += outboxBackoffMs(attempt - 1) + 2000;
        }

        const batch = await outboxService.processBatch(10);
        expect(batch.processed).toBe(1);
        expect(batch.failed).toBe(1);
        expect(batch.delivered).toBe(0);

        const rowRes = await harness.adapter.crud.findOne(
          OUTBOX_COLLECTION,
          { _id: event._id as DatabaseId },
          withSystemScope("scheduler"),
        );
        const row = unwrapResult(rowRes, "read outbox row") as unknown as OutboxEvent;
        expect(row.attempts).toBe(attempt);
        expect(row.lastError).toContain("DOWNSTREAM_BROKER_UNAVAILABLE");

        if (attempt < OUTBOX_MAX_ATTEMPTS) {
          expect(row.status).toBe("pending");
          const rowUpdatedMs = Date.parse(row.updatedAt);
          // Immediately after failure, event must be in backoff cooldown
          expect(isOutboxEventReady(row, rowUpdatedMs)).toBe(false);
          // After backoff elapses, event is ready again
          expect(isOutboxEventReady(row, rowUpdatedMs + outboxBackoffMs(attempt) + 100)).toBe(true);
        } else {
          // Exhausted max attempts → permanently failed (DLQ)
          expect(row.status).toBe("failed");
        }
      }

      nowSpy.mockRestore();

      // Subsequent batch must NOT re-process DLQ (failed) events
      const afterDlq = await outboxService.processBatch(10);
      expect(afterDlq).toEqual({ processed: 0, delivered: 0, failed: 0 });
    });

    it("delivers pending events idempotently with zero duplicate deliveries", async () => {
      const deliveredIds: string[] = [];
      vi.spyOn(pubSub, "publish").mockImplementation(async (_channel, payload) => {
        const data = payload as { eventId?: string };
        if (data?.eventId) deliveredIds.push(data.eventId);
      });

      const emitTx = await harness.adapter.transaction<OutboxEvent>(async (trx) =>
        outboxService.emit("chaos.success.test", "entry", "agg-ok-1", { ok: true }, null, {
          transaction: trx,
        }),
      );
      const event = unwrapResult(emitTx, "tx emit success event");

      const firstPass = await outboxService.processBatch(10);
      expect(firstPass).toEqual({ processed: 1, delivered: 1, failed: 0 });
      expect(deliveredIds).toEqual([event._id]);

      const rowRes = await harness.adapter.crud.findOne(
        OUTBOX_COLLECTION,
        { _id: event._id as DatabaseId },
        withSystemScope("scheduler"),
      );
      const row = unwrapResult(rowRes, "read delivered outbox row") as unknown as OutboxEvent;
      expect(row.status).toBe("delivered");
      expect(row.deliveredAt).toBeDefined();

      // Second pass must be a no-op (idempotent, no duplicate delivery)
      const secondPass = await outboxService.processBatch(10);
      expect(secondPass).toEqual({ processed: 0, delivered: 0, failed: 0 });
      expect(deliveredIds).toHaveLength(1);
    });
  });

  // =========================================================================
  // 4. JobQueueService & WebhookCircuitBreaker Fault Isolation
  // =========================================================================
  describe("4. WebhookCircuitBreaker & JobQueueService Fault Isolation", () => {
    beforeEach(async () => {
      resetWebhookCircuitBreaker();
      await harness.adapter.crud.deleteMany(
        "system_jobs",
        {},
        { confirmWipe: true, ...withSystemScope("scheduler") },
      );
    });

    afterEach(() => {
      resetWebhookCircuitBreaker();
    });

    it("enforces WebhookCircuitBreaker state machine (closed → open → half-open → closed) and origin isolation", () => {
      const flakyUrl = "https://flaky-endpoint.example.test/webhook";
      const healthyUrl = "https://healthy-endpoint.example.test/webhook";
      const t0 = 1_700_000_000_000;

      // Permanent failures never trip the breaker
      for (let i = 0; i < WEBHOOK_BREAKER_THRESHOLD + 3; i++) {
        const ticket = beforeWebhookRequest(flakyUrl, t0 + i);
        expect(ticket.probe).toBe(false);
        recordWebhookFailure(flakyUrl, "permanent", t0 + i);
      }

      // 5 consecutive retryable failures trip the circuit open
      for (let i = 0; i < WEBHOOK_BREAKER_THRESHOLD; i++) {
        const ticket = beforeWebhookRequest(flakyUrl, t0 + 100 + i);
        expect(ticket.probe).toBe(false);
        recordWebhookFailure(flakyUrl, "retryable", t0 + 100 + i);
      }

      const openedAt = t0 + 100 + (WEBHOOK_BREAKER_THRESHOLD - 1);

      // Fast-fail while open
      expect(() => beforeWebhookRequest(flakyUrl, openedAt + 1000)).toThrow(
        /RETRYABLE_ERROR: CIRCUIT_OPEN/,
      );

      // Different origin remains completely isolated and healthy
      const healthyTicket = beforeWebhookRequest(healthyUrl, openedAt + 1000);
      expect(healthyTicket).toEqual({
        origin: "https://healthy-endpoint.example.test",
        probe: false,
      });

      // After cooldown window, admit exactly ONE half-open probe
      const probeAt = openedAt + WEBHOOK_BREAKER_OPEN_MS;
      const probeTicket = beforeWebhookRequest(flakyUrl, probeAt);
      expect(probeTicket.probe).toBe(true);

      // Concurrent caller while probe is in flight is rejected fast
      expect(() => beforeWebhookRequest(flakyUrl, probeAt + 50)).toThrow(
        /RETRYABLE_ERROR: CIRCUIT_OPEN/,
      );

      // Failed probe re-opens the circuit for a fresh window
      recordWebhookFailure(flakyUrl, "retryable", probeAt + 100);
      expect(() => beforeWebhookRequest(flakyUrl, probeAt + 200)).toThrow(
        /RETRYABLE_ERROR: CIRCUIT_OPEN/,
      );

      // Next cooldown → probe succeeds → circuit closes
      const recoveryAt = probeAt + 100 + WEBHOOK_BREAKER_OPEN_MS;
      const recoveryProbe = beforeWebhookRequest(flakyUrl, recoveryAt);
      expect(recoveryProbe.probe).toBe(true);
      recordWebhookSuccess(flakyUrl);

      const postRecovery = beforeWebhookRequest(flakyUrl, recoveryAt + 10);
      expect(postRecovery.probe).toBe(false);
    });

    it("isolates permanent job failures, retries transient failures with backoff, and reaps stale running jobs", async () => {
      let transientCalls = 0;
      const healthyPayloads: Record<string, unknown>[] = [];

      jobQueue.registerHandler("chaos-permanent-fail", async () => {
        throw new Error("PERMANENT_FAILURE: invalid schema payload");
      });
      jobQueue.registerHandler("chaos-healthy-task", async (payload: unknown) => {
        expect(typeof payload).toBe("object");
        expect(payload).not.toBeNull();
        healthyPayloads.push(payload as Record<string, unknown>);
      });
      jobQueue.registerHandler("chaos-transient-task", async () => {
        transientCalls += 1;
        if (transientCalls === 1) {
          throw new Error("TRANSIENT_NETWORK_RESET");
        }
      });

      // Dispatch failing + healthy jobs concurrently
      const permId = await jobQueue.dispatch("chaos-permanent-fail", { bad: true });
      const healthyId = await jobQueue.dispatch("chaos-healthy-task", { ok: 42 });
      expect(permId).toBeTruthy();
      expect(healthyId).toBeTruthy();

      // Wait for both jobs to reach terminal states
      const permJob = await waitUntil<Job>(async () => {
        const r = await harness.adapter.system.jobs.getById(permId as DatabaseId);
        return r.success && r.data?.status === "failed" ? r.data : null;
      });
      const healthyJob = await waitUntil<Job>(async () => {
        const r = await harness.adapter.system.jobs.getById(healthyId as DatabaseId);
        return r.success && r.data?.status === "completed" ? r.data : null;
      });

      expect(permJob.status).toBe("failed");
      expect(permJob.lastError).toContain("PERMANENT_FAILURE");
      expect(healthyJob.status).toBe("completed");
      expect(healthyPayloads).toEqual([{ ok: 42 }]);

      // Transient failure → pending retry with backoff → succeeds on attempt 2
      const transientId = await jobQueue.dispatch("chaos-transient-task", { retryable: true });
      expect(transientId).toBeTruthy();

      const afterFirstFail = await waitUntil<Job>(async () => {
        const r = await harness.adapter.system.jobs.getById(transientId as DatabaseId);
        return r.success && r.data && r.data.attempts >= 1 && r.data.status === "pending"
          ? r.data
          : null;
      });
      expect(afterFirstFail.attempts).toBe(1);
      expect(afterFirstFail.lastError).toContain("TRANSIENT_NETWORK_RESET");
      expect(new Date(afterFirstFail.nextRunAt).getTime()).toBeGreaterThan(Date.now());

      // Backdate nextRunAt so retry runs immediately
      await harness.adapter.system.jobs.update(transientId as DatabaseId, {
        nextRunAt: new Date(Date.now() - 1000),
      });
      await jobQueue.processNextBatch();

      const afterSecondTry = await waitUntil<Job>(async () => {
        const r = await harness.adapter.system.jobs.getById(transientId as DatabaseId);
        return r.success && r.data?.status === "completed" ? r.data : null;
      });
      expect(afterSecondTry.status).toBe("completed");
      expect(afterSecondTry.attempts).toBe(2);

      // Reap stale running job (simulating crashed worker mid-execution)
      const staleCreate = unwrapResult<Job>(
        await harness.adapter.system.jobs.create({
          taskType: "chaos-healthy-task",
          payload: { reaped: true },
          status: "running",
          attempts: 1,
          maxAttempts: 3,
          nextRunAt: new Date(),
          progress: 50,
          metadata: {},
        }),
        "create stale running job",
      );
      // Advance clock past the 15-minute lease so reapStaleRunningJobs reclaims it
      const futureClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20 * 60_000);
      const reapedCount = await jobQueue.reapStaleRunningJobs(15 * 60_000);
      futureClock.mockRestore();
      expect(reapedCount).toBe(1);

      const reapedJob = unwrapResult<Job | null>(
        await harness.adapter.system.jobs.getById(staleCreate._id as DatabaseId),
        "read reaped job",
      );
      expect(reapedJob?.status).toBe("pending");
      expect(reapedJob?.lastError).toContain("requeued");
    });
  });
});
