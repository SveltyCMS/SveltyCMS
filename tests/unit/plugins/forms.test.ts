/**
 * @file tests/unit/plugins/forms.test.ts
 * @description Unit tests for the Forms plugin definition, validator and embed helper.
 *
 * Features tested:
 * - Plugin metadata and declared parts (schema, settings, capability)
 * - No public route part (submissions stay on `/api/forms/:collection`)
 * - Admin UI slots declare the admin role
 * - Definition validator rejects bad slugs, empty/duplicate fields and unsafe URLs
 * - Field parsing from JSON text and embed snippet generation
 */

import { describe, expect, it } from "vitest";
import { formsPlugin } from "@src/plugins/forms/index";
import type { PluginPart } from "@src/plugins/define-plugin";
import {
  buildFormsEmbedSnippet,
  isFormsDefinition,
  parseFormsFields,
  validateFormsDefinition,
  type FormsDefinition,
} from "@src/plugins/forms/forms-definition";

const goodDefinition: FormsDefinition = {
  name: "Contact us",
  slug: "contact-us",
  targetCollection: "contact_submissions",
  fields: [
    { name: "fullName", label: "Full name", type: "text", required: true },
    { name: "email", label: "Email", type: "email", required: true },
    { name: "message", label: "Message", type: "textarea", required: true },
  ],
  successMessage: "Thanks — we will be in touch.",
  enabled: true,
  recipients: ["hello@example.com"],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

describe("formsPlugin", () => {
  it("declares the expected metadata", () => {
    expect(formsPlugin.metadata).toMatchObject({
      id: "forms",
      name: "Forms",
      version: "1.0.0",
      enabled: false,
      category: "content",
    });
    expect(formsPlugin.metadata.icon).toMatch(/^mdi:/);
    expect(formsPlugin.metadata.description.length).toBeGreaterThan(0);
  });

  it("declares a schema part for plugin_forms_definitions with plain fields", () => {
    const parts: PluginPart[] = formsPlugin.parts ?? [];
    const schemaPart = parts.find(
      (part): part is Extract<PluginPart, { type: "schema" }> => part.type === "schema",
    );

    expect(schemaPart).toBeDefined();
    const collection = schemaPart?.collections.find(
      (entry) => entry.name === "plugin_forms_definitions",
    );
    expect(collection).toBeDefined();
    expect(collection?.fields.length).toBeGreaterThan(0);

    for (const field of collection?.fields ?? []) {
      const record = asRecord(field);
      expect(record).not.toBeNull();
      expect(typeof record?.name).toBe("string");
      expect(typeof record?.widget).toBe("object");
      // A WidgetPlaceholder would carry these internal markers; schema parts
      // must stay plain FieldDefinitions.
      expect(record?.__widgetId).toBeUndefined();
      expect(record?.__widgetConfig).toBeUndefined();
    }
  });

  it("declares settings defaults for success copy and recipients", () => {
    const parts: PluginPart[] = formsPlugin.parts ?? [];
    const settingsPart = parts.find(
      (part): part is Extract<PluginPart, { type: "settings" }> => part.type === "settings",
    );

    expect(settingsPart).toBeDefined();
    const names = settingsPart?.declaration.fields.map((field) => field.name) ?? [];
    expect(names).toEqual(
      expect.arrayContaining(["defaultSuccessMessage", "notificationRecipients"]),
    );
  });

  it("registers an admin-gated config tile and workspace, with no public route", () => {
    const parts: PluginPart[] = formsPlugin.parts ?? [];
    const routeParts = parts.filter(
      (part): part is Extract<PluginPart, { type: "route" }> => part.type === "route",
    );

    expect(routeParts).toHaveLength(0);
    for (const part of routeParts) {
      for (const route of part.routes) {
        expect(route.requiredCapabilities).toBeDefined();
      }
    }

    const slots = formsPlugin.ui?.slots ?? [];
    expect(slots.map((slot) => slot.zone)).toEqual(
      expect.arrayContaining(["config_grid", "plugin_workspace"]),
    );
    for (const slot of slots) {
      expect(slot.permissions).toEqual(expect.arrayContaining(["admin"]));
      expect(typeof slot.component).toBe("function");
    }
  });
});

describe("validateFormsDefinition", () => {
  it("accepts a well-formed definition", () => {
    expect(validateFormsDefinition(goodDefinition)).toEqual([]);
    expect(isFormsDefinition(goodDefinition)).toBe(true);
  });

  it("rejects a non-kebab-case slug", () => {
    const issues = validateFormsDefinition({ ...goodDefinition, slug: "Contact Us" });
    expect(issues.some((issue) => issue.field === "slug")).toBe(true);
  });

  it("rejects an empty field list", () => {
    const issues = validateFormsDefinition({ ...goodDefinition, fields: [] });
    expect(issues.some((issue) => issue.field === "fields")).toBe(true);
  });

  it("rejects duplicate field names", () => {
    const issues = validateFormsDefinition({
      ...goodDefinition,
      fields: [{ name: "email" }, { name: "email" }],
    });
    expect(issues.some((issue) => issue.message.includes("Duplicate field name"))).toBe(true);
  });

  it("rejects reserved endpoint keys", () => {
    const issues = validateFormsDefinition({
      ...goodDefinition,
      fields: [{ name: "status" }],
    });
    expect(issues.some((issue) => issue.message.includes("reserved"))).toBe(true);
  });

  it("rejects a malformed target collection", () => {
    const issues = validateFormsDefinition({
      ...goodDefinition,
      targetCollection: "Contact Submissions",
    });
    expect(issues.some((issue) => issue.field === "targetCollection")).toBe(true);
  });

  it("rejects a target collection the lookup cannot find", () => {
    const issues = validateFormsDefinition(goodDefinition, {
      collectionExists: () => false,
    });
    expect(issues.some((issue) => issue.message.includes("does not exist"))).toBe(true);
  });

  it("rejects unsafe redirect URLs", () => {
    const issues = validateFormsDefinition({
      ...goodDefinition,
      redirectUrl: "javascript:alert(1)",
    });
    expect(issues.some((issue) => issue.field === "redirectUrl")).toBe(true);
  });
});

describe("parseFormsFields", () => {
  it("parses fields from JSON text", () => {
    const parsed = parseFormsFields(JSON.stringify(goodDefinition.fields));
    expect(parsed).toHaveLength(3);
    expect(parsed[1]).toMatchObject({ name: "email", type: "email", required: true });
  });

  it("returns an empty list for malformed JSON", () => {
    expect(parseFormsFields("{not json")).toEqual([]);
  });
});

describe("buildFormsEmbedSnippet", () => {
  it("targets the existing ingestion route and includes the honeypot", () => {
    const snippet = buildFormsEmbedSnippet(goodDefinition);

    expect(snippet).toContain('action="/api/forms/contact_submissions"');
    expect(snippet).toContain('name="_hp"');
    expect(snippet).toContain('name="fullName"');
    expect(snippet).toContain('name="email" type="email"');
    expect(snippet).toContain('<textarea name="message"');
    expect(snippet).toContain("inset-inline-start");
  });

  it("escapes author-supplied labels", () => {
    const snippet = buildFormsEmbedSnippet({
      targetCollection: "contact_submissions",
      fields: [{ name: "note", label: '<img src=x onerror="alert(1)">' }],
    });

    expect(snippet).not.toContain("<img");
    expect(snippet).toContain("&lt;img");
  });

  it("renders the CAPTCHA widget when the plugin is configured", () => {
    const snippet = buildFormsEmbedSnippet(goodDefinition, {
      captcha: { provider: "turnstile", siteKey: "0x4AAAAAA-site" },
    });

    expect(snippet).toContain('class="cf-turnstile"');
    expect(snippet).toContain('data-sitekey="0x4AAAAAA-site"');
    expect(snippet).toContain("challenges.cloudflare.com/turnstile/v0/api.js");
  });

  it("never emits a half-configured CAPTCHA widget", () => {
    const snippet = buildFormsEmbedSnippet(goodDefinition, {
      captcha: { provider: "hcaptcha", siteKey: "   " },
    });

    expect(snippet).not.toContain("h-captcha");
    expect(snippet).not.toContain("js.hcaptcha.com");
  });
});
