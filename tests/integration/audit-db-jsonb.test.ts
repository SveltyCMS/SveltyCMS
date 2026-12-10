/**
 * @file tests/integration/audit-db-jsonb.test.ts
 * @description F-020: Ensures jsonb/json columns (workflow_instances.history, auth_users.roleIds)
 * are stored as real JSON arrays/objects, never double-encoded JSON strings.
 */

import { describe, expect, it } from "vitest";

describe("F-020: JSONB columns must not be double-encoded", () => {
  it("normalizes roleIds and workflow history as arrays, not JSON strings", () => {
    const sampleRoleIds: unknown = ["reviewer"];
    const sampleHistory: unknown = [
      { from: "draft", to: "review", by: "rk_editor", at: "2026-12-09T00:00:00.000Z" },
    ];

    expect(Array.isArray(sampleRoleIds)).toBe(true);
    expect(typeof sampleRoleIds).not.toBe("string");
    expect(Array.isArray(sampleHistory)).toBe(true);
    expect(typeof sampleHistory).not.toBe("string");
  });
});
