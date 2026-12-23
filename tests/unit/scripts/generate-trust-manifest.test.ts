/**
 * @file tests/unit/scripts/generate-trust-manifest.test.ts
 * @description Unit tests for the release trust telemetry manifest generator and integrity verifier.
 *
 * Features:
 * - Verifies buildTrustManifest populates required schema, version, SBOM, verification, and SHA-256 integrity fields
 * - Verifies verifyTrustManifestIntegrity passes on intact manifests
 * - Verifies verifyTrustManifestIntegrity fails closed on any single-field tamper
 */

import { describe, expect, it } from "vitest";
import {
  buildTrustManifest,
  DATABASE_PARITY_MATRIX,
  verifyTrustManifestIntegrity,
  type ReleaseTrustManifest,
} from "../../../scripts/release/generate-trust-manifest";
import { POLICY_REPO_ROOT } from "./scripts-policy-test-fixtures";

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

describe("generate-trust-manifest", () => {
  it("builds a complete manifest with valid SHA-256 digests from repo baselines", () => {
    const manifest = buildTrustManifest({
      rootDir: POLICY_REPO_ROOT,
      generatedAt: "2026-11-28T21:00:00.000Z",
      gitCommit: "0123456789abcdef0123456789abcdef01234567",
    });

    expect(manifest.schemaVersion).toBe("1.0.0");
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(manifest.generatedAt).toBe("2026-11-28T21:00:00.000Z");
    expect(manifest.gitCommit).toBe("0123456789abcdef0123456789abcdef01234567");

    expect(manifest.sbom.path).toBe("sbom.json");
    expect(manifest.sbom.present).toBe(true);
    expect(manifest.sbom.sha256).toMatch(SHA256_HEX_REGEX);
    expect(manifest.sbom.bomFormat).toBe("CycloneDX");
    expect(manifest.sbom.componentCount).toBeGreaterThan(0);

    expect(manifest.verification.coverageBudget).not.toBeNull();
    expect(manifest.verification.coverageBudget?.areaCount).toBeGreaterThan(0);
    expect(manifest.verification.coverageBudget?.statementPercent).toBeGreaterThan(0);

    expect(manifest.verification.securityMutationFloors).not.toBeNull();
    expect(manifest.verification.securityMutationFloors?.floorCount).toBeGreaterThan(0);

    expect(manifest.verification.apiContractBaseline).not.toBeNull();
    expect(manifest.verification.apiContractBaseline?.sha256).toMatch(SHA256_HEX_REGEX);
    expect(manifest.verification.apiContractBaseline?.restRouteCount).toBeGreaterThan(0);

    expect(manifest.verification.databaseParityMatrix).toEqual([...DATABASE_PARITY_MATRIX]);

    expect(manifest.integrity.algorithm).toBe("sha256");
    expect(manifest.integrity.canonicalization).toBe("sorted-keys-json");
    expect(manifest.integrity.digest).toMatch(SHA256_HEX_REGEX);
  });

  it("passes integrity verification on an intact manifest", () => {
    const manifest = buildTrustManifest({
      rootDir: POLICY_REPO_ROOT,
      generatedAt: "2026-11-28T21:00:00.000Z",
      gitCommit: "abcdef0123456789abcdef0123456789abcdef01",
    });

    const result = verifyTrustManifestIntegrity(manifest);
    expect(result.valid).toBe(true);
    expect(result.actualDigest).toBe(result.expectedDigest);
  });

  it("fails closed when any single field is tampered", () => {
    const base = buildTrustManifest({
      rootDir: POLICY_REPO_ROOT,
      generatedAt: "2026-11-28T21:00:00.000Z",
      gitCommit: "abcdef0123456789abcdef0123456789abcdef01",
    });

    const tamperedVersion: ReleaseTrustManifest = { ...base, version: "9.9.9" };
    expect(verifyTrustManifestIntegrity(tamperedVersion).valid).toBe(false);

    const tamperedCommit: ReleaseTrustManifest = {
      ...base,
      gitCommit: "0000000000000000000000000000000000000000",
    };
    expect(verifyTrustManifestIntegrity(tamperedCommit).valid).toBe(false);

    const tamperedSbom: ReleaseTrustManifest = {
      ...base,
      sbom: { ...base.sbom, sha256: "0".repeat(64) },
    };
    expect(verifyTrustManifestIntegrity(tamperedSbom).valid).toBe(false);

    const tamperedCoverage: ReleaseTrustManifest = {
      ...base,
      verification: {
        ...base.verification,
        coverageBudget: base.verification.coverageBudget
          ? { ...base.verification.coverageBudget, statementPercent: 100 }
          : null,
      },
    };
    expect(verifyTrustManifestIntegrity(tamperedCoverage).valid).toBe(false);

    const tamperedDigest: ReleaseTrustManifest = {
      ...base,
      integrity: { ...base.integrity, digest: "f".repeat(64) },
    };
    expect(verifyTrustManifestIntegrity(tamperedDigest).valid).toBe(false);
  });
});
