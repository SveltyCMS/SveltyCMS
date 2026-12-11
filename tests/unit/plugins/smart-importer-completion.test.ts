/**
 * @file tests/unit/plugins/smart-importer-completion.test.ts
 * @description The wizard must not claim “Migration Complete” when some entries
 * failed; it must show “Completed with errors” plus the reasons.
 */

import { describe, expect, it } from "vitest";
import { describeImportCompletion } from "@src/plugins/smart-importer/ui/migration-form-actions";

describe("describeImportCompletion", () => {
  it("keeps the success heading when nothing failed", () => {
    expect(describeImportCompletion({ failed: 0 })).toEqual({
      heading: "Migration Complete",
      failed: 0,
      reasons: [],
    });
  });

  it("names failures and includes entry-level reasons", () => {
    const summary = describeImportCompletion({
      failed: 2,
      failures: [
        { externalId: "10", title: "First post", reason: "updateOne is not a function" },
        { externalId: "11", title: "Second post", reason: "Validation failed" },
      ],
    });

    expect(summary.heading).toBe("Completed with errors");
    expect(summary.failed).toBe(2);
    expect(summary.reasons).toEqual([
      "First post: updateOne is not a function",
      "Second post: Validation failed",
    ]);
  });

  it("falls back to the external id when a title is missing", () => {
    const summary = describeImportCompletion({
      failed: 1,
      failures: [{ externalId: "wp-42", reason: "Rejected" }],
    });
    expect(summary.reasons).toEqual(["wp-42: Rejected"]);
  });
});
