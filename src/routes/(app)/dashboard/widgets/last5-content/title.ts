/**
 * @file src/routes/(app)/dashboard/widgets/last5-content/title.ts
 * @description Pure title resolution for recent-content dashboard items.
 *
 * Features:
 * - Falls back through `title`, `name`, `label`, `slug`, `path` (the same
 *   candidate order as `collection-list` `itemTitle`) before "Untitled"
 * - Resolves localized field objects ({ en, de, ... }) using the active
 *   language, then English, then the first non-empty string
 */

const TITLE_KEYS = ["title", "name", "label", "slug", "path"] as const;

function resolveLocalizedString(value: unknown, lang?: string): string | null {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (lang) {
      const localized = record[lang];
      if (typeof localized === "string" && localized.trim()) return localized;
    }
    const english = record["en"];
    if (typeof english === "string" && english.trim()) return english;
    for (const candidate of Object.values(record)) {
      if (typeof candidate === "string" && candidate.trim()) return candidate;
    }
  }
  return null;
}

/**
 * Resolves a display title from a recent-content item. Returns "Untitled" only
 * when every candidate field is absent, empty, or carries no localizable string.
 */
export function resolveContentTitle(item: unknown, lang?: string): string {
  if (!item || typeof item !== "object") return "Untitled";
  const record = item as Record<string, unknown>;
  for (const key of TITLE_KEYS) {
    const resolved = resolveLocalizedString(record[key], lang);
    if (resolved) return resolved;
  }
  return "Untitled";
}
