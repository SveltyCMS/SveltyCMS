/**
 * @file src/stores/ui-store.svelte.ts
 * @description UI visibility management using Svelte 5 runes
 *
 * Features:
 * - Class-based singleton with $state properties
 * - Single $effect.root for controlled updates
 * - Manual override timer for sidebar toggles
 *
 * Usage:
 * - ui.state - Current UIState object
 * - ui.toggle(element, visibility) - Toggle UI element
 * - ui.forceUpdate() - Force layout recalculation
 * - ui.setRouteContext(ctx) - Set special route context
 */

import { untrack } from "svelte";
import { collections } from "./collection-store.svelte";
import { ScreenSize, screen } from "./screen-size-store.svelte";

// Types for UI visibility states
export type UIVisibility = "hidden" | "collapsed" | "full";

// Interface for UI state
export interface UIState {
  chatPanel: UIVisibility;
  footer: UIVisibility;
  header: UIVisibility;
  leftSidebar: UIVisibility;
  pagefooter: UIVisibility;
  pageheader: UIVisibility;
  rightSidebar: UIVisibility;
}

/**
 * Transient editor-wizard state (Menu collection builder "Next" flow).
 * Formerly fields on the removed legacy AppStore — colocated here as the
 * shell-visibility domain store.
 */
export interface EditorWizardState {
  /** Show the wizard "Next" button in the entry header/sidebar. */
  shouldShowNextButton: boolean;
  /** Optional override handler invoked by the Next button. */
  saveLayerStore: (() => void | Promise<void>) | null;
  /** Collection-builder tab index (multi-step widget forms). */
  tabSetState: number | null;
  /** Custom header action button override (falsy = default Cancel button). */
  headerActionButton: unknown;
}

const LEFT_SIDEBAR_STORAGE_KEY = "svelty:leftSidebar";
let cachedDesktopSidebar: UIVisibility | null | undefined;

function readPersistedDesktopSidebar(): UIVisibility | null {
  if (typeof window === "undefined") return null;
  if (cachedDesktopSidebar !== undefined) return cachedDesktopSidebar;
  try {
    const saved = window.localStorage.getItem(LEFT_SIDEBAR_STORAGE_KEY);
    cachedDesktopSidebar = saved === "collapsed" || saved === "full" ? saved : null;
  } catch {
    // catch-allow: localStorage unavailable in privacy-restricted browser modes
    cachedDesktopSidebar = null;
  }
  return cachedDesktopSidebar;
}

function initialLeftSidebar(): { visibility: UIVisibility; touched: boolean } {
  const size = screen.size;
  if (size === ScreenSize.XS || size === ScreenSize.SM) {
    return { visibility: "hidden", touched: false };
  }
  if (size === ScreenSize.MD) {
    return { visibility: "collapsed", touched: false };
  }
  const saved = readPersistedDesktopSidebar();
  if (saved) {
    return { visibility: saved, touched: true };
  }
  return { visibility: "full", touched: false };
}

const INITIAL_LEFT_SIDEBAR = initialLeftSidebar();

/**
 * UIStore - Manages UI element visibility based on screen size and mode
 */
class UIStore {
  // Core reactive state
  state = $state<UIState>({
    leftSidebar: INITIAL_LEFT_SIDEBAR.visibility,
    rightSidebar: "hidden",
    pageheader: "full",
    pagefooter: "hidden",
    header: "hidden",
    footer: "hidden",
    chatPanel: "hidden",
  });

  /** Editor-wizard transient state (Menu builder Next flow). */
  wizard = $state<EditorWizardState>({
    shouldShowNextButton: false,
    saveLayerStore: null,
    tabSetState: null,
    headerActionButton: null,
  });

  // Route context for special layouts
  routeContext = $state({
    isImageEditor: false,
    isCollectionBuilder: false,
    isSystemSettings: false,
  });

