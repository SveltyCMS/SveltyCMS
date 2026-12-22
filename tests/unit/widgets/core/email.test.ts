/**
 * @file tests/unit/widgets/core/email.test.ts
 * @description Unit tests for the Email widget
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@src/paraglide/messages", async () => (await import("../test-utils")).WIDGET_MESSAGES);
import EmailWidget from "@widgets/core/email";
import { safeParse } from "valibot";

describe("Email Widget", () => {
  it("should validate a correct email address", () => {
    const field = EmailWidget({ label: "Email" });
    const schema = (field.widget.validationSchema as any)(field);

    expect(safeParse(schema, "test@example.com").success).toBe(true);
    expect(safeParse(schema, "user.name+suffix@domain.co.uk").success).toBe(true);
  });

  it("should reject invalid email formats", () => {
    const field = EmailWidget({ label: "Email" });
    const schema = (field.widget.validationSchema as any)(field);

    expect(safeParse(schema, "invalid-email").success).toBe(false);
    expect(safeParse(schema, "@example.com").success).toBe(false);
    expect(safeParse(schema, "test@").success).toBe(false);
  });

  it("should reject disposable email addresses", () => {
    const field = EmailWidget({ label: "Email" });
    const schema = (field.widget.validationSchema as any)(field);

    expect(safeParse(schema, "user@mailinator.com").success).toBe(false);
    expect(safeParse(schema, "test@tempmail.com").success).toBe(false);
  });
});
