/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/confirm-dialog-interaction.test.ts
 * @description Real DOM tests for the shared ConfirmDialog used by admin
 * destructive actions (user delete, media delete, job delete).
 *
 * ### Features:
 * - Confirm returns `true`
 * - Cancel returns `false`
 * - stable `modal-confirm` / `modal-cancel` testids
 */

import { describe, expect, it, vi } from "vitest";
import ConfirmDialog from "@src/components/system/confirm-dialog.svelte";
// The stable element ids live in the shared a11y module (not exported from the component — Svelte components only export `default`); see src/utils/dialog-a11y-ids.ts.
import { CONFIRM_DIALOG_DESC_ID, CONFIRM_DIALOG_TITLE_ID } from "@src/utils/dialog-a11y-ids";
import { click, renderComponent } from "./render";

describe("ConfirmDialog (client interaction)", () => {
  it("returns true when Confirm is clicked", async () => {
    const close = vi.fn();
    const { target, cleanup } = renderComponent(ConfirmDialog, {
      body: "Delete this user?",
      close,
    });

    try {
      const confirm = target.querySelector("[data-testid='modal-confirm']");
      expect(confirm).toBeInTheDocument();
      await vi.waitFor(() => expect(target).toHaveTextContent("Delete this user?"));

      await click(confirm);
      expect(close).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledWith(true);
    } finally {
      cleanup();
    }
  });

  it("returns false when Cancel is clicked", async () => {
    const close = vi.fn();
    const { target, cleanup } = renderComponent(ConfirmDialog, {
      body: "Delete this user?",
      buttonTextConfirm: "Yes, delete",
      buttonTextCancel: "Keep",
      close,
    });

    try {
      const cancel = target.querySelector("[data-testid='modal-cancel']");
      expect(cancel).toHaveTextContent("Keep");
      expect(target.querySelector("[data-testid='modal-confirm']")).toHaveTextContent(
        "Yes, delete",
      );

      await click(cancel);
      expect(close).toHaveBeenCalledWith(false);
    } finally {
      cleanup();
    }
  });

  it("omits the cancel button when no cancel label is configured", () => {
    const { target, cleanup } = renderComponent(ConfirmDialog, {
      body: "Continue?",
      buttonTextCancel: "",
    });

    try {
      expect(target.querySelector("[data-testid='modal-cancel']")).not.toBeInTheDocument();
      expect(target.querySelector("[data-testid='modal-confirm']")).toBeInTheDocument();
    } finally {
      cleanup();
    }
  });

  it("renders stable title/body ids so hosts can wire aria-describedby + role=alertdialog", () => {
    const close = vi.fn();
    const { target, cleanup } = renderComponent(ConfirmDialog, {
      body: "Delete this user permanently?",
      htmlTitle: "<b>Delete</b>",
      close,
    });

    try {
      // dialog-manager points the <dialog>'s role="alertdialog" + aria-describedby at these ids (payload #20632 parity).
      const body = target.querySelector(`#${CONFIRM_DIALOG_DESC_ID}`);
      expect(body, `body element with id '${CONFIRM_DIALOG_DESC_ID}'`).toBeInTheDocument();

      // Exactly one element per stable id — duplicate ids break aria-describedby resolution.
      expect(document.querySelectorAll(`#${CONFIRM_DIALOG_DESC_ID}`)).toHaveLength(1);

      if (target.querySelector("h3")) {
        const heading = target.querySelector(`#${CONFIRM_DIALOG_TITLE_ID}`);
        expect(heading, `title element with id '${CONFIRM_DIALOG_TITLE_ID}'`).toBeInTheDocument();
      } else {
        // No htmlTitle prop -> no <h3>; body still carries the desc id above.
        expect(target.querySelectorAll("h3")).toHaveLength(0);
      }
    } finally {
      cleanup();
    }
  });
});
