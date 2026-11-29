/**
 * @file src/stores/content-registry.svelte.ts
 * @description Reactive registry of the content tree — ContentNode hierarchy and derived Schema catalog with HMR support.
 */

import {
  getFirstCollectionSchema,
  getSchemaKey,
  getSchemaPath,
} from "@src/content/first-collection";
import type { ContentNode, ContentNodeInput, Schema } from "@src/content/types";
import { deepClone } from "@utils/native-utils";

// ✨ Absolute Global Singleton Pattern using 'process' to bypass bundler chunk isolation
const STORE_KEY = "__SVELTY_CONTENT_STORE_INSTANCE__";

export type ContentState = "uninitialized" | "initializing" | "initialized" | "error";

interface NormalizedSchemaKeys {
  rawKey: string;
  rawName: string;
  rawPath: string;
  rawSlug: string;
  id: string;
  idNorm: string;
  name: string;
  nameNorm: string;
  path: string;
  pathStripped: string;
  pathNorm: string;
  slug: string;
  slugNorm: string;
}

const schemaNormalizedKeysCache = new WeakMap<Schema, NormalizedSchemaKeys>();

function getNormalizedSchemaKeys(schema: Schema): NormalizedSchemaKeys {
  const rawKey = getSchemaKey(schema);
  const rawName = String(schema.name || "");
  const rawPath = String(schema.path || "");
  const rawSlug = String((schema as { slug?: string }).slug || "");

  const cached = schemaNormalizedKeysCache.get(schema);
  if (
    cached &&
    cached.rawKey === rawKey &&
    cached.rawName === rawName &&
    cached.rawPath === rawPath &&
    cached.rawSlug === rawSlug
  ) {
    return cached;
  }

  const id = rawKey.replace(/^\/+/, "").toLowerCase();
  const idNorm = id.replace(/[-_]/g, "");
  const name = rawName.toLowerCase();
  const nameNorm = name.replace(/[-_]/g, "");
  const path = rawPath.replace(/^\/+/, "").toLowerCase();
  const pathStripped = path.replace(/^collection\//, "");
  const pathNorm = pathStripped.replace(/[-_]/g, "");
  const slug = rawSlug.toLowerCase();
  const slugNorm = slug.replace(/[-_]/g, "");

  const next: NormalizedSchemaKeys = {
    rawKey,
    rawName,
    rawPath,
    rawSlug,
    id,
    idNorm,
    name,
    nameNorm,
    path,
    pathStripped,
    pathNorm,
    slug,
    slugNorm,
  };
  schemaNormalizedKeysCache.set(schema, next);
  return next;
}

function matchesSchemaKeys(
  k: NormalizedSchemaKeys,
  cleanId: string,
  stripped: string,
  normalized: string,
): boolean {
  return (
    k.id === cleanId ||
    k.id === stripped ||
    k.idNorm === normalized ||
    k.name === cleanId ||
    k.name === stripped ||
    k.nameNorm === normalized ||
    k.path === cleanId ||
    k.path === stripped ||
    k.pathStripped === cleanId ||
    k.pathStripped === stripped ||
    k.pathNorm === normalized ||
    k.slug === cleanId ||
    k.slug === stripped ||
    k.slugNorm === normalized
  );
}

class ContentStore {
  private _collections = new Map<string, Schema[]>();
  private _nodes = new Map<string, ContentNode[]>();
  private _schemas = new Map<string, Schema>();
  private _allNodes = new Map<string, ContentNode>();
  /** O(1) path → node id (invalidated with clear/upsert). */
  private _pathIndex = new Map<string, string>();
  /** O(1) lowercased schema id/name → schema id. */
  private _schemaAliasIndex = new Map<string, string>();
  /** Fast-path cached sanitized client nodes per tenant. */
  private _clientNodesCache = new Map<string, ContentNode[]>();
  /** Fast-path cached schema list per tenant, cleared on updateVersion. */
  private _collectionsCache = new Map<string, Schema[]>();
  /** Fast O(1) schema lookup cache per tenant and query key, cleared on updateVersion. */
  private _collectionLookupCache = new Map<string, Schema | null>();
  /** Fast O(1) parentId → children index per tenant, cleared on updateVersion. */
  private _childrenCache = new Map<string, Map<string | null, ContentNode[]>>();
  /** Memoized first-collection per tenant, invalidated on contentVersion bump. */
  private _firstCollectionMemo = new Map<string, { version: number; schema: Schema | null }>();
  /** Tenants that completed content initialization, including empty tenants. */
  private _initializedTenants = new Set<string>();

  #initState = $state<ContentState>("uninitialized");
  public contentVersion = $state(0);

  get initState(): ContentState {
    return this.#initState;
  }

  set initState(v: ContentState) {
    const wasReloading = this.#initState === "initializing";
    this.#initState = v;
    if (wasReloading && v !== "initializing") {
      this.#notifyReloadWaiters();
    }
  }

  constructor() {
    // No-op
  }

  get isInitialized(): boolean {
    return this.initState === "initialized";
  }

  get isReloading(): boolean {
    return this.initState === "initializing";
  }

  // Event-driven: waiting promises resolve when initState leaves "initializing"
  #reloadResolvers = new Set<() => void>();

  async waitForReload(): Promise<void> {
    if (!this.isReloading) return;
    return new Promise<void>((resolve) => {
      this.#reloadResolvers.add(resolve);
    });
  }

  /** @internal — called by initState setter to notify waiters */
  #notifyReloadWaiters(): void {
    for (const resolve of this.#reloadResolvers) resolve();
    this.#reloadResolvers.clear();
  }

  private _tenantKey(tenantId?: string | null): string {
    return tenantId || "global";
  }

  isInitializedForTenant(tenantId?: string | null): boolean {
    return this.isInitialized && this._initializedTenants.has(this._tenantKey(tenantId));
  }

  markInitializedForTenant(tenantId?: string | null): void {
    this._initializedTenants.add(this._tenantKey(tenantId));
  }

  get nodeCount(): number {
    return this._allNodes.size;
  }

  get collectionCount(): number {
    return this._schemas.size;
  }

  getCollections(tenantId?: string | null): Schema[] {
    const tid = this._tenantKey(tenantId);
    const cached = this._collectionsCache.get(tid);
    if (cached) return cached;

    const nodes = this._nodes.get(tid) || [];
    const fromNodes = nodes
      .filter((n) => n.nodeType === "collection" && n.collectionDef)
      .map((n) => n.collectionDef!);
    const result =
      fromNodes.length > 0
        ? fromNodes
        : (this._collections.get(tid)?.length ?? 0) > 0
          ? this._collections.get(tid)!
          : tid === "global"
            ? Array.from(this._schemas.values())
            : [];
    this._collectionsCache.set(tid, result);
    return result;
  }

  getAllCollections(tenantId?: string | null): Schema[] {
    return this.getCollections(tenantId);
  }

  getCollection(id: string, tenantId?: string | null): Schema | undefined {
    if (!id) return undefined;
    const tid = this._tenantKey(tenantId);
    const cacheKey = `${tid}:${id}`;
    if (this._collectionLookupCache.has(cacheKey)) {
      return this._collectionLookupCache.get(cacheKey) ?? undefined;
    }

    const found = this._findCollectionInList(this.getCollections(tenantId), id);
    if (found) {
      this._collectionLookupCache.set(cacheKey, found);
      return found;
    }

    let schema = this._schemas.get(id);
    if (schema) {
      this._collectionLookupCache.set(cacheKey, schema);
      return schema;
    }

    const cleanId = id.replace(/^\/+/, "").toLowerCase();
    const stripped = cleanId.replace(/^collection\//, "");
    const normalized = stripped.replace(/[-_]/g, "");
    const aliasId =
      this._schemaAliasIndex.get(cleanId) ||
      this._schemaAliasIndex.get(stripped) ||
      this._schemaAliasIndex.get(id.toLowerCase()) ||
      this._schemaAliasIndex.get(normalized);
    if (aliasId) {
      schema = this._schemas.get(aliasId);
      if (schema) {
        this._collectionLookupCache.set(cacheKey, schema);
        return schema;
      }
    }

    // Slow fallback + self-heal index (legacy / partial indexes)
    for (const s of this._schemas.values()) {
      if (matchesSchemaKeys(getNormalizedSchemaKeys(s), cleanId, stripped, normalized)) {
        schema = s;
        break;
      }
    }
    if (schema?._id) {
      this._indexSchemaAliases(schema);
    }
    this._collectionLookupCache.set(cacheKey, schema ?? null);
    return schema;
  }

  getSmartFirstCollection(tenantId?: string | null): Schema | null {
    const key = this._tenantKey(tenantId);
    const memo = this._firstCollectionMemo.get(key);
    if (memo && memo.version === this.contentVersion) return memo.schema;
    const collections = this.getCollections(tenantId);
    const schema = getFirstCollectionSchema(collections) || collections[0] || null;
    this._firstCollectionMemo.set(key, { version: this.contentVersion, schema });
    return schema;
  }

  setCollections(tenantId: string, collections: Schema[]) {
    this._collections.set(tenantId, collections);
    if (this._tenantKey(tenantId) === "global") {
      for (const schema of collections) {
        if (schema._id) {
          this._schemas.set(schema._id as string, schema);
          this._indexSchemaAliases(schema);
        }
      }
    }
    this.updateVersion();
  }

  getNodes(tenantId: string = "global"): ContentNode[] {
    return this._nodes.get(tenantId) || [];
  }

  getAllNodes(): ContentNode[] {
    return Array.from(this._allNodes.values());
  }

  getNodesForTenant(tenantId?: string | null): ContentNode[] {
    const tid = tenantId || "global";
    return this._nodes.get(tid) || [];
  }

  /**
   * Fast-path sanitized client nodes (strips non-serializable function props
   * and caches the resulting structure until the next store mutation).
   */
  getClientNodes(tenantId?: string | null): ContentNode[] {
    const tid = tenantId || "global";
    const cached = this._clientNodesCache.get(tid);
    if (cached) return cached;

    const nodes = this.getNodesForTenant(tenantId);
    if (nodes.length === 0) return [];

    try {
      const sanitized = deepClone(nodes) as ContentNode[];
      this._clientNodesCache.set(tid, sanitized);
      return sanitized;
    } catch {
      return nodes;
    }
  }

  getNode(id: string): ContentNode | undefined {
    return this._allNodes.get(id);
  }

  getChildren(parentId: string | null = null, tenantId?: string | null): ContentNode[] {
    const tid = this._tenantKey(tenantId);
    let tenantMap = this._childrenCache.get(tid);
    if (!tenantMap) {
      tenantMap = new Map<string | null, ContentNode[]>();
      const nodes = this.getNodesForTenant(tid);
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const key = node.parentId ?? null;
        let bucket = tenantMap.get(key);
        if (!bucket) {
          bucket = [];
          tenantMap.set(key, bucket);
        }
        bucket.push(node);
      }
      this._childrenCache.set(tid, tenantMap);
    }
    return tenantMap.get(parentId ?? null) ?? [];
  }

  getNodeByPath(path: string): ContentNode | undefined {
    const indexed = this._pathIndex.get(path);
    if (indexed) {
      const node = this._allNodes.get(indexed);
      if (node) return node;
    }
    const found = Array.from(this._allNodes.values()).find((n) => n.path === path);
    if (found?._id && found.path) {
      this._pathIndex.set(found.path, found._id as string);
    }
    return found;
  }

  setNodes(tenantId: string, nodes: ContentNode[]) {
    this._nodes.set(tenantId, nodes);
    for (const node of nodes) {
      if (node._id) {
        this._allNodes.set(node._id as string, node);
        if (node.path) this._pathIndex.set(node.path, node._id as string);
        if (node.collectionDef) this._indexSchemaAliases(node.collectionDef);
      }
    }
    this.updateVersion();
  }

  getNodesEntries(): [string, ContentNode][] {
    return Array.from(this._allNodes.entries());
  }

  getSchema(schemaId: string): Schema | undefined {
    let schema = this._schemas.get(schemaId);
    if (schema) return schema;

    const lowerId = schemaId.toLowerCase();
    const aliasId = this._schemaAliasIndex.get(lowerId);
    if (aliasId) {
      schema = this._schemas.get(aliasId);
      if (schema) return schema;
    }

    schema = Array.from(this._schemas.values()).find(
      (s) =>
        (s._id as string)?.toLowerCase() === lowerId ||
        s.name?.toLowerCase() === lowerId ||
        s.path?.toLowerCase() === lowerId,
    );
    if (schema) this._indexSchemaAliases(schema);
    return schema;
  }

  private _indexSchemaAliases(schema: Schema): void {
    const schemaId = (schema._id || schema.name || "") as string;
    if (!schemaId) return;
    this._schemaAliasIndex.set(schemaId.toLowerCase(), schemaId);
    if (schema.name) this._schemaAliasIndex.set(String(schema.name).toLowerCase(), schemaId);
    if (schema.path) {
      const p = schema.path.replace(/^\/+/, "").toLowerCase();
      this._schemaAliasIndex.set(p, schemaId);
      this._schemaAliasIndex.set(p.replace(/^collection\//, ""), schemaId);
    }
    const slug = (schema as { slug?: string }).slug;
    if (slug) this._schemaAliasIndex.set(String(slug).toLowerCase(), schemaId);
  }

  private _findCollectionInList(collections: Schema[], id: string): Schema | undefined {
    const cleanId = id.replace(/^\/+/, "").toLowerCase();
    const stripped = cleanId.replace(/^collection\//, "");
    const normalized = stripped.replace(/[-_]/g, "");
    for (let i = 0; i < collections.length; i++) {
      const schema = collections[i];
      if (matchesSchemaKeys(getNormalizedSchemaKeys(schema), cleanId, stripped, normalized)) {
        return schema;
      }
    }
    return undefined;
  }

  private _unindexSchemaAliases(schemaId: string, schema?: Schema): void {
    this._schemaAliasIndex.delete(schemaId.toLowerCase());
    if (schema?.name) {
      const key = String(schema.name).toLowerCase();
      if (this._schemaAliasIndex.get(key) === schemaId) this._schemaAliasIndex.delete(key);
    }
    if (schema?.path) {
      const p = schema.path.replace(/^\/+/, "").toLowerCase();
      if (this._schemaAliasIndex.get(p) === schemaId) this._schemaAliasIndex.delete(p);
      const stripped = p.replace(/^collection\//, "");
      if (this._schemaAliasIndex.get(stripped) === schemaId) {
        this._schemaAliasIndex.delete(stripped);
      }
    }
    const slug = (schema as { slug?: string } | undefined)?.slug;
    if (slug) {
      const key = String(slug).toLowerCase();
      if (this._schemaAliasIndex.get(key) === schemaId) this._schemaAliasIndex.delete(key);
    }
  }

  private _buildBulkIndexCaches() {
    const nodeIndexByTenant = new Map<string, Map<string, number>>();
    const colIndexByTenant = new Map<string, Map<string, number>>();
    return { nodeIndexByTenant, colIndexByTenant };
  }

  sync(nodes: ContentNode[]) {
    this.batchUpsert(nodes);
  }

  /**
   * Batch upsert — single version bump for N nodes.
   * Use instead of calling upsert() in a loop to avoid reactive churn.
   */
  batchUpsert(nodes: ContentNode[]) {
    const idx = nodes.length > 4 ? this._buildBulkIndexCaches() : undefined;
    for (let i = 0; i < nodes.length; i++) {
      this._upsertInternal(nodes[i], idx);
    }
    this.updateVersion();
  }

  /**
   * Internal upsert without version bump — for use by sync/batchUpsert.
   */
  private _upsertInternal(
    node: ContentNode,
    bulkIndex?: {
      nodeIndexByTenant: Map<string, Map<string, number>>;
      colIndexByTenant: Map<string, Map<string, number>>;
    },
  ) {
    if (!node._id) return;
    const nodeId = node._id as string;
    const tid = node.tenantId || "global";

    // Drop stale path index when path changes
    const prev = this._allNodes.get(nodeId);
    if (prev?.path && prev.path !== node.path) {
      this._pathIndex.delete(prev.path);
    }

    // 1. Update global map
    this._allNodes.set(nodeId, node);
    if (node.path) this._pathIndex.set(node.path, nodeId);

    // 2. Update tenant-specific nodes array
    let tNodes = this._nodes.get(tid);
    if (!tNodes) {
      tNodes = [];
      this._nodes.set(tid, tNodes);
    }
    let nodeIndex = -1;
    if (bulkIndex) {
      let tenantNodeIdx = bulkIndex.nodeIndexByTenant.get(tid);
      if (!tenantNodeIdx) {
        tenantNodeIdx = new Map<string, number>();
        for (let i = 0; i < tNodes.length; i++) {
          if (tNodes[i]._id) tenantNodeIdx.set(tNodes[i]._id as string, i);
        }
        bulkIndex.nodeIndexByTenant.set(tid, tenantNodeIdx);
      }
      const existingIdx = tenantNodeIdx.get(nodeId);
      if (existingIdx !== undefined) {
        nodeIndex = existingIdx;
      } else {
        tenantNodeIdx.set(nodeId, tNodes.length);
      }
    } else {
      nodeIndex = tNodes.findIndex((n) => n._id === node._id);
    }
    if (nodeIndex !== -1) {
      tNodes[nodeIndex] = node;
    } else {
      tNodes.push(node);
    }

    // 3. Update collections/schemas if it's a collection
    if (node.nodeType === "collection") {
      const schema = node.collectionDef;
      if (schema) {
        if (node.path) schema.path = node.path;
        // Keep collection icon in sync with content-node (presets / builder define it on either)
        if (!schema.icon && node.icon) {
          schema.icon = node.icon;
        } else if (schema.icon && !node.icon) {
          node.icon = schema.icon;
        }
        const schemaId = (schema._id || node._id) as string;

        if (tid === "global") {
          this._schemas.set(schemaId, schema);
          this._indexSchemaAliases(schema);
        }

        let tCollections = this._collections.get(tid);
        if (!tCollections) {
          tCollections = [];
          this._collections.set(tid, tCollections);
        }
        let colIndex = -1;
        if (bulkIndex) {
          let tenantColIdx = bulkIndex.colIndexByTenant.get(tid);
          if (!tenantColIdx) {
            tenantColIdx = new Map<string, number>();
            for (let i = 0; i < tCollections.length; i++) {
              if (tCollections[i]._id) tenantColIdx.set(tCollections[i]._id as string, i);
            }
            bulkIndex.colIndexByTenant.set(tid, tenantColIdx);
          }
          const existingColIdx = tenantColIdx.get(schemaId);
          if (existingColIdx !== undefined) {
            colIndex = existingColIdx;
          } else {
            tenantColIdx.set(schemaId, tCollections.length);
          }
        } else {
          colIndex = tCollections.findIndex((c) => c._id === schemaId);
        }
        if (colIndex !== -1) {
          tCollections[colIndex] = schema;
        } else {
          tCollections.push(schema);
        }
      }
    }

    // No version bump here — callers (upsert, batchUpsert, sync) handle it
  }

  /**
   * Surgical update/insert for a single content node (with version bump).
   * Prefer batchUpsert() for bulk operations.
   */
  upsert(node: ContentNode) {
    this._upsertInternal(node);
    this.updateVersion();
  }

  /**
   * Surgical remove of a single node (indexes + tenant bucket + schema catalog).
   * Does not bump the version — callers batch it (see applyOperations).
   */
  remove(id: string): void {
    const node = this._allNodes.get(id);
    if (!node) return;
    const tid = node.tenantId || "global";
    this._allNodes.delete(id);
    if (node.path) this._pathIndex.delete(node.path);
    const tNodes = this._nodes.get(tid);
    if (tNodes)
      this._nodes.set(
        tid,
        tNodes.filter((n) => String(n._id) !== id),
      );
    if (node.nodeType === "collection") {
      const schemaId = String(node.collectionDef?._id ?? node._id ?? id);
      const prevSchema = node.collectionDef ?? this._schemas.get(schemaId);
      this._schemas.delete(schemaId);
      this._unindexSchemaAliases(schemaId, prevSchema);
      const tCols = this._collections.get(tid);
      if (tCols)
        this._collections.set(
          tid,
          tCols.filter((c) => String(c._id) !== schemaId),
        );
    }
  }

  /**
   * Apply a structural delta (create / update / move / rename / delete) directly
   * to the store — O(delta) instead of re-reading + re-syncing the whole tree.
   * The caller must already have persisted the delta to the DB (the durability
   * point), so no rollback snapshot is needed here.
   */
  applyOperations(
    operations: Array<{ type: string; node: ContentNodeInput }>,
    tenantId?: string | null,
  ): void {
    const tid = this._tenantKey(tenantId);
    const bulkIndex = operations.length > 4 ? this._buildBulkIndexCaches() : undefined;
    for (const op of operations) {
      const node = op.node;
      if (op.type === "delete") {
        let id = node._id != null ? String(node._id) : "";
        if (!id && node.path) id = this._pathIndex.get(node.path) ?? "";
        if (id) {
          const existing = this._allNodes.get(id);
          this.remove(id);
          if (bulkIndex && existing) {
            const removedTid = existing.tenantId || "global";
            bulkIndex.nodeIndexByTenant.delete(removedTid);
            bulkIndex.colIndexByTenant.delete(removedTid);
          }
        }
        continue;
      }
      const id = node._id != null ? String(node._id) : "";
      if (!id) continue;
      const existing = this._allNodes.get(id);
      const next = existing
        ? ({
            ...existing,
            ...node,
            _id: existing._id ?? node._id,
            tenantId: existing.tenantId ?? tid,
          } as ContentNode)
        : ({ ...node, _id: node._id ?? id, tenantId: tid } as ContentNode);
      this._upsertInternal(next, bulkIndex);
    }
    this.updateVersion();
  }

  updateVersion() {
    this._clientNodesCache.clear();
    this._collectionsCache.clear();
    this._collectionLookupCache.clear();
    this._childrenCache.clear();
    this._firstCollectionMemo.clear();
    this.contentVersion++;
  }

  getCollectionStats(id: string, tenantId?: string | null) {
    const col = this.getCollection(id, tenantId);
    if (!col) return null;
    return {
      _id: col._id,
      name: col.name,
      icon: col.icon || "mdi:folder",
      path: getSchemaPath(col),
      fieldCount: (col.fields || []).length,
      hasRevisions: col.revision || false,
      hasLivePreview: !!col.livePreview,
      status: col.status || "active",
    };
  }

  clear(tenantId?: string) {
    if (tenantId) {
      this._collections.delete(tenantId);
      this._nodes.delete(tenantId);
      this._clientNodesCache.delete(tenantId);
      this._initializedTenants.delete(tenantId);
      // Remove from allNodes + indexes
      for (const [id, node] of this._allNodes.entries()) {
        if (node.tenantId === tenantId) {
          this._allNodes.delete(id);
          if (node.path) this._pathIndex.delete(node.path);
          if (node.collectionDef?._id) {
            const sid = String(node.collectionDef._id);
            this._schemas.delete(sid);
            this._unindexSchemaAliases(sid, node.collectionDef);
          }
        }
      }
    } else {
      this._collections.clear();
      this._nodes.clear();
      this._schemas.clear();
      this._allNodes.clear();
      this._pathIndex.clear();
      this._schemaAliasIndex.clear();
      this._initializedTenants.clear();
    }
    this.updateVersion();
  }
}

// Global Singleton logic
const globalTarget = globalThis as Record<string, unknown>;
if (!globalTarget[STORE_KEY]) {
  globalTarget[STORE_KEY] = new ContentStore();
}
export const contentStore = globalTarget[STORE_KEY] as ContentStore;
