/**
 * @file tests/unit/services/core/backup-archive.test.ts
 * @description Unit tests for backup archive path containment, size measurement,
 * sensitivity filtering, and manifest checksum verification helpers.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defaultBackupRoot,
  getBackupDirSize,
  isSensitiveSettingKey,
  resolveBackupPath,
  verifyBackupChecksums,
} from "@src/services/core/backup-archive";
import { createChecksum } from "@utils/security/checksum";

describe("backup archive helpers", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-backup-archive-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe("isSensitiveSettingKey", () => {
    it("flags secret/credential keys and clears ordinary keys", () => {
      for (const key of ["JWT_SECRET_KEY", "DB_PASSWORD", "API_KEY", "MONGO_URI", "STRIPE_KEY"]) {
        expect(isSensitiveSettingKey(key)).toBe(true);
      }
      for (const key of ["SITE_NAME", "DEFAULT_CONTENT_LANGUAGE", "title"]) {
        expect(isSensitiveSettingKey(key)).toBe(false);
      }
    });
  });

  describe("defaultBackupRoot", () => {
    it("resolves under the process working directory", () => {
      expect(defaultBackupRoot()).toBe(path.resolve(process.cwd(), "storage", "backups"));
    });
  });

  describe("resolveBackupPath", () => {
    it("rejects empty or whitespace-only candidates", async () => {
      await expect(resolveBackupPath("", dir)).resolves.toBeNull();
      await expect(resolveBackupPath("   ", dir)).resolves.toBeNull();
    });

    it("resolves a candidate whose leaf does not exist yet", async () => {
      const resolved = await resolveBackupPath("new-dir/file.txt", dir);
      expect(resolved).toBe(path.resolve(dir, "new-dir", "file.txt"));
    });
  });

  describe("getBackupDirSize", () => {
    it("sums file sizes across nested directories", async () => {
      await fs.mkdir(path.join(dir, "sub"), { recursive: true });
      await fs.writeFile(path.join(dir, "a.txt"), "12345");
      await fs.writeFile(path.join(dir, "sub", "b.txt"), "1234567890");

      await expect(getBackupDirSize(dir)).resolves.toBe(15);
    });

    it("returns 0 for an unreadable or missing directory", async () => {
      await expect(getBackupDirSize(path.join(dir, "nope"))).resolves.toBe(0);
    });
  });

  describe("verifyBackupChecksums", () => {
    it("returns false when there are no checksums", async () => {
      await expect(verifyBackupChecksums(dir, undefined)).resolves.toBe(false);
      await expect(verifyBackupChecksums(dir, {})).resolves.toBe(false);
    });

    it("verifies JSON, NDJSON, and manifest-skipped entries", async () => {
      const jsonContent = JSON.stringify({ a: 1 });
      const ndjsonContent = '{"x":1}\n{"x":2}\n';
      await fs.writeFile(path.join(dir, "data.json"), jsonContent);
      await fs.writeFile(path.join(dir, "data.ndjson"), ndjsonContent);

      const checksums = {
        "manifest.json": "ignored",
        "data.json": createChecksum({ a: 1 }),
        "data.ndjson": createChecksum(ndjsonContent),
      };

      await expect(verifyBackupChecksums(dir, checksums)).resolves.toBe(true);
    });

    it("verifies a binary (non-JSON) file against its base64 checksum", async () => {
      const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
      await fs.writeFile(path.join(dir, "blob.bin"), binary);

      const checksums = { "blob.bin": createChecksum(binary.toString("base64")) };

      await expect(verifyBackupChecksums(dir, checksums)).resolves.toBe(true);
    });

    it("returns false on a checksum mismatch", async () => {
      await fs.writeFile(path.join(dir, "data.json"), JSON.stringify({ a: 1 }));

      const checksums = { "data.json": createChecksum({ a: 2 }) };

      await expect(verifyBackupChecksums(dir, checksums)).resolves.toBe(false);
    });

    it("returns false when a manifest path escapes the backup root", async () => {
      const checksums = { "../escape.txt": createChecksum("x") };

      await expect(verifyBackupChecksums(dir, checksums)).resolves.toBe(false);
    });

    it("tolerates a missing file and still reports true", async () => {
      const checksums = { "missing.json": createChecksum({ a: 1 }) };

      await expect(verifyBackupChecksums(dir, checksums)).resolves.toBe(true);
    });
  });
});
