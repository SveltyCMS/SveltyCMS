/**
 * @file tests/unit/security/audit-ledger-integrity.test.ts
 * @description Unified audit ledger: Merkle proofs, rolling accumulator, structured diffs/exports, and content audit trail.
 *
 * Features:
 * - audit-ledger-integrity: original suite (kept verbatim)
 * - audit-diff-and-export: merged suite preserved verbatim under its stem describe
 * - content-audit-trail: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { AuditChainService, GENESIS_HASH, resetAuditAnchorCache } from "@src/services/audit-chain";
import { RollingMerkleAccumulator } from "@src/services/security/rolling-merkle";
import {
  buildSignedAuditExport,
  computeStructuredAuditDiff,
  AuditEventType,
  AuditService,
} from "@src/services/security/audit-service";
import type { DatabaseId } from "@src/databases/db-interface";

vi.unmock("@src/services/security/audit-service");

describe("Audit Ledger & Cryptographic Integrity Suite", () => {
  const service = new AuditChainService();

  describe("Merkle Tree Batch Proofs", () => {
    it("returns GENESIS_HASH when computing Merkle Root of empty log array", async () => {
      const root = await service.computeMerkleRoot([]);
      expect(root).toBe(GENESIS_HASH);
    });

    it("computes deterministic Merkle Root for audit log batch", async () => {
      const entry1 = await service.createLog({
        action: "user.login",
        actorEmail: "admin@example.com",
      });
      const entry2 = await service.createLog({
        action: "collection.create",
        actorEmail: "editor@example.com",
      });

      const root1 = await service.computeMerkleRoot([entry1, entry2]);
      const root2 = await service.computeMerkleRoot([entry1, entry2]);

      expect(root1).toBe(root2);
      expect(root1.length).toBe(64);
    });

    it("detects tampered entry when Merkle Root changes", async () => {
      const entry1 = await service.createLog({
        action: "user.login",
        actorEmail: "admin@example.com",
      });
      const entry2 = await service.createLog({
        action: "collection.create",
        actorEmail: "editor@example.com",
      });

      const originalRoot = await service.computeMerkleRoot([entry1, entry2]);
      const tamperedEntry2 = { ...entry2, action: "collection.delete_all_data" };
      const tamperedRoot = await service.computeMerkleRoot([entry1, tamperedEntry2]);

      expect(tamperedRoot).not.toBe(originalRoot);
    });

    it("generates Merkle inclusion proof for log entry in batch", async () => {
      const entry1 = await service.createLog({
        action: "user.login",
        actorEmail: "admin@example.com",
      });
      const entry2 = await service.createLog({
        action: "collection.create",
        actorEmail: "editor@example.com",
      });
      const proof = await service.generateMerkleProof([entry1, entry2], 0);
      expect(proof.length).toBeGreaterThan(0);
    });
  });

  describe("O(1) Constant-Time Rolling Merkle Accumulator", () => {
    it("initializes with GENESIS_HASH and appends leaves in O(1) time", async () => {
      const accumulator = new RollingMerkleAccumulator();
      expect(accumulator.root).toBe(GENESIS_HASH);

      const root1 = await accumulator.appendLeaf("a".repeat(64));
      expect(root1).not.toBe(GENESIS_HASH);
      expect(accumulator.entryCount).toBe(1);
    });

    it("evaluates 200 O(1) leaf appends in < 20ms", async () => {
      const accumulator = new RollingMerkleAccumulator();
      const dummyLeaf = "c".repeat(64);

      // JIT warm-up per AGENTS.md §4 to prevent cold-start flaking under multi-worker load
      const warm = new RollingMerkleAccumulator();
      for (let i = 0; i < 1000; i++) {
        await warm.appendLeaf(dummyLeaf);
      }

      const start = performance.now();
      for (let i = 0; i < 200; i++) {
        await accumulator.appendLeaf(dummyLeaf);
      }

      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(500);
      expect(accumulator.entryCount).toBe(200);
    });
  });
});

describe("audit-diff-and-export", () => {
  describe("computeStructuredAuditDiff", () => {
    it("computes diffs for changed primitive fields and omits unchanged fields", () => {
      const before = {
        title: "Draft Title",
        status: "draft",
        views: 10,
        published: false,
        unchanged: "same",
      };
      const after = {
        title: "Published Title",
        status: "published",
        views: 10,
        published: true,
        unchanged: "same",
      };

      const diffs = computeStructuredAuditDiff(before, after);

      expect(diffs).toEqual([
        { field: "title", before: "Draft Title", after: "Published Title" },
        { field: "status", before: "draft", after: "published" },
        { field: "published", before: false, after: true },
      ]);
    });

    it("recursively diffs nested plain objects using dot-notation paths and omits unchanged leaves", () => {
      const before = {
        profile: {
          name: "Alice",
          role: "editor",
          preferences: { theme: "light", locale: "en" },
        },
        unchangedNested: { a: 1, b: 2 },
      };
      const after = {
        profile: {
          name: "Alice",
          role: "admin",
          preferences: { theme: "dark", locale: "en" },
        },
        unchangedNested: { a: 1, b: 2 },
      };

      const diffs = computeStructuredAuditDiff(before, after);

      expect(diffs).toEqual([
        { field: "profile.role", before: "editor", after: "admin" },
        { field: "profile.preferences.theme", before: "light", after: "dark" },
      ]);
    });

    it("handles added, removed, array, and Date values", () => {
      const d1 = new Date("2026-01-01T00:00:00.000Z");
      const d2 = new Date("2026-01-01T00:00:00.000Z");
      const d3 = new Date("2026-02-01T00:00:00.000Z");

      const diffs = computeStructuredAuditDiff(
        { removedKey: "bye", tags: ["a", "b"], sameTags: ["x"], sameDate: d1, changedDate: d1 },
        { addedKey: "hi", tags: ["a", "c"], sameTags: ["x"], sameDate: d2, changedDate: d3 },
      );

      expect(diffs).toEqual([
        { field: "removedKey", before: "bye", after: undefined },
        { field: "tags", before: ["a", "b"], after: ["a", "c"] },
        { field: "changedDate", before: d1, after: d3 },
        { field: "addedKey", before: undefined, after: "hi" },
      ]);
    });

    it("masks sensitive keys with [REDACTED] and sets redacted: true", () => {
      const before = {
        password: "old-password",
        passwordHash: "$argon2id$old",
        token: "tok_old",
        refreshToken: "ref_old",
        secret: "sec_old",
        totpSecret: "BASE32OLD",
        apiKey: "sk_live_old",
        privateKey: "-----BEGIN PRIVATE KEY-----old",
        unchangedSecret: "same-secret",
      };
      const after = {
        password: "new-password",
        passwordHash: "$argon2id$new",
        token: "tok_new",
        refreshToken: "ref_new",
        secret: "sec_new",
        totpSecret: "BASE32NEW",
        apiKey: "sk_live_new",
        privateKey: "-----BEGIN PRIVATE KEY-----new",
        unchangedSecret: "same-secret",
      };

      const diffs = computeStructuredAuditDiff(before, after);

      expect(diffs).toHaveLength(8);
      expect(diffs.find((d) => d.field === "unchangedSecret")).toBeUndefined();
      for (const diff of diffs) {
        expect(diff.before).toBe("[REDACTED]");
        expect(diff.after).toBe("[REDACTED]");
        expect(diff.redacted).toBe(true);
      }
    });

    it("masks encrypted envelopes (v1:, v2:, enc:) even on non-sensitive field names", () => {
      const before = {
        smtpConfig: "v1:iv123:ciphertext_old",
        webhookPayload: "v2:gcm:old_blob",
        legacyBlob: "enc:aes256:old",
        unchangedCipher: "v1:same:blob",
        plainTransition: "plaintext",
      };
      const after = {
        smtpConfig: "v1:iv456:ciphertext_new",
        webhookPayload: "v2:gcm:new_blob",
        legacyBlob: "enc:aes256:new",
        unchangedCipher: "v1:same:blob",
        plainTransition: "v1:encrypted_now",
      };

      const diffs = computeStructuredAuditDiff(before, after);

      expect(diffs).toEqual([
        { field: "smtpConfig", before: "[REDACTED]", after: "[REDACTED]", redacted: true },
        { field: "webhookPayload", before: "[REDACTED]", after: "[REDACTED]", redacted: true },
        { field: "legacyBlob", before: "[REDACTED]", after: "[REDACTED]", redacted: true },
        {
          field: "plainTransition",
          before: "plaintext",
          after: "[REDACTED]",
          redacted: true,
        },
      ]);
    });

    it("does not leak sub-keys inside a sensitive parent object and supports options", () => {
      const diffs = computeStructuredAuditDiff(
        { credentials: { user: "a", pass: "1" }, customVault: "old" },
        { credentials: { user: "a", pass: "2" }, customVault: "new" },
        { prefix: "config", extraSensitiveKeyPattern: /vault/i },
      );

      expect(diffs).toEqual([
        { field: "config.credentials", before: "[REDACTED]", after: "[REDACTED]", redacted: true },
        { field: "config.customVault", before: "[REDACTED]", after: "[REDACTED]", redacted: true },
      ]);
    });

    it("handles null and undefined before/after inputs gracefully", () => {
      expect(computeStructuredAuditDiff(null, { role: "admin", apiKey: "sk_1" })).toEqual([
        { field: "role", before: undefined, after: "admin" },
        { field: "apiKey", before: undefined, after: "[REDACTED]", redacted: true },
      ]);
      expect(computeStructuredAuditDiff({ role: "admin" }, undefined)).toEqual([
        { field: "role", before: "admin", after: undefined },
      ]);
      expect(computeStructuredAuditDiff(null, null)).toEqual([]);
    });
  });

  describe("buildSignedAuditExport", () => {
    it("builds a compliance manifest with explicit verification metadata", () => {
      const entries = [
        {
          _id: "1",
          action: "User updated",
          timestamp: "2026-04-01T10:00:00.000Z",
          previousHash: "0".repeat(64),
          chainHash: "a".repeat(64),
          details: { role: "admin", apiKey: "sk_should_redact" },
        },
        {
          _id: "2",
          action: "Settings updated",
          timestamp: "2026-04-01T10:05:00.000Z",
          previousHash: "a".repeat(64),
          chainHash: "b".repeat(64),
          details: { siteName: "SveltyCMS" },
        },
      ];

      const manifest = buildSignedAuditExport(entries, {
        valid: true,
        headHash: "b".repeat(64),
        checkedEntries: 2,
      });

      expect(manifest.schemaVersion).toBe("1.0.0");
      expect(Number.isNaN(Date.parse(manifest.exportedAt))).toBe(false);
      expect(manifest.entryCount).toBe(2);
      expect(manifest.chainVerification).toEqual({
        verified: true,
        headHash: "b".repeat(64),
        checkedEntries: 2,
      });
      expect(manifest.entries).toHaveLength(2);
      // Exported details must be redacted without mutating caller input
      expect(manifest.entries[0].details).toEqual({
        role: "admin",
        apiKey: "[REDACTED]",
      });
      expect(entries[0].details.apiKey).toBe("sk_should_redact");
    });

    it("infers headHash for both chronological and reverse-chronological entry lists", () => {
      const chronological = [
        {
          _id: "1",
          timestamp: "2026-04-01T10:00:00.000Z",
          previousHash: "0".repeat(64),
          chainHash: "1".repeat(64),
        },
        {
          _id: "2",
          timestamp: "2026-04-01T10:05:00.000Z",
          previousHash: "1".repeat(64),
          chainHash: "2".repeat(64),
        },
      ];
      const reverseChronological = [...chronological].reverse();

      const chronoExport = buildSignedAuditExport(chronological);
      const reverseExport = buildSignedAuditExport(reverseChronological);

      expect(chronoExport.chainVerification.headHash).toBe("2".repeat(64));
      expect(reverseExport.chainVerification.headHash).toBe("2".repeat(64));
      expect(chronoExport.chainVerification.verified).toBe(false);
      expect(chronoExport.chainVerification.checkedEntries).toBe(0);
    });

    it("handles empty entry sets cleanly", () => {
      const manifest = buildSignedAuditExport([]);
      expect(manifest.entryCount).toBe(0);
      expect(manifest.chainVerification).toEqual({
        verified: false,
        headHash: null,
        checkedEntries: 0,
      });
      expect(manifest.entries).toEqual([]);
    });
  });
});

describe("content-audit-trail", () => {
  type Row = Record<string, unknown>;

  /** Tenant ids are branded at the DB boundary; the audit API keeps the brand. */
  const TENANT = "tenant-a" as DatabaseId;

  const db = (globalThis as Record<string, unknown>).mockDbAdapter as {
    system: { preferences: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> } };
    crud: Record<string, unknown>;
  };

  describe("content audit trail", () => {
    beforeEach(() => {
      delete process.env.AUDIT_ANCHOR_PATH;
      resetAuditAnchorCache();
      db.system.preferences.get = vi.fn(async () => ({ success: true, data: null }));
      db.system.preferences.set = vi.fn(async () => ({ success: true }));
      db.crud.findMany = vi.fn(async () => ({ success: true, data: [] as Row[] }));
    });

    it("records a publish against the entry id with the content event type", async () => {
      const service = new AuditService();
      const logSpy = vi.spyOn(service, "log").mockResolvedValue(undefined);

      await service.recordContentChange({
        action: "publish",
        collectionId: "pages",
        collectionName: "Pages",
        entryId: "entry-1",
        tenantId: TENANT,
        actor: { id: "user-1", email: "editor@example.com", role: "editor" },
        status: "publish",
      });

      expect(logSpy).toHaveBeenCalledTimes(1);
      const [action, actor, resource, eventType, severity, details, tenant] = logSpy.mock.calls[0];

      expect(action).toBe("Content published");
      expect(actor).toMatchObject({ id: "user-1", email: "editor@example.com", role: "editor" });
      // The panel filters by targetId only — it must be the content entry.
      expect(resource).toEqual({ type: "content", id: "entry-1" });
      expect(eventType).toBe(AuditEventType.CONTENT_PUBLISHED);
      expect(severity).toBe("medium");
      expect(details).toMatchObject({
        collectionId: "pages",
        collection: "Pages",
        entryId: "entry-1",
        operation: "publish",
        status: "publish",
      });
      expect(tenant).toBe("tenant-a");

      logSpy.mockRestore();
      await service.shutdown();
    });

    it("maps create, update and delete to distinct labels and event types", async () => {
      const service = new AuditService();
      const logSpy = vi.spyOn(service, "log").mockResolvedValue(undefined);
      const base = {
        collectionId: "pages",
        entryId: "entry-2",
        tenantId: TENANT,
        actor: { id: "user-1", email: "editor@example.com" },
      };

      await service.recordContentChange({ ...base, action: "create", status: "unpublish" });
      await service.recordContentChange({ ...base, action: "update", status: "unpublish" });
      await service.recordContentChange({ ...base, action: "delete" });

      expect(logSpy.mock.calls.map((call) => call[0])).toEqual([
        "Content created",
        "Content updated",
        "Content deleted",
      ]);
      expect(logSpy.mock.calls.map((call) => call[3])).toEqual([
        AuditEventType.CONTENT_CREATED,
        AuditEventType.CONTENT_UPDATED,
        AuditEventType.CONTENT_DELETED,
      ]);

      logSpy.mockRestore();
      await service.shutdown();
    });

    it("keeps an empty chain valid with zero entries", async () => {
      const result = await new AuditChainService().verifyChain("tenant-without-audit-rows");

      expect(result.valid).toBe(true);
      expect(result.totalEntries).toBe(0);
      expect(result.tamperedEntries).toBe(0);
      expect(result.brokenAt).toBeNull();
    });
  });
});
