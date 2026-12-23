/**
 * @file tests/unit/ci/check-pinned-actions.test.ts
 * @description Contract tests for GitHub workflow and action definitions: every
 * `uses:` reference is pinned by an immutable commit SHA (OpenSSF Scorecard) and
 * every workflow/composite-action YAML file parses cleanly and fails closed on
 * malformed YAML.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanPinnedActions } from "../../../scripts/check/check-pinned-actions";
import { validateWorkflowYaml } from "../../../scripts/check/check-workflow-yaml";

describe("check-pinned-actions", () => {
  it("verifies all repository actions are pinned to commit SHAs", () => {
    const result = scanPinnedActions();
    expect(result.scannedFiles).toBeGreaterThanOrEqual(7);
    expect(result.totalActions).toBeGreaterThanOrEqual(68);
    expect(result.violations).toEqual([]);
  });
});

describe("check-workflow-yaml", () => {
  it("parses all repository GitHub workflows and actions without syntax or duplicate-key errors", () => {
    const result = validateWorkflowYaml();
    expect(result.scannedFiles).toBeGreaterThanOrEqual(7);
    expect(result.errors).toEqual([]);
  });

  it("fails closed on invalid YAML syntax or duplicate mapping keys", () => {
    const root = mkdtempSync(join(tmpdir(), "wf-yaml-"));
    try {
      const wfDir = join(root, ".github", "workflows");
      mkdirSync(wfDir, { recursive: true });
      writeFileSync(
        join(wfDir, "broken.yml"),
        "name: broken\non: push\non: pull_request\njobs:\n  test:\n    runs-on: [unclosed\n",
      );

      const result = validateWorkflowYaml(root);
      expect(result.scannedFiles).toBe(1);
      expect(result.errors.length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
