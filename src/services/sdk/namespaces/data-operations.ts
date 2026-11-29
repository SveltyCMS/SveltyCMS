/**
 * @file src/services/sdk/namespaces/data-operations.ts
 * @description Data operation namespaces for LocalCMS SDK.
 *
 * Provides zero-latency server-side wrappers around core data operation services:
 * config promotion, content transfer (import/export), schema migrations,
 * external importers, disaster-recovery backups, and cross-environment content sync.
 *
 * Each namespace follows the BaseNamespace + LocalApiOptions pattern for
 * multi-tenant isolation and consistent option passing.
 */

import { BaseNamespace } from "./misc-namespaces";
import type { IDBAdapter } from "@src/databases/db-interface";
import type { ContentPackage, DuplicateStrategy } from "@src/services/core/content-package-service";
import type { LocalApiOptions } from "./types";
import { lazyModule } from "@src/utils/lazy-module";

const getConfigServiceLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/services/core/config-service").then((m) => m.configService),
);
const getContentPackageServiceLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/services/core/content-package-service").then((m) => m.contentPackageService),
);
const getMigrationEngineLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/services/core/migration-engine").then((m) => m.MigrationEngine),
);
const getBackupServiceLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/services/core/backup-service").then((m) => m.backupService),
);
const getContentSyncServiceLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/services/core/content-sync-service").then((m) => m.contentSyncService),
);
const getSyncContentStateLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/content/index.server").then((m) => m.syncContentState),
);
const getContentServiceLazy = /* @__PURE__ */ lazyModule(() =>
  import("@src/content/engine.server").then((m) => m.contentService),
);

/** The job-queue sentinel is not a user and must never be used as an actor. */
const SYSTEM_ACTOR_SENTINEL = "system";

/**
 * Normalise an explicit actor id. Empty strings and the system sentinel are
 * not identities.
 */
function normalizeActorId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id.length > 0 && id !== SYSTEM_ACTOR_SENTINEL ? id : undefined;
}

/**
 * Extract a usable actor id from an SDK caller identity.
 *
 * `LocalApiOptions.user` is the identity the namespace layer already receives —
 * the collection write lane refuses a write without it — so it is the established
 * way to name a caller here. `id` covers a serialized session.
 */
function callerUserIdOf(user: unknown): string | undefined {
  if (!user || typeof user !== "object") return undefined;
  const record = user as { _id?: unknown; id?: unknown };
  return normalizeActorId(record._id) ?? normalizeActorId(record.id);
}

/**
 * Resolve the actor an import runs as.
 *
 * Explicit ids win (call params, then options), otherwise the caller's SDK
 * identity is used. There is deliberately no `"system"` fallback: `applyImport`'s
 * publication gate fails closed on a missing actor, and the sentinel is not a
 * resolvable user, so defaulting to it only turns a clear "no importing user"
 * rejection into a confusing "could not be resolved" one.
 */
function resolveImportActorId(
  paramsUserId: string | undefined,
  options: LocalApiOptions & { userId?: string },
): string | undefined {
  return (
    normalizeActorId(paramsUserId) ??
    normalizeActorId(options.userId) ??
    callerUserIdOf(options.user)
  );
}

// ---------------------------------------------------------------------------
// Configuration Namespace
// ---------------------------------------------------------------------------

/**
 * Wraps ConfigService for zero-latency config promotion operations.
 *
 * Methods: getStatus, performExport, performImport
 */
export class ConfigurationNamespace extends BaseNamespace {
  constructor(_dbAdapter: IDBAdapter) {
    super(_dbAdapter);
  }

  async getStatus(options: LocalApiOptions = {}) {
    const configService = await getConfigServiceLazy();
    return configService.getStatus(options.tenantId as string | undefined);
  }

  async performExport(params: { uuids?: string[] }, options: LocalApiOptions = {}) {
    const configService = await getConfigServiceLazy();
    return configService.performExport({
      uuids: params.uuids,
      tenantId: options.tenantId as string | undefined,
    });
  }

  async performImport(options: LocalApiOptions = {}) {
    const configService = await getConfigServiceLazy();
    return configService.performImport({
      tenantId: options.tenantId as string | undefined,
    });
  }
}

