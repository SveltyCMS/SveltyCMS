/**
 * @file src/services/core/content-package-service.ts
 * @description
 * Content Package Service for exporting/importing editorial content as portable packages.
 *
 * Follows the plan-first pattern: validate → plan → confirm → apply.
 * This is a core service (not a plugin) since content import/export is fundamental
 * CMS infrastructure.
 *
 * ### Features:
 * - NDJSON streaming export with manifest
 * - Identity-based duplicate resolution (syncId → external source ID → natural key → manual)
 * - Configurable relation depth traversal
 * - Media reference mapping (URLs only, binaries optional)
 * - SHA-256 checksum integrity verification
 * - Tenant-scoped isolation (tenant mismatch fails closed)
 * - Background job support for large imports via jobQueue
 * - Publication gate: imports that land entries in a published state obey the
 *   same workflow approval gate as a normal write (admins keep the override)
 * - Safety: never exports users, sessions, tokens, or secrets
 *
 * ### Package Format (.svelty-content-package):
 * ```
 * svelty-content-package/
 *   manifest.json        — schema version, operation type, cms version, adapter, tenant
 *   collections/
 *     articles.ndjson    — one JSON object per line
 *     products.ndjson
 *   relations/
 *     relation-map.json  — source IDs → target IDs mapping
 *   media/
 *     media-map.json     — media reference mapping (URLs only, binaries optional)
 *   checksums.json       — SHA-256 of each file
 * ```
 */

import { version as CMS_VERSION } from "@root/package.json";
import { dbAdapter } from "@src/databases/db";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import { isAdmin } from "@src/databases/auth/constants";
import type { FieldInstance, Schema } from "@src/content/types";
import { contentStore } from "@stores/content-registry.svelte";
import { createChecksum } from "@utils/security/checksum";
import { sanitizeExportRecord } from "@utils/security/sanitize-export";
import { redactRecord } from "@utils/field-access";
import {
  applyPublicationToQuery,
  resolvePublicationFilter,
} from "@utils/security/publication-policy";
import { collectionMatrixDecisionForActor } from "@src/services/sdk/namespaces/collections/collection-permission-matrix";
import { generateUUID } from "@utils/native-utils";
import { jobQueue } from "@src/services/background/jobs/job-queue-service";
import { workflowKnownAbsent } from "@src/services/background/workflow-presence";
import { isPublishTransition } from "@src/services/sdk/namespaces/collections/bulk-validation";
import { logger } from "@utils/logger";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";
import { createZipArchive, extractZipArchive } from "@utils/archive.server";

const loadEventBusModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/background/automation/event-bus"),
);

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

const loadWorkflowServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/background/workflow-service"),
);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Current schema version of the content package format. */
const CURRENT_SCHEMA_VERSION = 1;

/** Maximum relation traversal depth (safety limit against infinite recursion). */
const MAX_RELATION_DEPTH = 5;

/** Abandoned import plans expire after 30 minutes. */
const IMPORT_PLAN_MAX_AGE_MS = 30 * 60 * 1000;

/** Hard cap on retained pending import plans (oldest plans evicted first). */
const IMPORT_PLAN_MAX_COUNT = 100;

/** Sensitive collection names that must never be exported or imported. */
const SENSITIVE_COLLECTIONS = new Set([
  "users",
  "sessions",
  "tokens",
  "apikeys",
  "api_keys",
  "secrets",
  "auth_tokens",
  "password_resets",
  "login_attempts",
  "audit_logs",
  "auth_users",
  "auth_roles",
  "auth_sessions",
  "auth_api_keys",
  "roles",
  "system_settings",
  "system_webhooks",
  "system_automations",
  "plugin_settings",
  "tenants",
  "content_nodes",
  "content_drafts",
]);

/**
 * Sensitive fields are stripped by the shared `sanitizeExportRecord` helper —
 * one recursive, depth-capped field list shared with the backup export.
 */

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

/** Manifest written at the root of every content package. */
export interface ContentPackageManifest {
  schemaVersion: number;
  operationType: "content-export";
  cmsVersion: string;
  adapter: string;
  tenantId: string;
  createdAt: string;
  createdBy: string;
  resources: Record<string, number>; // collection name → entry count
  checksums: Record<string, string>; // file path → SHA-256
}

/** Options for validating an export operation. */
export interface ExportValidateOptions {
  /** Collection names or IDs to export. Empty = all exportable collections. */
  collections?: string[];
  /** Optional filter applied to all collections (unified filter). */
  filter?: Record<string, unknown>;
  /** Locale scope — only entries with data for this locale are included. */
  locale?: string;
  /** How many levels of relations to traverse (default: 1). */
  relationDepth?: number;
  /** Whether to include media binary data (default: false — URLs only). */
  includeMedia?: boolean;
  /** Tenant ID for multi-tenant isolation. */
  tenantId?: string;
  /** User performing the export (for audit). */
  userId?: string;
  /** Authenticated user performing the export (for RBAC / matrix / redaction). */
  user?: User | null;
  /** Resolved roles for the exporting user. */
  roles?: Role[];
}

/** Result of export validation. */
export interface ExportValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  /** Resolved list of collection schemas to export. */
  resolvedCollections: Schema[];
}

/** Estimated export plan with record counts and size projection. */
export interface ExportPlan {
  /** Per-collection estimated entry counts. */
  collectionCounts: Record<string, number>;
  /** Estimated total entries across all collections. */
  totalEntries: number;
  /** Estimated number of related entries from relation traversal. */
  relatedEntries: number;
  /** Estimated media references found. */
  mediaRefs: number;
  /** Estimated output size in bytes. */
  estimatedSizeBytes: number;
  /** Resolved relation depth (capped at MAX_RELATION_DEPTH). */
  effectiveRelationDepth: number;
}

