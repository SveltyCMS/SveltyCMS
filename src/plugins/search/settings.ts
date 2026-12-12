/**
 * @file src/plugins/search/settings.ts
 * @description Client-safe settings contract for the Site Search plugin.
 *
 * The plugin stores only a collection allowlist, the searchable fields and the
 * per-request result cap. Everything here is pure (no database, no Node
 * built-ins) so the plugin definition and the server query share one source of
 * truth without pulling server code into the browser bundle.
 *
 * ### Features:
 * - Fail-closed defaults (empty allowlist = no collection is searched)
 * - Identifier sanitising for collection and field names
 * - `maxResults` clamped to 1..50 (default 10)
 * - Declarative `SettingsPart` consumed by the core settings form
 */

import type { SettingsPart } from "../settings-declaration";
import { PROTECTED_COLLECTIONS } from "../protected-collections";

export const SEARCH_PLUGIN_ID = "search";

/** Minimum accepted `q` length (trimmed). */
export const SEARCH_MIN_QUERY_LENGTH = 2;

/** Maximum accepted `q` length, before a request is rejected as invalid. */
export const SEARCH_MAX_QUERY_LENGTH = 100;

/** Default page size when the operator has not set `maxResults`. */
export const SEARCH_DEFAULT_MAX_RESULTS = 10;

/** Hard ceiling for `maxResults`; the server never queries more rows. */
export const SEARCH_HARD_MAX_RESULTS = 50;

/** Maximum number of collections and fields accepted from settings. */
const SEARCH_MAX_COLLECTIONS = 20;
const SEARCH_MAX_FIELDS = 8;

const COLLECTION_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const FIELD_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface SearchSettings {
  /** Collection names that may be searched. Empty disables search. */
  collections: string[];
  /** Row properties matched case-insensitively. */
  fields: string[];
  /** Per-request result cap, 1..50. */
  maxResults: number;
}

export const DEFAULT_SEARCH_SETTINGS: Readonly<SearchSettings> = {
  collections: [],
  fields: ["title", "slug", "excerpt"],
  maxResults: SEARCH_DEFAULT_MAX_RESULTS,
};

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  if (typeof value === "string") {
    return value.split(",");
  }
  return [];
}

function sanitizeList(
  value: unknown,
  identifier: RegExp,
  max: number,
  fallback: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of toStringList(value)) {
    const entry = raw.trim();
    if (!entry || !identifier.test(entry) || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
    if (result.length >= max) break;
  }

  return result.length > 0 ? result : [...fallback];
}

/** Clamp an arbitrary value to the advertised result window. */
export function clampMaxResults(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return SEARCH_DEFAULT_MAX_RESULTS;
  return Math.min(SEARCH_HARD_MAX_RESULTS, Math.max(1, Math.trunc(parsed)));
}

/**
 * Normalise raw plugin settings. Unknown keys are ignored, malformed lists are
 * dropped and the result cap is clamped, so a bad stored value can never widen
 * the query beyond the declaration.
 */
export function normalizeSearchSettings(raw: unknown): SearchSettings {
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  return {
    collections: sanitizeList(
      record.enabledCollections ?? record.collections,
      COLLECTION_IDENTIFIER,
      SEARCH_MAX_COLLECTIONS,
      // Auth/system/secret tables are never searchable, even if an operator
      // pastes them into the allowlist: the public route queries the raw
      // adapter, so a `users` entry would project private rows.
    ).filter((collection) => !PROTECTED_COLLECTIONS.has(collection)),
    fields: sanitizeList(
      record.searchableFields ?? record.fields,
      FIELD_IDENTIFIER,
      SEARCH_MAX_FIELDS,
      DEFAULT_SEARCH_SETTINGS.fields,
    ),
    maxResults: clampMaxResults(record.maxResults),
  };
}

/**
 * Settings declaration rendered by the core plugin settings form. Text fields
 * are comma-separated lists; `maxResults` mirrors the server clamp.
 */
export const SEARCH_SETTINGS_DECLARATION: SettingsPart = {
  label: "Site Search",
  description:
    "Choose which published collections are searchable, which fields are matched, and how many results one request may return.",
  fields: [
    {
      type: "text",
      name: "enabledCollections",
      label: "Enabled collections",
      description:
        "Comma-separated collection names (allowlist). Leave empty to disable public search.",
      default: "",
    },
    {
      type: "text",
      name: "searchableFields",
      label: "Searchable fields",
      description: "Comma-separated row fields matched case-insensitively.",
      default: DEFAULT_SEARCH_SETTINGS.fields.join(","),
    },
    {
      type: "number",
      name: "maxResults",
      label: "Max results",
      description: "Per-request result cap. Values above 50 are clamped to 50.",
      default: SEARCH_DEFAULT_MAX_RESULTS,
      min: 1,
      max: SEARCH_HARD_MAX_RESULTS,
      step: 1,
    },
  ],
};
