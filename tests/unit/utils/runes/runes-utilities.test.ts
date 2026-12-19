/**
 * @vitest-environment jsdom
 * @file tests/unit/utils/runes/runes-utilities.test.ts
 * @description Comprehensive unit tests for Stage 2K Svelte 5 rune utilities:
 * useSelection, useHotkeys, useBroadcastChannel, and focusTrap.
 *
 * Features:
 * - Multi-select toggle, Shift-click contiguous range selection, selectAll, clear
 * - Keyboard shortcut matching (`mod+k`, `mod+s`, `escape`) and input/textarea/contenteditable guarding
 * - BroadcastChannel cross-tab sync and graceful no-op fallback when unsupported
 * - WCAG 2.2 AA focusTrap Tab / Shift+Tab cycling, empty-container lock, and focus restoration
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSelection } from "@utils/runes/use-selection.svelte";
import { useHotkeys } from "@utils/runes/use-hotkeys.svelte";
import { useBroadcastChannel } from "@utils/runes/use-broadcast-channel.svelte";
import { focusTrap } from "@utils/runes/focus-trap.svelte";

// ─── 1. useSelection ────────────────────────────────────────────────────────

describe("useSelection", () => {
  it("toggles single items and updates count and has()", () => {
    const sel = useSelection(() => ["a", "b", "c", "d"]);
    expect(sel.count).toBe(0);
    expect(sel.has("a")).toBe(false);

    sel.toggle("a");
    expect(sel.count).toBe(1);
    expect(sel.has("a")).toBe(true);

    sel.toggle("b");
    expect(sel.count).toBe(2);
    expect(sel.has("b")).toBe(true);

    sel.toggle("a");
    expect(sel.count).toBe(1);
    expect(sel.has("a")).toBe(false);
  });

  it("selects contiguous ranges via Shift-click (forward and backward)", () => {
    const items = ["row-1", "row-2", "row-3", "row-4", "row-5"];
    const sel = useSelection(() => items);

    // Forward range: row-2 -> Shift+click row-4
    sel.toggle("row-2");
    sel.toggle("row-4", { shiftKey: true });
    expect([...sel.selected]).toEqual(["row-2", "row-3", "row-4"]);
    expect(sel.count).toBe(3);

    // Backward range from new anchor (row-4) -> Shift+click row-1
    sel.clear();
    sel.toggle("row-4");
    sel.toggle("row-1", { shiftKey: true });
    expect(sel.has("row-1")).toBe(true);
    expect(sel.has("row-2")).toBe(true);
    expect(sel.has("row-3")).toBe(true);
    expect(sel.has("row-4")).toBe(true);
    expect(sel.count).toBe(4);
  });

  it("supports explicit selectRange, selectAll, and clear", () => {
    const sel = useSelection(() => ["x", "y", "z"]);

    sel.selectRange("x", "z");
    expect(sel.count).toBe(3);

    sel.clear();
    expect(sel.count).toBe(0);
    expect(sel.has("x")).toBe(false);

    sel.selectAll();
    expect(sel.count).toBe(3);
    expect(sel.has("y")).toBe(true);

    // Missing anchor gracefully selects target item
    sel.clear();
    sel.selectRange("missing", "y");
    expect([...sel.selected]).toEqual(["y"]);
  });
});

// ─── 2. useHotkeys ──────────────────────────────────────────────────────────

describe("useHotkeys", () => {
  it("fires mod+k, mod+s, and escape and cleans up on scope teardown", () => {
    const onSearch = vi.fn();
    const onSave = vi.fn();
    const onEsc = vi.fn();

    const dispose = useHotkeys({
      "mod+k": onSearch,
      "mod+s": onSave,
      escape: onEsc,
    });

    // Wait for effect flush
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", metaKey: true, cancelable: true }),
    );
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));

    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onEsc).toHaveBeenCalledTimes(1);

    // Cleanup removes listener
    dispose();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }),
    );
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it("guards input, textarea, and contenteditable targets by default", () => {
    const onShortcut = vi.fn();
    const onAllowed = vi.fn();

    const disposeA = useHotkeys({ "mod+k": onShortcut });
    const disposeB = useHotkeys({ escape: onAllowed }, { allowInInputs: true });
    const dispose = () => {
      disposeA();
      disposeB();
    };

    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    document.body.append(input, textarea, editable);

    try {
      for (const el of [input, textarea, editable]) {
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "k",
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
      expect(onShortcut).not.toHaveBeenCalled();

      // allowInInputs: true still fires inside inputs
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(onAllowed).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      input.remove();
      textarea.remove();
      editable.remove();
    }
  });
});

// ─── 3. useBroadcastChannel ─────────────────────────────────────────────────

describe("useBroadcastChannel", () => {
  const originalBC = globalThis.BroadcastChannel;

  afterEach(() => {
    if (originalBC === undefined) {
      delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    } else {
      globalThis.BroadcastChannel = originalBC;
    }
  });

  it("gracefully falls back to a no-op handle when BroadcastChannel is unsupported", () => {
    delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;

    const handle = useBroadcastChannel<{ theme: string }>("sveltycms:test-noop");
    expect(handle.supported).toBe(false);
    expect(handle.lastMessage).toBeNull();
    expect(() => handle.post({ theme: "dark" })).not.toThrow();
    expect(() => handle.close()).not.toThrow();
  });

  it("syncs messages across sibling BroadcastChannel peers and stops after close()", () => {
    const channels = new Map<string, Set<MockBroadcastChannel>>();

    class MockBroadcastChannel {
      readonly name: string;
      onmessage: ((event: MessageEvent) => void) | null = null;

      constructor(name: string) {
        this.name = name;
        if (!channels.has(name)) channels.set(name, new Set());
        channels.get(name)!.add(this);
      }

      postMessage(data: unknown): void {
        for (const peer of channels.get(this.name) ?? []) {
          if (peer !== this) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }

      close(): void {
        channels.get(this.name)?.delete(this);
      }
    }

    globalThis.BroadcastChannel = MockBroadcastChannel as unknown as typeof BroadcastChannel;

    const received: Array<{ preference: string }> = [];
    const tabA = useBroadcastChannel<{ preference: string }>("sveltycms:theme-test");
    const tabB = useBroadcastChannel<{ preference: string }>("sveltycms:theme-test", (data) => {
      received.push(data);
    });

    expect(tabA.supported).toBe(true);
    expect(tabB.supported).toBe(true);

    tabA.post({ preference: "light" });
    expect(received).toEqual([{ preference: "light" }]);
    expect(tabB.lastMessage).toEqual({ preference: "light" });

    tabB.close();
    tabA.post({ preference: "dark" });
    expect(received).toEqual([{ preference: "light" }]);
    tabA.close();
  });
});

// ─── 4. focusTrap ───────────────────────────────────────────────────────────

describe("focusTrap", () => {
  let container: HTMLDivElement;
  let trigger: HTMLButtonElement;

  beforeEach(() => {
    trigger = document.createElement("button");
    trigger.textContent = "Open";
    container = document.createElement("div");
    container.innerHTML = `
      <button id="first">First</button>
      <input id="middle" type="text" />
      <button id="disabled-btn" disabled>Disabled</button>
      <a id="last" href="#end">Last</a>
    `;
    document.body.append(trigger, container);
    trigger.focus();
  });

  afterEach(() => {
    container.remove();
    trigger.remove();
  });

  it("cycles Tab from last to first and Shift+Tab from first to last", () => {
    const attach = focusTrap({ autoFocus: true, restoreFocus: true });
    const cleanup = attach(container);

    const first = container.querySelector<HTMLElement>("#first")!;
    const last = container.querySelector<HTMLElement>("#last")!;

    expect(document.activeElement).toBe(first);

    // Shift+Tab on first wraps to last
    const shiftTab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(shiftTab);
    expect(shiftTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    // Tab on last wraps back to first
    const forwardTab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: false,
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    // Detaching restores focus to trigger
    cleanup?.();
    expect(document.activeElement).toBe(trigger);
  });

  it("prevents Tab from escaping an empty container", () => {
    const empty = document.createElement("div");
    document.body.append(empty);

    const cleanup = focusTrap()(empty);
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    empty.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);

    cleanup?.();
    empty.remove();
  });
});
