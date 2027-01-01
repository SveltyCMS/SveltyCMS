/**
 * @file src/utils/navigation.ts
 * @description Unified navigation system for SveltyCMS.
 *
 * ### Hardening (audit 2026-07):
 * - Race-condition guard: AbortController cancels stale navigation promises on rapid clicks
 * - Memory-leak protection: preloadTimers properly cleaned up with proper ReturnType typing
 * - encodeURIComponent: entryId is URL-encoded for safety
 *
 * Consolidates:
 * - NavigationManager (locking, mode transitions, loading state)
 * - Navigation Utilities (preloading, URL parsing, reflection)
 */

import { goto, preloadData } from "$app/navigation";
import { page } from "$app/state";
import type { ReadonlyURLSearchParams } from "$app/state";
import {
  setCollectionValue,
  collections,
  type ModeType,
} from "@src/stores/collection-store.svelte";
import { globalLoadingStore, loadingOperations } from "@src/stores/loading-store.svelte.ts";
import { modeTransitionGuard } from "@stores/mode-transition-guard.svelte";
import { logger } from "./logger";

const IS_BROWSER = typeof window !== "undefined";

// --- Types ---

interface ParsedURL {
  collectionPath: string;
  entryId?: string;
  language: string;
  mode: ModeType;
}

// --- Navigation Utilities ---

const preloadTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Preloads entry data with a delay to prevent aggressive prefetching.
 */
export function preloadEntry(entryId: string, currentPath: string, delay = 200): void {
  cancelPreload(entryId);

  const timer = setTimeout(async () => {
    try {
      const url = new URL(currentPath, window.location.origin);
      url.searchParams.set("edit", entryId);
      await preloadData(url.pathname + url.search);
    } catch (error) {
      logger.warn(`[Preload] Failed for ${entryId}`, error);
    } finally {
      preloadTimers.delete(entryId);
    }
  }, delay);

  preloadTimers.set(entryId, timer);
}

function cancelPreload(entryId: string): void {
  const timer = preloadTimers.get(entryId);
  if (timer) {
    clearTimeout(timer);
    preloadTimers.delete(entryId);
  }
}

// --- Safe navigation ---

/**
 * SvelteKit rejects a client-side navigation that a newer one superseded with
 * `new Error("navigation aborted")`. A fire-and-forget `goto()` that loses the
 * race (double click, debounced URL sync, a re-dispatched change event) would
 * otherwise surface as an unhandled rejection / pageerror.
 */
export function isNavigationAbortError(error: unknown): boolean {
  return error instanceof Error && error.message === "navigation aborted";
}

/**
 * `goto()` for handlers that cannot await it (event handlers, timers, debounced
 * URL syncs). A superseded navigation is ignored; any other failure is logged
 * instead of surfacing as an unhandled rejection.
 */
export async function navigateSafely(
  href: string | URL,
  options?: Parameters<typeof goto>[1],
): Promise<void> {
  try {
    if (options === undefined) {
      await goto(href);
    } else {
      await goto(href, options);
    }
  } catch (error) {
    if (!isNavigationAbortError(error)) {
      logger.error(`[navigation] Failed to navigate to ${String(href)}`, error);
    }
  }
}

/**
 * Reflects the current UI mode and entry in the URL without a full navigation.
 */
export function reflectModeInURL(
  mode: ModeType,
  entryId?: string,
  options: { replaceState?: boolean } = {},
): void {
  if (!IS_BROWSER) return;

  const url = new URL(window.location.href);
  url.searchParams.delete("edit");
  url.searchParams.delete("create");

  if (mode === "edit" && entryId) url.searchParams.set("edit", entryId);
  else if (mode === "create") url.searchParams.set("create", "true");

  const method = options.replaceState ? "replaceState" : "pushState";
  window.history[method]({}, "", url.toString());
}

/**
 * Parses the current URL to determine the mode and entry ID.
 * Accepts both mutable `URL` and SvelteKit 3's readonly page URL
 * (ReadonlyURLSearchParams) — parsing is read-only.
 */
export function parseURLToMode(
  url: URL | { searchParams: URLSearchParams | ReadonlyURLSearchParams; pathname: string },
): ParsedURL {
  const editParam = url.searchParams.get("edit");
  const createParam = url.searchParams.get("create");

  return {
    mode: editParam ? "edit" : createParam === "true" ? "create" : "view",
    entryId: editParam ?? undefined,
    language: url.pathname.split("/").filter(Boolean)[0] || "en",
    collectionPath: url.pathname.split("/").filter(Boolean).slice(1).join("/"),
  };
}

// --- Navigation Manager ---

class NavigationManager {
  private navAbortController: AbortController | null = null;
  navigating = false;

  get isNavigating(): boolean {
    return this.navigating;
  }

  private async executeNavigation(
    action: string,
    task: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    // Rapid clicks must not stack navigations. The in-flight run is aborted, and its
    // `signal` lets the task bail out before it mutates state or pushes a route —
    // the previous version created a controller nobody ever read, so it cancelled
    // nothing (and the stale run cleared the newer run's loading state).
    this.navAbortController?.abort();
    const controller = new AbortController();
    this.navAbortController = controller;

    this.navigating = true;
    globalLoadingStore.startLoading(loadingOperations.navigation, action);

    try {
      await task(controller.signal);
    } catch (error) {
      // A navigation superseded by the next click rejects its goto with
      // "navigation aborted": the newer navigation wins, this is not a failure.
      if (!isNavigationAbortError(error)) {
        logger.error(`[navigation] ${action} failed`, error);
      }
    } finally {
      // Only the newest navigation owns the loading state: a superseded call must
      // not hide the spinner the newer one just started.
      if (this.navAbortController === controller) {
        this.navAbortController = null;
        globalLoadingStore.stopLoading(loadingOperations.navigation);
        this.navigating = false;
      }
    }
  }

  /**
   * Navigate to list view and reset state.
   */
  async toList(options?: { invalidate?: boolean }): Promise<void> {
    await this.executeNavigation("toList", async (signal) => {
      if (signal.aborted) return;
      collections.resetChanges();
      setCollectionValue({});

      if (!(await modeTransitionGuard.transitionTo("view"))) return;
      if (signal.aborted) return;

      await goto(page.url.pathname, {
        refreshAll: options?.invalidate ?? true,
        replace: false,
      });
    });
  }

  /**
   * Navigate to edit entry view.
   */
  async toEdit(entryId: string): Promise<void> {
    if (!entryId?.trim()) return;

    await this.executeNavigation(`toEdit(${entryId})`, async (signal) => {
      if (!(await modeTransitionGuard.transitionTo("edit"))) return;
      if (signal.aborted) return;
      await goto(`${page.url.pathname}?edit=${encodeURIComponent(entryId)}`);
    });
  }

  /**
   * Navigate to create entry view.
   */
  async toCreate(): Promise<void> {
    await this.executeNavigation("toCreate", async (signal) => {
      if (!(await modeTransitionGuard.transitionTo("create"))) return;
      if (signal.aborted) return;
      await goto(`${page.url.pathname}?create=true`);
    });
  }
}

export const navigationManager = new NavigationManager();
