/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/media-details-caption-focus.test.ts
 * @description Regression pin for the inline caption editor (retest m8 parity).
 *
 * Clicking "Add caption…" only toggled `isEditingCaption`, so focus stayed on
 * <body> and the author had to click the field a second time to type. The fix
 * mirrors the alt-text editor: wait one tick for the input to mount, then focus
 * (and select an existing value so typing replaces it).
 *
 * ### Features:
 * - clicking the caption control focuses the input
 * - existing caption text is selected so typing replaces it
 */

import { describe, expect, it } from "vitest";
import MediaDetailsModal from "@src/components/media/media-details-modal.svelte";
import { click, renderComponent, settle } from "./render";

function imageFile(caption = "") {
  return {
    _id: "media-1",
    filename: "photo.jpg",
    type: "image",
    mimeType: "image/jpeg",
    url: "/files/photo.jpg",
    size: 1024,
    metadata: { caption },
  };
}

describe("MediaDetailsModal — caption focus", () => {
  it("moves focus into the caption input and selects the existing value", async () => {
    const rendered = renderComponent(MediaDetailsModal, { file: imageFile("Sunset over the bay") });
    try {
      const editButton = rendered.target.querySelector<HTMLButtonElement>(
        "button[aria-label='Edit caption']",
      );
      expect(editButton).not.toBeNull();
      expect(document.activeElement).toBe(document.body);

      await click(editButton);
      await settle();

      const input = rendered.target.querySelector<HTMLInputElement>("input[aria-label='Caption']");
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input?.value).toBe("Sunset over the bay");
      expect(input?.selectionStart).toBe(0);
      expect(input?.selectionEnd).toBe("Sunset over the bay".length);
    } finally {
      rendered.cleanup();
    }
  });

  it("focuses an empty caption input without throwing when there is no existing text", async () => {
    const rendered = renderComponent(MediaDetailsModal, { file: imageFile() });
    try {
      await click(
        rendered.target.querySelector<HTMLButtonElement>("button[aria-label='Edit caption']"),
      );
      await settle();

      const input = rendered.target.querySelector<HTMLInputElement>("input[aria-label='Caption']");
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input?.value).toBe("");
    } finally {
      rendered.cleanup();
    }
  });
});
