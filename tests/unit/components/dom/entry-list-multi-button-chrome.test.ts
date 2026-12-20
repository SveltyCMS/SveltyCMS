/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/entry-list-multi-button-chrome.test.ts
 * @description Split-button chrome for the entry-list bulk actions.
 *
 * Matches the `/user` bulk menu: a white divider between the action and the
 * chevron, a square end on the chevron side, and a black menu with full-size
 * labels (the labels used to render at `text-xs` with 10 px shortcuts).
 */

import type { ComponentProps } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import EntryListMultiButton from "@components/collection-display/entry-list-multi-button.svelte";
import { click, press, renderComponent, settle, type RenderedComponent } from "./render";

const noop = () => {};

const PROPS = {
  publish: noop,
  unpublish: noop,
  draft: noop,
  schedule: noop,
  delete: noop,
  clone: noop,
  create: noop,
  hasSelections: true,
  selectedCount: 2,
} as ComponentProps<typeof EntryListMultiButton>;

describe("Entry-list multi button chrome", () => {
  let rendered: RenderedComponent | null = null;

  afterEach(() => {
    rendered?.cleanup();
    rendered = null;
  });

  it("splits the trigger with a white divider and a black dropdown segment", async () => {
    rendered = renderComponent(EntryListMultiButton, PROPS);
    await settle();

    const toggle = rendered.target.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    expect(toggle).toBeTruthy();
    // White rule on the segment's start edge, black fill, white chevron.
    expect(toggle?.className).toContain("border-s");
    expect(toggle?.className).toContain("border-white");
    expect(toggle?.className).toContain("bg-black!");
    expect(toggle?.className).toContain("text-white!");
    // `Button` writes an inline border-radius, so the square end needs `!`.
    expect(toggle?.className).toContain("rounded-none!");

    // The group owns the shape: token radius on the start, flat end.
    const group = toggle?.parentElement;
    expect(group?.className).toContain("rounded-s-(--admin-radius-button)");
    expect(group?.className).toContain("rounded-e-none");
  });

  it("opens a themed menu with full-size labels", async () => {
    rendered = renderComponent(EntryListMultiButton, PROPS);
    await settle();

    const toggle = rendered.target.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    if (!toggle) throw new Error("dropdown toggle missing");
    await click(toggle);

    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).toBeTruthy();
    expect(menu?.className).toContain("rounded");
    expect(menu?.className).toContain("bg-(--admin-bg-overlay)");

    const label = menu?.querySelector<HTMLElement>('[class*="truncate"]');
    expect(label).toBeTruthy();
    expect(label?.className).toContain("font-medium");
    expect(label?.className).not.toContain("text-xs");
  });

  it("navigates menuitem focus with ArrowDown, ArrowUp, Home, and End", async () => {
    rendered = renderComponent(EntryListMultiButton, PROPS);
    await settle();

    const toggle = rendered.target.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    if (!toggle) throw new Error("dropdown toggle missing");
    await click(toggle);

    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.length).toBeGreaterThanOrEqual(3);

    await press(window as unknown as Element, "ArrowDown");
    expect(document.activeElement).toBe(items[1]);

    await press(window as unknown as Element, "ArrowUp");
    expect(document.activeElement).toBe(items[0]);

    await press(window as unknown as Element, "End");
    expect(document.activeElement).toBe(items[items.length - 1]);

    await press(window as unknown as Element, "Home");
    expect(document.activeElement).toBe(items[0]);
  });

  it("ignores Alt+* shortcuts inside form controls, contenteditable, and open dialogs", async () => {
    const create = vi.fn();
    const publish = vi.fn();
    rendered = renderComponent(EntryListMultiButton, {
      ...PROPS,
      create,
      publish,
    });
    await settle();

    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const editableTrue = document.createElement("div");
    editableTrue.setAttribute("contenteditable", "true");
    const editableEmpty = document.createElement("div");
    editableEmpty.setAttribute("contenteditable", "");
    document.body.append(input, textarea, select, editableTrue, editableEmpty);

    try {
      for (const el of [input, textarea, select, editableTrue, editableEmpty]) {
        await press(el, "n", { altKey: true });
        await press(el, "p", { altKey: true });
      }
      expect(create).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();

      // Open native <dialog> blocks global Alt+* shortcuts even outside inputs.
      const dialog = document.createElement("dialog");
      dialog.open = true;
      document.body.appendChild(dialog);
      await press(document.body, "n", { altKey: true });
      await press(document.body, "p", { altKey: true });
      expect(create).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();

      dialog.remove();
      await press(document.body, "n", { altKey: true });
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      input.remove();
      textarea.remove();
      select.remove();
      editableTrue.remove();
      editableEmpty.remove();
    }
  });
});
