/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/focal-quick-modal-interaction.test.ts
 * @description Real DOM tests verifying FocalQuickModal hotkey registration and teardown.
 *
 * Features:
 * - `Mod+S` invokes `onSave` while mounted and shown
 * - `Escape` invokes `onClose` while mounted and shown
 * - Unmounting while shown unregisters both hotkeys so subsequent keypresses stop firing
 */

import { describe, expect, it, vi } from "vitest";
import type { MediaImage } from "@utils/media/media-models";

vi.mock("$app/state", () => ({
  page: {
    url: new URL("http://localhost/mediagallery"),
    data: { pluginStates: {} },
  },
}));

import FocalQuickModal from "@src/routes/(app)/mediagallery/focal-quick-modal.svelte";
import { renderComponent, settle } from "./render";

const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.userAgent || navigator.platform || "");

function dispatchModS(): void {
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: !isMac,
      metaKey: isMac,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function dispatchEscape(): void {
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
}

const SAMPLE_MEDIA = {
  _id: "media-1",
  filename: "hero.jpg",
  url: "/files/hero.jpg",
  metadata: { focalPoint: { x: 25, y: 75 } },
} as unknown as MediaImage;

describe("FocalQuickModal hotkeys", () => {
  it("fires onSave on Mod+S and onClose on Escape while mounted", async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    const saveInstance = renderComponent(FocalQuickModal, {
      media: SAMPLE_MEDIA,
      show: true,
      onSave,
      onClose,
    });
    await settle();

    try {
      dispatchModS();
      await settle();
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledWith({ x: 25, y: 75 });
    } finally {
      saveInstance.cleanup();
    }

    const closeInstance = renderComponent(FocalQuickModal, {
      media: SAMPLE_MEDIA,
      show: true,
      onSave: vi.fn(),
      onClose,
    });
    await settle();

    try {
      dispatchEscape();
      await settle();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      closeInstance.cleanup();
    }
  });

  it("unregisters Mod+S and Escape hotkeys on unmount so handlers stop firing", async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    const { cleanup } = renderComponent(FocalQuickModal, {
      media: SAMPLE_MEDIA,
      show: true,
      onSave,
      onClose,
    });
    await settle();

    // Unmount while `show` is still true — only hotkey teardown prevents firing.
    cleanup();
    await settle();

    dispatchModS();
    dispatchEscape();
    await settle();

    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
