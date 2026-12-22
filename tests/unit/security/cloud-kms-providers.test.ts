/**
 * @file tests/unit/security/cloud-kms-providers.test.ts
 * @description Deep unit tests for all Cloud KMS providers and lifecycle paths in
 * `src/utils/security/cloud-kms.ts`.
 *
 * Features:
 * - AWS KMS GenerateDataKey & Decrypt over mocked egress boundary with SigV4 verification
 * - AWS KMS credential resolution (config vs env), allowUnsignedEndpoint guard, error & malformed JSON paths
 * - HashiCorp Vault Transit generateDataKey & decryptDataKey, URL encoding, error & malformed JSON paths
 * - Local KMS decryptDataKey roundtrip, malformed DEK 400, AAD tamper rejection, SECRET_ENCRYPTION_KEY fallback
 * - Local KMS fail-closed on missing ENCRYPTION_KEY, rotated-DEK reads, plaintext wipe on reset
 * - Field-level envelope encryption/tamper rejection through the KMS-backed key provider
 * - Fail-closed rejection for unimplemented providers (gcp-kms, azure-kv, unknown)
 * - CloudKmsService initialize(), isEnabled(), customAdapter, resolveDek cache/errors, background rotation error
 */

import nodeCrypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const egressMocks = vi.hoisted(() => ({
  validateEgressUrl: vi.fn(async (url: string) => new URL(url)),
  safeFetch: vi.fn(),
}));

vi.mock("@utils/egress-guard", () => ({
  validateEgressUrl: egressMocks.validateEgressUrl,
  safeFetch: egressMocks.safeFetch,
}));

import {
  cloudKms,
  signAwsKmsRequest,
  type KmsAdapter,
  type KmsProviderType,
} from "@src/utils/security/cloud-kms";
import { AppError } from "@utils/error-handling";
import {
  decryptFieldValueSync,
  encryptFieldValueSync,
  resetFieldEncryptionKeyCache,
} from "@src/utils/security/field-encryption";

const VALID_MASTER_SECRET = "a".repeat(64);

