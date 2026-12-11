/**
 * @file src/services/sdk/namespaces/collections/post-write.ts
 * @description
 * Post-write side effects for the collections namespace: synchronous L1
 * eviction, tick-debounced L2 invalidation, workflow initialization,
 * pub/sub broadcasts, plugin lifecycle hooks, and coalesced outbox emission.
 *
 * Everything here runs detached from the HTTP/SDK response path and is
 * best-effort — side effects must never surface to the caller.
 *
 * ### Features:
 * - synchronous scoped L1 eviction (even when skipSideEffects is set)
 * - tick-debounced + coalesced L2 pattern clears keyed by `${tenant}:${schemaId}`
 * - workflow init only on create after a lookup has cached a definition
 * - outbox batch queue with chunked (8) bounded parallel emission
 * - plugin afterSave/afterDelete + beforeSave hooks with tenant settings cache
 */

import { FastLRU } from "@utils/native-utils";
import { logger } from "@utils/logger";
import { isAppError, raise } from "@utils/error-handling";
import { PROFILE_WRITE_ENABLED, profileMark } from "@utils/write-profiler";
import { nowISODateString } from "@src/utils/date";
import { cacheService } from "@src/databases/cache/cache-service";
import { collectionTableName } from "@src/databases/core/collection-name";
import { pluginRegistry } from "@src/plugins/registry";
import { wasmPluginRunner } from "@src/plugins/wasm/wasm-plugin-runner";
import type { WasmHookFailurePolicy, WasmHostContext } from "@src/plugins/wasm/types";
import type { PluginContext, PluginLifecycleHooks } from "@src/plugins/types";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";
import type { PointEntryPatch } from "@src/services/cache/response-cache";
import type { LocalApiOptions } from "../types";
import { evictRequestCache } from "./request-cache";
import {
  getResponseCacheLazy,
  getOutboxLazy,
  getPubSubLazy,
  getWorkflowServiceLazy,
} from "./lazy-services";
import { recordWriteAccess } from "@src/services/intelligence/behavioral-learner";
import { workflowKnownAbsent } from "@src/services/background/workflow-presence";

/** True when the caller explicitly opted out of write side effects — no outbox, workflow, plugin afterSave, or L2 fan-out. */
export function shouldSkipWriteSideEffects(options: LocalApiOptions): boolean {
  return options.skipSideEffects === true;
}

/**
 * Coalesced Microtask Queue for PubSub entryUpdated events.
 * Fast sequential/batch writes coalesce onto a single microtask flush.
 */
interface PendingPubSubEvent {
  collection: string;
  id: string;
  action: string;
  data: any;
  timestamp: string;
  tenantId?: string | null;
  user: any;
}

const _pendingPubSubQueue: PendingPubSubEvent[] = [];
let _pubSubFlushScheduled = false;
let _pubSubRef: Awaited<ReturnType<typeof getPubSubLazy>> | null = null;
let _responseCacheRef: Awaited<ReturnType<typeof getResponseCacheLazy>> | null = null;

function queuePubSubEntryUpdated(event: PendingPubSubEvent): void {
  _pendingPubSubQueue.push(event);
  if (!_pubSubFlushScheduled) {
    _pubSubFlushScheduled = true;
    queueMicrotask(async () => {
      const batch = _pendingPubSubQueue.splice(0, _pendingPubSubQueue.length);
      _pubSubFlushScheduled = false;
      if (batch.length === 0) return;

      try {
        const pubSub = _pubSubRef ?? (_pubSubRef = await getPubSubLazy());
        const { eventBus } = await import("@src/services/background/automation/event-bus");
        for (let i = 0; i < batch.length; i++) {
          pubSub.publish("entryUpdated", batch[i]);
          eventBus.emit(`entry:${batch[i].action}` as Parameters<typeof eventBus.emit>[0], {
            ...batch[i],
            tenantId: batch[i].tenantId ?? "default",
          });
        }
      } catch {
        /* best-effort */
      }
    });
  }
}

