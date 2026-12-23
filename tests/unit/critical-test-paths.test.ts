/**
 * @file tests/unit/critical-test-paths.test.ts
 * @description Enforces the P0 critical-test manifest in CI.
 *
 * `tests/critical-test-paths.ts` is documented as the "single source of truth"
 * for P0 API/integration domains and E2E journeys, but historically nothing
 * invoked `verifyCriticalTestCoverage()` — so the manifest was decorative. This
 * test closes that gap: every P0 test file must exist on disk and contain at
 * least one test case.
 */

import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import {
  CRITICAL_TEST_MANIFEST,
  entryReferencesAny,
  verifyCriticalTestCoverage,
} from "../critical-test-paths";

const PROJECT_ROOT = resolve(import.meta.dirname, "../..");

describe("P0 critical test manifest", () => {
  it("passes coverage verification (all P0 files exist and are populated)", () => {
    const result = verifyCriticalTestCoverage({ projectRoot: PROJECT_ROOT });
    if (!result.passed) {
      const detail = result.gaps
        .map((g) => `  [${g.type}] ${g.filePath} — ${g.message}`)
        .join("\n");
      expect(result.gaps, `P0 critical test gaps:\n${detail}`).toEqual([]);
    }
    expect(result.passed).toBe(true);
  });

  it("declares auth-boundary domains with source references", () => {
    for (const key of [
      "auth-mfa-login",
      "auth-session-minting",
      "auth-sso-federation",
      "auth-remote-boundary",
      "remote-command-surface",
    ]) {
      const entry = CRITICAL_TEST_MANIFEST.find((candidate) => candidate.key === key);
      expect(entry, `${key} must be in the critical manifest`).toBeDefined();
      expect(entry?.requiredReferences?.length, `${key} needs source references`).toBeGreaterThan(
        0,
      );
    }
  });

  it("rejects entries whose tests do not reference the declared source modules", () => {
    expect(entryReferencesAny(["import { X } from '@src/other'"], ["@src/routes/login"])).toBe(
      false,
    );
    expect(
      entryReferencesAny(
        ["import { X } from '@src/routes/login/auth.remote'"],
        ["@src/routes/login"],
      ),
    ).toBe(true);
  });
});
