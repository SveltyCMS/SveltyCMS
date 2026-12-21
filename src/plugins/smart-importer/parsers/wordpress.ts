/**
 * @file src/plugins/smart-importer/parsers/wordpress.ts
 * @description WordPress WXR (WordPress eXtended RSS) parser.
 *
 * Handles the complete WordPress export format:
 * - Posts, pages, and custom post types
 * - Categories and tags with hierarchy
 * - Custom fields (ACF, CMB2, Meta Box, Pods)
 * - Media attachments with URL extraction
 * - Comments (threaded with author/email/date)
 * - Authors with display names
 * - Post meta (all underscore-prefixed and custom keys)
 * - Featured images (_thumbnail_id resolution)
 * - Parent/child page hierarchy
 * - Menu order and post formats
 * - Post status mapping (publish→published, draft→draft, etc.)
 * - GUID and ping status preservation
 */

import { nowISODateString } from "@utils/date";
import { hashQueryPayload } from "@utils/collection-query-filter-meta";
import { logger } from "@utils/logger";
import type { SNCEnvelope, SNCEntry } from "../types";
import { buildWooCommerceEcommerce } from "./ecommerce";

/**
 * Raised when the input is not a complete WordPress export. A truncated file must
 * fail loudly: importing the parseable prefix would silently drop every post
 * after the cut.
 */
export class WXRParseError extends Error {
  constructor(message = "Invalid or incomplete WXR file") {
    super(message);
    this.name = "WXRParseError";
  }
}

/**
 * Structural completeness gate. WordPress always emits `<rss><channel>…` with
 * matching close tags, so a missing close tag means the download was cut off.
 * An input with neither root element is not a WXR file at all.
 */
function assertCompleteWXR(xmlText: string): void {
  const hasRssRoot = /<rss(?=[\s>])/.test(xmlText);
  const hasChannel = /<channel(?=[\s>])/.test(xmlText);

  if (!hasRssRoot && !hasChannel) throw new WXRParseError();
  if (hasRssRoot && !xmlText.includes("</rss>")) throw new WXRParseError();
  if (hasChannel && !xmlText.includes("</channel>")) throw new WXRParseError();
}

// ============================================================================
// Content Type Detection
// ============================================================================

/** Matches every `<item>` block; tolerates attributes on the opening tag. */
function wxrItemRegex(): RegExp {
  return /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g;
}

/** Post types that become media sources instead of content entries. */
const WXR_MEDIA_POST_TYPE = "attachment";

/** Post types the parser drops entirely (e.g. WordPress navigation menus). */
const WXR_SKIPPED_POST_TYPES = new Set(["nav_menu_item"]);

export interface WordPressContentTypeCount {
  type: string;
  count: number;
}

export interface WordPressDetection {
  /** Importable entry types, most frequent first. */
  contentTypes: WordPressContentTypeCount[];
  /** Total importable entries (sum of `contentTypes[].count`). */
  entryCount: number;
  /** Attachment items: media sources for referenced images, never entries. */
  mediaCount: number;
  /** Items the parser drops (e.g. navigation menu entries). */
  skippedCount: number;
}

/**
 * Counts the content types of a WXR export without building the entries.
 * Reads `<wp:post_type>` through the same CDATA-aware extractor as the parser:
 * WordPress wraps most values in `<![CDATA[...]]>`, which a plain-text match
 * misses and silently reports as "post" for the whole export.
 */
export function detectWordPressContentTypes(xmlText: string): WordPressDetection {
  const counts = new Map<string, number>();
  let mediaCount = 0;
  let skippedCount = 0;

  const itemRegex = wxrItemRegex();
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRegex.exec(xmlText)) !== null) {
    const postType = extractCData(itemMatch[1], "wp:post_type") || "post";
    if (postType === WXR_MEDIA_POST_TYPE) {
      mediaCount++;
    } else if (WXR_SKIPPED_POST_TYPES.has(postType)) {
      skippedCount++;
    } else {
      counts.set(postType, (counts.get(postType) ?? 0) + 1);
    }
  }

  const contentTypes = [...counts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
  const entryCount = contentTypes.reduce((sum, entry) => sum + entry.count, 0);

  return { contentTypes, entryCount, mediaCount, skippedCount };
}

