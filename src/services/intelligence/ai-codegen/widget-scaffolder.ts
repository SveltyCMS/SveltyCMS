/**
 * @file src/services/intelligence/ai-codegen/widget-scaffolder.ts
 * @description AI-assisted widget code generator for SveltyCMS 3-pillar architecture.
 * Generates complete widget boilerplate (definition, input, display) from a simple
 * configuration object. Designed to work with LLM-generated prompts for intelligent
 * field suggestions, but also works standalone with sensible defaults.
 *
 * ### Features:
 * - Generates 3-pillar widget files (index.ts, input.svelte, display.svelte)
 * - Auto-infers Valibot validators from field types
 * - Produces Tailwind v4 + Svelte 5 runes components
 * - WCAG 2.2 AA compliant templates (ARIA labels, keyboard support)
 * - Zero external dependencies
 */

import fs from "node:fs/promises";
import path from "node:path";
import { widgetNameToFolder } from "@src/widgets/widget-naming";

// ─── Pillar filenames ─────────────────────────────────────────────────────

/**
 * Pillar filenames are kebab-case — `scripts/check-widget-naming.mjs` fails a
 * widget that ships `Input.svelte`/`Display.svelte`, and the casing also
 * breaks resolution on case-sensitive filesystems (Linux/CI). Declared once so
 * the written file name and the generated `@file` header cannot drift apart.
 */
const PILLAR_INPUT_FILENAME = "input.svelte";
const PILLAR_DISPLAY_FILENAME = "display.svelte";

