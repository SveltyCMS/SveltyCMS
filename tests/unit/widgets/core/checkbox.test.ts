/**
 * @file tests/unit/widgets/core/checkbox.test.ts
 * @description Unit tests for the Checkbox widget
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@src/paraglide/messages", async () => (await import("../test-utils")).WIDGET_MESSAGES);
import CheckboxWidget from "@widgets/core/checkbox";
import { safeParse } from "valibot";

describe("Checkbox Widget", () => {
  // The schema is a function of the field (required-aware).
  const schemaFor = (required: boolean) => {
    const field = CheckboxWidget({ label: "Active", required });
    const raw = field.widget.validationSchema as unknown;
    return (typeof raw === "function" ? raw(field) : raw) as Parameters<typeof safeParse>[0];
  };

  it("should validate boolean values", () => {
    const schema = schemaFor(false);
    expect(safeParse(schema, true).success).toBe(true);
    expect(safeParse(schema, false).success).toBe(true);
  });

  it("should reject non-boolean values", () => {
    const schema = schemaFor(false);
    expect(safeParse(schema, "true").success).toBe(false);
    expect(safeParse(schema, 1).success).toBe(false);
  });

  it("accepts null/undefined so an empty create form validates (ENTRY-04)", () => {
    const optional = schemaFor(false);
    expect(safeParse(optional, null).success).toBe(true);
    expect(safeParse(optional, undefined).success).toBe(true);

    // A required checkbox must NOT accept a missing value.
    const required = schemaFor(true);
    expect(safeParse(required, null).success).toBe(false);
    expect(safeParse(required, undefined).success).toBe(false);
  });

  it("should have correct defaults", () => {
    const field = CheckboxWidget({ label: "Active" });

    expect(field.color).toBe("primary");
    expect(field.size).toBe("md");
    expect(field.translated).toBe(false);
  });

  it("should allow overriding defaults", () => {
    const field = CheckboxWidget({
      label: "Active",
      color: "secondary",
      size: "lg",
    });

    expect(field.color).toBe("secondary");
    expect(field.size).toBe("lg");
  });
});