/**
 * Tick-debounce set for cache invalidation: coalesces consecutive writes in
 * the same macrotask into a single clear pass (keyed by tenant + schema).
 */
let _pendingInvalidationTasks = new Set<string>();
let _pendingInvalidationDirty = new Set<string>();
/**
 * Per-request-key set of the SPECIFIC document ids written during a coalesced
 * tick. Lets the flush clear only the touched docs (`doc:<coll>:<id>`) instead
 * of every cached per-id entry — the fix for the O(#docs) write cliff at scale.
 */
const _pendingInvalidationIds = new Map<string, Set<string>>();
/**
 * Per-request-key map of lazy point-cache patches (`null` disables patching
 * and forces eviction when an unsafe or non-patch write touches the same id
 * during the same coalesced tick).
 */
const _pendingInvalidationPatches = new Map<string, Record<string, PointEntryPatch | null>>();
/** Set free-list — recycles per-tick id Sets instead of re-allocating one per coalesced write burst. */
const _idSetPool: Set<string>[] = [];
const acquireIdSet = (): Set<string> => _idSetPool.pop() ?? new Set<string>();
const releaseIdSet = (ids: Set<string>): void => {
  ids.clear();
  _idSetPool.push(ids);
};

/**
 * Invalidate L1 (synchronous, scoped) + L2 (tick-debounced, coalesced).
 * Consecutive writes in the same macrotask (batch saves, importers) coalesce
 * into ONE pass. Collection-wide list/count caches are cleared by tag
 * (O(#list-keys)); per-id document caches are cleared surgically by the ids
 * actually written (O(#writes)) — never a scan over all cached documents.
 * Microtasks drain before the next macrotask, so no reader can observe a
 * stale entry between the write and the debounced clear — zero consistency
 * cost.
 *
 * Every write is STRUCTURAL: a list or GraphQL body embeds the written row, and
 * any field may be one that such a body sorts, filters or projects on, so
 * keeping either warm would serve a stale body for the whole TTL. The written
 * ids only narrow the point tier, so sibling `findById` turbo hits stay warm.
 */
export function invalidateCache(
  schema: Schema,
  tenantId?: DatabaseId | null,
  opts?: {
    skipRequestCacheClear?: boolean;
    writtenId?: string;
    writtenIds?: readonly string[];
    entryPatch?: PointEntryPatch;
    entryPatches?: Record<string, PointEntryPatch | null>;
  },
): void {
  queueInvalidation(
    schema,
    tenantId,
    opts?.skipRequestCacheClear === true,
    opts?.writtenId,
    opts?.writtenIds,
    opts?.entryPatch,
    opts?.entryPatches,
  );
}

/**
 * Positional-arg core of invalidateCache so the per-write caller
 * (schedulePostWrite) skips the options-object allocation; all invalidation
 * semantics live here.
 */
