/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/media-details-inline-focus.test.ts
 * @description Regression pins for the inline alt-text and caption editors (retest m8).
 *
 * Clicking "Add alt text…" / "Add caption…" previously only toggled state, so focus
 * stayed on <body> and a keyboard user had no way into the field without tabbing
 * through the dialog. The fix waits one tick for the input to mount, then focuses
 * (and selects an existing value so typing replaces it).
 *
 * Features:
 * - alt-text: clicking the control focuses the input and selects the existing value
 * - alt-text: empty alt text focuses the input without throwing
 * - caption: clicking the control focuses the input and selects the existing value
 * - caption: empty caption focuses the input without throwing
 */

import { describe, expect, it } from "vitest";
import MediaDetailsModal from "@src/components/media/media-details-modal.svelte";
import { click, renderComponent, settle } from "./render";

function imageFile(metadata: { alt?: string; caption?: string } = {}) {
  return {
    _id: "media-1",
    filename: "photo.jpg",
    type: "image",
    mimeType: "image/jpeg",
    url: "/files/photo.jpg",
    size: 1024,
    metadata,
  };
}

describe("MediaDetailsModal — inline focus", () => {
  it("moves focus into the alt input and selects the existing value", async () => {
    const rendered = renderComponent(MediaDetailsModal, {
      file: imageFile({ alt: "A portrait of the author" }),
    });
    try {
      const editButton = rendered.target.querySelector<HTMLButtonElement>(
        "button[aria-label='Edit alt text']",
      );
      expect(editButton).not.toBeNull();
      expect(document.activeElement).toBe(document.body);

      await click(editButton);
      await settle();

      const input = rendered.target.querySelector<HTMLInputElement>("input[aria-label='Alt text']");
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input?.value).toBe("A portrait of the author");
      expect(input?.selectionStart).toBe(0);
      expect(input?.selectionEnd).toBe("A portrait of the author".length);
    } finally {
      rendered.cleanup();
    }
  });

  it("focuses an empty alt input without throwing when there is no existing text", async () => {
    const rendered = renderComponent(MediaDetailsModal, { file: imageFile() });
    try {
      await click(
        rendered.target.querySelector<HTMLButtonElement>("button[aria-label='Edit alt text']"),
      );
      await settle();

      const input = rendered.target.querySelector<HTMLInputElement>("input[aria-label='Alt text']");
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input?.value).toBe("");
    } finally {
      rendered.cleanup();
    }
  });

  it("moves focus into the caption input and selects the existing value", async () => {
    const rendered = renderComponent(MediaDetailsModal, {
      file: imageFile({ caption: "Sunset over the bay" }),
    });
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