  // UI toggles
  manualOverrideActive = $state(false);
  /**
   * Set once the user explicitly moves a sidebar. The shell uses these to keep
   * the route-derived SSR default (edit routes open the right sidebar, collapse
   * the left) from overriding a manual choice after hydration.
   */
  leftSidebarTouched = $state(INITIAL_LEFT_SIDEBAR.touched);
  rightSidebarTouched = $state(false);
  headerShowMore = $state(false);
  /** Unified global search / command palette visibility */
  isCommandBarVisible = $state(false);
  // Sticky action bar: pages set their action buttons here ($state.raw avoids proxying Snippet functions)
  stickyActionContent = $state.raw<import("svelte").Snippet | null>(null);
  /** Selected action in multibutton/table-icons ('create' | 'delete' | 'publish' | etc.) */
  listboxValueState = $state<string>("create");

  /** Open/close the Gin-style global search (Alt+G / Mod+K). */
  toggleGlobalSearch(force?: boolean): void {
    const next = force ?? !this.isCommandBarVisible;
    this.isCommandBarVisible = next;
  }

  closeGlobalSearch(): void {
    this.isCommandBarVisible = false;
  }

  // Internal state
  private manualTimer: ReturnType<typeof setTimeout> | null = null;

  // Computed visibility getters
  get isLeftSidebarVisible(): boolean {
    return this.state.leftSidebar !== "hidden";
  }

  get isRightSidebarVisible(): boolean {
    return this.state.rightSidebar !== "hidden";
  }

  get isPageHeaderVisible(): boolean {
    return this.state.pageheader !== "hidden";
  }

  get isPageFooterVisible(): boolean {
    return this.state.pagefooter !== "hidden";
  }

  get isHeaderVisible(): boolean {
    return this.state.header !== "hidden";
  }

  get isFooterVisible(): boolean {
    return this.state.footer !== "hidden";
  }

  get isChatPanelVisible(): boolean {
    return this.state.chatPanel !== "hidden";
  }

  constructor() {
    // No-op: reactive effect is now set up at module level (top-level)
    // to comply with Svelte 5 rune rules ($effect must be at .svelte.ts top-level,
    // not inside class constructors).
  }

  /**
   * Updates UI state based on screen size and current mode
   */
  updateFromContext(size: ScreenSize, currentMode: string): void {
    const isViewMode = currentMode === "view" || currentMode === "media";

    // Special routes (System Settings and Collection Builder share identical shell layout)
    if (this.routeContext.isSystemSettings || this.routeContext.isCollectionBuilder) {
      if (size === ScreenSize.XS || size === ScreenSize.SM) {
        this.state.leftSidebar = "hidden";
      } else if (size === ScreenSize.MD) {
        this.state.leftSidebar = "collapsed";
      } else {
        this.state.leftSidebar = "full";
      }
      this.state.rightSidebar = "hidden";
      this.state.pageheader = "hidden";
      this.state.pagefooter = "hidden";
      this.state.header = "hidden";
      this.state.footer = "hidden";
      return;
    }

    if (this.routeContext.isImageEditor) {
      this.state.leftSidebar = "collapsed";
      this.state.rightSidebar = "hidden";
      this.state.pageheader = "full";
      this.state.pagefooter = "full";
      this.state.header = "hidden";
      this.state.footer = "hidden";
      return;
    }

    const showPageHeader = ["edit", "create", "modify"].includes(currentMode);

    // Mobile — sidebar is hidden by default, user opens via hamburger overlay
    if (size === ScreenSize.XS || size === ScreenSize.SM) {
      this.state.leftSidebar = "hidden";
      this.state.rightSidebar = "hidden";
      this.state.pageheader = showPageHeader ? "full" : "hidden";
      this.state.pagefooter = "hidden";
      this.state.header = "hidden";
      this.state.footer = "hidden";
      return;
    }

    // Tablet
    if (size === ScreenSize.MD) {
      this.state.leftSidebar = isViewMode ? "collapsed" : "hidden";
      this.state.rightSidebar = "hidden";
      this.state.pageheader = showPageHeader ? "full" : "hidden";
      this.state.pagefooter = "hidden";
      this.state.header = "hidden";
      this.state.footer = "hidden";
      return;
    }

    // Desktop
    // Respect user's manual collapse/expand choice on desktop across mode changes and reloads.
    if (!this.leftSidebarTouched || this.state.leftSidebar === "hidden") {
      this.state.leftSidebar = readPersistedDesktopSidebar() ?? "full";
    }
    this.state.rightSidebar = isViewMode ? "hidden" : "full";
    this.state.pageheader = showPageHeader ? "full" : "hidden";
    // The desktop right sidebar carries save/status/authorship in edit mode;
    // the footer mirrors the entry metadata when this panel is unavailable.
    this.state.pagefooter = showPageHeader ? "full" : "hidden";
    this.state.header = "hidden";
    this.state.footer = "hidden";
  }