function queueInvalidation(
  schema: Schema,
  tenantId: DatabaseId | null | undefined,
  skipRequestCacheClear: boolean,
  writtenId: string | undefined,
  writtenIds: readonly string[] | undefined,
  entryPatch?: PointEntryPatch,
  entryPatches?: Record<string, PointEntryPatch | null>,
): void {
  if (!skipRequestCacheClear) {
    evictRequestCache(schema._id as string, tenantId as string);
  }
  if (schema._id) {
    cacheService.bumpCollectionEpoch(schema._id as string, tenantId as string | null | undefined);
  }

  const tenantKey = (tenantId as string) || "default";
  const schemaId = schema._id as string | undefined;
  const requestKey = `${tenantKey}:${schemaId ?? "*"}`;

  if (schemaId && (writtenId || writtenIds?.length)) {
    let ids = _pendingInvalidationIds.get(requestKey);
    if (!ids) {
      ids = acquireIdSet();
      _pendingInvalidationIds.set(requestKey, ids);
    }
    if (writtenId) {
      ids.add(writtenId);
      let patchMap = _pendingInvalidationPatches.get(requestKey);
      if (entryPatch) {
        if (!patchMap) {
          patchMap = {};
          _pendingInvalidationPatches.set(requestKey, patchMap);
        }
        const existing = patchMap[writtenId];
        if (existing === null) {
          // A prior non-patch write in the same tick disabled in-place patching for this id.
        } else if (existing) {
          Object.assign(existing.patch, entryPatch.patch);
          if (entryPatch.updatedAt) existing.updatedAt = entryPatch.updatedAt;
        } else {
          patchMap[writtenId] = {
            patch: { ...entryPatch.patch },
            updatedAt: entryPatch.updatedAt,
          };
        }
      } else {
        if (!patchMap) {
          patchMap = {};
          _pendingInvalidationPatches.set(requestKey, patchMap);
        }
        patchMap[writtenId] = null;
      }
    }
    if (writtenIds) {
      for (const id of writtenIds) {
        ids.add(id);
        let patchMap = _pendingInvalidationPatches.get(requestKey);
        if (!patchMap) {
          patchMap = {};
          _pendingInvalidationPatches.set(requestKey, patchMap);
        }
        const incoming = entryPatches?.[id];
        if (incoming && patchMap[id] !== null) {
          const existing = patchMap[id];
          if (existing) {
            Object.assign(existing.patch, incoming.patch);
            if (incoming.updatedAt) existing.updatedAt = incoming.updatedAt;
          } else {
            patchMap[id] = { patch: { ...incoming.patch }, updatedAt: incoming.updatedAt };
          }
        } else {
          patchMap[id] = null;
        }
      }
    }
  }

  if (_pendingInvalidationTasks.has(requestKey)) {
    _pendingInvalidationDirty.add(requestKey);
    return;
  }
  _pendingInvalidationTasks.add(requestKey);

  queueMicrotask(async () => {
    const ids = _pendingInvalidationIds.get(requestKey);
    _pendingInvalidationIds.delete(requestKey);
    const rawPatches = _pendingInvalidationPatches.get(requestKey);
    _pendingInvalidationPatches.delete(requestKey);
    let cleanPatches: Record<string, PointEntryPatch> | undefined;
    if (rawPatches) {
      for (const id of Object.keys(rawPatches)) {
        const val = rawPatches[id];
        if (val) (cleanPatches ??= {})[id] = val;
      }
    }
    try {
      const rc = _responseCacheRef ?? (_responseCacheRef = await getResponseCacheLazy());
      if (schemaId) {
        const tagsToClear: string[] = [
          `collection:${schemaId}`,
          `count:${schemaId}`,
          "res:graphql",
          `res:graphql:${schemaId}`,
          `res:${schemaId}`,
        ];
        const physicalSchemaId = collectionTableName(schemaId);
        if (physicalSchemaId !== schemaId) {
          tagsToClear.push(`collection:${physicalSchemaId}`, `count:${physicalSchemaId}`);
        }
        if (ids) {
          // Only the written documents' per-id tags: a single-row PATCH must not
          // un-cache every sibling `findById` body.
          for (const id of ids) tagsToClear.push(`doc:${schemaId}:${id}`);
        }
        void cacheService.clearByTags(tagsToClear, tenantKey, { debounceMs: 75 }).catch(() => {});
        // Lists/GraphQL are always evicted (a cached body embeds the written row);
        // the point tier is narrowed to the ids actually written so sibling
        // findById turbo hits survive a single-row PATCH (mixed workload).
        rc.invalidateLocal(
          schemaId,
          tenantKey,
          ids && ids.size > 0
            ? { entryIds: Array.from(ids), entryPatches: cleanPatches }
            : undefined,
        );
      } else {
        void rc.invalidateAll(tenantKey).catch(() => {});
      }
    } catch (error) {
      logger.debug("[post-write] suppressed error", error);
    } finally {
      if (ids) releaseIdSet(ids);
      _pendingInvalidationTasks.delete(requestKey);
      if (_pendingInvalidationDirty.has(requestKey)) {
        _pendingInvalidationDirty.delete(requestKey);
        // Writes that landed while this flush was in flight live in a fresh id
        // set (the flushed one was detached above). Replay them with their own
        // ids: a replay that dropped the id list would clear neither the `doc:`
        // tags nor narrow the point tier, leaving the last write's HTTP body
        // stale for the full TTL.
        const replayIds = _pendingInvalidationIds.get(requestKey);
        const replayIdList = replayIds ? Array.from(replayIds) : undefined;
        if (replayIds) {
          _pendingInvalidationIds.delete(requestKey);
          releaseIdSet(replayIds);
        }
        const replayPatches = _pendingInvalidationPatches.get(requestKey);
        if (replayPatches) _pendingInvalidationPatches.delete(requestKey);
        queueInvalidation(
          schema,
          tenantId,
          true,
          undefined,
          replayIdList,
          undefined,
          replayPatches,
        );
      }
    }
  });
}

