/**
 * @file src/plugins/smart-importer/json-detect.ts
 * @description Pure format detection for the wizard's JSON upload branch.
 *
 * Detection used to claim any plain array as Sanity NDJSON and any
 * `{ data: [...] }` wrapper as Strapi. Both are legitimate generic JSON shapes,
 * so the importer rejected them (Sanity is Pro) or applied the wrong fields.
 * Provider formats are now selected only when their own markers are present;
 * everything else falls back to generic JSON with fields derived from the
 * objects' keys (the same heuristic CSV headers use).
 */

import { inferMappingsForHeaders, type CsvFieldMapping } from "./csv-detect";

export interface JsonDetection {
  format: string;
  fieldMappings: CsvFieldMapping[];
  contentTypes: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function objectKeys(value: unknown): string[] {
  return isPlainObject(value) ? Object.keys(value) : [];
}

function firstObject(items: unknown[]): Record<string, unknown> | undefined {
  for (const item of items) {
    if (isPlainObject(item)) return item;
  }
  return undefined;
}

function fieldsForItems(items: unknown[], unwrapAttributes: boolean): CsvFieldMapping[] {
  const first = firstObject(items);
  if (!first) return [];
  const shape = unwrapAttributes && isPlainObject(first.attributes) ? first.attributes : first;
  return inferMappingsForHeaders(objectKeys(shape));
}

/** Strapi v4 wraps records as `{ data: [{ id, attributes }], meta }`. */
function isStrapiShape(parsed: Record<string, unknown>): boolean {
  const data = parsed.data;
  const items = Array.isArray(data) ? data : isPlainObject(data) ? [data] : [];
  if (items.length === 0) return false;
  const hasAttributes = items.some((item) => isPlainObject(item) && isPlainObject(item.attributes));
  return hasAttributes || isPlainObject(parsed.meta);
}

/** Sanity NDJSON documents carry `_id` + `_type` on every record. */
function isSanityShape(items: unknown[]): boolean {
  if (items.length === 0) return false;
  return items.every(
    (item) => isPlainObject(item) && typeof item._id === "string" && typeof item._type === "string",
  );
}

export function detectJsonFormat(parsed: unknown): JsonDetection {
  if (Array.isArray(parsed)) {
    if (isSanityShape(parsed)) {
      return { format: "sanity", fieldMappings: [], contentTypes: [] };
    }
    return {
      format: "json",
      fieldMappings: fieldsForItems(parsed, false),
      contentTypes: [],
    };
  }

  if (!isPlainObject(parsed)) {
    return { format: "json", fieldMappings: [], contentTypes: [] };
  }

  if (parsed.entries && parsed.contentTypes) {
    return { format: "contentful", fieldMappings: [], contentTypes: [] };
  }
  if (parsed.stories) {
    return { format: "storyblok", fieldMappings: [], contentTypes: [] };
  }
  const results = Array.isArray(parsed.results) ? parsed.results : [];
  if (results.length > 0 && isPlainObject(results[0]) && results[0].data) {
    return { format: "prismic", fieldMappings: [], contentTypes: [] };
  }
  if (isStrapiShape(parsed)) {
    const data = parsed.data;
    const items = Array.isArray(data) ? data : data ? [data] : [];
    return {
      format: "strapi",
      fieldMappings: fieldsForItems(items, true),
      contentTypes: [],
    };
  }
  if (parsed.collections) {
    return {
      format: parsed.metadata ? "sveltycms" : "directus",
      fieldMappings: [],
      contentTypes: [],
    };
  }
  if (parsed.jsonapi || parsed.included) {
    const items = Array.isArray(parsed.data) ? parsed.data : parsed.data ? [parsed.data] : [];
    return {
      format: "drupal",
      fieldMappings: [],
      contentTypes: [
        ...new Set(
          items
            .map((item) =>
              isPlainObject(item) && typeof item.type === "string"
                ? item.type.replace("node--", "")
                : "node",
            )
            .filter(Boolean),
        ),
      ],
    };
  }

  // Generic JSON object: treat a single record or a `data` wrapper as records.
  const items = Array.isArray(parsed.data)
    ? parsed.data
    : isPlainObject(parsed.data)
      ? [parsed.data]
      : [parsed];
  return {
    format: "json",
    fieldMappings: fieldsForItems(items, false),
    contentTypes: [],
  };
}
