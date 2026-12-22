/**
 * @file src/plugins/smart-importer/infer-collection.ts
 * @description Infer SveltyCMS target collection names from migration source data.
 *
 * ### Multi-content-type imports
 * Each selected source type may target its own collection (e.g. WordPress `post` →
 * `post`, `page` → `pages`). `inferTargetCollectionsForContentTypes` proposes one
 * target per type (matching installed collections, then standard defaults) and
 * `resolveEntryTargetCollection` routes each entry at import time. The single
 * `inferTargetCollectionFromMigration` helper remains the fallback for callers
 * that have no per-type map (CLI, legacy imports).
 */

import type { SNCEntry } from "./types";

/** Normalize wizard collection name to a safe collection _id / filename */
export function normalizeCollectionId(name: string): string {
  const id = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return id || FALLBACK_MIGRATION_COLLECTION;
}

export interface InferCollectionParams {
  format: string;
  /** All content types detected in the export */
  contentTypes?: string[];
  /** User-selected subset for import (wizard filters) */
  selectedContentTypes?: string[];
  /** Parsed entries — used for frequency-based primary type */
  entries?: SNCEntry[];
}

/** Minimal collection reference used to detect already-installed collections. */
export interface ExistingCollectionRef {
  _id?: unknown;
  name?: unknown;
  path?: unknown;
  slug?: unknown;
}

export interface InferContentTypeTargetsParams {
  format: string;
  contentTypes?: string[];
  existingCollections?: ExistingCollectionRef[];
}

/** Last-resort collection id when inference cannot derive a name */
export const FALLBACK_MIGRATION_COLLECTION = "imported_content";

/**
 * Resolve explicit user input or infer collection name from migration metadata.
 */
export function resolveTargetCollection(
  explicitName: string | null | undefined,
  params: InferCollectionParams,
): string {
  const trimmed = explicitName?.trim();
  if (trimmed) return normalizeCollectionId(trimmed);
  return inferTargetCollectionFromMigration(params);
}

/**
 * Derive target collection from detected content types and/or parsed entries.
 */
export function inferTargetCollectionFromMigration(params: InferCollectionParams): string {
  const activeTypes = params.selectedContentTypes?.filter(Boolean).length
    ? params.selectedContentTypes!.filter(Boolean)
    : params.contentTypes?.filter(Boolean);

  if (activeTypes?.length) {
    const primary = pickPrimaryContentType(activeTypes, params.entries);
    const normalized = normalizeCollectionId(primary);
    if (normalized !== FALLBACK_MIGRATION_COLLECTION || primary.trim()) {
      return normalized;
    }
  }

  if (params.entries?.length) {
    return normalizeCollectionId(inferFromEntries(params.entries, params.format));
  }

  return normalizeCollectionId(platformFallback(params.format));
}

function pickPrimaryContentType(types: string[], entries?: SNCEntry[]): string {
  if (types.length === 1) return types[0];

  if (entries?.length) {
    const allowed = new Set(types.map((t) => t.toLowerCase()));
    const counts = new Map<string, number>();

    for (const entry of entries) {
      const type = extractEntryContentType(entry).toLowerCase();
      if (!type || !allowed.has(type)) continue;
      counts.set(type, (counts.get(type) || 0) + 1);
    }

    let best = types[0];
    let max = -1;
    for (const [type, count] of counts) {
      if (count > max) {
        max = count;
        best = type;
      }
    }
    return best;
  }

  return types[0];
}

function extractEntryContentType(entry: SNCEntry): string {
  const raw = entry.rawCustomFields as Record<string, unknown>;
  const type = raw.type ?? raw.post_type ?? raw._drupalType ?? raw._sourceTable;
  return type ? String(type) : "";
}

function inferFromEntries(entries: SNCEntry[], platform: string): string {
  const first = entries[0];
  const fromField = first ? extractEntryContentType(first) : "";
  if (fromField) return fromField;

  const firstMeta =
    (first?.rawCustomFields as Record<string, unknown> | undefined)?._sourceTable ||
    (first?.rawCustomFields as Record<string, unknown> | undefined)?._drupalType;
  if (firstMeta) return String(firstMeta);

  return platformFallback(platform);
}