/**
 * Detach post-write work from the HTTP/SDK response path.
 * Always clears L1 request cache synchronously; turbo L1 + L2 are microtasked
 * (or skipped when the caller passes skipSideEffects explicitly).
 */
export function schedulePostWrite(
  dbAdapter: IDBAdapter,
  action: "create" | "update" | "delete",
  schema: Schema,
  collectionId: string,
  tenantId: DatabaseId | null | undefined,
  id: string,
  data: any,
  user: any,
  options: LocalApiOptions,
  entryPatch?: PointEntryPatch,
): void {
  // L1 clear must be sync so same-tick reads don't see stale request-scoped cache
  evictRequestCache(schema._id as string, tenantId as string);

  if (shouldSkipWriteSideEffects(options)) {
    return;
  }

  const schemaId = schema._id as string;
  const tid = tenantId ? String(tenantId) : undefined;

  // L2 invalidation starts IMMEDIATELY (debounced + coalesced) — never behind
  // workflow/pubsub work, so save-then-read can't race a stale cached list.
  //
  // Every action is structural, including a single-id update: a cached list
  // body embeds the written row, and any field may be one that list sorts or
  // filters on, so `collection:` / `res:` / `res:graphql` tags are always
  // cleared. The written id only narrows the point tier (sibling `findById`
  // turbo hits stay warm).
  queueInvalidation(schema, tenantId, true, id, undefined, entryPatch);

  if ((action === "create" || action === "update") && !options.skipReturning) {
    recordWriteAccess(tid || "global", schemaId, id);
  }

  // Publish/unpublish/delete side events are emitted here (not by
  // `persistWithOutbox`) because only this lane still sees the caller's write
  // options: `permanent` distinguishes a soft delete from a hard DELETE, and a
  // status transition is what a publish-only webhook subscribes to.
  queueEntryLifecycleEvents(action, schema, tenantId, id, data, user, options, entryPatch);

  const hookName = action === "create" || action === "update" ? "afterSave" : "afterDelete";
  const hasPluginHook = pluginRegistry.hasAnyHook(hookName);
  // Enrolment must NOT depend on a warm presence note (cold process) and must
  // NOT be gated on `!options.skipReturning`: `Prefer: return=minimal` is the
  // default REST write mode (sets `skipReturning: true`) and still carries the
  // created `id`. Callers opting out of side effects pass `skipSideEffects`
  // (handled above); collections with no workflow cache absence for 60 s via
  // `workflowKnownAbsent` so benchmark/hot lanes stay zero-DB-overhead.
  const needsWorkflow = action === "create" && Boolean(id) && !workflowKnownAbsent(schemaId, tid);

  if (!options.skipReturning) {
    queuePubSubEntryUpdated({
      collection: schema.name || schemaId,
      id,
      action,
      data,
      timestamp: nowISODateString(),
      tenantId,
      user,
    });
  }

  if (hasPluginHook || needsWorkflow) {
    queueMicrotask(() => {
      void (async () => {
        try {
          if (needsWorkflow) {
            try {
              const workflowService = await getWorkflowServiceLazy();
              // Idempotent + cached lookup: no definition → no row written.
              await workflowService.initializeWorkflow(id, schemaId, tid);
            } catch (error) {
              logger.warn(`[Collections] Workflow enrolment failed for ${schemaId}/${id}:`, error);
            }
          }

          if (hasPluginHook) {
            const after = triggerLifecycleHook(
              dbAdapter,
              hookName,
              collectionId,
              data ?? id,
              options,
              schema,
            );
            if (after && typeof after.then === "function") await after;
          }
        } catch (error) {
          logger.warn(`[Collections] Post-write side effect failed for ${schemaId}/${id}:`, error);
        }
      })();
    });
  }
}