/** An exported content package (in-memory representation). */
export interface ContentPackage {
  manifest: ContentPackageManifest;
  /** Map of collection name → NDJSON string. */
  collections: Record<string, string>;
  /** Relation mapping: source ID → target ID map. */
  relationMap: Record<string, Record<string, string>>;
  /** Media reference map: URL → metadata. */
  mediaMap: Record<string, { url: string; alt?: string; mimeType?: string }>;
  /** File path → SHA-256 checksum. */
  checksums: Record<string, string>;
}

/** Identity match strategy for duplicate resolution during import. */
export type DuplicateStrategy = "skip" | "update" | "create-copy" | "fail";

/** Options for validating an import. */
export interface ImportValidateOptions {
  /** The parsed content package data. */
  packageData: ContentPackage;
  /** Target tenant ID. Must match manifest tenant. */
  tenantId?: string;
  /** User performing the import (for audit). */
  userId?: string;
}

/** Result of import validation. */
export interface ImportValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  /** Whether the package manifest checksums match. */
  checksumsValid: boolean;
  /** Whether the CMS version is compatible. */
  versionCompatible: boolean;
  /** Whether the tenant matches (or is global). */
  tenantMatch: boolean;
}

/** A single import operation. */
export interface ImportOperation {
  id: string;
  collection: string;
  entry: Record<string, unknown>;
  action: "create" | "update" | "skip" | "conflict";
  matchedBy?: "syncId" | "externalId" | "naturalKey" | "manual" | null;
  existingId?: string;
  reason?: string;
}

/** Import plan: a list of operations per collection. */
export interface ImportPlan {
  planId: string;
  operations: ImportOperation[];
  summary: {
    total: number;
    create: number;
    update: number;
    skip: number;
    conflict: number;
  };
  /** Duplicate strategy to apply. */
  duplicateStrategy: DuplicateStrategy;
  /** Whether to run as a background job. */
  background: boolean;
  /** Authoritative tenant the plan was built for. */
  tenantId?: string;
  /** User who created the plan. */
  userId?: string;
}

/** Options for applying an import plan. */
export interface ImportApplyOptions {
  /** Override duplicate strategy. */
  duplicateStrategy?: DuplicateStrategy;
  /** Run as background job (default: auto-detect based on operation count). */
  background?: boolean;
  /** User performing the import. */
  userId?: string;
  /** Tenant context. */
  tenantId?: string;
}

/** Status of a running import job. */
export interface ImportJobStatus {
  jobId: string;
  status: "pending" | "running" | "completed" | "failed";
  progress: number; // 0-100
  total: number;
  processed: number;
  errors: number;
  startTime: string;
  estimatedCompletion?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// ContentPackageService
// ---------------------------------------------------------------------------

/**
 * Core service for exporting/importing editorial content as portable packages.
 *
 * Follows the plan-first pattern:
 *   1. validate — checks inputs, collections, compatibility
 *   2. plan — estimates counts, sizes, and operation lists
 *   3. confirm — user reviews and confirms
 *   4. apply — executes the confirmed plan
 */
export class ContentPackageService {
  private importPlans: Map<string, ImportPlan> = new Map();
  private importPlanCreatedAt: Map<string, number> = new Map();

  constructor() {}

  /**
   * Evicts expired import plans and enforces the retention cap. Callers that
   * never invoke `applyImport` would otherwise retain every plan's full
   * operation list for the lifetime of the process.
   */
  public cleanupImportPlans(maxAgeMs: number = IMPORT_PLAN_MAX_AGE_MS): void {
    const now = Date.now();
    for (const [planId] of this.importPlans) {
      const createdAt = this.importPlanCreatedAt.get(planId);
      if (createdAt === undefined || now - createdAt > maxAgeMs) {
        this.deleteImportPlan(planId);
      }
    }
    const excess = this.importPlans.size - IMPORT_PLAN_MAX_COUNT;
    if (excess <= 0) return;
    const oldestPlanIds = [...this.importPlans.keys()].sort(
      (a, b) => (this.importPlanCreatedAt.get(a) ?? 0) - (this.importPlanCreatedAt.get(b) ?? 0),
    );
    for (const planId of oldestPlanIds.slice(0, excess)) {
      this.deleteImportPlan(planId);
    }
  }

  private deleteImportPlan(planId: string): void {
    this.importPlans.delete(planId);
    this.importPlanCreatedAt.delete(planId);
  }

  // =========================================================================
  // EXPORT: Validate
  // =========================================================================

  /**
   * Validates export options: collection selection, filters, locale scope,
   * and relation depth.
   */
  public async validateExport(options: ExportValidateOptions): Promise<ExportValidation> {
    const errors: string[] = [];
    const warnings: string[] = [];
    const resolvedCollections: Schema[] = [];

    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      errors.push("Database adapter is not available.");
      return { valid: false, errors, warnings, resolvedCollections };
    }

    // Validate relation depth
    const depth = options.relationDepth ?? 1;
    if (depth < 0) {
      errors.push("relationDepth must be >= 0.");
    }
    if (depth > MAX_RELATION_DEPTH) {
      warnings.push(
        `relationDepth ${depth} exceeds maximum ${MAX_RELATION_DEPTH}; will be capped.`,
      );
    }

    // Resolve collections
    const allCollections = contentStore.getCollections(options.tenantId ?? null);

    if (options.collections && options.collections.length > 0) {
      for (const colId of options.collections) {
        const schema = contentStore.getCollection(colId, options.tenantId ?? null);
        if (!schema) {
          errors.push(`Collection not found: "${colId}".`);
          continue;
        }
        const name = String(schema.name ?? schema._id ?? "").toLowerCase();
        if (SENSITIVE_COLLECTIONS.has(name)) {
          errors.push(
            `Collection "${colId}" is a sensitive system collection and cannot be exported.`,
          );
          continue;
        }
        resolvedCollections.push(schema);
      }
    } else {
      // Export all non-sensitive collections
      for (const col of allCollections) {
        const name = String(col.name ?? col._id ?? "").toLowerCase();
        if (SENSITIVE_COLLECTIONS.has(name)) continue;
        resolvedCollections.push(col);
      }
      if (resolvedCollections.length === 0) {
        warnings.push("No exportable collections found.");
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      resolvedCollections,
    };
  }

