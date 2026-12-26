/**
 * @file src/databases/mongodb/content-module.ts
 * @description Consolidated Content module for MongoDB.
 * Merges nodes, drafts, revisions, and structure trees into a single domain module.
 */

import { DatabaseModule } from "../core/base-adapter";
import type {
  IContentAdapter,
  DatabaseId,
  EntityCreate,
  ContentNode,
  ContentDraft,
  ContentRevision,
  DraftQueryOptions,
  DraftUpsertInput,
  PaginationOptions,
  BaseQueryOptions,
  DatabaseResult,
  PaginatedResult,
  QueryFilter,
} from "../db-interface";
import type { MongoAdapterCore } from "./adapter-core";
import { MongoCrudMethods } from "./crud-methods";
import { CacheCategory, invalidateCategoryCache, withCache } from "./mongodb-cache-utils";
import { createDatabaseError, generateId, normalizeId, processDates } from "./mongodb-utils";
import { assertTenantContext, safeQuery } from "@src/utils/security/safe-query";
import { logger } from "@utils/logger";
import type { Model, QueryFilter as MongoQueryFilter } from "mongoose";
import { contentStructureSchema, draftSchema, revisionSchema } from "./schema";
import { nowISODateString } from "@utils/date";

/** Autosave history kept per (contentId, authorId); older versions are pruned. */
const DRAFT_RETENTION_LIMIT = 20;

/**
 * Converts a flat array of content nodes into a nested tree.
 */
function buildTree(nodes: ContentNode[]): ContentNode[] {
  const nodeMap = new Map<string, ContentNode>();
  const roots: ContentNode[] = [];

  for (const node of nodes) {
    const nodeId = typeof node._id === "string" ? node._id : String(node._id);
    nodeMap.set(nodeId, { ...node, children: [] });
  }

  for (const node of nodeMap.values()) {
    if (node.parentId) {
      const parentId = typeof node.parentId === "string" ? node.parentId : String(node.parentId);
      const parent = nodeMap.get(parentId);
      if (parent) {
        parent.children?.push(node);
      } else {
        logger.warn(
          `[buildTree] Parent ${parentId} not found for node ${node._id}, treating as root`,
        );
        roots.push(node);
      }
    } else {
      roots.push(node);
    }
  }

  return roots;
}

