/**
 * @file tests/unit/scripts/doctor.test.ts
 * @description Unit tests for the environment doctor's pure summary helper.
 *
 * The probe itself touches ports and the filesystem, so only the deterministic
 * aggregation is unit-tested; the report format is exercised by running
 * `bun run doctor`.
 */

import { describe, expect, it } from "vitest";
import { summarizeChecks, type CheckResult } from "../../../scripts/doctor";

function result(status: CheckResult["status"]): CheckResult {
  return { id: status, label: status, status };
}

describe("summarizeChecks", () => {
  it("counts failures and warnings separately", () => {
    expect(
      summarizeChecks([result("pass"), result("warn"), result("fail"), result("warn")]),
    ).toEqual({ failed: 1, warned: 2 });
  });

  it("returns zeroes for a clean report", () => {
    expect(summarizeChecks([result("pass"), result("pass")])).toEqual({ failed: 0, warned: 0 });
  });

  it("treats an empty report as clean", () => {
    expect(summarizeChecks([])).toEqual({ failed: 0, warned: 0 });
  });
});