  // =========================================================================
  // EXPORT: Plan
  // =========================================================================

  /**
   * Estimates record counts, relation closure, media references, and output size
   * for the export operation.
   */
  public async planExport(options: ExportValidateOptions): Promise<ExportPlan> {
    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      throw new Error("Database adapter is not available.");
    }

    const validation = await this.validateExport(options);
    if (!validation.valid) {
      throw new Error(`Export validation failed: ${validation.errors.join("; ")}`);
    }

    const depth = Math.min(options.relationDepth ?? 1, MAX_RELATION_DEPTH);
    const collectionCounts: Record<string, number> = {};
    let totalEntries = 0;
    let relatedEntries = 0;
    let mediaRefs = 0;

    for (const col of validation.resolvedCollections) {
      if (
        options.user !== undefined &&
        collectionMatrixDecisionForActor(
          col.permissions,
          { user: options.user, roles: options.roles },
          "read",
        ) === "deny"
      ) {
        continue;
      }

      const colName = this.collectionKey(col);
      const tenantId = options.tenantId ?? "global";

      try {
        const filter = this.buildExportFilter(options, tenantId);

        const countResult = await adapter.crud.count(colName, filter as any, {
          tenantId: tenantId as any,
        });
        const count = countResult.success ? (countResult.data as number) : 0;
        collectionCounts[colName] = count;
        totalEntries += count;

        // Estimate related entries from relation fields
        const relationFields = this.identifyRelationFields(col);
        if (relationFields.length > 0 && depth > 0) {
          // Rough estimate: each entry has ~1-3 related entries per relation field
          relatedEntries += count * relationFields.length * 2;
        }

        // Rough media ref estimate: ~30% of entries have media
        mediaRefs += Math.ceil(count * 0.3);
      } catch (err) {
        logger.warn(`[ContentPackage] Could not count collection "${colName}":`, err);
        collectionCounts[colName] = 0;
      }
    }

    // Estimate size: ~2KB per entry on average (JSON)
    const estimatedSizeBytes = (totalEntries + relatedEntries) * 2048 + 4096; // +4KB overhead

    return {
      collectionCounts,
      totalEntries,
      relatedEntries,
      mediaRefs,
      estimatedSizeBytes,
      effectiveRelationDepth: depth,
    };
  }

  // =========================================================================
  // EXPORT: Run
  // =========================================================================

  /**
   * Creates an NDJSON package with manifest. Returns the in-memory package
   * representation. For large datasets, iterators/generators are used to
   * avoid buffering entire datasets in memory.
   */
  public async runExport(options: ExportValidateOptions): Promise<ContentPackage> {
    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      throw new Error("Database adapter is not available.");
    }

    const validation = await this.validateExport(options);
    if (!validation.valid) {
      throw new Error(`Export validation failed: ${validation.errors.join("; ")}`);
    }

    const depth = Math.min(options.relationDepth ?? 1, MAX_RELATION_DEPTH);
    const tenantId = options.tenantId ?? "global";
    const now = nowISODateString();
    const collections: Record<string, string> = {};
    const relationMap: Record<string, Record<string, string>> = {};
    const mediaMap: Record<string, { url: string; alt?: string; mimeType?: string }> = {};
    const resourceCounts: Record<string, number> = {};

    logger.info(
      `[ContentPackage] Starting export: ${validation.resolvedCollections.length} collections, tenant=${tenantId}`,
    );

    const callerIsAdmin = isAdmin(options.user);

    for (const col of validation.resolvedCollections) {
      if (
        options.user !== undefined &&
        collectionMatrixDecisionForActor(
          col.permissions,
          { user: options.user, roles: options.roles },
          "read",
        ) === "deny"
      ) {
        logger.debug(
          `[ContentPackage] Skipping collection denied by permission matrix: ${col.name ?? col._id}`,
        );
        continue;
      }

      const colName = this.collectionKey(col);
      logger.debug(`[ContentPackage] Exporting collection: ${colName}`);

      try {
        const filter = this.buildExportFilter(options, tenantId);

        const entriesResult = await adapter.crud.findMany(colName, filter as any, {
          tenantId: tenantId as any,
        });

        if (!entriesResult.success || !entriesResult.data) {
          logger.warn(`[ContentPackage] Failed to read entries from "${colName}"`);
          continue;
        }

        const entries = entriesResult.data as unknown as Record<string, unknown>[];
        const schemaFields = (col.fields ?? []) as unknown as readonly FieldInstance[];
        const sanitizedEntries: Record<string, unknown>[] = [];

        for (const entry of entries) {
          const redacted = callerIsAdmin
            ? entry
            : (redactRecord(entry, schemaFields, options.user) as Record<string, unknown>);
          const sanitized = this.sanitizeEntry(redacted);
          sanitizedEntries.push(sanitized);

          // Extract media references
          this.extractMediaRefs(sanitized, mediaMap);

          // Extract relations at the configured depth
          if (depth > 0) {
            this.extractRelations(sanitized, col, relationMap, depth);
          }
        }

        // Build NDJSON: one JSON object per line
        collections[colName] = sanitizedEntries.map((e) => JSON.stringify(e)).join("\n");

        resourceCounts[colName] = sanitizedEntries.length;
      } catch (err) {
        logger.error(`[ContentPackage] Error exporting collection "${colName}":`, err);
      }
    }

