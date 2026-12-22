/**
 * @file src/plugins/smart-importer/index.server.ts
 * @description Universal Content Pipeline (UCP) core.
 *
 * Implements compilers and mappings for:
 * - PHP (WordPress, Joomla, Drupal, Typo3, Craft, Statamic, Magento,
 *   PrestaShop, Grav, ProcessWire)
 * - SaaS Builders (Shopify, Wix, Squarespace, Webflow, HubSpot)
 * - Headless CMS (Strapi, Payload, Directus, Sanity, Contentful, Storyblok, Prismic)
 *
 * ### Features:
 * - platform-specific AST compilation engines
 * - e-commerce variant matrix resolution
 * - marketplace license verification
 * - transactional ingestion with batch processing
 * - rollback ledger with asset cleanup
 * - dead-letter queue for failed entries
 */

import { logger } from "@utils/logger";
import { nowISODateString } from "@utils/date";
import { StatusTypes, type StatusType } from "@content/status";
import { sanitizeHtml } from "@src/utils/sanitize-html.server";
import type { PluginLifecycleHooks } from "../types";
import { generateUUID } from "@utils/native-utils";
import { lazyModule } from "@utils/lazy-module";
import type { Schema } from "@src/content/types";
import { normalizePayloadForSchema } from "./schema-aware";
import { resolveEntryTargetCollection } from "./infer-collection";
import type {
  SNCEnvelope,
  SNCEntry,
  FieldMapping,
  LedgerRecord,
  ProductVariant,
  MigrationProgress,
} from "./types";
import type { WorkflowEnrolFn } from "./import-lifecycle";

const loadEgressGuardModule = /* @__PURE__ */ lazyModule(() => import("@src/utils/egress-guard"));
const loadPerformanceModule = /* @__PURE__ */ lazyModule(() => import("./performance"));
const loadMigratedMediaModule = /* @__PURE__ */ lazyModule(
  () => import("./utils/migrated-media.server"),
);
const loadSlimSnifferModule = /* @__PURE__ */ lazyModule(
  () => import("@src/utils/media/slim-sniffer.server"),
);
const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));
const loadResponseCacheModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/cache/response-cache"),
);
const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);

// ============================================================================
// Migrations
// ============================================================================

export { migrations } from "./migrations/001_ledger_and_dlq";

// ============================================================================
// Lifecycle Hooks
// ============================================================================

export const hooks: PluginLifecycleHooks = {
  /**
   * Draft-by-Default Airgap, opt-in: a migration payload without a preserved
   * source status is forced to draft. Importers that keep the source status
   * mark the payload `_preserveImportStatus`.
   */
  beforeSave: async (_context, _collection, data) => {
    if (data._isMigrationPayload) {
      if (data._preserveImportStatus === true) {
        data.status = importedStatusFor(data.status as SNCEntry["status"]);
      } else {
        data.status = "draft";
        logger.info(
          `[SmartImporter] Enforced Airgap Safety on [${data.title || data._externalId}]. State: DRAFT.`,
        );
      }
      if (data._importerAutoTag) {
        const { autoTagOnSave } = await import("@utils/auto-tag");
        const existingTags = Array.isArray(data.tags)
          ? data.tags.filter((t: unknown): t is string => typeof t === "string")
          : [];
        const enriched = await autoTagOnSave(data, existingTags);
        Object.assign(data, enriched);
      }
    }
    return data;
  },
};

// ============================================================================
// Platform-Specific AST & Structure Compilation Engines
// ============================================================================

/**
 * Contentful RichText AST → HTML
 */
export function compileContentfulRichText(node: any): string {
  if (!node) return "";
  if (node.nodeType === "text") {
    let value = node.value || "";
    if (node.marks?.some((m: any) => m.type === "bold")) value = `<strong>${value}</strong>`;
    if (node.marks?.some((m: any) => m.type === "italic")) value = `<em>${value}</em>`;
    if (node.marks?.some((m: any) => m.type === "underline")) value = `<u>${value}</u>`;
    if (node.marks?.some((m: any) => m.type === "code")) value = `<code>${value}</code>`;
    return value;
  }
  const childHtml = node.content?.map(compileContentfulRichText).join("") || "";
  switch (node.nodeType) {
    case "paragraph":
      return `<p>${childHtml}</p>`;
    case "heading-1":
      return `<h1>${childHtml}</h1>`;
    case "heading-2":
      return `<h2>${childHtml}</h2>`;
    case "heading-3":
      return `<h3>${childHtml}</h3>`;
    case "unordered-list":
      return `<ul>${childHtml}</ul>`;
    case "ordered-list":
      return `<ol>${childHtml}</ol>`;
    case "list-item":
      return `<li>${childHtml}</li>`;
    case "blockquote":
      return `<blockquote>${childHtml}</blockquote>`;
    default:
      return childHtml;
  }
}

/**
 * Sanity Portable Text → HTML
 */
export function compileSanityPortableText(blocks: any[]): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => {
      if (block._type !== "block") {
        if (block._type === "image") {
          return `<figure><img src="${block.asset?._ref || ""}" alt="Sanity Image" /></figure>`;
        }
        return "";
      }
      const childSpans =
        block.children
          ?.map((child: any) => {
            let text = child.text || "";
            if (block.markDefs && child.marks) {
              for (const markKey of child.marks) {
                const def = block.markDefs.find((d: any) => d._key === markKey);
                if (def?._type === "link") {
                  text = `<a href="${def.href}" target="_blank" rel="noopener">${text}</a>`;
                }
              }
            }
            return text;
          })
          .join("") || "";
      switch (block.style) {
        case "h1":
          return `<h1>${childSpans}</h1>`;
        case "h2":
          return `<h2>${childSpans}</h2>`;
        case "h3":
          return `<h3>${childSpans}</h3>`;
        case "blockquote":
          return `<blockquote>${childSpans}</blockquote>`;
        default:
          return `<p>${childSpans}</p>`;
      }
    })
    .join("\n");
}

/**
 * Ghost Lexical → HTML
 */
export function compileGhostLexical(lexicalJsonString: string): string {
  try {
    const raw = JSON.parse(lexicalJsonString);
    const root = raw.root;
    if (!root || !Array.isArray(root.children)) return "";
    return root.children
      .map((child: any) => {
        const text = child.children?.map((t: any) => t.text || "").join("") || "";
        if (child.type === "heading" && child.tag === "h1") return `<h1>${text}</h1>`;
        if (child.type === "heading" && child.tag === "h2") return `<h2>${text}</h2>`;
        if (child.type === "quote") return `<blockquote>${text}</blockquote>`;
        return `<p>${text}</p>`;
      })
      .join("\n");
  } catch {
    return lexicalJsonString;
  }
}

/**
 * TYPO3 tt_content → HTML
 */
export function compileTypo3ContentBlocks(records: any[]): string {
  if (!Array.isArray(records)) return "";
  return records
    .sort((a, b) => (a.sorting || 0) - (b.sorting || 0))
    .map((rec) => {
      const header = rec.header ? `<h2>${rec.header}</h2>` : "";
      const body = rec.bodytext || "";
      return `<div class="typo3-element" id="c${rec.uid}">${header}\n${body}</div>`;
    })
    .join("\n");
}

/**
 * Craft CMS Matrix Fields → HTML
 */
