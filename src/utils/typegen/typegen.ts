/**
 * @file src/utils/typegen/typegen.ts
 * @description Schema-driven TypeScript type generator (pure half of `bun run typegen`).
 *
 * Compiled collection schemas are translated into standalone interface
 * declarations plus a `CollectionTypes` map keyed by collection slug. No I/O
 * happens here: `scripts/typegen.ts` loads the schemas and this module renders
 * them deterministically, so output is unit-testable and diff-friendly.
 *
 * Mapping rules (docs/development/typegen.mdx):
 * - Select / Radio      -> literal union of `options[].value` (else `string`)
 * - Relation            -> `EntryId` (array when `multiple`)
 * - ManyToMany          -> array of ids or `{ id, sort?, metadata? }` edges
 * - MediaUpload         -> `EntryId` (array when `multiupload`)
 * - Group / Repeater    -> inline nested object types (recursive)
 * - translated: true    -> `Localized<T>` (locale scalar or locale-keyed map)
 * - unmapped widget     -> `unknown`
 */

import { getFieldName } from "../schema/field-utils";

/** Widget descriptor carried on compiled schema fields. */
export interface TypegenWidgetRef {
  Name?: string;
  widgetId?: string;
}

export type TypegenWidget = string | TypegenWidgetRef | null | undefined;

export interface TypegenOption {
  label?: string;
  value?: string | number;
}

/** Field shape read from a compiled collection schema (other props are ignored). */
export interface TypegenField {
  widget?: TypegenWidget;
  type?: string;
  label?: string;
  db_fieldName?: string;
  required?: boolean;
  translated?: boolean;
  multiple?: boolean;
  multiupload?: boolean;
  options?: Array<string | number | TypegenOption>;
  fields?: TypegenField[];
  [key: string]: unknown;
}

/** Collection schema shape exported by compiled collection files. */
export interface TypegenSchema {
  _id?: string;
  slug?: string;
  fields?: TypegenField[];
  [key: string]: unknown;
}

/** Widget call aliases used in compiled schemas -> canonical factory Name. */
const WIDGET_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  text: "Input",
  textarea: "Input",
  input: "Input",
  richtext: "RichText",
  "rich-text": "RichText",
  image: "MediaUpload",
  file: "MediaUpload",
  media: "MediaUpload",
  "media-upload": "MediaUpload",
  reference: "Relation",
  boolean: "Checkbox",
  date: "DateTime",
  datetime: "DateTime",
  "date-time": "DateTime",
  "block-builder": "BlockBuilder",
  "date-range": "DateRange",
  "json-editor": "JsonEditor",
  "mega-menu": "MegaMenu",
  "phone-number": "PhoneNumber",
  "remote-video": "RemoteVideo",
  "ai-enrichment": "AIEnrichment",
  "many-to-many": "ManyToMany",
  "color-picker": "ColorPicker",
});

/** Widgets whose stored value is fully described without inspecting the field config. */
const STATIC_VALUE_TYPES: Readonly<Record<string, string>> = Object.freeze({
  Input: "string",
  Slug: "string",
  Email: "string",
  PhoneNumber: "string",
  ColorPicker: "string",
  Markdown: "string",
  DateTime: "ISODateString",
  Checkbox: "boolean",
  Number: "number",
  Currency: "number",
  Rating: "number",
  Tags: "Array<string>",
  JsonEditor: "unknown",
  AIEnrichment: "string | Record<string, string>",
  RichText: "RichTextValue",
  Geolocation: "GeoPoint",
  DateRange: "DateRangeValue",
  Price: "PriceValue",
  Address: "AddressValue",
  BlockBuilder: "Array<BlockBuilderBlock>",
  MegaMenu: "Array<MegaMenuEntry>",
  RemoteVideo: "RemoteVideoEmbed",
  SEO: "SeoData",
});

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Canonical widget factory names (registry Names); lookups are case-insensitive. */
const CANONICAL_BY_LOWER: ReadonlyMap<string, string> = new Map(
  [
    "Address",
    "AIEnrichment",
    "BlockBuilder",
    "Checkbox",
    "ColorPicker",
    "Currency",
    "DateRange",
    "DateTime",
    "Email",
    "Geolocation",
    "Group",
    "Input",
    "JsonEditor",
    "ManyToMany",
    "Markdown",
    "MediaUpload",
    "MegaMenu",
    "Number",
    "PhoneNumber",
    "Price",
    "Radio",
    "Rating",
    "Relation",
    "RemoteVideo",
    "Repeater",
    "RichText",
    "Select",
    "SEO",
    "Slug",
    "Tags",
  ].map((name) => [name.toLowerCase(), name]),
);

