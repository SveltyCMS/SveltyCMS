/**
 * @file tests/unit/scripts/e2e-setup-snapshot.test.ts
 * @description Unit tests for the E2E post-Phase-1 snapshot decision and fingerprint helpers.
 *
 * ### Features:
 * - Eligibility: sharded/no-arg runs reuse; setup/login targets and DEV/CI/FORCE runs never do
 * - Fingerprint: content-hash invalidation on tracked file or MULTI_TENANT/DEMO changes
 * - Validation: mismatched, malformed, legacy or partial snapshots are treated as cache misses
 */

import { utimesSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkSetupSnapshot,
  computeSetupFingerprint,
  E2E_SETUP_SNAPSHOT_SCHEMA_VERSION,
  E2E_SETUP_SNAPSHOT_TRACKED_FILES,
  evaluateSetupSnapshotEligibility,
  parseSetupSnapshotMeta,
  serializeSetupSnapshotMeta,
} from "../../../scripts/runs/e2e-setup-snapshot.ts";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
  writePolicyFixture,
} from "./scripts-policy-test-fixtures";

describe("evaluateSetupSnapshotEligibility", () => {
  const base = {
    devMode: false,
    sharded: false,
    extraPwArgs: [] as string[],
    env: {} as Record<string, string | undefined>,
  };

  it("allows sharded runs with no explicit targets or non-setup specs", () => {
    expect(evaluateSetupSnapshotEligibility({ ...base, sharded: true })).toEqual({
      eligible: true,
      reason: "eligible",
    });
    expect(
      evaluateSetupSnapshotEligibility({
        ...base,
        sharded: true,
        extraPwArgs: ["tests/e2e/smoke.spec.ts", "--project=chromium"],
      }).eligible,
    ).toBe(true);
  });

  it("allows non-sharded runs with explicit non-setup specs or projects", () => {
    expect(
      evaluateSetupSnapshotEligibility({
        ...base,
        extraPwArgs: ["tests/e2e/smoke.spec.ts"],
      }).eligible,
    ).toBe(true);
    expect(
      evaluateSetupSnapshotEligibility({
        ...base,
        extraPwArgs: ["--project=mobile"],
      }).eligible,
    ).toBe(true);
  });

  it("rejects non-sharded runs with no explicit targets (default flow runs Phase 1)", () => {
    expect(evaluateSetupSnapshotEligibility(base)).toEqual({
      eligible: false,
      reason: "default-flow-includes-setup",
    });
  });

  it("rejects runs whose targets or projects include setup/signup/login/auth-setup", () => {
    const setupArgs: string[][] = [
      ["tests/e2e/routes/setup/setup-wizard.spec.ts"],
      ["tests/e2e/routes/login/signup.spec.ts"],
      ["tests/e2e/routes/login/login.spec.ts"],
      ["tests/e2e/auth.setup.ts"],
      ["--project=wizard"],
      ["--project=firstuser"],
      ["--project=auth-setup"],
      ["--project", "wizard"],
      ["--project=chromium", "--project=auth-setup"],
    ];
    for (const extraPwArgs of setupArgs) {
      expect(
        evaluateSetupSnapshotEligibility({ ...base, sharded: true, extraPwArgs }),
        extraPwArgs.join(" "),
      ).toEqual({ eligible: false, reason: "setup-target" });
      expect(
        evaluateSetupSnapshotEligibility({ ...base, extraPwArgs }).eligible,
        extraPwArgs.join(" "),
      ).toBe(false);
    }
  });

  it("rejects DEV_MODE, CI and FORCE_E2E_SETUP runs", () => {
    expect(evaluateSetupSnapshotEligibility({ ...base, sharded: true, devMode: true })).toEqual({
      eligible: false,
      reason: "dev-mode",
    });
    expect(
      evaluateSetupSnapshotEligibility({ ...base, sharded: true, env: { CI: "true" } }),
    ).toEqual({ eligible: false, reason: "ci" });
    expect(evaluateSetupSnapshotEligibility({ ...base, sharded: true, env: { CI: "1" } })).toEqual({
      eligible: false,
      reason: "ci",
    });
    expect(
      evaluateSetupSnapshotEligibility({
        ...base,
        sharded: true,
        env: { FORCE_E2E_SETUP: "1" },
      }),
    ).toEqual({ eligible: false, reason: "force-e2e-setup" });
    expect(
      evaluateSetupSnapshotEligibility({
        ...base,
        sharded: true,
        env: { CI: "false", FORCE_E2E_SETUP: "0" },
      }).eligible,
    ).toBe(true);
  });
});

