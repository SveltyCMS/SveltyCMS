/**
 * @file src/databases/core/relational-content.ts
 * @description Consolidated Content module for all SQL-based database adapters.
 * Merges nodes, drafts, and revisions into a single domain module.
 */

import { isoDateStringToDate, nowISODateString } from "@src/utils/date";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import type {
  ContentDraft,
  ContentNode,
  ContentRevision,
  DatabaseId,
  DatabaseResult,
  PaginatedResult,
  PaginationOptions,
  DraftQueryOptions,
  DraftUpsertInput,
  EntityCreate,
  IContentAdapter,
  BaseQueryOptions,
  ISqlAdapter,
} from "../db-interface";
import {
  applyTenantFilter,
  convertArrayDatesToISO,
  convertDatesToISO,
  convertIsoDatesForDrizzleWrite,
  generateId,
} from "./relational-utils";
import { assertTenantContext } from "@src/utils/security/safe-query";

/** Autosave history kept per (contentId, authorId); older versions are pruned. */
export const DRAFT_RETENTION_LIMIT = 20;

export class RelationalContentModule implements IContentAdapter {
  protected readonly adapter: ISqlAdapter;
  protected readonly schema: any;

  constructor(adapter: ISqlAdapter, schema: any) {
    this.adapter = adapter;
    this.schema = schema;
  }

  protected get db() {
    return (this.adapter as any).db;
  }

  protected get crud() {
    return this.adapter.crud;
  }

  protected getDb(options?: BaseQueryOptions) {
    const tx = options?.transaction;
    if (tx) {
      return tx.db || tx;
    }
    return this.db;
  }

  protected prepareContentNodeValues(
    node: Partial<ContentNode>,
    options: {
      id?: DatabaseId | string;
      tenantId?: DatabaseId | null;
    } = {},
  ) {
    const table = this.schema.contentNodes;
    const now = isoDateStringToDate(nowISODateString());
    const id = (options.id || (node as any)._id || (node as any).id || generateId()) as
      | string
      | undefined;
    const tenantId = options.tenantId !== undefined ? options.tenantId : (node as any).tenantId;
    const order = (node as any).order;
    // `order` is the domain field the app recomputes on every move; `position` is
    // its storage column and is round-tripped back from a previous read. A caller
    // that sends both means the new `order` — preferring the carried-over
    // `position` wrote the NEW order into the `data` blob while leaving the column
    // at the OLD value, so saves came back re-sorted to the pre-move order.
    const position =
      typeof order === "number" ? order : ((node as any).position as number | undefined);
    const preparedValues = convertIsoDatesForDrizzleWrite(
      (this.adapter as any).prepareValues(
        table,
        {
          ...node,
          _id: id,
          tenantId,
          ...(position !== undefined ? { position } : {}),
        },
        id,
        now,
        { tenantId },
      ),
      "contentNodes",
    );

    return { preparedValues, id, tenantId };
  }

  protected buildDraftConditions(
    where: { contentId?: string; collectionId?: string; authorId?: string },
    options?: DraftQueryOptions,
  ) {
    const drafts = this.schema.contentDrafts;
    const conditions: any[] = [];
    if (where.contentId) conditions.push(eq(drafts.contentId, where.contentId));
    if (where.collectionId) conditions.push(eq(drafts.collectionId, where.collectionId));
    const authorId =
      where.authorId ?? (options?.authorId != null ? String(options.authorId) : undefined);
    if (authorId) conditions.push(eq(drafts.authorId, authorId));
    if (options?.kind === "new") {
      conditions.push(eq(this.adapter.getJsonField("__draft.kind"), "new"));
    }
    applyTenantFilter(conditions, drafts.tenantId, options);
    return conditions;
  }

  protected async withReturningCount(query: any, fallbackCount = 0): Promise<number> {
    if (this.adapter.type === "sqlite" || this.adapter.type === "postgresql") {
      const result = await query.returning();
      return result.length;
    }
    const [result] = await query;
    return (result as any)?.affectedRows ?? fallbackCount;
  }

