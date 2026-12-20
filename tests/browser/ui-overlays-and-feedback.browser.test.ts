/**
 * @file tests/browser/ui-overlays-and-feedback.browser.test.ts
 * @description Real-Chromium Vitest Browser Mode tests for SveltyCMS overlays, menus, trees, toasts, sticky actions, and advanced modal lifecycles.
 *
 * Features:
 * - `ToastContainer`: `success`/`error`/`warning`/`info` queue, priority order, real visible bounding boxes, ARIA live region (`role="region"`/`aria-live="polite"` + `role="alert"`), dismiss & action buttons, hover pause/resume, `toast.clear()`, and DOMPurify XSS sanitization
 * - `Dropdown`: portaled floating viewport geometry, `aria-expanded` toggling, Escape & outside-click dismissal, option & disabled-option selection, searchable filtering, and zero leaked DOM nodes on unmount
 * - `Combobox`: dynamic ranked filtering, `ArrowDown`/`ArrowUp`/`Enter`/`Escape` keyboard lifecycle, `role="combobox"`/`aria-expanded`/`aria-activedescendant`, `clearable`, `groupBy`, and `allowCustom`
 * - `TreeView`: click & keyboard (`ArrowRight`/`ArrowLeft`/`ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter`) expand/collapse & focus traversal, `role="tree"`/`role="treeitem"`/`aria-expanded`/`aria-level`, selection callbacks, indentation geometry, and search auto-expand
 * - `StickyActions` & `Modal` advanced flows: inline vs sticky-bar-enabled rendering, `ToastContainer` bottom offset coordination, `closeOnEsc`/`closeOnOuterClick` prevention, focus trapping (`Tab`/`Shift+Tab`), and multi-cycle open/close with zero stray `<dialog>` nodes
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import DOMPurify from "dompurify";
import { createRawSnippet, flushSync, mount, tick, unmount } from "svelte";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import type { Component, ComponentProps, Snippet } from "svelte";
import ToastContainer from "@components/toast-container.svelte";
import Combobox from "@components/ui/combobox.svelte";
import Dropdown from "@components/ui/dropdown.svelte";
import Modal from "@components/ui/modal.svelte";
import StickyActions from "@components/ui/sticky-actions.svelte";
import {
  ADMIN_THEME_KEY,
  AdminTheme,
  DEFAULT_THEME_FEATURES,
} from "@components/ui/theme-context.svelte";
import TreeView from "@components/ui/tree-view.svelte";
import { hydration } from "@stores/hydration.svelte";
import { toast } from "@stores/toast.svelte.ts";
import { ui } from "@stores/ui-store.svelte";

interface TreeItem {
  id: string;
  label?: string;
  name?: string;
  type?: string;
  icon?: string;
  children?: TreeItem[];
  disabled?: boolean;
  isExpanded?: boolean;
  isLoading?: boolean;
  badge?: {
    count?: number;
    visible?: boolean;
    color?: string;
    icon?: string;
    title?: string;
  };
  actions?: Array<{
    icon: string;
    label: string;
    colorClass?: string;
    onClick: () => void;
  }>;
  onClick?: () => void;
  metadata?: unknown;
}

interface MountedHandle {
  target: HTMLDivElement;
  cleanup: () => void;
}

function mountComponent<Props extends object, Bindings extends "" | keyof Props = "">(
  component: Component<Props, Record<string, unknown>, Bindings>,
  props: NoInfer<Props>,
  context?: Map<unknown, unknown>,
): MountedHandle {
  const target = document.createElement("div");
  document.body.appendChild(target);
  const instance = mount(component as Component<Record<string, unknown>>, {
    target,
    props: props as Record<string, unknown>,
    context,
  });
  hydration.markHydrated();
  flushSync();

  return {
    target,
    cleanup: () => {
      unmount(instance);
      target.remove();
    },
  };
}

async function settle(): Promise<void> {
  flushSync();
  await tick();
  flushSync();
}

function nextAnimationFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = count;
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) {
        resolve();
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1500,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function expectVisibleBox(el: Element | null, label: string): DOMRect {
  expect(el, `${label} should exist in the DOM`).not.toBeNull();
  const rect = el!.getBoundingClientRect();
  expect(rect.width, `${label} width`).toBeGreaterThan(0);
  expect(rect.height, `${label} height`).toBeGreaterThan(0);
  return rect;
}

beforeAll(() => {
  // Eagerly touch DOMPurify so Vite pre-bundles it before ToastContainer's dynamic import()
  expect(typeof DOMPurify.sanitize).toBe("function");
});

afterEach(() => {
  vi.restoreAllMocks();
  toast.clear();
  ui.stickyActionContent = null;
  sessionStorage.clear();
  for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) {
    dialog.close();
  }
  document.body.innerHTML = "";
});

describe("ToastContainer (real Chromium notifications, ARIA live region & cleanup)", () => {
  it("renders success/error/warning/info toasts with priority order, visible geometry, and ARIA live roles", async () => {
    const mounted = mountComponent(ToastContainer, {
      position: "bottom-right",
      limit: 4,
      richColors: true,
    });

    try {
      // No live region mounted while toast queue is empty
      expect(mounted.target.querySelector("[data-toast-region]")).toBeNull();

      toast.info("Background sync queued");
      toast.success("Entry published");
      toast.warning("Cache nearing capacity");
      toast.error("Database connection dropped", { title: "Critical" });
      await settle();

      const region = mounted.target.querySelector<HTMLElement>("[data-toast-region]");
      expectVisibleBox(region, "toast live region");
      expect(region?.getAttribute("role")).toBe("region");
      expect(region?.getAttribute("aria-label")).toBe("Notifications");
      expect(region?.getAttribute("aria-live")).toBe("polite");

      const items = Array.from(
        mounted.target.querySelectorAll<HTMLElement>('[data-testid="app-toast"]'),
      );
      expect(items).toHaveLength(4);

      // Sorted by severity priority: error > warning > success > info
      expect(items.map((el) => el.getAttribute("data-toast-type"))).toEqual([
        "error",
        "warning",
        "success",
        "info",
      ]);

      for (const item of items) {
        expectVisibleBox(item, `toast ${item.getAttribute("data-toast-type")}`);
        expect(item.getAttribute("role")).toBe("alert");
        expect(item.getAttribute("aria-atomic")).toBe("true");
      }

      expect(items[0]?.textContent).toContain("Critical");
      expect(items[0]?.textContent).toContain("Database connection dropped");
    } finally {
      mounted.cleanup();
    }
  });

  it("dismisses individual toasts, invokes action callbacks, handles hover pause/resume, and clears all cleanly", async () => {
    const onDismiss = vi.fn();
    const onUndo = vi.fn();
    const mounted = mountComponent(ToastContainer, { position: "top-right" });

    try {
      const firstId = toast.success("Collection saved", { onDismiss });
      const secondId = toast.warning("Draft moved to trash", {
        action: { label: "Undo", onClick: onUndo },
      });
      await settle();

      const firstToast = mounted.target.querySelector<HTMLElement>(
        `[data-toast-id="${CSS.escape(firstId)}"]`,
      );
      expectVisibleBox(firstToast, "first toast");

      // Hover pauses and un-hover resumes the toast timer state
      firstToast!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      expect(toast.isPaused(firstId)).toBe(true);
      firstToast!.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
      expect(toast.isPaused(firstId)).toBe(false);

      // Click dismiss button -> removes only the first toast after out:fade transition
      const dismissBtn = firstToast!.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss notification"]',
      );
      expectVisibleBox(dismissBtn, "dismiss button");
      dismissBtn!.click();
      await settle();

      expect(onDismiss).toHaveBeenCalledTimes(1);
      await waitForCondition(
        () => mounted.target.querySelector(`[data-toast-id="${CSS.escape(firstId)}"]`) === null,
      );

      // Second toast remains visible; clicking its action button fires onUndo and closes it
      const secondToast = mounted.target.querySelector<HTMLElement>(
        `[data-toast-id="${CSS.escape(secondId)}"]`,
      );
      expectVisibleBox(secondToast, "second toast");
      const undoBtn = Array.from(secondToast!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "Undo",
      );
      expect(undoBtn).toBeDefined();
      undoBtn!.click();
      await settle();

      expect(onUndo).toHaveBeenCalledTimes(1);
      await waitForCondition(() => mounted.target.querySelector("[data-toast-region]") === null);

      // Push multiple toasts then verify toast.clear() wipes every DOM node
      toast.info("Notice 1");
      toast.info("Notice 2");
      await settle();
      expect(mounted.target.querySelectorAll('[data-testid="app-toast"]')).toHaveLength(2);

      toast.clear();
      await settle();
      await waitForCondition(
        () => mounted.target.querySelectorAll('[data-testid="app-toast"]').length === 0,
      );
      expect(mounted.target.querySelector("[data-toast-region]")).toBeNull();
    } finally {
      mounted.cleanup();
    }
  });

  it("sanitizes unsafe HTML payloads inside toast messages via DOMPurify", async () => {
    const mounted = mountComponent(ToastContainer, { position: "bottom-right" });

    try {
      // Allow onMount dynamic import('dompurify') to initialize
      await new Promise((resolve) => setTimeout(resolve, 60));
      toast.info('<strong>Safe</strong> <img src="x" onerror="window.__xss=1"> text');
      await settle();

      const item = mounted.target.querySelector<HTMLElement>('[data-testid="app-toast"]');
      expectVisibleBox(item, "sanitized toast");
      expect(item?.querySelector("img")).toBeNull();
      expect(item?.querySelector("script")).toBeNull();
      expect(item?.textContent).toContain("Safe");
      expect(item?.textContent).toContain("text");
    } finally {
      mounted.cleanup();
    }
  });
});

describe("Dropdown (real Chromium floating geometry, ARIA, dismissal & zero portal leaks)", () => {
  const menuOptions = [
    { value: "draft", label: "Draft" },
    { value: "published", label: "Published" },
    { value: "archived", label: "Archived", disabled: true },
  ];

  it("opens with real in-viewport geometry, toggles aria-expanded, selects options, and blocks disabled options", async () => {
    const state = new SvelteMap<string, string | undefined>([["status", "draft"]]);
    const onchange = vi.fn();

    const triggerSnippet = createRawSnippet(() => ({
      render: () => `<button type="button" data-testid="dropdown-trigger">Status Menu</button>`,
    }));

    const mounted = mountComponent(Dropdown, {
      options: menuOptions,
      get value() {
        return state.get("status");
      },
      set value(next: string | undefined) {
        state.set("status", next);
      },
      onchange,
      trigger: triggerSnippet,
    });

    try {
      const triggerBtn = mounted.target.querySelector<HTMLButtonElement>(
        '[data-testid="dropdown-trigger"]',
      );
      expectVisibleBox(triggerBtn, "dropdown trigger");
      expect(triggerBtn?.getAttribute("aria-haspopup")).toBe("true");
      expect(triggerBtn?.getAttribute("aria-expanded")).toBe("false");

      // Open dropdown menu
      triggerBtn!.click();
      await settle();
      await nextAnimationFrames(2);

      expect(triggerBtn?.getAttribute("aria-expanded")).toBe("true");
      const popover = document.querySelector<HTMLElement>('[role="dialog"]');
      const rect = expectVisibleBox(popover, "dropdown floating popover");
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
      expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);

      const optionButtons = Array.from(popover!.querySelectorAll<HTMLButtonElement>("button"));
      const archivedBtn = optionButtons.find((btn) => btn.textContent?.trim() === "Archived");
      const publishedBtn = optionButtons.find((btn) => btn.textContent?.trim() === "Published");

      // Disabled option cannot fire onchange
      expect(archivedBtn?.disabled).toBe(true);
      archivedBtn!.click();
      await settle();
      expect(onchange).not.toHaveBeenCalled();

      // Enabled option fires onchange and closes menu (closeOnSelect defaults to true)
      publishedBtn!.click();
      await settle();
      expect(onchange).toHaveBeenCalledTimes(1);
      expect(onchange).toHaveBeenCalledWith("published");
      expect(state.get("status")).toBe("published");
      expect(triggerBtn?.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      mounted.cleanup();
    }

    expect(document.body.children).toHaveLength(0);
  });

  it("dismisses on Escape & outside click, filters in searchable mode, and leaks zero DOM nodes when unmounted open", async () => {
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside target";
    document.body.appendChild(outsideBtn);

    const triggerSnippet = createRawSnippet(() => ({
      render: () => `<span data-testid="span-trigger">Timezone</span>`,
    }));

    const mounted = mountComponent(Dropdown, {
      options: [
        { value: "utc", label: "UTC" },
        { value: "europe/berlin", label: "Europe/Berlin" },
        { value: "america/new_york", label: "America/New_York" },
      ],
      searchable: true,
      closeOnSelect: false,
      emptyMessage: "No matching timezone",
      trigger: triggerSnippet,
    });

    try {
      const wrapper = mounted.target.querySelector<HTMLElement>('[role="button"]');
      expect(wrapper?.getAttribute("aria-expanded")).toBe("false");

      // Open -> Escape dismisses and restores focus to span wrapper trigger
      wrapper!.click();
      await settle();
      expect(wrapper?.getAttribute("aria-expanded")).toBe("true");
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      expect(wrapper?.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(wrapper);

      // Re-open -> outside click dismisses cleanly
      wrapper!.click();
      await settle();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();

      outsideBtn.click();
      await settle();
      expect(wrapper?.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      // Re-open -> searchable filtering ranks matches & shows empty message when unmatched
      wrapper!.click();
      await settle();
      const searchInput = document.querySelector<HTMLInputElement>(
        'input[placeholder="Search..."]',
      );
      expectVisibleBox(searchInput, "dropdown search input");

      searchInput!.value = "ber";
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();

      const popover = document.querySelector<HTMLElement>('[role="dialog"]');
      const visibleLabels = Array.from(popover!.querySelectorAll<HTMLButtonElement>("button")).map(
        (btn) => btn.textContent?.trim(),
      );
      expect(visibleLabels).toEqual(["Europe/Berlin"]);

      searchInput!.value = "zzzz";
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      expect(popover?.textContent).toContain("No matching timezone");
    } finally {
      // Unmount while the popover is STILL OPEN -> zero leaked portals allowed
      mounted.cleanup();
      outsideBtn.remove();
    }

    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    expect(document.body.children).toHaveLength(0);
  });
});

describe("Combobox (real Chromium filtering, keyboard selection, ARIA & grouping)", () => {
  const frameworkOptions = [
    { value: "svelte", label: "Svelte", group: "Frontend" },
    { value: "sveltekit", label: "SvelteKit", group: "Frontend" },
    { value: "svelte", label: "Svelte Duplicate", group: "Frontend" },
    { value: "drizzle", label: "Drizzle ORM", group: "Database" },
    { value: "legacy", label: "Legacy Adapter", group: "Database", disabled: true },
  ];

  it("filters and ranks options dynamically, selects via ArrowDown + Enter, and closes via Escape & outside mousedown", async () => {
    const state = new SvelteMap<string, string | undefined>([["selected", undefined]]);
    const onchange = vi.fn();

    const mounted = mountComponent(Combobox, {
      label: "Stack Component",
      placeholder: "Search stack...",
      options: frameworkOptions,
      get value() {
        return state.get("selected");
      },
      set value(next: string | undefined) {
        state.set("selected", next);
      },
      onchange,
    });

    try {
      const input = mounted.target.querySelector<HTMLInputElement>('input[role="combobox"]');
      expectVisibleBox(input, "combobox input");
      expect(input?.getAttribute("aria-expanded")).toBe("false");
      expect(input?.getAttribute("aria-autocomplete")).toBe("list");
      const listboxId = input?.getAttribute("aria-controls");
      expect(listboxId).toBeTruthy();

      // Focusing input opens the deduplicated listbox (wait for Svelte slide transition to expand height)
      input!.focus();
      await settle();
      expect(input?.getAttribute("aria-expanded")).toBe("true");
      const listbox = document.getElementById(listboxId!);
      expect(listbox).not.toBeNull();
      await waitForCondition(() => listbox!.getBoundingClientRect().height > 0);
      expectVisibleBox(listbox, "combobox listbox");
      expect(listbox?.getAttribute("role")).toBe("listbox");
      // Duplicate "svelte" value is auto-deduplicated (5 -> 4 options)
      expect(listbox?.querySelectorAll('[role="option"]')).toHaveLength(4);

      // Typing filters and ranks exact match ("Svelte") ahead of prefix ("SvelteKit")
      input!.value = "svelte";
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();

      const filteredLabels = Array.from(
        listbox!.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      ).map((btn) => btn.textContent?.trim());
      expect(filteredLabels).toEqual(["Svelte", "SvelteKit"]);

      // ArrowDown twice selects index 1 ("SvelteKit"), updating aria-activedescendant
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await settle();
      expect(input?.getAttribute("aria-activedescendant")).toBe(`${input?.id}-option-0`);

      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await settle();
      expect(input?.getAttribute("aria-activedescendant")).toBe(`${input?.id}-option-1`);

      // Enter commits selection and closes popover
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();

      expect(state.get("selected")).toBe("sveltekit");
      expect(input?.value).toBe("SvelteKit");
      expect(input?.getAttribute("aria-expanded")).toBe("false");
      expect(onchange).toHaveBeenCalledWith("sveltekit");

      // Re-open -> Escape closes popover cleanly after slide transition
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await settle();
      expect(input?.getAttribute("aria-expanded")).toBe("true");

      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      expect(input?.getAttribute("aria-expanded")).toBe("false");
      await waitForCondition(() => document.getElementById(listboxId!) === null);

      // Re-open -> outside mousedown dismisses popover
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await settle();
      expect(input?.getAttribute("aria-expanded")).toBe("true");

      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await settle();
      expect(input?.getAttribute("aria-expanded")).toBe("false");
      await waitForCondition(() => document.getElementById(listboxId!) === null);
    } finally {
      mounted.cleanup();
    }
  });

  it("supports clearable button, grouped options, disabled option guard, and allowCustom free-text commit", async () => {
    const state = new SvelteMap<string, string | undefined>([["val", "drizzle"]]);
    const onchange = vi.fn();

    const mounted = mountComponent(Combobox, {
      options: frameworkOptions,
      clearable: true,
      allowCustom: true,
      groupBy: (item: unknown) => (item as { group?: string }).group ?? "Other",
      get value() {
        return state.get("val");
      },
      set value(next: string | undefined) {
        state.set("val", next);
      },
      onchange,
    });

    try {
      const input = mounted.target.querySelector<HTMLInputElement>('input[role="combobox"]');
      expect(input?.value).toBe("Drizzle ORM");

      // Clear button resets value, notifies onchange(undefined), returns focus to input, and opens listbox
      const clearBtn = mounted.target.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear selection"]',
      );
      expectVisibleBox(clearBtn, "combobox clear button");
      clearBtn!.click();
      await settle();

      expect(state.get("val")).toBeUndefined();
      expect(input?.value).toBe("");
      expect(onchange).toHaveBeenCalledWith(undefined);
      expect(document.activeElement).toBe(input);
      expect(input?.getAttribute("aria-expanded")).toBe("true");

      // Toggle button closes and re-opens the grouped listbox cleanly
      const closeToggleBtn = mounted.target.querySelector<HTMLButtonElement>(
        'button[aria-label="Close selection"]',
      );
      expectVisibleBox(closeToggleBtn, "combobox close toggle");
      closeToggleBtn!.click();
      await settle();
      expect(input?.getAttribute("aria-expanded")).toBe("false");

      const openToggleBtn = mounted.target.querySelector<HTMLButtonElement>(
        'button[aria-label="Open selection"]',
      );
      expectVisibleBox(openToggleBtn, "combobox open toggle");
      openToggleBtn!.click();
      await settle();
      expect(input?.getAttribute("aria-expanded")).toBe("true");

      const groupHeaders = Array.from(
        mounted.target.querySelectorAll<HTMLElement>('[role="presentation"]'),
      ).map((el) => el.textContent?.trim());
      expect(groupHeaders).toEqual(["Frontend", "Database"]);

      const legacyOption = Array.from(
        mounted.target.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      ).find((btn) => btn.textContent?.trim() === "Legacy Adapter");
      expect(legacyOption?.disabled).toBe(true);
      legacyOption!.click();
      await settle();
      expect(state.get("val")).toBeUndefined();

      // Custom free-text value commits on Enter when allowCustom=true
      input!.value = "Custom Runtime";
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      expect(mounted.target.querySelectorAll('[role="option"]').length).toBe(0);
      expect(mounted.target.querySelectorAll('[role="presentation"]').length).toBe(0);

      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();
      expect(state.get("val")).toBe("Custom Runtime");
      expect(onchange).toHaveBeenLastCalledWith("Custom Runtime");
      expect(input?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      mounted.cleanup();
    }
  });
});

describe("TreeView (real Chromium hierarchy, keyboard navigation, ARIA & search)", () => {
  const sampleTree: TreeItem[] = [
    {
      id: "content",
      label: "Content",
      type: "category",
      icon: "mdi:folder",
      children: [
        { id: "pages", label: "Pages", type: "collection", icon: "mdi:file-document" },
        {
          id: "blog",
          label: "Blog",
          type: "category",
          icon: "mdi:folder",
          children: [{ id: "posts", label: "Posts", type: "collection", icon: "mdi:post" }],
        },
      ],
    },
    {
      id: "media",
      label: "Media Library",
      type: "folder",
      icon: "mdi:image",
      children: [{ id: "images", label: "Images", type: "collection" }],
    },
    {
      id: "locked",
      label: "Locked Node",
      type: "collection",
      disabled: true,
    },
  ];

  it("expands and collapses nested nodes on click, stops child click propagation, verifies indentation, and blocks disabled nodes", async () => {
    const expandedIds = new SvelteSet<string>();
    const selectedState = new SvelteMap<string, string | null>([["id", null]]);
    const onselect = vi.fn((item: TreeItem) => selectedState.set("id", item.id));
    const onexpand = vi.fn();

    const mounted = mountComponent(TreeView, {
      items: sampleTree,
      ariaLabel: "Collections tree",
      expandedIds,
      get selectedId() {
        return selectedState.get("id") ?? null;
      },
      onselect,
      onexpand,
    });

    try {
      const tree = mounted.target.querySelector<HTMLElement>('[role="tree"]');
      expectVisibleBox(tree, "tree root");
      expect(tree?.getAttribute("aria-label")).toBe("Collections tree");
      expect(tree?.getAttribute("aria-orientation")).toBe("vertical");

      const contentNode = mounted.target.querySelector<HTMLElement>("#treenode-content");
      expectVisibleBox(contentNode, "root treeitem");
      expect(contentNode?.getAttribute("role")).toBe("treeitem");
      expect(contentNode?.getAttribute("aria-level")).toBe("1");
      expect(contentNode?.getAttribute("aria-expanded")).toBe("false");
      expect(mounted.target.querySelector("#treenode-pages")).toBeNull();

      // Click root node -> expands children and triggers onexpand + onselect
      contentNode!.click();
      await settle();

      expect(contentNode?.getAttribute("aria-expanded")).toBe("true");
      expect(contentNode?.getAttribute("aria-selected")).toBe("true");
      expect(onexpand).toHaveBeenCalledTimes(1);
      expect(onselect).toHaveBeenLastCalledWith(expect.objectContaining({ id: "content" }));

      const pagesNode = mounted.target.querySelector<HTMLElement>("#treenode-pages");
      expectVisibleBox(pagesNode, "nested child treeitem");
      expect(pagesNode?.getAttribute("aria-level")).toBe("2");
      expect(pagesNode?.getAttribute("aria-expanded")).toBeNull();

      // Child row receives deeper padding-inline-start indentation than root
      const rootInner = contentNode!.firstElementChild as HTMLElement;
      const childInner = pagesNode!.firstElementChild as HTMLElement;
      expect(parseFloat(getComputedStyle(childInner).paddingInlineStart)).toBeGreaterThan(
        parseFloat(getComputedStyle(rootInner).paddingInlineStart),
      );

      // Clicking child selects it without bubbling up to collapse parent
      pagesNode!.click();
      await settle();
      expect(pagesNode?.getAttribute("aria-selected")).toBe("true");
      expect(contentNode?.getAttribute("aria-expanded")).toBe("true");
      expect(onselect).toHaveBeenLastCalledWith(expect.objectContaining({ id: "pages" }));

      // Clicking disabled node does not trigger onselect
      const lockedNode = mounted.target.querySelector<HTMLElement>("#treenode-locked");
      const callsBeforeLocked = onselect.mock.calls.length;
      lockedNode!.click();
      await settle();
      expect(onselect).toHaveBeenCalledTimes(callsBeforeLocked);

      // Clicking expanded parent collapses it and removes child DOM after fly transition
      contentNode!.click();
      await settle();
      expect(contentNode?.getAttribute("aria-expanded")).toBe("false");
      await waitForCondition(() => mounted.target.querySelector("#treenode-pages") === null);
    } finally {
      mounted.cleanup();
    }
  });

  it("navigates, expands, collapses, and selects nodes via keyboard ArrowRight/ArrowLeft/ArrowDown/Home/End/Enter", async () => {
    const onselect = vi.fn();
    const onexpand = vi.fn();

    const mounted = mountComponent(TreeView, {
      items: sampleTree,
      onselect,
      onexpand,
    });

    try {
      const contentNode = mounted.target.querySelector<HTMLElement>("#treenode-content");
      contentNode!.focus();
      expect(document.activeElement).toBe(contentNode);

      // First ArrowRight expands collapsed "content"
      contentNode!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
      await settle();
      expect(contentNode?.getAttribute("aria-expanded")).toBe("true");
      expect(onexpand).toHaveBeenCalledWith(expect.objectContaining({ id: "content" }));

      // Second ArrowRight moves real focus to first child ("pages")
      contentNode!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
      await settle();
      const pagesNode = mounted.target.querySelector<HTMLElement>("#treenode-pages");
      expect(document.activeElement).toBe(pagesNode);

      // Enter selects focused child
      pagesNode!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();
      expect(onselect).toHaveBeenLastCalledWith(expect.objectContaining({ id: "pages" }));

      // ArrowLeft on leaf child returns focus to parent ("content")
      pagesNode!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(contentNode);

      // ArrowLeft on expanded parent collapses it
      contentNode!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await settle();
      expect(contentNode?.getAttribute("aria-expanded")).toBe("false");

      // End jumps to last visible node ("locked"); Home returns to first ("content")
      contentNode!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(mounted.target.querySelector("#treenode-locked"));

      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
      );
      await settle();
      expect(document.activeElement).toBe(contentNode);
    } finally {
      mounted.cleanup();
    }
  });

  it("filters matching branches during search, honors initial isExpanded nodes, and updates the polite status live region", async () => {
    const searchState = new SvelteMap<string, string>([["term", "media"]]);
    const treeWithExpanded: TreeItem[] = [
      {
        id: "content",
        label: "Content",
        type: "category",
        isExpanded: true,
        children: [{ id: "pages", label: "Pages", type: "collection" }],
      },
      {
        id: "media",
        label: "Media Library",
        type: "folder",
        isExpanded: true,
        children: [{ id: "images", label: "Images", type: "collection" }],
      },
    ];

    const mounted = mountComponent(TreeView, {
      items: treeWithExpanded,
      get search() {
        return searchState.get("term") ?? "";
      },
    });

    try {
      await settle();

      // Root match "Media Library" stays visible with its seeded expanded child "Images"; non-matching "Content" is hidden
      expectVisibleBox(mounted.target.querySelector("#treenode-media"), "matched root treeitem");
      expect(mounted.target.querySelector("#treenode-media")?.getAttribute("aria-expanded")).toBe(
        "true",
      );
      expectVisibleBox(mounted.target.querySelector("#treenode-images"), "expanded child treeitem");
      expect(mounted.target.querySelector("#treenode-content")).toBeNull();

      const liveRegion = mounted.target.querySelector<HTMLElement>('[role="status"]');
      expect(liveRegion?.getAttribute("aria-live")).toBe("polite");
      expect(liveRegion?.textContent).toContain('1 item found matching "media"');

      // Non-matching query displays empty state and announces zero matches
      searchState.set("term", "nonexistent-node");
      await settle();
      expect(mounted.target.textContent).toContain("No matching items found.");
      expect(liveRegion?.textContent).toContain('0 items found matching "nonexistent-node"');
    } finally {
      mounted.cleanup();
    }
  });
});

describe("StickyActions & Modal advanced flows (real Chromium coordination, focus trap & lifecycle)", () => {
  it("StickyActions switches cleanly between inline fallback and sticky-bar registration and coordinates ToastContainer offset", async () => {
    const onSave = vi.fn();
    const actionsSnippet: Snippet = createRawSnippet(() => ({
      render: () => `<button type="button" data-testid="sticky-save-btn">Save Settings</button>`,
      setup: (node) => {
        node.addEventListener("click", onSave);
        return () => node.removeEventListener("click", onSave);
      },
    }));

    // 1. Default theme (stickyActionBar: false): actions render inline AND register in ui store
    const theme = new AdminTheme({
      features: { ...DEFAULT_THEME_FEATURES, stickyActionBar: false },
    });
    const themeContext = new Map<unknown, unknown>([[ADMIN_THEME_KEY, theme]]);

    const toastHost = mountComponent(ToastContainer, { position: "bottom-right" });
    const sticky = mountComponent(StickyActions, { children: actionsSnippet }, themeContext);

    try {
      await settle();

      const inlineBtn = sticky.target.querySelector<HTMLButtonElement>(
        '[data-testid="sticky-save-btn"]',
      );
      expectVisibleBox(inlineBtn, "inline sticky action button");
      expect(ui.stickyActionContent).toBe(actionsSnippet);

      inlineBtn!.click();
      await settle();
      expect(onSave).toHaveBeenCalledTimes(1);

      // ToastContainer lifts bottom-positioned notifications above the sticky bar
      toast.success("Settings synced");
      await settle();
      const region = toastHost.target.querySelector<HTMLElement>("[data-toast-region]");
      expect(region?.getAttribute("style")).toContain(
        "bottom: calc(4.25rem + env(safe-area-inset-bottom))",
      );

      // 2. Enabling theme.features.stickyActionBar hides the in-place duplicate while preserving ui.stickyActionContent
      theme.features = { ...DEFAULT_THEME_FEATURES, stickyActionBar: true };
      await settle();
      expect(sticky.target.querySelector('[data-testid="sticky-save-btn"]')).toBeNull();
      expect(ui.stickyActionContent).toBe(actionsSnippet);

      // 3. Disabling stickyActionBar restores inline visibility reactively
      theme.features = { ...DEFAULT_THEME_FEATURES, stickyActionBar: false };
      await settle();
      expectVisibleBox(
        sticky.target.querySelector('[data-testid="sticky-save-btn"]'),
        "restored inline sticky action button",
      );
    } finally {
      sticky.cleanup();
      toastHost.cleanup();
    }

    // Unmounting StickyActions clears ui.stickyActionContent
    expect(ui.stickyActionContent).toBeNull();
  });

  it("Modal enforces closeOnEsc/closeOnOuterClick prevention, ignores inner clicks, renders header/footer, and traps Tab focus", async () => {
    const onclose = vi.fn();
    const onConfirm = vi.fn();

    const headerSnippet = createRawSnippet(() => ({
      render: () => `<h2 data-testid="custom-modal-header">Delete Collection</h2>`,
    }));
    const bodySnippet = createRawSnippet(() => ({
      render: () =>
        `<div><input type="text" data-testid="modal-confirm-input" placeholder="Type DELETE" /></div>`,
    }));
    const footerSnippet = createRawSnippet(() => ({
      render: () => `<button type="button" data-testid="modal-confirm-btn">Confirm Delete</button>`,
      setup: (node) => {
        node.addEventListener("click", onConfirm);
        return () => node.removeEventListener("click", onConfirm);
      },
    }));

    const guarded = mountComponent(Modal, {
      open: true,
      title: "Delete Collection",
      closeOnEsc: false,
      closeOnOuterClick: false,
      onclose,
      header: headerSnippet,
      children: bodySnippet,
      footer: footerSnippet,
    } as ComponentProps<typeof Modal>);

    try {
      const dialog = document.querySelector<HTMLDialogElement>("dialog");
      expectVisibleBox(dialog, "guarded modal dialog");
      expect(dialog?.open).toBe(true);
      expectVisibleBox(
        dialog!.querySelector('[data-testid="custom-modal-header"]'),
        "custom modal header",
      );

      // Escape & backdrop clicks are both blocked when closeOnEsc=false & closeOnOuterClick=false
      dialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      dialog!.click();
      await settle();
      expect(dialog?.open).toBe(true);
      expect(onclose).not.toHaveBeenCalled();

      // Clicking footer action inside dialog does not close it and fires callback
      const confirmBtn = dialog!.querySelector<HTMLButtonElement>(
        '[data-testid="modal-confirm-btn"]',
      );
      expectVisibleBox(confirmBtn, "modal footer button");
      confirmBtn!.click();
      await settle();
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(dialog?.open).toBe(true);

      // Real Chromium Tab / Shift+Tab focus trap cycles between first (close btn) and last (confirm btn)
      const closeBtn = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Close modal"]');
      expect(closeBtn).not.toBeNull();

      confirmBtn!.focus();
      expect(document.activeElement).toBe(confirmBtn);
      confirmBtn!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      expect(document.activeElement).toBe(closeBtn);

      closeBtn!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }),
      );
      expect(document.activeElement).toBe(confirmBtn);
    } finally {
      guarded.cleanup();
    }

    expect(document.querySelectorAll("dialog")).toHaveLength(0);
  });

  it("Modal handles multiple sequential open-close cycles (Escape, backdrop click, header close, unmount) with zero stray <dialog> nodes", async () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Launch modal";
    document.body.appendChild(trigger);
    trigger.focus();

    const modalState = new SvelteMap<string, boolean>([["open", false]]);
    const onopen = vi.fn();
    const onclose = vi.fn();

    const mounted = mountComponent(Modal, {
      get open() {
        return modalState.get("open") ?? false;
      },
      set open(next: boolean) {
        modalState.set("open", next);
      },
      title: "Sequential Lifecycle Modal",
      closeOnEsc: true,
      closeOnOuterClick: true,
      onopen,
      onclose,
      children: createRawSnippet(() => ({
        render: () => `<button type="button" data-testid="cycle-inner-btn">Inner Action</button>`,
      })),
    } as ComponentProps<typeof Modal>);

    try {
      const dialog = document.querySelector<HTMLDialogElement>("dialog");
      expect(dialog).not.toBeNull();
      expect(dialog?.open).toBe(false);
      expect(onopen).not.toHaveBeenCalled();

      // Cycle 1: Open -> click inner content (stays open) -> close via backdrop click
      trigger.focus();
      modalState.set("open", true);
      await settle();
      await nextAnimationFrames(2);

      expect(dialog?.open).toBe(true);
      expect(onopen).toHaveBeenCalledTimes(1);
      expect(dialog!.contains(document.activeElement)).toBe(true);

      const contentCard = dialog!.querySelector<HTMLElement>("[data-dialog-content]");
      expectVisibleBox(contentCard, "modal content card");
      contentCard!.click();
      await settle();
      expect(dialog?.open).toBe(true);

      dialog!.click();
      await settle();
      expect(dialog?.open).toBe(false);
      expect(modalState.get("open")).toBe(false);
      expect(onclose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);

      // Cycle 2: Re-open -> close via Escape key
      modalState.set("open", true);
      await settle();
      await nextAnimationFrames(2);
      expect(dialog?.open).toBe(true);
      expect(onopen).toHaveBeenCalledTimes(2);

      (document.activeElement ?? dialog!).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await settle();
      expect(dialog?.open).toBe(false);
      expect(onclose).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(trigger);

      // Cycle 3: Re-open -> close via header close button
      modalState.set("open", true);
      await settle();
      await nextAnimationFrames(2);
      expect(dialog?.open).toBe(true);
      expect(onopen).toHaveBeenCalledTimes(3);

      const closeBtn = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Close modal"]');
      closeBtn!.click();
      await settle();
      expect(dialog?.open).toBe(false);
      expect(onclose).toHaveBeenCalledTimes(3);
      expect(document.activeElement).toBe(trigger);

      // Cycle 4: Re-open and unmount directly while open -> must close top-layer and remove portal
      modalState.set("open", true);
      await settle();
      expect(dialog?.open).toBe(true);
      expect(onopen).toHaveBeenCalledTimes(4);
    } finally {
      mounted.cleanup();
      trigger.remove();
    }

    expect(document.querySelectorAll("dialog")).toHaveLength(0);
    expect(document.body.children).toHaveLength(0);
  });
});