/**
 * Resolve the canonical widget factory name of a field. Accepts widget objects
 * (`{ Name }`), raw strings and compiled-call aliases (`text`, `textarea`,
 * hyphenated folder names). Lookup is case-insensitive; unknown names pass
 * through unchanged.
 */
export function canonicalWidgetName(field: TypegenField): string {
  const widget = field?.widget;
  const raw =
    typeof widget === "string" ? widget : (widget?.Name ?? widget?.widgetId ?? field?.type ?? "");
  const key = String(raw).trim();
  if (!key) return "";
  const lower = key.toLowerCase();
  return WIDGET_ALIASES[lower] ?? CANONICAL_BY_LOWER.get(lower) ?? key;
}

function literalUnion(field: TypegenField): string | null {
  const values = (field.options ?? [])
    .map((option) => (option !== null && typeof option === "object" ? option.value : option))
    .filter(
      (value): value is string | number => typeof value === "string" || typeof value === "number",
    );
  if (values.length === 0) return null;
  const literals = values.map((value) =>
    typeof value === "number" ? String(value) : JSON.stringify(value),
  );
  return [...new Set(literals)].join(" | ");
}

function resolveRawName(field: TypegenField): string {
  let name = "";
  try {
    name = getFieldName(field as unknown as Parameters<typeof getFieldName>[0]);
  } catch {
    name = "";
  }
  if (!name) {
    const legacyName = typeof field.name === "string" ? field.name : "";
    name = field.db_fieldName || field.label || legacyName || "";
  }
  return String(name).trim() || "field";
}

/** Public helper: TypeScript property key for a field, deduplicated per object. */
export function fieldPropertyName(field: TypegenField, used: Set<string>): string {
  return propertyName(field, used);
}

