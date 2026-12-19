/**
 * @file src/utils/runes/focus-trap.svelte.ts
 * @description WCAG 2.2 AA focus trap exported as a Svelte 5 Attachment (`{@attach}`).
 *
 * Features:
 * - Zero-dep, SSR-safe Svelte 5 `Attachment<HTMLElement>` (replaces legacy `use:` actions)
 * - Cycles Tab / Shift+Tab within visible focusable descendants
 * - Optional auto-focus on attach and focus restoration on detach
 * - Prevents Tab from escaping empty containers
 */

import type { Attachment } from "svelte/attachments";

export interface FocusTrapOptions {
  /** Whether the trap is active. Default: `true`. */
  enabled?: boolean;
  /** Focus the first focusable descendant when attached. Default: `false`. */
  autoFocus?: boolean;
  /** Restore focus to the previously focused element on detach. Default: `true`. */
  restoreFocus?: boolean;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") return false;
    if (el.hidden) return false;
    if (typeof window !== "undefined") {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  });
}

/**
 * Returns a Svelte 5 `Attachment<HTMLElement>` that traps Tab focus inside the
 * attached element for WCAG 2.2 AA dialogs and overlays.
 */
export function focusTrap(options: FocusTrapOptions = {}): Attachment<HTMLElement> {
  return (node: HTMLElement) => {
    if (typeof document === "undefined" || options.enabled === false) return;

    const previousFocus = document.activeElement as HTMLElement | null;

    if (options.autoFocus) {
      const first = getFocusableElements(node)[0];
      if (first) {
        first.focus();
      } else if (node.tabIndex >= 0) {
        node.focus();
      }
    }

    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;

      const focusable = getFocusableElements(node);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !node.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !node.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    node.addEventListener("keydown", onKeydown);

    return () => {
      node.removeEventListener("keydown", onKeydown);
      if (options.restoreFocus !== false && previousFocus && document.contains(previousFocus)) {
        previousFocus.focus();
      }
    };
  };
}
