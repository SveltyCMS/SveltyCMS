/**
 * @file src/plugins/smart-importer/schema-aware.ts
 * @description Target-schema-aware payload normalization for the Smart Importer.
 *
 * The importer writes through raw CRUD (no SDK write pipeline), so a payload can
 * target a field name that does not exist — or is the wrong widget — in the
 * destination collection. This module reconciles a prepared payload against the
 * target collection schema before it is persisted.
 *
 * Features:
 * - remaps HTML/richtext targets (e.g. `content`) onto a compatible field the
 *   schema actually declares as rich text (e.g. `body` on the website-starter
 *   `pages` collection, whose `content` is a Svedit layout field)
 * - backfills required fields that carry a schema default (e.g. `pageType:
 *   "static"`) when no mapping supplies a value, so validation passes and the
 *   imported entry is complete
 */

import type { Schema } from "@src/content/types";
import type { FieldMapping } from "./types";

/** Widget-name tokens that render rich text / HTML. */
const RICHTEXT_WIDGET_TOKENS = ["richtext", "rich", "html", "markdown"];

/** Canonical body-like field names searched when remapping a richtext target. */
const BODY_LIKE_FIELD_NAMES = new Set([
  "content",
  "body",
  "html",
  "articlebody",
  "richtext",
  "copy",
  "maintext",
]);

export interface SchemaFieldMeta {
  name: string;
  widgetName: string;
  required: boolean;
  hasDefault: boolean;
  defaultValue: unknown;
}

export function isRichtextWidget(widgetName: string): boolean {
  const normalized = widgetName.toLowerCase();
  return RICHTEXT_WIDGET_TOKENS.some((token) => normalized.includes(token));
}

/**
 * Extract a normalized `{ name, widgetName, required, hasDefault, defaultValue }`
 * map from a collection schema. Field names resolve through `name` /
 * `db_fieldName`, and the widget through `widget.Name` / `type`, matching the
 * runtime shapes produced by both the presets and the Collection Builder.
 */
export function extractSchemaFieldMeta(
  schema: Schema | null | undefined,
): Map<string, SchemaFieldMeta> {
  const fields = new Map<string, SchemaFieldMeta>();
  if (!schema?.fields) return fields;

  for (const field of schema.fields) {
    const raw = field as Record<string, unknown>;
    const name = String(raw.name || raw.db_fieldName || "");
    if (!name) continue;
    const widget = raw.widget as Record<string, unknown> | undefined;
    const widgetName = String(widget?.Name || raw.type || "").toLowerCase();
    const hasDefault =
      Object.prototype.hasOwnProperty.call(raw, "default") ||
      Object.prototype.hasOwnProperty.call(raw, "defaultValue");
    const defaultValue = raw.default ?? raw.defaultValue;
    fields.set(name, {
      name,
      widgetName,
      required: raw.required === true,
      hasDefault,
      defaultValue,
    });
  }

  return fields;
}

/**
 * Payload keys that hold HTML: the canonical `content` field the pipeline always
 * emits, plus any mapping whose declared type is HTML-bearing.
 */
export function richtextTargetsFor(mappings: readonly FieldMapping[]): Set<string> {
  const targets = new Set<string>(["content", "body", "html"]);
  for (const mapping of mappings) {
    if (mapping.action === "ignore") continue;
    if (["richtext", "html", "markdown"].includes(mapping.widgetType)) {
      targets.add(mapping.targetField);
    }
  }
  return targets;
}

function findCompatibleRichtextField(
  target: string,
  fields: Map<string, SchemaFieldMeta>,
): string | null {
  const counterpart = target === "content" ? "body" : target === "body" ? "content" : null;
  if (counterpart) {
    const meta = fields.get(counterpart);
    if (meta && isRichtextWidget(meta.widgetName)) return counterpart;
  }

  for (const meta of fields.values()) {
    if (meta.name === target) continue;
    if (isRichtextWidget(meta.widgetName) && BODY_LIKE_FIELD_NAMES.has(meta.name.toLowerCase())) {
      return meta.name;
    }
  }
  return null;
}

/**
 * Reconcile a prepared payload against the target collection schema.
 *
 * - A richtext/HTML value pointed at a field the schema does not declare as rich
 *   text is moved onto a compatible richtext field (`content` → `body`).
 * - Required fields with a schema default are backfilled when the payload does
 *   not already carry a value.
 *
 * Returns the original payload object when nothing needed to change.
 */
export function normalizePayloadForSchema(
  payload: Record<string, unknown>,
  schema: Schema | null | undefined,
  mappings: readonly FieldMapping[],
): Record<string, unknown> {
  const fields = extractSchemaFieldMeta(schema);
  if (fields.size === 0) return payload;

  let result: Record<string, unknown> | null = null;

  for (const target of richtextTargetsFor(mappings)) {
    const value = payload[target];
    if (typeof value !== "string" || value.length === 0) continue;
    const declared = fields.get(target);
    if (declared && isRichtextWidget(declared.widgetName)) continue;

    const compatible = findCompatibleRichtextField(target, fields);
    if (!compatible || compatible === target) continue;

    result ??= { ...payload };
    result[compatible] = value;
    delete result[target];
  }

  for (const meta of fields.values()) {
    if (!meta.required || !meta.hasDefault) continue;
    const current = payload[meta.name];
    if (current !== undefined && current !== null && current !== "") continue;
    result ??= { ...payload };
    result[meta.name] = meta.defaultValue;
  }

  return result ?? payload;
}
