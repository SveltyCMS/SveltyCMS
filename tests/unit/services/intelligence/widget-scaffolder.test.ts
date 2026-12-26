/**
 * @vitest-environment node
 * @file tests/unit/services/intelligence/widget-scaffolder.test.ts
 * @description Unit tests for the AI widget scaffolder output contract.
 *
 * The scaffolder writes into `src/widgets/**`, so its emitted names are gated:
 * `scripts/check-widget-naming.mjs` requires lowercase pillar filenames
 * (`input.svelte` / `display.svelte`) and `widgetNameToFolder(Name) === folder`.
 * Regressions here ship a widget that fails the gate and, on case-sensitive
 * filesystems (Linux/CI), one whose imports do not resolve.
 *
 * Files are written to a throwaway temp directory — never into `src/widgets`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import path from "node:path";

const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("node:fs/promises", () => ({
  default: fsMocks,
  ...fsMocks,
}));

import {
  generateWidget,
  scaffoldWidget,
  type WidgetScaffoldConfig,
} from "@src/services/intelligence/ai-codegen/widget-scaffolder";
import { widgetNameToFolder } from "@src/widgets/widget-naming";

const BASE_CONFIG: WidgetScaffoldConfig = {
  name: "StarRating",
  label: "Star Rating",
  description: "Five-star rating widget with half-star support",
  icon: "mdi:star",
  fields: [
    { name: "rating", label: "Rating", type: "number", required: true, min: 0, max: 5 },
    { name: "caption", label: "Caption", type: "text", placeholder: "Optional caption" },
  ],
};

describe("widget-scaffolder pillar filenames", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("emits a named, tree-shakeable valibot import (no `import * as v`)", async () => {
    const result = await generateWidget(BASE_CONFIG);

    // Widget definitions are client-bundled — a namespace import would defeat tree-shaking and
    // an unused named member would ship dead code, so the list must be exact.
    expect(result.definition).toMatch(/^import \{[^}]+\} from "valibot";$/m);
    expect(result.definition).not.toContain("import * as v");
    expect(result.definition).not.toMatch(/\bv\./);

    const match = /^import \{ ([^}]+) \} from "valibot";$/m.exec(result.definition);
    const imported = match![1].split(", ").sort();
    // BASE_CONFIG: number field with min/max + required, plus one optional text field.
    expect(imported).toEqual(["maxValue", "minValue", "number", "object", "pipe", "string"]);
  });

  it("writes kebab-case pillar filenames (no Input.svelte / Display.svelte)", async () => {
    await generateWidget(BASE_CONFIG);

    const written = fsMocks.writeFile.mock.calls
      .map(([filePath]) => path.basename(String(filePath)))
      .sort();
    expect(written).toEqual(["display.svelte", "index.ts", "input.svelte"]);
    // Case-sensitive gate: any PascalCase pillar file fails check-widget-naming.mjs
    expect(written.some((file) => /[A-Z]/.test(file))).toBe(false);
  });

  it("references the same lowercase pillar names in the generated @file headers", async () => {
    const result = await generateWidget(BASE_CONFIG);

    expect(result.input).toMatch(/^@file src\/widgets\/core\/star-rating\/input\.svelte$/m);
    expect(result.display).toMatch(/^@file src\/widgets\/core\/star-rating\/display\.svelte$/m);
    expect(result.definition).toContain("@file src/widgets/core/star-rating/index.ts");

    // The bytes written must carry the same header as the returned template.
    const writtenByBase = new Map(
      fsMocks.writeFile.mock.calls.map(([filePath, content]) => [
        path.basename(String(filePath)),
        String(content),
      ]),
    );
    expect(writtenByBase.get("input.svelte")).toBe(result.input);
    expect(writtenByBase.get("display.svelte")).toBe(result.display);
  });

  it("keeps Name → folder gated-consistent for acronym names", () => {
    const result = scaffoldWidget({ ...BASE_CONFIG, name: "AIEnrichment" });

    // widgetNameToFolder(Name) === folder is exactly what the naming gate asserts,
    // and it is what the default outputDir is derived from.
    expect(result.outputDir).toBe(path.join("src", "widgets", "core", "ai-enrichment"));
    expect(result.definition).toContain('Name: "AIEnrichment"');
    expect(widgetNameToFolder("AIEnrichment")).toBe("ai-enrichment");
    expect(result.definition).toContain("@file src/widgets/core/ai-enrichment/index.ts");
  });
});

describe("widget-scaffolder validation and field-type rendering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects malformed config shapes, identifiers, and caller-supplied outputDir", () => {
    expect(() => scaffoldWidget(null as never)).toThrow(/must be an object/i);
    expect(() =>
      scaffoldWidget({
        name: "GoodWidget",
        label: "Good",
        description: "desc",
        fields: "not-an-array" as never,
      }),
    ).toThrow(/fields must be an array/i);
    expect(() =>
      scaffoldWidget({
        name: "GoodWidget",
        label: "Good",
        description: "desc",
        fields: [null as never],
      }),
    ).toThrow(/Each widget field must be an object/i);
    expect(() =>
      scaffoldWidget({
        name: "Bad Name!",
        label: "Bad",
        description: "desc",
        fields: [],
      }),
    ).toThrow(/Invalid widget name/i);
    expect(() =>
      scaffoldWidget({
        name: "GoodWidget",
        label: "Good",
        description: "desc",
        fields: [{ name: "bad-field", label: "Bad", type: "text" }],
      }),
    ).toThrow(/Invalid field name/i);
    expect(() =>
      scaffoldWidget({
        name: "GoodWidget",
        label: "Good",
        description: "desc",
        fields: [],
        outputDir: "../../etc/cron.d",
      } as never),
    ).toThrow(/outputDir/i);
  });

  it("rejects non-finite numeric bounds and names with invalid derived folders", () => {
    const base = { name: "MetricCard", label: "Metric", description: "desc" };

    expect(() =>
      scaffoldWidget({
        ...base,
        fields: [{ name: "title", label: "Title", type: "text", maxLength: Number.NaN }],
      }),
    ).toThrow(/Invalid maxLength/i);
    expect(() =>
      scaffoldWidget({
        ...base,
        fields: [{ name: "count", label: "Count", type: "number", min: Number.NEGATIVE_INFINITY }],
      }),
    ).toThrow(/Invalid min/i);
    expect(() =>
      scaffoldWidget({
        ...base,
        fields: [{ name: "count", label: "Count", type: "number", max: Number.POSITIVE_INFINITY }],
      }),
    ).toThrow(/Invalid max/i);
    expect(() =>
      scaffoldWidget({
        name: "Bad_Name",
        label: "Bad",
        description: "desc",
        fields: [],
      }),
    ).toThrow(/not a valid kebab-case directory name/i);
  });

  it("renders toggle, richtext, select, and media fields in the generated pillars", () => {
    const result = scaffoldWidget({
      name: "RichCard",
      label: "Rich Card",
      description: "All field types",
      fields: [
        { name: "enabled", label: "Enabled", type: "toggle" },
        { name: "body", label: "Body", type: "richtext", placeholder: "Write..." },
        { name: "size", label: "Size", type: "select", options: ["s", "m"] },
        { name: "image", label: "Image", type: "media" },
      ],
    });

    expect(result.input).toContain('<Toggle label={"Enabled"} bind:checked={enabled} />');
    expect(result.input).toContain('<RichTextEditor bind:value={body} placeholder={"Write..."} />');
    expect(result.input).toContain(
      '<Select label={"Size"} bind:value={size} options={["s","m"]} />',
    );
    expect(result.display).toContain(
      '{#if value.enabled}<Badge variant="success">{"Enabled"}</Badge>{/if}',
    );
    expect(result.display).toContain('<img src={value.image} alt={"Image"}');
    expect(result.display).toContain('{value.body || "—"}');
    expect(result.display).toContain('{value.size || "—"}');
  });
});