/** Tenant settings cache shared by plugin lifecycle hooks. */
const _tenantSettingsCache = new FastLRU<string, { settings: any }>({
  max: 200,
  ttl: 10_000,
});

/**
 * Run a plugin lifecycle hook (beforeSave on the critical path, afterSave /
 * afterDelete post-write). Plugin hooks never throw to callers — failures
 * are logged and the hook chain continues.
 */
export function triggerLifecycleHook(
  dbAdapter: IDBAdapter,
  hookName: keyof PluginLifecycleHooks,
  collectionId: string,
  data: any,
  options: LocalApiOptions,
  schema: Schema,
): any {
  // beforeSave runs on the critical path — bail sync when no plugin implements it
  if (!pluginRegistry.hasAnyHook(hookName)) {
    return data;
  }
  return triggerLifecycleHookAsync(dbAdapter, hookName, collectionId, data, options, schema);
}

async function triggerLifecycleHookAsync(
  dbAdapter: IDBAdapter,
  hookName: keyof PluginLifecycleHooks,
  collectionId: string,
  data: any,
  options: LocalApiOptions,
  schema: Schema,
): Promise<any> {
  const plugins = pluginRegistry.getAll();
  if (plugins.length === 0) {
    return data;
  }

  const { tenantId, user, system } = options;
  const effectiveUser = system ? { _id: "system", role: "admin", isAdmin: true } : user;
  const activeTenantId = (tenantId || "default") as string;

  let settings: any = {};
  const cachedSettings = _tenantSettingsCache.get(activeTenantId);
  if (cachedSettings) {
    settings = cachedSettings.settings;
  } else if (dbAdapter.system?.tenants && typeof dbAdapter.system.tenants.getById === "function") {
    const systemSettings = await dbAdapter.system.tenants.getById(activeTenantId as DatabaseId);
    settings = (systemSettings as any).success ? (systemSettings as any).data?.settings || {} : {};
    _tenantSettingsCache.set(activeTenantId, {
      settings,
    });
  }

  let finalData = data;

  for (const entry of plugins) {
    const isWasm = wasmPluginRunner.isWasmPlugin(entry.metadata.id);
    const hook = (entry.hooks as any)?.[hookName];
    if (hook || isWasm) {
      if (
        !(await pluginRegistry.isEnabledForCollection(
          entry.metadata.id,
          collectionId,
          activeTenantId as string,
          schema,
        ))
      )
        continue;

      const state = await pluginRegistry.getPluginState(
        entry.metadata.id,
        activeTenantId as string,
      );

      try {
        if (isWasm) {
          const wasmHostContext: WasmHostContext = {
            pluginId: entry.metadata.id,
            tenantId: activeTenantId as string,
            user: effectiveUser as any,
            dbAdapter,
            collectionSchema: schema,
            pluginConfig: state?.settings || {},
            capabilities: new Set(
              (entry.metadata as any).capabilities || ["db:read", "db:write:own"],
            ),
            stats: {
              queryCount: 0,
              bytesWritten: 0,
              startTimeMs: performance.now(),
            },
          };

          const wasmResult = await wasmPluginRunner.executeHook(
            entry.metadata.id,
            hookName,
            { collectionId, data: finalData },
            wasmHostContext,
          );

          if (!wasmResult.success) {
            const effectivePolicy: WasmHookFailurePolicy =
              (entry.metadata as any).hookFailurePolicies?.[hookName] ??
              (entry.metadata as any).defaultFailurePolicy ??
              (hookName === "beforeSave" ? "fail-closed" : "fail-open");

            if (effectivePolicy === "fail-closed") {
              raise(
                500,
                `WASM plugin "${entry.metadata.id}" failed in hook "${hookName}": ${wasmResult.error || "Execution failed"}`,
                "PLUGIN_HOOK_FAILED",
              );
            } else {
              logger.warn(
                `[LifecycleHook] WASM plugin "${entry.metadata.id}" hook "${hookName}" soft-failed (fail-open): ${wasmResult.error}`,
              );
            }
          } else if (hookName === "beforeSave" && wasmResult.data !== undefined) {
            const returned = (wasmResult.data as any)?.data ?? wasmResult.data;
            if (returned && typeof returned === "object") {
              finalData = returned;
            }
          }
        } else if (hook) {
          const context: PluginContext = {
            collectionSchema: schema,
            dbAdapter,
            language: (options as any).language || "en",
            tenantId: activeTenantId as string,
            user: effectiveUser as any,
            settings,
            pluginConfig: state?.settings || {},
          };

          if (hookName === "beforeSave") {
            finalData = await (hook as any)(context, collectionId, finalData);
          } else {
            await (hook as any)(context, collectionId, finalData);
          }
        }
      } catch (err) {
        if (isAppError(err) || (err as any)?.code === "PLUGIN_HOOK_FAILED") {
          throw err;
        }
        logger.error(`[PluginSystem] Error in ${entry.metadata.id} hook ${String(hookName)}:`, err);
      }
    }
  }
  return finalData;
}