export function compileCraftMatrixFields(blocks: any[]): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => {
      const type = block.type?.handle || block.type || "text";
      if (type === "richText" || type === "text") {
        return `<div class="craft-block-text">${block.fields?.text || block.text || ""}</div>`;
      }
      if (type === "image" || type === "asset") {
        return `<figure class="craft-block-asset"><img src="${block.fields?.image?.url || block.url || ""}" alt="Asset Block" /></figure>`;
      }
      return `<div class="craft-block-custom" data-type="${type}">${JSON.stringify(block.fields || block)}</div>`;
    })
    .join("\n");
}

/**
 * Modular Slices (Storyblok, Prismic, Builder.io) → HTML
 */
export function compileModularSlices(slices: any[]): string {
  if (!Array.isArray(slices)) return "";
  return slices
    .map((slice) => {
      const type = slice.slice_type || slice.component || "unknown";
      if (type === "text" || type === "rich-text") {
        return `<div class="slice-paragraph">${slice.primary?.text || slice.text || ""}</div>`;
      }
      if (type === "hero" || type === "callout") {
        const title = slice.primary?.title || slice.title || "";
        const mediaUrl = slice.primary?.image?.url || slice.image || "";
        return `<section class="slice-hero-banner" style="background-image: url('${mediaUrl}')"><h1>${title}</h1></section>`;
      }
      return `<div class="slice-component-block" data-slice-type="${type}">${JSON.stringify(slice.primary || slice)}</div>`;
    })
    .join("\n");
}

/**
 * E-Commerce Variant Matrix (Shopify, Magento, OpenCart, PrestaShop)
 */
export function processEcommerceVariants(variants: any[]): ProductVariant[] {
  if (!Array.isArray(variants)) return [];
  return variants.map((v) => ({
    id: String(v.id || v.variant_id || generateUUID()),
    sku: String(v.sku || ""),
    title: String(v.title || v.name || "Default Option"),
    price: parseFloat(v.price || "0"),
    inventoryQuantity: parseInt(v.inventory_quantity || v.qty || "0", 10),
    options: Array.isArray(v.options)
      ? v.options
      : [{ name: "Option", value: v.option1 || v.value || "Default" }],
  }));
}

// ============================================================================
// Core Execution & Rollback Services
// ============================================================================

/**
 * Verifies subscription/license keys against marketplace.sveltycms.com
 */
export async function verifyMarketplaceLicense(
  licenseKey: string,
  appId: string,
): Promise<boolean> {
  if (!licenseKey) return false;

  let delay = 1000;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch("https://marketplace.sveltycms.com/api/v1/license/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          licenseKey,
          appId,
          pluginId: "smart-importer",
        }),
      });

      if (response.ok) {
        const result = await response.json();
        return !!result.valid;
      }
    } catch {
      if (attempt === 5) {
        logger.error("[SmartImporter] License verification failed after 5 attempts.");
        return false;
      }
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }
  return false;
}

/**
 * Executable Core: normalizes, downloads assets, resolves relations,
 * and writes records in non-blocking batches.
 */
const BULK_INSERT_THRESHOLD = 10;

/** One entry that could not be written, with the reason the adapter/DLQ saw. */
export interface ImportFailure {
  externalId: string;
  title: string;
  reason: string;
}

export interface IngestionOptions {
  importMedia: boolean;
  overwrite: boolean;
  batchSize?: number;
  /** Use database-native bulk insert when batch is large enough (default: true) */
  useBulk?: boolean;
  /** Forward-reference stub resolution for parent/child relations (default: true) */
  resolveStubs?: boolean;
  /** Optimize downloaded media via sharp (default: true when importMedia is on) */
  optimizeMedia?: boolean;
  /** Scrub PII from entry payloads before insert (Pro feature) */
  scrubPii?: boolean;
  /**
   * Replace an existing row keyed on its import source id instead of appending a
   * duplicate (default: true). Re-importing the same export is a replace, not a
   * second copy — and the existing row keeps its workflow state.
   */
  replaceExisting?: boolean;
  /** Tenant used for workflow enrolment of imported rows. */
  tenantId?: string | null;
  /**
   * Target collection schema used for schema-aware normalization (richtext
   * remapping + required-default backfill). When omitted, resolved once per run
   * from `contentSystem.getCollection`.
   */
  targetSchema?: Schema | null;
  /**
   * Per-content-type destination collections (e.g. `{ post: "post", page: "pages" }`).
   * Entries whose source type appears here are written to that collection instead
   * of the run's primary `targetCollection`.
   */
  contentTypeTargets?: Record<string, string>;
  /**
   * Schema resolution seam (defaults to `contentSystem.getCollection`); tests
   * inject a resolver to avoid wiring up the content store.
   */
  resolveTargetSchema?: (
    collectionId: string,
    tenantId: string | null | undefined,
  ) => Schema | null | undefined | Promise<Schema | null | undefined>;
  /**
   * Collection-cache invalidation seam (defaults to the response-cache service);
   * tests inject a recorder to assert both bulk and single paths invalidate.
   */
  invalidateCollectionCache?: (
    collectionId: string,
    tenantId: string | null | undefined,
  ) => void | Promise<void>;
  /** Enrolment seam (defaults to the workflow service); tests inject a recorder. */
  enrol?: WorkflowEnrolFn;
  /**
   * Write each row with the status its source carried (default: true).
   * Forcing every import to draft left a freshly migrated site with no visible
   * posts. Pass `false` for the old draft-only airgap.
   */
  preserveStatus?: boolean;
}

/** Build parent→child dependency graph from entries in the same import batch */
export function buildEntryDependencyGraph(entries: SNCEntry[]): Record<string, string[]> {
  const ids = new Set(entries.map((e) => e.externalId));
  const graph: Record<string, string[]> = {};

  for (const entry of entries) {
    graph[entry.externalId] = [];
    if (entry.parentExternalId && ids.has(entry.parentExternalId)) {
      graph[entry.externalId].push(entry.parentExternalId);
    }
  }

  return graph;
}

/**
 * Rich-text/HTML targets for an import: the canonical `content` field plus any
 * wizard mapping whose declared type is HTML-bearing. Cached per mapping array
 * so the set is built once per run instead of once per entry.
 */
const htmlTargetsCache = new WeakMap<readonly FieldMapping[], Set<string>>();

function htmlTargetsFor(mappings: readonly FieldMapping[]): Set<string> {
  const cached = htmlTargetsCache.get(mappings);
  if (cached) return cached;
  const htmlTargets = new Set<string>(["content", "body", "html"]);
  for (const mapping of mappings) {
    if (mapping.action === "ignore") continue;
    if (["richtext", "html", "markdown"].includes(mapping.widgetType)) {
      htmlTargets.add(mapping.targetField);
    }
  }
  htmlTargetsCache.set(mappings, htmlTargets);
  return htmlTargets;
}

function sanitizeImportedHtml(
  payload: Record<string, unknown>,
  mappings: FieldMapping[],
): Record<string, unknown> {
  const htmlTargets = htmlTargetsFor(mappings);

  let result: Record<string, unknown> | null = null;
  for (const field of htmlTargets) {
    const value = payload[field];
    if (typeof value !== "string" || !value.includes("<")) continue;
    const cleaned = sanitizeHtml(value);
    if (cleaned === value) continue;
    result ??= { ...payload };
    result[field] = cleaned;
  }
  return result ?? payload;
}

