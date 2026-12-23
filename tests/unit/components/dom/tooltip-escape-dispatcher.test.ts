/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/tooltip-escape-dispatcher.test.ts
 * @description Tooltip Escape handling shares one lazily attached window listener.
 *
 * Every `Tooltip` used to render its own `<svelte:window onkeydown>`, so an
 * admin table with hundreds of tooltips carried hundreds of idle global
 * listeners. The dispatcher attaches a single listener only while at least one
 * tooltip is open and removes it with the last subscriber.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createRawSnippet } from "svelte";
import Tooltip from "@src/components/ui/tooltip.svelte";
import {
  registerTooltipEscape,
  tooltipEscapeHandlerCount,
  tooltipEscapeListenerCount,
} from "@utils/tooltip-escape";
import { renderComponent, settle } from "./render";

const cleanups: Array<() => void> = [];

function register(handler: () => void): () => void {
  const unsubscribe = registerTooltipEscape(handler);
  cleanups.push(unsubscribe);
  return unsubscribe;
}

function press(key: string): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key }));
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  expect(tooltipEscapeListenerCount()).toBe(0);
  expect(tooltipEscapeHandlerCount()).toBe(0);
});

describe("tooltip Escape dispatcher", () => {
  it("attaches no listener while no tooltip is open", () => {
    expect(tooltipEscapeListenerCount()).toBe(0);
    expect(tooltipEscapeHandlerCount()).toBe(0);
  });

  it("shares one window listener across registrations", () => {
    const first = vi.fn();
    const second = vi.fn();
    register(first);
    register(second);

    expect(tooltipEscapeListenerCount()).toBe(1);
    expect(tooltipEscapeHandlerCount()).toBe(2);

    press("Escape");
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("runs handlers only for Escape", () => {
    const handler = vi.fn();
    register(handler);

    for (const key of ["Enter", "Tab", "Backspace", "esc"]) press(key);
    expect(handler).not.toHaveBeenCalled();

    press("Escape");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("keeps the shared listener until the last handler unsubscribes", () => {
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = register(first);
    const offSecond = register(second);

    offFirst();
    expect(tooltipEscapeListenerCount()).toBe(1);
    expect(tooltipEscapeHandlerCount()).toBe(1);

    press("Escape");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    offSecond();
    expect(tooltipEscapeListenerCount()).toBe(0);
    expect(tooltipEscapeHandlerCount()).toBe(0);

    press("Escape");
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("treats duplicate registration and repeated unsubscribe as idempotent", () => {
    const handler = vi.fn();
    const off = register(handler);
    register(handler);

    expect(tooltipEscapeHandlerCount()).toBe(1);
    press("Escape");
    expect(handler).toHaveBeenCalledTimes(1);

    off();
    off();
    expect(tooltipEscapeListenerCount()).toBe(0);
    expect(tooltipEscapeHandlerCount()).toBe(0);
  });
});

describe("Tooltip component behavior", () => {
  it("preserves existing aria-describedby on open and restores it on hide", async () => {
    const children = createRawSnippet(() => ({
      render: () => `<button type="button" aria-describedby="existing-hint">Trigger</button>`,
    }));
    const { target, cleanup } = renderComponent(Tooltip, {
      title: "Helpful hint",
      children,
    });

    try {
      const btn = target.querySelector<HTMLButtonElement>("button");
      expect(btn).toBeTruthy();
      expect(btn?.getAttribute("aria-describedby")).toBe("existing-hint");

      btn?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      await settle();

      const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
      expect(tooltip).toBeTruthy();
      const openDescribedBy = btn?.getAttribute("aria-describedby") ?? "";
      expect(openDescribedBy).toContain("existing-hint");
      expect(openDescribedBy).toContain(tooltip?.id ?? "");

      press("Escape");
      await settle();

      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(btn?.getAttribute("aria-describedby")).toBe("existing-hint");
    } finally {
      cleanup();
    }
  });

  it("keeps a focus-opened tooltip open on outside pointer move", async () => {
    const children = createRawSnippet(() => ({
      render: () => `<button type="button">Focusable</button>`,
    }));
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    const { target, cleanup } = renderComponent(Tooltip, {
      title: "Focus tooltip",
      children,
    });

    try {
      const btn = target.querySelector<HTMLButtonElement>("button");
      btn?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      await settle();
      expect(document.querySelector('[role="tooltip"]')).toBeTruthy();

      outside.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
      await settle();
      expect(document.querySelector('[role="tooltip"]')).toBeTruthy();

      btn?.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      await settle();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      outside.remove();
      cleanup();
    }
  });

  it("ignores a stray mouseover on a sibling control but still dismisses on pointermove", async () => {
    const children = createRawSnippet(() => ({
      render: () => `<button type="button">Focusable</button>`,
    }));
    const sibling = document.createElement("button");
    sibling.type = "button";
    sibling.textContent = "Save";
    document.body.appendChild(sibling);
    const { target, cleanup } = renderComponent(Tooltip, {
      title: "Stray hover",
      children,
    });

    try {
      const btn = target.querySelector<HTMLButtonElement>("button");
      btn?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      await settle();
      expect(document.querySelector('[role="tooltip"]')).toBeTruthy();

      // Chromium re-emits mouseover on the element under a stationary pointer
      // when layout changes; it must not close a focus-opened tooltip.
      sibling.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await settle();
      expect(document.querySelector('[role="tooltip"]')).toBeTruthy();

      sibling.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
      await settle();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      sibling.remove();
      cleanup();
    }
  });

  it("makes title-only tooltips pointer-events-none and dismisses stale focus tooltips on sibling controls", async () => {
    const children = createRawSnippet(() => ({
      render: () => `<button type="button">Compare</button>`,
    }));
    const rotateTab = document.createElement("button");
    rotateTab.setAttribute("role", "tab");
    rotateTab.textContent = "Rotate";
    document.body.appendChild(rotateTab);

    const { target, cleanup } = renderComponent(Tooltip, {
      title: "Compare before / after",
      children,
    });

    try {
      const btn = target.querySelector<HTMLButtonElement>("button");
      btn?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      await settle();
      const tip = document.querySelector('[role="tooltip"]');
      expect(tip).toBeTruthy();
      expect(tip?.className).toContain("pointer-events-none");

      rotateTab.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
      await settle();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      rotateTab.remove();
      cleanup();
    }
  });

  it("keeps content-snippet tooltips interactive", async () => {
    const children = createRawSnippet(() => ({
      render: () => `<button type="button">Help</button>`,
    }));
    const content = createRawSnippet(() => ({
      render: () => `<a href="/config/access-management">Manage roles</a>`,
    }));

    const { target, cleanup } = renderComponent(Tooltip, {
      children,
      content,
    });

    try {
      const btn = target.querySelector<HTMLButtonElement>("button");
      btn?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      await settle();
      const tip = document.querySelector('[role="tooltip"]');
      expect(tip).toBeTruthy();
      expect(tip?.className).not.toContain("pointer-events-none");
    } finally {
      cleanup();
    }
  });
});
