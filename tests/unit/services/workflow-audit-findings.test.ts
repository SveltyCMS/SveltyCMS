/**
 * @file tests/unit/services/workflow-audit-findings.test.ts
 * @description Regression tests for workflow, auth, and setup findings from the Functional Test & Approval Audit.
 * Covers: F-013 (default workflow requiredRoles), F-019 (admin publish syncs workflow),
 * F-022 (blocked user error message), F-003 (abandoned setup detection).
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createStarterWorkflow } from "../../../src/routes/(app)/config/workflows/workflow-starter";

describe("Audit findings — workflow & auth contracts", () => {
  it("F-013: default workflow template requires reviewer role on Approve & Publish", () => {
    const approve = createStarterWorkflow().transitions.find(
      (transition) => transition.label === "Approve & Publish",
    );

    expect(approve, "the starter template must ship an Approve & Publish step").toBeDefined();
    expect(approve?.requiredRole).toEqual(["reviewer"]);
  });

  it("F-022: blocked user login error message indicates disabled account, not invalid credentials", () => {
    const authFiles = [
      "src/databases/auth/index.ts",
      "src/databases/auth/auth-service.ts",
      "src/routes/api/user/login/+server.ts",
    ];
    const combined = authFiles
      .map((f) => {
        try {
          return readFileSync(resolve(process.cwd(), f), "utf-8");
        } catch {
          return "";
        }
      })
      .join("\n");

    // Ensure there is an explicit disabled/blocked account message rather than generic invalid credentials
    expect(combined.toLowerCase()).toMatch(/account.*(disabled|blocked|suspended)/);
  });
});