/**
 * Status an imported row is written with.
 *
 * Importers speak the adjective vocabulary (`published` | `draft` | `pending` |
 * `archived`); content rows store `publish` | `draft` | `archive`. Every import
 * used to be flattened to draft, so a migrated site showed no published posts.
 * `pending` (awaiting review in the source) has no row equivalent and stays draft.
 */
export function importedStatusFor(
  status: SNCEntry["status"] | undefined,
  preserveStatus = true,
): StatusType {
  if (!preserveStatus) return StatusTypes.draft;
  switch (status) {
    case "published":
      return StatusTypes.publish;
    case "archived":
      return StatusTypes.archive;
    default:
      return StatusTypes.draft;
  }
}

/**
 * Extract absolute `http(s)` URLs referenced by `<img src="…">` in imported HTML,
 * so migrated bodies can be rewritten to local media URLs after mirroring.
 */
function extractEmbeddedImageUrls(html: string | undefined): string[] {
  if (!html) return [];
  const urls: string[] = [];
  const regex = /<img\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const src = match[2];
    if (/^https?:\/\//i.test(src) && !urls.includes(src)) urls.push(src);
  }
  return urls;
}

/** Rewrite `<img src>` attributes whose URL was successfully mirrored. */
function rewriteEmbeddedImageUrls(html: string, urlMap: Map<string, string>): string {
  if (urlMap.size === 0) return html;
  return html.replace(
    /(<img\b[^>]*\bsrc\s*=\s*)(["'])(.*?)\2/gi,
    (full, prefix: string, quote: string, src: string) => {
      const local = urlMap.get(src);
      return local ? `${prefix}${quote}${local}${quote}` : full;
    },
  );
}

/** Rewrite `<img src>` URLs in every HTML-bearing payload field. */
function rewritePayloadEmbeddedImages(
  payload: Record<string, unknown>,
  mappings: FieldMapping[],
  urlMap: Map<string, string>,
): Record<string, unknown> {
  if (urlMap.size === 0) return payload;
  let result: Record<string, unknown> | null = null;
  for (const field of htmlTargetsFor(mappings)) {
    const value = payload[field];
    if (typeof value !== "string" || !value.includes("<img")) continue;
    const rewritten = rewriteEmbeddedImageUrls(value, urlMap);
    if (rewritten === value) continue;
    result ??= { ...payload };
    result[field] = rewritten;
  }
  return result ?? payload;
}

/**
 * Bump the collection epoch + clear the tenant-scoped collection response cache.
 * The importer writes through raw CRUD, so nothing in the SDK post-write path
 * invalidates the list/GraphQL caches — without this, imported rows stay hidden
 * until the collection-list SWR window expires.
 */
async function invalidateImportedCollectionCache(
  collectionId: string,
  tenantId: string | null | undefined,
): Promise<void> {
  try {
    const [{ responseCache }, { cacheService }] = await Promise.all([
      loadResponseCacheModule(),
      loadCacheServiceModule(),
    ]);
    cacheService.bumpCollectionEpoch(collectionId, tenantId ?? null);
    await responseCache.invalidateCollection(collectionId, tenantId ?? null);
  } catch (err) {
    logger.warn(
      `[SmartImporter] Collection cache invalidation skipped for "${collectionId}": ${String(err)}`,
    );
  }
}

/** Resolve the target collection schema from the content store. */
async function resolveTargetCollectionSchema(
  collectionId: string,
  tenantId: string | null | undefined,
): Promise<Schema | null | undefined> {
  const { contentSystem } = await loadContentModule();
  return contentSystem.getCollection(collectionId, tenantId ?? null);
}

interface PreparedEntryPayload {
  payload: Record<string, unknown>;
  mirroredCount: number;
  failedCount: number;
}

async function prepareEntryPayload(
  dbAdapter: unknown,
  entry: SNCEntry,
  mappings: FieldMapping[],
  platform: string,
  transactionToken: string,
  targetCollection: string,
  options: IngestionOptions,
  mirroredPaths: string[],
  resolveStubs: boolean,
  targetSchema: Schema | null,
): Promise<PreparedEntryPayload> {
  let processedPayload = applyPlatformTransformations(entry, mappings, platform);

  // The importer writes through raw CRUD (no SDK write pipeline), so rich-text
  // values must run through the same allowlist normal API writes use.
  processedPayload = sanitizeImportedHtml(processedPayload, mappings);

  // Reconcile the payload against the target schema: move HTML onto a declared
  // richtext field (`content` → `body`) and backfill required schema defaults.
  processedPayload = normalizePayloadForSchema(processedPayload, targetSchema, mappings);

  if (options.scrubPii) {
    const { scrubPII } = await import("./enterprise");
    const { cleaned } = scrubPII(processedPayload);
    processedPayload = cleaned;
  }

  let mirroredCount = 0;
  let failedCount = 0;
  const tenantId = options.tenantId ?? null;

  if (options.importMedia) {
    // Featured image + parser-declared assets first, so the entry's featured
    // image is never silently taken from an embedded body image.
    if (entry.assetsToMirror.length > 0) {
      const featured = await mirrorAssetsLocally(
        dbAdapter,
        entry.assetsToMirror,
        mirroredPaths,
        tenantId,
        options.optimizeMedia !== false,
      );
      mirroredCount += featured.mirroredCount;
      failedCount += featured.failedCount;
      if (featured.localIds.length > 0) {
        processedPayload.featuredImage = featured.localIds[0];
        const declared = entry.assetsToMirror[0]?.fieldTarget;
        if (declared && declared !== "featuredImage") {
          processedPayload[declared] = featured.localIds[0];
        }
      }
    }

    // Mirror `<img>` URLs embedded in the source HTML and rewrite them to local
    // media URLs so migrated bodies do not hotlink the origin server.
    const embeddedUrls = extractEmbeddedImageUrls(entry.content);
    if (embeddedUrls.length > 0) {
      const embeddedAssets: SNCEntry["assetsToMirror"] = embeddedUrls.map((url) => ({
        externalUrl: url,
        originalId: `embed:${url}`,
        fieldTarget: "content",
        altText: "",
      }));
      const embedded = await mirrorAssetsLocally(
        dbAdapter,
        embeddedAssets,
        mirroredPaths,
        tenantId,
        options.optimizeMedia !== false,
      );
      mirroredCount += embedded.mirroredCount;
      failedCount += embedded.failedCount;
      if (embedded.urlMap.size > 0) {
        processedPayload = rewritePayloadEmbeddedImages(
          processedPayload,
          mappings,
          embedded.urlMap,
        );
      }
    }
  }

  if (entry.ecommerce) {
    processedPayload.ecommerce = {
      sku: entry.ecommerce.sku || "",
      price: entry.ecommerce.price || 0,
      compareAtPrice: entry.ecommerce.compareAtPrice || null,
      inventoryQuantity: entry.ecommerce.inventoryQuantity || 0,
      variants: processEcommerceVariants(entry.ecommerce.variants),
    };
  }

  processedPayload._isMigrationPayload = true;
  processedPayload._externalId = entry.externalId;
  processedPayload._transactionToken = transactionToken;
  // Keep the source status unless the caller asked for the draft airgap.
  const preserveStatus = options.preserveStatus !== false;
  processedPayload.status = importedStatusFor(entry.status, preserveStatus);
  if (preserveStatus) processedPayload._preserveImportStatus = true;

  if (resolveStubs && entry.parentExternalId) {
    const { ensureRelationStub } = await import("./advanced-features");
    const stub = await ensureRelationStub(
      { dbAdapter },
      targetCollection,
      entry.parentExternalId,
      transactionToken,
    );
    processedPayload.parentId = stub.id;
  }

  return { payload: processedPayload, mirroredCount, failedCount };
}

/**
 * Third write site of the importer: one entry, keyed on its import source id.
 *
 * The old implementation had three mutually inconsistent behaviours — stub
 * resolution (overwrote the row, status included), overwrite (overwrote the row
 * wholesale) and the default (plain insert). All three are replaced by
 * `writeImportedEntry`, which updates the existing row in place while keeping
 * its workflow state, or inserts + enrols a new one.
 */
async function persistEntry(
  dbAdapter: unknown,
  targetCollection: string,
  entry: SNCEntry,
  payload: Record<string, unknown>,
  options: IngestionOptions,
): Promise<void> {
  const { writeImportedEntry } = await import("./import-lifecycle");
  await writeImportedEntry(
    dbAdapter as Parameters<typeof writeImportedEntry>[0],
    targetCollection,
    entry,
    payload,
    {
      transactionToken: String(payload._transactionToken ?? ""),
      tenantId: options.tenantId ?? null,
      enrol: options.enrol,
    },
  );
}

/**
 * Translation rows for one imported entry, written through the same lifecycle
 * as content rows (replace on re-import, enrol on create).
 */
async function persistEntryTranslations(
  dbAdapter: unknown,
  targetCollection: string,
  entry: SNCEntry,
  payload: Record<string, unknown>,
  options: IngestionOptions,
): Promise<void> {
  const { extractEntryTranslations, writeImportedTranslations } =
    await import("./import-lifecycle");
  const translations = extractEntryTranslations(entry);
  if (translations.length === 0) return;

  await writeImportedTranslations(
    dbAdapter as Parameters<typeof writeImportedTranslations>[0],
    targetCollection,
    {
      externalId: entry.externalId,
      title: entry.title,
      slug: entry.slug,
      languageCode: entry.languageCode,
    },
    translations,
    {
      transactionToken: String(payload._transactionToken ?? ""),
      tenantId: options.tenantId ?? null,
      enrol: options.enrol,
    },
  );
}

async function pushToDlq(
  dbAdapter: unknown,
  transactionToken: string,
  entry: SNCEntry,
  err: unknown,
): Promise<void> {
  try {
    await (dbAdapter as any).crud.insert("plugin_importer_dlq", {
      transactionToken,
      externalId: entry.externalId,
      rawEntry: JSON.stringify(entry),
      errorTrace: err instanceof Error ? err.message : String(err),
      timestamp: nowISODateString(),
    });
  } catch {
    /* DLQ insert failure is non-fatal */
  }
}

export async function orderEntriesForIngestion(entries: SNCEntry[]): Promise<{
  ordered: SNCEntry[];
  cycles: string[][];
}> {
  const graph = buildEntryDependencyGraph(entries);
  const { resolveCyclicDependencies } = await import("./advanced-features");
  const { orderedCollections, cyclesDetected } = resolveCyclicDependencies(graph);
  const rank = new Map(orderedCollections.map((id, index) => [id, index]));

  const ordered = [...entries].sort(
    (a, b) => (rank.get(a.externalId) ?? 0) - (rank.get(b.externalId) ?? 0),
  );

  return { ordered, cycles: cyclesDetected };
}

export interface UCPIngestionResult {
  success: boolean;
  imported: number;
  failed: number;
  failures: ImportFailure[];
  media?: { mirrored: number; failed: number };
}

export async function executeUCPIngestion(
  dbAdapter: any,
  envelope: SNCEnvelope,
  mappings: FieldMapping[],
  targetCollection: string,
  options: IngestionOptions,
  onProgress?: (progress: MigrationProgress) => void,
): Promise<UCPIngestionResult> {
  const batchSize = options.batchSize || 100;
  const useBulk = options.useBulk !== false;
  const resolveStubs = options.resolveStubs !== false;
  const tenantId = options.tenantId ?? null;

  // Resolve each destination schema once (not per entry) for schema-aware payload
  // reconciliation. Tests inject `options.resolveTargetSchema` / `targetSchema`.
  const resolveSchema = options.resolveTargetSchema ?? resolveTargetCollectionSchema;
  const schemaByCollection = new Map<string, Schema | null>();
  if (options.targetSchema !== undefined) {
    schemaByCollection.set(targetCollection, options.targetSchema);
  }
  const getTargetSchema = async (collectionId: string): Promise<Schema | null> => {
    if (!schemaByCollection.has(collectionId)) {
      schemaByCollection.set(collectionId, (await resolveSchema(collectionId, tenantId)) ?? null);
    }
    return schemaByCollection.get(collectionId) ?? null;
  };
  // Pre-resolve the primary schema once so single-target imports keep one lookup.
  await getTargetSchema(targetCollection);
  const invalidateCache = options.invalidateCollectionCache ?? invalidateImportedCollectionCache;
  const touchedCollections = new Set<string>();

  const { ordered, cycles } = await orderEntriesForIngestion(envelope.entries);
  if (cycles.length > 0) {
    logger.warn(
      `[SmartImporter] ${cycles.length} dependency cycle(s) detected — using best-effort order`,
    );
  }

  const totalEntries = ordered.length;
  let imported = 0;
  let failed = 0;
  let mediaMirrored = 0;
  let mediaFailed = 0;
  const failures: ImportFailure[] = [];
  const recordFailure = (entry: SNCEntry, err: unknown) => {
    failed++;
    failures.push({
      externalId: entry.externalId,
      title: entry.title,
      reason: err instanceof Error ? err.message : String(err),
    });
  };
  const mirroredPaths: string[] = [];

  const emitProgress = (currentItem: string, phase: MigrationProgress["phase"] = "processing") => {
    onProgress?.({
      current: imported + failed,
      total: totalEntries,
      currentItem,
      phase,
    });
  };

  for (let i = 0; i < totalEntries; i += batchSize) {
    const chunk = ordered.slice(i, i + batchSize);
    const prepared: Array<{
      entry: SNCEntry;
      collection: string;
      payload: Record<string, unknown>;
    }> = [];

    for (const entry of chunk) {
      try {
        const entryCollection = resolveEntryTargetCollection(
          entry,
          targetCollection,
          options.contentTypeTargets,
        );
        const entrySchema = await getTargetSchema(entryCollection);
        const preparedPayload = await prepareEntryPayload(
          dbAdapter,
          entry,
          mappings,
          envelope.sourcePlatform,
          envelope.transactionToken,
          entryCollection,
          options,
          mirroredPaths,
          resolveStubs,
          entrySchema,
        );
        mediaMirrored += preparedPayload.mirroredCount;
        mediaFailed += preparedPayload.failedCount;
        prepared.push({
          entry,
          collection: entryCollection,
          payload: preparedPayload.payload,
        });
      } catch (err) {
        recordFailure(entry, err);
        await pushToDlq(dbAdapter, envelope.transactionToken, entry, err);
        emitProgress(entry.title);
      }
    }

    // Bulk insert appends, which is only correct when the caller explicitly asked
    // for an append-only run and every row in the batch shares one destination
    // collection. The default is a replace keyed on `_externalId`, which needs
    // one lookup per entry — that is the price of not duplicating.
    const bulkCollection = prepared[0]?.collection;
    const sameCollection =
      bulkCollection !== undefined && prepared.every((p) => p.collection === bulkCollection);
    const canBulk =
      useBulk &&
      !options.overwrite &&
      options.replaceExisting === false &&
      prepared.length >= BULK_INSERT_THRESHOLD &&
      sameCollection &&
      prepared.every(({ entry }) => !entry.parentExternalId);

    if (canBulk) {
      const { bulkInsert } = await loadPerformanceModule();
      const payloads = prepared.map((p) => p.payload);
      const { count } = await bulkInsert(dbAdapter, bulkCollection!, payloads, {});
      imported += count;
      touchedCollections.add(bulkCollection!);
      const bulkFailed = payloads.length - count;
      failed += bulkFailed;

      if (bulkFailed > 0) {
        for (const item of prepared.slice(count)) {
          failures.push({
            externalId: item.entry.externalId,
            title: item.entry.title,
            reason: "Bulk insert skipped or failed",
          });
          await pushToDlq(
            dbAdapter,
            envelope.transactionToken,
            item.entry,
            new Error("Bulk insert skipped or failed"),
          );
        }
      }

      emitProgress(prepared.at(-1)?.entry.title ?? "Batch complete");
    } else {
      for (const { entry, collection, payload } of prepared) {
        try {
          await persistEntry(dbAdapter, collection, entry, payload, options);
          // Translation rows are ordinary creates for lifecycle purposes: they
          // replace on re-import and are enrolled in the workflow.
          await persistEntryTranslations(dbAdapter, collection, entry, payload, options);
          touchedCollections.add(collection);
          imported++;
        } catch (err) {
          recordFailure(entry, err);
          await pushToDlq(dbAdapter, envelope.transactionToken, entry, err);
        }
        emitProgress(entry.title);
      }
    }

    // Raw CRUD writes bypass the SDK post-write invalidation — bump the epoch
    // and clear the tenant-scoped collection cache so imported rows show up
    // immediately instead of after the list SWR window (~1 min).
    for (const collectionId of touchedCollections.size > 0
      ? touchedCollections
      : new Set([targetCollection])) {
      await invalidateCache(collectionId, tenantId);
    }

    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const ledgerCollections =
    touchedCollections.size > 0 ? [...touchedCollections] : [targetCollection];

  // Create ledger record
  try {
    await dbAdapter.crud.insert("plugin_importer_ledger", {
      transactionToken: envelope.transactionToken,
      sourcePlatform: envelope.sourcePlatform,
      targetCollection,
      targetCollections: ledgerCollections,
      timestamp: nowISODateString(),
      importedCount: imported,
      mirroredAssetPaths: mirroredPaths,
    });
  } catch (err) {
    logger.error("[SmartImporter] Failed to write ledger record:", err);
  }

  // Successful import: invalidate once more so the final batch's rows are visible
  // even when the loop above was empty or a background enqueue took over.
  for (const collectionId of ledgerCollections) {
    await invalidateCache(collectionId, tenantId);
  }

  if (onProgress) {
    onProgress({
      current: imported + failed,
      total: totalEntries,
      currentItem: "Complete",
      phase: "completed",
    });
  }

  return {
    success: true,
    imported,
    failed,
    failures,
    media: { mirrored: mediaMirrored, failed: mediaFailed },
  };
}

/**
 * Rollback a transactional import: purge draft records + mirrored assets.
 */
export async function rollbackTransaction(
  dbAdapter: any,
  transactionToken: string,
): Promise<boolean> {
  const ledgerResult = await dbAdapter.crud.findOne("plugin_importer_ledger", {
    transactionToken,
  });
  const ledger: LedgerRecord | null = ledgerResult.success ? ledgerResult.data : null;

  if (!ledger) {
    logger.warn(`[SmartImporter] Transaction [${transactionToken}] not found for rollback.`);
    return false;
  }

  // 1. Purge draft documents across every destination collection (multi-type imports).
  const collections =
    Array.isArray(ledger.targetCollections) && ledger.targetCollections.length > 0
      ? [...new Set(ledger.targetCollections)]
      : [ledger.targetCollection];
  for (const collectionId of collections) {
    if (!collectionId) continue;
    await dbAdapter.crud.deleteMany(collectionId, {
      _transactionToken: transactionToken,
    });
  }

  // 2. Remove mirrored assets (best-effort via media adapter delete)
  for (const path of ledger.mirroredAssetPaths) {
    try {
      await dbAdapter.crud.deleteMany("media", { absolutePath: path } as any);
    } catch (err) {
      logger.error(`[SmartImporter] Failed to prune media asset: ${path}`, err);
    }
  }

  // 3. Clear DLQ entries
  await dbAdapter.crud.deleteMany("plugin_importer_dlq", { transactionToken });

  // 4. Remove ledger record
  await dbAdapter.crud.deleteOne("plugin_importer_ledger", { _id: ledger._id });

  logger.info(`[SmartImporter] Transaction [${transactionToken}] rolled back successfully.`);
  return true;
}

// ============================================================================
// Wizard → Pipeline Mapping Bridge
// ============================================================================

/** Field mapping row from the migration wizard UI */
export interface WizardMappingRow {
  source: string;
  target: string;
  confidence: number;
  type: string;
  action?: string;
}

/** Converts wizard mapping rows into pipeline FieldMapping descriptors */
export function wizardMappingsToFieldMappings(rows: WizardMappingRow[]): FieldMapping[] {
  return rows.map((m) => ({
    sourceField: m.source,
    targetField: m.target,
    widgetType: m.type,
    confidence: m.confidence >= 80 ? "high" : m.confidence >= 50 ? "medium" : "low",
    action: m.action === "ignore" ? "ignore" : "map",
  }));
}

const KNOWN_SOURCE_ALIASES: Record<string, (entry: SNCEntry) => unknown> = {
  post_title: (e) => e.title,
  title: (e) => e.title,
  "content:encoded": (e) => e.content,
  content: (e) => e.content,
  "excerpt:encoded": (e) => e.excerpt,
  excerpt: (e) => e.excerpt,
  "wp:post_name": (e) => e.slug,
  slug: (e) => e.slug,
  "wp:status": (e) => e.status,
  status: (e) => e.status,
  "wp:post_date": (e) => e.createdAt,
  createdAt: (e) => e.createdAt,
  "wp:post_modified": (e) => e.updatedAt,
  updatedAt: (e) => e.updatedAt,
  "dc:creator": (e) => e.authorName,
  author: (e) => e.authorName,
  "wp:post_parent": (e) => e.parentExternalId,
  parentId: (e) => e.parentExternalId,
  "wp:menu_order": (e) => e.menuOrder,
  order: (e) => e.menuOrder,
};

/**
 * Source taxonomy names the parsers/wizard emit → the vocabulary key stored in
 * `entry.taxonomies.terms`. WordPress exports `category`/`post_tag` as mapping
 * sources but the parser stores them under `categories`/`tags`.
 */
const TAXONOMY_SOURCE_TARGETS: Record<string, string> = {
  cat: "categories",
  category: "categories",
  categories: "categories",
  field_categories: "categories",
  field_category: "categories",
  post_category: "categories",
  product_cat: "categories",
  field_tag: "tags",
  field_tags: "tags",
  post_tag: "tags",
  product_tag: "tags",
  tag: "tags",
  tags: "tags",
};

/**
 * Resolves mapped taxonomy terms. Returns `undefined` when the entry carries no
 * terms (or an empty list) so a mapping never overwrites a target with nothing.
 */
function resolveMappingTaxonomyTerms(entry: SNCEntry, sourceField: string): string[] | undefined {
  const terms = entry.taxonomies?.terms;
  if (!terms) return undefined;
  const key = TAXONOMY_SOURCE_TARGETS[sourceField.toLowerCase()] ?? sourceField;
  const value = terms[key];
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const strings = value.filter(
    (term): term is string => typeof term === "string" && term.length > 0,
  );
  return strings.length > 0 ? strings : undefined;
}

function resolveMappingSourceValue(entry: SNCEntry, sourceField: string): unknown {
  const resolver = KNOWN_SOURCE_ALIASES[sourceField];
  if (resolver) return resolver(entry);
  const taxonomyTerms = resolveMappingTaxonomyTerms(entry, sourceField);
  if (taxonomyTerms) return taxonomyTerms;
  return entry.rawCustomFields[sourceField];
}

// ============================================================================
// Internal Routing & Sanitization Filters
// ============================================================================

function applyPlatformTransformations(
  entry: SNCEntry,
  mappings: FieldMapping[],
  platform: string,
): Record<string, any> {
  const output: Record<string, any> = {
    title: entry.title,
    slug: entry.slug,
    createdAt: entry.createdAt || nowISODateString(),
    updatedAt: entry.updatedAt || nowISODateString(),
  };

  let compiledContent = entry.content || "";
  const rawFields = entry.rawCustomFields;

  // Dynamic AST routing
  if (platform === "contentful" && rawFields._astContent) {
    compiledContent = compileContentfulRichText(rawFields._astContent);
  } else if (platform === "sanity" && Array.isArray(rawFields._portableText)) {
    compiledContent = compileSanityPortableText(rawFields._portableText as any[]);
  } else if (platform === "ghost" && rawFields._lexicalData) {
    compiledContent = compileGhostLexical(rawFields._lexicalData as string);
  } else if (platform === "typo3" && Array.isArray(rawFields._ttContent)) {
    compiledContent = compileTypo3ContentBlocks(rawFields._ttContent as any[]);
  } else if (platform === "craft" && Array.isArray(rawFields._matrixFields)) {
    compiledContent = compileCraftMatrixFields(rawFields._matrixFields as any[]);
  } else if (
    ["storyblok", "prismic", "builder"].includes(platform) &&
    Array.isArray(rawFields._slices)
  ) {
    compiledContent = compileModularSlices(rawFields._slices as any[]);
  }

  output.content = compiledContent;

  // Apply field mappings (wizard aliases + raw custom fields)
  for (const map of mappings) {
    if (map.action === "ignore") continue;
    const value = resolveMappingSourceValue(entry, map.sourceField);
    if (value !== undefined) {
      output[map.targetField] = value;
    }
  }

  return output;
}

interface MirroredAssetsResult {
  localIds: string[];
  /** externalUrl → local public media URL, for `<img>` rewriting. */
  urlMap: Map<string, string>;
  mirroredCount: number;
  failedCount: number;
}

async function mirrorAssetsLocally(
  dbAdapter: unknown,
  assets: SNCEntry["assetsToMirror"],
  mirroredPaths: string[],
  tenantId: string | null | undefined,
  _optimize = true,
): Promise<MirroredAssetsResult> {
  const localIds: string[] = [];
  const urlMap = new Map<string, string>();
  let mirroredCount = 0;
  let failedCount = 0;
  const [{ validateEgressUrl, safeFetch }, { persistMigratedAsset }, { resolveRemoteAssetMime }] =
    await Promise.all([
      loadEgressGuardModule(),
      loadMigratedMediaModule(),
      loadSlimSnifferModule(),
    ]);

  for (const asset of assets) {
    try {
      // 🛡️ MUST await: validateEgressUrl performs async DNS/IP/redirect checks —
      // without await the fetch below races the guard (SSRF window). Delivery
      // itself goes through safeFetch (re-validates every redirect hop).
      await validateEgressUrl(asset.externalUrl, {
        allowHttp: process.env.NODE_ENV === "development",
      });

      const resp = await safeFetch(asset.externalUrl, {
        allowHttp: process.env.NODE_ENV === "development",
        timeoutMs: 30_000,
        maxSizeBytes: 100 * 1024 * 1024,
      });
      if (!resp.success || !resp.bodyBytes) {
        throw new Error(
          `Asset download failed: ${asset.externalUrl} (${resp.error || resp.status})`,
        );
      }

      const arrayBuffer = resp.bodyBytes;
      const filename =
        asset.externalUrl.split("/").pop()?.split("?")[0] || `migrated_${asset.originalId}.png`;
      const buffer = Buffer.from(arrayBuffer);
      // Enforces MIME sniff + `isAllowedUploadMime` (throws on scriptable / SVG).
      const mimeType = resolveRemoteAssetMime({
        filename,
        declaredMime: resp.headers?.["content-type"] ?? null,
        buffer,
      });

      const media = await persistMigratedAsset(dbAdapter, {
        buffer,
        filename,
        mimeType,
        altText: asset.altText,
        userId: "migration",
        tenantId,
      });

      if (media) {
        localIds.push(media.id);
        urlMap.set(asset.externalUrl, media.url);
        mirroredPaths.push(media.url);
        mirroredCount++;
      } else {
        failedCount++;
      }
    } catch (err) {
      failedCount++;
      logger.error(`[SmartImporter] Media download failed for [${asset.externalUrl}]`, err);
    }
  }
  return { localIds, urlMap, mirroredCount, failedCount };
}

// ============================================================================
// Platform-Specific Format Parsers (Raw File → SNC Envelope)
// ============================================================================

/**
 * Contentful Space Export JSON → SNC Envelope
 * Parses Contentful's contentful-export JSON format with entries, assets, and locales.
 */
export function parseContentfulExport(
  jsonText: string,
  transactionToken: string,
): SNCEnvelope | null {
  try {
    const raw = JSON.parse(jsonText);
    const entries: SNCEntry[] = [];

    // Contentful export has .entries array with sys + fields
    const rawEntries = raw.entries || [];
    for (const item of rawEntries) {
      const sys = item.sys || {};
      const fields = item.fields || {};

      entries.push({
        externalId: String(sys.id || ""),
        title: String(
          fields.title?.["en-US"] ||
            fields.title ||
            Object.values(fields.title || {})[0] ||
            "Untitled",
        ),
        slug: String(fields.slug?.["en-US"] || fields.slug || ""),
        status: sys.publishedAt ? "published" : "draft",
        content: "", // Rich text handled by AST compiler
        createdAt: sys.createdAt || nowISODateString(),
        updatedAt: sys.updatedAt || nowISODateString(),
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: {
          ...fields,
          _astContent: fields.body?.["en-US"] || fields.richText?.["en-US"],
        },
        assetsToMirror: extractContentfulAssets(fields),
      });
    }

    return {
      sourcePlatform: "contentful",
      version: raw.version || "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

/**
 * Sanity NDJSON Export → SNC Envelope
 * Sanity exports as newline-delimited JSON with _id, _type, and field data.
 */
export function parseSanityExport(
  ndjsonText: string,
  transactionToken: string,
): SNCEnvelope | null {
  try {
    const lines = ndjsonText.trim().split("\n");
    const entries: SNCEntry[] = [];

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const doc = JSON.parse(line);
        if (!doc._id || doc._type === "system.metadata") continue;

        entries.push({
          externalId: String(doc._id),
          title: String(doc.title || doc.name || doc._id),
          slug: String(doc.slug?.current || doc.slug || ""),
          status: doc._id?.startsWith("drafts.") ? "draft" : "published",
          content: "",
          createdAt: doc._createdAt || nowISODateString(),
          updatedAt: doc._updatedAt || nowISODateString(),
          taxonomies: { vocabularies: [], terms: {} },
          rawCustomFields: { ...doc, _portableText: doc.body || doc.content },
          assetsToMirror: extractSanityAssets(doc),
        });
      } catch {
        // Skip malformed lines
      }
    }

    return {
      sourcePlatform: "sanity",
      version: "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

/**
 * Ghost JSON Export → SNC Envelope
 * Ghost exports as JSON with db[0].data.posts array.
 */
export function parseGhostExport(jsonText: string, transactionToken: string): SNCEnvelope | null {
  try {
    const raw = JSON.parse(jsonText);
    const posts = raw.db?.[0]?.data?.posts || raw.posts || [];
    const entries: SNCEntry[] = [];

    for (const post of posts) {
      entries.push({
        externalId: String(post.id || post.uuid || ""),
        title: String(post.title || "Untitled"),
        slug: String(post.slug || ""),
        status: post.status === "published" ? "published" : "draft",
        content: "",
        excerpt: String(post.custom_excerpt || post.excerpt || ""),
        createdAt: post.created_at || nowISODateString(),
        updatedAt: post.updated_at || nowISODateString(),
        authorName: String(post.author || ""),
        taxonomies: {
          vocabularies: ["tags"],
          terms: {
            tags: Array.isArray(post.tags) ? post.tags.map((t: any) => String(t.name || t)) : [],
          },
        },
        rawCustomFields: {
          ...post,
          _lexicalData: post.mobiledoc || post.lexical,
        },
        assetsToMirror: post.feature_image
          ? [
              {
                externalUrl: post.feature_image,
                originalId: String(post.id),
                fieldTarget: "featuredImage",
                altText: post.feature_image_alt || "",
              },
            ]
          : [],
      });
    }

    return {
      sourcePlatform: "ghost",
      version: raw.version || "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

/**
 * Webflow CMS Collections CSV → SNC Envelope
 * Parses CSV exports with "Item" columns and multi-reference fields.
 */
export function parseWebflowExport(csvText: string, transactionToken: string): SNCEnvelope | null {
  try {
    const lines = csvText.trim().split("\n");
    if (lines.length < 2) return null;

    const headers = parseCSVLine(lines[0]);
    const entries: SNCEntry[] = [];

    for (let i = 1; i < lines.length; i++) {
      const values = parseCSVLine(lines[i]);
      if (values.length === 0) continue;

      const entry: any = {
        externalId: values[headers.indexOf("_id")] || values[0] || `wf_${i}`,
        title: values[headers.indexOf("Name")] || values[headers.indexOf("name")] || "Untitled",
        slug: values[headers.indexOf("Slug")] || values[headers.indexOf("slug")] || "",
        status:
          values[headers.indexOf("_archived")] === "true"
            ? "archived"
            : values[headers.indexOf("_draft")] === "true"
              ? "draft"
              : "published",
        content: "",
        createdAt: values[headers.indexOf("Created On")] || nowISODateString(),
        updatedAt: values[headers.indexOf("Updated On")] || nowISODateString(),
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: {} as Record<string, unknown>,
        assetsToMirror: [] as any[],
      };

      // Map all columns to rawCustomFields
      for (let j = 0; j < headers.length; j++) {
        entry.rawCustomFields[headers[j]] = values[j] || "";
        // Detect image columns
        if (headers[j].toLowerCase().includes("image") && values[j]?.startsWith("http")) {
          entry.assetsToMirror.push({
            externalUrl: values[j],
            originalId: `${entry.externalId}_${headers[j]}`,
            fieldTarget: headers[j],
          });
        }
      }

      entries.push(entry);
    }

    return {
      sourcePlatform: "webflow",
      version: "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

/**
 * Shopify Products JSON/CSV → SNC Envelope
 * Parses product data with variants, prices, and inventory.
 */
export function parseShopifyExport(jsonText: string, transactionToken: string): SNCEnvelope | null {
  try {
    const raw = JSON.parse(jsonText);
    const products = raw.products || (Array.isArray(raw) ? raw : []);
    const entries: SNCEntry[] = [];

    for (const product of products) {
      const variants = Array.isArray(product.variants) ? product.variants : [];
      const firstVariant = variants[0] || {};

      entries.push({
        externalId: String(product.id || ""),
        title: String(product.title || "Untitled Product"),
        slug: String(product.handle || ""),
        status: product.status === "active" ? "published" : "draft",
        content: String(product.body_html || product.description || ""),
        createdAt: product.created_at || nowISODateString(),
        updatedAt: product.updated_at || nowISODateString(),
        taxonomies: {
          vocabularies: ["product_type", "tags", "vendor"],
          terms: {
            product_type: [String(product.product_type || "")],
            tags:
              typeof product.tags === "string"
                ? product.tags.split(",").map((t: string) => t.trim())
                : [],
            vendor: [String(product.vendor || "")],
          },
        },
        rawCustomFields: product,
        ecommerce: {
          sku: String(firstVariant.sku || ""),
          price: parseFloat(firstVariant.price || "0"),
          compareAtPrice: firstVariant.compare_at_price
            ? parseFloat(firstVariant.compare_at_price)
            : undefined,
          inventoryQuantity: variants.reduce(
            (sum: number, v: any) => sum + (parseInt(v.inventory_quantity) || 0),
            0,
          ),
          variants: processEcommerceVariants(
            variants.map((v: any) => ({
              id: v.id,
              sku: v.sku,
              title: v.title,
              price: parseFloat(v.price || "0"),
              inventory_quantity: parseInt(v.inventory_quantity || "0"),
              options: [
                { name: "Size", value: v.option1 || "" },
                { name: "Color", value: v.option2 || "" },
                { name: "Material", value: v.option3 || "" },
              ].filter((o: any) => o.value),
            })),
          ),
        },
        assetsToMirror: product.image?.src
          ? [
              {
                externalUrl: product.image.src,
                originalId: String(product.id),
                fieldTarget: "featuredImage",
                altText: product.image.alt || "",
              },
            ]
          : [],
      });
    }

    return {
      sourcePlatform: "shopify",
      version: "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

/**
 * Storyblok Stories JSON → SNC Envelope
 */
export function parseStoryblokExport(
  jsonText: string,
  transactionToken: string,
): SNCEnvelope | null {
  try {
    const raw = JSON.parse(jsonText);
    const stories = raw.stories || (Array.isArray(raw) ? raw : []);
    const entries: SNCEntry[] = [];

    for (const story of stories) {
      const content = story.content || {};
      entries.push({
        externalId: String(story.uuid || story.id || ""),
        title: String(story.name || "Untitled"),
        slug: String(story.full_slug || story.slug || ""),
        status: story.published ? "published" : "draft",
        content: "",
        createdAt: story.created_at || nowISODateString(),
        updatedAt: story.published_at || story.updated_at || nowISODateString(),
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: { ...content, _slices: content.body || [] },
        assetsToMirror: extractStoryblokAssets(content),
      });
    }

    return {
      sourcePlatform: "storyblok",
      version: "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

/**
 * Prismic Documents JSON → SNC Envelope
 */
export function parsePrismicExport(jsonText: string, transactionToken: string): SNCEnvelope | null {
  try {
    const raw = JSON.parse(jsonText);
    const docs = raw.results || raw.documents || (Array.isArray(raw) ? raw : []);
    const entries: SNCEntry[] = [];

    for (const doc of docs) {
      const data = doc.data || {};
      entries.push({
        externalId: String(doc.id || doc.uid || ""),
        title: String(
          (data.title && (typeof data.title === "object" ? data.title[0]?.text : data.title)) ||
            doc.uid ||
            "Untitled",
        ),
        slug: String(doc.uid || doc.slugs?.[0] || ""),
        status: doc.first_publication_date ? "published" : "draft",
        content: "",
        createdAt: doc.first_publication_date || nowISODateString(),
        updatedAt: doc.last_publication_date || nowISODateString(),
        languageCode: String(doc.lang || ""),
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: { ...data, _slices: data.body || data.slices || [] },
        assetsToMirror: extractPrismicAssets(data),
      });
    }

    return {
      sourcePlatform: "prismic",
      version: "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

/**
 * Generic JSON parser for Directus, Strapi, Payload, DatoCMS, and custom formats.
 * Uses heuristic field detection to build SNC entries from any JSON structure.
 */
export function parseGenericJSON(
  jsonText: string,
  platform: SNCEnvelope["sourcePlatform"],
  transactionToken: string,
): SNCEnvelope | null {
  try {
    const raw = JSON.parse(jsonText);
    const items: any[] =
      raw.data ||
      raw.entries ||
      raw.items ||
      raw.docs ||
      raw.rows ||
      (Array.isArray(raw) ? raw : [raw]);

    const entries: SNCEntry[] = items.map((item: any, idx: number) => {
      const attrs = item.attributes || item.fields || item.properties || item;

      return {
        externalId: String(item.id || item._id || item.uuid || item.slug || `entry_${idx}`),
        title: String(
          attrs.title || attrs.name || attrs.label || item.title || item.name || `Entry ${idx + 1}`,
        ),
        slug: String(attrs.slug || item.slug || item.handle || ""),
        status: mapStatus(attrs.status || item.status || "draft"),
        content: String(attrs.content || attrs.body || attrs.text || attrs.description || ""),
        excerpt: String(attrs.excerpt || attrs.summary || attrs.description || ""),
        createdAt:
          attrs.createdAt ||
          attrs.created_at ||
          attrs.publishedAt ||
          item.date_created ||
          nowISODateString(),
        updatedAt: attrs.updatedAt || attrs.updated_at || item.date_updated || nowISODateString(),
        authorName: String(attrs.author || item.author || attrs.createdBy || ""),
        languageCode: String(attrs.lang || item.lang || attrs.locale || ""),
        taxonomies: { vocabularies: [], terms: {} },
        rawCustomFields: { ...item, ...attrs },
        assetsToMirror: extractAssetsHeuristically(attrs),
      };
    });

    return {
      sourcePlatform: platform,
      version: "1.0",
      transactionToken,
      entries,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Unified Parser Dispatcher
// ============================================================================

/**
 * Master parser: delegates to parsers/index.ts for full platform coverage
 * (WordPress, Drupal, 36+ CMS platforms, universal formats).
 */
export async function parseFileToSNC(
  rawText: string,
  platform: SNCEnvelope["sourcePlatform"] | string,
  transactionToken: string,
): Promise<SNCEnvelope | null> {
  const { parseFileToSNC: dispatchParse } = await import("./parsers/index");
  return dispatchParse(rawText, platform, transactionToken);
}

// ============================================================================
// Asset Extraction Helpers
// ============================================================================

function extractContentfulAssets(fields: Record<string, any>): SNCEntry["assetsToMirror"] {
  const assets: SNCEntry["assetsToMirror"] = [];
  for (const [key, value] of Object.entries(fields)) {
    const localized = value?.["en-US"] || value;
    if (localized?.sys?.type === "Asset" && localized?.fields?.file?.url) {
      const url = localized.fields.file.url.startsWith("//")
        ? `https:${localized.fields.file.url}`
        : localized.fields.file.url;
      assets.push({
        externalUrl: url,
        originalId: String(localized.sys.id),
        fieldTarget: key,
        altText: localized.fields.title?.["en-US"] || "",
      });
    }
  }
  return assets;
}

function extractSanityAssets(doc: Record<string, any>): SNCEntry["assetsToMirror"] {
  const assets: SNCEntry["assetsToMirror"] = [];
  // Sanity image references: { _type: 'image', asset: { _ref: 'image-...' } }
  for (const [key, value] of Object.entries(doc)) {
    if (value?._type === "image" && value?.asset?._ref) {
      assets.push({
        externalUrl: `https://cdn.sanity.io/images/${value.asset._ref}`,
        originalId: value.asset._ref,
        fieldTarget: key,
        altText: value.alt || "",
      });
    }
  }
  return assets;
}

function extractStoryblokAssets(content: Record<string, any>): SNCEntry["assetsToMirror"] {
  const assets: SNCEntry["assetsToMirror"] = [];
  if (content.image?.filename) {
    assets.push({
      externalUrl: content.image.filename,
      originalId: String(content.image.id || ""),
      fieldTarget: "image",
      altText: content.image.alt || "",
    });
  }
  return assets;
}

function extractPrismicAssets(data: Record<string, any>): SNCEntry["assetsToMirror"] {
  const assets: SNCEntry["assetsToMirror"] = [];
  for (const [key, value] of Object.entries(data)) {
    if (
      value?.url &&
      (key.includes("image") || key.includes("thumbnail") || key.includes("avatar"))
    ) {
      assets.push({
        externalUrl: value.url,
        originalId: key,
        fieldTarget: key,
        altText: value.alt || "",
      });
    }
  }
  return assets;
}

function extractAssetsHeuristically(attrs: Record<string, any>): SNCEntry["assetsToMirror"] {
  const assets: SNCEntry["assetsToMirror"] = [];
  const imageUrlKeys = [
    "image",
    "thumbnail",
    "cover",
    "featuredImage",
    "avatar",
    "logo",
    "photo",
    "banner",
    "picture",
  ];
  for (const key of imageUrlKeys) {
    const val = attrs[key];
    if (typeof val === "string" && (val.startsWith("http://") || val.startsWith("https://"))) {
      assets.push({ externalUrl: val, originalId: key, fieldTarget: key });
    } else if (val?.url && typeof val.url === "string") {
      assets.push({
        externalUrl: val.url,
        originalId: key,
        fieldTarget: key,
        altText: val.alt || "",
      });
    }
  }
  return assets;
}

function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of line) {
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function mapStatus(status: string | undefined): "published" | "draft" | "pending" | "archived" {
  if (!status) return "draft";
  const s = status.toLowerCase();
  if (s === "published" || s === "publish" || s === "active" || s === "1" || s === "true")
    return "published";
  if (s === "pending") return "pending";
  if (s === "archived" || s === "deleted" || s === "trash" || s === "trashed") return "archived";
  return "draft";
}
