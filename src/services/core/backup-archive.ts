/**
 * @file src/services/core/backup-archive.ts
 * @description Pure filesystem, path-containment, concurrency, checksum, and
 * sensitivity-filter helpers shared by `BackupService` and archive tests.
 *
 * Features:
 * - Bounded-concurrency async fan-out preserving input order
 * - Path containment (`resolveBackupPath`) blocking `..` traversal, cross-root
 *   paths, and symlink escapes via nearest-parent `realpath`
 * - Recursive backup directory size measurement
 * - Manifest checksum verification supporting prefixed and legacy bare-hex digests
 * - Shared sensitive collection and setting-key denylists
 */

import fs from "node:fs/promises";
import path from "node:path";
import { verifyChecksum as verifyChecksumWithProfile } from "@utils/security/checksum";
import { logger } from "@utils/logger";

/** Independent backup reads/stats fan out with a small cap to avoid an I/O stampede. */
export const BACKUP_SCAN_CONCURRENCY = 4;

/** Sensitive collection names that must never be backed up. */
export const SENSITIVE_COLLECTIONS = new Set([
  "users",
  "sessions",
  "tokens",
  "apikeys",
  "api_keys",
  "secrets",
  "auth_tokens",
  "password_resets",
  "login_attempts",
  "audit_logs",
]);

/** Sensitive setting key patterns to never export. */
const SENSITIVE_SETTING_PATTERNS = [
  "SECRET",
  "TOKEN",
  "KEY",
  "PASSWORD",
  "ENCRYPTION",
  "JWT",
  "PRIVATE",
  "API_KEY",
  "CREDENTIAL",
  "AUTH_TOKEN",
  "SSO",
  "SAML",
  "OIDC",
  "OAUTH",
  "SMTP_PASS",
  "MAIL_PASS",
  "DB_",
  "MONGO_",
  "REDIS_",
  "STRIPE",
  "PAYPAL",
];

/** Returns true when a setting key matches any secret/credential denylist pattern. */
export function isSensitiveSettingKey(key: string): boolean {
  const upper = key.toUpperCase();
  return SENSITIVE_SETTING_PATTERNS.some((pattern) => upper.includes(pattern));
}

/** Run `worker` over `items` with at most `limit` in flight, preserving input order. */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let index = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) return;
      results[current] = await worker(items[current]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Default backup storage root (must stay in sync with `BackupService.listBackups`). */
export function defaultBackupRoot(): string {
  return path.resolve(process.cwd(), "storage", "backups");
}

/**
 * Resolve a path to its real location even when the leaf does not exist yet:
 * the nearest existing parent is passed through `fs.realpath`, then the
 * missing suffix is re-appended.
 */
async function realpathNearest(target: string): Promise<string> {
  let probe = target;
  const suffix: string[] = [];
  while (true) {
    try {
      const real = await fs.realpath(probe);
      return path.resolve(real, ...suffix);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return path.resolve(target);
      suffix.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

/**
 * Contain a user-supplied backup path inside the backup root.
 *
 * Rejects `..` escapes, paths on another drive/root, and symlink escapes
 * (the nearest existing parent is `realpath`-resolved and re-checked).
 * Returns the normalized absolute path, or `null` when it is not contained.
 */
export async function resolveBackupPath(
  candidatePath: string,
  rootDir: string = defaultBackupRoot(),
): Promise<string | null> {
  if (typeof candidatePath !== "string" || candidatePath.trim() === "") return null;

  const root = path.resolve(rootDir);
  const candidate = path.resolve(root, candidatePath);
  const relative = path.relative(root, candidate);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }

  const realRoot = await realpathNearest(root);
  const realCandidate = await realpathNearest(candidate);
  const realRelative = path.relative(realRoot, realCandidate);
  if (
    realRelative === "" ||
    realRelative === ".." ||
    realRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRelative)
  ) {
    return null;
  }

  return candidate;
}

/** Recursively calculates the total size in bytes of a directory. */
export async function getBackupDirSize(dirPath: string): Promise<number> {
  let totalSize = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        totalSize += await getBackupDirSize(fullPath);
      } else {
        const stat = await fs.stat(fullPath);
        totalSize += stat.size;
      }
    }
  } catch {
    // catch-allow: unreadable entries contribute 0 to best-effort size metadata
  }
  return totalSize;
}

/**
 * Verifies checksums of all files in a backup directory against its manifest.
 * Accepts prefixed (SHA-384/512) and legacy bare-hex (SHA-256) values.
 */
export async function verifyBackupChecksums(
  backupPath: string,
  checksums: Readonly<Record<string, string>> | undefined,
): Promise<boolean> {
  if (!checksums || Object.keys(checksums).length === 0) {
    logger.warn(`[BackupService] No checksums in manifest — cannot verify integrity`);
    return false;
  }

  try {
    for (const [filePath, expectedChecksum] of Object.entries(checksums)) {
      // Skip manifest.json in the checksums — it was computed differently
      if (filePath === "manifest.json") continue;

      // Containment: manifest entries are archive data, not trusted paths.
      const fullPath = await resolveBackupPath(filePath, backupPath);
      if (!fullPath) {
        logger.warn(`[BackupService] Refusing checksum path outside the backup: ${filePath}`);
        return false;
      }

      try {
        const raw = await fs.readFile(fullPath);

        // NDJSON files are hashed as raw UTF-8 text during backup creation (or base64 when encrypted).
        let matches: boolean;
        if (filePath.endsWith(".ndjson")) {
          matches =
            verifyChecksumWithProfile(expectedChecksum, raw.toString("utf-8")) ||
            verifyChecksumWithProfile(expectedChecksum, raw.toString("base64"));
        } else {
          try {
            const parsed = JSON.parse(raw.toString("utf-8"));
            matches = verifyChecksumWithProfile(expectedChecksum, parsed);
          } catch {
            // Binary or encrypted — checksum the raw buffer
            matches = verifyChecksumWithProfile(expectedChecksum, raw.toString("base64"));
          }
        }

        if (!matches) {
          logger.warn(
            `[BackupService] Checksum mismatch for "${filePath}": expected=${expectedChecksum.substring(0, 16)}..., got a different digest`,
          );
          return false;
        }
      } catch {
        // File missing — non-critical since not all backups have all files
        logger.debug(`[BackupService] File not found during checksum verification: ${filePath}`);
      }
    }

    return true;
  } catch (err) {
    logger.error(`[BackupService] Error during checksum verification:`, err);
    return false;
  }
}
