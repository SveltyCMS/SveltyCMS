/**
 * @file tests/unit/security/audit-diff-and-export.test.ts
 * @description Unit tests for structured audit field diffs, secret/envelope redaction, and signed compliance export manifests.
 *
 * Features:
 * - Primitive, array, date, and nested object diff computation with unchanged-field omission
 * - Automatic redaction of sensitive keys (password, passwordHash, token, secret, apiKey, totpSecret, privateKey, refreshToken)
 * - Automatic redaction of encrypted envelopes (v1:, v2:, enc:) even on non-sensitive field names
 * - Signed compliance export manifest structure with SHA-256 headHash inference and chain verification metadata
 */

import { describe, expect, it, vi } from "vitest";

vi.unmock("@src/services/security/audit-service");
import {
  buildSignedAuditExport,
  computeStructuredAuditDiff,
} from "@src/services/security/audit-service";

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