  protected async executeBulkUpsert(db: any, values: Record<string, unknown>[]) {
    if (values.length === 0) return;

    const insert = db.insert(this.schema.contentNodes).values(values) as any;
    const sample = values[0];
    const isMySqlFamily = this.adapter.type === "mariadb";
    const setObj: Record<string, any> = {};

    for (const k of Object.keys(sample)) {
      if (k === "_id" || k === "createdAt" || k === "path" || k === "tenantId") continue;
      setObj[k] = isMySqlFamily
        ? sql`VALUES(${sql.identifier(k)})`
        : sql`excluded.${sql.identifier(k)}`;
    }

    if (isMySqlFamily) {
      await insert.onDuplicateKeyUpdate({ set: setObj });
      return;
    }

    await insert.onConflictDoUpdate({
      target: [this.schema.contentNodes.path, this.schema.contentNodes.tenantId],
      set: setObj,
    });
  }

  protected async executeContentNodeUpsert(db: any, values: Record<string, unknown>) {
    const insert = db.insert(this.schema.contentNodes).values(values) as any;

    if (this.adapter.type === "mariadb") {
      await insert.onDuplicateKeyUpdate({
        set: values,
      });
      return;
    }

    const conflictTarget = [this.schema.contentNodes.path, this.schema.contentNodes.tenantId];

    await insert.onConflictDoUpdate({
      target: conflictTarget,
      set: values,
    });
  }

