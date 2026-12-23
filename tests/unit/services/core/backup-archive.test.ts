/**
 * @file tests/unit/services/core/backup-archive.test.ts
 * @description Unit tests for backup archive helpers: path containment, size
 * measurement, sensitivity filtering, and manifest checksum verification.
 *
 * Features:
 * - valid nested paths resolve inside the backup root; traversal, outside
 *   absolute paths, and symlink escapes are rejected
 * - `validateBackup` refuses an invalid path before touching the filesystem
 * - sensitive setting keys are flagged and ordinary keys pass
 * - archive size walk, checksum verification, and escaping manifest entries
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
import { backupService } from "@src/services/core/backup-service";
import { createChecksum } from "@utils/security/checksum";

async function withOutsideDir<T>(fn: (outside: string) => Promise<T>): Promise<T> {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-backup-outside-"));
  try {
    return await fn(outside);
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }
}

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

    it("accepts a valid nested path", async () => {
      const nested = path.join(dir, "backup_1", "database");
      await fs.mkdir(nested, { recursive: true });

      await expect(resolveBackupPath("backup_1/database", dir)).resolves.toBe(nested);
    });

    it.each(["../escape", "backup_1/../../escape"])(
      "rejects `..` traversal: %s",
      async (candidate) => {
        await expect(resolveBackupPath(candidate, dir)).resolves.toBeNull();
      },
    );

    it("rejects an absolute path outside the root", async () => {
      await withOutsideDir(async (outside) => {
        await expect(resolveBackupPath(outside, dir)).resolves.toBeNull();
      });
    });

    it("rejects a symlink escape", async () => {
      await withOutsideDir(async (outside) => {
        const link = path.join(dir, "escape-link");
        try {
          await fs.symlink(outside, link, "junction");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          // Windows without symlink/junction permission — nothing to assert here.
          if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") return;
          throw err;
        }

        await expect(resolveBackupPath("escape-link", dir)).resolves.toBeNull();
      });
    });
  });

  describe("backupService.validateBackup path containment", () => {
    it("rejects traversal before reading anything", async () => {
      const result = await backupService.validateBackup("../escape", { storageDir: dir });

      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Invalid backup path");
    });

    it("rejects an absolute path outside the root", async () => {
      await withOutsideDir(async (outside) => {
        const result = await backupService.validateBackup(outside, { storageDir: dir });

        expect(result.valid).toBe(false);
        expect(result.errors).toContain("Invalid backup path");
      });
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