export class MongoContentModule
  extends DatabaseModule<MongoAdapterCore>
  implements IContentAdapter
{
  private _nodesRepo: MongoCrudMethods<ContentNode> | null = null;
  private _draftsRepo: MongoCrudMethods<ContentDraft> | null = null;
  private _revisionsRepo: MongoCrudMethods<ContentRevision> | null = null;

  private async _ensureRepos() {
    if (this._nodesRepo && this._draftsRepo && this._revisionsRepo) {
      return {
        nodesRepo: this._nodesRepo,
        draftsRepo: this._draftsRepo,
        revisionsRepo: this._revisionsRepo,
      };
    }

    const nodeModel = (this.adapter as any)._getOrCreateModel(
      "system_content_structure",
      contentStructureSchema,
    );
    const draftModel = (this.adapter as any)._getOrCreateModel("content_drafts", draftSchema);
    const revisionModel = (this.adapter as any)._getOrCreateModel(
      "content_revisions",
      revisionSchema,
    );

    this._nodesRepo = new MongoCrudMethods(nodeModel, this.adapter);
    this._draftsRepo = new MongoCrudMethods(draftModel, this.adapter);
    this._revisionsRepo = new MongoCrudMethods(revisionModel, this.adapter);

    return {
      nodesRepo: this._nodesRepo,
      draftsRepo: this._draftsRepo,
      revisionsRepo: this._revisionsRepo,
    };
  }

  // ─── Draft Operations ────────────────────────────────────────────────────────
  drafts = {
    create: async (
      draft: EntityCreate<ContentDraft>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentDraft>> => {
      const { draftsRepo } = await this._ensureRepos();
      return draftsRepo.insert(draft as any, options);
    },
    createMany: async (drafts: EntityCreate<ContentDraft>[], options?: BaseQueryOptions) => {
      const { draftsRepo } = await this._ensureRepos();
      return draftsRepo.insertMany(drafts, options);
    },
    update: async (draftId: DatabaseId, data: unknown, options?: BaseQueryOptions) => {
      const { draftsRepo } = await this._ensureRepos();
      // Patch semantics, matching the SQL adapters: the caller passes the draft
      // fields to change (`{ data }` is one of them), never a wrapper object.
      // Wrapping here turned `{ version: 2 }` into a rewrite of the `data` blob.
      return draftsRepo.update(draftId, data as never, options);
    },
    publish: async (draftId: DatabaseId, options?: BaseQueryOptions) =>
      this.drafts.publishMany([draftId], options).then((res) => ({ ...res, data: undefined })),
    publishMany: async (
      draftIds: DatabaseId[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<{ publishedCount: number }>> => {
      try {
        assertTenantContext(options, "content.drafts.publishMany");
        if (draftIds.length === 0) {
          return { success: true, data: { publishedCount: 0 } };
        }
        const { draftsRepo } = await this._ensureRepos();
        const secureFilter = safeQuery(
          { _id: { $in: draftIds } } as Record<string, unknown>,
          options?.tenantId as string,
          {
            systemScope: options?.systemScope,
            bypassSafeQuery: options?.bypassSafeQuery,
            includeDeleted: true,
          },
        );
        // `status` is an enum of draft|review|archived — the old value ("publish")
        // was not a member, so publishing a draft could never persist.
        const result = await draftsRepo.model.updateMany(secureFilter as any, {
          $set: { status: "archived" },
        });
        return { success: true, data: { publishedCount: result.modifiedCount } };
      } catch (error) {
        return {
          success: false,
          message: "Failed to publish drafts.",
          error: createDatabaseError(
            error,
            "DRAFT_BULK_PUBLISH_ERROR",
            "Failed to publish drafts.",
          ),
        };
      }
    },
    getForContent: async (
      contentId: DatabaseId,
      options?: PaginationOptions & DraftQueryOptions,
    ): Promise<DatabaseResult<PaginatedResult<ContentDraft>>> => {
      try {
        const { draftsRepo } = await this._ensureRepos();
        const { page = 1, pageSize = 10 } = options || {};
        const query = {
          contentId,
          ...(options?.authorId ? { authorId: String(options.authorId) } : {}),
        } as unknown as QueryFilter<ContentDraft>;
        const queryOptions = { tenantId: options?.tenantId };

        const [itemsRes, totalRes] = await Promise.all([
          draftsRepo.findMany(query, {
            ...queryOptions,
            offset: (page - 1) * pageSize,
            limit: pageSize,
            sort: { version: -1 },
          } as any),
          draftsRepo.count(query, queryOptions),
        ]);

        if (!itemsRes.success) {
          return { success: false, message: itemsRes.message, error: itemsRes.error };
        }
        if (!totalRes.success) {
          return { success: false, message: totalRes.message, error: totalRes.error };
        }

        return {
          success: true,
          data: {
            items: itemsRes.data,
            total: totalRes.data,
            page,
            pageSize,
            hasNextPage: page * pageSize < totalRes.data,
            hasPreviousPage: page > 1,
          },
        };
      } catch (error) {
        return {
          success: false,
          message: "Failed to fetch drafts for content.",
          error: createDatabaseError(
            error,
            "DRAFT_FETCH_ERROR",
            "Failed to fetch drafts for content.",
          ),
        };
      }
    },
    /** Newest draft for one entry, tenant + optional author scoped. */
    getLatestForContent: async (
      contentId: DatabaseId,
      options?: DraftQueryOptions,
    ): Promise<DatabaseResult<ContentDraft | null>> => {
      try {
        const latest = await this._latestDraft(
          {
            contentId,
            ...(options?.authorId ? { authorId: String(options.authorId) } : {}),
          },
          options,
          { version: -1 },
        );
        return { success: true, data: latest };
      } catch (error) {
        return {
          success: false,
          message: "Failed to fetch the latest draft.",
          error: createDatabaseError(
            error,
            "DRAFT_FETCH_ERROR",
            "Failed to fetch the latest draft.",
          ),
        };
      }
    },
    /** Newest draft written by one author in a collection (optionally new-entry only). */
    getLatestForCollection: async (
      collectionId: DatabaseId,
      authorId: DatabaseId,
      options?: DraftQueryOptions,
    ): Promise<DatabaseResult<ContentDraft | null>> => {
      try {
        const latest = await this._latestDraft(
          { collectionId, authorId: String(authorId) },
          options,
          { updatedAt: -1 },
        );
        return { success: true, data: latest };
      } catch (error) {
        return {
          success: false,
          message: "Failed to fetch the latest collection draft.",
          error: createDatabaseError(
            error,
            "DRAFT_FETCH_ERROR",
            "Failed to fetch the latest collection draft.",
          ),
        };
      }
    },
    /**
     * Autosave sink: bump the newest draft for (contentId, authorId) or insert
     * version 1, then prune versions beyond the retention window.
     */
    upsertDraft: async (
      draft: DraftUpsertInput,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentDraft>> => {
      try {
        const { draftsRepo } = await this._ensureRepos();
        const authorId = String(draft.authorId);
        const tenantId = draft.tenantId ?? options?.tenantId;
        const tenantOptions = { ...options, tenantId };
        const hasLiveEntry = draft.contentId !== undefined && draft.contentId !== null;
        const contentId = hasLiveEntry ? String(draft.contentId) : generateId();
        const collectionId = draft.collectionId != null ? String(draft.collectionId) : null;
        const status = draft.status ?? "draft";

        const existing = await this._latestDraft({ contentId, authorId }, tenantOptions, {
          version: -1,
        });

        if (existing) {
          const version = Number(existing.version ?? 0) + 1;
          const updated = await draftsRepo.update(
            existing._id,
            { data: draft.data, version, status, collectionId } as never,
            { tenantId },
          );
          if (!updated.success) return updated;
          await this._pruneDraftVersions(contentId, authorId, version, tenantOptions);
          return updated;
        }

        const inserted = await draftsRepo.insert(
          {
            ...(hasLiveEntry ? {} : { _id: contentId }),
            contentId,
            collectionId,
            data: draft.data,
            version: 1,
            status,
            authorId,
          } as unknown as EntityCreate<ContentDraft>,
          { tenantId },
        );
        return inserted;
      } catch (error) {
        return {
          success: false,
          message: "Failed to upsert the draft.",
          error: createDatabaseError(error, "DRAFT_UPSERT_ERROR", "Failed to upsert the draft."),
        };
      }
    },
    /** Remove every draft for an entry, optionally narrowed to one author. */
    deleteForContent: async (
      contentId: DatabaseId,
      options?: DraftQueryOptions,
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      try {
        const { draftsRepo } = await this._ensureRepos();
        const query = {
          contentId,
          ...(options?.authorId ? { authorId: String(options.authorId) } : {}),
          ...(options?.kind === "new" ? { "data.__draft.kind": "new" } : {}),
        } as unknown as QueryFilter<ContentDraft>;
        const res = await draftsRepo.deleteMany(query, {
          permanent: true,
          tenantId: options?.tenantId,
        });
        if (!res.success) {
          return { success: false, message: res.message, error: res.error };
        }
        return { success: true, data: { deletedCount: res.data?.deletedCount ?? 0 } };
      } catch (error) {
        return {
          success: false,
          message: "Failed to delete drafts for content.",
          error: createDatabaseError(
            error,
            "DRAFT_DELETE_ERROR",
            "Failed to delete drafts for content.",
          ),
        };
      }
    },
    restore: async (draftId: DatabaseId, options?: BaseQueryOptions) => {
      const { draftsRepo } = await this._ensureRepos();
      const res = await draftsRepo.restore(draftId, options);
      return res.success ? { success: true as const, data: undefined } : res;
    },
    delete: async (draftId: DatabaseId, options?: BaseQueryOptions) => {
      const { draftsRepo } = await this._ensureRepos();
      return draftsRepo.delete(draftId, options);
    },
    deleteMany: async (draftIds: DatabaseId[], options?: BaseQueryOptions) => {
      const { draftsRepo } = await this._ensureRepos();
      const res = await draftsRepo.deleteMany({ _id: { $in: draftIds } } as any, {
        ...options,
        permanent: true,
      });
      if (res.success) {
        return {
          success: true as const,
          data: { deletedCount: res.data?.deletedCount || 0 },
        };
      }
      return {
        success: false as const,
        message: res.message,
        error: res.error,
      };
    },
  };

  /** Newest draft matching `query`, tenant-scoped through the repo's safeQuery. */
  private async _latestDraft(
    query: Record<string, unknown>,
    options: DraftQueryOptions | undefined,
    sort: Record<string, 1 | -1>,
  ): Promise<ContentDraft | null> {
    const { draftsRepo } = await this._ensureRepos();
    const scoped = {
      ...query,
      ...(options?.kind === "new" ? { "data.__draft.kind": "new" } : {}),
    } as unknown as QueryFilter<ContentDraft>;
    const res = await draftsRepo.findMany(scoped, {
      tenantId: options?.tenantId,
      limit: 1,
      sort: sort as never,
    });
    if (!res.success) {
      throw new Error(res.message ?? "Draft lookup failed");
    }
    return res.data?.[0] ?? null;
  }

  /** Keep the newest `DRAFT_RETENTION_LIMIT` versions for one author + entry. */
  private async _pruneDraftVersions(
    contentId: string,
    authorId: string,
    latestVersion: number,
    options?: BaseQueryOptions,
  ): Promise<void> {
    const cutoff = latestVersion - DRAFT_RETENTION_LIMIT;
    if (cutoff < 1) return;
    const { draftsRepo } = await this._ensureRepos();
    await draftsRepo.deleteMany(
      { contentId, authorId, version: { $lt: cutoff } } as unknown as QueryFilter<ContentDraft>,
      { permanent: true, tenantId: options?.tenantId },
    );
  }

  // ─── Node / Structure Operations ─────────────────────────────────────────────
  nodes = {
    getStructure: async (
      mode: "flat" | "nested" = "flat",
      options: {
        filter?: Partial<ContentNode>;
        tenantId?: string | null;
        bypassCache?: boolean;
        systemScope?: import("../system-tenant-scope").SystemTenantScope;
        bypassSafeQuery?: boolean;
      } = {},
    ): Promise<DatabaseResult<ContentNode[]>> => {
      const {
        filter = {},
        tenantId,
        bypassCache = false,
        systemScope,
        bypassSafeQuery = false,
      } = options;

      assertTenantContext(
        {
          tenantId: tenantId !== undefined ? tenantId : filter.tenantId,
          systemScope,
          bypassSafeQuery,
        },
        "content.nodes.getStructure",
      );

      const filterKey = JSON.stringify(filter);
      const cacheKey = `content:structure:${mode}:${tenantId}:${filterKey}`;

      const fetchData = async (): Promise<DatabaseResult<ContentNode[]>> => {
        const { nodesRepo } = await this._ensureRepos();
        const fetchOptions: {
          tenantId?: string | null;
          systemScope?: import("../system-tenant-scope").SystemTenantScope;
          bypassSafeQuery?: boolean;
        } = {
          systemScope,
          bypassSafeQuery,
        };
        if (options.tenantId !== undefined) {
          fetchOptions.tenantId = tenantId;
        } else if (filter.tenantId !== undefined) {
          fetchOptions.tenantId = filter.tenantId;
        }
        const result = await nodesRepo.findMany(filter, fetchOptions as any);
        if (!result.success) {
          return result;
        }

        if (mode === "flat") {
          return result;
        }

        return { success: true, data: buildTree(result.data) };
      };

      if (bypassCache) {
        return fetchData();
      }

      return withCache(cacheKey, fetchData, { category: CacheCategory.CONTENT });
    },

    upsertContentStructureNode: async (
      node: EntityCreate<ContentNode>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentNode>> => {
      const tenantId = options?.tenantId ?? (node as { tenantId?: DatabaseId | null }).tenantId;
      assertTenantContext({ ...options, tenantId }, "content.nodes.upsertContentStructureNode");
      const { nodesRepo } = await this._ensureRepos();
      const filter = {
        path: node.path,
        ...(tenantId !== undefined ? { tenantId } : {}),
      } as QueryFilter<ContentNode>;
      const res = await nodesRepo.upsert(filter, node, { ...options, tenantId });
      if (res.success) await invalidateCategoryCache(CacheCategory.CONTENT);
      return res;
    },

    create: async (node: EntityCreate<ContentNode>): Promise<DatabaseResult<ContentNode>> => {
      try {
        const { nodesRepo } = await this._ensureRepos();
        const { path, parentId } = node;
        const normalizedParentId = normalizeId(parentId);

        const secureFilter = safeQuery({ path } as any, node.tenantId as string, {
          includeDeleted: true,
        }) as MongoQueryFilter<ContentNode>;

        const result = await nodesRepo.model
          .findOneAndUpdate(
            secureFilter,
            {
              $set: {
                ...node,
                parentId: normalizedParentId,
                updatedAt: nowISODateString() as any,
              },
              $setOnInsert: {
                createdAt: nowISODateString() as any,
                ...(node.tenantId != null ? { tenantId: node.tenantId } : {}),
              },
            },
            {
              returnDocument: "after",
              upsert: true,
              runValidators: true,
              setDefaultsOnInsert: true,
            },
          )
          .lean()
          .exec();

        await invalidateCategoryCache(CacheCategory.CONTENT);
        return { success: true, data: processDates(result) as ContentNode };
      } catch (error) {
        return {
          success: false,
          message: "Failed to upsert content structure node.",
          error: createDatabaseError(
            error,
            "NODE_UPSERT_ERROR",
            "Failed to upsert content structure node.",
          ),
        };
      }
    },

    createMany: async (nodes: EntityCreate<ContentNode>[]) => {
      const validNodes = nodes
        .filter((n) => n.path)
        .map((n) => ({ path: n.path as string, changes: n as any }));
      return this.nodes.bulkUpdate(validNodes);
    },

    update: async (path: string, changes: Partial<ContentNode>) => {
      const res = await this.nodes.bulkUpdate([{ path, changes: changes as any }]);
      if (res.success) {
        if (res.data && res.data[0]) {
          return { success: true as const, data: res.data[0] };
        }
        return {
          success: false as const,
          message: "Update failed",
          error: createDatabaseError(
            new Error("Update failed"),
            "NODE_UPDATE_ERROR",
            "Update failed",
          ),
        };
      }
      return {
        success: false as const,
        message: res.message || "Update failed",
        error: res.error,
      };
    },

    bulkUpdate: async (
      updates: Array<{
        path: string;
        id?: string;
        changes: Partial<ContentNode>;
      }>,
      options: {
        tenantId?: string | null;
        systemScope?: import("../system-tenant-scope").SystemTenantScope;
        bypassCache?: boolean;
      } = {},
    ): Promise<DatabaseResult<ContentNode[]>> => {
      if (updates.length === 0) {
        return { success: true, data: [] };
      }
      try {
        const { nodesRepo } = await this._ensureRepos();
        const operations = updates.map(({ path, id, changes }) => {
          const tenantId = options.tenantId ?? (changes as any).tenantId;
          const { _id, createdAt: _createdAt, ...safeChanges } = changes;
          const normalizedChanges = { ...safeChanges } as Partial<ContentNode>;

          if ("parentId" in normalizedChanges) {
            const originalParentId = normalizedChanges.parentId;
            const normalizedParentId = normalizeId(originalParentId);
            normalizedChanges.parentId = normalizedParentId as DatabaseId;
          }

          const targetId = id || _id;
          const baseFilter: Record<string, unknown> = { path };
          if (tenantId != null && tenantId !== undefined) {
            baseFilter.tenantId = tenantId;
          }

          const secureFilter = safeQuery(baseFilter as any, tenantId, {
            systemScope: options?.systemScope,
            includeDeleted: true,
            bypassSafeQuery: (options as any)?.bypassSafeQuery,
          }) as MongoQueryFilter<ContentNode>;

          const setOnInsert: Record<string, unknown> = {
            createdAt: nowISODateString() as any,
          };
          if (targetId) {
            setOnInsert._id = targetId;
          } else {
            setOnInsert._id = generateId();
          }
          if (tenantId != null && tenantId !== undefined) {
            setOnInsert.tenantId = tenantId;
          }

          delete (normalizedChanges as any).tenantId;

          return {
            updateOne: {
              filter: secureFilter,
              update: {
                $set: {
                  ...normalizedChanges,
                  updatedAt: nowISODateString() as any,
                },
                $setOnInsert: setOnInsert,
              },
              upsert: true,
            },
          };
        });

        await nodesRepo.model.collection.bulkWrite(operations as any, { ordered: false });
        await invalidateCategoryCache(CacheCategory.CONTENT);

        return {
          success: true,
          data: processDates(updates.map((u) => ({ ...u.changes, path: u.path }) as ContentNode)),
        };
      } catch (error) {
        return {
          success: false,
          message: "Failed to perform bulk update on nodes.",
          error: createDatabaseError(
            error,
            "NODE_BULK_UPDATE_ERROR",
            "Failed to perform bulk update on nodes.",
          ),
        };
      }
    },

    reorder: async (updates: Array<{ path: string; newOrder: number }>) => {
      const bulkUpdates = updates.map((u) => ({
        path: u.path,
        changes: { order: u.newOrder } as any,
      }));
      return this.nodes.bulkUpdate(bulkUpdates);
    },

    reorderStructure: async (
      items: Array<{
        id: string;
        parentId: string | null;
        order: number;
        path: string;
      }>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>> => {
      try {
        assertTenantContext(options, "content.nodes.reorderStructure");
        const { nodesRepo } = await this._ensureRepos();
        const modelWithReorder = nodesRepo.model as Model<ContentNode> & {
          reorderStructure(
            items: unknown[],
            tenantIdOrOptions?: string | BaseQueryOptions,
          ): Promise<DatabaseResult<void>>;
        };

        const result = await modelWithReorder.reorderStructure(items, options);
        if (!result.success) {
          return {
            success: false,
            message: result.message || "Reorder failed",
            error: result.error,
          };
        }
        await invalidateCategoryCache(CacheCategory.CONTENT);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          message: "Failed to reorder content structure.",
          error: createDatabaseError(
            error,
            "NODE_REORDER_ERROR",
            "Failed to reorder content structure.",
          ),
        };
      }
    },

    delete: async (path: string, options: BaseQueryOptions = {}): Promise<DatabaseResult<void>> => {
      if (!path) {
        return {
          success: false,
          message: "Path is required for node delete",
          error: { code: "INVALID_PATH", message: "Path is undefined" },
        };
      }
      try {
        assertTenantContext(options, "content.nodes.delete");
        const { nodesRepo } = await this._ensureRepos();
        const { tenantId, systemScope, bypassSafeQuery } = options;
        const secureFilter = this.adapter.mapQuery(
          safeQuery({ path } as Record<string, unknown>, tenantId as string, {
            systemScope,
            bypassSafeQuery,
          }),
        ) as MongoQueryFilter<ContentNode>;

        const result = nodesRepo.model.collection?.deleteOne
          ? await nodesRepo.model.collection.deleteOne(secureFilter as Record<string, unknown>)
          : await nodesRepo.model.deleteOne(secureFilter).exec();
        if ((result.deletedCount ?? 0) === 0) {
          logger.warn(`[deleteNodeByPath] Node not found for path="${path}".`);
        }
        await invalidateCategoryCache(CacheCategory.CONTENT);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          message: "Failed to delete content structure node.",
          error: createDatabaseError(
            error,
            "NODE_DELETE_ERROR",
            "Failed to delete content structure node.",
          ),
        };
      }
    },

    deleteMany: async (
      paths: string[],
      options: BaseQueryOptions = {},
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      if (paths.length === 0) {
        return { success: true, data: { deletedCount: 0 } };
      }
      try {
        assertTenantContext(options, "content.nodes.deleteMany");
        const { nodesRepo } = await this._ensureRepos();
        const { tenantId, systemScope, bypassSafeQuery } = options;
        const baseFilter = { path: { $in: paths } };
        const secureFilter = this.adapter.mapQuery(
          safeQuery(baseFilter as any, tenantId as string, {
            systemScope,
            bypassSafeQuery,
          }),
        ) as MongoQueryFilter<ContentNode>;

        const result = nodesRepo.model.collection?.deleteMany
          ? await nodesRepo.model.collection.deleteMany(secureFilter as any)
          : await nodesRepo.model.deleteMany(secureFilter).exec();
        await invalidateCategoryCache(CacheCategory.CONTENT);

        return { success: true, data: { deletedCount: result.deletedCount ?? 0 } };
      } catch (error) {
        return {
          success: false,
          message: "Failed to delete multiple content structure nodes.",
          error: createDatabaseError(
            error,
            "NODE_DELETE_MANY_ERROR",
            "Failed to delete multiple content structure nodes.",
          ),
        };
      }
    },
  };

  // ─── Revision Operations ─────────────────────────────────────────────────────
  revisions = {
    create: async (
      revision: any,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentRevision>> => {
      const { revisionsRepo } = await this._ensureRepos();
      return revisionsRepo.insert(revision, options);
    },
    getHistory: async (
      contentId: DatabaseId,
      options?: PaginationOptions & BaseQueryOptions,
    ): Promise<DatabaseResult<PaginatedResult<ContentRevision>>> => {
      try {
        assertTenantContext(options, "content.revisions.getHistory");
        const { revisionsRepo } = await this._ensureRepos();
        const { page = 1, pageSize = 25 } = options || {};
        const safeFilter = safeQuery(
          { contentId } as Record<string, unknown>,
          options?.tenantId as string,
          {
            systemScope: options?.systemScope,
            bypassSafeQuery: options?.bypassSafeQuery,
          },
        ) as MongoQueryFilter<ContentRevision>;

        const totalRes = await revisionsRepo.count(
          { contentId } as unknown as QueryFilter<ContentRevision>,
          options,
        );
        if (!totalRes.success) {
          return { success: false, message: totalRes.message, error: totalRes.error };
        }

        const items = processDates(
          (await revisionsRepo.model
            .find(safeFilter)
            .sort({ createdAt: -1 })
            .skip((page - 1) * pageSize)
            .limit(pageSize)
            .lean()
            .exec()) as unknown[],
        ) as ContentRevision[];

        return {
          success: true,
          data: {
            items,
            total: totalRes.data,
            page,
            pageSize,
            hasNextPage: page * pageSize < totalRes.data,
            hasPreviousPage: page > 1,
          },
        };
      } catch (error) {
        return {
          success: false,
          message: "Failed to fetch revision history.",
          error: createDatabaseError(
            error,
            "REVISION_FETCH_ERROR",
            "Failed to fetch revision history.",
          ),
        };
      }
    },
    get: async (
      contentId: DatabaseId,
      version: number,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentRevision | null>> => {
      try {
        const { revisionsRepo } = await this._ensureRepos();
        const res = await revisionsRepo.findOne(
          {
            contentId,
            version,
          } as QueryFilter<ContentRevision>,
          options,
        );
        if (!res.success) return res;
        return {
          success: true,
          data: res.data ? (processDates([res.data])[0] as ContentRevision) : null,
        };
      } catch (error) {
        return {
          success: false,
          message: "Failed to fetch revision.",
          error: createDatabaseError(error, "REVISION_FETCH_ERROR", "Failed to fetch revision."),
        };
      }
    },
    restore: async (revisionId: DatabaseId, options?: BaseQueryOptions) => {
      assertTenantContext(options, "content.revisions.restore");
      const { revisionsRepo } = await this._ensureRepos();
      const res = await revisionsRepo.restore(revisionId, options);
      return res.success ? { success: true as const, data: undefined } : res;
    },
    delete: async (revisionId: DatabaseId, options?: BaseQueryOptions) => {
      assertTenantContext(options, "content.revisions.delete");
      const { revisionsRepo } = await this._ensureRepos();
      return revisionsRepo.delete(revisionId, options);
    },
    deleteMany: async (revisionIds: DatabaseId[], options?: BaseQueryOptions) => {
      assertTenantContext(options, "content.revisions.deleteMany");
      const { revisionsRepo } = await this._ensureRepos();
      const res = await revisionsRepo.deleteMany({ _id: { $in: revisionIds } } as any, {
        ...options,
        permanent: true,
      });
      if (res.success) {
        return {
          success: true as const,
          data: { deletedCount: res.data?.deletedCount || 0 },
        };
      }
      return {
        success: false as const,
        message: res.message,
        error: res.error,
      };
    },
    cleanup: async (
      contentId: DatabaseId,
      keepLatest: number,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      try {
        assertTenantContext(options, "content.revisions.cleanup");
        const { revisionsRepo } = await this._ensureRepos();
        const safeFilter = safeQuery(
          { contentId } as Record<string, unknown>,
          options?.tenantId as string,
          {
            systemScope: options?.systemScope,
            bypassSafeQuery: options?.bypassSafeQuery,
          },
        ) as MongoQueryFilter<ContentRevision>;
        const revisionsToKeep = await revisionsRepo.model
          .find(safeFilter)
          .sort({ createdAt: -1 })
          .limit(keepLatest)
          .select("_id")
          .lean()
          .exec();

        const keepIds = (revisionsToKeep as unknown as { _id: { toString(): string } }[]).map(
          (r) => r._id.toString() as DatabaseId,
        );

        return await revisionsRepo.deleteMany(
          {
            contentId,
            _id: {
              $nin: keepIds,
            } as unknown as QueryFilter<ContentRevision>["_id"],
          } as QueryFilter<ContentRevision>,
          // Revisions are pruned, not archived: a soft delete leaves the rows in
          // the collection, and `getHistory` reads the model directly, so the
          // history never shrank (12 snapshots on a limit-5 schema).
          { ...options, permanent: true },
        );
      } catch (error) {
        return {
          success: false,
          message: "Failed to cleanup old revisions.",
          error: createDatabaseError(
            error,
            "REVISION_CLEANUP_ERROR",
            "Failed to cleanup old revisions.",
          ),
        };
      }
    },
  };
}