describe("Cloud KMS — AWS KMS, Vault, Local, unimplemented providers, and lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cloudKms.reset();
    resetFieldEncryptionKeyCache();
    egressMocks.validateEgressUrl.mockImplementation(async (url: string) => new URL(url));
    vi.stubEnv("ENCRYPTION_KEY", VALID_MASTER_SECRET);
    delete process.env.SECRET_ENCRYPTION_KEY;
    delete process.env.KMS_PROVIDER;
    delete process.env.KMS_KEY_ID;
    delete process.env.KMS_ENDPOINT;
    delete process.env.KMS_REGION;
    delete process.env.KMS_TOKEN;
    delete process.env.KMS_DEK_TTL_MS;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SESSION_TOKEN;
  });

  afterEach(() => {
    cloudKms.reset();
    resetFieldEncryptionKeyCache();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    delete process.env.SECRET_ENCRYPTION_KEY;
    delete process.env.KMS_PROVIDER;
    delete process.env.KMS_KEY_ID;
    delete process.env.KMS_ENDPOINT;
    delete process.env.KMS_REGION;
    delete process.env.KMS_TOKEN;
    delete process.env.KMS_DEK_TTL_MS;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SESSION_TOKEN;
  });

  describe("signAwsKmsRequest (SigV4)", () => {
    it("computes deterministic AWS4-HMAC-SHA256 signatures with and without sessionToken and query params", () => {
      const url = new URL("https://kms.us-west-2.amazonaws.com/?Action=Test");
      const body = JSON.stringify({ KeyId: "alias/prod", KeySpec: "AES_256" });
      const now = new Date("2026-11-28T15:30:45.000Z");

      const withoutToken = signAwsKmsRequest({
        url,
        region: "us-west-2",
        target: "TrentService.GenerateDataKey",
        body,
        credentials: {
          accessKeyId: "AKIAEXAMPLE1",
          secretAccessKey: "SECRETEXAMPLE1",
        },
        now,
      });

      expect(withoutToken["X-Amz-Security-Token"]).toBeUndefined();
      expect(withoutToken["X-Amz-Date"]).toBe("20261128T153045Z");
      expect(withoutToken["X-Amz-Content-Sha256"]).toBe(
        nodeCrypto.createHash("sha256").update(body).digest("hex"),
      );
      expect(withoutToken.Authorization).toContain(
        "Credential=AKIAEXAMPLE1/20261128/us-west-2/kms/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-target, Signature=",
      );

      // Default `now` omitted still yields a valid SigV4 header set
      const liveSigned = signAwsKmsRequest({
        url: new URL("https://kms.us-east-1.amazonaws.com"),
        region: "us-east-1",
        target: "TrentService.Decrypt",
        body: "{}",
        credentials: {
          accessKeyId: "AKIAEXAMPLE2",
          secretAccessKey: "SECRETEXAMPLE2",
          sessionToken: "tok-xyz",
        },
      });
      expect(liveSigned["X-Amz-Security-Token"]).toBe("tok-xyz");
      expect(liveSigned["X-Amz-Date"]).toMatch(/^\d{8}T\d{6}Z$/);
      expect(liveSigned.Authorization).toContain("x-amz-security-token");
    });
  });

  describe("AWS KMS provider", () => {
    it("generates and decrypts a DEK using env credentials and caches the resolved DEK", async () => {
      process.env.AWS_ACCESS_KEY_ID = "AKIAENVKEY";
      process.env.AWS_SECRET_ACCESS_KEY = "ENVSECRETKEY";
      process.env.AWS_SESSION_TOKEN = "ENVSESSION";

      cloudKms.configure({
        provider: "aws-kms",
        keyId: "arn:aws:kms:eu-central-1:111122223333:key/abc",
        region: "eu-central-1",
      });

      const rawDek = nodeCrypto.randomBytes(32);
      const dekB64 = rawDek.toString("base64");
      const wrappedBlob = Buffer.from("aws-ciphertext-blob").toString("base64");

      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({ Plaintext: dekB64, CiphertextBlob: wrappedBlob }),
      });

      const generated = await cloudKms.rotateOrGetActiveDek();
      expect(generated.provider).toBe("aws-kms");
      expect(generated.plaintext.equals(rawDek)).toBe(true);
      expect(generated.encrypted).toBe(wrappedBlob);
      expect(generated.keyId).toMatch(/^kms\.aws-kms\./);

      expect(egressMocks.safeFetch).toHaveBeenCalledWith(
        "https://kms.eu-central-1.amazonaws.com/",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "X-Amz-Target": "TrentService.GenerateDataKey",
            "X-Amz-Security-Token": "ENVSESSION",
            Authorization: expect.stringContaining("AWS4-HMAC-SHA256"),
          }),
        }),
      );

      // Decrypt an uncached historical DEK via resolveDek
      const olderDek = nodeCrypto.randomBytes(32);
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({ Plaintext: olderDek.toString("base64") }),
      });

      const resolved = await cloudKms.resolveDek("kms.aws-kms.old.1234", "wrapped-old-blob");
      expect(resolved.equals(olderDek)).toBe(true);
      expect(egressMocks.safeFetch).toHaveBeenLastCalledWith(
        "https://kms.eu-central-1.amazonaws.com/",
        expect.objectContaining({
          headers: expect.objectContaining({ "X-Amz-Target": "TrentService.Decrypt" }),
          body: JSON.stringify({
            KeyId: "arn:aws:kms:eu-central-1:111122223333:key/abc",
            CiphertextBlob: "wrapped-old-blob",
          }),
        }),
      );

      // Second resolveDek hits in-memory cache without another HTTP call
      const cached = await cloudKms.resolveDek("kms.aws-kms.old.1234", "wrapped-old-blob");
      expect(cached.equals(olderDek)).toBe(true);
      expect(egressMocks.safeFetch).toHaveBeenCalledTimes(2);
    });

    it("enforces SigV4 on official AWS hosts even if allowUnsignedEndpoint=true, and allows unsigned on custom endpoint", async () => {
      // Official AWS endpoint still rejects missing credentials
      expect(() =>
        cloudKms.configure({
          provider: "aws-kms",
          keyId: "alias/k",
          region: "us-east-1",
          allowUnsignedEndpoint: true,
        }),
      ).toThrowError(/SigV4/i);

      // Custom endpoint with allowUnsignedEndpoint=false also rejects missing credentials
      expect(() =>
        cloudKms.configure({
          provider: "aws-kms",
          keyId: "alias/k",
          endpoint: "https://localstack.internal:4566/",
          allowUnsignedEndpoint: false,
        }),
      ).toThrowError(AppError);

      // Custom endpoint with allowUnsignedEndpoint=true sends unsigned headers
      cloudKms.configure({
        provider: "aws-kms",
        keyId: "alias/localstack",
        endpoint: "https://localstack.internal:4566/",
        allowUnsignedEndpoint: true,
      });

      const rawDek = nodeCrypto.randomBytes(32);
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({
          Plaintext: rawDek.toString("base64"),
          CiphertextBlob: "local-blob",
        }),
      });
      await cloudKms.rotateOrGetActiveDek();

      const [, fetchInit] = egressMocks.safeFetch.mock.calls[0] as [
        string,
        { headers: Record<string, string> },
      ];
      expect(fetchInit.headers).toEqual({
        "X-Amz-Target": "TrentService.GenerateDataKey",
        "Content-Type": "application/x-amz-json-1.1",
      });
      expect(fetchInit.headers.Authorization).toBeUndefined();
    });

    it("throws typed 502 errors on AWS KMS HTTP failure, malformed JSON, and missing fields", async () => {
      cloudKms.configure({
        provider: "aws-kms",
        keyId: "alias/err",
        accessKeyId: "AKIA1",
        secretAccessKey: "SEC1",
      });

      // GenerateDataKey HTTP 400
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 400,
        body: '{"__type":"AccessDeniedException"}',
      });
      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 502,
        code: "AWS_KMS_ERROR",
      });

      // GenerateDataKey network failure (!success)
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: false,
        status: 0,
        error: "ECONNRESET",
      });
      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 502,
        code: "AWS_KMS_ERROR",
      });

      // GenerateDataKey malformed JSON
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: "{not-json",
      });
      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 502,
        code: "AWS_KMS_INVALID_RESPONSE",
      });

      // GenerateDataKey missing Plaintext or CiphertextBlob
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({ Plaintext: "only-plaintext" }),
      });
      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 502,
        code: "AWS_KMS_INVALID_RESPONSE",
      });

      // Decrypt HTTP 500
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 500,
        body: "InternalFailure",
      });
      await expect(cloudKms.resolveDek("kms.aws-kms.k.1", "blob")).rejects.toMatchObject({
        status: 502,
        code: "AWS_KMS_ERROR",
      });

      // Decrypt malformed JSON
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: "<<<",
      });
      await expect(cloudKms.resolveDek("kms.aws-kms.k.2", "blob")).rejects.toMatchObject({
        status: 502,
        code: "AWS_KMS_INVALID_RESPONSE",
      });

      // Decrypt missing Plaintext
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({}),
      });
      await expect(cloudKms.resolveDek("kms.aws-kms.k.3", "blob")).rejects.toMatchObject({
        status: 502,
        code: "AWS_KMS_INVALID_RESPONSE",
      });
    });
  });

  describe("HashiCorp Vault Transit provider", () => {
    it("generates and decrypts DEKs with URL-encoded key IDs and trimmed trailing slashes", async () => {
      cloudKms.configure({
        provider: "vault",
        keyId: "tenant/primary key",
        endpoint: "https://vault.internal:8200///",
        token: "hvs.secret-token",
      });

      const rawDek = nodeCrypto.randomBytes(32);
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({
          data: {
            plaintext: rawDek.toString("base64"),
            ciphertext: "vault:v1:encrypted-dek",
          },
        }),
      });

      const gen = await cloudKms.rotateOrGetActiveDek();
      expect(gen.provider).toBe("vault");
      expect(gen.plaintext.equals(rawDek)).toBe(true);
      expect(gen.encrypted).toBe("vault:v1:encrypted-dek");
      expect(egressMocks.safeFetch).toHaveBeenCalledWith(
        "https://vault.internal:8200/v1/transit/datakey/plaintext/tenant%2Fprimary%20key",
        expect.objectContaining({
          method: "POST",
          headers: {
            "X-Vault-Token": "hvs.secret-token",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ bits: 256 }),
        }),
      );

      // Decrypt an uncached DEK
      const decDek = nodeCrypto.randomBytes(32);
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({ data: { plaintext: decDek.toString("base64") } }),
      });

      const resolved = await cloudKms.resolveDek("kms.vault.prev.abcd", "vault:v1:older");
      expect(resolved.equals(decDek)).toBe(true);
      expect(egressMocks.safeFetch).toHaveBeenLastCalledWith(
        "https://vault.internal:8200/v1/transit/decrypt/tenant%2Fprimary%20key",
        expect.objectContaining({
          body: JSON.stringify({ ciphertext: "vault:v1:older" }),
        }),
      );
    });

    it("throws typed 502 errors on Vault HTTP errors, malformed JSON, and missing fields", async () => {
      cloudKms.configure({
        provider: "vault",
        keyId: "svelty-key",
        token: "hvs.valid",
      });

      // Default endpoint fallback used when endpoint omitted
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 403,
        body: '{"errors":["permission denied"]}',
      });
      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 502,
        code: "VAULT_KMS_ERROR",
      });
      expect(egressMocks.validateEgressUrl).toHaveBeenCalledWith(
        "https://127.0.0.1:8200/v1/transit/datakey/plaintext/svelty-key",
      );

      // Malformed JSON on generate
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: "bad-json",
      });
      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 502,
        code: "VAULT_KMS_INVALID_RESPONSE",
      });

      // Missing fields on generate
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({ data: { plaintext: "abc" } }),
      });
      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 502,
        code: "VAULT_KMS_INVALID_RESPONSE",
      });

      // Decrypt error
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: false,
        status: 503,
        error: "vault sealed",
      });
      await expect(cloudKms.resolveDek("kms.vault.k.1", "vault:v1:x")).rejects.toMatchObject({
        status: 502,
        code: "VAULT_KMS_ERROR",
      });

      // Decrypt malformed JSON
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: "{",
      });
      await expect(cloudKms.resolveDek("kms.vault.k.2", "vault:v1:x")).rejects.toMatchObject({
        status: 502,
        code: "VAULT_KMS_INVALID_RESPONSE",
      });

      // Decrypt missing plaintext
      egressMocks.safeFetch.mockResolvedValueOnce({
        success: true,
        status: 200,
        body: JSON.stringify({ data: {} }),
      });
      await expect(cloudKms.resolveDek("kms.vault.k.3", "vault:v1:x")).rejects.toMatchObject({
        status: 502,
        code: "VAULT_KMS_INVALID_RESPONSE",
      });
    });

    it("fails closed when KMS_TOKEN is empty", () => {
      expect(() =>
        cloudKms.configure({ provider: "vault", keyId: "svelty", token: "" }),
      ).toThrowError(/KMS_TOKEN/i);
    });
  });

  describe("Local KMS, unimplemented providers, and CloudKmsService lifecycle", () => {
    it("roundtrips Local KMS wrap/unwrap via resolveDek and rejects malformed or tampered DEKs", async () => {
      vi.stubEnv("ENCRYPTION_KEY", "");
      process.env.SECRET_ENCRYPTION_KEY = "s".repeat(40);

      cloudKms.configure({ provider: "local", keyId: "local-kek-1" });
      const gen = await cloudKms.rotateOrGetActiveDek();
      const expectedBytes = Buffer.from(gen.plaintext);
      const wrapped = gen.encrypted;

      // Reset cache and re-configure with the same master secret + keyId -> resolveDek must unwrap identically
      cloudKms.reset();
      cloudKms.configure({ provider: "local", keyId: "local-kek-1" });
      const unwrapped = await cloudKms.resolveDek(gen.keyId, wrapped);
      expect(unwrapped.equals(expectedBytes)).toBe(true);
      expect(cloudKms.getCachedDekSync(gen.keyId)?.equals(expectedBytes)).toBe(true);
      expect(cloudKms.getCachedDekSync("nonexistent-key")).toBeNull();

      // Malformed DEK (wrong segment count) -> 400 KMS_DEK_MALFORMED
      await expect(cloudKms.resolveDek("kms.local.bad.1", "only-two.parts")).rejects.toMatchObject({
        status: 400,
        code: "KMS_DEK_MALFORMED",
      });

      // Wrong keyId AAD -> AES-GCM auth tag verification throws
      cloudKms.reset();
      cloudKms.configure({ provider: "local", keyId: "different-key-id" });
      await expect(cloudKms.resolveDek("kms.local.other.1", wrapped)).rejects.toThrow();

      // Too-short master secret fails closed
      cloudKms.reset();
      process.env.SECRET_ENCRYPTION_KEY = "too-short";
      expect(() => cloudKms.configure({ provider: "local", keyId: "k" })).toThrowError(
        /at least 32 characters/,
      );
    });

    it("fails closed for gcp-kms, azure-kv, unknown providers, and unconfigured operations", async () => {
      const unsupportedProviders: KmsProviderType[] = [
        "gcp-kms",
        "azure-kv",
        "unknown-cloud" as unknown as KmsProviderType,
      ];
      for (const provider of unsupportedProviders) {
        expect(() => cloudKms.configure({ provider, keyId: "k" })).toThrowError(AppError);
      }

      // Unconfigured errors
      expect(cloudKms.isEnabled()).toBe(false);
      process.env.KMS_PROVIDER = "none";
      expect(cloudKms.isEnabled()).toBe(false);
      process.env.KMS_PROVIDER = "aws-kms";
      expect(cloudKms.isEnabled()).toBe(true);
      delete process.env.KMS_PROVIDER;

      await expect(cloudKms.rotateOrGetActiveDek()).rejects.toMatchObject({
        status: 500,
        code: "KMS_NOT_CONFIGURED",
      });
      await expect(cloudKms.resolveDek("k1", "enc")).rejects.toMatchObject({
        status: 500,
        code: "KMS_NOT_CONFIGURED",
      });

      // Missing encryptedDek for uncached key -> 400 KMS_UNWRAP_FAILED
      cloudKms.configure({ provider: "local", keyId: "k1" });
      await expect(cloudKms.resolveDek("uncached-id")).rejects.toMatchObject({
        status: 400,
        code: "KMS_UNWRAP_FAILED",
      });
    });

    it("supports custom adapters, idempotent initialize(), cached active DEK, and background rotation error handling", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));

      const dek1 = nodeCrypto.randomBytes(32);
      const customAdapter: KmsAdapter = {
        generateDataKey: vi
          .fn()
          .mockResolvedValueOnce({ plaintext: dek1, encrypted: "custom-enc-1" })
          .mockRejectedValueOnce(new Error("KMS temporarily unreachable")),
        decryptDataKey: vi.fn(async () => dek1),
      };

      cloudKms.configure(
        { provider: "local", keyId: "custom-key", dekTtlMs: 5_000 },
        customAdapter,
      );
      expect(cloudKms.isEnabled()).toBe(true);

      // Idempotent initialize() deduplicates concurrent calls and warms DEK once
      const p1 = cloudKms.initialize();
      const p2 = cloudKms.initialize();
      await Promise.all([p1, p2]);
      expect(customAdapter.generateDataKey).toHaveBeenCalledTimes(1);

      // Calling rotateOrGetActiveDek before TTL returns cached DEK without adapter call
      const cached = await cloudKms.rotateOrGetActiveDek();
      expect(cached.plaintext.equals(dek1)).toBe(true);
      expect(customAdapter.generateDataKey).toHaveBeenCalledTimes(1);

      // Advance past TTL: getActiveDekSync returns existing DEK immediately and triggers background refresh
      // (which rejects and is caught cleanly without unhandled rejection)
      vi.advanceTimersByTime(6_000);
      const syncHit = cloudKms.getActiveDekSync();
      expect(syncHit?.plaintext.equals(dek1)).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(customAdapter.generateDataKey).toHaveBeenCalledTimes(2);
    });

    it("fails closed for local KMS when ENCRYPTION_KEY is missing (no hardcoded fallback)", () => {
      vi.stubEnv("ENCRYPTION_KEY", undefined);
      vi.stubEnv("SECRET_ENCRYPTION_KEY", undefined);

      let caught: unknown;
      try {
        cloudKms.configure({ provider: "local", keyId: "master-key" });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).code).toBe("KMS_MASTER_KEY_MISSING");
    });

    it("encrypts and decrypts a collection field with a KMS envelope", async () => {
      process.env.KMS_PROVIDER = "local";
      process.env.KMS_KEY_ID = "enterprise-vault-key";
      await cloudKms.initialize();

      const context = { tenantId: "tenant-acme", collectionId: "customers" };
      const secretData = {
        ssn: "123-45-6789",
        creditCard: "4111-2222-3333-4444",
        balance: 15420.5,
      };

      const envelope = encryptFieldValueSync(secretData, context, "billing");
      expect(envelope).toMatch(/^v2:kms\.local\.enterprise-vault-key\./);
      expect(decryptFieldValueSync(envelope, context, "billing")).toEqual(secretData);
    });

    it("fails closed when KMS field ciphertext or AAD is tampered", async () => {
      process.env.KMS_PROVIDER = "local";
      process.env.KMS_KEY_ID = "enterprise-vault-key";
      await cloudKms.initialize();

      const context = { tenantId: "tenant-acme", collectionId: "customers" };
      const envelope = encryptFieldValueSync("classified-data", context, "notes");

      // Attempt decryption under a different tenant (swap attack)
      const tamperedTenant = decryptFieldValueSync(
        envelope,
        { tenantId: "tenant-evil", collectionId: "customers" },
        "notes",
      );
      expect(tamperedTenant).toBeNull();

      // Attempt decryption under a different field name
      const tamperedField = decryptFieldValueSync(envelope, context, "other_field");
      expect(tamperedField).toBeNull();
    });

    it("keeps decrypting rows encrypted under a rotated DEK while cached and wipes plaintext on reset", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));

      cloudKms.configure({ provider: "local", keyId: "rotating-key", dekTtlMs: 1 });
      const firstDek = await cloudKms.rotateOrGetActiveDek();
      const ctx = { tenantId: "t1", collectionId: "secrets" };
      const firstEnvelope = encryptFieldValueSync("before-rotation", ctx, "token");

      // Expire the TTL deterministically instead of sleeping in real time.
      vi.advanceTimersByTime(2);
      const secondDek = await cloudKms.rotateOrGetActiveDek();
      expect(secondDek.keyId).not.toBe(firstDek.keyId);

      // Envelope encrypted under the first DEK must still decrypt via getCachedDekSync
      expect(decryptFieldValueSync(firstEnvelope, ctx, "token")).toBe("before-rotation");

      // Reset must zero out plaintext DEK bytes in place
      const firstBufRef = firstDek.plaintext;
      cloudKms.reset();
      expect(firstBufRef.every((byte) => byte === 0)).toBe(true);
    });
  });
});
