/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/entry-widgets-validation.test.ts
 * @description Tests for ENTRY-04 (Checkbox validation) and ENTRY-05 (Price default).
 */

import { describe, it, expect } from "vitest";
import { safeParse } from "valibot";
import CheckboxWidget from "@widgets/core/checkbox";
import PriceInput from "@widgets/custom/price/input.svelte";
import RepeaterInput from "@widgets/custom/repeater/input.svelte";
import MarkdownInput from "@widgets/custom/markdown/input.svelte";
import AiEnrichmentInput from "@widgets/custom/ai-enrichment/input.svelte";
import { click, renderComponent } from "./render";

describe("ENTRY-04: Checkbox widget validation", () => {
  const resolveSchema = (required: boolean) => {
    const instance = CheckboxWidget({ label: "Accept", db_fieldName: "accept", required }) as any;
    const raw =
      instance.validationSchema ??
      instance.widget?.validationSchema ??
      (CheckboxWidget as any).validationSchema;
    return (typeof raw === "function" ? raw(instance) : raw) as Parameters<typeof safeParse>[0];
  };

  it("optional checkbox accepts missing values and validates booleans", () => {
    const optional = resolveSchema(false);
    expect(safeParse(optional, true).success).toBe(true);
    expect(safeParse(optional, false).success).toBe(true);
    expect(safeParse(optional, undefined).success).toBe(true);
    expect(safeParse(optional, null).success).toBe(true);
    expect(safeParse(optional, "invalid").success).toBe(false);
  });

  it("required checkbox rejects null/undefined but accepts booleans", () => {
    const required = resolveSchema(true);
    expect(safeParse(required, true).success).toBe(true);
    expect(safeParse(required, false).success).toBe(true);
    expect(safeParse(required, null).success).toBe(false);
    expect(safeParse(required, undefined).success).toBe(false);
    expect(safeParse(required, "invalid").success).toBe(false);
  });
});

describe("ENTRY-05: Price widget safe default", () => {
  it("renders without throwing when value is undefined or null", () => {
    const field = {
      label: "Price",
      db_fieldName: "price",
      defaultCurrency: "USD",
      allowedCurrencies: ["USD", "EUR"],
      widget: { Name: "Price", key: "Price" },
    } as any;

    expect(() => renderComponent(PriceInput, { field, value: undefined })).not.toThrow();
    expect(() => renderComponent(PriceInput, { field, value: null })).not.toThrow();
  });
});

describe("ENTRY-08: Repeater + Add Item with malformed sub-fields", () => {
  it("skips/normalizes malformed sub-fields without crashing when clicking Add Item", async () => {
    const field = {
      label: "Items",
      db_fieldName: "items",
      fields: [null, undefined, "bad-string", { label: "Title", db_fieldName: "title" }],
      widget: { Name: "Repeater", key: "Repeater" },
    } as any;

    const { target } = renderComponent(RepeaterInput, { field, value: [] });
    const addBtn = target.querySelector("button");
    expect(addBtn).toBeTruthy();
    await click(addBtn!);
  });
});

describe("ENTRY-09: Markdown & AI Enrichment handle undefined on language switch", () => {
  it("renders Markdown and AI Enrichment with translated=true and value=undefined without throwing", () => {
    const mdField = {
      label: "Body",
      db_fieldName: "body",
      translated: true,
      widget: { Name: "Markdown", key: "Markdown" },
    } as any;
    const aiField = {
      label: "Summary",
      db_fieldName: "summary",
      translated: true,
      widget: { Name: "AiEnrichment", key: "AiEnrichment" },
    } as any;

    expect(() =>
      renderComponent(MarkdownInput, { field: mdField, value: undefined }),
    ).not.toThrow();
    expect(() =>
      renderComponent(AiEnrichmentInput, { field: aiField, value: undefined } as any),
    ).not.toThrow();
  });
});