// ============================================================================
// Main WXR Parser
// ============================================================================

/**
 * Parses a WordPress WXR XML export file into SNC format.
 * Handles the full WXR 1.2 specification with all WordPress namespaces.
 */
export function parseWordPressWXR(xmlText: string, transactionToken: string): SNCEnvelope | null {
  assertCompleteWXR(xmlText);

  try {
    const entries: SNCEntry[] = [];
    const authors = new Map<string, string>(); // login → display_name
    const attachmentMap = new Map<string, { url: string; title: string; alt: string }>(); // id → media info
    const categoryMap = new Map<string, string>(); // slug → name
    const tagMap = new Map<string, string>(); // slug → name

    // ── Parse channel metadata (authors, categories, tags) ──
    const channelXml = extractTag(xmlText, "channel");
    if (channelXml) {
      // Authors: <wp:author><wp:author_login>...</wp:author_login><wp:author_display_name>...</wp:author_display_name></wp:author>
      const authorRegex = /<wp:author>([\s\S]*?)<\/wp:author>/g;
      let authorMatch: RegExpExecArray | null;
      while ((authorMatch = authorRegex.exec(channelXml)) !== null) {
        const login = extractTag(authorMatch[1], "wp:author_login");
        const display = extractTag(authorMatch[1], "wp:author_display_name");
        if (login && display) authors.set(login, display);
      }

      // Categories: <wp:category><wp:cat_name>...</wp:cat_name><wp:category_nicename>...</wp:category_nicename></wp:category>
      const catRegex = /<wp:category>([\s\S]*?)<\/wp:category>/g;
      let catMatch: RegExpExecArray | null;
      while ((catMatch = catRegex.exec(channelXml)) !== null) {
        const name = extractCData(catMatch[1], "wp:cat_name");
        const slug = extractTag(catMatch[1], "wp:category_nicename");
        if (name) categoryMap.set(slug || name.toLowerCase(), name);
      }

      // Tags: <wp:tag><wp:tag_slug>...</wp:tag_slug><wp:tag_name>...</wp:tag_name></wp:tag>
      const tagRegex = /<wp:tag>([\s\S]*?)<\/wp:tag>/g;
      let tagMatch: RegExpExecArray | null;
      while ((tagMatch = tagRegex.exec(channelXml)) !== null) {
        const name = extractCData(tagMatch[1], "wp:tag_name");
        const slug = extractTag(tagMatch[1], "wp:tag_slug");
        if (name) tagMap.set(slug || name.toLowerCase(), name);
      }
    }

    // ── Parse items (posts, pages, attachments, custom post types) ──
    // Drafts carry no GMT stamp, so the site offset is learned from the items
    // that do before any date is read.
    const siteOffsets = deriveWordPressSiteOffsets(xmlText);
    const itemRegex = wxrItemRegex();
    let itemMatch: RegExpExecArray | null;
    let itemIndex = 0;
    let itemsSeen = 0;
    const seenFallbackIds = new Map<string, number>();

    while ((itemMatch = itemRegex.exec(xmlText)) !== null) {
      itemsSeen++;
      const itemXml = itemMatch[1];
      const postType = extractCData(itemXml, "wp:post_type") || "post";

      // Skip navigation menu items
      if (WXR_SKIPPED_POST_TYPES.has(postType)) continue;
      itemIndex++;

      const title = decodeHtmlEntities(extractTag(itemXml, "title") || "Untitled");
      const slug = extractCData(itemXml, "wp:post_name") || "";
      const postId = extractCData(itemXml, "wp:post_id") || extractTag(itemXml, "guid");
      // Deterministic fallback identity: a wall-clock timestamp here made every
      // re-import of an id-less export insert duplicates.
      let externalId = postId;
      if (!externalId) {
        const fallbackHash = hashQueryPayload(`${slug}|${title}|${itemIndex}`);
        const seen = seenFallbackIds.get(fallbackHash) ?? 0;
        seenFallbackIds.set(fallbackHash, seen + 1);
        externalId = `wp_${fallbackHash}${seen > 0 ? `_${seen}` : ""}`;
      }

      // ── Base entry fields ──
      const entry: SNCEntry = {
        externalId,
        title,
        slug,
        status: mapWPStatus(extractCData(itemXml, "wp:status")),
        content: extractContentEncoded(itemXml),
        excerpt: extractExcerpt(itemXml),
        createdAt:
          parseWordPressGmtDate(extractTag(itemXml, "wp:post_date_gmt")) ||
          parseWordPressLocalDate(extractTag(itemXml, "wp:post_date"), siteOffsets) ||
          extractTag(itemXml, "pubDate") ||
          nowISODateString(),
        updatedAt:
          parseWordPressGmtDate(extractTag(itemXml, "wp:post_modified_gmt")) ||
          parseWordPressLocalDate(extractTag(itemXml, "wp:post_modified"), siteOffsets) ||
          nowISODateString(),
        authorName:
          authors.get(extractCData(itemXml, "dc:creator") || "") ||
          extractCData(itemXml, "dc:creator") ||
          "",
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: {},
        assetsToMirror: [],
      };

      // ── Hierarchical attributes ──
      const parentId = extractCData(itemXml, "wp:post_parent");
      if (parentId && parentId !== "0") {
        entry.parentExternalId = parentId;
      }
      const menuOrder = extractCData(itemXml, "wp:menu_order");
      if (menuOrder) entry.menuOrder = parseInt(menuOrder) || 0;

      // ── Post format ──
      const postFormat = extractCData(itemXml, "wp:post_format");
      if (postFormat) {
        entry.rawCustomFields._postFormat = postFormat;
      }

      // Content type for wizard filtering (post, page, custom post types)
      entry.rawCustomFields.type = postType;

      // ── Comment status ──
      const commentStatus = extractCData(itemXml, "wp:comment_status");
      if (commentStatus) {
        entry.rawCustomFields._commentStatus = commentStatus;
      }

      // ── GUID ──
      const guid = extractTag(itemXml, "guid");
      if (guid) {
        entry.rawCustomFields._wpGuid = guid;
      }

      // ── Categories ──
      const categories: string[] = [];
      const catItemRegex = /<category[^>]*>([\s\S]*?)<\/category>/g;
      let catItemMatch: RegExpExecArray | null;
      while ((catItemMatch = catItemRegex.exec(itemXml)) !== null) {
        const catXml = catItemMatch[0];
        const domain = extractAttr(catXml, "domain");
        const nicename = extractAttr(catXml, "nicename");
        const catName =
          extractCData(catItemMatch[1], "") ||
          catItemMatch[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim();

        if (domain === "category" || (!domain && catName)) {
          const resolved = categoryMap.get(nicename || catName.toLowerCase()) || catName;
          if (resolved) categories.push(resolved);
        }
      }

      if (categories.length > 0) {
        entry.taxonomies.terms.categories = categories;
        entry.taxonomies.vocabularies.push("categories");
      }

      // ── Tags ──
      const tags: string[] = [];
      const tagItemRegex = /<category[^>]*domain="post_tag"[^>]*>([\s\S]*?)<\/category>/g;
      let tagItemMatch: RegExpExecArray | null;
      while ((tagItemMatch = tagItemRegex.exec(itemXml)) !== null) {
        const tagName =
          extractCData(tagItemMatch[1], "") ||
          tagItemMatch[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim();
        if (tagName) {
          const resolved = tagMap.get(tagName.toLowerCase()) || tagName;
          tags.push(resolved);
        }
      }

      if (tags.length > 0) {
        entry.taxonomies.terms.tags = tags;
        entry.taxonomies.vocabularies.push("tags");
      }

      // ── Comments ──
      const comments = parseWPComments(itemXml);
      if (comments.length > 0) {
        entry.rawCustomFields._comments = comments;
      }

      // ── Custom Fields / Post Meta ──
      const customFields: Record<string, unknown> = {};
      const metaRegex = /<wp:postmeta>([\s\S]*?)<\/wp:postmeta>/g;
      let metaMatch: RegExpExecArray | null;

      while ((metaMatch = metaRegex.exec(itemXml)) !== null) {
        const metaXml = metaMatch[1];
        const metaKey = extractCData(metaXml, "wp:meta_key");
        const metaValue = extractCData(metaXml, "wp:meta_value");

        if (metaKey) {
          // Skip internal WordPress meta
          if (metaKey.startsWith("_wp_") || metaKey === "_edit_lock" || metaKey === "_edit_last") {
            continue;
          }

          // Featured image reference
          if (metaKey === "_thumbnail_id") {
            const attachment = attachmentMap.get(metaValue || "");
            if (attachment) {
              entry.assetsToMirror.push({
                externalUrl: attachment.url,
                originalId: metaValue || "",
                fieldTarget: "featuredImage",
                altText: attachment.alt || attachment.title || "",
              });
            }
            entry.rawCustomFields._thumbnailId = metaValue;
            continue;
          }

          // Store custom field
          if (metaKey.startsWith("_")) {
            // Serialized meta — store as-is
            customFields[metaKey.slice(1)] = tryUnserialize(metaValue || "");
          } else {
            customFields[metaKey] = tryUnserialize(metaValue || "");
          }
        }
      }

      if (Object.keys(customFields).length > 0) {
        entry.rawCustomFields = { ...entry.rawCustomFields, ...customFields };
      }

      if (postType === "product" || postType === "product_variation") {
        entry.ecommerce = buildWooCommerceEcommerce(entry.rawCustomFields);
      }

      // ── Attachments are media sources, never content entries ──
      if (postType === WXR_MEDIA_POST_TYPE) {
        const attUrl = extractCData(itemXml, "wp:attachment_url");
        const attTitle = extractTag(itemXml, "title") || "";
        if (attUrl) {
          attachmentMap.set(entry.externalId, {
            url: attUrl,
            title: attTitle,
            alt: extractExcerpt(itemXml) || attTitle,
          });
        }
        continue;
      }

      // ── Detect content format ──
      if (entry.content && (entry.content.includes("<") || entry.content.includes("&lt;"))) {
        entry.rawCustomFields._contentFormat = "html";
      }

      entries.push(entry);
    }

    // `<item>` markup that never yielded an item block means the payload was cut
    // off mid-item or the document is not a WXR export. Fail instead of importing
    // an empty/partial result.
    if (itemsSeen === 0 && /<item[\s>/]/.test(xmlText)) {
      throw new WXRParseError();
    }

    // ── Second pass: resolve attachment references ──
    // Some WXR files place attachment items AFTER the posts that reference them
    for (const entry of entries) {
      const thumbnailId = entry.rawCustomFields._thumbnailId as string;
      if (thumbnailId && entry.assetsToMirror.length === 0) {
        const attachment = attachmentMap.get(thumbnailId);
        if (attachment) {
          entry.assetsToMirror.push({
            externalUrl: attachment.url,
            originalId: thumbnailId,
            fieldTarget: "featuredImage",
            altText: attachment.alt || attachment.title || "",
          });
        }
      }
    }

    logger.info(
      `[WordPressParser] Parsed ${entries.length} entries, ${authors.size} authors, ${attachmentMap.size} attachments, ${categoryMap.size} categories, ${tagMap.size} tags`,
    );

    return {
      sourcePlatform: "wordpress",
      version: "WXR 1.2",
      transactionToken,
      entries,
    };
  } catch (err) {
    if (err instanceof WXRParseError) throw err;
    logger.error("[WordPressParser] Failed to parse WXR:", err);
    return null;
  }
}

// ============================================================================
// Comment Parser
// ============================================================================

/**
 * WXR stores `wp:post_date_gmt` as `YYYY-MM-DD HH:MM:SS` in UTC.
 * Reading it as a local date shifted imports by the server offset; turn it into
 * an explicit ISO-8601 UTC timestamp instead.
 */
function parseWordPressGmtDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return value;
  // WordPress uses `0000-00-00 00:00:00` for an unset date.
  if (match[1] === "0000" || match[2] === "00" || match[3] === "00") return null;
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
}

/**
 * Minutes the WordPress site clock was ahead of UTC, per calendar month (DST
 * months keep their own offset) plus the most frequent value overall.
 */
interface WpSiteOffsets {
  byMonth: Map<number, number>;
  overall: number | null;
}

const WP_WALL_CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;

/** Wall-clock `YYYY-MM-DD HH:MM:SS` as if it were UTC; null when unset/malformed. */
function wpWallClockAsUtcMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = WP_WALL_CLOCK_RE.exec(raw.trim());
  if (!match) return null;
  if (match[1] === "0000" || match[2] === "00" || match[3] === "00") return null;
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
}