// ---------------------------------------------------------------------------
// Content Transfer Namespace (Export + Import)
// ---------------------------------------------------------------------------

/**
 * Wraps ContentPackageService for zero-latency content import/export.
 *
 * Export flow:  validateExport → planExport → runExport
 * Import flow:  validateImport → planImport → applyImport
 */
export class ContentTransferNamespace extends BaseNamespace {
  constructor(_dbAdapter: IDBAdapter) {
    super(_dbAdapter);
  }

  async validateExport(
    params: {
      collections?: string[];
      filter?: Record<string, unknown>;
      locale?: string;
      relationDepth?: number;
      includeMedia?: boolean;
      userId?: string;
    },
    options: LocalApiOptions = {},
  ) {
    const contentPackageService = await getContentPackageServiceLazy();
    return contentPackageService.validateExport({
      collections: params.collections,
      filter: params.filter,
      locale: params.locale,
      relationDepth: params.relationDepth,
      includeMedia: params.includeMedia,
      tenantId: options.tenantId as string,
      userId: params.userId ?? "system",
    });
  }

  async planExport(
    params: {
      collections?: string[];
      filter?: Record<string, unknown>;
      locale?: string;
      relationDepth?: number;
      includeMedia?: boolean;
      userId?: string;
    },
    options: LocalApiOptions = {},
  ) {
    const contentPackageService = await getContentPackageServiceLazy();
    return contentPackageService.planExport({
      collections: params.collections,
      filter: params.filter,
      locale: params.locale,
      relationDepth: params.relationDepth,
      includeMedia: params.includeMedia,
      tenantId: options.tenantId as string,
      userId: params.userId ?? "system",
    });
  }

  async runExport(
    params: {
      collections?: string[];
      filter?: Record<string, unknown>;
      locale?: string;
      relationDepth?: number;
      includeMedia?: boolean;
      userId?: string;
    },
    options: LocalApiOptions = {},
  ) {
    const contentPackageService = await getContentPackageServiceLazy();
    return contentPackageService.runExport({
      collections: params.collections,
      filter: params.filter,
      locale: params.locale,
      relationDepth: params.relationDepth,
      includeMedia: params.includeMedia,
      tenantId: options.tenantId as string,
      userId: params.userId ?? "system",
    });
  }

  async validateImport(pkg: Record<string, unknown>, options: LocalApiOptions = {}) {
    const contentPackageService = await getContentPackageServiceLazy();
    return contentPackageService.validateImport(pkg as any, {
      tenantId: options.tenantId as string,
      userId: (options as any).userId ?? "system",
    });
  }

  async planImport(
    pkg: Record<string, unknown>,
    params: {
      duplicateStrategy?: string;
      userId?: string;
    } = {},
    options: LocalApiOptions & { userId?: string } = {},
  ) {
    const contentPackageService = await getContentPackageServiceLazy();
    const userId = resolveImportActorId(params.userId, options);
    return contentPackageService.planImport(pkg as unknown as ContentPackage, {
      duplicateStrategy: params.duplicateStrategy as DuplicateStrategy | undefined,
      tenantId: options.tenantId as string,
      ...(userId ? { userId } : {}),
    });
  }

  async applyImport(planId: string, options: LocalApiOptions & { userId?: string } = {}) {
    const contentPackageService = await getContentPackageServiceLazy();
    const userId = resolveImportActorId(undefined, options);
    return contentPackageService.applyImport(planId, {
      tenantId: options.tenantId as string,
      ...(userId ? { userId } : {}),
    });
  }

  async getJobStatus(jobId: string) {
    const contentPackageService = await getContentPackageServiceLazy();
    return contentPackageService.getJobStatus(jobId);
  }
}

// ---------------------------------------------------------------------------
// Migration Namespace
// ---------------------------------------------------------------------------

/**
 * Wraps MigrationEngine for zero-latency schema migration operations.
 *
 * Methods: createPlan, applyMigration, verifyMigration, getStatus, getHistory
 */
export class MigrationNamespace extends BaseNamespace {
  constructor(_dbAdapter: IDBAdapter) {
    super(_dbAdapter);
  }

