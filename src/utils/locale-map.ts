/**
 * @file src/utils/locale-map.ts
 * @description Zero-allocation synchronous unwrap helpers for `{ en: … }` locale maps,
 * including accidental double-wraps.
 *
 * Features:
 * - Detects BCP 47 locale keys (`en`, `de`, `en-US`, `zh-Hans`, `zh-Hans-CN`)
 * - Short-circuits on the first non-locale key without allocating `Object.keys`/`Object.values` arrays
 * - Walks nested maps up to a bounded depth
 * - Optional stop predicate so structured payloads (SEO, rich text) stay intact
 */

/** BCP 47 language tags used as object keys (`en`, `ar`, `en-US`, `zh-Hans`, `zh-Hans-CN`). */
const LOCALE_KEY = /^[a-z]{2}(?:-[A-Z][a-z]{3})?(?:-[A-Za-z]{2})?$/;

const hasOwn = Object.prototype.hasOwnProperty;

function isLocaleKey(key: string): boolean {
  return LOCALE_KEY.test(key);
}

export function isLocaleMap(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  let hasKey = false;
  for (const key in record) {
    if (!hasOwn.call(record, key)) continue;
    if (!isLocaleKey(key)) return false;
    hasKey = true;
  }
  return hasKey;
}

export interface UnwrapLocaleLayersOptions {
  maxDepth?: number;
  /** Return immediately when this is true (e.g. a structured SEO/rich-text payload). */
  stop?: (current: unknown) => boolean;
}

/**
 * Peel `{ en: value }` layers until a non-map (or `stop`) is reached.
 * Prefers `lang`, then the first non-empty remaining value.
 */
export function unwrapLocaleLayers(
  value: unknown,
  lang: string,
  options: UnwrapLocaleLayersOptions = {},
): unknown {
  const maxDepth = options.maxDepth ?? 4;
  let current: unknown = value;

  for (let i = 0; i < maxDepth; i++) {
    if (options.stop?.(current)) return current;
    if (!isLocaleMap(current)) return current;

    if (hasOwn.call(current, lang)) {
      const langVal = current[lang];
      if (langVal !== undefined && langVal !== null && langVal !== "") {
        current = langVal;
        continue;
      }
    }

    let firstSeen = false;
    let firstValue: unknown = undefined;
    let fallback: unknown = undefined;
    let foundNonEmpty = false;
    for (const key in current) {
      if (!hasOwn.call(current, key)) continue;
      const item = current[key];
      if (!firstSeen) {
        firstSeen = true;
        firstValue = item;
      }
      if (item !== undefined && item !== null && item !== "") {
        fallback = item;
        foundNonEmpty = true;
        break;
      }
    }
    current = foundNonEmpty ? fallback : firstValue;
  }

  return current;
}