function pickMode(counts: Map<number, number> | undefined): number | null {
  if (!counts) return null;
  let best: number | null = null;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * WordPress stores `wp:post_date` as the site's local wall clock and
 * `wp:post_date_gmt` in UTC, but drafts never get a GMT stamp
 * (`0000-00-00 00:00:00`). Reading the local clock as UTC moved every draft by
 * the site offset (4 h in the reported export). Learn the offset from the items
 * that carry both stamps instead of guessing a timezone.
 */
function deriveWordPressSiteOffsets(xmlText: string): WpSiteOffsets {
  const perMonth = new Map<number, Map<number, number>>();
  const overallCounts = new Map<number, number>();
  const itemRegex = wxrItemRegex();
  let match: RegExpExecArray | null;

  while ((match = itemRegex.exec(xmlText)) !== null) {
    const itemXml = match[1];
    const localMs = wpWallClockAsUtcMs(extractTag(itemXml, "wp:post_date"));
    const gmtMs = wpWallClockAsUtcMs(extractTag(itemXml, "wp:post_date_gmt"));
    if (localMs === null || gmtMs === null) continue;
    const offsetMinutes = Math.round((localMs - gmtMs) / 60000);
    // A real site offset is inside ±14 h; anything else is not a date pair.
    if (Math.abs(offsetMinutes) > 14 * 60) continue;
    const month = new Date(localMs).getUTCMonth();
    const monthCounts = perMonth.get(month) ?? new Map<number, number>();
    monthCounts.set(offsetMinutes, (monthCounts.get(offsetMinutes) ?? 0) + 1);
    perMonth.set(month, monthCounts);
    overallCounts.set(offsetMinutes, (overallCounts.get(offsetMinutes) ?? 0) + 1);
  }

  const byMonth = new Map<number, number>();
  for (const [month, counts] of perMonth) {
    const offset = pickMode(counts);
    if (offset !== null) byMonth.set(month, offset);
  }
  return { byMonth, overall: pickMode(overallCounts) };
}

/**
 * Converts a site-local `wp:post_date` into an ISO-8601 UTC timestamp using the
 * offset learned from the export. Without a paired stamp to learn from, the raw
 * value is kept (nothing to convert with).
 */
function parseWordPressLocalDate(
  raw: string | null | undefined,
  offsets: WpSiteOffsets,
): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;
  const localMs = wpWallClockAsUtcMs(value);
  if (localMs === null) return null;
  const offset = offsets.byMonth.get(new Date(localMs).getUTCMonth()) ?? offsets.overall;
  if (offset === null) return value;
  return new Date(localMs - offset * 60000).toISOString().slice(0, 19) + "Z";
}

