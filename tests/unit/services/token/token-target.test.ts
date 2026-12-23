/**
 * @file tests/unit/services/token/token-target.test.ts
 * @description Focus-driven token input registration. `attachTokenTarget`
 * returns a Svelte 5 attachment that binds focus/blur listeners to an element
 * and publishes its field metadata to the shared `activeInput` singleton when
 * focused — unless the field opted out (`openOnFocus: false`) or the focus was
 * the picker's own suppressed hand-back.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { attachTokenTarget, suppressTokenPickerOnFocus } from "@src/services/token/token-target";
import { activeInput } from "@src/stores/active-input-store.svelte";

type ListenerMap = Record<string, Array<() => void>>;

interface FakeNode {
  addEventListener: (event: string, fn: () => void) => void;
  removeEventListener: (event: string, fn: () => void) => void;
  trigger: (event: string) => void;
  listeners: ListenerMap;
}

function makeNode(): FakeNode {
  const listeners: ListenerMap = {};
  return {
    addEventListener: (event, fn) => {
      (listeners[event] ??= []).push(fn);
    },
    removeEventListener: (event, fn) => {
      listeners[event] = (listeners[event] ?? []).filter((entry) => entry !== fn);
    },
    trigger: (event) => {
      for (const fn of listeners[event] ?? []) fn();
    },
    listeners,
  };
}

/** Attach to a fake node and narrow the `void | (() => void)` union to a cleanup. */
function attach(node: FakeNode, options: Parameters<typeof attachTokenTarget>[0]): () => void {
  return attachTokenTarget(options)(node as unknown as HTMLElement) as () => void;
}

describe("attachTokenTarget", () => {
  beforeEach(() => {
    activeInput.clear();
  });

  it("publishes field metadata to the active input on focus", () => {
    const node = makeNode();
    const detach = attach(node, {
      name: "seoTitle",
      label: "SEO Title",
      collection: "posts",
    });

    node.trigger("focus");

    expect(activeInput.current?.element).toBe(node);
    expect(activeInput.current?.field).toEqual({
      name: "seoTitle",
      label: "SEO Title",
      collection: "posts",
    });
    expect(activeInput.current?.onInsert).toBeUndefined();

    detach();
  });

  it("does not open on focus when openOnFocus is false", () => {
    const node = makeNode();
    const detach = attach(node, { name: "title", openOnFocus: false });

    node.trigger("focus");
    expect(activeInput.current).toBeNull();

    detach();
  });

  it("resolves a getter options factory for reactive metadata", () => {
    const node = makeNode();
    let label = "First";
    const detach = attach(node, () => ({ name: "title", label }));

    node.trigger("focus");
    expect(activeInput.current?.field.label).toBe("First");

    label = "Second";
    node.trigger("focus");
    expect(activeInput.current?.field.label).toBe("Second");

    detach();
  });

  it("honours the picker's suppressed hand-back focus", () => {
    const node = makeNode();
    const detach = attach(node, { name: "title" });

    suppressTokenPickerOnFocus(node as unknown as HTMLElement);
    node.trigger("focus");

    // The suppressed re-focus must not re-open the picker.
    expect(activeInput.current).toBeNull();

    detach();
  });

  it("clears a stale suppression on blur", () => {
    const node = makeNode();
    const detach = attach(node, { name: "title" });

    suppressTokenPickerOnFocus(node as unknown as HTMLElement);
    node.trigger("blur");

    // Blur dropped the suppression, so a subsequent real focus opens normally.
    node.trigger("focus");
    expect(activeInput.current?.element).toBe(node);

    detach();
  });

  it("removes listeners and clears the active input on detach", () => {
    const node = makeNode();
    const detach = attach(node, { name: "title" });

    node.trigger("focus");
    expect(activeInput.current?.element).toBe(node);

    detach();
    expect(node.listeners.focus).toHaveLength(0);
    expect(node.listeners.blur).toHaveLength(0);
    expect(activeInput.current).toBeNull();
  });
});