  // ============================================================
  // DRAFTS
  // ============================================================
  public readonly drafts = {
    create: async (
      draft: EntityCreate<ContentDraft>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentDraft>> => {
      return this.crud.insert<ContentDraft>("content_drafts", draft, options);
    },

    createMany: async (
      drafts: EntityCreate<ContentDraft>[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentDraft[]>> => {
      return this.crud.insertMany<ContentDraft>("content_drafts", drafts, options);
    },

    update: async (
      draftId: DatabaseId,
      data: any,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentDraft>> => {
      return this.crud.update<ContentDraft>("content_drafts", draftId, data, options);
    },

    publish: async (
      draftId: DatabaseId,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>> => {
      return this.adapter.wrap(
        async () => {
          const conditions = [eq(this.schema.contentDrafts._id, draftId as string)];
          applyTenantFilter(conditions, this.schema.contentDrafts.tenantId, options);
          await this.getDb(options)
            .update(this.schema.contentDrafts)
            .set({ status: "archived" })
            .where(and(...conditions));
        },
        "PUBLISH_DRAFT_FAILED",
        undefined,
        { transaction: options?.transaction, isWrite: true },
      );
    },

    publishMany: async (
      draftIds: DatabaseId[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<{ publishedCount: number }>> => {
      return this.adapter.wrap(
        async () => {
          const conditions = [inArray(this.schema.contentDrafts._id, draftIds as string[])];
          applyTenantFilter(conditions, this.schema.contentDrafts.tenantId, options);
          const query = this.getDb(options)
            .update(this.schema.contentDrafts)
            .set({ status: "archived" })
            .where(and(...conditions));
          return { publishedCount: await this.withReturningCount(query, draftIds.length) };
        },
        "PUBLISH_MANY_DRAFTS_FAILED",
        undefined,
        { transaction: options?.transaction, isWrite: true },
      );
    },

    getForContent: async (
      contentId: DatabaseId,
      options?: PaginationOptions & DraftQueryOptions,
      dbOptions?: BaseQueryOptions,
    ): Promise<DatabaseResult<PaginatedResult<ContentDraft>>> => {
      return this.adapter.wrap(
        async () => {
          const page = options?.page || 1;
          const limit = options?.pageSize || 20;
          const offset = (page - 1) * limit;
          const drafts = this.schema.contentDrafts;
          const conditions = this.buildDraftConditions(
            { contentId: String(contentId) },
            { ...dbOptions, ...options },
          );
          const db = this.getDb(dbOptions);

          const [results, countRows] = await Promise.all([
            db
              .select(this.adapter.getPhysicalSelection(drafts))
              .from(drafts)
              .where(and(...conditions))
              .limit(limit)
              .offset(offset)
              .orderBy(desc(drafts.version)),
            db
              .select({ count: sql<number>`count(*)` })
              .from(drafts)
              .where(and(...conditions)),
          ]);
          const total = Number(countRows[0]?.count ?? results.length);

          return {
            items: convertArrayDatesToISO(results, {
              table: "contentDrafts",
            }) as unknown as ContentDraft[],
            total,
            page,
            pageSize: limit,
            hasNextPage: page * limit < total,
            hasPreviousPage: page > 1,
          };
        },
        "GET_DRAFTS_FAILED",
        undefined,
        { transaction: dbOptions?.transaction },
      );
    },

    /** Newest draft for one entry, tenant + optional author scoped. */
    getLatestForContent: async (
      contentId: DatabaseId,
      options?: DraftQueryOptions,
    ): Promise<DatabaseResult<ContentDraft | null>> => {
      return this.adapter.wrap(
        () => this.selectLatestDraft({ contentId: String(contentId) }, options),
        "GET_LATEST_DRAFT_FAILED",
        undefined,
        { transaction: options?.transaction },
      );
    },

    /** Newest draft written by one author in a collection (optionally new-entry only). */
    getLatestForCollection: async (
      collectionId: DatabaseId,
      authorId: DatabaseId,
      options?: DraftQueryOptions,
    ): Promise<DatabaseResult<ContentDraft | null>> => {
      return this.adapter.wrap(
        () =>
          this.selectLatestDraft(
            { collectionId: String(collectionId), authorId: String(authorId) },
            options,
          ),
        "GET_LATEST_COLLECTION_DRAFT_FAILED",
        undefined,
        { transaction: options?.transaction },
      );
    },

    /**
     * Autosave sink: bump the newest draft for (contentId, authorId) or insert
     * version 1, then prune versions beyond the retention window.
     *
     * A draft for a new unsaved entry has no `contentId` yet — the row's own id
     * becomes `contentId`, so it stays addressable without a sentinel.
     */
    upsertDraft: async (
      draft: DraftUpsertInput,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentDraft>> => {
      return this.adapter.wrap(
        async () => {
          const authorId = String(draft.authorId) as DatabaseId;
          const tenantId = draft.tenantId ?? options?.tenantId;
          const scope: DraftQueryOptions = { ...options, tenantId, authorId };
          const hasLiveEntry = draft.contentId !== undefined && draft.contentId !== null;
          const contentId = hasLiveEntry ? String(draft.contentId) : String(generateId());
          const collectionId = draft.collectionId != null ? String(draft.collectionId) : null;
          const status = draft.status ?? "draft";
          const tenantOptions: BaseQueryOptions = { ...options, tenantId };

          const existing = await this.selectLatestDraft({ contentId }, scope);

          if (existing) {
            const version = Number(existing.version ?? 0) + 1;
            const updated = await this.crud.update<ContentDraft>(
              "content_drafts",
              existing._id,
              { data: draft.data, version, status, collectionId } as never,
              tenantOptions,
            );
            if (!updated.success) throw new Error(updated.message ?? "Draft update failed");
            await this.pruneDraftVersions(contentId, authorId, version, tenantOptions);
            return updated.data;
          }

          const inserted = await this.crud.insert<ContentDraft>(
            "content_drafts",
            {
              // A new-entry draft owns its UUID: `_id === contentId` is what makes
              // it resumable without inventing a placeholder entry id.
              ...(hasLiveEntry ? {} : { _id: contentId }),
              contentId,
              collectionId,
              data: draft.data,
              version: 1,
              status,
              authorId,
            } as never,
            tenantOptions,
          );
          if (!inserted.success) throw new Error(inserted.message ?? "Draft insert failed");
          return inserted.data;
        },
        "UPSERT_DRAFT_FAILED",
        undefined,
        { transaction: options?.transaction, isWrite: true },
      );
    },

    /** Remove every draft for an entry, optionally narrowed to one author. */
    deleteForContent: async (
      contentId: DatabaseId,
      options?: DraftQueryOptions,
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      return this.adapter.wrap(
        async () => {
          const drafts = this.schema.contentDrafts;
          const conditions = this.buildDraftConditions({ contentId: String(contentId) }, options);
          const query = this.getDb(options)
            .delete(drafts)
            .where(and(...conditions));
          return { deletedCount: await this.withReturningCount(query, 0) };
        },
        "DELETE_DRAFTS_FOR_CONTENT_FAILED",
        undefined,
        { isWrite: true },
      );
    },

    restore: async (
      draftId: DatabaseId,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>> => {
      return this.crud.restore("content_drafts", draftId, options);
    },

    delete: async (
      draftId: DatabaseId,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>> => {
      return this.crud.delete("content_drafts", draftId, options);
    },

    deleteMany: async (
      draftIds: DatabaseId[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      return this.crud.deleteMany(
        "content_drafts",
        {
          _id: { $in: draftIds },
        } as any,
        options,
      );
    },
  };

  /**
   * Newest draft matching `where`, always tenant-scoped (fail-closed in
   * multi-tenant mode) and author-scoped when one is supplied. Content lookups
   * order by `version` (index order); collection lookups order by `updatedAt`
   * (the autosave index order).
   */
  private async selectLatestDraft(
    where: { contentId?: string; collectionId?: string; authorId?: string },
    options?: DraftQueryOptions,
  ): Promise<ContentDraft | null> {
    const drafts = this.schema.contentDrafts;
    const conditions = this.buildDraftConditions(where, options);
    if (conditions.length === 0) return null;

    const rows = await this.getDb(options)
      .select(this.adapter.getPhysicalSelection(drafts))
      .from(drafts)
      .where(and(...conditions))
      .orderBy(
        ...(where.contentId
          ? [desc(drafts.version), desc(drafts.updatedAt)]
          : [desc(drafts.updatedAt), desc(drafts.version)]),
      )
      .limit(1);

    return rows[0]
      ? (convertDatesToISO(rows[0], { table: "contentDrafts" }) as ContentDraft)
      : null;
  }

  /** Keep the newest `DRAFT_RETENTION_LIMIT` versions for one author + entry. */
  private async pruneDraftVersions(
    contentId: string,
    authorId: string,
    latestVersion: number,
    options?: BaseQueryOptions,
  ): Promise<void> {
    const cutoff = latestVersion - DRAFT_RETENTION_LIMIT;
    if (cutoff < 1) return;
    const drafts = this.schema.contentDrafts;
    const conditions: any[] = [
      eq(drafts.contentId, contentId),
      eq(drafts.authorId, authorId),
      lte(drafts.version, cutoff),
    ];
    applyTenantFilter(conditions, drafts.tenantId, options);
    await this.getDb(options)
      .delete(drafts)
      .where(and(...conditions));
  }

  // ============================================================
  // NODES
  // ============================================================
  public readonly nodes = {
    getStructure: async (
      _mode: "flat" | "nested",
      options?: BaseQueryOptions & { filter?: Partial<ContentNode> },
    ): Promise<DatabaseResult<ContentNode[]>> => {
      assertTenantContext(options, "content.nodes.getStructure");
      return this.crud.findMany<ContentNode>("content_nodes", (options?.filter || {}) as any, {
        tenantId: options?.tenantId as any,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
        bypassCache: options?.bypassCache,
      });
    },

    upsertContentStructureNode: async (
      node: EntityCreate<ContentNode>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentNode>> => {
      const tenantId = options?.tenantId ?? (node as any).tenantId;
      assertTenantContext({ ...options, tenantId }, "content.nodes.upsertContentStructureNode");
      // NOTE: tenant filter decisions now centralized via getTenantCondition / applyTenantFilter (relational-utils) for query paths.

      if (this.adapter.type !== "mongodb" && (this.adapter as any).prepareValues) {
        return this.adapter.wrap(
          async () => {
            const { preparedValues } = this.prepareContentNodeValues(node, {
              tenantId: tenantId as any,
            });

            await this.executeContentNodeUpsert(this.db, preparedValues);

            return convertDatesToISO(preparedValues) as unknown as ContentNode;
          },
          "UPSERT_STRUCTURE_NODE_FAILED",
          undefined,
          { isWrite: true },
        );
      }

      // Fallback to standard CRUD for MongoDB or non-relational adapters
      return this.crud.upsert<ContentNode>(
        "content_nodes",
        { path: node.path, tenantId } as any,
        node,
        { tenantId },
      );
    },

    create: async (
      node: EntityCreate<ContentNode>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentNode>> => {
      const tenantId = options?.tenantId ?? (node as any).tenantId;
      assertTenantContext({ ...options, tenantId }, "content.nodes.create");
      return this.crud.insert<ContentNode>("content_nodes", node, { ...options, tenantId });
    },

    createMany: async (
      nodes: EntityCreate<ContentNode>[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentNode[]>> => {
      assertTenantContext(options, "content.nodes.createMany");
      return this.crud.insertMany<ContentNode>("content_nodes", nodes, options);
    },

    update: async (
      path: string,
      changes: Partial<ContentNode>,
      options: BaseQueryOptions & { tx?: any } = {},
    ): Promise<DatabaseResult<ContentNode>> => {
      if (!path) {
        return {
          success: false,
          message: "Path is required for node update",
          error: { code: "INVALID_PATH", message: "Path is undefined" },
        };
      }

      return this.adapter.wrap(
        async () => {
          assertTenantContext(options, "content.nodes.update");
          const db = options.tx?.db || options.tx || this.db;
          const { preparedValues } = this.prepareContentNodeValues(
            {
              ...changes,
              path: changes.path || path,
            },
            {
              id: (changes as any)._id || (changes as any).id,
              tenantId: options.tenantId as any,
            },
          );
          delete (preparedValues as any)._id;
          delete (preparedValues as any).createdAt;

          const conditions = [eq(this.schema.contentNodes.path, path)];
          applyTenantFilter(conditions, this.schema.contentNodes.tenantId, options);

          const query = db
            .update(this.schema.contentNodes)
            .set(preparedValues as any)
            .where(and(...conditions));

          if (this.adapter.type === "sqlite" || this.adapter.type === "postgresql") {
            const [updated] = await query.returning();
            if (updated) return convertDatesToISO(updated) as unknown as ContentNode;
          }

          await query;
          const [updated] = await db
            .select(this.adapter.getPhysicalSelection(this.schema.contentNodes))
            .from(this.schema.contentNodes)
            .where(and(...conditions))
            .limit(1);

          return convertDatesToISO(updated) as unknown as ContentNode;
        },
        "UPDATE_NODE_FAILED",
        undefined,
        { isWrite: true },
      );
    },

    bulkUpdate: async (
      updates: { path: string; id?: string; changes: Partial<ContentNode> }[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentNode[]>> => {
      if (updates.length === 0) return { success: true, data: [] };
      assertTenantContext(options, "content.nodes.bulkUpdate");

      const persistUpdates = async (tx: any): Promise<DatabaseResult<ContentNode[]>> => {
        const db = tx.db || tx;

        // Prepare all values upfront
        const preparedValuesList = updates.map((update) => {
          const { preparedValues } = this.prepareContentNodeValues(
            {
              ...update.changes,
              path: update.path,
            },
            {
              id: update.id,
              tenantId: options?.tenantId,
            },
          );
          return preparedValues;
        });

        // Batch multi-row insert + on conflict (avoids N individual roundtrips)
        // This is the Drizzle bulk upsert pattern for the hot content sync path.

        // Pre-clean: delete rows with the same _id but different (path, tenantId) to
        // prevent PK constraint violations. ON CONFLICT (path, tenantId) handles the
        // path-based upsert (which is the canonical identity for content nodes).
        // One `_id IN (...)` statement clears exactly the rows the old per-row
        // DELETE loop cleared — N round trips collapse to one.
        const staleIds = preparedValuesList
          .map((v) => v?._id)
          .filter((id): id is string => typeof id === "string");
        if (staleIds.length > 0) {
          // 🛡️ TENANT ISOLATION: the pre-clean was previously `_id IN (...)` only —
          // an unscoped DELETE that could remove (and then re-insert under the
          // caller's tenant) rows owned by another tenant sharing the DB.
          const staleConditions = [inArray(this.schema.contentNodes._id, staleIds)];
          applyTenantFilter(staleConditions, this.schema.contentNodes.tenantId, options);
          await db.delete(this.schema.contentNodes).where(and(...staleConditions));
        }

        await this.executeBulkUpsert(db, preparedValuesList);

        // Return the prepared (as before, since we don't fetch back the full row for bulk perf)
        const results = preparedValuesList.map(
          (pv) => convertDatesToISO(pv) as unknown as ContentNode,
        );
        return { success: true, data: results };
      };

      if (options?.transaction) {
        return persistUpdates(options.transaction);
      }

      return this.adapter.transaction(persistUpdates);
    },

    delete: async (path: string, options?: BaseQueryOptions): Promise<DatabaseResult<void>> => {
      if (!path) {
        return {
          success: false,
          message: "Path is required for node delete",
          error: { code: "INVALID_PATH", message: "Path is undefined" },
        };
      }

      return this.adapter.wrap(
        async () => {
          assertTenantContext(options, "content.nodes.delete");
          const conditions = [eq(this.schema.contentNodes.path, path)];
          applyTenantFilter(conditions, this.schema.contentNodes.tenantId, options);
          await this.getDb(options)
            .delete(this.schema.contentNodes)
            .where(and(...conditions));
        },
        "DELETE_NODE_FAILED",
        undefined,
        { isWrite: true },
      );
    },

    deleteMany: async (
      paths: string[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      return this.adapter.wrap(
        async () => {
          assertTenantContext(options, "content.nodes.deleteMany");
          const conditions = [inArray(this.schema.contentNodes.path, paths)];
          applyTenantFilter(conditions, this.schema.contentNodes.tenantId, options);
          const q = this.getDb(options)
            .delete(this.schema.contentNodes)
            .where(and(...conditions));
          return { deletedCount: await this.withReturningCount(q, 0) };
        },
        "DELETE_MANY_NODES_FAILED",
        undefined,
        { isWrite: true },
      );
    },

    reorder: async (
      nodeUpdates: Array<{ path: string; newOrder: number }>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentNode[]>> => {
      assertTenantContext(options, "content.nodes.reorder");
      return this.adapter.transaction(
        async (tx: any) => {
          const db = tx.db || tx;
          for (const update of nodeUpdates) {
            // 🛡️ TENANT ISOLATION: path is per-tenant, so a bare path match can
            // collide across tenants sharing a DB instance.
            const conditions = [eq(this.schema.contentNodes.path, update.path)];
            applyTenantFilter(conditions, this.schema.contentNodes.tenantId, options);
            await db
              .update(this.schema.contentNodes)
              .set({ position: update.newOrder } as any)
              .where(and(...conditions));
          }
          return { success: true, data: [] };
        },
        { isWrite: true },
      );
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
      assertTenantContext(options, "content.nodes.reorderStructure");
      // Reparenting changes hierarchy only. `path` identifies the collection
      // schema and rewriting it can make the collection disappear on refresh.
      // Cold path (admin drag-drop structural reorder): transaction wrapping
      // eliminates per-item commit overhead while keeping the code simple.
      return this.adapter.transaction(
        async (tx: any) => {
          const db = (tx as any).db || tx;
          // Batch the per-item `data` reads into one `_id IN (...)` query. The
          // per-item merge below is still required (see the comment inside the
          // loop), but it only needs each row once: N reads + N writes become
          // 1 read + N writes.
          const ids = items.map((item) => item.id);
          const selectConditions =
            ids.length > 0 ? [inArray(this.schema.contentNodes._id, ids)] : [];
          applyTenantFilter(selectConditions, this.schema.contentNodes.tenantId, options);
          const rows: Array<{ _id?: unknown; data?: unknown }> =
            ids.length > 0
              ? await db
                  .select({
                    _id: this.schema.contentNodes._id,
                    data: this.schema.contentNodes.data,
                  })
                  .from(this.schema.contentNodes)
                  .where(and(...selectConditions))
              : [];
          const dataById = new Map<string, unknown>();
          for (const row of rows) {
            dataById.set(String(row._id), row.data);
          }

          for (const item of items) {
            // `order` lives twice: the `position` column AND `order` inside the
            // `data` JSON blob (that is the one read-back hydrates ContentNode.order
            // from). Updating only `position` left every read serving the PRE-reorder
            // order, so the reorder response rolled the client back to the old order.
            const rawData = dataById.get(String(item.id));
            let nextData: unknown;
            if (typeof rawData === "string") {
              // sqlite / mysql: text column holding JSON
              let parsed: Record<string, unknown> = {};
              try {
                const candidate = rawData ? JSON.parse(rawData) : {};
                if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
                  parsed = candidate as Record<string, unknown>;
                }
              } catch {
                parsed = {};
              }
              nextData = JSON.stringify({ ...parsed, order: item.order });
            } else if (rawData && typeof rawData === "object" && !Array.isArray(rawData)) {
              // postgres: jsonb column (drizzle serializes the object for us)
              nextData = { ...(rawData as Record<string, unknown>), order: item.order };
            }

            const updateConditions = [eq(this.schema.contentNodes._id, item.id)];
            applyTenantFilter(updateConditions, this.schema.contentNodes.tenantId, options);
            await db
              .update(this.schema.contentNodes)
              .set({
                parentId: item.parentId,
                position: item.order,
                ...(nextData !== undefined ? { data: nextData } : {}),
              })
              .where(and(...updateConditions));
          }
          return { success: true, data: undefined };
        },
        { isWrite: true },
      );
    },
  };

  // ============================================================
  // REVISIONS
  // ============================================================
  public readonly revisions = {
    create: async (
      revision: EntityCreate<ContentRevision>,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentRevision>> => {
      return this.crud.insert<ContentRevision>("content_revisions", revision, options);
    },

    getHistory: async (
      contentId: DatabaseId,
      options?: PaginationOptions & BaseQueryOptions,
    ): Promise<DatabaseResult<PaginatedResult<ContentRevision>>> => {
      return this.adapter.wrap(
        async () => {
          const page = options?.page || 1;
          const limit = options?.pageSize || 20;
          const offset = (page - 1) * limit;
          const revisions = this.schema.contentRevisions;
          const conditions = [eq(revisions.contentId, contentId as string)];
          applyTenantFilter(conditions, revisions.tenantId, options);
          const whereClause = and(...conditions);
          const db = this.getDb(options);

          const [results, countRows] = await Promise.all([
            db
              .select(this.adapter.getPhysicalSelection(revisions))
              .from(revisions)
              .where(whereClause)
              .limit(limit)
              .offset(offset)
              .orderBy(desc(revisions.version)),
            db
              .select({ count: sql<number>`count(*)` })
              .from(revisions)
              .where(whereClause),
          ]);
          const total = Number(countRows[0]?.count ?? results.length);

          return {
            items: convertArrayDatesToISO(results, {
              table: "contentRevisions",
            }) as unknown as ContentRevision[],
            total,
            page,
            pageSize: limit,
            hasNextPage: page * limit < total,
            hasPreviousPage: page > 1,
          };
        },
        "GET_REVISIONS_FAILED",
        undefined,
        { transaction: options?.transaction },
      );
    },

    /**
     * One revision by document + version number.
     *
     * Indexed lookup (`content_idx` + `content_version_unique`) so restoring a
     * version never scans the history.
     */
    get: async (
      contentId: DatabaseId,
      version: number,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<ContentRevision | null>> => {
      return this.adapter.wrap(
        async () => {
          const revisions = this.schema.contentRevisions;
          const conditions = [
            eq(revisions.contentId, contentId as string),
            eq(revisions.version, version),
          ];
          applyTenantFilter(conditions, revisions.tenantId, options);
          const rows = await this.getDb(options)
            .select(this.adapter.getPhysicalSelection(revisions))
            .from(revisions)
            .where(and(...conditions))
            .limit(1);

          const first = rows[0];
          return first
            ? (convertArrayDatesToISO([first], { table: "contentRevisions" })[0] as ContentRevision)
            : null;
        },
        "GET_REVISION_FAILED",
        undefined,
        { transaction: options?.transaction },
      );
    },

    restore: async (
      revisionId: DatabaseId,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>> => {
      assertTenantContext(options, "content.revisions.restore");
      return this.crud.restore("content_revisions", revisionId, options);
    },

    delete: async (
      revisionId: DatabaseId,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<void>> => {
      assertTenantContext(options, "content.revisions.delete");
      return this.crud.delete("content_revisions", revisionId, options);
    },

    deleteMany: async (
      revisionIds: DatabaseId[],
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      assertTenantContext(options, "content.revisions.deleteMany");
      return this.crud.deleteMany(
        "content_revisions",
        {
          _id: { $in: revisionIds },
        } as any,
        options,
      );
    },

    cleanup: async (
      contentId: DatabaseId,
      keepLatest: number,
      options?: BaseQueryOptions,
    ): Promise<DatabaseResult<{ deletedCount: number }>> => {
      return this.adapter.wrap(async () => {
        assertTenantContext(options, "content.revisions.cleanup");
        const history = await this.revisions.getHistory(contentId, {
          ...options,
          pageSize: 1000,
        });
        if (!history.success || history.data.items.length <= keepLatest) return { deletedCount: 0 };
        // `getHistory` is newest-first, so the item at the window edge is the
        // oldest version kept. Pruning by version keeps the DELETE bounded and
        // independent of how a row's `_id` is produced or projected.
        const oldestKept = history.data.items[keepLatest - 1].version;
        const deleteRes = await this.crud.deleteMany(
          "content_revisions",
          {
            contentId,
            version: { $lt: oldestKept },
          } as any,
          options,
        );
        if (!deleteRes.success) throw deleteRes.error;
        return deleteRes.data;
      }, "CLEANUP_REVISIONS_FAILED");
    },
  };
}