describe("computeSetupFingerprint", () => {
  afterEach(() => {
    cleanupPolicyTempWorkspaces();
  });

  it("tracks all setup/auth/build inputs", () => {
    expect(E2E_SETUP_SNAPSHOT_TRACKED_FILES).toEqual(
      expect.arrayContaining([
        "build/index.js",
        "build/server/manifest.js",
        "tests/e2e/routes/setup/setup-wizard.spec.ts",
        "tests/e2e/routes/login/signup.spec.ts",
        "tests/e2e/routes/login/login.spec.ts",
        "tests/e2e/auth.setup.ts",
        "tests/e2e/global.setup.ts",
        "tests/e2e/harness-paths.ts",
        "scripts/runs/run-e2e.ts",
        "playwright.config.ts",
      ]),
    );
  });

  it("changes when a tracked file's content changes but not when only mtime changes", () => {
    const root = createPolicyTempWorkspace("svelty-e2e-snapshot-");
    const env = { MULTI_TENANT: "false", DEMO: "false" };
    const authPath = writePolicyFixture(root, "tests/e2e/auth.setup.ts", "// v1");
    writePolicyFixture(root, "build/index.js", "export * from './server/adapter-index.js';");
    const baseline = computeSetupFingerprint({ root, env });
    expect(computeSetupFingerprint({ root, env })).toBe(baseline);

    const future = new Date(Date.now() + 60_000);
    utimesSync(authPath, future, future);
    expect(computeSetupFingerprint({ root, env })).toBe(baseline);

    writePolicyFixture(root, "tests/e2e/auth.setup.ts", "// v2");
    const contentChanged = computeSetupFingerprint({ root, env });
    expect(contentChanged).not.toBe(baseline);

    writePolicyFixture(root, "tests/e2e/auth.setup.ts", "// v1");
    expect(computeSetupFingerprint({ root, env })).toBe(baseline);

    writePolicyFixture(root, "build/server/manifest.js", "export const manifest = 1;\n");
    expect(computeSetupFingerprint({ root, env })).not.toBe(baseline);
  });

  it("changes when MULTI_TENANT or DEMO flags change and hashes missing files deterministically", () => {
    const root = createPolicyTempWorkspace("svelty-e2e-snapshot-");
    const env = { MULTI_TENANT: "false", DEMO: "false" };
    const missingOnly = computeSetupFingerprint({ root, env });
    expect(computeSetupFingerprint({ root, env })).toBe(missingOnly);
    expect(
      computeSetupFingerprint({ root, env: { MULTI_TENANT: "true", DEMO: "false" } }),
    ).not.toBe(missingOnly);
    expect(
      computeSetupFingerprint({ root, env: { MULTI_TENANT: "false", DEMO: "true" } }),
    ).not.toBe(missingOnly);

    writePolicyFixture(root, "tests/e2e/harness-paths.ts", "export const E2E_AUTH_DIR = '';\n");
    expect(computeSetupFingerprint({ root, env })).not.toBe(missingOnly);
  });
});

describe("checkSetupSnapshot", () => {
  const allEntriesPresent = () => true;

  it("accepts meta matching schema version, fingerprint and required entries", () => {
    const fingerprint = "v2:abc123";
    const metaText = serializeSetupSnapshotMeta(fingerprint);
    expect(parseSetupSnapshotMeta(metaText)).toEqual({
      schemaVersion: E2E_SETUP_SNAPSHOT_SCHEMA_VERSION,
      fingerprint,
    });
    expect(checkSetupSnapshot({ metaText, fingerprint, exists: allEntriesPresent })).toEqual({
      usable: true,
      reason: "ok",
    });
  });

  it("treats a fingerprint mismatch as a cache miss", () => {
    expect(
      checkSetupSnapshot({
        metaText: serializeSetupSnapshotMeta("fingerprint-a"),
        fingerprint: "fingerprint-b",
        exists: allEntriesPresent,
      }),
    ).toEqual({ usable: false, reason: "fingerprint-mismatch" });
  });

  it("treats partial snapshot entries as a cache miss", () => {
    const present = new Set(["private.test.ts", "admin.json"]);
    const result = checkSetupSnapshot({
      metaText: serializeSetupSnapshotMeta("fingerprint-a"),
      fingerprint: "fingerprint-a",
      exists: (entry) => present.has(entry),
    });
    expect(result.usable).toBe(false);
    expect(result.reason).toBe("missing-entries");
    expect(result.missingEntries).toEqual(["test-database"]);
  });

  it("treats missing or malformed meta as a cache miss", () => {
    for (const metaText of [null, undefined, "", "{not json", "[]", "null", "{}"] as const) {
      expect(
        checkSetupSnapshot({ metaText, fingerprint: "fingerprint-a", exists: allEntriesPresent })
          .usable,
        String(metaText),
      ).toBe(false);
    }
  });

  it("invalidates legacy meta and older schema versions", () => {
    // Pre-version snapshot: only `fingerprint` in meta.json.
    const legacyMeta = JSON.stringify({ fingerprint: "fingerprint-a" });
    expect(parseSetupSnapshotMeta(legacyMeta)).toBeNull();
    expect(
      checkSetupSnapshot({
        metaText: legacyMeta,
        fingerprint: "fingerprint-a",
        exists: allEntriesPresent,
      }),
    ).toEqual({ usable: false, reason: "meta-missing-or-malformed" });

    const olderSchema = JSON.stringify({
      schemaVersion: E2E_SETUP_SNAPSHOT_SCHEMA_VERSION - 1,
      fingerprint: "fingerprint-a",
    });
    expect(
      checkSetupSnapshot({
        metaText: olderSchema,
        fingerprint: "fingerprint-a",
        exists: allEntriesPresent,
      }),
    ).toEqual({ usable: false, reason: "schema-version-mismatch" });
  });
});
