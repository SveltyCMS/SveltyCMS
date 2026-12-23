/**
 * @file tests/helpers/store-resets.ts
 * @description Shared reset helpers for the singleton stores the unit suites exercise.
 *
 * Features:
 * - Resets the collection state singleton to its neutral, order-independent form
 * - Resets the collection metadata (favorites/tags) singleton for a given user
 * - Resets the content registry singleton to a clean, uninitialized state
 *
 * Stores that already expose a single-purpose public reset (`toast.clear()`,
 * `setupStore.clear()`, `resetSystemState()`) are intentionally not wrapped here:
 * those call sites are already a one-liner and need no abstraction.
 */
import { collectionMetadata, collections } from "@src/stores/collection-store.svelte";
import { contentStore } from "@src/stores/content-registry.svelte";

/**
 * Reset the collection state singleton to its neutral form via its public API.
 *
 * Mirrors the manual `beforeEach` reset that used to live in
 * `collection-store-reactive.test.ts`, so no test semantics change. `mode`,
 * `activeValue`, `active`, `all`, `loading`, `error`, `currentId` and the
 * selection are all writable `$state` fields; `setContentStructure([])` also
 * clears any pending draft hash left behind by the stale-echo test.
 */
export function resetCollectionState(target: typeof collections = collections): void {
  target.loading = false;
  target.error = null;
  target.currentId = null;
  target.mode = "view";
  target.active = null;
  target.activeValue = {};
  target.all = {};
  target.setContentStructure([]);
  target.clearSelected();
  target.resetChanges();
}

/** Reset the collection metadata singleton (favorites + tags) for a given user. */
export function resetCollectionMetadata(userId = "test_user"): void {
  collectionMetadata.setUserId(userId);
  collectionMetadata.favorites = [];
  collectionMetadata.tagMap = {};
}

/** Reset the content registry singleton to a clean, uninitialized state. */
export function resetContentStore(target: typeof contentStore = contentStore): void {
  target.clear();
  target.initState = "uninitialized";
}
