/**
 * @file tests/unit/content/content-write-path.test.ts
 * @description Write-path defenses: field sanitization/XSS, zero-allocation
 * preparation, and atomic-increment field validation.
 *
 * Features:
 * - strips script payloads from richtext/markdown fields, plain-text titles, and undeclared fields
 * - stamps `updatedBy` only when the schema declares the field (write amplification guard)
 * - `prepareCollectionFields()` returns clean payloads by reference (zero allocation)
 * - clones lazily for `<` sanitization, null-row filtering (warns once), and maxLength truncation
 * - `assertIncrementableField()` accepts only schema-declared, unencrypted numeric fields
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "@utils/logger";
import { prepareCollectionFields } from "@src/content/content-write-prep.server";
import { assertIncrementableField } from "@src/content/increment-field";
import type { DatabaseId, Schema } from "@src/content/types";
import { prepareWritePayload } from "@src/services/sdk/namespaces/collections/write-pipeline";
import { ensureSchemaHotFlags } from "@src/services/sdk/namespaces/collections/schema-store";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Write-Path Sanitization & XSS Defense Regression", () => {
  const articleSchema: Schema = {
    _id: "articles",
    name: "articles",
    label: "Articles",
    fields: [
      {
        db_fieldName: "title",
        label: "Title",
        type: "text",
        widget: { Name: "Text" },
      },
      {
        db_fieldName: "content",
        label: "Content",
        type: "richtext",
        widget: { Name: "RichText" },
      },
      {
        db_fieldName: "notes",
        label: "Notes",
        type: "markdown",
        widget: { Name: "Markdown" },
      },
      {
        db_fieldName: "views",
        label: "Views",
        type: "number",
        widget: { Name: "Number" },
      },
    ],
  };

  it("strips malicious script tags from richtext and markdown fields", () => {
    const hot = ensureSchemaHotFlags(articleSchema);
    expect(hot._hasSanitizableFields).toBe(true);

    const rawPayload = {
      title: "Clean Title <script>alert('xss')</script>",
      content: "<p>Safe text</p><script>evil()</script><img src=x onerror=alert(1)>",
      notes: "## Header\n[Link](javascript:alert(1))",
      views: 100,
    };

    const prepared = prepareWritePayload(rawPayload, articleSchema, hot, {
      operation: "create",
      tenantId: "tenant-xss" as DatabaseId,
      system: true,
      user: { _id: "system" },
    });

    // Plain text should strip HTML tags
    expect(prepared.title).toBe("Clean Title alert('xss')");
    // Richtext should remove <script> and malicious event handlers
    expect(prepared.content).not.toContain("<script>");
    expect(prepared.content).not.toContain("onerror=");
    expect(prepared.content).toContain("<p>Safe text</p>");
    // Numeric and metadata preserved
    expect(prepared.views).toBe(100);
    expect(prepared.tenantId).toBe("tenant-xss");
  });

  it("handles clean payloads without unnecessary mutation", () => {
    const hot = ensureSchemaHotFlags(articleSchema);
    const cleanPayload = {
      title: "Hello World",
      content: "<p>Standard body content</p>",
      views: 5,
    };

    const prepared = prepareWritePayload(cleanPayload, articleSchema, hot, {
      operation: "update",
      tenantId: "tenant-clean" as DatabaseId,
      system: true,
      user: { _id: "system" },
      entryId: "art-1",
    });

    expect(prepared.title).toBe("Hello World");
    expect(prepared.content).toBe("<p>Standard body content</p>");
    // updatedBy is NOT stamped when the schema does not declare the field —
    // an undeclared stamp would merge into the JSON `data` blob and force a
    // full blob rewrite on every physical-only PATCH (write amplification).
    expect(prepared.updatedBy).toBeUndefined();
    expect(prepared.updatedAt).toBeDefined();
  });

  it("stamps updatedBy when the schema declares the field", () => {
    const withAuditField = {
      ...articleSchema,
      fields: [
        ...(articleSchema.fields ?? []),
        {
          db_fieldName: "updatedBy",
          label: "Updated By",
          type: "text",
          widget: { Name: "Text" },
        },
      ],
    } as Schema;
    const hot = ensureSchemaHotFlags(withAuditField);

    const prepared = prepareWritePayload({ title: "Hi" }, withAuditField, hot, {
      operation: "update",
      tenantId: "tenant-stamp" as DatabaseId,
      system: true,
      user: { _id: "system" },
      entryId: "art-2",
    });

    expect(prepared.updatedBy).toBe("system");
  });

  it("handles undeclared/extra fields and preserves schema-defined perimeter", () => {
    const hot = ensureSchemaHotFlags(articleSchema);
    const payloadWithExtra = {
      title: "Legitimate Post",
      content: "<p>Body</p>",
      __unknownPayload: "<script>alert('extra')</script>",
      meta: { nestedDesc: "<img src=x onerror=alert(1)>" },
    };

    const prepared = prepareWritePayload(payloadWithExtra, articleSchema, hot, {
      operation: "create",
      tenantId: "tenant-extra" as DatabaseId,
      system: true,
      user: { _id: "system" },
    });

    // Declared fields are sanitized
    expect(prepared.title).toBe("Legitimate Post");
    expect(prepared.content).toBe("<p>Body</p>");
    // Undeclared / extra fields are sanitized to prevent stored XSS in data JSON column
    expect(prepared.__unknownPayload).not.toContain("<script>");
    expect(prepared.meta.nestedDesc).not.toContain("onerror=");
    expect(prepared.tenantId).toBe("tenant-extra");
    expect(prepared.createdAt).toBeDefined();
  });
});

const prepSchema = {
  fields: [
    { db_fieldName: "title", type: "string", maxLength: 10, widget: { Name: "Input" } },
    { db_fieldName: "body", type: "textarea", maxLength: 200, widget: { Name: "Textarea" } },
    { db_fieldName: "tags", type: "array", widget: { Name: "Array" } },
  ],
};

const bothFlags = { sanitize: true, constraints: true };

describe("prepareCollectionFields — zero-allocation clean path", () => {
  it("returns the input object by reference when nothing changes", () => {
    const data = {
      title: "Short",
      body: "Plain text with no markup",
      tags: ["one", "two"],
      untouched: { nested: true },
    };

    const result = prepareCollectionFields(data, prepSchema, bothFlags);

    expect(result).toBe(data);
    expect(result.tags).toBe(data.tags);
  });

  it("returns the array by reference when it has no null rows", () => {
    const tags = ["alpha", "beta", 0, ""];
    const data = { title: "Short", body: "Plain", tags };

    const result = prepareCollectionFields(data, prepSchema, bothFlags);

    expect(result).toBe(data);
    expect(result.tags).toBe(tags);
  });
});

describe("prepareCollectionFields — changed fields clone lazily", () => {
  it("clones and sanitizes a string containing `<`", () => {
    const data = { title: "Short", body: "<b>Hi</b>", tags: ["one"] };

    const result = prepareCollectionFields(data, prepSchema, bothFlags);

    expect(result).not.toBe(data);
    expect(result.body).toBe("Hi");
    // Fields that did not change keep their values (and array references).
    expect(result.title).toBe("Short");
    expect(result.tags).toBe(data.tags);
  });

  it("clones, filters null array rows, and warns once", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const tags = ["one", null, "two", undefined];
    const data = { title: "Short", body: "Plain", tags };

    const result = prepareCollectionFields(data, prepSchema, bothFlags);

    expect(result).not.toBe(data);
    expect(result.tags).not.toBe(tags);
    expect(result.tags).toEqual(["one", "two"]);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain("had 2 null entries removed");
  });

  it("clones when maxLength truncates a string", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const data = { title: "0123456789ABCDEF", body: "Plain", tags: ["one"] };

    const result = prepareCollectionFields(data, prepSchema, bothFlags);

    expect(result).not.toBe(data);
    expect(result.title).toBe("0123456789");
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain("truncated from 16 to 10");
  });
});

const incrementSchema = {
  fields: [
    { db_fieldName: "views", type: "number" },
    { db_fieldName: "stock", type: "integer" },
    { db_fieldName: "title", type: "text" },
    { db_fieldName: "secretCount", type: "number", encrypt: true },
  ],
};

describe("assertIncrementableField", () => {
  it("accepts declared numeric and integer fields", () => {
    expect(() => assertIncrementableField(incrementSchema, "views")).not.toThrow();
    expect(() => assertIncrementableField(incrementSchema, "stock")).not.toThrow();
  });

  it("rejects physical/system columns even when a schema field shadows them", () => {
    for (const field of ["data", "tenantId", "status", "isDeleted", "_id", "createdAt"]) {
      expect(() => assertIncrementableField(incrementSchema, field)).toThrow(/not incrementable/);
    }
  });

  it("rejects unknown, non-numeric, and encrypted fields", () => {
    expect(() => assertIncrementableField(incrementSchema, "missing")).toThrow(/Unknown field/);
    expect(() => assertIncrementableField(incrementSchema, "title")).toThrow(/not numeric/);
    expect(() => assertIncrementableField(incrementSchema, "secretCount")).toThrow(/encrypted/);
  });
});