function propertyName(field: TypegenField, used: Set<string>): string {
  const raw = resolveRawName(field);
  let candidate = raw;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${raw}_${suffix++}`;
  used.add(candidate);
  return IDENTIFIER_RE.test(candidate) ? candidate : JSON.stringify(candidate);
}

function renderFieldType(field: TypegenField, pad: string): string {
  const widget = canonicalWidgetName(field);
  let base: string;

  if (widget === "Group") {
    base = renderObject(field.fields ?? [], pad);
  } else if (widget === "Repeater") {
    base = `Array<${renderObject(field.fields ?? [], pad)}>`;
  } else if (widget === "Select" || widget === "Radio") {
    base = literalUnion(field) ?? "string";
    if (field.multiple) base = `Array<${base}>`;
  } else if (widget === "Relation") {
    base = field.multiple ? "Array<EntryId>" : "EntryId";
  } else if (widget === "MediaUpload") {
    base = field.multiupload ? "Array<EntryId>" : "EntryId";
  } else if (widget === "ManyToMany") {
    base = "Array<EntryId | { id: EntryId; sort?: number; metadata?: Record<string, unknown> }>";
  } else {
    base = STATIC_VALUE_TYPES[widget] ?? "unknown";
  }

  return field.translated ? `Localized<${base}>` : base;
}

function renderObject(fields: TypegenField[], pad: string): string {
  if (fields.length === 0) return "Record<string, unknown>";
  const childPad = `${pad}  `;
  const used = new Set<string>();
  const lines = fields.map((field) => {
    const optional = field.required ? "" : "?";
    return `${childPad}${propertyName(field, used)}${optional}: ${renderFieldType(field, childPad)};`;
  });
  return `{\n${lines.join("\n")}\n${pad}}`;
}

/** Public helper: TypeScript type of a single field value (used by legacy generators). */
export function fieldValueType(field: TypegenField, pad = ""): string {
  return renderFieldType(field, pad);
}

/** Convert a collection slug to its generated interface name (`blog-posts` -> `BlogPostsEntry`). */
export function entryTypeName(slug: string): string {
  const pascal = slug
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const safe = /^[0-9]/.test(pascal) ? `_${pascal}` : pascal;
  return `${safe || "Unnamed"}Entry`;
}

/** Collection slug used as the REST/GraphQL collection name. */
export function collectionSlug(schema: TypegenSchema): string {
  return String(schema?.slug ?? schema?._id ?? "").trim();
}

function mapKey(slug: string): string {
  return IDENTIFIER_RE.test(slug) ? slug : JSON.stringify(slug);
}

function renderHeader(count: number): string {
  const noun = count === 1 ? "collection schema" : "collection schemas";
  return `/**
 * AUTO-GENERATED FILE - DO NOT EDIT.
 * Generated by \`bun run typegen\` from ${count} compiled ${noun}.
 * Regenerate after changing a collection: bun run typegen
 */

/** ISO-8601 timestamp string. */
export type ISODateString = string;

/** Entry id of any collection. */
export type EntryId = string;

/** A translated value: a scalar with \`?locale=<code>\`, a locale-keyed map without it. */
export type Localized<T> = T | Record<string, T>;

/** Metadata every stored entry carries. */
export interface SystemFields {
  _id: EntryId;
  createdAt: ISODateString;
  updatedAt: ISODateString;
  status?: string;
  createdBy?: string;
  updatedBy?: string;
  tenantId?: EntryId | null;
  deletedAt?: ISODateString;
  deletedBy?: string;
  isDeleted?: boolean;
}

/** RichText editor value. */
export interface RichTextValue {
  title?: string;
  content: string;
}

/** SEO / meta value. */
export interface SeoData {
  title?: string;
  description?: string;
  focusKeyword?: string;
  robotsMeta?: string;
  canonicalUrl?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImage?: string;
  twitterTitle?: string;
  twitterDescription?: string;
  twitterImage?: string;
}

/** Address widget value. */
export interface AddressValue {
  street: string;
  houseNumber: string;
  postalCode: string;
  city: string;
  country: string;
  latitude: number | null;
  longitude: number | null;
}

/** Geolocation value (GeoJSON point). */
export interface GeoPoint {
  type: "Point";
  coordinates: [number, number];
}

/** Date range value. */
export interface DateRangeValue {
  start: ISODateString;
  end: ISODateString;
}

/** Price value. */
export interface PriceValue {
  amount: number | null;
  currency: string;
}

/** Remote video embed. */
export interface RemoteVideoEmbed {
  videoId: string;
  title: string;
  description?: string;
  thumbnailUrl: string;
  channelTitle?: string;
  duration?: string;
  width?: number;
  height?: number;
  publishedAt?: string;
}

/** One BlockBuilder block. */
export interface BlockBuilderBlock {
  _id: string;
  _type: string;
  data: Record<string, unknown>;
  collapsed?: boolean;
}

/** One MegaMenu node (children nest recursively). */
export interface MegaMenuEntry {
  _id: string;
  _fields: Record<string, unknown>;
  children: MegaMenuEntry[];
}`;
}

function renderCollection(schema: TypegenSchema, slug: string): string {
  const used = new Set<string>();
  const lines = (schema.fields ?? []).map((field) => {
    const optional = field.required ? "" : "?";
    return `  ${propertyName(field, used)}${optional}: ${renderFieldType(field, "  ")};`;
  });
  const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  return `/** Collection \`${slug}\`. */\nexport interface ${entryTypeName(slug)} extends SystemFields {\n${body}}`;
}

/**
 * Render the full generated module for the given collection schemas.
 * Collections are sorted by slug; duplicate slugs or colliding interface names throw.
 */
export function generateTypegen(schemas: TypegenSchema[]): string {
  const collections = schemas
    .map((schema) => ({ schema, slug: collectionSlug(schema) }))
    .filter(({ slug }) => slug.length > 0)
    .sort((a, b) => a.slug.localeCompare(b.slug));

  const typeNames = new Map<string, string>();
  for (const { slug } of collections) {
    if (typeNames.has(slug)) throw new Error(`typegen: duplicate collection slug "${slug}"`);
    const typeName = entryTypeName(slug);
    for (const [otherSlug, otherType] of typeNames) {
      if (otherType === typeName) {
        throw new Error(`typegen: "${slug}" and "${otherSlug}" collide on type name "${typeName}"`);
      }
    }
    typeNames.set(slug, typeName);
  }

  const sections: string[] = [renderHeader(collections.length)];
  for (const { schema, slug } of collections) sections.push(renderCollection(schema, slug));

  const mapLines = collections.map(({ slug }) => `  ${mapKey(slug)}: ${entryTypeName(slug)};`);
  const mapBody = mapLines.length > 0 ? `${mapLines.join("\n")}\n` : "";
  sections.push(
    [
      "/** Collection slug -> entry shape. */",
      `export interface CollectionTypes {\n${mapBody}}`,
      "",
      "/** Union of every collection slug. */",
      "export type CollectionSlug = keyof CollectionTypes;",
      "",
      "/** Entry shape of a collection slug. */",
      "export type EntryOf<C extends CollectionSlug> = CollectionTypes[C];",
    ].join("\n"),
  );

  return `${sections.join("\n\n")}\n`;
}