interface PendingOutboxItem {
  schema: Schema;
  tenantId: DatabaseId | null | undefined;
  action: string;
  id: string;
  data: any;
  user: any;
  /** Extra webhook payload fields (e.g. the soft-delete marker). */
  payloadExtra?: Record<string, unknown>;
}

const PUBLISHED_STATUSES = new Set(["publish", "published"]);

/**
 * Last status observed for an entry in this process. The write lane only sees
 * the post-write document, so a status transition needs the prior value to
 * avoid firing `entry:publish` on every save of an already-published row.
 * Bounded + TTL so a long-lived process cannot grow it without bound.
 */
const entryStatusCache = new FastLRU<string, string>({ max: 5000, ttl: 10 * 60_000 });

function entryStatusKey(
  tenantId: DatabaseId | null | undefined,
  collectionId: string,
  id: string,
): string {
  return `${tenantId ? String(tenantId) : "global"}:${collectionId}:${id}`;
}

function readEntryStatus(data: unknown): string | null {
  const status = (data as { status?: unknown } | null | undefined)?.status;
  return typeof status === "string" ? status.toLowerCase() : null;
}

function isPublishedStatus(status: string | null): boolean {
  return status !== null && PUBLISHED_STATUSES.has(status);
}

/**
 * Queue the lifecycle events a webhook/automation subscriber selects by name:
 *
 * - create/update still emit their base `entry:create`/`entry:update` event
 *   through `persistWithOutbox`; this function only adds `entry:publish` on a
 *   draft→published transition (or a published create) and `entry:unpublish`
 *   on the reverse transition.
 * - delete is emitted ONLY here: `persistWithOutbox` cannot see `permanent`, so
 *   its generic event would omit the soft-delete marker. The base delete is
 *   therefore suppressed there (see `persistWithOutbox`).
 */
