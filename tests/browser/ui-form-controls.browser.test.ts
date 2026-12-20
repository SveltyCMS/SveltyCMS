/**
 * @file tests/browser/ui-form-controls.browser.test.ts
 * @description Real-Chromium Vitest Browser Mode tests for SveltyCMS form controls, tab strips, segmented controls, and badges.
 *
 * Features:
 * - `Input`: two-way text & number binding, `disabled`/`readonly` focus behavior, dynamic error ARIA linkage, `pre`/`post` adornments & clear button, real bounding boxes
 * - `Select`: option & disabled-option rendering, selection change events, accessible names, floating variant, keyboard focus & reactive value sync
 * - `Textarea`: `input`/`change` events, `maxlength`, real layout height scaling with `rows`, and error ARIA alert linkage
 * - `Checkbox` & `Toggle`: click + real Chromium Space keyboard toggling, `aria-checked` (including `mixed` indeterminate), `disabled` guards, accessible labels, and rendered geometry
 * - `Tabs` (array-driven & compound `Tabs.List`/`Tabs.Trigger`/`Tabs.Content`): `role="tablist"`/`role="tab"`/`role="tabpanel"`, click & `ArrowRight`/`ArrowLeft`/`Home`/`End` focus + selection, chrome contracts, and non-zero unclipped tab geometry
 * - `SegmentedControl` & `Badge`: real rendered geometry, radiogroup ARIA & disabled-option keyboard skipping, variant/preset/custom-color/link rendering
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { createRawSnippet, flushSync, mount, tick, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import type { Component, ComponentProps, Snippet } from "svelte";
import Badge from "@components/ui/badge.svelte";
import Checkbox from "@components/ui/checkbox.svelte";
import Input from "@components/ui/input.svelte";
import SegmentedControl from "@components/ui/segmented-control.svelte";
import Select from "@components/ui/select.svelte";
import Tabs from "@components/ui/tabs.svelte";
import { TAB_STRIP, TAB_STRIP_FLUSH } from "@components/ui/tabs/chrome";
import CompoundTabs from "@components/ui/tabs/index.ts";
import Textarea from "@components/ui/textarea.svelte";
import Toggle from "@components/ui/toggle.svelte";
import { hydration } from "@stores/hydration.svelte";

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

function createTextSnippet(text: string): Snippet {
  return createRawSnippet(() => ({
    render: () => `<span>${text}</span>`,
  }));
}

function expectVisibleBox(el: Element | null, label: string): DOMRect {
  expect(el, `${label} should exist in the DOM`).not.toBeNull();
  const rect = el!.getBoundingClientRect();
  expect(rect.width, `${label} width`).toBeGreaterThan(0);
  expect(rect.height, `${label} height`).toBeGreaterThan(0);
  return rect;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("Input (real Chromium binding, ARIA, adornments & geometry)", () => {
  it("syncs two-way text & number bindings, forwards oninput, and renders a real bounding box", async () => {
    const state = new SvelteMap<string, string | number | undefined>([["text", "initial"]]);
    const oninput = vi.fn();

    const textInput = mountComponent(Input, {
      id: "site-title",
      label: "Site Title",
      placeholder: "Enter title",
      get value() {
        return state.get("text");
      },
      set value(next: string | number | string[] | undefined) {
        state.set("text", Array.isArray(next) ? next.join(",") : next);
      },
      oninput,
    } as ComponentProps<typeof Input>);

    try {
      const input = textInput.target.querySelector<HTMLInputElement>("#site-title");
      const label = textInput.target.querySelector<HTMLLabelElement>('label[for="site-title"]');
      expectVisibleBox(input, "text input");
      expect(label?.textContent?.trim()).toBe("Site Title");
      expect(input?.getAttribute("aria-label")).toBe("Site Title");
      expect(input?.value).toBe("initial");

      // Typing updates native value, reactive bound value, and fires oninput
      input!.value = "SveltyCMS Docs";
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();

      expect(state.get("text")).toBe("SveltyCMS Docs");
      expect(oninput).toHaveBeenCalledTimes(1);

      // Programmatic reactive update flows back into the DOM input
      state.set("text", "Updated Programmatically");
      await settle();
      expect(input?.value).toBe("Updated Programmatically");
    } finally {
      textInput.cleanup();
    }

    // Number coercion: dynamic `type="number"` must emit numeric values (and undefined when cleared)
    const numericState = new SvelteMap<string, number | undefined>([["port", 5173]]);
    const numberInput = mountComponent(Input, {
      id: "server-port",
      label: "Port",
      type: "number",
      get value() {
        return numericState.get("port");
      },
      set value(next: string | number | string[] | undefined) {
        numericState.set("port", typeof next === "number" ? next : undefined);
      },
    } as ComponentProps<typeof Input>);

    try {
      const input = numberInput.target.querySelector<HTMLInputElement>("#server-port");
      expectVisibleBox(input, "number input");
      expect(input?.value).toBe("5173");

      input!.value = "8080";
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      expect(numericState.get("port")).toBe(8080);

      input!.value = "";
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      expect(numericState.get("port")).toBeUndefined();
    } finally {
      numberInput.cleanup();
    }
  });

  it("enforces disabled vs readonly focus rules and links dynamic error ARIA attributes", async () => {
    const reactiveError = new SvelteMap<string, string | undefined>([["error", undefined]]);

    const mounted = mountComponent(Input, {
      id: "admin-email",
      label: "Admin Email",
      value: "ada@sveltycms.com",
      readonly: true,
      get error() {
        return reactiveError.get("error");
      },
    } as ComponentProps<typeof Input>);

    try {
      const input = mounted.target.querySelector<HTMLInputElement>("#admin-email");
      expect(input).not.toBeNull();
      expect(input?.readOnly).toBe(true);
      expect(input?.getAttribute("aria-invalid")).toBe("false");
      expect(input?.getAttribute("aria-describedby")).toBeNull();
      expect(mounted.target.querySelector('[role="alert"]')).toBeNull();

      // Readonly inputs remain focusable in real Chromium
      input!.focus();
      expect(document.activeElement).toBe(input);

      // Setting an error dynamically links aria-invalid + aria-describedby to the live alert
      reactiveError.set("error", "Valid work email is required");
      await settle();

      const alert = mounted.target.querySelector<HTMLElement>('[role="alert"]');
      expectVisibleBox(alert, "input error alert");
      expect(alert?.id).toBe("admin-email-error");
      expect(alert?.textContent?.trim()).toBe("Valid work email is required");
      expect(input?.getAttribute("aria-invalid")).toBe("true");
      expect(input?.getAttribute("aria-describedby")).toBe("admin-email-error");
    } finally {
      mounted.cleanup();
    }

    const disabledMounted = mountComponent(Input, {
      id: "locked-slug",
      label: "Locked Slug",
      value: "home",
      disabled: true,
    } as ComponentProps<typeof Input>);

    try {
      const input = disabledMounted.target.querySelector<HTMLInputElement>("#locked-slug");
      expect(input?.disabled).toBe(true);
      input!.focus();
      expect(document.activeElement).not.toBe(input);
    } finally {
      disabledMounted.cleanup();
    }
  });

  it("renders prefix/suffix adornments and supports clearing via a post action button", async () => {
    const state = new SvelteMap<string, string>([["query", "headless cms"]]);

    const preSnippet = createRawSnippet(() => ({
      render: () => `<span data-testid="input-prefix">https://</span>`,
    }));

    const postSnippet = createRawSnippet(() => ({
      render: () =>
        `<button type="button" data-testid="input-clear" aria-label="Clear query">Clear</button>`,
      setup: (node) => {
        const handleClear = () => {
          state.set("query", "");
        };
        node.addEventListener("click", handleClear);
        return () => node.removeEventListener("click", handleClear);
      },
    }));

    const mounted = mountComponent(Input, {
      id: "search-query",
      label: "Search Query",
      get value() {
        return state.get("query") ?? "";
      },
      set value(next: string | number | string[] | undefined) {
        state.set("query", next == null ? "" : String(next));
      },
      pre: preSnippet,
      post: postSnippet,
    } as ComponentProps<typeof Input>);

    try {
      const input = mounted.target.querySelector<HTMLInputElement>("#search-query");
      const prefix = mounted.target.querySelector<HTMLElement>('[data-testid="input-prefix"]');
      const clearBtn = mounted.target.querySelector<HTMLButtonElement>(
        '[data-testid="input-clear"]',
      );

      expectVisibleBox(input, "adorned input");
      expectVisibleBox(prefix, "prefix adornment");
      expectVisibleBox(clearBtn, "suffix clear button");
      expect(input?.className).toContain("ps-9");
      expect(input?.className).toContain("pe-9");
      expect(input?.value).toBe("headless cms");

      clearBtn!.click();
      await settle();

      expect(state.get("query")).toBe("");
      expect(input?.value).toBe("");
    } finally {
      mounted.cleanup();
    }
  });
});

describe("Select (real Chromium options, selection events, ARIA & sync)", () => {
  const statusOptions = [
    { value: "draft", label: "Draft" },
    { value: "published", label: "Published" },
    { value: "archived", label: "Archived", disabled: true },
  ];

  it("renders options and disabled options, fires onchange, and has real layout geometry", async () => {
    const state = new SvelteMap<string, string>([["value", "draft"]]);
    const onchange = vi.fn();

    const mounted = mountComponent(Select, {
      id: "entry-status",
      label: "Publication Status",
      placeholder: "Choose a status...",
      options: statusOptions,
      data_testid: "status-select",
      get value() {
        return state.get("value") ?? "";
      },
      set value(next: string) {
        state.set("value", next);
      },
      onchange,
    });

    try {
      const selectEl = mounted.target.querySelector<HTMLSelectElement>(
        '[data-testid="status-select"]',
      );
      const labelEl = mounted.target.querySelector<HTMLLabelElement>('label[for="entry-status"]');
      expectVisibleBox(selectEl, "select element");
      expect(labelEl?.textContent?.trim()).toBe("Publication Status");
      expect(selectEl?.getAttribute("aria-label")).toBe("Publication Status");

      const renderedOptions = Array.from(selectEl!.options);
      expect(renderedOptions.map((o) => o.textContent?.trim())).toEqual([
        "Choose a status...",
        "Draft",
        "Published",
        "Archived",
      ]);
      expect(renderedOptions[0]?.disabled).toBe(true);
      expect(renderedOptions[3]?.disabled).toBe(true);
      expect(selectEl?.value).toBe("draft");

      // Focus and change selection via real DOM change event
      selectEl!.focus();
      expect(document.activeElement).toBe(selectEl);

      selectEl!.value = "published";
      selectEl!.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();

      expect(state.get("value")).toBe("published");
      expect(selectEl?.value).toBe("published");
      expect(onchange).toHaveBeenCalledTimes(1);
      expect(onchange).toHaveBeenCalledWith("published");

      // Reactive external value change syncs back to native select
      state.set("value", "draft");
      await settle();
      expect(selectEl?.value).toBe("draft");
    } finally {
      mounted.cleanup();
    }
  });

  it("supports floating variant, standalone ariaLabel, allowEmptySelection, disabled, and error ARIA", async () => {
    const floating = mountComponent(Select, {
      id: "locale-select",
      label: "Locale",
      variant: "floating",
      allowEmptySelection: true,
      required: true,
      invalid: true,
      error: "Locale is required",
      options: [
        { value: "en", label: "English" },
        { value: "de", label: "Deutsch" },
      ],
    });

    try {
      const selectEl = floating.target.querySelector<HTMLSelectElement>("#locale-select");
      const alert = floating.target.querySelector<HTMLElement>('[role="alert"]');
      expectVisibleBox(selectEl, "floating select");
      expectVisibleBox(alert, "select error alert");
      expect(selectEl?.required).toBe(true);
      expect(selectEl?.getAttribute("aria-required")).toBe("true");
      expect(selectEl?.getAttribute("aria-invalid")).toBe("true");
      expect(selectEl?.getAttribute("aria-describedby")).toBe("locale-select-error");
      expect(selectEl?.options[0]?.disabled).toBe(false);
      expect(alert?.textContent?.trim()).toBe("Locale is required");
    } finally {
      floating.cleanup();
    }

    const standalone = mountComponent(Select, {
      ariaLabel: "Tenant Region",
      disabled: true,
      options: [{ value: "eu", label: "Europe" }],
      value: "eu",
    });

    try {
      const selectEl = standalone.target.querySelector<HTMLSelectElement>("select");
      expect(selectEl?.getAttribute("aria-label")).toBe("Tenant Region");
      expect(selectEl?.disabled).toBe(true);
      selectEl!.focus();
      expect(document.activeElement).not.toBe(selectEl);
    } finally {
      standalone.cleanup();
    }
  });
});

describe("Textarea (real Chromium events, rows height, maxlength & error ARIA)", () => {
  it("handles input/change events, enforces maxlength, and scales real layout height with rows", async () => {
    const state = new SvelteMap<string, string>([["notes", ""]]);
    const oninput = vi.fn();
    const onchange = vi.fn();

    const compact = mountComponent(Textarea, {
      id: "short-notes",
      label: "Short Notes",
      rows: 2,
      maxlength: 120,
      get value() {
        return state.get("notes") ?? "";
      },
      set value(next: string) {
        state.set("notes", next);
      },
      oninput,
      onchange,
    } as ComponentProps<typeof Textarea>);

    const tall = mountComponent(Textarea, {
      id: "long-notes",
      label: "Long Notes",
      rows: 8,
      value: "",
    } as ComponentProps<typeof Textarea>);

    try {
      const compactEl = compact.target.querySelector<HTMLTextAreaElement>("#short-notes");
      const tallEl = tall.target.querySelector<HTMLTextAreaElement>("#long-notes");

      const compactRect = expectVisibleBox(compactEl, "2-row textarea");
      const tallRect = expectVisibleBox(tallEl, "8-row textarea");
      expect(tallRect.height).toBeGreaterThan(compactRect.height);

      expect(compactEl?.rows).toBe(2);
      expect(compactEl?.maxLength).toBe(120);
      expect(compactEl?.getAttribute("aria-label")).toBe("Short Notes");

      compactEl!.value = "Line one\nLine two";
      compactEl!.dispatchEvent(new Event("input", { bubbles: true }));
      compactEl!.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();

      expect(state.get("notes")).toBe("Line one\nLine two");
      expect(oninput).toHaveBeenCalledTimes(1);
      expect(onchange).toHaveBeenCalledTimes(1);
    } finally {
      compact.cleanup();
      tall.cleanup();
    }
  });

  it("links error alerts via aria-invalid and aria-describedby and honors disabled", async () => {
    const mounted = mountComponent(Textarea, {
      id: "release-summary",
      label: "Release Summary",
      error: "Summary must be at least 20 characters",
      disabled: true,
    } as ComponentProps<typeof Textarea>);

    try {
      const textarea = mounted.target.querySelector<HTMLTextAreaElement>("#release-summary");
      const alert = mounted.target.querySelector<HTMLElement>('[role="alert"]');
      expectVisibleBox(alert, "textarea error alert");
      expect(textarea?.disabled).toBe(true);
      expect(textarea?.getAttribute("aria-invalid")).toBe("true");
      expect(textarea?.getAttribute("aria-describedby")).toBe("release-summary-error");
      expect(alert?.id).toBe("release-summary-error");
      expect(alert?.textContent?.trim()).toBe("Summary must be at least 20 characters");
    } finally {
      mounted.cleanup();
    }
  });
});

describe("Checkbox & Toggle (real Chromium click, Space keyboard, ARIA & geometry)", () => {
  it("Checkbox toggles via label click and Space key, supports indeterminate mixed ARIA, and exposes clickable geometry", async () => {
    const state = new SvelteMap<string, boolean | "indeterminate">([["checked", "indeterminate"]]);
    const onchange = vi.fn();

    const mounted = mountComponent(Checkbox, {
      label: "Enable audit logging",
      description: "Record all admin mutations",
      size: "md",
      get checked() {
        return state.get("checked") ?? false;
      },
      set checked(next: boolean | "indeterminate") {
        state.set("checked", next);
      },
      onchange,
    });

    try {
      const input = mounted.target.querySelector<HTMLInputElement>('input[type="checkbox"]');
      const textLabel = Array.from(mounted.target.querySelectorAll("label")).find((el) =>
        el.textContent?.includes("Enable audit logging"),
      );
      const boxLabel = mounted.target.querySelector<HTMLLabelElement>('label[aria-hidden="true"]');

      expect(input).not.toBeNull();
      expectVisibleBox(textLabel ?? null, "checkbox text label");
      expect(boxLabel?.className).toContain("min-h-[28px]");
      expect(boxLabel?.className).toContain("min-w-[28px]");

      // Initial indeterminate state exposes aria-checked="mixed"
      expect(input?.getAttribute("aria-checked")).toBe("mixed");
      expect(input?.checked).toBe(false);
      expect(input?.getAttribute("aria-label")).toBe("Enable audit logging");

      // Clicking label flips indeterminate -> true
      textLabel!.click();
      await settle();
      expect(state.get("checked")).toBe(true);
      expect(input?.checked).toBe(true);
      expect(input?.getAttribute("aria-checked")).toBeNull();
      expect(onchange).toHaveBeenLastCalledWith(true);

      // Focusing native checkbox and pressing Space toggles true -> false -> true
      input!.focus();
      expect(document.activeElement).toBe(input);
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      await settle();
      expect(state.get("checked")).toBe(false);
      expect(input?.checked).toBe(false);
      expect(input?.getAttribute("aria-checked")).toBeNull();
      expect(onchange).toHaveBeenLastCalledWith(false);

      input!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      await settle();
      expect(state.get("checked")).toBe(true);
      expect(input?.checked).toBe(true);
      expect(input?.getAttribute("aria-checked")).toBeNull();
      expect(onchange).toHaveBeenCalledTimes(3);
    } finally {
      mounted.cleanup();
    }
  });

  it("Checkbox blocks disabled activation, renders card variant geometry, and links error alerts", async () => {
    const onchange = vi.fn();
    const disabledMounted = mountComponent(Checkbox, {
      checked: false,
      label: "Locked permission",
      disabled: true,
      variant: "card",
      invalid: true,
      error: "Permission cannot be modified",
      onchange,
    });

    try {
      const input =
        disabledMounted.target.querySelector<HTMLInputElement>('input[type="checkbox"]');
      const cardLabel = disabledMounted.target.querySelector<HTMLLabelElement>("label");
      const alert = disabledMounted.target.querySelector<HTMLElement>('[role="alert"]');

      expectVisibleBox(cardLabel, "checkbox card variant label");
      expectVisibleBox(alert, "checkbox error alert");
      expect(input?.disabled).toBe(true);
      expect(input?.getAttribute("aria-invalid")).toBe("true");
      expect(input?.getAttribute("aria-describedby")).toBe(alert?.id);

      cardLabel!.click();
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      await settle();

      expect(input?.checked).toBe(false);
      expect(input?.getAttribute("aria-checked")).toBeNull();
      expect(onchange).not.toHaveBeenCalled();
    } finally {
      disabledMounted.cleanup();
    }
  });

  it("Toggle flips aria-checked via click, label click, and real Chromium Space key, and exposes accessible names & geometry", async () => {
    const state = new SvelteMap<string, boolean>([["enabled", false]]);
    const onToggle = vi.fn();

    const mounted = mountComponent(Toggle, {
      label: "Maintenance Mode",
      description: "Pause public writes during upgrades",
      size: "lg",
      get value() {
        return state.get("enabled") ?? false;
      },
      set value(next: boolean) {
        state.set("enabled", next);
      },
      onToggle,
    });

    try {
      const switchBtn = mounted.target.querySelector<HTMLButtonElement>('[role="switch"]');
      const labelEl = mounted.target.querySelector<HTMLLabelElement>("label");
      expectVisibleBox(switchBtn, "toggle switch button");
      expectVisibleBox(labelEl, "toggle label");
      expect(switchBtn?.firstElementChild?.className).toContain("min-w-[52px]");
      expect(switchBtn?.getAttribute("aria-label")).toBe("Maintenance Mode");
      expect(switchBtn?.getAttribute("aria-checked")).toBe("false");

      // Direct click on switch flips false -> true
      switchBtn!.click();
      await settle();
      expect(state.get("enabled")).toBe(true);
      expect(switchBtn?.getAttribute("aria-checked")).toBe("true");
      expect(onToggle).toHaveBeenLastCalledWith(true);

      // Real Chromium Space key on focused native <button role="switch"> flips true -> false
      switchBtn!.focus();
      expect(document.activeElement).toBe(switchBtn);
      await userEvent.keyboard(" ");
      await settle();
      expect(state.get("enabled")).toBe(false);
      expect(switchBtn?.getAttribute("aria-checked")).toBe("false");
      expect(onToggle).toHaveBeenLastCalledWith(false);

      // Clicking the associated <label> also flips the switch cleanly
      labelEl!.click();
      await settle();
      expect(state.get("enabled")).toBe(true);
      expect(switchBtn?.getAttribute("aria-checked")).toBe("true");
      expect(onToggle).toHaveBeenCalledTimes(3);
    } finally {
      mounted.cleanup();
    }

    // Standalone ariaLabel + disabled guard
    const disabledOnToggle = vi.fn();
    const disabledToggle = mountComponent(Toggle, {
      value: false,
      ariaLabel: "Read-only feature flag",
      disabled: true,
      onToggle: disabledOnToggle,
    });

    try {
      const switchBtn = disabledToggle.target.querySelector<HTMLButtonElement>('[role="switch"]');
      expect(switchBtn?.disabled).toBe(true);
      expect(switchBtn?.getAttribute("aria-label")).toBe("Read-only feature flag");

      switchBtn!.click();
      switchBtn!.focus();
      expect(document.activeElement).not.toBe(switchBtn);
      await settle();

      expect(switchBtn?.getAttribute("aria-checked")).toBe("false");
      expect(disabledOnToggle).not.toHaveBeenCalled();
    } finally {
      disabledToggle.cleanup();
    }
  });
});

describe("Tabs (real Chromium tablist/tab/tabpanel, focus, keyboard & geometry)", () => {
  const tabDefs = [
    { id: "general", label: "General", icon: "mdi:cog" },
    { id: "security", label: "Security", icon: "mdi:shield" },
    { id: "webhooks", label: "Webhooks", icon: "mdi:webhook" },
  ];

  it("array-driven Tabs renders unclipped tabs, switches on click, and navigates focus + selection via Arrow/Home/End", async () => {
    const onTabChange = vi.fn();
    const mounted = mountComponent(Tabs, {
      tabs: tabDefs,
      activeTab: "general",
      ariaLabel: "Configuration sections",
      onTabChange,
    });

    try {
      const tablist = mounted.target.querySelector<HTMLElement>('[role="tablist"]');
      const tabs = Array.from(mounted.target.querySelectorAll<HTMLButtonElement>('[role="tab"]'));

      expectVisibleBox(tablist, "array tablist");
      expect(tablist?.getAttribute("aria-label")).toBe("Configuration sections");
      expect(tablist?.className).toBe(TAB_STRIP);
      expect(tabs).toHaveLength(3);

      // Every tab renders with real non-zero dimensions (no collapsed or clipped tabs)
      for (const tab of tabs) {
        expectVisibleBox(tab, `tab ${tab.dataset.testid}`);
      }

      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(tabs[0]?.getAttribute("tabindex")).toBe("0");
      expect(tabs[0]?.getAttribute("aria-controls")).toBe("tabpanel-general");
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("false");
      expect(tabs[1]?.getAttribute("tabindex")).toBe("-1");

      // Click second tab
      tabs[1]!.click();
      await settle();
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]?.getAttribute("tabindex")).toBe("0");
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("false");
      expect(onTabChange).toHaveBeenLastCalledWith("security");

      // ArrowRight moves focus & selection to third tab, then wraps to first
      tabs[1]!.focus();
      tabs[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(tabs[2]);
      expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
      expect(onTabChange).toHaveBeenLastCalledWith("webhooks");

      tabs[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(tabs[0]);
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(onTabChange).toHaveBeenLastCalledWith("general");

      // ArrowLeft wraps back to last tab; Home jumps to first; End jumps to last
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(tabs[2]);
      expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");

      tabs[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(tabs[0]);
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");

      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(tabs[2]);
      expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    } finally {
      mounted.cleanup();
    }

    // Borderless flush chrome & disabled hydration gate
    const disabledOnChange = vi.fn();
    const flushDisabled = mountComponent(Tabs, {
      tabs: tabDefs,
      activeTab: "general",
      bordered: false,
      disabled: true,
      onTabChange: disabledOnChange,
    });

    try {
      const tablist = flushDisabled.target.querySelector<HTMLElement>('[role="tablist"]');
      expect(tablist?.className).toBe(TAB_STRIP_FLUSH);

      const securityTab = flushDisabled.target.querySelector<HTMLButtonElement>(
        '[data-testid="tab-security"]',
      );
      expect(securityTab?.disabled).toBe(true);
      securityTab!.click();
      await settle();
      expect(disabledOnChange).not.toHaveBeenCalled();
    } finally {
      flushDisabled.cleanup();
    }
  });

  it("compound Tabs.Root / List / Trigger / Content switches role=tabpanel on click and keyboard navigation", async () => {
    const activeTab = new SvelteMap<string, string>([["active", "overview"]]);
    const onValueChange = vi.fn();

    const tabsContext = new Map<unknown, unknown>([
      [
        "TABS_CONTEXT",
        {
          get value() {
            return activeTab.get("active");
          },
          setTab(val: string) {
            activeTab.set("active", val);
            onValueChange({ value: val });
          },
        },
      ],
    ]);

    const mountedChildren: Array<() => void> = [];

    const triggersSnippet = createRawSnippet(() => ({
      render: () => `<div data-testid="compound-triggers" style="display: contents"></div>`,
      setup: (host) => {
        const specs = [
          { value: "overview", label: "Overview" },
          { value: "metrics", label: "Metrics" },
          { value: "logs", label: "Audit Logs" },
        ];
        const instances = specs.map((spec) =>
          mount(CompoundTabs.Trigger, {
            target: host,
            context: tabsContext,
            props: {
              value: spec.value,
              children: createTextSnippet(spec.label),
            },
          }),
        );
        return () => {
          for (const inst of instances) unmount(inst);
        };
      },
    }));

    const rootChildren = createRawSnippet(() => ({
      render: () => `<div data-testid="compound-shell"></div>`,
      setup: (shell) => {
        const list = mount(CompoundTabs.List, {
          target: shell,
          context: tabsContext,
          props: { children: triggersSnippet },
        });
        const panels = [
          mount(CompoundTabs.Content, {
            target: shell,
            context: tabsContext,
            props: {
              value: "overview",
              children: createTextSnippet("Overview panel body"),
            },
          }),
          mount(CompoundTabs.Content, {
            target: shell,
            context: tabsContext,
            props: {
              value: "metrics",
              children: createTextSnippet("Metrics panel body"),
            },
          }),
          mount(CompoundTabs.Content, {
            target: shell,
            context: tabsContext,
            props: {
              value: "logs",
              children: createTextSnippet("Audit logs panel body"),
            },
          }),
        ];
        const teardown = () => {
          unmount(list);
          for (const panel of panels) unmount(panel);
        };
        mountedChildren.push(teardown);
        return teardown;
      },
    }));

    const mounted = mountComponent(CompoundTabs, {
      value: "overview",
      fluid: true,
      children: rootChildren,
    });

    try {
      await settle();

      const tablist = mounted.target.querySelector<HTMLElement>('[role="tablist"]');
      const triggers = Array.from(
        mounted.target.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      );
      expectVisibleBox(tablist, "compound tablist");
      expect(triggers).toHaveLength(3);
      for (const trigger of triggers) {
        expectVisibleBox(trigger, `compound tab ${trigger.dataset.value}`);
      }

      // Initial tabpanel matches "overview"
      const initialPanels = mounted.target.querySelectorAll<HTMLElement>('[role="tabpanel"]');
      expect(initialPanels).toHaveLength(1);
      expectVisibleBox(initialPanels[0], "overview tabpanel");
      expect(initialPanels[0]?.textContent?.trim()).toBe("Overview panel body");
      expect(triggers[0]?.getAttribute("aria-selected")).toBe("true");
      expect(triggers[1]?.getAttribute("aria-selected")).toBe("false");

      // Click "Metrics" tab -> swaps visible tabpanel & aria-selected
      triggers[1]!.click();
      await settle();
      expect(triggers[1]?.getAttribute("aria-selected")).toBe("true");
      expect(triggers[0]?.getAttribute("aria-selected")).toBe("false");
      expect(mounted.target.querySelector('[role="tabpanel"]')?.textContent?.trim()).toBe(
        "Metrics panel body",
      );
      expect(onValueChange).toHaveBeenLastCalledWith({ value: "metrics" });

      // ArrowRight on focused trigger moves focus & activates "Audit Logs" panel
      triggers[1]!.focus();
      triggers[1]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
      await settle();
      expect(document.activeElement).toBe(triggers[2]);
      expect(triggers[2]?.getAttribute("aria-selected")).toBe("true");
      expect(mounted.target.querySelector('[role="tabpanel"]')?.textContent?.trim()).toBe(
        "Audit logs panel body",
      );

      // Home returns focus & panel to first tab
      triggers[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(triggers[0]);
      expect(triggers[0]?.getAttribute("aria-selected")).toBe("true");
      expect(mounted.target.querySelector('[role="tabpanel"]')?.textContent?.trim()).toBe(
        "Overview panel body",
      );

      // End moves focus & panel to last tab
      triggers[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(triggers[2]);
      expect(mounted.target.querySelector('[role="tabpanel"]')?.textContent?.trim()).toBe(
        "Audit logs panel body",
      );
    } finally {
      mounted.cleanup();
      mountedChildren.length = 0;
    }
  });
});

describe("SegmentedControl & Badge (real Chromium geometry, ARIA & variants)", () => {
  it("SegmentedControl syncs radiogroup ARIA, hidden input, click selection, and skips disabled options on keyboard nav", async () => {
    const state = new SvelteMap<string, string>([["view", "list"]]);
    const onchange = vi.fn();

    const mounted = mountComponent(SegmentedControl, {
      name: "layout-mode",
      "aria-label": "Layout view mode",
      options: [
        { label: "List", value: "list", icon: "mdi:view-list" },
        { label: "Kanban", value: "kanban", disabled: true },
        { label: "Grid", value: "grid", icon: "mdi:view-grid" },
      ],
      get value() {
        return state.get("view") ?? "list";
      },
      set value(next: string) {
        state.set("view", next);
      },
      onchange,
    });

    try {
      const group = mounted.target.querySelector<HTMLElement>('[role="radiogroup"]');
      const radios = Array.from(
        mounted.target.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
      );
      const hiddenInput = mounted.target.querySelector<HTMLInputElement>(
        'input[type="hidden"][name="layout-mode"]',
      );

      expectVisibleBox(group, "segmented radiogroup");
      expect(group?.getAttribute("aria-label")).toBe("Layout view mode");
      expect(radios).toHaveLength(3);
      for (const radio of radios) {
        expectVisibleBox(radio, `segment ${radio.textContent?.trim()}`);
      }

      expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
      expect(radios[0]?.getAttribute("tabindex")).toBe("0");
      expect(radios[1]?.disabled).toBe(true);
      expect(radios[2]?.getAttribute("aria-checked")).toBe("false");
      expect(radios[2]?.getAttribute("tabindex")).toBe("-1");
      expect(hiddenInput?.value).toBe("list");

      // Disabled option cannot be clicked
      radios[1]!.click();
      await settle();
      expect(state.get("view")).toBe("list");
      expect(onchange).not.toHaveBeenCalled();

      // ArrowRight from index 0 must skip disabled index 1 and focus + select index 2 ("grid")
      radios[0]!.focus();
      radios[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(radios[2]);
      expect(state.get("view")).toBe("grid");
      expect(hiddenInput?.value).toBe("grid");
      expect(onchange).toHaveBeenLastCalledWith("grid");

      // ArrowLeft wraps back over disabled index 1 to index 0 ("list")
      radios[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await settle();
      expect(document.activeElement).toBe(radios[0]);
      expect(state.get("view")).toBe("list");
      expect(hiddenInput?.value).toBe("list");
      expect(onchange).toHaveBeenLastCalledWith("list");

      // Direct click on enabled segment selects it and syncs hidden form input
      radios[2]!.click();
      await settle();
      expect(state.get("view")).toBe("grid");
      expect(hiddenInput?.value).toBe("grid");
      expect(onchange).toHaveBeenLastCalledWith("grid");
    } finally {
      mounted.cleanup();
    }

    // Mounting with a non-first initial value marks that radio aria-checked="true" & tabindex="0"
    const preselected = mountComponent(SegmentedControl, {
      name: "preset-view",
      value: "grid",
      options: [
        { label: "List", value: "list" },
        { label: "Grid", value: "grid" },
      ],
    });

    try {
      const radios = Array.from(
        preselected.target.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
      );
      expect(radios[0]?.getAttribute("aria-checked")).toBe("false");
      expect(radios[0]?.getAttribute("tabindex")).toBe("-1");
      expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
      expect(radios[1]?.getAttribute("tabindex")).toBe("0");
    } finally {
      preselected.cleanup();
    }

    // Disabled SegmentedControl locks every segment
    const disabledChange = vi.fn();
    const disabledMounted = mountComponent(SegmentedControl, {
      disabled: true,
      value: "a",
      options: [
        { label: "Alpha", value: "a" },
        { label: "Beta", value: "b" },
      ],
      onchange: disabledChange,
    });

    try {
      const radios = Array.from(
        disabledMounted.target.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
      );
      expect(radios.every((btn) => btn.disabled)).toBe(true);
      radios[1]!.click();
      await settle();
      expect(disabledChange).not.toHaveBeenCalled();
    } finally {
      disabledMounted.cleanup();
    }
  });

  it("Badge renders real geometry across semantic variants, presets, custom CSS colors, angled corners, and href links", () => {
    const cases: Array<{
      props: ComponentProps<typeof Badge>;
      text: string;
      expectedClass: string;
    }> = [
      {
        props: { variant: "primary", size: "sm" },
        text: "Published",
        expectedClass: "preset-filled-primary-500",
      },
      {
        props: { variant: "success", preset: "tonal", size: "md" },
        text: "Healthy",
        expectedClass: "preset-tonal-success",
      },
      {
        props: { variant: "warning", preset: "outlined", size: "lg" },
        text: "Pending",
        expectedClass: "preset-outlined-warning-500",
      },
      {
        props: { variant: "error" },
        text: "Failed",
        expectedClass: "preset-filled-error-500",
      },
      {
        props: { variant: "outline", rounded: false },
        text: "Draft",
        expectedClass: "preset-outlined-surface-500",
      },
    ];

    for (const item of cases) {
      const mounted = mountComponent(Badge, {
        ...item.props,
        children: createTextSnippet(item.text),
      });

      try {
        const el = mounted.target.querySelector<HTMLElement>(".badge");
        expectVisibleBox(el, `badge ${item.text}`);
        expect(el?.tagName).toBe("DIV");
        expect(el?.className).toContain(item.expectedClass);
        expect(el?.textContent?.trim()).toBe(item.text);
      } finally {
        mounted.cleanup();
      }
    }

    // Custom hex color + angled shape + polymorphic anchor link
    const linkBadge = mountComponent(Badge, {
      color: "#10b981",
      preset: "outlined",
      shape: "angle",
      href: "/config/system",
      "aria-label": "System status badge",
      children: createTextSnippet("v0.17"),
    });

    try {
      const anchor = linkBadge.target.querySelector<HTMLAnchorElement>("a.badge");
      expectVisibleBox(anchor, "anchor badge");
      expect(anchor?.getAttribute("href")).toBe("/config/system");
      expect(anchor?.getAttribute("aria-label")).toBe("System status badge");
      expect(anchor?.className).toContain("preset-custom");
      expect(anchor?.className).toContain("corner-angle");
      expect(anchor?.getAttribute("style")).toContain("--preset-border: #10b981");
    } finally {
      linkBadge.cleanup();
    }
  });
});
