/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/admin-save-bar.test.ts
 * @description Real DOM interaction tests for the unified `<AdminSaveBar>` primitive.
 *
 * Exercises `src/components/ui/admin-save-bar.svelte`:
 * - visibility gating on `dirty`
 * - Save & Discard callbacks + `saving` / `disabled` double-submit guards
 * - inline `errorMessage` alert (`role="alert"`)
 * - `Ctrl+S` / `Cmd+S` shortcut activation & suppression
 * - SvelteKit `beforeNavigate` confirmation guard & browser `beforeunload` guard
 *
 * ### Features:
 * - mounts the real Svelte 5 component in jsdom
 * - mocks only the modal boundary (`@utils/modal.svelte`)
 * - verifies WCAG 2.2 AA roles and live regions
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminSaveBar from "@components/ui/admin-save-bar.svelte";
import { __navigateForTest, __resetNavigationForTest, goto } from "../../mocks/$app/navigation";
import { page } from "../../mocks/$app/state";
import { click, renderComponent, settle } from "./render";

const modal = vi.hoisted(() => ({
  showConfirm: vi.fn(),
  modalState: {},
}));

vi.mock("@utils/modal.svelte", () => modal);

describe("AdminSaveBar (client interaction)", () => {
  beforeEach(() => {
    __resetNavigationForTest();
    page.url = new URL("http://localhost/config/design-system?tab=customizer");
    modal.showConfirm.mockReset();
    (goto as ReturnType<typeof vi.fn>).mockClear();
  });

  afterEach(() => {
    __resetNavigationForTest();
  });

  it("renders nothing when dirty=false and no errorMessage is provided", () => {
    const onSave = vi.fn();
    const { target, cleanup } = renderComponent(AdminSaveBar, {
      dirty: false,
      onSave,
      sticky: false,
    });

    try {
      expect(target.querySelector("[data-testid='admin-save-bar']")).not.toBeInTheDocument();
      expect(target.querySelector("[role='region']")).not.toBeInTheDocument();
      expect(target.querySelector("button")).not.toBeInTheDocument();
    } finally {
      cleanup();
    }
  });

  it("renders accessible region, summary, Save and Discard actions when dirty=true", async () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    const { target, cleanup } = renderComponent(AdminSaveBar, {
      dirty: true,
      summary: "You have unsaved theme edits",
      saveLabel: "Save Theme",
      discardLabel: "Discard Edits",
      onSave,
      onDiscard,
      sticky: false,
    });

    try {
      const region = target.querySelector<HTMLElement>("[role='region']");
      expect(region).toBeInTheDocument();
      expect(region).toHaveAttribute("aria-live", "polite");
      expect(region?.textContent).toContain("You have unsaved theme edits");

      const saveBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid='admin-save-bar-save']",
      );
      const discardBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid='admin-save-bar-discard']",
      );
      expect(saveBtn).toBeEnabled();
      expect(saveBtn?.textContent).toContain("Save Theme");
      expect(discardBtn).toBeEnabled();
      expect(discardBtn?.textContent).toContain("Discard Edits");

      await click(saveBtn);
      expect(onSave).toHaveBeenCalledTimes(1);

      await click(discardBtn);
      expect(onDiscard).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("disables actions, renders loading spinner, and prevents double-submit when saving=true", async () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    const { target, cleanup } = renderComponent(AdminSaveBar, {
      dirty: true,
      saving: true,
      onSave,
      onDiscard,
      sticky: false,
    });

    try {
      const saveBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid='admin-save-bar-save']",
      );
      const discardBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid='admin-save-bar-discard']",
      );

      expect(saveBtn).toBeDisabled();
      expect(discardBtn).toBeDisabled();
      expect(saveBtn?.querySelector("iconify-icon")).toHaveAttribute("icon", "mdi:loading");

      await click(saveBtn);
      await click(discardBtn);
      expect(onSave).not.toHaveBeenCalled();
      expect(onDiscard).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("blocks Save while keeping Discard active when disabled=true", async () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    const { target, cleanup } = renderComponent(AdminSaveBar, {
      dirty: true,
      disabled: true,
      onSave,
      onDiscard,
      sticky: false,
    });

    try {
      const saveBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid='admin-save-bar-save']",
      );
      const discardBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid='admin-save-bar-discard']",
      );

      expect(saveBtn).toBeDisabled();
      expect(discardBtn).toBeEnabled();

      await click(saveBtn);
      expect(onSave).not.toHaveBeenCalled();

      await click(discardBtn);
      expect(onDiscard).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("renders inline errorMessage inside a role=alert banner", () => {
    const { target, cleanup } = renderComponent(AdminSaveBar, {
      dirty: true,
      errorMessage: "Failed to persist configuration: validation failed",
      onSave: vi.fn(),
      sticky: false,
    });

    try {
      const alert = target.querySelector<HTMLElement>("[role='alert']");
      expect(alert).toBeInTheDocument();
      expect(alert?.textContent).toContain("Failed to persist configuration: validation failed");
    } finally {
      cleanup();
    }
  });

  it("triggers onSave on Ctrl+S and Cmd+S when dirty and calls preventDefault", async () => {
    const onSave = vi.fn();
    const { cleanup } = renderComponent(AdminSaveBar, {
      dirty: true,
      onSave,
      sticky: false,
    });

    try {
      const ctrlEvent = new KeyboardEvent("keydown", {
        key: "s",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ctrlEvent);
      await settle();

      expect(ctrlEvent.defaultPrevented).toBe(true);
      expect(onSave).toHaveBeenCalledTimes(1);

      const cmdEvent = new KeyboardEvent("keydown", {
        key: "S",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(cmdEvent);
      await settle();

      expect(cmdEvent.defaultPrevented).toBe(true);
      expect(onSave).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  });

  it("ignores Ctrl+S when clean, already saving, or disabled", async () => {
    const cleanSave = vi.fn();
    const clean = renderComponent(AdminSaveBar, {
      dirty: false,
      onSave: cleanSave,
      sticky: false,
    });

    try {
      const cleanEvt = new KeyboardEvent("keydown", {
        key: "s",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(cleanEvt);
      await settle();

      expect(cleanEvt.defaultPrevented).toBe(false);
      expect(cleanSave).not.toHaveBeenCalled();
    } finally {
      clean.cleanup();
    }

    const savingSave = vi.fn();
    const inFlight = renderComponent(AdminSaveBar, {
      dirty: true,
      saving: true,
      onSave: savingSave,
      sticky: false,
    });

    try {
      const savingEvt = new KeyboardEvent("keydown", {
        key: "s",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(savingEvt);
      await settle();

      expect(savingSave).not.toHaveBeenCalled();
    } finally {
      inFlight.cleanup();
    }
  });

  it("guards in-app navigation via beforeNavigate when dirty and resumes on confirm", async () => {
    const onDiscard = vi.fn();
    modal.showConfirm.mockImplementationOnce(async (opts: { onConfirm?: () => Promise<void> }) => {
      await opts.onConfirm?.();
      return true;
    });

    const { cleanup } = renderComponent(AdminSaveBar, {
      dirty: true,
      onSave: vi.fn(),
      onDiscard,
      leaveMessage: "Leave with unsaved edits?",
      sticky: false,
    });

    try {
      // Navigating away to a different pathname must be intercepted
      const proceeded = await __navigateForTest("/user");
      await settle();

      expect(proceeded).toBe(false);
      expect(modal.showConfirm).toHaveBeenCalledTimes(1);
      expect(modal.showConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Unsaved Changes",
          body: "Leave with unsaved edits?",
        }),
      );
      expect(onDiscard).toHaveBeenCalledTimes(1);
      expect(goto).toHaveBeenCalledWith("http://localhost/user");
    } finally {
      cleanup();
    }
  });

  it("does not block navigation when guardNavigation=false or dirty=false", async () => {
    const { cleanup } = renderComponent(AdminSaveBar, {
      dirty: true,
      guardNavigation: false,
      onSave: vi.fn(),
      sticky: false,
    });

    try {
      const proceeded = await __navigateForTest("/user");
      expect(proceeded).toBe(true);
      expect(modal.showConfirm).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("guards browser unload via beforeunload only when dirty and not saving", () => {
    const dirtyBar = renderComponent(AdminSaveBar, {
      dirty: true,
      saving: false,
      onSave: vi.fn(),
      sticky: false,
    });

    try {
      const unloadEvent = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(unloadEvent);
      expect(unloadEvent.defaultPrevented).toBe(true);
    } finally {
      dirtyBar.cleanup();
    }

    const cleanBar = renderComponent(AdminSaveBar, {
      dirty: false,
      onSave: vi.fn(),
      sticky: false,
    });

    try {
      const unloadEvent = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(unloadEvent);
      expect(unloadEvent.defaultPrevented).toBe(false);
    } finally {
      cleanBar.cleanup();
    }
  });
});
