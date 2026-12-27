/**
 * @file tests/unit/security/security-hashing.test.ts
 * @description Credential hashing, Argon2id profile selection, and checksum profile algorithms.
 *
 * Features:
 * - credential-hash: merged suite preserved verbatim under its stem describe
 * - argon2-profile-selector: merged suite preserved verbatim under its stem describe
 * - checksum-profile: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, vi } from "vitest";
import {
  hashCredentialSha256Hex,
  hashCredentialSha256HexSync,
} from "@src/utils/security/credential-hash";
import { logger } from "@utils/logger";
import {
  createChecksum as createLegacyChecksum,
  createChecksum,
  isPrefixedChecksum,
  resolveChecksumAlgorithm,
  verifyChecksum,
} from "@utils/security/checksum";

describe("credential-hash", () => {
  describe("hashCredentialSha256Hex", () => {
    it("should produce deterministic hex SHA-256 output", async () => {
      const hash = await hashCredentialSha256Hex("test-credential");
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(await hashCredentialSha256Hex("test-credential")).toBe(hash);
    });

    it("should differ for different inputs", async () => {
      const a = await hashCredentialSha256Hex("token-a");
      const b = await hashCredentialSha256Hex("token-b");
      expect(a).not.toBe(b);
    });

    it("sync and async hashes should match", async () => {
      const asyncHash = await hashCredentialSha256Hex("sync-parity-token");
      expect(hashCredentialSha256HexSync("sync-parity-token")).toBe(asyncHash);
    });
  });
});

describe("argon2-profile-selector", () => {
  const ENV_KEYS = [
    "NODE_ENV",
    "VITEST",
    "BUN_TEST",
    "TEST_MODE",
    "VITE_TEST_MODE",
    "PLAYWRIGHT_TEST",
    "BENCHMARK",
  ] as const;

  type EnvKey = (typeof ENV_KEYS)[number];

  const PROD_PROFILE = { memoryCost: 65_536, timeCost: 3, parallelism: 4, type: 2 };
  const TEST_PROFILE = { memoryCost: 1024, timeCost: 1, parallelism: 1, type: 2 };

  /**
   * Import `@utils/security/crypto` with exactly the given environment: every
   * key in ENV_KEYS is cleared first so the harness defaults (VITEST=true,
   * NODE_ENV=test from tests/unit/setup.ts) cannot leak into the scenario.
   */
  async function loadCryptoWithEnv(env: Partial<Record<EnvKey, string>>) {
    const saved = new Map<EnvKey, string | undefined>();
    for (const key of ENV_KEYS) saved.set(key, process.env[key]);
    try {
      for (const key of ENV_KEYS) delete process.env[key];
      for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) process.env[key as EnvKey] = value;
      }
      vi.resetModules();
      return await import("@utils/security/crypto");
    } finally {
      for (const key of ENV_KEYS) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  describe("Argon2id profile selector", () => {
    it("uses the 64 MB profile in production", async () => {
      const { ARGON2_CONFIG } = await loadCryptoWithEnv({ NODE_ENV: "production" });
      expect(ARGON2_CONFIG).toEqual(PROD_PROFILE);
    });

    it("ignores TEST_MODE, PLAYWRIGHT_TEST, VITE_TEST_MODE and BENCHMARK in production", async () => {
      const scenarios: Partial<Record<EnvKey, string>>[] = [
        { NODE_ENV: "production", TEST_MODE: "true" },
        { NODE_ENV: "production", PLAYWRIGHT_TEST: "true" },
        { NODE_ENV: "production", TEST_MODE: "true", PLAYWRIGHT_TEST: "true" },
        {
          NODE_ENV: "production",
          TEST_MODE: "true",
          PLAYWRIGHT_TEST: "true",
          VITE_TEST_MODE: "true",
          BENCHMARK: "true",
        },
      ];

      for (const env of scenarios) {
        const { ARGON2_CONFIG } = await loadCryptoWithEnv(env);
        expect(ARGON2_CONFIG, JSON.stringify(env)).toEqual(PROD_PROFILE);
      }
    });

    it("keeps the 64 MB profile in production even with harness flags set", async () => {
      const scenarios: Partial<Record<EnvKey, string>>[] = [
        { NODE_ENV: "production", VITEST: "true" },
        { NODE_ENV: "production", BUN_TEST: "true" },
        { NODE_ENV: "production", VITEST: "true", BUN_TEST: "true" },
        {
          NODE_ENV: "production",
          VITEST: "true",
          BUN_TEST: "true",
          TEST_MODE: "true",
          PLAYWRIGHT_TEST: "true",
        },
      ];

      for (const env of scenarios) {
        const { ARGON2_CONFIG } = await loadCryptoWithEnv(env);
        expect(ARGON2_CONFIG, JSON.stringify(env)).toEqual(PROD_PROFILE);
      }
    });

    it("uses the 64 MB profile when NODE_ENV is missing", async () => {
      const { ARGON2_CONFIG } = await loadCryptoWithEnv({ TEST_MODE: "true" });
      expect(ARGON2_CONFIG).toEqual(PROD_PROFILE);
    });

    it("keeps production parameters for a development/preview server", async () => {
      const { ARGON2_CONFIG } = await loadCryptoWithEnv({
        NODE_ENV: "development",
        TEST_MODE: "true",
      });
      expect(ARGON2_CONFIG).toEqual(PROD_PROFILE);
    });

    it("selects the 1 MB profile only for explicit non-production test runtimes", async () => {
      const scenarios: Partial<Record<EnvKey, string>>[] = [
        { NODE_ENV: "test" },
        { NODE_ENV: "test", VITEST: "true" },
        { VITEST: "true" },
        { BUN_TEST: "true" },
      ];

      for (const env of scenarios) {
        const { ARGON2_CONFIG } = await loadCryptoWithEnv(env);
        expect(ARGON2_CONFIG, JSON.stringify(env)).toEqual(TEST_PROFILE);
      }
    });

    it("hashPassword encodes the production parameters in production", async () => {
      const { hashPassword } = await loadCryptoWithEnv({
        NODE_ENV: "production",
        TEST_MODE: "true",
      });
      const hash = await hashPassword("argon2-profile-test");
      const [algorithm, version, params] = hash.split("$").slice(1, 4);
      expect(algorithm).toBe("argon2id");
      expect(version).toBe("v=19");
      expect(params.split(",").sort()).toEqual(["m=65536", "p=4", "t=3"]);
    });
  });
});

