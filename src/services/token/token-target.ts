/**
 * @file src/services/token/token-target.ts
 * @description Native Svelte 5 attachment to register inputs with the Token System.
 *
 * ### Features:
 * - Registers the element + field metadata for the shared token picker
 * - `openOnFocus: false` keeps a plain focus from opening the picker (the field's
 *   own `{}` button becomes the only opener)
 * - Accepts a static options object or getter function for reactive metadata
 */

import type { Attachment } from "svelte/attachments";
import { activeInput } from "@src/stores/active-input-store.svelte";

/** Element whose next focus must not open the picker (see `closePicker`). */
let suppressedElement: HTMLElement | null = null;

/**
 * Suppress the next focus-triggered open for `node`.
 * The picker calls this before restoring focus to a field on Escape/insert.
 */
export function suppressTokenPickerOnFocus(node: HTMLElement | null): void {
  suppressedElement = node;
}

export interface TokenTargetOptions {
  collection?: string;
  label?: string;
  name: string;
  /** Focus opens the picker. Set `false` when the field has a dedicated trigger. */
  openOnFocus?: boolean;
  onInsert?: (token: string) => void;
}

export function attachTokenTarget(
  options: TokenTargetOptions | (() => TokenTargetOptions),
): Attachment<HTMLElement> {
  return (node: HTMLElement) => {
    function onFocus() {
      const resolved = typeof options === "function" ? options() : options;
      // A plain focus is not a request for the picker: fields that own a `{}`
      // button opt out so clicking into SEO Title/Description never pops a modal.
      if (resolved.openOnFocus === false) return;
      // Escape/insert hands focus back to the field — that programmatic re-focus
      // must not immediately re-open the picker it just closed.
      if (suppressedElement === node) {
        suppressedElement = null;
        return;
      }

      activeInput.set({
        element: node as unknown as HTMLInputElement | HTMLTextAreaElement,
        field: {
          name: resolved.name,
          label: resolved.label || resolved.name,
          collection: resolved.collection,
        },
        onInsert: resolved.onInsert,
      });
    }

    // Escape/insert may hand focus back to an element that already had it, which
    // fires no `focus` event — drop the stale suppression on blur instead of
    // swallowing the next real click into the field.
    function onBlur() {
      if (suppressedElement === node) suppressedElement = null;
    }

    node.addEventListener("focus", onFocus);
    node.addEventListener("blur", onBlur);

    return () => {
      node.removeEventListener("focus", onFocus);
      node.removeEventListener("blur", onBlur);
      if (activeInput.current?.element === node) {
        activeInput.clear();
      }
    };
  };
}