function parseWPComments(itemXml: string): Array<{
  id: string;
  author: string;
  email: string;
  url: string;
  ip: string;
  date: string;
  content: string;
  status: string;
  parentId: string;
}> {
  const comments: ReturnType<typeof parseWPComments> = [];
  const commentRegex = /<wp:comment>([\s\S]*?)<\/wp:comment>/g;
  let match: RegExpExecArray | null;

  while ((match = commentRegex.exec(itemXml)) !== null) {
    const cxml = match[1];
    comments.push({
      id: extractCData(cxml, "wp:comment_id") || "",
      author: extractCData(cxml, "wp:comment_author") || "",
      email: extractCData(cxml, "wp:comment_author_email") || "",
      url: extractCData(cxml, "wp:comment_author_url") || "",
      ip: extractCData(cxml, "wp:comment_author_IP") || "",
      date: extractCData(cxml, "wp:comment_date") || "",
      content: extractCData(cxml, "wp:comment_content") || "",
      status: extractCData(cxml, "wp:comment_approved") === "1" ? "approved" : "pending",
      parentId: extractCData(cxml, "wp:comment_parent") || "",
    });
  }

  return comments;
}

// ============================================================================
// XML Helpers
// ============================================================================

function extractTag(xml: string, tag: string): string {
  // Match both <tag>value</tag> and <tag><![CDATA[value]]></tag>
  // slop:suppress security — tag names come from hardcoded parser call sites, not user input
  const regex = new RegExp(
    `<${tag}[^>]*>` + // Opening tag with possible attributes
      `(?:<!\\[CDATA\\[)?` + // Optional CDATA start
      `([\\s\\S]*?)` + // Content (non-greedy)
      `(?:\\]\\]>)?` + // Optional CDATA end
      `<\\/${tag}>`, // Closing tag
    "i",
  );
  const match = regex.exec(xml);
  return match ? match[1].trim() : "";
}

