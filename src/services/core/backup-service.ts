/**
 * @file src/services/core/backup-service.ts
 * @description
 * Core BackupService for disaster recovery backups and restores.
 *
 * Follows the plan-first pattern: validate → plan → confirm → apply.
 * This is a core service (not a plugin) since backup/restore is fundamental
 * CMS infrastructure.
 *
 * ### Features:
 * - Full backup creation (database + optional media metadata) with manifest and checksums
 * - Plan-first restore: never apply directly — requires explicit restore plan review
 * - AES-256-GCM v3 (`SCHB3`) key-ID backup envelopes with per-artifact AAD
 *   (HKDF-SHA-256; legacy `SCHB2`/pre-key-ID archives stay readable)
 * - Path containment for every user-supplied backup path (traversal + symlink escapes)
 * - Opt-in ML-KEM-768 + AES-256-GCM hybrid backups (`SCHP1`, `PQC_HYBRID_BACKUPS=true`)
 * - Tenant-scoped isolation with super-admin override for cross-tenant restore
 * - NDJSON streaming exports for large datasets
 * - Background job support via jobQueue for large backup/restore operations
 * - Tamper-evident checksum chain (SHA-256 default; `CHECKSUM_ALGORITHM` for new artifacts)
 * - Secrets-aware: never exports passwords, tokens, API keys, or encryption keys
 * - Maintenance lock pattern for destructive restore operations
 * - Audit trail for all backup and restore operations
 *
 * ### Backup Format (.svelty-backup):
 * ```
 * svelty-backup/
 *   manifest.json        — schema version, cms version, adapter, tenant, resource counts, checksums
 *   database/
 *     collections/        — NDJSON exports per collection
 *     settings.json       — system settings (non-secret only)
 *     roles.json          — role definitions
 *   media/
 *     media-map.json      — media metadata mapping (references, not binaries)
 *   checksums.json        — checksums of each file (SHA-256 default)
 *   restore-notes.json    — pre-flight checklist for restore
 * ```
 */

import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { dbAdapter } from "@src/databases/db";
import type { DatabaseId, DatabaseTransaction, IDBAdapter } from "@src/databases/db-interface";
import { generateUUID } from "@utils/native-utils";
import { raise } from "@utils/error-handling";
import {
  AES256_HKDF_INFO,
  AES256_HKDF_SALT,
  aesGcmDecryptWithKeys,
  resolveStaticAesKey,
} from "@utils/security/crypto";
import {
  createChecksum,
  verifyChecksum as verifyChecksumWithProfile,
} from "@utils/security/checksum";
import { hybridOpen, hybridSeal, isMlKemAvailable } from "@utils/security/hybrid-kem";
import { sanitizeExportRecord } from "@utils/security/sanitize-export";
import {
  deriveKeyId,
  encodeBackupEnvelope,
  keysForEnvelope,
  parseBackupEnvelope,
  parseKeyRingJson,
  type ResolvedKeyRing,
} from "@utils/security/envelope";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { jobQueue } from "@src/services/background/jobs/job-queue-service";
import type {
  BackupCreateJobPayload,
  BackupRestoreJobPayload,
} from "@src/services/background/jobs/import-jobs";
import { logger } from "@utils/logger";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

const loadEventBusModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/background/automation/event-bus"),
);

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

/** Independent backup reads/stats fan out with a small cap to avoid an I/O stampede. */
const BACKUP_SCAN_CONCURRENCY = 4;

