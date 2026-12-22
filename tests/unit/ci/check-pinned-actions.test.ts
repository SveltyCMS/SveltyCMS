/**
 * @file tests/unit/ci/check-pinned-actions.test.ts
 * @description Contract test ensuring all GitHub Actions references in workflow
 * and action definitions are pinned by immutable commit SHAs (OpenSSF Scorecard).
 */

import { describe, expect, it } from "vitest";
import { scanPinnedActions } from "../../../scripts/check/check-pinned-actions";

describe("check-pinned-actions", () => {
  it("verifies all repository actions are pinned to commit SHAs", () => {
    const result = scanPinnedActions();
    expect(result.scannedFiles).toBeGreaterThanOrEqual(7);
    expect(result.totalActions).toBeGreaterThanOrEqual(68);
    expect(result.violations).toEqual([]);
  });
});