describe("checksum-profile", () => {
  const SAMPLE = { id: "entry-1", title: "Checksum profile", revision: 3 };

  describe("checksum profile", () => {
    describe("createChecksum", () => {
      it("defaults to bare SHA-256 hex", () => {
        const checksum = createChecksum(SAMPLE);

        expect(checksum).toMatch(/^[0-9a-f]{64}$/);
        expect(isPrefixedChecksum(checksum)).toBe(false);
      });

      it("matches the legacy SHA-256 serialization from crypto.ts", async () => {
        const legacy = await createLegacyChecksum(SAMPLE);

        expect(createChecksum(SAMPLE, "sha256")).toBe(legacy);
      });

      it("emits a prefixed SHA-384 digest with the correct length", () => {
        const checksum = createChecksum(SAMPLE, "sha384");

        expect(checksum).toMatch(/^sha384:[0-9a-f]{96}$/);
        expect(checksum.slice("sha384:".length)).toHaveLength(96);
      });

      it("emits a prefixed SHA-512 digest with the correct length", () => {
        const checksum = createChecksum(SAMPLE, "sha512");

        expect(checksum).toMatch(/^sha512:[0-9a-f]{128}$/);
        expect(checksum.slice("sha512:".length)).toHaveLength(128);
      });
    });

    describe("verifyChecksum", () => {
      it("accepts a legacy bare SHA-256 value", () => {
        const checksum = createChecksum(SAMPLE, "sha256");

        expect(checksum).not.toContain(":");
        expect(verifyChecksum(checksum, SAMPLE)).toBe(true);
      });

      it("accepts a prefixed SHA-384 value", () => {
        const checksum = createChecksum(SAMPLE, "sha384");

        expect(verifyChecksum(checksum, SAMPLE)).toBe(true);
      });

      it("accepts a prefixed SHA-512 value", () => {
        const checksum = createChecksum(SAMPLE, "sha512");

        expect(verifyChecksum(checksum, SAMPLE)).toBe(true);
      });

      it("rejects tampered data for every algorithm", () => {
        for (const algorithm of ["sha256", "sha384", "sha512"] as const) {
          const checksum = createChecksum(SAMPLE, algorithm);

          expect(verifyChecksum(checksum, { ...SAMPLE, title: "tampered" })).toBe(false);
        }
      });

      it("rejects a checksum whose hex is tampered", () => {
        const checksum = createChecksum(SAMPLE, "sha512");
        const lastChar = checksum.at(-1);
        const tampered = `${checksum.slice(0, -1)}${lastChar === "0" ? "1" : "0"}`;

        expect(verifyChecksum(tampered, SAMPLE)).toBe(false);
      });

      it("fails closed on malformed or unknown input", () => {
        const malformed = [
          "",
          "not-a-checksum",
          "sha1:0123456789abcdef",
          "sha999:0123456789abcdef",
          "sha384:",
          `sha384:${"a".repeat(64)}`, // wrong length for SHA-384
          `sha512:${"z".repeat(128)}`, // not hex
          "a".repeat(63), // legacy SHA-256 must be exactly 64 hex chars
        ];

        for (const value of malformed) {
          expect(verifyChecksum(value, SAMPLE)).toBe(false);
        }
      });

      it("fails closed on data that cannot be serialized", () => {
        const checksum = createChecksum(SAMPLE, "sha384");

        expect(verifyChecksum(checksum, undefined)).toBe(false);
      });
    });

    describe("isPrefixedChecksum", () => {
      it("recognizes well-formed SHA-384/SHA-512 values", () => {
        expect(isPrefixedChecksum(createChecksum(SAMPLE, "sha384"))).toBe(true);
        expect(isPrefixedChecksum(createChecksum(SAMPLE, "sha512"))).toBe(true);
      });

      it("rejects bare legacy and malformed values", () => {
        expect(isPrefixedChecksum(createChecksum(SAMPLE, "sha256"))).toBe(false);
        expect(isPrefixedChecksum("sha384:" + "a".repeat(10))).toBe(false);
        expect(isPrefixedChecksum("sha999:" + "a".repeat(96))).toBe(false);
        expect(isPrefixedChecksum("")).toBe(false);
      });
    });

    describe("resolveChecksumAlgorithm", () => {
      it("defaults to sha256 when unset or empty", () => {
        expect(resolveChecksumAlgorithm({})).toBe("sha256");
        expect(resolveChecksumAlgorithm({ CHECKSUM_ALGORITHM: "" })).toBe("sha256");
        expect(resolveChecksumAlgorithm({ CHECKSUM_ALGORITHM: "   " })).toBe("sha256");
      });

      it("honours configured values case-insensitively", () => {
        expect(resolveChecksumAlgorithm({ CHECKSUM_ALGORITHM: "sha384" })).toBe("sha384");
        expect(resolveChecksumAlgorithm({ CHECKSUM_ALGORITHM: "SHA512" })).toBe("sha512");
        expect(resolveChecksumAlgorithm({ CHECKSUM_ALGORITHM: " Sha256 " })).toBe("sha256");
      });

      it("falls back to sha256 and logs debug for unknown values", () => {
        const debug = vi.spyOn(logger, "debug");

        expect(resolveChecksumAlgorithm({ CHECKSUM_ALGORITHM: "md5" })).toBe("sha256");
        expect(debug).toHaveBeenCalledOnce();

        debug.mockRestore();
      });
    });
  });
});
