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
