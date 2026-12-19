/**
 * @file src/utils/runes/use-hotkeys.svelte.ts
 * @description Input-aware keyboard shortcut rune with automatic `$effect` cleanup.
 *
 * Features:
 * - Zero-dep, SSR-safe Svelte 5 `$effect` lifecycle
 * - Cross-platform `mod` modifier (`Meta` on macOS, `Ctrl` everywhere else)
 * - Input, textarea, select, and contenteditable guarding (opt-out via `allowInInputs`)
 * - Automatic listener cleanup on unmount or reactive option change
 */

export interface HotkeyOptions {
  /** Fire even when focus is inside an input, textarea, select, or contenteditable element. */
  allowInInputs?: boolean;
  /** Call `event.preventDefault()` when a binding matches. Default: `true`. */
  preventDefault?: boolean;
  /** Reactive guard; listener is detached while this returns `false`. */
  enabled?: () => boolean;
  /** Custom EventTarget (defaults to `window` in the browser). */
  target?: EventTarget | null;
}

export type HotkeyBindings = Record<string, (event: KeyboardEvent) => void>;

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
  };
  if (el.tagName && EDITABLE_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.isContentEditable === true) return true;
  const ce = el.getAttribute?.("contenteditable");
  return ce === "" || ce === "true" || ce === "plaintext-only";
}

function matchesHotkey(event: KeyboardEvent, combo: string): boolean {
  if (event.isComposing) return false;

  const parts = combo
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  const keyToken = parts.pop();
  if (!keyToken) return false;

  let needMod = false;
  let needCtrl = false;
  let needMeta = false;
  let needAlt = false;
  let needShift = false;

  for (const mod of parts) {
    if (mod === "mod") needMod = true;
    else if (mod === "ctrl" || mod === "control") needCtrl = true;
    else if (mod === "meta" || mod === "cmd") needMeta = true;
    else if (mod === "alt" || mod === "option") needAlt = true;
    else if (mod === "shift") needShift = true;
  }

  if (needMod) {
    if (!event.metaKey && !event.ctrlKey) return false;
  } else {
    if (event.ctrlKey !== needCtrl || event.metaKey !== needMeta) return false;
  }

  if (event.altKey !== needAlt || event.shiftKey !== needShift) return false;
  return event.key?.toLowerCase() === keyToken;
}

/**
 * Registers keyboard shortcuts for the lifetime of the current Svelte effect scope
 * (with automatic `$effect` cleanup), or returns a manual disposer when called
 * outside a component scope.
 */
export function useHotkeys(bindings: HotkeyBindings, options: HotkeyOptions = {}): () => void {
  const attach = (): (() => void) => {
    if (options.enabled && !options.enabled()) return () => {};
    const target = options.target ?? (typeof window !== "undefined" ? window : null);
    if (!target) return () => {};

    const entries = Object.entries(bindings);
    if (entries.length === 0) return () => {};

    const onKeydown = (raw: Event) => {
      const event = raw as KeyboardEvent;
      if (!options.allowInInputs && isEditableTarget(event.target)) return;

      for (const [combo, handler] of entries) {
        if (matchesHotkey(event, combo)) {
          if (options.preventDefault !== false) {
            event.preventDefault();
          }
          handler(event);
          break;
        }
      }
    };

    target.addEventListener("keydown", onKeydown);
    return () => target.removeEventListener("keydown", onKeydown);
  };

  try {
    let cleanup: (() => void) | null = null;
    $effect(() => {
      cleanup = attach();
      return () => {
        cleanup?.();
        cleanup = null;
      };
    });
    return () => {
      cleanup?.();
      cleanup = null;
    };
  } catch {
    // catch-allow: non-component callers manage teardown via the returned disposer
    return attach();
  }
}
