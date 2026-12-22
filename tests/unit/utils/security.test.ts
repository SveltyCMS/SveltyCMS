/**
 * @file tests/unit/utils/security.test.ts
 * @description Tests for cryptographic utility functions.
 *
 * Tests:
 * - Password hashing (Argon2id)
 * - Checksum generation
 * - Security properties
 *
 * Note: the legacy password-based encryptData/decryptData/deriveKey helpers
 * were removed (dead code — see src/utils/security/crypto.ts); static-key
 * encryption is covered by static-aes-key/settings-crypto/totp-encryption tests.
 */

import { hashPassword, verifyPassword } from "@src/utils/security/crypto";
import { createChecksum } from "@src/utils/security/checksum";
import { timingSafeStringEqual } from "@src/utils/native-utils";
import { constantTimeBufferEqual } from "@src/utils/security/constant-time";
import { describe, it, expect } from "vitest";

describe("Crypto Utils - Password Hashing", () => {
  it.each([
    { label: "standard password", password: "TestPassword123!", wrong: "WrongPassword123!" },
    { label: "empty password", password: "", wrong: "not-empty" },
    { label: "long password", password: "a".repeat(1000), wrong: "a".repeat(999) },
    {
      label: "special characters",
      password: "!@#$%^&*()_+-=[]{}|;:,.<>?/~`",
      wrong: "!@#$%^&*()_+-=[]{}|;:,.<>?/~?",
    },
    { label: "unicode password", password: "パスワード🔒密码", wrong: "パスワード🔒密码x" },
  ])(
    "hashes and verifies a $label",
    async ({ password, wrong }) => {
      const hash = await hashPassword(password);
      expect(typeof hash).toBe("string");
      expect(hash.length).toBeGreaterThan(0);
      expect(hash).toContain("$argon2");

      expect(await verifyPassword(hash, password)).toBe(true);
      expect(await verifyPassword(hash, wrong)).toBe(false);
    },
    60000,
  );

  it("should create unique hashes for same password", async () => {
    const password = "TestPassword123!";
    const hash1 = await hashPassword(password);
    const hash2 = await hashPassword(password);

    // Hashes should be different due to unique salts
    expect(hash1).not.toBe(hash2);
  }, 60000);
});

describe("Crypto Utils - Checksum", () => {
  it("should create checksum for string", async () => {
    const data = "test data";
    const checksum = await createChecksum(data);

    expect(typeof checksum).toBe("string");
    expect(checksum.length).toBeGreaterThan(0);
  });

  it("should create checksum for object", async () => {
    const data = { key: "value", number: 123 };
    const checksum = await createChecksum(data);

    expect(typeof checksum).toBe("string");
    expect(checksum.length).toBeGreaterThan(0);
  });

  it("should create consistent checksums", async () => {
    const data = "test data";
    const checksum1 = await createChecksum(data);
    const checksum2 = await createChecksum(data);

    expect(checksum1).toBe(checksum2);
  });

  it("should create different checksums for different data", async () => {
    const checksum1 = await createChecksum("data1");
    const checksum2 = await createChecksum("data2");

    expect(checksum1).not.toBe(checksum2);
  });

  it("should handle object property order", async () => {
    const obj1 = { a: 1, b: 2 };
    const obj2 = { b: 2, a: 1 };

    const checksum1 = await createChecksum(obj1);
    const checksum2 = await createChecksum(obj2);

    // JSON.stringify does NOT sort keys, so order matters
    expect(checksum1).not.toBe(checksum2);
  });
  it("should handle nested objects", async () => {
    const data = {
      level1: {
        level2: {
          value: "nested",
        },
      },
    };

    const checksum = await createChecksum(data);
    expect(typeof checksum).toBe("string");
  });

  it("should handle arrays", async () => {
    const data = [1, 2, 3, 4, 5];
    const checksum = await createChecksum(data);

    expect(typeof checksum).toBe("string");
  });

  it("should handle null", async () => {
    // null stringifies to 'null'
    const checksumNull = await createChecksum(null);
    expect(typeof checksumNull).toBe("string");
    expect(checksumNull.length).toBe(64); // SHA-256 hex is 64 chars
  });
});

describe("Crypto Utils - Security Properties", () => {
  it("should use Argon2id algorithm", async () => {
    const hash = await hashPassword("test");

    // Argon2id hashes start with $argon2id$
    expect(hash.startsWith("$argon2id$")).toBe(true);
  }, 60000);

  it("timingSafeStringEqual correctly checks equality in constant time", () => {
    expect(timingSafeStringEqual("token123", "token123")).toBe(true);
    expect(timingSafeStringEqual("token123", "token124")).toBe(false);
    expect(timingSafeStringEqual("token123", "token1234")).toBe(false);
    expect(timingSafeStringEqual("", "")).toBe(true);
    expect(timingSafeStringEqual("a", "")).toBe(false);
    expect(timingSafeStringEqual(null as any, "abc")).toBe(false);
  });

  it("constantTimeBufferEqual correctly checks buffer equality without length leaks", () => {
    const bufA = Buffer.from("secret-hash-12345");
    const bufB = Buffer.from("secret-hash-12345");
    const bufC = Buffer.from("secret-hash-12349");
    const bufDiffLen = Buffer.from("secret-hash-123");
    const bufWithTrailingZero = Buffer.from("secret-hash-123\0\0");

    expect(constantTimeBufferEqual(bufA, bufB)).toBe(true);
    expect(constantTimeBufferEqual(bufA, bufC)).toBe(false);
    expect(constantTimeBufferEqual(bufA, bufDiffLen)).toBe(false);
    expect(constantTimeBufferEqual(bufDiffLen, bufA)).toBe(false);
    expect(constantTimeBufferEqual(bufDiffLen, bufWithTrailingZero)).toBe(false);
  });
});
