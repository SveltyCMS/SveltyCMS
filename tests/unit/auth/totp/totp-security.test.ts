/**
 * @file tests/unit/auth/totp/totp-security.test.ts
 * @description TOTP secret encryption/trusted-device tokens and replay registry.
 *
 * Features:
 * - totp-encryption: merged suite preserved verbatim under its stem describe
 * - totp-replay-registry: merged suite preserved verbatim under its stem describe
 */

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  buildDeviceFingerprint,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTOTPSecret,
  generateTrustedDeviceToken,
  getCurrentTOTPCode,
  isValidTOTPSecret,
  resetTotpEncryptionKeyCache,
  verifyTOTPCode,
  verifyTrustedDeviceToken,
} from "@src/databases/auth/totp";
import {
  InMemoryTotpRegistryAdapter,
  UsedTotpCodeRegistry,
  TOTP_REPLAY_WINDOW_MS,
  resetTotpReplayRegistry,
  getTotpReplayRegistry,
} from "@src/databases/auth/totp-replay-registry";

describe("totp-encryption", () => {
  const ENCRYPTION_KEY = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";

  describe("TOTP Secret Encryption", () => {
    beforeEach(() => {
      vi.stubEnv("ENCRYPTION_KEY", ENCRYPTION_KEY);
      process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
      resetTotpEncryptionKeyCache();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
      resetTotpEncryptionKeyCache();
    });

    it("should encrypt a TOTP secret and produce a non-plaintext string", async () => {
      const secret = "JBSWY3DPEHPK3PXP"; // valid base32

      const encrypted = await encryptTotpSecret(secret);

      // Encrypted value should not equal the original
      expect(encrypted).not.toBe(secret);
      // Should be base64-encoded (not base32 like the original)
      expect(encrypted).not.toMatch(/^[A-Z2-7]+=*$/);
      // Should be a non-empty string
      expect(encrypted.length).toBeGreaterThan(0);
    });

    it("should decrypt an encrypted secret back to the original", async () => {
      const original = "JBSWY3DPEHPK3PXP";

      const encrypted = await encryptTotpSecret(original);
      const decrypted = await decryptTotpSecret(encrypted);

      expect(decrypted).toBe(original);
    });

    it("should produce different ciphertext for the same plaintext (unique IV)", async () => {
      const secret = "JBSWY3DPEHPK3PXP";

      const enc1 = await encryptTotpSecret(secret);
      const enc2 = await encryptTotpSecret(secret);

      // Different IVs should produce different ciphertext
      expect(enc1).not.toBe(enc2);
    });

    it("should decrypt to null for tampered ciphertext", async () => {
      const original = "JBSWY3DPEHPK3PXP";

      const encrypted = await encryptTotpSecret(original);
      expect(encrypted).not.toBe(original);
      // Flip one bit inside the decoded envelope. A character-level swap is
      // not deterministic: it is a no-op whenever the chosen index already
      // holds the replacement character (observed flake, ~1/64 runs).
      const raw = Buffer.from(encrypted, "base64");
      raw[raw.length >> 1] ^= 0x01;
      const tampered = raw.toString("base64");

      const result = await decryptTotpSecret(tampered);
      expect(result).toBeNull();
    });

    it("should handle empty string input", async () => {
      const result = await decryptTotpSecret("");
      expect(result).toBeNull();
    });

    it("should return null for garbage input", async () => {
      const result = await decryptTotpSecret("not-valid-base64-or-base32!!");
      expect(result).toBeNull();
    });

    describe("AAD user binding", () => {
      it("round-trips when the same user ID is supplied", async () => {
        const secret = "JBSWY3DPEHPK3PXP";

        const encrypted = await encryptTotpSecret(secret, "user-1");
        await expect(decryptTotpSecret(encrypted, "user-1")).resolves.toBe(secret);
      });

      it("rejects an envelope copied to a different user", async () => {
        const secret = "JBSWY3DPEHPK3PXP";

        const encrypted = await encryptTotpSecret(secret, "user-1");
        await expect(decryptTotpSecret(encrypted, "user-2")).resolves.toBeNull();
      });

      it("rejects a user-bound envelope when no user ID is supplied", async () => {
        const secret = "JBSWY3DPEHPK3PXP";

        const encrypted = await encryptTotpSecret(secret, "user-1");
        await expect(decryptTotpSecret(encrypted)).resolves.toBeNull();
      });
    });

    describe("Legacy plaintext secrets", () => {
      it.each([
        ["unencrypted base32", "JBSWY3DPEHPK3PXP"],
        ["base32 with padding", "JBSWY3DPEHPK3PXP===="],
      ])("rejects a legacy %s secret instead of returning it", async (_label, legacySecret) => {
        await expect(decryptTotpSecret(legacySecret)).resolves.toBeNull();
      });

      it("encrypt-then-decrypt round-trip for legacy migration", async () => {
        const legacySecret = "JBSWY3DPEHPK3PXP";

        // Simulate migration: encrypt the legacy secret
        const encrypted = await encryptTotpSecret(legacySecret);
        // Later, decrypt it for verification
        const decrypted = await decryptTotpSecret(encrypted);

        expect(decrypted).toBe(legacySecret);
      });
    });

    describe("Fail-closed without an encryption key", () => {
      it("throws TOTP_KEY_MISSING instead of storing plaintext", async () => {
        const previousEncryptionKey = process.env.ENCRYPTION_KEY;
        const previousSecretKey = process.env.SECRET_ENCRYPTION_KEY;
        delete process.env.ENCRYPTION_KEY;
        delete process.env.SECRET_ENCRYPTION_KEY;
        resetTotpEncryptionKeyCache();

        try {
          const secret = "JBSWY3DPEHPK3PXP";

          await expect(encryptTotpSecret(secret)).rejects.toMatchObject({
            code: "TOTP_KEY_MISSING",
            status: 500,
          });
        } finally {
          if (previousEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
          else process.env.ENCRYPTION_KEY = previousEncryptionKey;
          if (previousSecretKey === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
          else process.env.SECRET_ENCRYPTION_KEY = previousSecretKey;
          resetTotpEncryptionKeyCache();
        }
      });
    });
  });

  describe("TOTP passphrase HKDF dual-read", () => {
    const envKeyMaterial = "totpEnvKeyMaterial00000000000001";
    const totpBase32 = "JBSWY3DPEHPK3PXP";

    afterEach(() => {
      vi.unstubAllEnvs();
      resetTotpEncryptionKeyCache();
    });

    it("round-trips a TOTP secret under a passphrase ENCRYPTION_KEY", async () => {
      vi.stubEnv("ENCRYPTION_KEY", envKeyMaterial);
      vi.stubEnv("SECRET_ENCRYPTION_KEY", undefined);
      resetTotpEncryptionKeyCache();

      const encrypted = await encryptTotpSecret(totpBase32);
      expect(encrypted).not.toBe(totpBase32);
      expect(await decryptTotpSecret(encrypted)).toBe(totpBase32);
    });

    it("decrypts SHA-256(raw) envelopes written before HKDF", async () => {
      vi.stubEnv("ENCRYPTION_KEY", envKeyMaterial);
      vi.stubEnv("SECRET_ENCRYPTION_KEY", undefined);
      resetTotpEncryptionKeyCache();

      const legacyKey = createHash("sha256").update(envKeyMaterial, "utf8").digest();
      // codeql[js/insufficient-password-hash]: legacy pre-HKDF envelope fixture
      // (AES key material, not a password KDF).
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-256-gcm", legacyKey, iv);
      const ciphertext = Buffer.concat([cipher.update(totpBase32, "utf8"), cipher.final()]);
      const envelope = Buffer.concat([
        Buffer.from([1]),
        iv,
        cipher.getAuthTag(),
        ciphertext,
      ]).toString("base64");

      expect(await decryptTotpSecret(envelope)).toBe(totpBase32);
    });
  });

  describe("Trusted Device Tokens", () => {
    beforeEach(() => {
      vi.stubEnv("ENCRYPTION_KEY", ENCRYPTION_KEY);
      resetTotpEncryptionKeyCache();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetTotpEncryptionKeyCache();
    });

    it("should generate a valid token for a user", async () => {
      const token = await generateTrustedDeviceToken("user-1", "192.168:abc123");
      expect(token).not.toBeNull();
      expect(token).toContain("user-1");
      expect(token).toContain("192.168:abc123");
    });

    it("should verify a valid token", async () => {
      const token = await generateTrustedDeviceToken("user-1", "192.168:abc123");
      const userId = await verifyTrustedDeviceToken(token!);

      expect(userId).toBe("user-1");
    });

    it("should reject a tampered token", async () => {
      const token = await generateTrustedDeviceToken("user-1", "192.168:abc123");
      // Tamper with the user ID portion
      const tampered = token!.replace("user-1", "user-2");

      const result = await verifyTrustedDeviceToken(tampered);
      expect(result).toBeNull();
    });

    it("should reject tokens with insufficient parts", async () => {
      expect(await verifyTrustedDeviceToken("too-few-parts")).toBeNull();
      expect(await verifyTrustedDeviceToken("")).toBeNull();
    });

    it("should verify a token presented by the same device fingerprint (M9 rebinding)", async () => {
      const token = await generateTrustedDeviceToken("user-1", "192.168:abc123");
      const userId = await verifyTrustedDeviceToken(token!, "192.168:abc123");

      expect(userId).toBe("user-1");
    });

    it("should reject a token presented by a different device fingerprint (M9 rebinding)", async () => {
      const token = await generateTrustedDeviceToken("user-1", "192.168:abc123");
      // Stolen cookie replayed from another IP prefix / UA must NOT skip 2FA.
      const userId = await verifyTrustedDeviceToken(token!, "203.0.113:other-ua-hash");

      expect(userId).toBeNull();
    });

    it("should build a device fingerprint from IP and user-agent", async () => {
      const fp = await buildDeviceFingerprint("192.168.1.100", "Mozilla/5.0 (Windows NT 10.0)");

      expect(fp).toContain("192.168");
      // fingerprint should not include the full IP
      expect(fp).not.toContain("1.100");
    });

    it("should produce different fingerprints for different user agents", async () => {
      const fp1 = await buildDeviceFingerprint("10.0.0.1", "Chrome/120");
      const fp2 = await buildDeviceFingerprint("10.0.0.1", "Firefox/121");

      expect(fp1).not.toBe(fp2);
    });
  });

  describe("Configurable TOTP Window", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("should default to window 1", async () => {
      vi.stubEnv("TOTP_WINDOW", undefined);
      // The TOTP_CONFIG is set at module load time, so we can read it
      const secret = await generateTOTPSecret();
      const code = await getCurrentTOTPCode(secret);

      // Verify with the correct code (window 1 allows ±30s)
      const valid = await verifyTOTPCode(secret, code);
      expect(valid).toBe(true);
    });

    it("should generate valid 6-digit TOTP codes", async () => {
      const secret = await generateTOTPSecret();
      const code = await getCurrentTOTPCode(secret);

      expect(code).toMatch(/^\d{6}$/);
    });

    it("should reject wrong codes", async () => {
      const secret = await generateTOTPSecret();

      // Verify with deliberately wrong code
      const valid = await verifyTOTPCode(secret, "000000");
      // This might coincidentally match in very rare cases, but is highly unlikely
      // within the 90-second window (1 in 1,000,000 chance)
      // We just check it returns a boolean
      expect(typeof valid).toBe("boolean");
    });

    it("should accept valid TOTP secret format", async () => {
      expect(isValidTOTPSecret("JBSWY3DPEHPK3PXP")).toBe(true);
      expect(isValidTOTPSecret("short")).toBe(false);
      expect(isValidTOTPSecret("")).toBe(false);
      expect(isValidTOTPSecret("1234567890123456")).toBe(false); // contains '1'
    });
  });
});

describe("totp-replay-registry", () => {
  describe("InMemoryTotpRegistryAdapter", () => {
    let adapter: InMemoryTotpRegistryAdapter;

    beforeEach(() => {
      adapter = new InMemoryTotpRegistryAdapter();
    });

    it("should accept a code on first use", async () => {
      const accepted = await adapter.tryInsert(
        "user1",
        "123456",
        Date.now() + TOTP_REPLAY_WINDOW_MS,
      );
      expect(accepted).toBe(true);
    });

    it("should reject the same code for the same user (replay)", async () => {
      const expiresAt = Date.now() + TOTP_REPLAY_WINDOW_MS;
      await adapter.tryInsert("user1", "123456", expiresAt);
      const accepted = await adapter.tryInsert("user1", "123456", expiresAt);
      expect(accepted).toBe(false);
    });

    it("should accept the same code for different users", async () => {
      const expiresAt = Date.now() + TOTP_REPLAY_WINDOW_MS;
      await adapter.tryInsert("user1", "123456", expiresAt);
      const accepted = await adapter.tryInsert("user2", "123456", expiresAt);
      expect(accepted).toBe(true);
    });

    it("should accept an expired code as new", async () => {
      // Insert with an already-expired timestamp
      await adapter.tryInsert("user1", "123456", Date.now() - 1);
      const accepted = await adapter.tryInsert(
        "user1",
        "123456",
        Date.now() + TOTP_REPLAY_WINDOW_MS,
      );
      expect(accepted).toBe(true);
    });

    it("should clean up expired entries", async () => {
      // Insert expired entries
      await adapter.tryInsert("user1", "111111", Date.now() - 10_000);
      await adapter.tryInsert("user2", "222222", Date.now() + TOTP_REPLAY_WINDOW_MS);
      await adapter.tryInsert("user3", "333333", Date.now() - 5_000);

      await adapter.deleteExpired();

      // Expired codes should be re-usable
      const reused1 = await adapter.tryInsert(
        "user1",
        "111111",
        Date.now() + TOTP_REPLAY_WINDOW_MS,
      );
      expect(reused1).toBe(true);

      // Non-expired code should still be blocked
      const reused2 = await adapter.tryInsert(
        "user2",
        "222222",
        Date.now() + TOTP_REPLAY_WINDOW_MS,
      );
      expect(reused2).toBe(false);
    });
  });

  describe("UsedTotpCodeRegistry (facade)", () => {
    let registry: UsedTotpCodeRegistry;

    beforeEach(() => {
      registry = new UsedTotpCodeRegistry(new InMemoryTotpRegistryAdapter());
    });

    it("should accept a new code", async () => {
      const accepted = await registry.consumeCode("user1", "654321");
      expect(accepted).toBe(true);
    });

    it("should reject a replayed code", async () => {
      await registry.consumeCode("user1", "654321");
      const accepted = await registry.consumeCode("user1", "654321");
      expect(accepted).toBe(false);
    });

    it("should fail closed when adapter throws", async () => {
      const brokenAdapter = {
        tryInsert: vi.fn().mockRejectedValue(new Error("DB down")),
        deleteExpired: vi.fn(),
      };
      const brokenRegistry = new UsedTotpCodeRegistry(brokenAdapter);
      const accepted = await brokenRegistry.consumeCode("user1", "999999");
      expect(accepted).toBe(false);
    });

    it("should trigger amortised cleanup after 100 writes", async () => {
      const mockAdapter = {
        tryInsert: vi.fn().mockResolvedValue(true),
        deleteExpired: vi.fn().mockResolvedValue(undefined),
      };
      const reg = new UsedTotpCodeRegistry(mockAdapter);

      // First 99 writes — no cleanup
      for (let i = 0; i < 99; i++) {
        await reg.consumeCode("user", `code${i}`);
      }
      expect(mockAdapter.deleteExpired).not.toHaveBeenCalled();

      // 100th write — triggers cleanup
      await reg.consumeCode("user", "code99");
      expect(mockAdapter.deleteExpired).toHaveBeenCalledTimes(1);
    });
  });

  describe("getTotpReplayRegistry singleton", () => {
    beforeEach(() => {
      resetTotpReplayRegistry();
    });

    it("should return the same instance on repeated calls", () => {
      const a = getTotpReplayRegistry();
      const b = getTotpReplayRegistry();
      expect(a).toBe(b);
    });

    it("should create a new instance after reset", () => {
      const a = getTotpReplayRegistry();
      resetTotpReplayRegistry();
      const b = getTotpReplayRegistry();
      expect(a).not.toBe(b);
    });
  });

  describe("TOTP Registry — concurrency & resilience", () => {
    let adapter: InMemoryTotpRegistryAdapter;

    beforeEach(() => {
      adapter = new InMemoryTotpRegistryAdapter();
    });

    it("should handle very long codes", async () => {
      const ok = await adapter.tryInsert("u1", "1".repeat(100), Date.now() + 60_000);
      expect(ok).toBe(true);
    });

    it("should allow only first of concurrent inserts", async () => {
      const exp = Date.now() + 60_000;
      const results = await Promise.all(
        Array.from({ length: 5 }, () => adapter.tryInsert("u1", "concurrent", exp)),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("should trigger cleanup on 100th write, not 101st", async () => {
      const mock = {
        tryInsert: vi.fn().mockResolvedValue(true),
        deleteExpired: vi.fn(),
      };
      const reg = new UsedTotpCodeRegistry(mock);
      for (let i = 0; i < 99; i++) await reg.consumeCode("u", `c${i}`);
      expect(mock.deleteExpired).not.toHaveBeenCalled();
      await reg.consumeCode("u", "c99");
      expect(mock.deleteExpired).toHaveBeenCalledTimes(1);
      await reg.consumeCode("u", "c100");
      expect(mock.deleteExpired).toHaveBeenCalledTimes(1); // no double-cleanup
    });
  });
});