/** Strict identifier pattern for generated TS/Svelte widget and field names. */
const IDENTIFIER_REGEX = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Strict kebab-case folder pattern for `src/widgets/core/<kebab>`. */
const SAFE_KEBAB_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function sanitizeJsDocComment(text: string): string {
  return String(text ?? "")
    .replace(/\*\//g, "*\\/")
    .replace(/[\r\n]+/g, " ");
}

function sanitizeHtmlComment(text: string): string {
  return String(text ?? "")
    .replace(/-->/g, "--\\>")
    .replace(/[\r\n]+/g, " ");
}

function validateScaffoldConfig(config: WidgetScaffoldConfig): void {
  if (!config || typeof config !== "object") {
    throw new Error("Widget scaffold configuration must be an object.");
  }
  if (config.outputDir !== undefined) {
    throw new Error(
      "Caller-supplied outputDir is not permitted; widgets are always scoped inside src/widgets/core/<kebab>.",
    );
  }
  if (typeof config.name !== "string" || !IDENTIFIER_REGEX.test(config.name)) {
    throw new Error(
      `Invalid widget name "${String(config.name ?? "")}": must match ${IDENTIFIER_REGEX.source}.`,
    );
  }
  if (!Array.isArray(config.fields)) {
    throw new Error("Widget scaffold fields must be an array.");
  }
  for (const field of config.fields) {
    if (!field || typeof field !== "object") {
      throw new Error("Each widget field must be an object.");
    }
    if (typeof field.name !== "string" || !IDENTIFIER_REGEX.test(field.name)) {
      throw new Error(
        `Invalid field name "${String(field.name ?? "")}": must match ${IDENTIFIER_REGEX.source}.`,
      );
    }
    if (field.maxLength !== undefined && !Number.isFinite(field.maxLength)) {
      throw new Error(`Invalid maxLength for field "${field.name}": must be a finite number.`);
    }
    if (field.min !== undefined && !Number.isFinite(field.min)) {
      throw new Error(`Invalid min for field "${field.name}": must be a finite number.`);
    }
    if (field.max !== undefined && !Number.isFinite(field.max)) {
      throw new Error(`Invalid max for field "${field.name}": must be a finite number.`);
    }
  }
}

function resolveSafeOutputDir(widgetName: string): { kebab: string; relativeDir: string } {
  const kebab = widgetNameToFolder(widgetName);
  if (!kebab || !SAFE_KEBAB_REGEX.test(kebab)) {
    throw new Error(`Derived widget folder "${kebab}" is not a valid kebab-case directory name.`);
  }
  const allowedRoot = path.resolve("src", "widgets", "core");
  const relativeDir = path.join("src", "widgets", "core", kebab);
  const resolvedDir = path.resolve(relativeDir);
  if (!resolvedDir.startsWith(allowedRoot + path.sep)) {
    throw new Error(`Resolved widget output directory escapes ${allowedRoot}.`);
  }
  return { kebab, relativeDir };
}

// ─── Types ────────────────────────────────────────────────────────────────

export interface WidgetField {
  name: string;
  label: string;
  type: "text" | "number" | "richtext" | "select" | "toggle" | "color" | "media" | "date";
  required?: boolean;
  placeholder?: string;
  /** For select fields */
  options?: string[];
  /** For number fields */
  min?: number;
  max?: number;
  /** For text fields */
  maxLength?: number;
}

export interface WidgetScaffoldConfig {
  /** Widget name in PascalCase (e.g. "StarRating") */
  name: string;
  /** Human-readable label */
  label: string;
  /** Short description */
  description: string;
  /** mdi icon identifier */
  icon?: string;
  /** Fields this widget exposes to the content editor */
  fields: WidgetField[];
  /** Target directory (default: src/widgets/core/{kebab-name}/) */
  outputDir?: string;
}

// ─── Valibot Type Mapping ─────────────────────────────────────────────────

/** Members of `valibot` the generated widget may reference. Collected per scaffold so the emitted
 *  import is a named, tree-shakeable list containing exactly what the widget uses — widget
 *  definitions are client-bundled, and `import * as v` would defeat tree-shaking there. */
type ValibotMember =
  | "object"
  | "string"
  | "number"
  | "boolean"
  | "minLength"
  | "maxLength"
  | "minValue"
  | "maxValue"
  | "pipe";

function fieldToValidator(field: WidgetField, used: Set<ValibotMember>): string {
  let base: string;
  if (field.type === "number") {
    used.add("number");
    base = "number()";
  } else if (field.type === "toggle") {
    used.add("boolean");
    base = "boolean()";
  } else {
    used.add("string");
    base = "string()";
  }

  const pipes: string[] = [];

  // "Required" is only a length constraint for strings: valibot's `number()`/`boolean()` already
  // reject `undefined`, and `minLength` applied to them produces a schema that cannot validate
  // (pre-existing scaffolder bug, fixed 2026-09-27 — a required numeric field generated
  // `pipe(number(), minLength(1, …))`).
  if (field.required && field.type !== "number" && field.type !== "toggle") {
    used.add("minLength");
    pipes.push(`minLength(1, ${JSON.stringify(`${field.label} is required`)})`);
  }
  if (field.maxLength !== undefined && Number.isFinite(field.maxLength)) {
    used.add("maxLength");
    pipes.push(`maxLength(${field.maxLength})`);
  }
  if (field.type === "number" && field.min !== undefined && Number.isFinite(field.min)) {
    used.add("minValue");
    pipes.push(`minValue(${field.min})`);
  }
  if (field.type === "number" && field.max !== undefined && Number.isFinite(field.max)) {
    used.add("maxValue");
    pipes.push(`maxValue(${field.max})`);
  }

  if (pipes.length === 0) return base;
  used.add("pipe");
  return `pipe(${base}, ${pipes.join(", ")})`;
}

function fieldToGuiSchema(field: WidgetField): string {
  const base: Record<string, unknown> = {
    widget: field.type === "richtext" ? "richtext" : field.type === "toggle" ? "checkbox" : "input",
    label: field.label,
  };
  if (field.placeholder) base.placeholder = field.placeholder;
  if (field.options) base.options = field.options;
  if (field.type === "number") base.type = "number";
  return JSON.stringify(base, null, 4).replace(/\n/g, "\n    ");
}

// ─── Template Generators ──────────────────────────────────────────────────

function generateIndex(config: WidgetScaffoldConfig): string {
  const kebab = widgetNameToFolder(config.name);
  // `object` is always used for the schema itself; the field validators add their own members.
  const usedValibot = new Set<ValibotMember>(["object"]);
  const validators = config.fields
    .map((f) => `  ${f.name}: ${fieldToValidator(f, usedValibot)},`)
    .join("\n");

  const guiSchema = config.fields.map((f) => `    ${f.name}: ${fieldToGuiSchema(f)},`).join("\n");

  const valibotImport = `import { ${[...usedValibot].sort().join(", ")} } from "valibot";`;

  return `/**
 * @file src/widgets/core/${kebab}/index.ts
 * @widget ${sanitizeJsDocComment(config.name)}
 * @description ${sanitizeJsDocComment(config.description ?? "")}
 *
 * ### Fields:
${config.fields.map((f) => ` * - \`${f.name}\` (${sanitizeJsDocComment(f.type)})${f.required ? " — required" : ""}: ${sanitizeJsDocComment(f.label)}`).join("\n")}
 */

import { createWidget } from "@widgets/widgetFactory";
${valibotImport}

