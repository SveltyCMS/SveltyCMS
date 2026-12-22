/**
 * @file src/plugins/smart-importer/migration-page.server.ts
 * @description Server handlers for the Smart Importer migration wizard (plugin page).
 *
 * Freemium model:
 * - Free tier: WordPress, Drupal, Strapi, Directus, SveltyCMS (5 formats)
 * - Pro tier: Contentful, Sanity, Ghost, Shopify, Webflow, Storyblok,
 *   Prismic + 25 more platforms + AI enrichments + rollback + DLQ
 *
 * License verification: calls marketplace.sveltycms.com/api/v1/license/verify
 * before executing premium features. Degrades gracefully when offline.
 */

import { fail, type RequestEvent } from "@sveltejs/kit";
import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import { nowISODateString } from "@utils/date";
import { hasCollectionBuilderPermission } from "@src/databases/auth/permissions";
import {
  PRO_PLATFORMS,
  MigrationLicenseError,
  MigrationDeltaError,
  MigrationPiiError,
  getMigrationLicenseTier,
  prepareMigrationEnvelope,
  runMigrationImport,
} from "@plugins/smart-importer/import-runner";
import { getKnownMappingsForFormat } from "@plugins/smart-importer/known-mappings";
import { detectCsv } from "@plugins/smart-importer/csv-detect";
import { detectJsonFormat } from "@plugins/smart-importer/json-detect";
import { detectWordPressContentTypes } from "@plugins/smart-importer/parsers/wordpress";
import {
  inferTargetCollectionFromMigration,
  inferTargetCollectionsForContentTypes,
  normalizeContentTypeTargets,
  resolveTargetCollection,
  type ExistingCollectionRef,
} from "@plugins/smart-importer/infer-collection";
import { lazyModule } from "@utils/lazy-module";

const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));

// Lazy-loaded plugin modules
let _ucpEngine: typeof import("@plugins/smart-importer/index.server") | null = null;
let _aiTransforms: typeof import("@plugins/smart-importer/ai-transforms") | null = null;

async function getUCPEngine() {
  if (!_ucpEngine) _ucpEngine = await import("@plugins/smart-importer/index.server");
  return _ucpEngine;
}

async function getAITransforms() {
  if (!_aiTransforms) _aiTransforms = await import("@plugins/smart-importer/ai-transforms");
  return _aiTransforms;
}

function parseContentTypesJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function resolveTargetFromForm(data: FormData, format: string): string {
  return resolveTargetCollection(data.get("targetCollection") as string | null, {
    format,
    selectedContentTypes: parseContentTypesJson(data.get("contentTypes") as string | null),
  });
}

/**
 * Gate every mutation action on the collection-builder permission (admins
 * bypass). Returns a `fail` result to short-circuit, or `null` to proceed.
 */
function gateCollectionBuilder(locals: RequestEvent["locals"]) {
  const user = locals.user;
  if (!user) return fail(401, { error: "Unauthorized" });
  if (!hasCollectionBuilderPermission(user, locals.roles ?? [], locals.isAdmin)) {
    return fail(403, { error: "config:collectionbuilder permission required" });
  }
  return null;
}

// ============================================================================
// Actions
// ============================================================================

