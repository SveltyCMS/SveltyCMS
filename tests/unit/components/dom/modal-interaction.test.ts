/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/modal-interaction.test.ts
 * @description Real DOM interaction tests for the native `<dialog>` Modal.
 *
 * `useDialog` drives `showModal()` / `close()`, Escape dismissal, backdrop
 * clicks, and focus restoration. jsdom lacks the native methods, so `setup.ts`
 * installs the minimal polyfill; the component's own logic is exercised for real.
 *
 * ### Features:
 * - `open` opens the native dialog and fires `onopen`
 * - close button sets closed state and fires `onclose`
 * - Escape and backdrop clicks dismiss when enabled
 * - `closeOnEsc={false}` / `closeOnOuterClick={false}` keep it open
 * - portal places the dialog under `<body>`
 */

import { describe, expect, it, vi } from "vitest";
import Modal from "@src/components/ui/modal.svelte";
import { click, press, renderComponent, settle } from "./render";

function queryDialog(): HTMLDialogElement {
  const dialog = document.querySelector<HTMLDialogElement>("dialog");
  if (!dialog) throw new Error("dialog not rendered");
  return dialog;
}

describe("Modal (client interaction)", () => {
  it("opens the native dialog and fires onopen", async () => {
    const onopen = vi.fn();
    const { cleanup } = renderComponent(Modal, {
      open: true,
      title: "Confirm action",
      onopen,
    });

    try {
      const dialog = queryDialog();
      expect(dialog.open).toBe(true);
      expect(dialog).toHaveAttribute("role", "dialog");
      expect(dialog).toHaveAttribute("aria-modal", "true");
      expect(dialog).toHaveAccessibleName("Confirm action");
      expect(onopen).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("closes via the header close button", async () => {
    const onclose = vi.fn();
    const { cleanup } = renderComponent(Modal, {
      open: true,
      title: "Closable",
      onclose,
    });

    try {
      const dialog = queryDialog();
      expect(dialog.open).toBe(true);

      await click(dialog.querySelector("button[aria-label='Close modal']"));
      await settle();

      expect(dialog.open).toBe(false);
      expect(onclose).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("closes on Escape by default", async () => {
    const onclose = vi.fn();
    const { cleanup } = renderComponent(Modal, {
      open: true,
      title: "Escape me",
      onclose,
    });

    try {
      const dialog = queryDialog();
      await press(dialog, "Escape");
      await settle();

      expect(dialog.open).toBe(false);
      expect(onclose).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("stays open on Escape when closeOnEsc is false", async () => {
    const onclose = vi.fn();
    const { cleanup } = renderComponent(Modal, {
      open: true,
      title: "Sticky",
      closeOnEsc: false,
      onclose,
    });

    try {
      const dialog = queryDialog();
      await press(dialog, "Escape");
      await settle();

      expect(dialog.open).toBe(true);
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("closes on a backdrop click when enabled", async () => {
    const onclose = vi.fn();
    const { cleanup } = renderComponent(Modal, {
      open: true,
      title: "Backdrop",
      onclose,
    });

    try {
      const dialog = queryDialog();
      await click(dialog);
      await settle();

      expect(dialog.open).toBe(false);
      expect(onclose).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("ref-counts body scroll lock across two stacked modals and restores on unmount", async () => {
    document.body.style.overflow = "auto";

    const outer = renderComponent(Modal, { open: true, title: "Outer modal" });
    const inner = renderComponent(Modal, { open: true, title: "Inner modal" });
    await settle();

    try {
      const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog");
      expect(dialogs).toHaveLength(2);
      expect(document.body.style.overflow).toBe("hidden");

      // Closing the inner modal keeps body scroll locked for the outer modal.
      await press(dialogs[1], "Escape");
      await settle();
      expect(dialogs[1].open).toBe(false);
      expect(dialogs[0].open).toBe(true);
      expect(document.body.style.overflow).toBe("hidden");

      // Closing the outer modal releases the final lock and restores previous overflow.
      await press(dialogs[0], "Escape");
      await settle();
      expect(dialogs[0].open).toBe(false);
      expect(document.body.style.overflow).toBe("auto");

      // Unmounting an open modal also releases its scroll lock.
      const unmounted = renderComponent(Modal, { open: true, title: "Unmount modal" });
      await settle();
      expect(document.body.style.overflow).toBe("hidden");
      unmounted.cleanup();
      await settle();
      expect(document.body.style.overflow).toBe("auto");
    } finally {
      inner.cleanup();
      outer.cleanup();
    }
  });

  it("closes only the inner modal when Escape is pressed on a nested dialog", async () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    const outer = renderComponent(Modal, {
      open: true,
      title: "Outer",
      onclose: outerClose,
    });
    const inner = renderComponent(Modal, {
      open: true,
      title: "Inner",
      onclose: innerClose,
    });
    await settle();

    try {
      const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog");
      expect(dialogs).toHaveLength(2);

      // Append inner dialog inside outer dialog to verify stopPropagation blocks bubbling.
      dialogs[0].appendChild(dialogs[1]);
      await press(dialogs[1], "Escape");
      await settle();

      expect(dialogs[1].open).toBe(false);
      expect(innerClose).toHaveBeenCalledTimes(1);
      expect(dialogs[0].open).toBe(true);
      expect(outerClose).not.toHaveBeenCalled();
    } finally {
      inner.cleanup();
      outer.cleanup();
    }
  });

  it("honors closeOnEsc: false on native cancel events", async () => {
    const onclose = vi.fn();
    const { cleanup } = renderComponent(Modal, {
      open: true,
      title: "Non-cancelable",
      closeOnEsc: false,
      onclose,
    });

    try {
      const dialog = queryDialog();
      const cancelEvent = new Event("cancel", { cancelable: true, bubbles: true });
      dialog.dispatchEvent(cancelEvent);
      await settle();

      expect(cancelEvent.defaultPrevented).toBe(true);
      expect(dialog.open).toBe(true);
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("blocks closing when beforeClose returns false or dirty confirmation is declined", async () => {
    const onclose = vi.fn();
    const beforeClose = vi.fn(() => false);
    const { cleanup } = renderComponent(Modal, {
      open: true,
      title: "Guarded",
      beforeClose,
      onclose,
    });

    try {
      const dialog = queryDialog();
      await press(dialog, "Escape");
      await settle();

      expect(beforeClose).toHaveBeenCalledTimes(1);
      expect(dialog.open).toBe(true);
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }

    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const dirtyClose = vi.fn();
    const dirtyModal = renderComponent(Modal, {
      open: true,
      title: "Dirty Form",
      dirty: true,
      onclose: dirtyClose,
    });

    try {
      const dialog = queryDialog();
      await press(dialog, "Escape");
      await settle();
      expect(dialog.open).toBe(true);
      expect(dirtyClose).not.toHaveBeenCalled();

      await press(dialog, "Escape");
      await settle();
      expect(dialog.open).toBe(false);
      expect(dirtyClose).toHaveBeenCalledTimes(1);
    } finally {
      confirmSpy.mockRestore();
      dirtyModal.cleanup();
    }
  });
});