    // Build manifest
    const manifest: ContentPackageManifest = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      operationType: "content-export",
      cmsVersion: CMS_VERSION,
      adapter: adapter.type ?? "unknown",
      tenantId,
      createdAt: now,
      createdBy: options.userId ?? "system",
      resources: resourceCounts,
      checksums: {}, // Filled after checksum computation
    };

    // Compute checksums — the manifest.json checksum MUST cover the manifest
    // WITHOUT the checksums key: validateImport re-hashes the checksum-free
    // manifest (a self-referential hash of the manifest containing its own
    // checksum can never match — the old code computed exactly that and every
    // exported package failed its own validation).
    const checksums: Record<string, string> = {};
    const { checksums: _manifestChecksums, ...manifestForHash } = manifest;
    checksums["manifest.json"] = await createChecksum(manifestForHash);
    for (const [colName, ndjson] of Object.entries(collections)) {
      checksums[`collections/${colName}.ndjson`] = await createChecksum(ndjson);
    }
    checksums["relations/relation-map.json"] = await createChecksum(relationMap);
    checksums["media/media-map.json"] = await createChecksum(mediaMap);

    manifest.checksums = checksums;

    const pkg: ContentPackage = {
      manifest,
      collections,
      relationMap,
      mediaMap,
      checksums,
    };

    logger.info(
      `[ContentPackage] Export complete: ${Object.keys(resourceCounts).length} collections, ${Object.values(resourceCounts).reduce((a, b) => a + b, 0)} total entries`,
    );

    // Emit webhook event (best-effort, non-blocking)
    try {
      const { eventBus } = await loadEventBusModule();
      const totalEntries = Object.values(resourceCounts).reduce((a, b) => a + b, 0);
      eventBus.emit("content.exported", {
        tenantId,
        data: {
          collectionCount: Object.keys(resourceCounts).length,
          entryCount: totalEntries,
          resourceCounts,
        },
      });
    } catch {
      /* event emission is best-effort */
    }

    return pkg;
  }

  /**
   * Serializes a {@link ContentPackage} into a portable `.svelty-content-package` ZIP archive.
   *
   * Uses Bun v1.5.0's native `Bun.Archive` on Bun and falls back to `node:zlib` on Node.js.
   */
  public async packPackage(pkg: ContentPackage): Promise<Uint8Array> {
    const entries: Record<string, string> = {
      "manifest.json": JSON.stringify(pkg.manifest, null, 2),
      "relations/relation-map.json": JSON.stringify(pkg.relationMap, null, 2),
      "media/media-map.json": JSON.stringify(pkg.mediaMap, null, 2),
      "checksums.json": JSON.stringify(pkg.checksums, null, 2),
    };

    for (const [colName, ndjson] of Object.entries(pkg.collections)) {
      entries[`collections/${colName}.ndjson`] = ndjson;
    }

    return createZipArchive(entries);
  }

  /**
   * Extracts a `.svelty-content-package` ZIP archive back into a {@link ContentPackage}.
   *
   * Enforces path-traversal protection and archive size caps via `extractZipArchive`.
   */
  public async unpackPackage(archiveBytes: Uint8Array): Promise<ContentPackage> {
    const files = await extractZipArchive(archiveBytes);
    const decoder = new TextDecoder("utf-8", { fatal: true });

    const manifestBytes = files.get("manifest.json");
    if (!manifestBytes) {
      throw new Error("Invalid content package archive: manifest.json is missing.");
    }

    const manifest = JSON.parse(decoder.decode(manifestBytes)) as ContentPackageManifest;
    const collections: Record<string, string> = {};
    for (const [entryPath, bytes] of files) {
      if (entryPath.startsWith("collections/") && entryPath.endsWith(".ndjson")) {
        const colName = entryPath.slice("collections/".length, -".ndjson".length);
        if (colName.length > 0 && !colName.includes("/")) {
          collections[colName] = decoder.decode(bytes);
        }
      }
    }

    const relationBytes = files.get("relations/relation-map.json");
    const mediaBytes = files.get("media/media-map.json");
    const checksumsBytes = files.get("checksums.json");

    return {
      manifest,
      collections,
      relationMap: relationBytes
        ? (JSON.parse(decoder.decode(relationBytes)) as Record<string, Record<string, string>>)
        : {},
      mediaMap: mediaBytes
        ? (JSON.parse(decoder.decode(mediaBytes)) as Record<
            string,
            { url: string; alt?: string; mimeType?: string }
          >)
        : {},
      checksums: checksumsBytes
        ? (JSON.parse(decoder.decode(checksumsBytes)) as Record<string, string>)
        : (manifest.checksums ?? {}),
    };
  }

  // =========================================================================
  // IMPORT: Validate
  // =========================================================================

  /**
   * Validates a content package: manifest, checksums, schema compatibility,
   * and tenant scope.
   */
  public async validateImport(
    pkg: ContentPackage,
    options: { tenantId?: string; userId?: string } = {},
  ): Promise<ImportValidation> {
    const errors: string[] = [];
    const warnings: string[] = [];
    const adapter = dbAdapter as IDBAdapter | null;

    if (!adapter) {
      errors.push("Database adapter is not available.");
      return {
        valid: false,
        errors,
        warnings,
        checksumsValid: false,
        versionCompatible: false,
        tenantMatch: false,
      };
    }

    // 1. Validate manifest existence
    if (!pkg.manifest) {
      errors.push("Package manifest is missing.");
      return {
        valid: false,
        errors,
        warnings,
        checksumsValid: false,
        versionCompatible: false,
        tenantMatch: false,
      };
    }

    // 2. Verify schema version
    if (pkg.manifest.schemaVersion !== CURRENT_SCHEMA_VERSION) {
      errors.push(
        `Unsupported schema version: ${pkg.manifest.schemaVersion}. Expected: ${CURRENT_SCHEMA_VERSION}.`,
      );
    }

    // 3. Verify checksums
    let checksumsValid = true;
    try {
      // 🛡️ Protocol: the manifest.json checksum covers the manifest WITHOUT the
      // checksums key (runExport hashes the checksum-free manifest). The old
      // self-referential fallback below could never match and only masked the
      // real mismatch.
      const manifestChecksum = await createChecksum(
        Object.fromEntries(Object.entries(pkg.manifest).filter(([k]) => k !== "checksums")),
      );
      if (pkg.manifest.checksums?.["manifest.json"] !== manifestChecksum) {
        errors.push("Manifest checksum mismatch — package may be tampered or corrupted.");
        checksumsValid = false;
      }

      for (const [colName, ndjson] of Object.entries(pkg.collections ?? {})) {
        const expectedPath = `collections/${colName}.ndjson`;
        const expectedChecksum = pkg.manifest.checksums?.[expectedPath];
        if (expectedChecksum) {
          const actualChecksum = await createChecksum(ndjson);
          if (actualChecksum !== expectedChecksum) {
            errors.push(`Checksum mismatch for ${expectedPath}.`);
            checksumsValid = false;
          }
        }
      }
    } catch (err) {
      errors.push(`Checksum verification error: ${String(err)}`);
      checksumsValid = false;
    }

    // 4. Version compatibility check
    let versionCompatible = true;
    if (pkg.manifest.cmsVersion !== CMS_VERSION) {
      warnings.push(
        `Package was created with CMS version ${pkg.manifest.cmsVersion} (current: ${CMS_VERSION}). Compatibility not guaranteed.`,
      );
      // Block only major version differences
      const pkgMajor = parseInt(pkg.manifest.cmsVersion.split(".")[0] ?? "0", 10);
      const currentMajor = parseInt(CMS_VERSION.split(".")[0] ?? "0", 10);
      if (pkgMajor !== currentMajor) {
        errors.push(
          `Incompatible CMS major version: ${pkg.manifest.cmsVersion} vs ${CMS_VERSION}. Import blocked.`,
        );
        versionCompatible = false;
      }
    }

    // 5. Tenant match check
    let tenantMatch = true;
    if (options.tenantId && pkg.manifest.tenantId !== "global") {
      if (pkg.manifest.tenantId !== options.tenantId) {
        errors.push(
          `Tenant mismatch: package tenant "${pkg.manifest.tenantId}" does not match target "${options.tenantId}".`,
        );
        tenantMatch = false;
      }
    }

    // 6. Validate collection schemas exist in target (fail closed)
    if (pkg.collections) {
      for (const colName of Object.keys(pkg.collections)) {
        const lower = colName.toLowerCase();
        if (SENSITIVE_COLLECTIONS.has(lower)) {
          errors.push(`Package contains sensitive collection "${colName}" — import blocked.`);
          continue;
        }
        const schema = contentStore.getCollection(colName, options.tenantId ?? null);
        if (!schema) {
          errors.push(
            `Collection "${colName}" does not resolve to a registered content schema — import blocked.`,
          );
          continue;
        }
        const resolvedId = String(schema._id ?? "").toLowerCase();
        const resolvedName = String(schema.name ?? "").toLowerCase();
        if (SENSITIVE_COLLECTIONS.has(resolvedId) || SENSITIVE_COLLECTIONS.has(resolvedName)) {
          errors.push(`Package contains sensitive collection "${colName}" — import blocked.`);
        }
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      checksumsValid,
      versionCompatible,
      tenantMatch,
    };
  }

  // =========================================================================
  // IMPORT: Plan
  // =========================================================================

  /**
   * Creates an import plan with create/update/skip/conflict operations based
   * on identity matching.
   *
   * Identity matching order: syncId → external source ID → natural key → manual conflict.
   */
  public async planImport(
    pkg: ContentPackage,
    options: {
      duplicateStrategy?: DuplicateStrategy;
      tenantId?: string;
      userId?: string;
    } = {},
  ): Promise<ImportPlan> {
    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      throw new Error("Database adapter is not available.");
    }

    const validation = await this.validateImport(pkg, options);
    if (!validation.valid) {
      throw new Error(`Import validation failed: ${validation.errors.join("; ")}`);
    }

    const strategy = options.duplicateStrategy ?? "skip";
    const planId = `import_${generateUUID()}`;
    const operations: ImportOperation[] = [];
    const rawTenant = options.tenantId ?? pkg.manifest.tenantId;
    const effectiveTenant = rawTenant && rawTenant !== "global" ? rawTenant : undefined;
    const tenantId = rawTenant;

    for (const [colName, ndjson] of Object.entries(pkg.collections ?? {})) {
      const lower = colName.toLowerCase();
      if (SENSITIVE_COLLECTIONS.has(lower)) {
        throw new Error(`Import blocked: sensitive collection "${colName}" is not permitted.`);
      }
      const resolvedSchema = contentStore.getCollection(colName, options.tenantId ?? null);
      if (!resolvedSchema) {
        throw new Error(
          `Import blocked: collection "${colName}" does not resolve to a registered content schema.`,
        );
      }
      const lines = ndjson.split("\n").filter(Boolean);
      const entries = lines
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            logger.warn(`[ContentPackage] Failed to parse NDJSON line in "${colName}".`);
            return null;
          }
        })
        .filter(Boolean) as Record<string, unknown>[];

      // Query existing entries for identity matching (omit tenantId filter in single-tenant mode)
      const existingFilter: Record<string, unknown> = effectiveTenant
        ? { tenantId: effectiveTenant }
        : {};
      const existingResult = await adapter.crud.findMany(colName, existingFilter as any, {
        tenantId: effectiveTenant as any,
      });
      const existingEntries = existingResult.success
        ? ((existingResult.data as unknown as Record<string, unknown>[]) ?? [])
        : [];

      for (const entry of entries) {
        const op = await this.resolveImportOperation(
          entry,
          colName,
          existingEntries,
          strategy,
          tenantId,
        );
        operations.push(op);
      }
    }

    const summary = {
      total: operations.length,
      create: operations.filter((o) => o.action === "create").length,
      update: operations.filter((o) => o.action === "update").length,
      skip: operations.filter((o) => o.action === "skip").length,
      conflict: operations.filter((o) => o.action === "conflict").length,
    };

    const isLargeImport = operations.length > 100;

    const plan: ImportPlan = {
      planId,
      operations,
      summary,
      duplicateStrategy: strategy,
      background: isLargeImport,
      tenantId,
      userId: options.userId,
    };

    this.cleanupImportPlans();
    this.importPlans.set(planId, plan);
    this.importPlanCreatedAt.set(planId, Date.now());

    logger.info(
      `[ContentPackage] Import plan created: ${planId} — ${summary.create}c / ${summary.update}u / ${summary.skip}s / ${summary.conflict}x`,
    );

    return plan;
  }

  // =========================================================================
  // IMPORT: Apply
  // =========================================================================

  /**
   * Applies a confirmed import plan. Supports background job execution for
   * large imports via the job queue.
   */
  public async applyImport(
    planId: string,
    options: ImportApplyOptions = {},
  ): Promise<{ success: boolean; jobId?: string; message: string }> {
    const plan = this.importPlans.get(planId);
    if (!plan) {
      return { success: false, message: `Import plan not found: ${planId}` };
    }
    if (plan.tenantId && options.tenantId && plan.tenantId !== options.tenantId) {
      return {
        success: false,
        message: `Tenant mismatch for import plan ${planId}`,
      };
    }
    // 🛡️ TENANT ISOLATION: a plan built for a tenant must scope its writes even
    // when applyImport() is called without an explicit tenantId. Normalize
    // "global" to undefined so single-tenant rows keep tenantId = null.
    const rawTargetTenant = options.tenantId ?? plan.tenantId;
    const targetTenant =
      rawTargetTenant && rawTargetTenant !== "global" ? rawTargetTenant : undefined;
    if (plan.userId && options.userId && plan.userId !== options.userId) {
      return {
        success: false,
        message: `Import plan belongs to another user`,
      };
    }

    // Plans are single-use: consume the retained plan before the gate or write
    // lane runs so success, failure, and background dispatch all release the
    // full operations array. Unauthorized tenant/user mismatches above keep the
    // owner's plan intact.
    this.deleteImportPlan(planId);

    const strategy = options.duplicateStrategy ?? plan.duplicateStrategy;
    const shouldBackground = options.background ?? plan.background;

    const adapter = dbAdapter as IDBAdapter | null;
    if (!adapter) {
      return { success: false, message: "Database adapter is not available." };
    }

    // 🚪 PUBLICATION GATE: imports write through the adapter directly, so they
    // must pass the same review-workflow gate as a normal write. Checked before
    // either lane starts (sync loop or dispatched job) so a rejected import
    // never leaves a partially published package behind — and never announces
    // a start it will not honour.
    try {
      const gate = await this.assertImportPublishAllowed(
        plan,
        targetTenant,
        adapter,
        options.userId ?? plan.userId,
      );
      if (!gate.ok) {
        logger.warn(`[ContentPackage] Import blocked by the publication gate: ${gate.message}`);
        return { success: false, message: `Import blocked: ${gate.message}` };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`[ContentPackage] Import blocked by the publication gate: ${message}`);
      return { success: false, message: `Import blocked: ${message}` };
    }

    // Emit webhook event (best-effort, non-blocking)
    try {
      const { eventBus } = await loadEventBusModule();
      eventBus.emit("content.import.started", {
        tenantId: options.tenantId ?? "global",
        data: {
          planId,
          collectionCount: plan.summary?.total ?? plan.operations.length,
          entryCount: plan.summary
            ? (plan.summary.create ?? 0) + (plan.summary.update ?? 0)
            : plan.operations.length,
          jobId: undefined,
        },
      });
    } catch {
      /* event emission is best-effort */
    }

    if (shouldBackground) {
      // The worker applies the plan's pre-resolved operations: duplicate
      // handling is already baked into each operation's action, so the
      // dispatch carries no bulk-import strategy (a `skip` there would drop
      // the plan's updates instead of applying them).
      const jobId = await jobQueue.dispatch(
        "import-data",
        {
          planId,
          tenantId: targetTenant,
          userId: options.userId ?? plan.userId,
          operations: plan.operations,
        },
        targetTenant,
      );

      if (!jobId) {
        return { success: false, message: "Failed to dispatch background import job." };
      }

      logger.info(`[ContentPackage] Import dispatched as background job: ${jobId}`);
      return { success: true, jobId, message: `Import started as background job ${jobId}.` };
    }

    // Synchronous import
    let imported = 0;
    let skipped = 0;
    let errored = 0;

    for (const op of plan.operations) {
      if (op.action === "skip") {
        skipped++;
        continue;
      }
      if (op.action === "conflict") {
        if (strategy === "fail") {
          return {
            success: false,
            message: `Import halted due to conflict in "${op.collection}": ${op.reason}`,
          };
        }
        skipped++;
        continue;
      }

      try {
        if (op.action === "create") {
          const createData = { ...op.entry };
          delete createData._id;
          if (targetTenant) {
            createData.tenantId = targetTenant;
          } else {
            delete createData.tenantId;
          }
          const result = await adapter.crud.insert(op.collection, createData as any, {
            tenantId: targetTenant as any,
          });
          if (result.success) {
            imported++;
          } else {
            logger.warn(
              `[ContentPackage] Failed to create entry in "${op.collection}": ${result.message}`,
            );
            errored++;
          }
        } else if (op.action === "update") {
          const updateData = { ...op.entry };
          delete updateData._id;
          delete updateData.createdAt;
          delete updateData.updatedAt;
          delete updateData.tenantId;
          delete updateData.tenant_id;
          if (targetTenant) {
            updateData.tenantId = targetTenant;
          }
          const result = await adapter.crud.update(
            op.collection,
            op.existingId as any,
            updateData,
            { tenantId: targetTenant as any },
          );
          if (result.success) {
            imported++;
          } else {
            logger.warn(
              `[ContentPackage] Failed to update entry in "${op.collection}": ${result.message}`,
            );
            errored++;
          }
        }
      } catch (err) {
        logger.error(`[ContentPackage] Error processing import operation ${op.id}:`, err);
        errored++;
      }
    }

    logger.info(
      `[ContentPackage] Import complete: ${imported} imported, ${skipped} skipped, ${errored} errors`,
    );

    // Emit webhook event (best-effort, non-blocking)
    try {
      const { eventBus } = await loadEventBusModule();
      eventBus.emit("content.import.completed", {
        tenantId: options.tenantId ?? "global",
        data: {
          planId,
          collectionCount: plan.summary?.total ?? plan.operations.length,
          entryCount: imported + skipped,
          imported,
          skipped,
          errored,
        },
      });
    } catch {
      /* event emission is best-effort */
    }

    return {
      success: errored === 0,
      message: `Import complete: ${imported} imported, ${skipped} skipped, ${errored} errors.`,
    };
  }

  /**
   * 🚪 Publication gate for an import plan.
   *
   * Import writes bypass every write lane that enforces the review workflow, so
   * the plan's publishing operations are gated here instead: the same
   * `assertPublishAllowed` call a normal create/update makes (admins and
   * collections without `gatePublication` keep their existing behaviour).
   *
   * The actor is resolved lazily — only once, and only when a gate actually
   * applies — and an unresolvable actor fails closed rather than skipping the
   * gate. A collection whose workflow absence is already known short-circuits
   * before the actor lookup and the workflow import.
   *
   * Returns a failure instead of throwing: the caller reports it as a rejected
   * import (nothing written), which keeps this path off the direct-`AppError`
   * ratchet that the handler layer owns.
   */
  private async assertImportPublishAllowed(
    plan: ImportPlan,
    tenantId: string | undefined,
    adapter: IDBAdapter,
    actorId: string | undefined,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    // Create: the incoming status is the one the entry lands in. Update: the
    // incoming status is the one the entry transitions to. Same test either way.
    const publishing = plan.operations.filter(
      (op) => (op.action === "create" || op.action === "update") && isPublishTransition(op.entry),
    );
    if (publishing.length === 0) return { ok: true };

    let actor: User | undefined;
    const resolveActor = async (): Promise<{ user?: User; error?: string }> => {
      if (actor) return { user: actor };
      if (!actorId) {
        return {
          error:
            "This import would publish content in a workflow-gated collection, but no importing user was provided",
        };
      }
      const resolved = await adapter.auth.getUserById(actorId as DatabaseId, {
        tenantId: tenantId as DatabaseId,
      });
      if (!resolved.success || !resolved.data) {
        return {
          error: `Import user "${actorId}" could not be resolved, so publishing into a workflow-gated collection cannot be authorized`,
        };
      }
      actor = resolved.data;
      return { user: actor };
    };

    for (const op of publishing) {
      if (workflowKnownAbsent(op.collection, tenantId)) continue;
      const { workflowService } = await loadWorkflowServiceModule();
      const resolution = await resolveActor();
      if (!resolution.user) {
        return { ok: false, message: resolution.error ?? "Import actor unavailable" };
      }
      try {
        await workflowService.assertPublishAllowed(
          op.collection,
          tenantId,
          resolution.user,
          op.action === "update" ? op.existingId : undefined,
        );
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    }
    return { ok: true };
  }

  // =========================================================================
  // JOB STATUS
  // =========================================================================

  /**
   * Returns the current status of a running import job.
   */
  public async getJobStatus(jobId: string, tenantId?: string): Promise<ImportJobStatus | null> {
    const db = (await loadDbModule()).getDb();
    if (!db || !db.system?.jobs) {
      return null;
    }

    try {
      const result = await db.system.jobs.getById(jobId as any);
      if (!result.success || !result.data) {
        return null;
      }
      const job = result.data;
      const payload = (job.payload as Record<string, unknown> | undefined) ?? {};
      const jobTenant = (job.tenantId ?? payload.tenantId) as string | undefined;
      if (tenantId && jobTenant && jobTenant !== tenantId && jobTenant !== "global") {
        return null;
      }
      const operations = payload.operations as unknown[] | undefined;
      return {
        jobId: String(job._id ?? jobId),
        status: job.status as ImportJobStatus["status"],
        progress: (job.progress as number) ?? 0,
        total: operations?.length ?? 0,
        processed: Math.round((((job.progress as number) ?? 0) / 100) * (operations?.length ?? 1)),
        errors: 0,
        startTime: String(job.createdAt ?? ""),
        estimatedCompletion: job.nextRunAt ? String(job.nextRunAt) : undefined,
        error: job.lastError,
      };
    } catch (err) {
      logger.error(`[ContentPackage] Failed to get job status for ${jobId}:`, err);
      return null;
    }
  }

  // =========================================================================
  // PRIVATE HELPERS
  // =========================================================================

  /**
   * Strips sensitive fields from an entry before export.
   */
  private sanitizeEntry(entry: Record<string, unknown>): Record<string, unknown> {
    return sanitizeExportRecord(entry);
  }

  /**
   * Adapters are keyed by collection id. A collection whose display name differs
   * from its id used to be queried by name and returned zero entries.
   */
  private collectionKey(col: Schema): string {
    return String(col._id ?? col.name ?? "unknown");
  }

  /** One filter definition for plan and run so their counts agree. */
  private buildExportFilter(
    options: ExportValidateOptions,
    tenantId: string,
  ): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    if (tenantId && tenantId !== "global") {
      filter.tenantId = tenantId;
    }
    if (options.filter) {
      Object.assign(filter, options.filter);
    }
    if (options.user !== undefined && !isAdmin(options.user)) {
      const effectivePublicationFilter = resolvePublicationFilter(
        { user: options.user, roles: options.roles },
        typeof filter.status === "string" ? filter.status : null,
      );
      applyPublicationToQuery(filter, effectivePublicationFilter);
    }
    return filter;
  }

  /**
   * Identifies relation/join fields in a collection schema.
   */
  private identifyRelationFields(col: Schema): Array<{ name: string; targetCollection: string }> {
    const relations: Array<{ name: string; targetCollection: string }> = [];
    if (!col.fields) return relations;

    for (const field of col.fields) {
      const f = field as Record<string, unknown>;
      // JoinField has a "join" property or "type" === "join"
      if (f.join || f.type === "join" || f.type === "relation") {
        const join = (f.join ?? f) as Record<string, unknown>;
        relations.push({
          name: String(f.name ?? f.key ?? ""),
          targetCollection: String(join.collection ?? join.targetCollection ?? join.target ?? ""),
        });
      }
      // Widget-based relation (e.g., reference widget)
      if (f.widget === "reference" || f.widget === "relation" || f.widget === "multi-reference") {
        relations.push({
          name: String(f.name ?? f.key ?? ""),
          targetCollection: String(f.collection ?? f.target ?? ""),
        });
      }
    }

    return relations;
  }

  /**
   * Extracts media references from a sanitized entry.
   */
  private extractMediaRefs(
    entry: Record<string, unknown>,
    mediaMap: Record<string, { url: string; alt?: string; mimeType?: string }>,
    _depth = 0,
  ): void {
    for (const [_key, value] of Object.entries(entry)) {
      if (typeof value === "string" && (value.startsWith("http") || value.startsWith("/media/"))) {
        if (!mediaMap[value]) {
          mediaMap[value] = { url: value };
        }
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string" && (item.startsWith("http") || item.startsWith("/media/"))) {
            if (!mediaMap[item]) mediaMap[item] = { url: item };
          } else if (item && typeof item === "object") {
            this.extractMediaRefs(item as Record<string, unknown>, mediaMap);
          }
        }
        continue;
      }
      if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        // Detect media objects with URL
        if (obj.url && typeof obj.url === "string") {
          const url = obj.url;
          if (!mediaMap[url]) {
            mediaMap[url] = {
              url,
              alt: typeof obj.alt === "string" ? obj.alt : undefined,
              mimeType: typeof obj.mimeType === "string" ? obj.mimeType : undefined,
            };
          }
        } else {
          // Recurse into nested objects
          this.extractMediaRefs(obj, mediaMap);
        }
      }
    }
  }

  /**
   * Extracts relation references from an entry for the relation map.
   */
  private extractRelations(
    entry: Record<string, unknown>,
    col: Schema,
    relationMap: Record<string, Record<string, string>>,
    depth: number,
  ): void {
    if (depth <= 0) return;

    const sourceId = String(entry._id ?? "");
    if (!sourceId) return;

    const relationFields = this.identifyRelationFields(col);
    if (!relationMap[sourceId]) {
      relationMap[sourceId] = {};
    }

    for (const relField of relationFields) {
      const value = entry[relField.name];
      if (typeof value === "string") {
        relationMap[sourceId][relField.name] = value;
      } else if (Array.isArray(value)) {
        relationMap[sourceId][relField.name] = JSON.stringify(
          value.filter((v) => typeof v === "string"),
        );
      }
    }
  }

  /**
   * Resolves an import operation by matching an entry against existing entries
   * using the identity resolution order:
   *   syncId → external source ID → natural key → manual conflict
   */
  private async resolveImportOperation(
    entry: Record<string, unknown>,
    colName: string,
    existingEntries: Record<string, unknown>[],
    strategy: DuplicateStrategy,
    _tenantId: string,
  ): Promise<ImportOperation> {
    const entryId = String(entry._id ?? `entry_${generateUUID()}`);

    // 1. syncId match
    if (entry.syncId && typeof entry.syncId === "string") {
      const match = existingEntries.find((e) => e.syncId === entry.syncId);
      if (match) {
        return this.resolveDuplicateAction(entryId, colName, entry, match, "syncId", strategy);
      }
    }

    // 2. External source ID match
    if (entry.externalId && typeof entry.externalId === "string") {
      const match = existingEntries.find(
        (e) => e.externalId === entry.externalId || e.sourceId === entry.externalId,
      );
      if (match) {
        return this.resolveDuplicateAction(entryId, colName, entry, match, "externalId", strategy);
      }
    }

    // 3. Natural key match (slug or name-based)
    if (entry.slug && typeof entry.slug === "string") {
      const match = existingEntries.find((e) => e.slug === entry.slug);
      if (match) {
        return this.resolveDuplicateAction(entryId, colName, entry, match, "naturalKey", strategy);
      }
    }
    if (entry.name && typeof entry.name === "string") {
      const match = existingEntries.find((e) => e.name === entry.name);
      if (match) {
        return this.resolveDuplicateAction(entryId, colName, entry, match, "naturalKey", strategy);
      }
    }

    // 4. No match found — create
    return {
      id: entryId,
      collection: colName,
      entry,
      action: "create",
      matchedBy: null,
    };
  }

  /**
   * Resolves the action to take when a duplicate is found based on the strategy.
   */
  private resolveDuplicateAction(
    entryId: string,
    colName: string,
    entry: Record<string, unknown>,
    existing: Record<string, unknown>,
    matchedBy: ImportOperation["matchedBy"],
    strategy: DuplicateStrategy,
  ): ImportOperation {
    switch (strategy) {
      case "skip":
        return {
          id: entryId,
          collection: colName,
          entry,
          action: "skip",
          matchedBy,
          existingId: String(existing._id ?? ""),
          reason: "Duplicate skipped per strategy.",
        };
      case "update":
        return {
          id: entryId,
          collection: colName,
          entry,
          action: "update",
          matchedBy,
          existingId: String(existing._id ?? ""),
        };
      case "create-copy":
        return {
          id: entryId,
          collection: colName,
          entry,
          action: "create",
          matchedBy,
          reason: "Creating copy per strategy.",
        };
      case "fail":
        return {
          id: entryId,
          collection: colName,
          entry,
          action: "conflict",
          matchedBy,
          existingId: String(existing._id ?? ""),
          reason: `Duplicate detected via ${matchedBy}: entry already exists.`,
        };
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton export
// ---------------------------------------------------------------------------

export const contentPackageService = new ContentPackageService();