function pluralizeCollectionId(id: string): string {
  if (!id) return id;
  if (/(?:s|x|z|ch|sh)$/.test(id)) return `${id}es`;
  if (/[^aeiou]y$/.test(id)) return `${id.slice(0, -1)}ies`;
  return `${id}s`;
}

function buildExistingCollectionAliasMap(
  existingCollections?: ExistingCollectionRef[],
): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const collection of existingCollections ?? []) {
    const id = normalizeCollectionId(String(collection._id ?? collection.name ?? ""));
    if (!id) continue;
    for (const raw of [collection._id, collection.name, collection.path, collection.slug]) {
      if (raw === undefined || raw === null) continue;
      const stripped = String(raw)
        .trim()
        .replace(/^\/+/, "")
        .replace(/^collection\//, "");
      const alias = normalizeCollectionId(stripped);
      if (alias && !aliases.has(alias)) aliases.set(alias, id);
    }
  }
  return aliases;
}

/**
 * Proposes one target collection per source content type.
 *
 * Prefers an installed collection whose id/name/path matches the type (or its
 * plural), then falls back to the platform's standard slug. WordPress pages
 * default to `pages` because the website starter ships that collection; the
 * wizard lets the operator override every type individually.
 */
export function inferTargetCollectionsForContentTypes(
  params: InferContentTypeTargetsParams,
): Record<string, string> {
  const aliases = buildExistingCollectionAliasMap(params.existingCollections);
  const targets: Record<string, string> = {};

  for (const rawType of params.contentTypes ?? []) {
    const raw = String(rawType ?? "").trim();
    if (!raw) continue;
    const typeId = normalizeCollectionId(raw);
    if (!typeId) continue;

    const exact = aliases.get(typeId);
    if (exact) {
      targets[raw] = exact;
      continue;
    }

    if (typeId === "page") {
      targets[raw] = aliases.get("pages") ?? "pages";
      continue;
    }

    // Keep the historical WordPress `post` → `post` default stable (tests and
    // existing installs rely on it); other types may resolve to an existing
    // plural collection such as `products`.
    const skipPluralAlias = params.format.toLowerCase() === "wordpress" && typeId === "post";
    if (!skipPluralAlias) {
      const plural = aliases.get(pluralizeCollectionId(typeId));
      if (plural) {
        targets[raw] = plural;
        continue;
      }
    }

    targets[raw] = normalizeCollectionId(
      inferTargetCollectionFromMigration({ format: params.format, contentTypes: [raw] }),
    );
  }

  return targets;
}

/**
 * Normalises a per-content-type target map from JSON/form input.
 * Keys are lower-cased content types; values are safe collection ids.
 */
export function normalizeContentTypeTargets(input: unknown): Record<string, string> {
  if (!input) return {};
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const targets: Record<string, string> = {};
  for (const [rawType, rawTarget] of Object.entries(parsed as Record<string, unknown>)) {
    const type = rawType.trim().toLowerCase();
    const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
    if (!type || !target) continue;
    targets[type] = normalizeCollectionId(target);
  }
  return targets;
}

/** Resolve one parsed entry's destination collection from the per-type map. */
export function resolveEntryTargetCollection(
  entry: SNCEntry,
  fallbackCollection: string,
  contentTypeTargets?: Record<string, string>,
): string {
  const type = extractEntryContentType(entry).trim().toLowerCase();
  if (type && contentTypeTargets) {
    const direct = contentTypeTargets[type];
    if (direct) return normalizeCollectionId(direct);
    for (const [key, target] of Object.entries(contentTypeTargets)) {
      if (key.toLowerCase() === type && target) return normalizeCollectionId(target);
    }
  }
  return normalizeCollectionId(fallbackCollection);
}

function platformFallback(platform: string): string {
  switch (platform.toLowerCase()) {
    case "wordpress":
      return "posts";
    case "drupal":
      return "nodes";
    case "shopify":
    case "woocommerce":
      return "products";
    case "strapi":
      return "entries";
    case "directus":
    case "sveltycms":
      return "content";
    case "ghost":
      return "posts";
    case "markdown":
      return "pages";
    case "csv":
    case "webflow":
    case "json":
      return "imported_data";
    default:
      return platform && platform !== "unknown"
        ? `imported_${platform}`
        : FALLBACK_MIGRATION_COLLECTION;
  }
}