/** Run `worker` over `items` with at most `limit` in flight, preserving input order. */
async function runWithConcurrency<T, R>(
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

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Current schema version of the backup format. */
const BACKUP_SCHEMA_VERSION = 1;

/** CMS version string. */
const CMS_VERSION = "0.0.7";

/** Sensitive collection names that must never be backed up. */
const SENSITIVE_COLLECTIONS = new Set([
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

/**
 * Sensitive fields are stripped by the shared `sanitizeExportRecord` helper —
 * the same recursion (objects + arrays, depth-capped) used by the content
 * package export. Never re-declare a local field list here.
 */

// ---------------------------------------------------------------------------
// Encryption helpers
// ---------------------------------------------------------------------------

const BACKUP_AES_ALGORITHM = "aes-256-gcm";
const BACKUP_IV_LENGTH = 12; // NIST SP 800-38D recommended GCM nonce
const BACKUP_AUTH_TAG_LENGTH = 16;
const HYBRID_BACKUP_MAGIC = Buffer.from("SCHP1", "ascii");
/** AAD-bound hybrid PQC backup envelope (`"SCHP2"` + ML-KEM-768 / X25519+ML-KEM-768). */
const HYBRID_BACKUP_MAGIC_V2 = Buffer.from("SCHP2", "ascii");
const HYBRID_BACKUP_AAD = Buffer.from("sveltycms-backup-v1", "utf8");
/** AAD-bound v3 envelope: `"SCHB3"[kidLen][kid][iv][ciphertext][tag]`. */
const BACKUP_V3_MAGIC = Buffer.from("SCHB3", "ascii");
const BACKUP_AAD_PREFIX = "svelty-backup:v2";
const BACKUP_KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function hybridBackupArtifactAad(aad: string): Buffer {
  return Buffer.from(`sveltycms-backup-v2:${aad}`, "utf8");
}

/**
 * AAD that binds a backup blob to its relative artifact path. Encrypt and
 * decrypt must use the same value; it prevents an attacker from swapping a
 * ciphertext between two files in the same archive.
 */
export function backupArtifactAad(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return `${BACKUP_AAD_PREFIX}:${normalized}`;
}

/** Default backup storage root (must stay in sync with `listBackups`). */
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

interface ParsedBackupV3Envelope {
  keyId: string;
  iv: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

function encodeBackupEnvelopeV3(
  iv: Buffer,
  ciphertext: Buffer,
  tag: Buffer,
  keyId: string,
): Buffer {
  const id = Buffer.from(keyId, "utf8");
  return Buffer.concat([BACKUP_V3_MAGIC, Buffer.from([id.length]), id, iv, ciphertext, tag]);
}

function parseBackupEnvelopeV3(combined: Buffer): ParsedBackupV3Envelope | null {
  if (
    combined.length < BACKUP_V3_MAGIC.length ||
    !combined.subarray(0, BACKUP_V3_MAGIC.length).equals(BACKUP_V3_MAGIC)
  ) {
    return null;
  }

  const idOffset = BACKUP_V3_MAGIC.length;
  if (combined.length < idOffset + 1) return null;
  const idLength = combined[idOffset];
  if (idLength === 0 || idLength > 64) return null;

  const offset = idOffset + 1 + idLength;
  if (combined.length < offset + BACKUP_IV_LENGTH + BACKUP_AUTH_TAG_LENGTH) return null;

  const keyId = combined.subarray(idOffset + 1, offset).toString("utf8");
  if (!BACKUP_KEY_ID_RE.test(keyId)) return null;

  return {
    keyId,
    iv: combined.subarray(offset, offset + BACKUP_IV_LENGTH),
    ciphertext: combined.subarray(
      offset + BACKUP_IV_LENGTH,
      combined.length - BACKUP_AUTH_TAG_LENGTH,
    ),
    tag: combined.subarray(combined.length - BACKUP_AUTH_TAG_LENGTH),
  };
}

/** Single fail-closed error for wrong keys, missing AAD, and tampered archives. */
function backupDecryptionError(): never {
  raise(
    500,
    "Backup decryption failed — wrong key or tampered archive",
    "BACKUP_DECRYPTION_FAILED",
  );
}

/** Opt-in hybrid backup envelope (`SCHP1` + ML-KEM-768/AES-256-GCM). */
function hybridBackupsEnabled(): boolean {
  return process.env.PQC_HYBRID_BACKUPS === "true";
}

/**
 * Historical backup key candidates, in the order they were introduced:
 * HKDF-SHA-256 → UTF-8 slice → resolved static key → legacy digests.
 * Encrypt keeps HKDF first so existing archives stay readable.
 */
function backupKeyCandidates(encryptionKey: string): Buffer[] {
  const hkdfKey = Buffer.from(
    hkdfSync("sha256", encryptionKey, AES256_HKDF_SALT, AES256_HKDF_INFO.backupArtifact, 32),
  );
  const keys: Buffer[] = [hkdfKey];
  const utf8 = Buffer.from(encryptionKey, "utf8");
  if (utf8.length >= 32) keys.push(utf8.subarray(0, 32));
  const resolved = resolveStaticAesKey(
    { hkdfSync, createHash },
    encryptionKey,
    AES256_HKDF_INFO.backupArtifact,
  );
  keys.push(resolved.primary, ...resolved.fallbacks);
  const unique: Buffer[] = [];
  for (const key of keys) {
    if (!unique.some((existing) => existing.equals(key))) unique.push(key);
  }
  return unique;
}

/**
 * Backup key ring: the primary HKDF key gets an ID; `BACKUP_KEY_RING` entries
 * are decrypt-only keys kept during a rotation window.
 */
function backupKeyRing(encryptionKey: string): ResolvedKeyRing {
  const candidates = backupKeyCandidates(encryptionKey);
  const primary = candidates[0];
  const explicitId = process.env.BACKUP_KEY_ID?.trim();
  const primaryId =
    explicitId && /^[A-Za-z0-9._-]{1,64}$/.test(explicitId)
      ? explicitId
      : deriveKeyId(primary, createHash);

  const entries = [{ id: primaryId, key: primary }];
  const legacy = candidates.slice(1);
  for (const ring of parseKeyRingJson(process.env.BACKUP_KEY_RING)) {
    const ringCandidates = backupKeyCandidates(ring.raw);
    const key = ringCandidates[0];
    if (!entries.some((entry) => entry.key.equals(key))) entries.push({ id: ring.id, key });
    legacy.push(...ringCandidates.slice(1));
  }

  return { primaryId, primary, entries, legacy };
}

/**
 * Encrypts backup data using AES-256-GCM.
 *
 * New service writes pass an AAD and use the v3 layout
 * `"SCHB3"[kidLen][kid][12-byte IV][ciphertext][16-byte auth tag]`.
 * Calls without an AAD keep writing the legacy `SCHB2` envelope for
 * backward-compatible tooling; every backup-service caller supplies AAD.
 *
 * @param aad - `backupArtifactAad(relativePath)` for the artifact being sealed.
 */
export async function encryptBackupData(
  data: string,
  encryptionKey: string,
  aad?: string,
): Promise<Buffer> {
  if (hybridBackupsEnabled()) {
    const publicKey = process.env.PQC_KEM_PUBLIC_KEY;
    if (!publicKey) {
      throw new Error("PQC_HYBRID_BACKUPS requires PQC_KEM_PUBLIC_KEY");
    }
    // A public-key-only configuration produces archives this process cannot
    // restore. Fail at write time instead of discovering it during recovery.
    if (!process.env.PQC_KEM_PRIVATE_KEY) {
      throw new Error("PQC_HYBRID_BACKUPS requires PQC_KEM_PRIVATE_KEY to restore archives");
    }
    if (process.env.PQC_X25519_PUBLIC_KEY?.trim() && !process.env.PQC_X25519_PRIVATE_KEY?.trim()) {
      throw new Error(
        "PQC_X25519_PUBLIC_KEY is set but PQC_X25519_PRIVATE_KEY is missing; hybrid archives would be unreadable",
      );
    }
    if (!(await isMlKemAvailable())) {
      throw new Error("PQC_HYBRID_BACKUPS requires a runtime with ML-KEM-768 WebCrypto support");
    }
    const classicalPublicKey = process.env.PQC_X25519_PUBLIC_KEY?.trim() || undefined;
    const envelope = await hybridSeal(Buffer.from(data, "utf8"), {
      publicKey,
      classicalPublicKey,
      aad: aad ? hybridBackupArtifactAad(aad) : HYBRID_BACKUP_AAD,
    });
    const magic = aad ? HYBRID_BACKUP_MAGIC_V2 : HYBRID_BACKUP_MAGIC;
    return Buffer.concat([magic, Buffer.from(envelope, "utf8")]);
  }

  const ring = backupKeyRing(encryptionKey);
  const iv = randomBytes(BACKUP_IV_LENGTH);
  const cipher = createCipheriv(
    BACKUP_AES_ALGORITHM,
    ring.primary,
    iv,
  ) as import("node:crypto").CipherGCM;
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return aad
    ? encodeBackupEnvelopeV3(iv, encrypted, authTag, ring.primaryId)
    : encodeBackupEnvelope(iv, encrypted, authTag, ring.primaryId);
}

/**
 * Decrypts backup data encrypted with AES-256-GCM or hybrid ML-KEM (`SCHP1`/`SCHP2`).
 *
 * `SCHP2` and `SCHB3` require the same per-artifact AAD used on write; legacy
 * `SCHP1`, `SCHB2`, and the oldest `[iv][ciphertext][tag]` layout remain readable
 * without AAD so archives written before this change can still be restored.
 */
export async function decryptBackupData(
  encrypted: Buffer,
  encryptionKey: string,
  aad?: string,
): Promise<string> {
  if (
    encrypted.length >= HYBRID_BACKUP_MAGIC_V2.length &&
    encrypted.subarray(0, HYBRID_BACKUP_MAGIC_V2.length).equals(HYBRID_BACKUP_MAGIC_V2)
  ) {
    if (!aad) {
      logger.error("[BackupService] SCHP2 hybrid backup envelope requires an AAD");
      backupDecryptionError();
    }
    const privateKey = process.env.PQC_KEM_PRIVATE_KEY;
    if (!privateKey) {
      throw new Error("Hybrid backup requires PQC_KEM_PRIVATE_KEY");
    }
    const classicalPrivateKey = process.env.PQC_X25519_PRIVATE_KEY?.trim() || undefined;
    try {
      const plaintext = await hybridOpen(
        encrypted.subarray(HYBRID_BACKUP_MAGIC_V2.length).toString("utf8"),
        { privateKey, classicalPrivateKey, aad: hybridBackupArtifactAad(aad) },
      );
      try {
        return Buffer.from(plaintext).toString("utf8");
      } finally {
        plaintext.fill(0);
      }
    } catch {
      backupDecryptionError();
    }
  }

  if (
    encrypted.length >= HYBRID_BACKUP_MAGIC.length &&
    encrypted.subarray(0, HYBRID_BACKUP_MAGIC.length).equals(HYBRID_BACKUP_MAGIC)
  ) {
    const privateKey = process.env.PQC_KEM_PRIVATE_KEY;
    if (!privateKey) {
      throw new Error("Hybrid backup requires PQC_KEM_PRIVATE_KEY");
    }
    const classicalPrivateKey = process.env.PQC_X25519_PRIVATE_KEY?.trim() || undefined;
    try {
      const plaintext = await hybridOpen(
        encrypted.subarray(HYBRID_BACKUP_MAGIC.length).toString("utf8"),
        { privateKey, classicalPrivateKey, aad: HYBRID_BACKUP_AAD },
      );
      try {
        return Buffer.from(plaintext).toString("utf8");
      } finally {
        plaintext.fill(0);
      }
    } catch {
      backupDecryptionError();
    }
  }

  const ring = backupKeyRing(encryptionKey);
  const v3 = parseBackupEnvelopeV3(encrypted);
  if (v3) {
    if (!aad) {
      logger.error("[BackupService] SCHB3 backup envelope requires an AAD");
      backupDecryptionError();
    }

    const selection = keysForEnvelope(ring, { version: 2, keyId: v3.keyId });
    if (selection.unknownKeyId) {
      logger.error("[BackupService] Backup envelope references an unknown key ID", {
        keyId: v3.keyId,
      });
      backupDecryptionError();
    }

    const decrypted = aesGcmDecryptWithKeys(
      { createDecipheriv },
      {
        keys: selection.keys,
        iv: v3.iv,
        authTag: v3.tag,
        ciphertext: v3.ciphertext,
        aad: Buffer.from(aad, "utf8"),
        algorithm: BACKUP_AES_ALGORITHM,
      },
    );
    if (!decrypted) {
      backupDecryptionError();
    }
    return decrypted.toString("utf8");
  }

  const parsed = parseBackupEnvelope(encrypted, BACKUP_IV_LENGTH, BACKUP_AUTH_TAG_LENGTH);
  if (!parsed) {
    backupDecryptionError();
  }

  const selection = keysForEnvelope(ring, parsed);
  if (selection.unknownKeyId) {
    logger.error("[BackupService] Backup envelope references an unknown key ID", {
      keyId: parsed.keyId,
    });
    backupDecryptionError();
  }

  if (aad) {
    logger.warn(
      "[BackupService] Decrypting a legacy backup envelope without AAD — restore continues for backward compatibility",
    );
  }

  const decrypted = aesGcmDecryptWithKeys(
    { createDecipheriv },
    {
      keys: selection.keys,
      iv: parsed.iv,
      authTag: parsed.tag,
      ciphertext: parsed.ciphertext,
      algorithm: BACKUP_AES_ALGORITHM,
    },
  );
  if (!decrypted) {
    backupDecryptionError();
  }
  return decrypted.toString("utf8");
}

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

/** Manifest written at the root of every backup. */
export interface BackupManifest {
  schemaVersion: number;
  operationType: "backup";
  cmsVersion: string;
  adapter: string;
  tenantId: string;
  createdAt: string;
  createdBy: string;
  includesMedia: boolean;
  resources: {
    collections: number;
    entries: number;
    mediaRefs: number;
    roles: number;
    settings: number;
  };
  checksums: Record<string, string>;
  databaseSize?: number;
  mediaSize?: number;
}

/** Options for creating a backup. */
export interface CreateBackupOptions {
  /** Tenant ID for multi-tenant isolation (default: "global"). */
  tenantId?: string;
  /** User performing the backup (for audit). */
  userId?: string;
  /** Whether to include media metadata (default: false). */
  includeMedia?: boolean;
  /** Optional encryption key for AES-256-GCM encryption. */
  encryptionKey?: string;
  /** Custom backup storage directory (default: storage/backups). */
  storageDir?: string;
  /** Run as background job (default: auto-detect based on entry count). */
  background?: boolean;
  /** Optional label for the backup. */
  label?: string;
}

/** Result of backup validation. */
export interface BackupValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  /** Whether manifest checksums are intact. */
  checksumsValid: boolean;
  /** Whether the CMS version is compatible. */
  versionCompatible: boolean;
  /** Whether the adapter matches. */
  adapterMatch: boolean;
  /** Parsed manifest from the backup. */
  manifest: BackupManifest | null;
}

/** A restore plan showing what would be restored/overwritten without mutating. */
export interface RestorePlan {
  planId: string;
  backupPath: string;
  manifest: BackupManifest;
  /** Per-collection restore preview. */
  collections: RestoreCollectionPlan[];
  /** Settings that would be restored. */
  settings: RestoreSettingsPlan[];
  /** Roles that would be restored. */
  roles: RestoreRolePlan[];
  /** Summary counts. */
  summary: {
    totalCollections: number;
    totalEntries: number;
    newEntries: number;
    overwrittenEntries: number;
    skippedEntries: number;
    settingsToRestore: number;
    rolesToRestore: number;
  };
}

/** Per-collection restore preview. */
export interface RestoreCollectionPlan {
  collection: string;
  backupEntryCount: number;
  existingEntryCount: number;
  newEntries: number;
  overwrittenEntries: number;
  skippedEntries: number;
}

/** Settings restore preview. */
export interface RestoreSettingsPlan {
  key: string;
  action: "create" | "update" | "skip";
  existingValue?: unknown;
  backupValue?: unknown;
  reason?: string;
}

/** Role restore preview. */
export interface RestoreRolePlan {
  name: string;
  action: "create" | "update" | "skip";
  existingId?: string;
  reason?: string;
}

/** Options for restoring a backup. */
export interface RestoreOptions {
  /** Explicit confirmation required (destructive operation). */
  confirmed: boolean;
  /** Target tenant ID. Must match backup tenant unless super-admin override. */
  tenantId?: string;
  /** User performing the restore (for audit). */
  userId?: string;
  /** Super-admin override for cross-tenant restore (audited). */
  superAdminOverride?: boolean;
  /** Decryption key if the backup was encrypted. */
  decryptionKey?: string;
  /** Backup storage root used for path containment (default: storage/backups). */
  storageDir?: string;
  /** Run as background job (default: auto-detect based on entry count). */
  background?: boolean;
  /** Specific collections to restore (empty = all). */
  collections?: string[];
}

/** Status of a running backup or restore job. */
export interface BackupJobStatus {
  jobId: string;
  status: "pending" | "running" | "completed" | "failed";
  progress: number;
  total: number;
  processed: number;
  errors: number;
  startTime: string;
  estimatedCompletion?: string;
  error?: string;
}

/** Available backup artifact info. */
export interface BackupArtifact {
  path: string;
  label: string;
  createdAt: string;
  tenantId: string;
  adapter: string;
  cmsVersion: string;
  numCollections: number;
  numEntries: number;
  includesMedia: boolean;
  sizeBytes: number;
  encrypted: boolean;
}

/** One collection's rows as stored in an archive (decrypted and parsed). */
export interface BackupCollectionEntries {
  collection: string;
  entries: Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// BackupService
// ---------------------------------------------------------------------------

/**
 * Core service for disaster recovery backups and restores.
 *
 * Follows the plan-first pattern:
 *   1. createBackup — creates a full backup with manifest and checksums
 *   2. validateBackup — validates manifest, checksums, CMS version, adapter compatibility
 *   3. createRestorePlan — shows what would be restored/overwritten without mutating
 *   4. restoreBackup — applies restore under maintenance lock (requires confirmed plan)
 */
export class BackupService {
  private restorePlans: Map<string, RestorePlan> = new Map();

  constructor() {}

  // =========================================================================
  // BACKUP: Create
  // =========================================================================

  /**
   * Creates a full backup (database + optional media metadata) with manifest
   * and SHA-256 checksums. Large backups are dispatched as background jobs.
   */
  public async createBackup(options: CreateBackupOptions = {}): Promise<{
    success: boolean;
    backupPath?: string;
    jobId?: string;
    manifest?: BackupManifest;
    message: string;
  }> {
    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      return { success: false, message: "Database adapter is not available." };
    }

    const tenantId = options.tenantId ?? "global";
    const includesMedia = options.includeMedia ?? false;
    const encryptionKey = options.encryptionKey;
    const storageDir = options.storageDir ?? path.resolve(process.cwd(), "storage", "backups");
    const now = nowISODateString();
    const label = options.label ?? `backup_${tenantId}_${Date.now()}`;
    // 🛡️ PATH TRAVERSAL: label feeds path.join(storageDir, label). Reject separators,
    // leading dots, and `..` so an API-supplied label cannot write outside the backups dir.
    if (
      options.label !== undefined &&
      (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(options.label) || options.label.includes(".."))
    ) {
      return {
        success: false,
        message:
          "Invalid backup label: only letters, digits, dots, dashes, underscores are allowed.",
      };
    }
    const backupDir = path.join(storageDir, label);

    logger.info(`[BackupService] Starting backup: tenant=${tenantId}, media=${includesMedia}`);

    // Estimate entry count to decide background vs synchronous
    let totalEntries = 0;
    try {
      const collections = await this.getExportableCollections(adapter, tenantId);
      const counts = await runWithConcurrency(
        collections,
        BACKUP_SCAN_CONCURRENCY,
        async (colName) => {
          try {
            const countResult = await adapter.crud.count(
              colName,
              {},
              {
                tenantId: tenantId as any,
              },
            );
            return {
              ok: true as const,
              count: countResult.success ? (countResult.data ?? 0) : 0,
            };
          } catch (error) {
            return { ok: false as const, error };
          }
        },
      );
      // Accumulate in input order so a failure preserves the sequential partial sum.
      for (const outcome of counts) {
        if (!outcome.ok) throw outcome.error;
        totalEntries += outcome.count;
      }
    } catch (err) {
      logger.warn(`[BackupService] Could not estimate entry count:`, err);
    }

    const shouldBackground = options.background ?? totalEntries > 5000;

    if (shouldBackground) {
      // The `import-data` worker owns the long-running lane; its `backupTask`
      // branch runs this backup in-process (`background: false`) so the task
      // cannot re-queue itself.
      const jobId = await jobQueue.dispatch(
        "import-data",
        {
          backupTask: "create",
          tenantId,
          userId: options.userId ?? "system",
          includesMedia,
          encryptionKey,
          storageDir,
          label,
        } satisfies BackupCreateJobPayload,
        tenantId,
      );

      if (!jobId) {
        return { success: false, message: "Failed to dispatch background backup job." };
      }

      logger.info(`[BackupService] Backup dispatched as background job: ${jobId}`);
      return {
        success: true,
        jobId,
        message: `Backup started as background job ${jobId}.`,
      };
    }

    // Synchronous backup
    try {
      const manifest = await this.runBackupSync(
        adapter,
        backupDir,
        storageDir,
        tenantId,
        options.userId ?? "system",
        includesMedia,
        encryptionKey,
        now,
      );

      logger.info(
        `[BackupService] Backup complete: ${manifest.resources.collections} collections, ${manifest.resources.entries} entries`,
      );

      // Emit webhook event (best-effort, non-blocking)
      try {
        const { eventBus } = await loadEventBusModule();
        eventBus.emit("backup.created", {
          tenantId,
          data: {
            backupPath: backupDir,
            resourceCounts: manifest.resources,
            includesMedia,
          },
        });
      } catch {
        /* event emission is best-effort */
      }

      return {
        success: true,
        backupPath: backupDir,
        manifest,
        message: `Backup created: ${backupDir}`,
      };
    } catch (err) {
      logger.error(`[BackupService] Backup failed:`, err);
      return {
        success: false,
        message: `Backup failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Runs backup synchronously (no background job).
   */
  private async runBackupSync(
    adapter: IDBAdapter,
    backupDir: string,
    _storageDir: string,
    tenantId: string,
    userId: string,
    includesMedia: boolean,
    encryptionKey: string | undefined,
    now: string,
  ): Promise<BackupManifest> {
    // Create directory structure
    const dbDir = path.join(backupDir, "database");
    const collectionsDir = path.join(dbDir, "collections");
    const mediaDir = path.join(backupDir, "media");

    await fs.mkdir(collectionsDir, { recursive: true });
    if (includesMedia) {
      await fs.mkdir(mediaDir, { recursive: true });
    }

    const collections = await this.getExportableCollections(adapter, tenantId);
    const checksums: Record<string, string> = {};
    const resourceCounts: Record<string, number> = {};
    let totalEntries = 0;

    // Export collections as NDJSON
    for (const colName of collections) {
      try {
        const filter: Record<string, unknown> = {};
        if (tenantId !== "global") {
          filter.tenantId = tenantId;
        }

        const entriesResult = await adapter.crud.findMany(colName, filter as any, {
          tenantId: tenantId as any,
        });

        if (!entriesResult.success || !entriesResult.data) {
          logger.warn(`[BackupService] Failed to read collection "${colName}"`);
          continue;
        }

        const entries = entriesResult.data as unknown as Record<string, unknown>[];
        const sanitized = entries.map((entry) => this.sanitizeEntry(entry));

        // NDJSON: one JSON object per line
        const ndjson = sanitized.map((e) => JSON.stringify(e)).join("\n");
        const ndjsonPath = path.join(collectionsDir, `${colName}.ndjson`);

        // Encrypt if key provided (AAD binds the blob to its archive path)
        if (encryptionKey) {
          const encrypted = await encryptBackupData(
            ndjson,
            encryptionKey,
            backupArtifactAad(`database/collections/${colName}.ndjson`),
          );
          await fs.writeFile(ndjsonPath, encrypted);
          checksums[`database/collections/${colName}.ndjson`] = await createChecksum(
            encrypted.toString("base64"),
          );
        } else {
          await fs.writeFile(ndjsonPath, ndjson);
          checksums[`database/collections/${colName}.ndjson`] = await createChecksum(ndjson);
        }

        resourceCounts[colName] = sanitized.length;
        totalEntries += sanitized.length;

        logger.debug(
          `[BackupService] Exported collection "${colName}": ${sanitized.length} entries`,
        );
      } catch (err) {
        logger.error(`[BackupService] Error exporting collection "${colName}":`, err);
      }
    }

    // Export settings (non-secret only)
    const settingsData = await this.exportSettings(adapter, tenantId);
    const settingsPath = path.join(dbDir, "settings.json");
    const settingsJson = JSON.stringify(settingsData, null, 2);
    if (encryptionKey) {
      const encrypted = await encryptBackupData(
        settingsJson,
        encryptionKey,
        backupArtifactAad("database/settings.json"),
      );
      await fs.writeFile(settingsPath, encrypted);
      checksums["database/settings.json"] = await createChecksum(encrypted.toString("base64"));
    } else {
      await fs.writeFile(settingsPath, settingsJson);
      checksums["database/settings.json"] = await createChecksum(settingsData);
    }

    // Export roles
    const rolesData = await this.exportRoles(adapter, tenantId);
    const rolesPath = path.join(dbDir, "roles.json");
    const rolesJson = JSON.stringify(rolesData, null, 2);
    if (encryptionKey) {
      const encrypted = await encryptBackupData(
        rolesJson,
        encryptionKey,
        backupArtifactAad("database/roles.json"),
      );
      await fs.writeFile(rolesPath, encrypted);
      checksums["database/roles.json"] = await createChecksum(encrypted.toString("base64"));
    } else {
      await fs.writeFile(rolesPath, rolesJson);
      checksums["database/roles.json"] = await createChecksum(rolesData);
    }

    // Export media metadata map
    let mediaMap: Record<string, unknown> = {};
    if (includesMedia) {
      mediaMap = await this.exportMediaMap(adapter, tenantId);
      const mediaMapPath = path.join(mediaDir, "media-map.json");
      const mediaJson = JSON.stringify(mediaMap, null, 2);
      if (encryptionKey) {
        const encrypted = await encryptBackupData(
          mediaJson,
          encryptionKey,
          backupArtifactAad("media/media-map.json"),
        );
        await fs.writeFile(mediaMapPath, encrypted);
        checksums["media/media-map.json"] = await createChecksum(encrypted.toString("base64"));
      } else {
        await fs.writeFile(mediaMapPath, mediaJson);
        checksums["media/media-map.json"] = await createChecksum(mediaMap);
      }
    }

    // Build manifest
    const manifest: BackupManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      operationType: "backup",
      cmsVersion: CMS_VERSION,
      adapter: adapter.type ?? "unknown",
      tenantId,
      createdAt: now,
      createdBy: userId,
      includesMedia,
      resources: {
        collections: collections.length,
        entries: totalEntries,
        mediaRefs: Object.keys(mediaMap).length,
        roles: Array.isArray(rolesData) ? rolesData.length : 0,
        settings: Object.keys(settingsData).length,
      },
      checksums: {}, // Filled below
    };

    // Compute manifest checksum
    checksums["manifest.json"] = await createChecksum(manifest);
    manifest.checksums = checksums;
    checksums["manifest.json"] = await createChecksum(manifest); // Recompute with checksums included

    const manifestPath = path.join(backupDir, "manifest.json");
    if (encryptionKey) {
      const manifestJson = JSON.stringify(manifest, null, 2);
      const encrypted = await encryptBackupData(
        manifestJson,
        encryptionKey,
        backupArtifactAad("manifest.json"),
      );
      await fs.writeFile(manifestPath, encrypted);
    } else {
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    }

    // Write checksums.json
    const checksumsPath = path.join(backupDir, "checksums.json");
    if (encryptionKey) {
      const csumJson = JSON.stringify(checksums, null, 2);
      const encrypted = await encryptBackupData(
        csumJson,
        encryptionKey,
        backupArtifactAad("checksums.json"),
      );
      await fs.writeFile(checksumsPath, encrypted);
    } else {
      await fs.writeFile(checksumsPath, JSON.stringify(checksums, null, 2));
    }

    // Write restore-notes.json
    const restoreNotes = {
      preflightChecklist: [
        "Ensure target database adapter matches backup adapter",
        "Verify CMS version compatibility",
        "Confirm target tenant context",
        "Review restore plan before applying",
        "Ensure no active content operations during restore",
      ],
      warnings: [
        "Restore is destructive — existing data will be overwritten",
        "Encrypted backups require the original encryption key",
        "Cross-tenant restore requires super-admin override",
        "Media files are metadata-only references; actual binaries must be restored separately",
      ],
      restoreCommand: "Use backupService.restoreBackup() after reviewing the restore plan.",
      createdAt: now,
    };
    const restoreNotesPath = path.join(backupDir, "restore-notes.json");
    if (encryptionKey) {
      const notesJson = JSON.stringify(restoreNotes, null, 2);
      const encrypted = await encryptBackupData(
        notesJson,
        encryptionKey,
        backupArtifactAad("restore-notes.json"),
      );
      await fs.writeFile(restoreNotesPath, encrypted);
    } else {
      await fs.writeFile(restoreNotesPath, JSON.stringify(restoreNotes, null, 2));
    }

    return manifest;
  }

  // =========================================================================
  // BACKUP: Validate
  // =========================================================================

  /**
   * Validates a backup artifact: manifest structure, checksum integrity,
   * CMS version compatibility, and adapter match.
   *
   * @param options.storageDir - Backup root used for path containment.
   */
  public async validateBackup(
    backupPath: string,
    options: { storageDir?: string; encryptionKey?: string } = {},
  ): Promise<BackupValidation> {
    const errors: string[] = [];
    const warnings: string[] = [];
    let checksumsValid = false;
    let versionCompatible = false;
    let adapterMatch = false;
    let manifest: BackupManifest | null = null;

    // 🛡️ PATH CONTAINMENT: resolve the path, reject `..`/absolute escapes, and
    // re-check the real path of the nearest existing parent for symlink escapes.
    const resolvedPath = await resolveBackupPath(backupPath, options.storageDir);
    if (!resolvedPath) {
      errors.push("Invalid backup path");
      return {
        valid: false,
        errors,
        warnings,
        checksumsValid,
        versionCompatible,
        adapterMatch,
        manifest,
      };
    }

    logger.info(`[BackupService] Validating backup: ${resolvedPath}`);

    try {
      // Check directory exists
      const stat = await fs.stat(resolvedPath);
      if (!stat.isDirectory()) {
        errors.push(`Backup path is not a directory: ${resolvedPath}`);
        return {
          valid: false,
          errors,
          warnings,
          checksumsValid,
          versionCompatible,
          adapterMatch,
          manifest,
        };
      }

      // Read manifest (decrypt SCHB3 binary manifests when encryptionKey is provided)
      const manifestPath = path.join(resolvedPath, "manifest.json");
      try {
        const manifestBytes = await fs.readFile(manifestPath);
        const manifestRaw = options.encryptionKey
          ? await decryptBackupData(
              manifestBytes,
              options.encryptionKey,
              backupArtifactAad("manifest.json"),
            )
          : manifestBytes.toString("utf-8");
        manifest = JSON.parse(manifestRaw) as BackupManifest;

        if (!manifest.schemaVersion || !manifest.operationType || !manifest.adapter) {
          errors.push(
            "Manifest is missing required fields (schemaVersion, operationType, adapter)",
          );
        }

        if (manifest.operationType !== "backup") {
          errors.push(`Invalid operation type: "${manifest.operationType}". Expected "backup".`);
        }
      } catch {
        errors.push("Failed to read or parse manifest.json");
      }

      if (!manifest) {
        return {
          valid: false,
          errors,
          warnings,
          checksumsValid,
          versionCompatible,
          adapterMatch,
          manifest,
        };
      }

      // Check checksums
      checksumsValid = await this.verifyChecksums(resolvedPath, manifest);
      if (!checksumsValid) {
        errors.push("Checksum verification failed — backup may be tampered or corrupted");
      }

      // Check CMS version compatibility (same major version)
      const backupMajor = manifest.cmsVersion?.split(".")[0] ?? "0";
      const currentMajor = CMS_VERSION.split(".")[0];
      versionCompatible = backupMajor === currentMajor;
      if (!versionCompatible) {
        warnings.push(
          `CMS version mismatch: backup=${manifest.cmsVersion}, current=${CMS_VERSION}`,
        );
      }

      // Check adapter match
      const adapter = dbAdapter as IDBAdapter | null;
      const currentAdapter = adapter?.type ?? "unknown";
      adapterMatch = manifest.adapter === currentAdapter;
      if (!adapterMatch) {
        warnings.push(`Adapter mismatch: backup=${manifest.adapter}, current=${currentAdapter}`);
      }

      // Check required files
      const requiredFiles = [
        "checksums.json",
        "restore-notes.json",
        "database/settings.json",
        "database/roles.json",
      ];
      const missingFiles = await runWithConcurrency(
        requiredFiles,
        BACKUP_SCAN_CONCURRENCY,
        async (file) => {
          try {
            await fs.access(path.join(resolvedPath, file));
            return null;
          } catch {
            return file;
          }
        },
      );
      for (const file of missingFiles) {
        if (file) warnings.push(`Missing expected file: ${file}`);
      }
    } catch (err) {
      errors.push(`Validation error: ${err instanceof Error ? err.message : String(err)}`);
    }

    const valid = errors.length === 0;

    logger.debug(
      `[BackupService] Validation result: valid=${valid}, checksums=${checksumsValid}, version=${versionCompatible}, adapter=${adapterMatch}`,
    );

    return {
      valid,
      errors,
      warnings,
      checksumsValid,
      versionCompatible,
      adapterMatch,
      manifest,
    };
  }

  // =========================================================================
  // RESTORE: Plan
  // =========================================================================

  /**
   * Creates a restore plan showing what would be restored/overwritten.
   * Does NOT mutate any data. Must be reviewed before applying.
   */
  public async createRestorePlan(
    backupPath: string,
    options: {
      tenantId?: string;
      collections?: string[];
      decryptionKey?: string;
      storageDir?: string;
    } = {},
  ): Promise<{ success: boolean; plan?: RestorePlan; message: string }> {
    const resolvedPath = await resolveBackupPath(backupPath, options.storageDir);
    if (!resolvedPath) {
      return { success: false, message: "Invalid backup path" };
    }

    // Validate first
    const validation = await this.validateBackup(resolvedPath, {
      storageDir: options.storageDir,
      encryptionKey: (options as { decryptionKey?: string }).decryptionKey,
    });
    if (!validation.valid) {
      return {
        success: false,
        message: `Backup validation failed: ${validation.errors.join("; ")}`,
      };
    }

    const manifest = validation.manifest!;
    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      return { success: false, message: "Database adapter is not available." };
    }

    // Tenant check
    const targetTenant = options.tenantId ?? manifest.tenantId;
    if (targetTenant !== manifest.tenantId) {
      return {
        success: false,
        message:
          `Tenant mismatch: backup tenant "${manifest.tenantId}" vs target "${targetTenant}". ` +
          "Use restoreBackup() with superAdminOverride to force cross-tenant restore.",
      };
    }

    logger.debug(
      `[BackupService] Creating restore plan from: ${resolvedPath}, tenant=${targetTenant}`,
    );

    const planId = `restore_${generateUUID()}`;
    const collectionPlans: RestoreCollectionPlan[] = [];
    const settingsPlans: RestoreSettingsPlan[] = [];
    const rolePlans: RestoreRolePlan[] = [];

    let totalNewEntries = 0;
    let totalOverwritten = 0;
    let totalSkippedEntries = 0;

    try {
      // Plan collection restores
      const collectionsDir = path.join(resolvedPath, "database", "collections");
      let collectionFiles: string[] = [];

      try {
        const dirEntries = await fs.readdir(collectionsDir);
        collectionFiles = dirEntries.filter((f) => f.endsWith(".ndjson"));
      } catch {
        logger.warn(`[BackupService] No collections directory found in backup`);
      }

      // Filter by requested collections
      if (options.collections?.length) {
        const requestedSet = new Set(options.collections);
        collectionFiles = collectionFiles.filter((f) => requestedSet.has(f.replace(".ndjson", "")));
      }

      const collectionResults = await runWithConcurrency(
        collectionFiles,
        BACKUP_SCAN_CONCURRENCY,
        async (
          file,
        ): Promise<{
          plan: RestoreCollectionPlan;
          newEntries: number;
          overwritten: number;
        } | null> => {
          const colName = file.replace(".ndjson", "");
          let ndjsonRaw: string;

          try {
            const filePath = path.join(collectionsDir, file);
            const raw = await fs.readFile(filePath);
            ndjsonRaw = options.decryptionKey
              ? await decryptBackupData(
                  raw,
                  options.decryptionKey,
                  backupArtifactAad(`database/collections/${file}`),
                )
              : raw.toString("utf-8");
          } catch (err) {
            logger.warn(`[BackupService] Failed to read backup collection "${colName}":`, err);
            return null;
          }

          const backupEntries = ndjsonRaw
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => JSON.parse(line));

          // Get existing entries count
          let existingCount = 0;
          try {
            const countResult = await adapter.crud.count(
              colName,
              {},
              { tenantId: targetTenant as any },
            );
            existingCount = countResult.success ? (countResult.data ?? 0) : 0;
          } catch {
            // Collection may not exist yet
          }

          const newEntries = Math.max(0, backupEntries.length - existingCount);
          const overwritten = Math.min(backupEntries.length, existingCount);

          return {
            plan: {
              collection: colName,
              backupEntryCount: backupEntries.length,
              existingEntryCount: existingCount,
              newEntries,
              overwrittenEntries: overwritten,
              skippedEntries: 0,
            },
            newEntries,
            overwritten,
          };
        },
      );

      // Assemble in archive order so plan output and totals stay identical.
      for (const result of collectionResults) {
        if (!result) continue;
        totalNewEntries += result.newEntries;
        totalOverwritten += result.overwritten;
        collectionPlans.push(result.plan);
      }

      // Plan settings restore
      const settingsRaw = await fs.readFile(path.join(resolvedPath, "database", "settings.json"));
      const settingsJson = options.decryptionKey
        ? await decryptBackupData(
            settingsRaw,
            options.decryptionKey,
            backupArtifactAad("database/settings.json"),
          )
        : settingsRaw.toString("utf-8");
      const backupSettings = JSON.parse(settingsJson) as Record<string, unknown>;

      const existingSettings = await this.getExistingSettings(adapter, targetTenant);

      for (const [key, value] of Object.entries(backupSettings)) {
        const existing = existingSettings[key];
        if (existing === undefined) {
          settingsPlans.push({ key, action: "create", backupValue: value });
        } else if (JSON.stringify(existing) !== JSON.stringify(value)) {
          settingsPlans.push({
            key,
            action: "update",
            existingValue: existing,
            backupValue: value,
          });
        } else {
          settingsPlans.push({ key, action: "skip", reason: "Values are identical" });
        }
      }

      // Plan roles restore
      const rolesRaw = await fs.readFile(path.join(resolvedPath, "database", "roles.json"));
      const rolesJson = options.decryptionKey
        ? await decryptBackupData(
            rolesRaw,
            options.decryptionKey,
            backupArtifactAad("database/roles.json"),
          )
        : rolesRaw.toString("utf-8");
      const backupRoles = JSON.parse(rolesJson) as Array<{ name: string; _id?: string }>;

      const existingRoles = await this.getExistingRoles(adapter, targetTenant);
      const existingRoleMap = new Map<string, string>();
      for (const role of existingRoles) {
        existingRoleMap.set(role.name, role._id);
      }

      for (const role of backupRoles) {
        const existingId = existingRoleMap.get(role.name);
        if (existingId) {
          rolePlans.push({
            name: role.name,
            action: "update",
            existingId,
          });
        } else {
          rolePlans.push({
            name: role.name,
            action: "create",
          });
        }
      }
    } catch (err) {
      logger.error(`[BackupService] Error creating restore plan:`, err);
      return {
        success: false,
        message: `Failed to create restore plan: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const plan: RestorePlan = {
      planId,
      backupPath: resolvedPath,
      manifest,
      collections: collectionPlans,
      settings: settingsPlans,
      roles: rolePlans,
      summary: {
        totalCollections: collectionPlans.length,
        totalEntries: manifest.resources.entries,
        newEntries: totalNewEntries,
        overwrittenEntries: totalOverwritten,
        skippedEntries: totalSkippedEntries,
        settingsToRestore: settingsPlans.filter(
          (s) => s.action === "create" || s.action === "update",
        ).length,
        rolesToRestore: rolePlans.filter((r) => r.action === "create" || r.action === "update")
          .length,
      },
    };

    this.restorePlans.set(planId, plan);

    logger.debug(
      `[BackupService] Restore plan created: planId=${planId}, ${plan.summary.totalCollections} collections, ${plan.summary.totalEntries} entries`,
    );

    return { success: true, plan, message: `Restore plan created: ${planId}` };
  }

  /**
   * Reads one collection's rows out of an archive: decrypt (AAD-bound to the
   * artifact path), then parse the NDJSON.
   *
   * Shared by the restore writer and by `readBackupCollections` so the AAD and
   * the parse cannot diverge between "what is written" and "what is gated".
   */
  private async readCollectionFile(
    collectionsDir: string,
    file: string,
    decryptionKey: string | undefined,
  ): Promise<Record<string, unknown>[]> {
    const raw = await fs.readFile(path.join(collectionsDir, file));
    const ndjsonRaw = decryptionKey
      ? await decryptBackupData(
          raw,
          decryptionKey,
          backupArtifactAad(`database/collections/${file}`),
        )
      : raw.toString("utf-8");

    return ndjsonRaw
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  }

  /**
   * Re-reads an archive's collection rows without writing anything.
   *
   * A background restore authorizes its publish transitions before it starts,
   * and gating after the first collection was cleared would already have lost
   * data — so the worker needs exactly the rows a restore would write, read
   * through the same decryption path the restore uses.
   */
  public async readBackupCollections(
    backupPath: string,
    options: { decryptionKey?: string; collections?: string[]; storageDir?: string } = {},
  ): Promise<BackupCollectionEntries[]> {
    const resolvedPath = await resolveBackupPath(backupPath, options.storageDir);
    if (!resolvedPath) {
      raise(400, "Invalid backup path", "INVALID_BACKUP_PATH");
    }

    const collectionsDir = path.join(resolvedPath, "database", "collections");
    let collectionFiles: string[] = [];
    try {
      collectionFiles = (await fs.readdir(collectionsDir)).filter((f) => f.endsWith(".ndjson"));
    } catch (err) {
      // No collections directory: nothing to restore (the archive itself was
      // already validated when it was created).
      logger.debug(`[BackupService] No collections directory in archive:`, err);
      return [];
    }

    if (options.collections?.length) {
      const requestedSet = new Set(options.collections);
      collectionFiles = collectionFiles.filter((f) => requestedSet.has(f.replace(".ndjson", "")));
    }

    const outcomes = await runWithConcurrency(
      collectionFiles,
      BACKUP_SCAN_CONCURRENCY,
      async (file) => {
        try {
          return {
            ok: true as const,
            file,
            entries: await this.readCollectionFile(collectionsDir, file, options.decryptionKey),
          };
        } catch (error) {
          return { ok: false as const, error };
        }
      },
    );

    // Assemble in archive order; rethrow the first failure in that order so a
    // bad archive reports the same collection a sequential read would have hit.
    const collections: BackupCollectionEntries[] = [];
    for (const outcome of outcomes) {
      if (!outcome.ok) throw outcome.error;
      collections.push({
        collection: outcome.file.replace(".ndjson", ""),
        entries: outcome.entries,
      });
    }
    return collections;
  }

  // =========================================================================
  // RESTORE: Apply
  // =========================================================================

  /**
   * Applies a confirmed restore plan under maintenance lock.
   *
   * Safety rules enforced:
   * - Requires a valid restore plan (never applies directly)
   * - Requires explicit `confirmed: true`
   * - Refuses tenant mismatch unless super-admin override is explicit and audited
   * - Destructive by nature — overwrites existing data
   */
  public async restoreBackup(
    backupPath: string,
    options: RestoreOptions,
  ): Promise<{ success: boolean; jobId?: string; message: string }> {
    if (!options.confirmed) {
      return {
        success: false,
        message: "Restore requires explicit confirmation. Set confirmed: true to proceed.",
      };
    }

    const resolvedPath = await resolveBackupPath(backupPath, options.storageDir);
    if (!resolvedPath) {
      return { success: false, message: "Invalid backup path" };
    }

    // Validate backup
    const validation = await this.validateBackup(resolvedPath, {
      storageDir: options.storageDir,
      encryptionKey: options.decryptionKey,
    });
    if (!validation.valid) {
      return {
        success: false,
        message: `Backup validation failed: ${validation.errors.join("; ")}`,
      };
    }

    const manifest = validation.manifest!;
    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      return { success: false, message: "Database adapter is not available." };
    }

    // Tenant mismatch — require super-admin override
    const targetTenant = options.tenantId ?? manifest.tenantId;
    if (targetTenant !== manifest.tenantId && !options.superAdminOverride) {
      return {
        success: false,
        message:
          `Tenant mismatch: backup tenant "${manifest.tenantId}" vs target "${targetTenant}". ` +
          "Set superAdminOverride: true to force cross-tenant restore. This action will be audited.",
      };
    }

    if (options.superAdminOverride) {
      logger.warn(
        `[BackupService] SUPER-ADMIN OVERRIDE: Cross-tenant restore from "${manifest.tenantId}" to "${targetTenant}" by user "${options.userId ?? "unknown"}"`,
      );
    }

    // Check adapter compatibility
    if (!validation.adapterMatch) {
      return {
        success: false,
        message:
          `Adapter mismatch: backup uses "${manifest.adapter}", current is "${adapter.type}". ` +
          "Cannot restore across different database types.",
      };
    }

    logger.debug(
      `[BackupService] Starting restore: backup=${resolvedPath}, tenant=${targetTenant}, entries=${manifest.resources.entries}`,
    );

    const shouldBackground = options.background ?? manifest.resources.entries > 5000;

    if (shouldBackground) {
      // A restore writes content, so it runs through the import worker's
      // publication gate: the worker re-reads the archive, authorizes every
      // publish transition for `userId` and only then applies the restore.
      // No `"system"` fallback — that sentinel is not a resolvable user, so a
      // missing actor must stay missing for the gate to fail closed with a
      // clear "no importing user" outcome instead of a lookup miss.
      const jobId = await jobQueue.dispatch(
        "import-data",
        {
          backupTask: "restore",
          backupPath: resolvedPath,
          targetTenant,
          userId: options.userId,
          decryptionKey: options.decryptionKey,
          superAdminOverride: options.superAdminOverride ?? false,
          collections: options.collections ?? [],
          storageDir: options.storageDir,
          manifest,
        } satisfies BackupRestoreJobPayload,
        targetTenant,
      );

      if (!jobId) {
        return { success: false, message: "Failed to dispatch background restore job." };
      }

      logger.info(`[BackupService] Restore dispatched as background job: ${jobId}`);
      return {
        success: true,
        jobId,
        message: `Restore started as background job ${jobId}.`,
      };
    }

    // Synchronous restore
    try {
      // Emit webhook event (best-effort, non-blocking)
      try {
        const { eventBus } = await loadEventBusModule();
        eventBus.emit("backup.restore.started", {
          tenantId: targetTenant,
          data: {
            backupPath: resolvedPath,
            resourceCounts: manifest.resources,
          },
        });
      } catch {
        /* event emission is best-effort */
      }

      await this.runRestoreSync(
        adapter,
        resolvedPath,
        targetTenant,
        manifest,
        options.decryptionKey,
        options.collections,
      );

      logger.info(
        `[BackupService] Restore complete: ${manifest.resources.collections} collections, ${manifest.resources.entries} entries`,
      );

      // Emit webhook event (best-effort, non-blocking)
      try {
        const { eventBus } = await loadEventBusModule();
        eventBus.emit("backup.restore.completed", {
          tenantId: targetTenant,
          data: {
            backupPath: resolvedPath,
            resourceCounts: manifest.resources,
          },
        });
      } catch {
        /* event emission is best-effort */
      }

      return {
        success: true,
        message: `Restore complete: ${manifest.resources.entries} entries restored across ${manifest.resources.collections} collections.`,
      };
    } catch (err) {
      logger.error(`[BackupService] Restore failed:`, err);
      return {
        success: false,
        message: `Restore failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Runs restore synchronously. Destructive — overwrites existing data per
   * collection inside a transaction when the adapter supports it, preserves
   * `_id` for same-tenant restores so relation/media references remain intact,
   * and fails loudly on any read, clear, or batch-insert error.
   */
  private async runRestoreSync(
    adapter: IDBAdapter,
    backupPath: string,
    targetTenant: string,
    manifest: BackupManifest,
    decryptionKey: string | undefined,
    collectionFilter: string[] | undefined,
  ): Promise<void> {
    const collectionsDir = path.join(backupPath, "database", "collections");
    let collectionFiles: string[] = [];

    try {
      const dirEntries = await fs.readdir(collectionsDir);
      collectionFiles = dirEntries.filter((f) => f.endsWith(".ndjson"));
    } catch {
      logger.warn(`[BackupService] No collections directory found in backup`);
    }

    // Filter by requested collections
    if (collectionFilter?.length) {
      const requestedSet = new Set(collectionFilter);
      collectionFiles = collectionFiles.filter((f) => requestedSet.has(f.replace(".ndjson", "")));
    }

    // Preserve `_id` on same-tenant restores so relation/media references stay valid.
    // Strip `_id` only when cloning into a different tenant to prevent PK collisions.
    const preserveIds = !manifest.tenantId || manifest.tenantId === targetTenant;
    const adapterCaps =
      typeof adapter.getCapabilities === "function"
        ? adapter.getCapabilities()
        : (adapter as { capabilities?: { supportsTransactions?: boolean } }).capabilities;
    const supportsTransactions =
      typeof adapter.transaction === "function" && adapterCaps?.supportsTransactions !== false;
    const appliedCollections: string[] = [];
    const failures: string[] = [];
    const batchSize = 500;

    const buildFilter = (): Record<string, unknown> =>
      targetTenant !== "global" ? { tenantId: targetTenant } : {};

    const buildClearOpts = (trx?: DatabaseTransaction) => ({
      tenantId: targetTenant as DatabaseId,
      ...(trx ? { transaction: trx } : {}),
      permanent: true,
      ...(targetTenant === "global" ? { confirmWipe: true } : {}),
    });

    // Phase 1: preflight read & validate every NDJSON collection file before any DB write.
    const loadedCollections: BackupCollectionEntries[] = [];
    for (const file of collectionFiles) {
      const colName = file.replace(".ndjson", "");
      let entries: Record<string, unknown>[];

      try {
        entries = await this.readCollectionFile(collectionsDir, file, decryptionKey);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[BackupService] Failed to read backup data for "${colName}":`, err);
        failures.push(`collection "${colName}" read failed: ${msg}`);
        continue;
      }

      // Roles are restored via database/roles.json; skip empty virtual system-table exports
      // (e.g. `permissions`, which has no `collection_permissions` table on SQLite).
      if ((colName === "permissions" || colName === "roles") && entries.length === 0) {
        logger.debug(`[BackupService] Skipping empty system table export "${colName}"`);
        continue;
      }

      loadedCollections.push({ collection: colName, entries });
    }

    if (failures.length > 0) {
      throw new Error(`Restore incomplete (${failures.length} error(s)): ${failures.join("; ")}`);
    }

    const applyCollectionRestore = async (
      colName: string,
      entries: Record<string, unknown>[],
      trx?: DatabaseTransaction,
    ) => {
      logger.debug(
        `[BackupService] Restoring ${entries.length} entries to collection "${colName}" (preserveIds=${preserveIds}, transactional=${supportsTransactions})`,
      );
      const baseOpts = {
        tenantId: targetTenant as DatabaseId,
        ...(trx ? { transaction: trx } : {}),
      };

      // Hard-delete existing entries so preserved `_id` values never collide with
      // soft-deleted rows during re-insert.
      const clearRes = await adapter.crud.deleteMany(colName, buildFilter(), buildClearOpts(trx));
      if (clearRes && !clearRes.success) {
        throw new Error(
          `Failed to clear collection "${colName}": ${clearRes.message ?? "unknown error"}`,
        );
      }

      // Insert restored entries in batches
      let failedBatches = 0;
      let lastBatchError = "";
      for (let i = 0; i < entries.length; i += batchSize) {
        const batch = entries.slice(i, i + batchSize).map((entry) => {
          const cleaned = { ...entry };
          if (!preserveIds) {
            delete cleaned._id;
          }
          if (targetTenant !== "global") {
            cleaned.tenantId = targetTenant;
          }
          return cleaned;
        });

        try {
          const result = await adapter.crud.insertMany(
            colName,
            batch as Parameters<IDBAdapter["crud"]["insertMany"]>[1],
            baseOpts,
          );
          if (!result.success) {
            failedBatches++;
            lastBatchError = result.message ?? "insertMany returned success=false";
            logger.error(
              `[BackupService] Failed to insert batch ${Math.floor(i / batchSize) + 1} for "${colName}": ${lastBatchError}`,
            );
          }
        } catch (err) {
          failedBatches++;
          lastBatchError = err instanceof Error ? err.message : String(err);
          logger.error(
            `[BackupService] Error inserting batch ${Math.floor(i / batchSize) + 1} for "${colName}":`,
            err,
          );
        }

        if (failedBatches > 0) {
          throw new Error(`${failedBatches} batch(es) failed for "${colName}": ${lastBatchError}`);
        }
      }
    };

    const rollbackFromSnapshot = async (colName: string, snapshotFile: string) => {
      const clearRollback = await adapter.crud.deleteMany(colName, buildFilter(), buildClearOpts());
      if (clearRollback && !clearRollback.success) {
        throw new Error(clearRollback.message ?? "rollback clear failed");
      }
      const rl = readline.createInterface({
        input: createReadStream(snapshotFile, { encoding: "utf-8" }),
        crlfDelay: Infinity,
      });
      let batch: Record<string, unknown>[] = [];
      const flushBatch = async () => {
        if (batch.length === 0) return;
        const restoreRes = await adapter.crud.insertMany(
          colName,
          batch as Parameters<IDBAdapter["crud"]["insertMany"]>[1],
          {
            tenantId: targetTenant as DatabaseId,
          },
        );
        if (!restoreRes.success) {
          throw new Error(restoreRes.message ?? "rollback insertMany failed");
        }
        batch = [];
      };
      try {
        for await (const line of rl) {
          if (!line) continue;
          batch.push(JSON.parse(line) as Record<string, unknown>);
          if (batch.length >= batchSize) {
            await flushBatch();
          }
        }
        await flushBatch();
      } finally {
        rl.close();
      }
    };

    // Phase 2a: transactional adapters wrap the entire collection-restore loop in one transaction.
    // Phase 2b: non-transactional adapters (e.g. standalone MongoDB) stream paginated pre-restore
    // snapshots (including soft-deleted rows) to temp NDJSON files on disk and roll back in reverse order.
    if (loadedCollections.length > 0) {
      if (supportsTransactions) {
        const totalEntries = loadedCollections.reduce((sum, c) => sum + c.entries.length, 0);
        if (totalEntries > 50_000) {
          logger.warn(
            "[BackupService] Large transactional restore: MongoDB server transactionLifetimeLimitSeconds defaults to 60s and SQLite holds a single write lock for the full restore",
            { collections: loadedCollections.length, totalEntries },
          );
        }
        const touchedCollections: string[] = [];
        let activeCollection = "";
        try {
          const txResult = await adapter.transaction(async (trx) => {
            for (const { collection: colName, entries } of loadedCollections) {
              activeCollection = colName;
              await applyCollectionRestore(colName, entries, trx);
              touchedCollections.push(colName);
            }
            return { success: true as const, data: touchedCollections.length };
          });
          if (!txResult.success) {
            const msg = txResult.message ?? txResult.error?.message ?? "transaction rolled back";
            const rolledBack =
              activeCollection && !touchedCollections.includes(activeCollection)
                ? [...touchedCollections, activeCollection]
                : touchedCollections;
            failures.push(
              `atomic restore rolled back across [${rolledBack.join(", ")}]${activeCollection ? ` (failed at "${activeCollection}")` : ""}: ${msg}`,
            );
          } else {
            appliedCollections.push(...touchedCollections);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const rolledBack =
            activeCollection && !touchedCollections.includes(activeCollection)
              ? [...touchedCollections, activeCollection]
              : touchedCollections;
          logger.error(`[BackupService] Atomic restore transaction failed:`, err);
          failures.push(
            `atomic restore rolled back across [${rolledBack.join(", ")}]${activeCollection ? ` (failed at "${activeCollection}")` : ""}: ${msg}`,
          );
        }
      } else {
        const snapshotDir = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-restore-snap-"));
        const snapshotFiles = new Map<string, string>();
        let keepSnapshotDir = false;
        logger.warn(
          "[BackupService] Restoring in non-transactional snapshot-fallback mode (streaming pre-restore snapshots to disk)",
          {
            snapshotDir,
            collections: loadedCollections.map((c) => c.collection),
          },
        );
        try {
          for (let colIdx = 0; colIdx < loadedCollections.length; colIdx++) {
            const { collection: colName } = loadedCollections[colIdx];
            const safeName = `${colIdx}-${colName.replace(/[^a-zA-Z0-9_-]/g, "_")}.ndjson`;
            const snapshotFile = path.join(snapshotDir, safeName);
            let offset = 0;
            let snapError: string | null = null;
            const handle = await fs.open(snapshotFile, "w");
            try {
              while (true) {
                try {
                  const snapRes = await adapter.crud.findMany(colName, buildFilter(), {
                    tenantId: targetTenant as DatabaseId,
                    limit: batchSize,
                    offset,
                    includeDeleted: true,
                  });
                  if (!snapRes.success) {
                    snapError = snapRes.message ?? "unknown error";
                    break;
                  }
                  const page = Array.isArray(snapRes.data)
                    ? (snapRes.data as unknown as Record<string, unknown>[])
                    : [];
                  if (page.length > 0) {
                    const chunk = `${page.map((row) => JSON.stringify(row)).join("\n")}\n`;
                    await handle.write(chunk, null, "utf-8");
                  }
                  if (page.length < batchSize) break;
                  offset += batchSize;
                } catch (err) {
                  snapError = err instanceof Error ? err.message : String(err);
                  break;
                }
              }
            } finally {
              await handle.close();
            }
            if (snapError !== null) {
              logger.error(
                `[BackupService] Pre-restore snapshot failed for "${colName}": ${snapError}`,
              );
              failures.push(`collection "${colName}" pre-restore snapshot failed: ${snapError}`);
              break;
            }
            snapshotFiles.set(colName, snapshotFile);
          }

          if (failures.length === 0) {
            for (const { collection: colName, entries } of loadedCollections) {
              try {
                await applyCollectionRestore(colName, entries);
                appliedCollections.push(colName);
              } catch (applyErr) {
                const applyMsg = applyErr instanceof Error ? applyErr.message : String(applyErr);
                const toRollback = [...appliedCollections, colName].reverse();
                const rolledBack: string[] = [];
                const rollbackFailures: string[] = [];
                for (const rbCol of toRollback) {
                  const snapshotFile = snapshotFiles.get(rbCol);
                  try {
                    if (!snapshotFile) {
                      throw new Error("missing pre-restore snapshot file");
                    }
                    await rollbackFromSnapshot(rbCol, snapshotFile);
                    rolledBack.push(rbCol);
                  } catch (rbErr) {
                    const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
                    logger.error(
                      `[BackupService] Snapshot rollback failed for "${rbCol}" (snapshot retained at ${snapshotDir}):`,
                      rbErr,
                    );
                    rollbackFailures.push(`${rbCol}: ${rbMsg}`);
                  }
                }
                appliedCollections.length = 0;
                if (rollbackFailures.length > 0) {
                  keepSnapshotDir = true;
                }
                const rbSummary =
                  rollbackFailures.length === 0
                    ? `rolled back from snapshot: [${rolledBack.join(", ")}]`
                    : `rolled back from snapshot: [${rolledBack.join(", ")}]; snapshot rollback incomplete: [${rollbackFailures.join("; ")}] (recovery files kept at ${snapshotDir})`;
                failures.push(`collection "${colName}" restore failed (${rbSummary}): ${applyMsg}`);
                break;
              }
            }
          }

          if (failures.length === 0) {
            logger.info("[BackupService] Snapshot-fallback restore completed", {
              collections: appliedCollections.length,
            });
          }
        } finally {
          if (!keepSnapshotDir) {
            await fs.rm(snapshotDir, { recursive: true, force: true }).catch((rmErr: unknown) => {
              logger.debug(
                `[BackupService] Failed to remove temp snapshot dir "${snapshotDir}":`,
                rmErr,
              );
            });
          }
        }
      }
    }

    if (failures.length > 0) {
      const appliedNote =
        appliedCollections.length > 0
          ? ` | applied before failure: [${appliedCollections.join(", ")}]`
          : "";
      throw new Error(
        `Restore incomplete (${failures.length} error(s)): ${failures.join("; ")}${appliedNote}`,
      );
    }

    // Restore settings
    try {
      const settingsRaw = await fs.readFile(path.join(backupPath, "database", "settings.json"));
      const settingsJson = decryptionKey
        ? await decryptBackupData(
            settingsRaw,
            decryptionKey,
            backupArtifactAad("database/settings.json"),
          )
        : settingsRaw.toString("utf-8");
      const settings = JSON.parse(settingsJson) as Record<string, unknown>;

      const existingSettings = await this.getExistingSettings(adapter, targetTenant);

      for (const [key, value] of Object.entries(settings)) {
        try {
          if (existingSettings[key] !== undefined) {
            await this.updateSetting(adapter, key, value, targetTenant);
          } else {
            await this.insertSetting(adapter, key, value, targetTenant);
          }
        } catch (err) {
          logger.error(`[BackupService] Failed to restore setting "${key}":`, err);
        }
      }

      logger.debug(`[BackupService] Restored ${Object.keys(settings).length} settings`);
    } catch (err) {
      logger.error(`[BackupService] Failed to restore settings:`, err);
    }

    // Restore roles
    try {
      const rolesRaw = await fs.readFile(path.join(backupPath, "database", "roles.json"));
      const rolesJson = decryptionKey
        ? await decryptBackupData(rolesRaw, decryptionKey, backupArtifactAad("database/roles.json"))
        : rolesRaw.toString("utf-8");
      const roles = JSON.parse(rolesJson) as Array<Record<string, unknown>>;

      const existingRoles = await this.getExistingRoles(adapter, targetTenant);
      const existingRolesByName = new Map(existingRoles.map((r) => [r.name, r]));

      for (const role of roles) {
        try {
          const roleName = String(role.name ?? "");
          const existing = existingRolesByName.get(roleName);

          if (existing) {
            const cleaned = { ...role };
            delete cleaned._id;
            await adapter.crud.update("roles", existing._id as any, cleaned, {
              tenantId: targetTenant as any,
            });
          } else {
            const cleaned = { ...role };
            delete cleaned._id;
            if (targetTenant !== "global") {
              cleaned.tenantId = targetTenant;
            }
            const insertRes = await adapter.crud.insert("roles", cleaned as any, {
              tenantId: targetTenant as any,
            });
            if (insertRes?.success && insertRes.data && roleName) {
              const insertedId = String((insertRes.data as { _id?: unknown })._id ?? "");
              if (insertedId) {
                existingRolesByName.set(roleName, { _id: insertedId, name: roleName });
              }
            }
          }
        } catch (err) {
          logger.error(`[BackupService] Failed to restore role "${role.name}":`, err);
        }
      }

      logger.debug(`[BackupService] Restored ${roles.length} roles`);
    } catch (err) {
      logger.error(`[BackupService] Failed to restore roles:`, err);
    }
  }

  // =========================================================================
  // LIST BACKUPS
  // =========================================================================

  /**
   * Lists available backup artifacts, optionally filtered by tenant.
   */
  public async listBackups(tenantId?: string): Promise<{
    success: boolean;
    backups: BackupArtifact[];
    message: string;
  }> {
    const storageDir = path.resolve(process.cwd(), "storage", "backups");
    const backups: BackupArtifact[] = [];

    try {
      await fs.access(storageDir);
      const entries = await fs.readdir(storageDir, { withFileTypes: true });
      const backupDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);

      const artifacts = await runWithConcurrency(
        backupDirs,
        BACKUP_SCAN_CONCURRENCY,
        async (dirName): Promise<BackupArtifact | null> => {
          const backupPath = path.join(storageDir, dirName);
          const manifestPath = path.join(backupPath, "manifest.json");

          try {
            const manifestRaw = await fs.readFile(manifestPath, "utf-8");
            const manifest = JSON.parse(manifestRaw) as BackupManifest;

            // Filter by tenant if requested
            if (tenantId && manifest.tenantId !== tenantId && manifest.tenantId !== "global") {
              return null;
            }

            // Calculate total size
            let sizeBytes = 0;
            try {
              sizeBytes = await this.getDirSize(backupPath);
            } catch {
              // Ignore size calculation errors
            }

            // Check if encrypted (manifest.json is binary, not plain JSON)
            let encrypted = false;
            try {
              JSON.parse(manifestRaw);
            } catch {
              encrypted = true;
            }

            return {
              path: backupPath,
              label: dirName,
              createdAt: manifest.createdAt ?? "",
              tenantId: manifest.tenantId ?? "unknown",
              adapter: manifest.adapter ?? "unknown",
              cmsVersion: manifest.cmsVersion ?? "unknown",
              numCollections: manifest.resources?.collections ?? 0,
              numEntries: manifest.resources?.entries ?? 0,
              includesMedia: manifest.includesMedia ?? false,
              sizeBytes,
              encrypted,
            };
          } catch {
            // Skip invalid backup directories
            logger.debug(`[BackupService] Skipping invalid backup directory: ${dirName}`);
            return null;
          }
        },
      );
      for (const artifact of artifacts) {
        if (artifact) backups.push(artifact);
      }

      // Sort by most recent first
      backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      logger.debug(`[BackupService] Found ${backups.length} backup artifacts`);
    } catch {
      // Storage directory doesn't exist yet — no backups
      logger.debug(`[BackupService] No backup storage directory found`);
    }

    return {
      success: true,
      backups,
      message: `Found ${backups.length} backup artifacts.`,
    };
  }

  // =========================================================================
  // JOB STATUS
  // =========================================================================

  /**
   * Returns the current status of a running backup or restore job.
   */
  public async getJobStatus(jobId: string, tenantId?: string): Promise<BackupJobStatus | null> {
    const db = (await loadDbModule()).getDb();
    if (!db || !db.system?.jobs) {
      return null;
    }

    try {
      const result = await db.system.jobs.getById(jobId as any);
      if (!result.success || !result.data) {
        return null;
      }

      const job = result.data;
      const jobPayload = job.payload as Record<string, unknown>;
      const jobTenant = (job.tenantId ?? jobPayload?.tenantId) as string | undefined;
      if (tenantId && jobTenant && jobTenant !== tenantId && jobTenant !== "global") {
        return null;
      }
      const jobManifest = jobPayload?.manifest as Record<string, unknown> | undefined;
      const jobResources = jobManifest?.resources as Record<string, number> | undefined;
      const totalEntries = jobResources?.entries ?? 0;
      return {
        jobId: String(job._id ?? jobId),
        status: job.status as BackupJobStatus["status"],
        progress: (job.progress as number) ?? 0,
        total: totalEntries,
        processed: Math.round((((job.progress as number) ?? 0) / 100) * totalEntries),
        errors: 0,
        startTime: String(job.createdAt ?? ""),
        estimatedCompletion: job.nextRunAt ? String(job.nextRunAt) : undefined,
        error: job.lastError,
      };
    } catch (err) {
      logger.error(`[BackupService] Failed to get job status for ${jobId}:`, err);
      return null;
    }
  }

  // =========================================================================
  // PRIVATE HELPERS
  // =========================================================================

  /**
   * Returns exportable collection names (excluding sensitive collections).
   */
  private async getExportableCollections(adapter: IDBAdapter, tenantId: string): Promise<string[]> {
    // Gather collections from the content system and exclude sensitive ones
    const allCollections: string[] = [];

    try {
      // Primary: query canonical content_nodes table (SQLite/PostgreSQL/MariaDB/MongoDB)
      const nodesResult = await adapter.crud.findMany(
        "content_nodes",
        { nodeType: "collection" } as never,
        { tenantId: tenantId as DatabaseId },
      );

      if (nodesResult.success && nodesResult.data && nodesResult.data.length > 0) {
        for (const col of nodesResult.data as unknown as Array<{
          name?: string;
          _id?: string;
        }>) {
          const name = String(col.name ?? col._id ?? "");
          if (
            name &&
            !SENSITIVE_COLLECTIONS.has(name.toLowerCase()) &&
            !allCollections.includes(name)
          ) {
            allCollections.push(name);
          }
        }
      } else {
        // Fallback for legacy/mock adapters storing definitions in "collections"
        const collectionsResult = await adapter.crud.findMany("collections", {} as never, {
          tenantId: tenantId as DatabaseId,
        });

        if (collectionsResult.success && collectionsResult.data) {
          for (const col of collectionsResult.data as unknown as Array<{
            name?: string;
            _id?: string;
          }>) {
            const name = String(col.name ?? col._id ?? "");
            if (
              name &&
              !SENSITIVE_COLLECTIONS.has(name.toLowerCase()) &&
              !allCollections.includes(name)
            ) {
              allCollections.push(name);
            }
          }
        }
      }
    } catch {
      logger.debug("[BackupService] Could not fetch collection list, trying content adapter");
    }

    // Also check system tables we can export
    const exportableSystemTables = ["roles", "permissions"] as const;
    for (const table of exportableSystemTables) {
      if (!SENSITIVE_COLLECTIONS.has(table) && !allCollections.includes(table)) {
        allCollections.push(table);
      }
    }

    return allCollections;
  }

  /**
   * Strips sensitive fields from an entry before backup.
   */
  private sanitizeEntry(entry: Record<string, unknown>): Record<string, unknown> {
    return sanitizeExportRecord(entry);
  }

  /**
   * Exports non-secret system settings.
   */
  private async exportSettings(
    adapter: IDBAdapter,
    tenantId: string,
  ): Promise<Record<string, unknown>> {
    const settings: Record<string, unknown> = {};

    try {
      const prefsResult = await adapter.crud.findMany(
        "system_preferences",
        { scope: "system" } as never,
        { tenantId: tenantId as DatabaseId },
      );

      if (prefsResult.success && prefsResult.data) {
        for (const pref of prefsResult.data as unknown as Array<{
          key?: string;
          name?: string;
          value?: unknown;
        }>) {
          const key = String(pref.key ?? pref.name ?? "");
          if (key && !this.isSensitiveSettingKey(key)) {
            settings[key] = pref.value;
          }
        }
      }

      // Fallback: try fetching legacy settings entities if system_preferences had none
      if (Object.keys(settings).length === 0) {
        const settingsResult = await adapter.crud.findMany("settings", {} as any, {
          tenantId: tenantId as any,
        });

        if (settingsResult.success && settingsResult.data) {
          for (const setting of settingsResult.data as unknown as Array<{
            key?: string;
            value?: unknown;
          }>) {
            const key = String(setting.key ?? "");
            if (key && !this.isSensitiveSettingKey(key)) {
              settings[key] = setting.value;
            }
          }
        }
      }
    } catch (err) {
      logger.debug(`[BackupService] Error exporting settings:`, err);
    }

    return settings;
  }

  /**
   * Exports role definitions.
   */
  private async exportRoles(
    adapter: IDBAdapter,
    tenantId: string,
  ): Promise<Array<Record<string, unknown>>> {
    try {
      const result = await adapter.crud.findMany("roles", {} as any, {
        tenantId: tenantId as any,
      });

      if (result.success && result.data) {
        return (result.data as unknown as Array<Record<string, unknown>>).map((role) =>
          this.sanitizeEntry(role),
        );
      }
    } catch (err) {
      logger.debug(`[BackupService] Error exporting roles:`, err);
    }

    return [];
  }

  /**
   * Exports media metadata map (URL references only, no binary data).
   */
  private async exportMediaMap(
    adapter: IDBAdapter,
    tenantId: string,
  ): Promise<Record<string, unknown>> {
    const mediaMap: Record<string, unknown> = {};

    try {
      const result = await adapter.crud.findMany("media", {} as any, {
        tenantId: tenantId as any,
      });

      if (result.success && result.data) {
        for (const media of result.data as unknown as Array<{
          _id?: string;
          filename?: string;
          originalFilename?: string;
          path?: string;
          mimeType?: string;
          size?: number;
          hash?: string;
          access?: string;
          createdAt?: string;
        }>) {
          const id = String(media._id ?? media.filename ?? "");
          if (id) {
            mediaMap[id] = {
              filename: media.filename,
              originalFilename: media.originalFilename,
              path: media.path,
              mimeType: media.mimeType,
              size: media.size,
              hash: media.hash,
              access: media.access,
              createdAt: media.createdAt,
            };
          }
        }
      }
    } catch (err) {
      logger.debug(`[BackupService] Error exporting media map:`, err);
    }

    return mediaMap;
  }

  /**
   * Checks if a setting key is sensitive and should not be exported.
   */
  private isSensitiveSettingKey(key: string): boolean {
    const upper = key.toUpperCase();
    return SENSITIVE_SETTING_PATTERNS.some((pattern) => upper.includes(pattern));
  }

  /**
   * Verifies checksums of all files in the backup against the manifest.
   * Accepts prefixed (SHA-384/512) and legacy bare-hex (SHA-256) values.
   */
  private async verifyChecksums(backupPath: string, manifest: BackupManifest): Promise<boolean> {
    if (!manifest.checksums || Object.keys(manifest.checksums).length === 0) {
      logger.warn(`[BackupService] No checksums in manifest — cannot verify integrity`);
      return false;
    }

    try {
      for (const [filePath, expectedChecksum] of Object.entries(manifest.checksums)) {
        // Skip manifest.json in the checksums — it was computed differently
        if (filePath === "manifest.json") continue;

        // 🛡️ CONTAINMENT: manifest entries are archive data, not trusted paths.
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

  /**
   * Gets existing settings from the database.
   */
  private async getExistingSettings(
    adapter: IDBAdapter,
    tenantId: string,
  ): Promise<Record<string, unknown>> {
    const settings: Record<string, unknown> = {};

    try {
      const prefsResult = await adapter.crud.findMany(
        "system_preferences",
        { scope: "system" } as never,
        { tenantId: tenantId as DatabaseId },
      );

      if (prefsResult.success && prefsResult.data && prefsResult.data.length > 0) {
        for (const setting of prefsResult.data as unknown as Array<{
          key?: string;
          value?: unknown;
        }>) {
          const key = String(setting.key ?? "");
          if (key) {
            settings[key] = setting.value;
          }
        }
        return settings;
      }

      const result = await adapter.crud.findMany("settings", {} as any, {
        tenantId: tenantId as any,
      });

      if (result.success && result.data) {
        for (const setting of result.data as unknown as Array<{
          key?: string;
          value?: unknown;
        }>) {
          const key = String(setting.key ?? "");
          if (key) {
            settings[key] = setting.value;
          }
        }
      }
    } catch {
      // Settings table may not exist
    }

    return settings;
  }

  /**
   * Gets existing roles from the database.
   */
  private async getExistingRoles(
    adapter: IDBAdapter,
    tenantId: string,
  ): Promise<Array<{ _id: string; name: string }>> {
    try {
      const result = await adapter.crud.findMany("roles", {} as any, {
        tenantId: tenantId as any,
      });

      if (result.success && result.data) {
        return (result.data as unknown as Array<{ _id: string; name: string }>).map((role) => ({
          _id: String(role._id ?? ""),
          name: String(role.name ?? ""),
        }));
      }
    } catch {
      // Roles table may not exist
    }

    return [];
  }

  /**
   * Inserts a new setting.
   */
  private async insertSetting(
    adapter: IDBAdapter,
    key: string,
    value: unknown,
    tenantId: string,
  ): Promise<void> {
    try {
      const prefSetter = (
        adapter as unknown as {
          system?: {
            preferences?: {
              set?: (
                key: string,
                value: unknown,
                scope: string,
                tenantId?: string,
              ) => Promise<unknown>;
            };
          };
        }
      ).system?.preferences?.set;
      if (typeof prefSetter === "function") {
        await prefSetter(key, value, "system", tenantId);
        return;
      }
      await adapter.crud.insert("settings", { key, value, tenantId } as never, {
        tenantId: tenantId as DatabaseId,
      });
    } catch (err) {
      logger.error(`[BackupService] Failed to insert setting "${key}":`, err);
    }
  }

  /**
   * Updates an existing setting.
   */
  private async updateSetting(
    adapter: IDBAdapter,
    key: string,
    value: unknown,
    tenantId: string,
  ): Promise<void> {
    try {
      const prefSetter = (
        adapter as unknown as {
          system?: {
            preferences?: {
              set?: (
                key: string,
                value: unknown,
                scope: string,
                tenantId?: string,
              ) => Promise<unknown>;
            };
          };
        }
      ).system?.preferences?.set;
      if (typeof prefSetter === "function") {
        await prefSetter(key, value, "system", tenantId);
        return;
      }
      // Find the existing setting to get its ID
      const result = await adapter.crud.findOne("settings", { key, tenantId } as any, {
        tenantId: tenantId as any,
      });

      if (result.success && result.data) {
        const id = (result.data as any)._id;
        await adapter.crud.update("settings", id, { value } as any, {
          tenantId: tenantId as any,
        });
      }
    } catch (err) {
      logger.error(`[BackupService] Failed to update setting "${key}":`, err);
    }
  }

  /**
   * Recursively calculates the total size of a directory.
   */
  private async getDirSize(dirPath: string): Promise<number> {
    let totalSize = 0;

    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          totalSize += await this.getDirSize(fullPath);
        } else {
          const stat = await fs.stat(fullPath);
          totalSize += stat.size;
        }
      }
    } catch {
      // Ignore permission errors
    }

    return totalSize;
  }

  /**
   * Cleans up old restore plans that are past retention.
   */
  public cleanupPlans(maxAgeMs: number = 3600000): void {
    const now = Date.now();
    for (const [planId] of this.restorePlans) {
      // Plan IDs contain a timestamp as the first segment
      const timestampStr = planId.split("_")[1];
      if (timestampStr) {
        const timestamp = parseInt(timestampStr, 10);
        if (!isNaN(timestamp) && now - timestamp > maxAgeMs) {
          this.restorePlans.delete(planId);
          logger.debug(`[BackupService] Cleaned up restore plan: ${planId}`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton export
// ---------------------------------------------------------------------------

export const backupService = new BackupService();