function queueEntryLifecycleEvents(
  action: "create" | "update" | "delete",
  schema: Schema,
  tenantId: DatabaseId | null | undefined,
  id: string,
  data: unknown,
  user: { _id?: unknown } | null | undefined,
  options: LocalApiOptions,
  entryPatch?: PointEntryPatch,
): void {
  const collectionId = String(schema._id);
  const key = entryStatusKey(tenantId, collectionId, id);
  const nextStatus = readEntryStatus(data);

  if (action === "delete") {
    entryStatusCache.delete(key);
    const permanent = options.permanent === true;
    scheduleOutboxEvent({
      schema,
      tenantId,
      action: "delete",
      id,
      data: null,
      user,
      payloadExtra: { permanent, softDelete: !permanent, isDeleted: !permanent },
    });
    return;
  }

  const previousStatus = entryStatusCache.get(key) ?? null;
  if (nextStatus !== null) entryStatusCache.set(key, nextStatus);

  const publishTransition = isPublishedStatus(nextStatus) && !isPublishedStatus(previousStatus);
  const unpublishTransition =
    isPublishedStatus(previousStatus) && nextStatus !== null && !isPublishedStatus(nextStatus);

  if (action === "create" && isPublishedStatus(nextStatus)) {
    scheduleOutboxEvent({ schema, tenantId, action: "publish", id, data, user });
    return;
  }

  if (action === "update") {
    // `entryPatch` is only built when the write did NOT carry `status`
    // (`canPatchPointCache` requires the absence of that key). Its presence is
    // therefore a cheap "this was an ordinary edit" signal that suppresses a
    // spurious publish for an already-published row on a cold process.
    const statusMayHaveChanged = entryPatch === undefined;
    if (statusMayHaveChanged && publishTransition) {
      scheduleOutboxEvent({ schema, tenantId, action: "publish", id, data, user });
    } else if (statusMayHaveChanged && unpublishTransition) {
      scheduleOutboxEvent({ schema, tenantId, action: "unpublish", id, data, user });
    }
    // A restore performed through the update lane (isDeleted cleared) emits the
    // same event as the Trash restore lane.
    if ((data as { isDeleted?: unknown } | null)?.isDeleted === false) {
      scheduleOutboxEvent({
        schema,
        tenantId,
        action: "restore",
        id,
        data,
        user,
        payloadExtra: { restored: true, softDelete: false },
      });
    }
  }
}

/**
 * Emit `entry:restore` after a soft-deleted row is restored. Exported so the
 * restore lane (Trash) shares the coalesced outbox queue with every other
 * lifecycle event; the write itself is performed by the adapter.
 */
export function scheduleEntryRestoreEvent(
  schema: Schema,
  collectionId: string,
  tenantId: DatabaseId | null | undefined,
  id: string,
  data: unknown,
  user: { _id?: unknown } | null | undefined,
): void {
  scheduleOutboxEvent({
    schema,
    tenantId,
    action: "restore",
    id,
    data: data ?? { _id: id, collectionId },
    user,
    payloadExtra: { restored: true, softDelete: false, permanent: false },
  });
}

let _pendingOutboxBatch: PendingOutboxItem[] = [];
let _outboxFlushScheduled = false;

/**
 * Schedule outbox event into a coalesced batch to avoid event-loop microtask saturation.
 */
let _outboxRef: {
  isOutboxDisabled: () => boolean;
  outboxService: { enqueueBuffered: (...args: any[]) => unknown };
} | null = null;

function enqueueOne(entry: PendingOutboxItem): void {
  // A missing tenant scope (undefined / "") is a fire-and-forget side effect on
  // an already-committed write — skip the outbox event rather than throw (which
  // would crash persistWithOutbox). null (explicit global) and real strings pass
  // through unchanged; never synthesize a tenant id.
  if (entry.tenantId === undefined || entry.tenantId === "") return;

  const eventType =
    entry.action === "create"
      ? "entry:create"
      : entry.action === "update"
        ? "entry:update"
        : entry.action === "delete"
          ? "entry:delete"
          : `entry:${entry.action}`;
  _outboxRef!.outboxService.enqueueBuffered(
    eventType,
    "entry",
    entry.id,
    {
      collection: entry.schema.name || (entry.schema._id as string),
      collectionId: entry.schema._id,
      id: entry.id,
      action: entry.action,
      data: entry.data,
      userId: entry.user?._id,
      ...entry.payloadExtra,
    },
    entry.tenantId,
  );
}

