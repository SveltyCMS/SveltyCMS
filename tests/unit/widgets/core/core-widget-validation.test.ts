/**
 * @file tests/unit/widgets/core/core-widget-validation.test.ts
 * @description Schema contract tests for the simple core widgets: Email, Number,
 * Select, Radio, DateTime, MediaUpload and Slug.
 *
 * Features:
 * - valid / invalid value validation through each widget's Valibot schema
 * - min/max and required constraints
 * - slugify transforms and the DateTime ISO passthrough guard
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@src/paraglide/messages", async () => (await import("../test-utils")).WIDGET_MESSAGES);
import { safeParse } from "valibot";
import EmailWidget from "@widgets/core/email";
import NumberWidget from "@widgets/core/number";
import SelectWidget from "@widgets/core/select";
import RadioWidget from "@widgets/core/radio";
import DateTimeWidget from "@widgets/core/date-time";
import MediaWidget from "@widgets/core/media-upload";
import SlugWidget from "@widgets/core/slug";
import { slugify, slugifyTyping } from "@widgets/core/slug/slugify";
import { getSchema } from "../test-utils";

describe("Email Widget", () => {
  it("should validate a correct email address", () => {
    const field = EmailWidget({ label: "Email" });
    const schema = getSchema(field);

    expect(safeParse(schema, "test@example.com").success).toBe(true);
    expect(safeParse(schema, "user.name+suffix@domain.co.uk").success).toBe(true);
  });

  it("should reject invalid email formats", () => {
    const field = EmailWidget({ label: "Email" });
    const schema = getSchema(field);

    expect(safeParse(schema, "invalid-email").success).toBe(false);
    expect(safeParse(schema, "@example.com").success).toBe(false);
    expect(safeParse(schema, "test@").success).toBe(false);
  });

  it("should reject disposable email addresses", () => {
    const field = EmailWidget({ label: "Email" });
    const schema = getSchema(field);

    expect(safeParse(schema, "user@mailinator.com").success).toBe(false);
    expect(safeParse(schema, "test@tempmail.com").success).toBe(false);
  });
});

describe("Number Widget", () => {
  it("should validate numeric values", () => {
    const field = NumberWidget({ label: "Age" });
    const schema = getSchema(field);

    expect(safeParse(schema, 25).success).toBe(true);
    expect(safeParse(schema, 0).success).toBe(true);
    expect(safeParse(schema, -10).success).toBe(true);
  });

  it("should reject non-numeric values", () => {
    const field = NumberWidget({ label: "Age" });
    const schema = getSchema(field);

    expect(safeParse(schema, "25").success).toBe(false);
    expect(safeParse(schema, true).success).toBe(false);
  });

  it("should validate min/max constraints", () => {
    const field = NumberWidget({ label: "Score", min: 0, max: 100 });
    const schema = getSchema(field);

    expect(safeParse(schema, 50).success).toBe(true);
    expect(safeParse(schema, -1).success).toBe(false);
    expect(safeParse(schema, 101).success).toBe(false);
  });
});

describe("Select Widget", () => {
  it("should validate selected option from string list", () => {
    const field = SelectWidget({
      label: "Category",
      options: ["News", "Sports", "Tech"],
    });
    const schema = getSchema(field);

    expect(safeParse(schema, "News").success).toBe(true);
    expect(safeParse(schema, "Sports").success).toBe(true);
    expect(safeParse(schema, "Other").success).toBe(false);
  });

  it("should validate selected option from object list", () => {
    const field = SelectWidget({
      label: "Category",
      options: [
        { label: "News", value: "news" },
        { label: "Sports", value: "sports" },
      ],
    });
    const schema = getSchema(field);

    expect(safeParse(schema, "news").success).toBe(true);
    expect(safeParse(schema, "sports").success).toBe(true);
    expect(safeParse(schema, "News").success).toBe(false); // Case sensitive
  });
});

describe("Radio Widget", () => {
  it("should validate selected option from allowed values", () => {
    const field = RadioWidget({
      label: "Color",
      options: [
        { label: "Red", value: "red" },
        { label: "Blue", value: "blue" },
      ],
    });
    const schema = getSchema(field);

    expect(safeParse(schema, "red").success).toBe(true);
    expect(safeParse(schema, "blue").success).toBe(true);
  });

  it("should reject values not in the options list", () => {
    const field = RadioWidget({
      label: "Color",
      options: [
        { label: "Red", value: "red" },
        { label: "Blue", value: "blue" },
      ],
    });
    const schema = getSchema(field);

    expect(safeParse(schema, "green").success).toBe(false);
    expect(safeParse(schema, "yellow").success).toBe(false);
  });
});

describe("DateTime Widget", () => {
  it("should validate valid ISO 8601 timestamps", () => {
    const field = DateTimeWidget({ label: "Birthday" });
    const schema = getSchema(field);

    expect(safeParse(schema, "2026-05-06T00:00:00Z").success).toBe(true);
    expect(safeParse(schema, "2026-05-06").success).toBe(false); // isoTimestamp requires time
  });

  it("should reject invalid date strings", () => {
    const field = DateTimeWidget({ label: "Birthday" });
    const schema = getSchema(field);

    expect(safeParse(schema, "invalid-date").success).toBe(false);
    expect(safeParse(schema, "06-05-2026").success).toBe(false); // Non-ISO
  });

  it("should have correct defaults", () => {
    const field = DateTimeWidget({ label: "Birthday" });
    expect(field.translated).toBe(false);
  });

  it("skips Date construction when the value is already an ISO datetime", async () => {
    const iso = "2026-08-26T17:41:14.614Z";
    const accessor = {
      stored: iso as string,
      get() {
        return this.stored;
      },
      update(next: string) {
        this.stored = next;
      },
    };
    type DateTimeWidgetWithHook = {
      modifyRequest: (ctx: {
        data: { get(): string; update(next: string): void };
        type: string;
      }) => Promise<void>;
    };
    await (DateTimeWidget as unknown as DateTimeWidgetWithHook).modifyRequest({
      data: accessor,
      type: "POST",
    });
    expect(accessor.stored).toBe(iso);
  });
});

describe("MediaUpload Widget", () => {
  it("should validate a single media ID string", () => {
    const field = MediaWidget({ label: "Avatar", multiupload: false });
    const schema = getSchema(field);

    expect(safeParse(schema, "media-123").success).toBe(true);
  });

  it("should validate an array of IDs when multiupload is enabled", () => {
    const field = MediaWidget({ label: "Gallery", multiupload: true });
    const schema = getSchema(field);

    expect(safeParse(schema, ["media-1", "media-2"]).success).toBe(true);
    expect(safeParse(schema, []).success).toBe(true); // Optional by default
  });

  it("should reject empty array when required and multiupload enabled", () => {
    const field = MediaWidget({
      label: "Gallery",
      multiupload: true,
      required: true,
    });
    const schema = getSchema(field);

    expect(safeParse(schema, []).success).toBe(false);
    expect(safeParse(schema, ["media-1"]).success).toBe(true);
  });

  it("should handle single ID required constraint", () => {
    const field = MediaWidget({
      label: "Avatar",
      multiupload: false,
      required: true,
    });
    const schema = getSchema(field);

    expect(safeParse(schema, null).success).toBe(false);
    expect(safeParse(schema, "").success).toBe(false);
    expect(safeParse(schema, "media-123").success).toBe(true);
  });
});

describe("slugify", () => {
  it("builds a url slug from a title", () => {
    expect(slugify("Hello World")).toBe("hello-world");
    expect(slugify("Größe & Über uns")).toBe("grosse-uber-uns");
    expect(slugify("  --Already_ok-- ")).toBe("already_ok");
  });

  it("keeps a trailing hyphen while typing", () => {
    expect(slugifyTyping("my-")).toBe("my-");
    expect(slugify("my-")).toBe("my");
  });
});

describe("Slug Widget", () => {
  it("should validate URL-safe slug strings", () => {
    const field = SlugWidget({ label: "Slug" });
    const schema = getSchema(field);

    expect(safeParse(schema, "my-slug").success).toBe(true);
    expect(safeParse(schema, "my_slug_123").success).toBe(true);
  });

  it("should reject unsafe slug strings", () => {
    const field = SlugWidget({ label: "Slug" });
    const schema = getSchema(field);

    expect(safeParse(schema, "My Slug").success).toBe(false); // No spaces
    expect(safeParse(schema, "slug@!").success).toBe(false); // No special chars
    expect(safeParse(schema, "SLUG").success).toBe(true); // Transformed to lower case before validation
  });

  it("should handle min/max length constraints", () => {
    const field = SlugWidget({ label: "Slug", minLength: 3, maxLength: 10 });
    const schema = getSchema(field);

    expect(safeParse(schema, "ab").success).toBe(false);
    expect(safeParse(schema, "abc").success).toBe(true);
    expect(safeParse(schema, "abcdefghijk").success).toBe(false);
  });
});
