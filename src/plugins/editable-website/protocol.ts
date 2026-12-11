/**
 * @file src/plugins/editable-website/protocol.ts
 * @description Helpers for the editable-website postMessage protocol.
 */

import type {
  CmsInboundMessage,
  CmsPreviewUpdateMessage,
  CmsSaveMessage,
  PreviewUpdateEventDetail,
} from "./types";

export const PREVIEW_PROTOCOL_VERSION = "1.2.0";

/**
 * Major versions must match. A site that omits the version (legacy bridge) is
 * accepted so existing installs keep working; only an explicit mismatch warns.
 */
export function isCompatibleProtocolVersion(
  version: unknown,
  current: string = PREVIEW_PROTOCOL_VERSION,
): boolean {
  if (typeof version !== "string" || !version) return true;
  return version.split(".")[0] === current.split(".")[0];
}

/**
 * Resolve the `postMessage` target origin for a frame URL. Returns `null` when
 * the URL cannot be parsed — callers must then skip the post rather than fall
 * back to `"*"` (which would broadcast the entry payload to any embedder).
 */
export function resolveFrameTargetOrigin(url: string, fallback?: string): string | null {
  if (!url) return null;
  const candidate = url.startsWith("http") ? url : fallback ? `${fallback}${url}` : url;
  try {
    return new URL(candidate).origin;
  } catch {
    return null;
  }
}

/**
 * Field name of a focused CMS control, for CMS → preview field highlighting.
 * The entry form ids controls by `db_fieldName`; `name` is the fallback.
 */
export function fieldNameFromElement(
  element: Pick<HTMLElement, "id" | "getAttribute"> | null,
): string | null {
  if (!element) return null;
  const id = typeof element.id === "string" ? element.id.trim() : "";
  if (id) return id;
  const name = element.getAttribute?.("name")?.trim();
  return name || null;
}

export function isCmsInboundMessage(data: unknown): data is CmsInboundMessage {
  if (!data || typeof data !== "object") return false;
  const type = (data as { type?: string }).type;
  return (
    type === "svelty:init" ||
    type === "svelty:field:click" ||
    type === "svelty:field:hover" ||
    type === "svelty:save" ||
    type === "svelty:document:update" ||
    type === "svelty:navigate"
  );
}

export function mergePreviewEdits(
  current: Record<string, unknown>,
  msg: CmsSaveMessage | CmsPreviewUpdateMessage,
): Record<string, unknown> {
  if (msg.type === "svelty:save") {
    return { ...current, ...msg.data };
  }

  return {
    ...current,
    [msg.fieldName]: msg.document,
  };
}

interface PreviewFieldDefinition {
  db_fieldName?: string;
  name?: string;
  translated?: boolean;
  type?: string;
  widget?: { Name?: string };
}

interface PreviewSchemaLike {
  fields?: readonly unknown[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isLanguageMap(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length > 0 &&
    keys.length <= 4 &&
    keys.every((key) => /^[a-z]{2,5}(?:-[A-Za-z]+)?$/.test(key))
  );
}

/** Pick the requested language, then the source (`en`), then the first value. */
function pickLanguage(value: unknown, language: string): unknown {
  if (!isPlainObject(value)) return value;
  if (language in value) return value[language];
  if ("en" in value) return value.en;
  return Object.values(value)[0];
}

/** Rich-text values are stored as `{ title, content }`; the site renders HTML. */
function richTextToHtml(value: unknown): string {
  if (typeof value === "string") return value;
  if (isPlainObject(value) && typeof value.content === "string") return value.content;
  return "";
}

function isRichTextField(field: PreviewFieldDefinition | undefined): boolean {
  return field?.type === "richtext" || field?.widget?.Name === "RichText";
}

/**
 * Reduce a CMS entry to the shape a preview site can render directly.
 *
 * A multi-language entry stores translated fields as `{ en: …, de: … }`, and a
 * rich-text field as `{ title, content }`. Posting the raw entry made the site
 * interpolate those objects as `[object Object]`. This keeps the current
 * language for translated fields and flattens rich-text values to their HTML.
 * Unknown fields (e.g. `_id`, internal metadata) pass through unchanged.
 */
export function buildPreviewPayload(
  entry: Record<string, unknown>,
  language: string,
  schema?: PreviewSchemaLike,
): Record<string, unknown> {
  const fields = new Map<string, PreviewFieldDefinition>();
  for (const rawField of schema?.fields ?? []) {
    if (!isPlainObject(rawField)) continue;
    const field = rawField as PreviewFieldDefinition;
    const key = field.db_fieldName || field.name;
    if (key) fields.set(key, field);
  }

  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    const field = fields.get(key);
    if (field?.translated) {
      const localized = pickLanguage(value, language);
      payload[key] = isRichTextField(field) ? richTextToHtml(localized) : localized;
      continue;
    }

    if (isRichTextField(field)) {
      payload[key] = richTextToHtml(value);
      continue;
    }

    if (!field && isLanguageMap(value)) {
      // Schema may be unavailable (e.g. legacy entry tab); still resolve a
      // language-shaped map instead of leaking the whole object.
      payload[key] = pickLanguage(value, language);
      continue;
    }

    if (!field && isPlainObject(value) && "content" in value && "title" in value) {
      payload[key] = richTextToHtml(value);
      continue;
    }

    payload[key] = value;
  }

  return payload;
}

export function dispatchPreviewUpdate(detail: PreviewUpdateEventDetail) {
  if (typeof document === "undefined") return;
  document.dispatchEvent(
    new CustomEvent("svelty:preview-update", {
      detail,
      bubbles: true,
      composed: true,
    }),
  );
}