  async createPlan(codeSchema: any) {
    const MigrationEngine = await getMigrationEngineLazy();
    return MigrationEngine.createPlan(codeSchema);
  }

  async applyMigration(
    plan: any,
    codeSchema: any,
    params: { confirmed?: boolean; appliedBy?: string } = {},
  ) {
    const MigrationEngine = await getMigrationEngineLazy();
    return MigrationEngine.applyMigration(plan, codeSchema, {
      confirmed: params.confirmed,
      appliedBy: params.appliedBy,
    });
  }

  async verifyMigration(codeSchema: any, planId: string) {
    const MigrationEngine = await getMigrationEngineLazy();
    return MigrationEngine.verifyMigration(codeSchema, planId);
  }

  async getStatus(collectionId?: string) {
    const MigrationEngine = await getMigrationEngineLazy();
    return MigrationEngine.getStatus(collectionId);
  }

  async getHistory(collectionId?: string) {
    const MigrationEngine = await getMigrationEngineLazy();
    return MigrationEngine.getHistory(collectionId);
  }
}

// ---------------------------------------------------------------------------
// Importers Namespace
// ---------------------------------------------------------------------------

/**
 * Wraps external importer source listing.
 * Actual import operations delegate to the Smart Importer plugin.
 */
export class ImportersNamespace extends BaseNamespace {
  constructor(_dbAdapter: IDBAdapter) {
    super(_dbAdapter);
  }

  /**
   * Lists supported external import sources and their format capabilities.
   */
  listSources() {
    return {
      sources: [
        {
          id: "wordpress",
          name: "WordPress",
          formats: ["wxr", "xml"],
          description: "WordPress WXR export files",
        },
        { id: "drupal", name: "Drupal", formats: ["json"], description: "Drupal JSON:API exports" },
        {
          id: "directus",
          name: "Directus",
          formats: ["json"],
          description: "Directus JSON exports",
        },
        { id: "strapi", name: "Strapi", formats: ["json"], description: "Strapi JSON exports" },
        {
          id: "payload",
          name: "Payload CMS",
          formats: ["json"],
          description: "Payload CMS JSON exports",
        },
        {
          id: "sveltycms",
          name: "SveltyCMS",
          formats: ["ndjson"],
          description: "SveltyCMS content packages",
        },
        { id: "csv", name: "CSV", formats: ["csv"], description: "Comma-separated values" },
        {
          id: "json",
          name: "Generic JSON",
          formats: ["json"],
          description: "Flat or nested JSON arrays",
        },
      ],
    };
  }
}

// ---------------------------------------------------------------------------
// Backup Namespace
// ---------------------------------------------------------------------------

/**
 * Wraps BackupService for zero-latency disaster recovery operations.
 *
 * Methods: createBackup, validateBackup, createRestorePlan, restoreBackup, listBackups
 */
export class BackupNamespace extends BaseNamespace {
  constructor(_dbAdapter: IDBAdapter) {
    super(_dbAdapter);
  }

  async createBackup(
    params: {
      userId?: string;
      includeMedia?: boolean;
      encrypt?: boolean;
      encryptionKey?: string;
      label?: string;
      background?: boolean;
    },
    options: LocalApiOptions = {},
  ) {
    const backupService = await getBackupServiceLazy();
    return backupService.createBackup({
      tenantId: options.tenantId as string,
      userId: params.userId ?? "system",
      includeMedia: params.includeMedia ?? false,
      encryptionKey: params.encrypt ? params.encryptionKey : undefined,
      label: params.label,
      background: params.background,
    });
  }

  async validateBackup(backupPath: string) {
    const backupService = await getBackupServiceLazy();
    return backupService.validateBackup(backupPath);
  }

  async createRestorePlan(
    backupPath: string,
    params: {
      collections?: string[];
      decryptionKey?: string;
    } = {},
    options: LocalApiOptions = {},
  ) {
    const backupService = await getBackupServiceLazy();
    return backupService.createRestorePlan(backupPath, {
      tenantId: options.tenantId as string,
      collections: params.collections,
      decryptionKey: params.decryptionKey,
    });
  }