function isOutboxDisabledEnv(): boolean {
  return process.env.DISABLE_OUTBOX === "true" || process.env.DISABLE_OUTBOX === "1";
}

function scheduleOutboxEvent(item: PendingOutboxItem): void {
  if (isOutboxDisabledEnv()) return;
  if (_outboxRef) {
    if (_outboxRef.isOutboxDisabled()) return;
    enqueueOne(item);
    return;
  }
  _pendingOutboxBatch.push(item);
  if (_outboxFlushScheduled) return;
  _outboxFlushScheduled = true;
  queueMicrotask(() => {
    const batch = _pendingOutboxBatch;
    _pendingOutboxBatch = [];
    _outboxFlushScheduled = false;
    void enqueueOutboxBatch(batch);
  });
}

async function enqueueOutboxBatch(batch: PendingOutboxItem[]): Promise<void> {
  if (batch.length === 0 || isOutboxDisabledEnv()) return;
  try {
    const mod = await getOutboxLazy();
    _outboxRef = { isOutboxDisabled: mod.isOutboxDisabled, outboxService: mod.outboxService };
    if (mod.isOutboxDisabled()) return;
    for (let i = 0; i < batch.length; i++) enqueueOne(batch[i]);
  } catch (error) {
    logger.debug("[post-write] suppressed error", error);
  }
}

/** Shared frozen empty tx-options — every caller only spreads it, never mutates. */
const EMPTY_TX_OPTS: Record<string, unknown> = Object.freeze({});

/**
 * Persist a mutation; schedule outbox emit off the critical path.
 *
 * A standalone write is one INSERT/UPDATE/DELETE and is natively atomic. A
 * transactional caller (draft promotion) supplies the adapter handle so the
 * statement joins its transaction, and an `afterCommit` queue so the outbox
 * event is emitted only once that transaction lands.
 */
export async function persistWithOutbox(
  action: "create" | "update" | "delete",
  write: (txOpts: Record<string, unknown>) => Promise<any>,
  schema: Schema,
  tenantId: DatabaseId | null | undefined,
  user: any,
  getId: (result: any) => string,
  getData: (result: any) => any,
  options?: {
    skipSideEffects?: boolean;
    skipReturning?: boolean;
    transaction?: unknown;
    afterCommit?: Array<() => void>;
  },
): Promise<any> {
  const writeMark = PROFILE_WRITE_ENABLED ? profileMark("ns:persist:adapter-write") : null;
  const result = await write(
    options?.transaction ? { transaction: options.transaction } : EMPTY_TX_OPTS,
  );
  writeMark?.();
  if (result?.success) {
    const id = getId(result);
    // Delete is emitted by `schedulePostWrite`, which still has the caller's
    // `permanent` option and can mark a soft delete in the payload. Emitting the
    // generic event here as well would duplicate it without that marker.
    if (id && action !== "delete" && !options?.skipSideEffects && !isOutboxDisabledEnv()) {
      const outboxMark = PROFILE_WRITE_ENABLED ? profileMark("ns:persist:outbox") : null;
      const emit = () =>
        scheduleOutboxEvent({
          schema,
          tenantId,
          action,
          id,
          data: getData(result),
          user,
        });
      // Inside a transaction the event must wait for COMMIT; a handle without a
      // queue cannot be deferred, so the event is dropped rather than emitted
      // for a write that may still roll back.
      if (options?.transaction) options.afterCommit?.push(emit);
      else emit();
      outboxMark?.();
    }
  }
  return result;
}