function extractCData(xml: string, tag: string): string {
  // Try CDATA first, then regular
  // slop:suppress security — tag names come from hardcoded parser call sites, not user input
  const cdataRegex = new RegExp(
    `<${tag}[^>]*>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/${tag}>`,
    "i",
  );
  const cdataMatch = cdataRegex.exec(xml);
  if (cdataMatch) return cdataMatch[1].trim();

  return extractTag(xml, tag);
}

function extractAttr(xml: string, attr: string): string {
  // slop:suppress security — attr names come from hardcoded parser call sites
  const regex = new RegExp(`${attr}="([^"]*)"`, "i");
  const match = regex.exec(xml);
  return match ? match[1] : "";
}

function extractContentEncoded(itemXml: string): string {
  return extractCData(itemXml, "content:encoded") || extractCData(itemXml, "encoded[\\d]*") || "";
}

function extractExcerpt(itemXml: string): string {
  return extractCData(itemXml, "excerpt:encoded") || extractCData(itemXml, "description") || "";
}

// ============================================================================
// Data Helpers
// ============================================================================

function mapWPStatus(wpStatus: string): "published" | "draft" | "pending" | "archived" {
  const s = (wpStatus || "draft").toLowerCase();
  switch (s) {
    case "publish":
      return "published";
    case "draft":
      return "draft";
    case "pending":
      return "pending";
    case "future":
      return "pending";
    case "private":
      return "archived";
    case "trash":
      return "archived";
    case "inherit":
      return "published"; // Attachments inherit parent status
    default:
      return "draft";
  }
}