export const actions = {
  /**
   * Step 1: Detect format + AI field analysis + license check
   */
  detect: async ({ request, locals }: RequestEvent) => {
    const data = await request.formData();
    const file = data.get("file") as File | null;
    if (!file) return fail(400, { error: "No file provided" });

    try {
      const text = await file.text();
      const name = file.name.toLowerCase();
      const ext = name.split(".").pop() || "";
      const header = text.slice(0, 500);

      let format = "unknown";
      let contentTypes: string[] = [];
      let fieldMappings = getKnownMappingsForFormat(format);
      let estimatedCount = 0;
      let contentTypeCounts: Record<string, number> = {};
      let mediaCount = 0;
      let skippedCount = 0;

      // ── Format Detection ──
      if (
        header.includes("<rss") ||
        header.includes("<channel>") ||
        header.includes("<wp:") ||
        header.includes("xmlns:wp=") ||
        ext === "wxr"
      ) {
        format = "wordpress";
        const detected = detectWordPressContentTypes(text);
        contentTypes = detected.contentTypes.map((entry) => entry.type);
        contentTypeCounts = Object.fromEntries(
          detected.contentTypes.map((entry) => [entry.type, entry.count]),
        );
        estimatedCount = detected.entryCount;
        mediaCount = detected.mediaCount;
        skippedCount = detected.skippedCount;
        fieldMappings = getKnownMappingsForFormat("wordpress");
        const productOnly =
          contentTypes.includes("product") &&
          !contentTypes.some((t) => t === "post" || t === "page");
        if (productOnly) {
          format = "woocommerce";
          fieldMappings = getKnownMappingsForFormat("woocommerce");
          contentTypes = contentTypes.filter((t) => t === "product" || t === "product_variation");
          // Variations are nested on their parent product, not imported as entries.
          estimatedCount = contentTypeCounts["product"] ?? 0;
        }
      } else if (header.includes('"regular_price"') || header.includes('"type":"variable"')) {
        format = "woocommerce";
        fieldMappings = getKnownMappingsForFormat("woocommerce");
        contentTypes = ["product"];
      } else if (header.includes('"db"') && header.includes('"posts"')) {
        format = "ghost";
        contentTypes = ["post", "page"];
      } else if (
        header.includes('"contentTypes"') ||
        (header.includes('"sys"') && header.includes('"space"'))
      ) {
        format = "contentful";
        contentTypes = ["entry"];
      } else if (ext === "csv" && (header.includes("_id,") || header.includes("Name,"))) {
        format = "webflow";
      } else if (ext === "csv" || ext === "tsv") {
        // Generic spreadsheet (any delimiter, any header language). Universal
        // CSV support used to be unreachable from the wizard: no branch claimed
        // a plain CSV, so detection returned "unknown" with no field mappings.
        const csv = detectCsv(text, ext === "tsv" ? "\t" : undefined);
        if (csv) {
          format = "csv";
          // A flat table has no platform content types. Reporting a synthetic one
          // ("entry") also armed the wizard's content-type filter, which matched
          // on `rawCustomFields.type` and dropped every row.
          contentTypes = [];
          fieldMappings = csv.mappings;
          estimatedCount = csv.estimatedCount;
        }
      } else if (header.includes('"products"') || header.includes('"product_type"')) {
        format = "shopify";
        fieldMappings = getKnownMappingsForFormat("shopify");
        contentTypes = ["products"];
      } else if (
        (ext === "yml" || ext === "yaml") &&
        (header.includes("uuid:") || header.includes("_meta:"))
      ) {
        format = "drupal";
        fieldMappings = getKnownMappingsForFormat("drupal");
        contentTypes = ["node"];
      } else if (ext === "json" || /^\s*[[{]/.test(header)) {
        try {
          const parsed = JSON.parse(text);
          const detection = detectJsonFormat(parsed);
          format = detection.format;
          fieldMappings =
            detection.fieldMappings.length > 0
              ? detection.fieldMappings
              : getKnownMappingsForFormat(format);
          contentTypes = detection.contentTypes;
          estimatedCount = Array.isArray(parsed)
            ? parsed.length
            : Array.isArray(parsed?.data)
              ? parsed.data.length
              : Array.isArray(parsed?.records)
                ? parsed.records.length
                : Array.isArray(parsed?.results)
                  ? parsed.results.length
                  : 0;
        } catch {
          return fail(400, { error: "Invalid or incomplete JSON file" });
        }
      }

      // ── License Check ──
      const license = await getMigrationLicenseTier(locals);
      const isPro = license.tier === "pro";
      const needsPro = PRO_PLATFORMS.has(format);
      const licenseBlocked = needsPro && !isPro;

      // ── AI Data Flow Analysis (Pro only) ──
      let dataFlow: any = null;
      if (isPro && format !== "unknown") {
        try {
          const ai = await getAITransforms();
          const targetFields = [
            { name: "title", type: "text" },
            { name: "slug", type: "text" },
            { name: "content", type: "richtext" },
            { name: "excerpt", type: "text" },
            { name: "status", type: "select" },
            { name: "createdAt", type: "date" },
            { name: "updatedAt", type: "date" },
            { name: "author", type: "text" },
            { name: "featuredImage", type: "media" },
            { name: "tags", type: "taxonomy" },
            { name: "categories", type: "taxonomy" },
            { name: "language", type: "text" },
          ];
          const sources = fieldMappings.map((m) => m.source);
          const result = ai.analyzeDataFlow(sources, format, targetFields, undefined, isPro);
          dataFlow = {
            suggestions: result.suggestions,
            summary: result.summary,
            mermaid: ai.generateDataFlowMermaid(
              result.suggestions,
              format,
              inferTargetCollectionFromMigration({ format, contentTypes }),
            ),
          };
        } catch {
          /* AI analysis is non-critical */
        }
      }

      const normalizedContentTypes = [...new Set(contentTypes)].filter(Boolean);

      // Look up installed collections so WordPress pages land in the existing
      // `pages` collection instead of being merged with posts.
      let existingCollections: ExistingCollectionRef[] = [];
      try {
        const { contentSystem } = await loadContentModule();
        const tenantId = locals.tenantId ?? null;
        if (!contentSystem.isInitializedForTenant(tenantId)) {
          await contentSystem.initialize(tenantId);
        }
        const collections = await contentSystem.getCollections(tenantId);
        existingCollections = Array.isArray(collections)
          ? collections.map(
              (collection: { _id?: unknown; name?: unknown; path?: unknown; slug?: unknown }) => ({
                _id: collection._id,
                name: collection.name,
                path: collection.path,
                slug: collection.slug,
              }),
            )
          : [];
      } catch (err) {
        logger.debug("[Migration] Existing collection lookup skipped:", err);
      }

      const contentTypeTargets = inferTargetCollectionsForContentTypes({
        format,
        contentTypes: normalizedContentTypes,
        existingCollections,
      });
      const primaryType = normalizedContentTypes[0];
      const suggestedTargetCollection =
        (primaryType && contentTypeTargets[primaryType]) ||
        inferTargetCollectionFromMigration({
          format,
          contentTypes: normalizedContentTypes,
        });

      return {
        success: true,
        format,
        estimatedCount,
        fieldMappings,
        contentTypes: normalizedContentTypes,
        contentTypeCounts,
        contentTypeTargets,
        mediaCount,
        skippedCount,
        suggestedTargetCollection,
        fileName: file.name,
        fileSize: file.size,
        license: { tier: license.tier, valid: license.valid },
        needsPro,
        licenseBlocked,
        dataFlow,
      };
    } catch (err) {
      logger.error("[Migration] Detection failed:", err);
      return fail(500, {
        error: err instanceof Error ? err.message : "Detection failed",
      });
    }
  },

  /**
   * Step 3: Dry-run validation
   */
  dryRun: async ({ request, locals }: RequestEvent) => {
    const gate = gateCollectionBuilder(locals);
    if (gate) return gate;

    const data = await request.formData();
    const file = data.get("file") as File | null;
    const format = data.get("format") as string;
    const contentTypesRaw = data.get("contentTypes") as string | null;
    const contentTypeTargets = normalizeContentTypeTargets(data.get("contentTypeTargets"));
    const importOptionsRaw = data.get("importOptions") as string | null;
    const targetCollection = resolveTargetFromForm(data, format);
    const mappingsRaw = data.get("mappings") as string | null;
    const dbAdapter = (locals as { dbAdapter?: unknown }).dbAdapter ?? locals.cms?.db;

    if (!file || !format) return fail(400, { error: "File and format required" });

    const license = await getMigrationLicenseTier(locals);

    try {
      const txnToken = generateUUID();
      const prepared = await prepareMigrationEnvelope(
        await file.text(),
        format,
        txnToken,
        importOptionsRaw,
        contentTypesRaw,
        dbAdapter,
        targetCollection,
        license.tier,
      );

      if (!prepared?.envelope.entries.length) {
        return fail(400, {
          error: prepared?.delta?.skipped
            ? `Delta: all ${prepared.delta.skipped} entries unchanged`
            : "No entries found after filtering",
          delta: prepared?.delta,
          importReport: prepared?.envelope.importReport,
        });
      }

      const mappings = mappingsRaw
        ? (JSON.parse(mappingsRaw) as Array<{
            source: string;
            target: string;
            type: string;
            action?: string;
          }>)
        : [];

      const [{ computeSchemaDiffReport }, { normalizeCollectionId }, { contentSystem }] =
        await Promise.all([
          import("@plugins/smart-importer/schema-preview"),
          import("@plugins/smart-importer/collection-scaffold"),
          loadContentModule(),
        ]);
      const tenantId = locals.tenantId ?? null;
      const collectionId = normalizeCollectionId(targetCollection);
      const existingSchema = contentSystem.getCollection(collectionId, tenantId);
      const schemaDiff = computeSchemaDiffReport(existingSchema, mappings);

      let previewDiff = null;
      if (dbAdapter) {
        const { generatePreview } = await import("@plugins/smart-importer/control-plane");
        previewDiff = await generatePreview(dbAdapter, prepared.envelope, collectionId, "skip");
      }

      return {
        success: true,
        dryRun: true,
        format,
        collectionId,
        contentTypeTargets,
        estimatedItems: prepared.envelope.entries.length,
        importReport: prepared.envelope.importReport,
        filterReport: prepared.filterReport,
        delta: prepared.delta,
        schemaDiff,
        previewDiff,
        timestamp: nowISODateString(),
      };
    } catch (err) {
      if (err instanceof MigrationDeltaError || err instanceof MigrationPiiError) {
        return fail(402, { error: err.message, licenseRequired: true });
      }
      return fail(500, {
        error: err instanceof Error ? err.message : "Validation failed",
      });
    }
  },

  /**
   * Step 3b: Scaffold target collection from field mappings (Collection Builder pipeline)
   */
  scaffoldCollection: async ({ request, locals }: RequestEvent) => {
    const user = locals.user;
    if (!user) return fail(401, { error: "Unauthorized" });

    if (!hasCollectionBuilderPermission(user, locals.roles ?? [], locals.isAdmin)) {
      return fail(403, {
        error: "config:collectionbuilder permission required to create collections",
      });
    }

    const data = await request.formData();
    const format = (data.get("format") as string) || "wordpress";
    const targetCollection = resolveTargetFromForm(data, format);
    const mappingsRaw = data.get("mappings") as string | null;
    const dbAdapter = (locals as { dbAdapter?: unknown }).dbAdapter ?? locals.cms?.db;

    if (!mappingsRaw) return fail(400, { error: "Field mappings required" });

    try {
      const mappings = JSON.parse(mappingsRaw) as Array<{
        source: string;
        target: string;
        type: string;
        action?: string;
      }>;

      const [
        { provisionCollectionFromMappings, normalizeCollectionId },
        { computeSchemaDiffReport },
        { contentSystem },
      ] = await Promise.all([
        import("@plugins/smart-importer/collection-scaffold"),
        import("@plugins/smart-importer/schema-preview"),
        loadContentModule(),
      ]);

      const tenantId = locals.tenantId ?? null;
      const result = await provisionCollectionFromMappings(
        dbAdapter,
        tenantId,
        targetCollection,
        mappings,
        format,
      );

      const collectionId = normalizeCollectionId(targetCollection);
      const existingSchema = contentSystem.getCollection(collectionId, tenantId);
      const schemaDiff = computeSchemaDiffReport(existingSchema, mappings);

      return {
        success: true,
        scaffold: result,
        schemaDiff,
        collectionId,
        message: result.created
          ? `Created collection "${collectionId}" with ${result.fieldCount} fields`
          : `Collection "${collectionId}" already exists`,
      };
    } catch (err) {
      logger.error("[Migration] Scaffold failed:", err);
      return fail(500, {
        error: err instanceof Error ? err.message : "Collection scaffold failed",
      });
    }
  },

  /**
   * Step 4: Import — gated by license for Pro platforms
   */
  import: async ({ request, locals }: RequestEvent) => {
    const gate = gateCollectionBuilder(locals);
    if (gate) return gate;

    const data = await request.formData();
    const file = data.get("file") as File | null;
    const format = data.get("format") as string;
    const contentTypesRaw = data.get("contentTypes") as string | null;
    const contentTypeTargetsRaw = data.get("contentTypeTargets") as string | null;
    const importOptionsRaw = data.get("importOptions") as string | null;
    const mappingsRaw = data.get("mappings") as string | null;
    const importMedia = data.get("importMedia") === "true";
    const dbAdapter = (locals as any)?.dbAdapter ?? locals.cms?.db;

    if (!file || !format)
      return fail(400, {
        error: "File and format required",
      });

    const targetCollection = resolveTargetFromForm(data, format);

    const license = await getMigrationLicenseTier(locals);

    try {
      const result = await runMigrationImport({
        dbAdapter,
        fileText: await file.text(),
        format,
        targetCollection,
        licenseTier: license.tier,
        tenantId: locals.tenantId ?? null,
        contentTypesRaw,
        contentTypeTargetsRaw,
        importOptionsRaw,
        mappingsRaw,
        importMedia,
      });
      return result;
    } catch (err) {
      if (
        err instanceof MigrationLicenseError ||
        err instanceof MigrationDeltaError ||
        err instanceof MigrationPiiError
      ) {
        return fail(402, { error: err.message, licenseRequired: true });
      }
      logger.error("[Migration] Import failed:", err);
      return fail(500, {
        error: err instanceof Error ? err.message : "Import failed",
      });
    }
  },

  /**
   * Step 5: Rollback — Pro only
   */
  rollback: async ({ request, locals }: RequestEvent) => {
    const gate = gateCollectionBuilder(locals);
    if (gate) return gate;

    const data = await request.formData();
    const transactionToken = data.get("transactionToken") as string;
    const dbAdapter = (locals as any)?.dbAdapter;
    if (!transactionToken) return fail(400, { error: "transactionToken required" });

    // Rollback is a Pro feature
    const license = await getMigrationLicenseTier(locals);
    if (license.tier !== "pro") {
      return fail(402, {
        error: "Rollback requires a Pro license",
        licenseRequired: true,
      });
    }

    try {
      const engine = await getUCPEngine();
      const success = await engine.rollbackTransaction(dbAdapter, transactionToken);
      return { success, message: success ? "Rolled back" : "Not found" };
    } catch (err) {
      return fail(500, {
        error: err instanceof Error ? err.message : "Rollback failed",
      });
    }
  },
};