  async restoreBackup(
    backupPath: string,
    params: {
      confirmed: boolean;
      userId?: string;
      superAdminOverride?: boolean;
      decryptionKey?: string;
      collections?: string[];
      background?: boolean;
    },
    options: LocalApiOptions = {},
  ) {
    const backupService = await getBackupServiceLazy();
    return backupService.restoreBackup(backupPath, {
      confirmed: params.confirmed,
      tenantId: options.tenantId as string,
      userId: params.userId ?? "system",
      superAdminOverride: params.superAdminOverride ?? false,
      decryptionKey: params.decryptionKey,
      collections: params.collections,
      background: params.background,
    });
  }

  async listBackups(options: LocalApiOptions = {}) {
    const backupService = await getBackupServiceLazy();
    return backupService.listBackups(options.tenantId as string | undefined);
  }

  async getJobStatus(jobId: string) {
    const backupService = await getBackupServiceLazy();
    return backupService.getJobStatus(jobId);
  }
}

// ---------------------------------------------------------------------------
// Content Sync Namespace
// ---------------------------------------------------------------------------

/**
 * Wraps ContentSyncService for zero-latency cross-environment content sync.
 *
 * Methods: listChannels, createChannel, updateChannel, deleteChannel,
 *          createSyncPlan, pushContent, pullContent, getJobStatus
 */
// ---------------------------------------------------------------------------
// Content Structure Namespace (Collection Builder organizational tree)
// ---------------------------------------------------------------------------

/**
 * Zero-latency wrappers for GUI structure saves (DB + manifest + SSE).
 * Used by Collection Builder remotes and form actions.
 */
export class ContentStructureNamespace extends BaseNamespace {
  constructor(_dbAdapter: IDBAdapter) {
    super(_dbAdapter);
  }

  async saveGuiStructure(
    operations: import("@src/content/types").ContentNodeOperation[],
    options: LocalApiOptions = {},
  ) {
    const syncContentState = await getSyncContentStateLazy();
    return syncContentState({
      reason: "gui-save",
      tenantId: options.tenantId ?? null,
      adapter: this._dbAdapter,
      operations,
    });
  }

  async getFlatStructure(options: LocalApiOptions = {}) {
    const contentService = await getContentServiceLazy();
    return contentService.getContentStructureFromDatabase(
      "flat",
      options.tenantId ?? null,
      this._dbAdapter,
    );
  }
}

export class ContentSyncNamespace extends BaseNamespace {
  constructor(_dbAdapter: IDBAdapter) {
    super(_dbAdapter);
  }

  async listChannels(options: LocalApiOptions = {}) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.listChannels(options.tenantId as string | undefined);
  }

  async createChannel(config: {
    label: string;
    source: any;
    target: any;
    collections: string[];
    direction?: string;
    enabled?: boolean;
    anonymizeOnPull?: boolean;
    conflictStrategy?: string;
  }) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.createChannel(config as any);
  }

  async updateChannel(channelId: string, updates: Record<string, unknown>) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.updateChannel(channelId, updates as any);
  }

  async deleteChannel(channelId: string) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.deleteChannel(channelId);
  }

  async createSyncPlan(
    channelId: string,
    params: {
      locale?: string;
      relationDepth?: number;
      includeMedia?: boolean;
      userId?: string;
    } = {},
  ) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.createSyncPlan(channelId, params as any);
  }

  async pushContent(
    channelId: string,
    params: {
      adminConfirmation?: boolean;
      confirmed?: boolean;
      userId?: string;
      locale?: string;
      relationDepth?: number;
      includeMedia?: boolean;
    } = {},
  ) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.pushContent(channelId, params as any);
  }

  async pullContent(
    channelId: string,
    params: {
      anonymize?: boolean;
      userId?: string;
      locale?: string;
      relationDepth?: number;
      includeMedia?: boolean;
    } = {},
  ) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.pullContent(channelId, params as any);
  }

  async getJobStatus(jobId: string) {
    const contentSyncService = await getContentSyncServiceLazy();
    return contentSyncService.getJobStatus(jobId);
  }
}
