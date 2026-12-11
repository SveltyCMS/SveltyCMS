/**
 * @file src/content/prewarm.ts
 * @description Boot-Warmup for the content write path.
 *
 * The cold-write penalty (first `create`/`update`/`mixed` after a fresh server
 * start) is dominated by lazy per-collection initialisation that would otherwise
 * happen on the first write:
 *
 *   - `getModelResilient(dbAdapter, schema)`  -> loads the collection model from
 *     the DB and populates the `collectionModelCache` WeakMap (schema-store).
 *   - `getOrCompilePrepPlan(schema)`          -> compiles the sanitize/truncate
 *     plan and populates the `prepPlanCache` WeakMap (content-write-prep.server).
 *   - `resolveSchema(...)`                     -> warms `_schemaCache`.
 *
 * Pre-warming these caches at boot removes the one-time ~10ms (update) /
 * ~2ms (create) cold cost from the first real write, and is purely additive —
 * it performs no writes, no side effects, and never blocks or mutates data.
 *
 * Features are preserved: this only moves the lazy initialisation earlier; it
 * does not change schema, model, or field semantics.
 *
 * @module
 */

import type { IDBAdapter } from "@src/databases/db-interface";

export interface PrewarmOptions {
  tenantId: string | null;
}

/**
 * Warm the write-path caches for every collection belonging to a tenant.
 *
 * Uses dynamic imports to avoid top-level import cycles with the content
 * engine (same technique already used in content/index.server.ts).
 *
 * @param dbAdapter - database adapter (DatabaseAdapter === IDBAdapter)
 * @param tenantId  - tenant whose collections should be pre-warmed
 * @returns number of collections that were pre-warmed
 */
export async function prewarmWritePath(
  dbAdapter: IDBAdapter,
  tenantId: string | null = null,
): Promise<number> {
  try {
    const [
      { contentStore },
      { getModelResilient, collectionModelCache },
      { getOrCompilePrepPlan },
    ] = await Promise.all([
      import("@stores/content-registry.svelte"),
      import("@services/sdk/namespaces/collections/schema-store"),
      import("./content-write-prep.server"),
    ]);

    const schemas = contentStore.getAllCollections(tenantId);

    // Pre-warm all collection models and prep plans concurrently instead of serially.
    await Promise.allSettled(
      schemas.map(async (schema) => {
        if (!schema || !schema._id) return;

        if (!collectionModelCache.has(schema)) {
          try {
            const model = await getModelResilient(dbAdapter, schema);
            collectionModelCache.set(schema, model);
          } catch {
            // Model creation may fail if the collection has no rows yet; first write retries lazily.
          }
        }

        try {
          getOrCompilePrepPlan(schema as unknown as Parameters<typeof getOrCompilePrepPlan>[0]);
        } catch {
          // Best-effort: a malformed schema must not fail boot.
        }
      }),
    );

    return schemas.length;
  } catch {
    // Warmup is strictly best-effort — a failure here must never block boot.
    return 0;
  }
}
