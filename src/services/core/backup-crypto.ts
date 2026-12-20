/**
 * @file src/services/core/backup-crypto.ts
 * @description AES-256-GCM (`SCHB3`/`SCHB2`) and hybrid PQC (`SCHP1`/`SCHP2`)
 * backup artifact encryption, decryption, AAD binding, and key-ring rotation.
 *
 * Features:
 * - Pure cryptographic leaf module with zero DB, queue, or event-bus coupling
 * - Per-artifact AAD binding for `SCHB3` and `SCHP2` envelopes
 * - Backward-compatible decryption for legacy `SCHB2`, `SCHP1`, and raw IV envelopes
 * - Key-ring rotation lookup via `BACKUP_KEY_ID` and `BACKUP_KEY_RING`
 * - Magic-header detection for encrypted backup manifests
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { raise } from "@utils/error-handling";
import { logger } from "@utils/logger";
import {
  AES256_HKDF_INFO,
  AES256_HKDF_SALT,
  aesGcmDecryptWithKeys,
  resolveStaticAesKey,
} from "@utils/security/crypto";
import {
  deriveKeyId,
  encodeBackupEnvelope,
  keysForEnvelope,
  parseBackupEnvelope,
  parseKeyRingJson,
  type ResolvedKeyRing,
} from "@utils/security/envelope";
import { hybridOpen, hybridSeal, isMlKemAvailable } from "@utils/security/hybrid-kem";

const BACKUP_AES_ALGORITHM = "aes-256-gcm";
const BACKUP_IV_LENGTH = 12; // NIST SP 800-38D recommended GCM nonce
const BACKUP_AUTH_TAG_LENGTH = 16;
const HYBRID_BACKUP_MAGIC = Buffer.from("SCHP1", "ascii");
/** AAD-bound hybrid PQC backup envelope (`"SCHP2"` + ML-KEM-768 / X25519+ML-KEM-768). */
const HYBRID_BACKUP_MAGIC_V2 = Buffer.from("SCHP2", "ascii");
const HYBRID_BACKUP_AAD = Buffer.from("sveltycms-backup-v1", "utf8");
/** AAD-bound v3 envelope: `"SCHB3"[kidLen][kid][iv][ciphertext][tag]`. */
const BACKUP_V3_MAGIC = Buffer.from("SCHB3", "ascii");
const BACKUP_V2_MAGIC = Buffer.from("SCHB2", "ascii");
const BACKUP_AAD_PREFIX = "svelty-backup:v2";
const BACKUP_KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

const ENCRYPTED_MAGICS: readonly Buffer[] = [
  BACKUP_V3_MAGIC,
  BACKUP_V2_MAGIC,
  HYBRID_BACKUP_MAGIC_V2,
  HYBRID_BACKUP_MAGIC,
];

function hybridBackupArtifactAad(aad: string): Buffer {
  return Buffer.from(`sveltycms-backup-v2:${aad}`, "utf8");
}

/**
 * Returns true when a raw backup blob starts with a known SveltyCMS encrypted envelope magic.
 */
export function isEncryptedBackupBlob(blob: Buffer): boolean {
  return ENCRYPTED_MAGICS.some(
    (magic) => blob.length >= magic.length && blob.subarray(0, magic.length).equals(magic),
  );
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