export default createWidget<{
${config.fields.map((f) => `  ${f.name}?: ${f.type === "number" ? "number" : f.type === "toggle" ? "boolean" : "string"};`).join("\n")}
}>({
  Name: ${JSON.stringify(config.name)},
  label: ${JSON.stringify(config.label)},
  description: ${JSON.stringify(config.description ?? "")},
  icon: ${JSON.stringify(config.icon || "mdi:puzzle")},
  validationSchema: () => object({
${validators}
  }),
  GuiSchema: {
${guiSchema}
  },
});
`;
}

function generateInput(config: WidgetScaffoldConfig): string {
  const kebab = widgetNameToFolder(config.name);
  const props = config.fields
    .map(
      (f) =>
        `  let ${f.name} = $bindable(${f.type === "number" ? "0" : f.type === "toggle" ? "false" : '""'});`,
    )
    .join("\n");
  const inputs = config.fields
    .map((f) => {
      const placeholder = f.placeholder || `Enter ${String(f.label ?? "").toLowerCase()}...`;
      if (f.type === "toggle") {
        return `<Toggle label={${JSON.stringify(f.label)}} bind:checked={${f.name}} />`;
      }
      if (f.type === "richtext") {
        return `<RichTextEditor bind:value={${f.name}} placeholder={${JSON.stringify(placeholder)}} />`;
      }
      if (f.type === "select" && f.options) {
        return `<Select label={${JSON.stringify(f.label)}} bind:value={${f.name}} options={${JSON.stringify(f.options)}} />`;
      }
      return `<Input label={${JSON.stringify(f.label)}} bind:value={${f.name}}${f.type === "number" ? ' type="number"' : ""}${f.required ? " required" : ""} placeholder={${JSON.stringify(placeholder)}} />`;
    })
    .join("\n      ");

  return `<!--
@file src/widgets/core/${kebab}/${PILLAR_INPUT_FILENAME}
@component
**Input component for the ${sanitizeHtmlComment(config.name)} widget**

### Props:
${config.fields.map((f) => `- \`${f.name}\` (${sanitizeHtmlComment(f.type)}): ${sanitizeHtmlComment(f.label)}`).join("\n")}

### Features:
- Svelte 5 runes with $bindable props
- Tailwind v4 styling
- WCAG 2.2 AA compliant (ARIA labels, keyboard navigation)
-->

<script lang="ts">
  import Input from "@components/ui/Input.svelte";
  import Select from "@components/ui/Select.svelte";
  import Toggle from "@components/ui/Toggle.svelte";
  import RichTextEditor from "@components/ui/RichTextEditor.svelte";

  let { value = $bindable({}) }: { value: Record<string, unknown> } = $props();

${props}
</script>

<div class="space-y-4" role="group" aria-label={${JSON.stringify(`${config.label} fields`)}}>
  ${inputs}
</div>
`;
}

function generateDisplay(config: WidgetScaffoldConfig): string {
  const kebab = widgetNameToFolder(config.name);
  const display = config.fields
    .map((f) => {
      if (f.type === "toggle")
        return `{#if value.${f.name}}<Badge variant="success">{${JSON.stringify(f.label)}}</Badge>{/if}`;
      if (f.type === "media")
        return `{#if value.${f.name}}<img src={value.${f.name}} alt={${JSON.stringify(f.label)}} class="max-w-full rounded" />{/if}`;
      return `<p class="text-sm text-muted">{value.${f.name} || "—"}</p>`;
    })
    .join("\n    ");

  return `<!--
@file src/widgets/core/${kebab}/${PILLAR_DISPLAY_FILENAME}
@component
**Display component for the ${sanitizeHtmlComment(config.name)} widget**

### Features:
- Responsive rendering
- Tailwind v4 styling
- Graceful empty state handling
-->

<script lang="ts">
  import Badge from "@components/ui/Badge.svelte";

  let { value = {} }: { value: Record<string, unknown> } = $props();
</script>

<div class="space-y-2" role="region" aria-label={${JSON.stringify(`${config.label} display`)}}>
  ${display}
</div>
`;
}

// ─── Public API ───────────────────────────────────────────────────────────

export interface ScaffoldResult {
  definition: string;
  input: string;
  display: string;
  outputDir: string;
}

/** Generate widget code from configuration without writing to disk. */
export function scaffoldWidget(config: WidgetScaffoldConfig): ScaffoldResult {
  validateScaffoldConfig(config);
  const { relativeDir } = resolveSafeOutputDir(config.name);

  return {
    definition: generateIndex(config),
    input: generateInput(config),
    display: generateDisplay(config),
    outputDir: relativeDir,
  };
}

/** Generate widget code AND write to disk. */
export async function generateWidget(config: WidgetScaffoldConfig): Promise<ScaffoldResult> {
  const result = scaffoldWidget(config);

  await fs.mkdir(result.outputDir, { recursive: true });
  await fs.writeFile(path.join(result.outputDir, "index.ts"), result.definition, "utf-8");
  await fs.writeFile(path.join(result.outputDir, PILLAR_INPUT_FILENAME), result.input, "utf-8");
  await fs.writeFile(path.join(result.outputDir, PILLAR_DISPLAY_FILENAME), result.display, "utf-8");

  return result;
}