  /**
   * Toggle a UI element's visibility
   */
  toggle(element: keyof UIState, visibility: UIVisibility): void {
    this.state[element] = visibility;

    // Only desktop toggles express a persistent layout preference. On mobile the
    // same state backs a temporary drawer, so marking it “touched” would hide
    // the sidebar on every later desktop edit session.
    if (element === "leftSidebar" && screen.isDesktop) {
      this.leftSidebarTouched = true;
      if (visibility === "collapsed" || visibility === "full") {
        cachedDesktopSidebar = visibility;
        try {
          window.localStorage.setItem(LEFT_SIDEBAR_STORAGE_KEY, visibility);
        } catch {
          // catch-allow: localStorage unavailable in privacy-restricted browser modes
        }
      }
    }
    if (element === "rightSidebar" && screen.isDesktop) this.rightSidebarTouched = true;

    // Prevent auto-updates for 600ms after manual toggle
    if (element === "leftSidebar" || element === "rightSidebar") {
      this.manualOverrideActive = true;

      if (this.manualTimer) {
        clearTimeout(this.manualTimer);
      }
      this.manualTimer = setTimeout(() => {
        this.manualOverrideActive = false;
        this.manualTimer = null;
      }, 600);
    }
  }

  /**
   * Set route context for special layouts
   */
  setRouteContext(ctx: {
    isImageEditor?: boolean;
    isCollectionBuilder?: boolean;
    isSystemSettings?: boolean;
  }): void {
    for (const key in ctx) {
      if (!Object.hasOwn(ctx, key)) {
        continue;
      }
      const k = key as keyof typeof ctx;
      if (this.routeContext[k] !== ctx[k]) {
        this.routeContext[k] = ctx[k] ?? false; // Fallback to false if undefined
      }
    }
  }

  /**
   * Force a layout update
   */
  forceUpdate(): void {
    this.updateFromContext(screen.size, collections.mode);
  }

  /**
   * Cleanup resources
   */
  destroy(): void {
    if (this.manualTimer) {
      clearTimeout(this.manualTimer);
      this.manualTimer = null;
    }
    moduleEffectCleanup?.();
  }
}

// Singleton instance - the main export
export const ui = new UIStore();

// --- Module-level reactive effect (must be at top-level of .svelte.ts file) ---
// This replaces the constructor-based $effect which violates Svelte 5's
// rune_outside_svelte rule (runes cannot be used inside class methods/constructors).
// The browser-only guard is INSIDE the effect callback, since runes cannot be
// wrapped in conditional blocks (if/else) at the module level either.
let moduleEffectCleanup: (() => void) | undefined;

moduleEffectCleanup = $effect.root(() => {
  $effect(() => {
    // Only activate on the client (SSR-safe)
    if (typeof window === "undefined") return;

    const size = screen.size;
    const currentMode = collections.mode;
    // Read every routeContext flag unconditionally so short-circuit `||` never
    // leaves a later flag untracked while an earlier flag is true.
    const isImageEditor = ui.routeContext.isImageEditor;
    const isCollectionBuilder = ui.routeContext.isCollectionBuilder;
    const isSystemSettings = ui.routeContext.isSystemSettings;
    void isImageEditor;
    void isCollectionBuilder;
    void isSystemSettings;

    untrack(() => {
      if (!ui.manualOverrideActive) {
        ui.updateFromContext(size, currentMode);
      }
    });
  });
});

export const setRouteContext = ui.setRouteContext.bind(ui);
