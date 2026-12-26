/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/rich-text-image-document.test.ts
 * @description Real DOM regression test for the rich-text editor crash on documents
 * that carry images (gallery figure, imported WordPress markup).
 *
 * Symptom (retest 2026-12-26): opening an imported WordPress entry or a page whose
 * Body contains an image threw `effect_update_depth_exceeded` during hydration and
 * the editor route answered 500. The TipTap editor was held in a deep `$state`
 * proxy; the sync `$effect` tracked reads through `editor.getHTML()` and re-ran
 * forever whenever TipTap re-serialised the stored HTML differently.
 *
 * ### Features:
 * - mounts `RichTextInput` with a TipTap gallery figure and a WordPress figure
 * - asserts the editor DOM renders the image without an uncaught error
 * - asserts the mount itself is not treated as a user edit (dirty gate stays off)
 */

import { afterEach, describe, expect, it } from "vitest";
import RichTextInput from "@src/widgets/core/rich-text/input.svelte";
import { collections } from "@src/stores/collection-store.svelte";
import { renderComponent, settle } from "./render";

const field = {
  label: "Body",
  db_fieldName: "body",
  translated: false,
  required: false,
  aiEnabled: false,
  widget: { Name: "RichText" },
  collection: "pages",
} as unknown as Record<string, unknown>;

const IMAGE_DOCUMENTS: Array<{ name: string; content: string }> = [
  {
    name: "gallery figure (image-figure + inline style)",
    content:
      '<p>Hello</p><figure class="image-figure" style="text-align: center; float: unset; max-width: 100%; height: auto; margin: 1em auto; position: relative; display: inline-block;"><img src="/files/a.png" alt="a"><figcaption>Caption</figcaption></figure>',
  },
  {
    name: "imported WordPress figure (wp-block-image)",
    content:
      '<figure class="wp-block-image"><a href="https://example.com"><img src="/files/a.png" alt="a" class="wp-image-1"/></a><figcaption>Caption</figcaption></figure><p>Imported text</p>',
  },
];

/** Collect uncaught errors raised while the component settles. */
function trackUncaughtErrors(): { errors: string[]; stop: () => void } {
  const errors: string[] = [];
  const onError = (event: ErrorEvent) => {
    errors.push(event.message || String(event.error ?? "unknown error"));
  };
  window.addEventListener("error", onError);
  return {
    errors,
    stop: () => window.removeEventListener("error", onError),
  };
}

/** Wait one macrotask + flush so any re-scheduled effect loop would surface. */
async function settleWithDelay(ms = 150): Promise<void> {
  await settle();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await settle();
}

/**
 * Wait until `selector` appears under `root` (bounded). The editor is created
 * after an async `import('./tiptap')` in `onMount`, so under a loaded parallel
 * suite a fixed sleep is a race: the module can take longer than the sleep.
 */
async function waitForSelector(
  root: HTMLElement,
  selector: string,
  timeoutMs = 3000,
): Promise<Element | null> {
  const deadline = Date.now() + timeoutMs;
  let found: Element | null = root.querySelector(selector);
  while (!found && Date.now() < deadline) {
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 25));
    found = root.querySelector(selector);
  }
  return found;
}

describe("RichTextInput mounts image-bearing documents without a reactive loop", () => {
  afterEach(() => {
    collections.resetChanges();
  });

  for (const document of IMAGE_DOCUMENTS) {
    it(`renders ${document.name} and settles`, async () => {
      const tracker = trackUncaughtErrors();
      const value = { title: "", content: document.content };
      const { target, cleanup } = renderComponent(RichTextInput, { field, value } as never);
      try {
        await settleWithDelay();

        expect(tracker.errors).toEqual([]);
        // The TipTap document actually mounted and kept the image node.
        const editorRoot = await waitForSelector(target, ".ProseMirror");
        expect(editorRoot).not.toBeNull();
        expect(editorRoot?.querySelector("img")).not.toBeNull();
        // Mounting is not an edit — the form must not report unsaved changes.
        expect(collections.interacted).toBe(false);
      } finally {
        cleanup();
        tracker.stop();
      }
    });
  }
});