function decodeHtmlEntities(text: string): string {
  if (!text) return "";
  // codeql[js/double-escaping]: intentional — unescape `&amp;` LAST so nested
  // `&amp;lt;` decodes to `&lt;` (single pass), never to `<`.
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function tryUnserialize(value: string): unknown {
  if (!value) return value;

  // PHP serialized array: a:2:{i:0;s:5:"value";i:1;s:6:"value2";}
  if (/^a:\d+:/.test(value)) {
    try {
      return parsePHPArray(value);
    } catch {
      return value;
    }
  }

  // PHP serialized object: O:8:"stdClass":...
  if (/^O:\d+:".*":/.test(value)) {
    return value; // Keep as string — too complex to reliably parse
  }

  // Boolean/int/float serialized
  if (value === "b:1;") return true;
  if (value === "b:0;") return false;
  if (/^i:\d+;$/.test(value)) return parseInt(value.slice(2, -1));
  if (/^d:[\d.]+;$/.test(value)) return parseFloat(value.slice(2, -1));

  return value;
}

function parsePHPArray(serialized: string): unknown[] {
  const result: unknown[] = [];
  let i = 2; // Skip "a:"
  // Find colon after array size
  while (serialized[i] !== ":") i++;
  i++; // Skip colon
  // Parse array size
  let _sizeStr = "";
  while (serialized[i] !== ":") _sizeStr += serialized[i++];
  i++; // Skip colon
  // Skip opening brace
  if (serialized[i] === "{") i++;

  // Parse elements
  let depth = 0;
  let current = "";
  let stringLen = 0;
  let parsingStringLen = false;

  for (; i < serialized.length; i++) {
    const ch = serialized[i];

    if (parsingStringLen) {
      if (ch === ":") {
        parsingStringLen = false;
        stringLen = parseInt(current);
        current = "";
        i++; // Skip opening quote
        let str = "";
        for (let j = 0; j < stringLen; j++) str += serialized[++i];
        result.push(str);
        i++; // Skip closing semicolon after string
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "s" && serialized[i + 1] === ":") {
      parsingStringLen = true;
      current = "";
      i++; // Move to after s:
      continue;
    }

    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth < 0) break;
    }
  }

  return result;
}
