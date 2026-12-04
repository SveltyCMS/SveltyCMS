/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/access-management-save-bar.test.ts
 * @description Real DOM tests for `<AdminSaveBar>` integration on `/config/access-management`.
 *
 * Mounts the real Access Management page and verifies the unified save-bar UX:
 * - save bar hidden when clean while footer Save/Reset stay mounted & disabled
 * - toggling a permission reveals the accessible save bar region with count
 * - discard on the save bar restores the last-saved snapshot and hides the bar
 * - `Ctrl+S` / `Cmd+S` persists changes via `/api/user/update-roles`
 * - API error and network failure render inline `role="alert"` banner inside the bar
 * - browser `beforeunload` guard activates only while dirty
 * - open edit modal guard cancels navigation without triggering leave confirm
 *
 * ### Features:
 * - mounts the real Svelte 5 Access Management page + `<AdminSaveBar>` in jsdom
 * - mocks only HTTP, modal, and toast boundaries
 * - verifies WCAG 2.2 AA `role="region"`, `aria-live="polite"`, and `role="alert"`
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AccessManagementPage from "@src/routes/(app)/config/access-management/+page.svelte";
import { modalState } from "@utils/modal.svelte";
import { __navigateForTest, __resetNavigationForTest, goto } from "../../mocks/$app/navigation";
import { page } from "../../mocks/$app/state";
import { click, renderComponent, settle } from "./render";

const h = vi.hoisted(() => ({
  fetchApi: vi.fn(),
  confirm: vi.fn(),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@utils/http-client", () => ({ fetchApi: h.fetchApi }));

vi.mock("@utils/modal.svelte", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/modal.svelte")>();
  return {
    ...actual,
    showConfirm: h.confirm,
  };
});

vi.mock("@src/stores/toast.svelte.ts", () => ({ toast: h.toast }));

const PERMISSIONS = [
  {
    _id: "content:read",
    name: "Read Content",
    action: "read",
    type: "collection",
  },
  {
    _id: "content:write",
    name: "Write Content",
    action: "write",
    type: "collection",
  },
];

const ROLES = [
  {
    _id: "editor-role",
    name: "Editor",
    description: "Can edit content",
    permissions: ["content:read"],
    isAdmin: false,
  },
  {
    _id: "admin-role",
    name: "Administrator",
    description: "Full system access",
    permissions: ["content:read", "content:write"],
    isAdmin: true,
  },
];

function permissionCheckbox(
  target: HTMLElement,
  role: string,
  permission: string,
): HTMLInputElement {
  const input = target.querySelector<HTMLInputElement>(
    `input[type='checkbox'][aria-label='Toggle ${role} for ${permission}']`,
  );
  if (!input) throw new Error(`checkbox ${role}/${permission} not rendered`);
  return input;
}

async function mountPage() {
  const rendered = renderComponent(AccessManagementPage);
  await settle();
  await vi.waitFor(() =>
    expect(permissionCheckbox(rendered.target, "Editor", "Read Content")).toBeInTheDocument(),
  );
  return rendered;
}

describe("Access Management — AdminSaveBar integration (client interaction)", () => {
  beforeEach(() => {
    __resetNavigationForTest();
    vi.mocked(goto).mockClear();
    page.url = new URL("http://localhost/config/access-management");
    page.data = {
      roles: structuredClone(ROLES),
      permissions: structuredClone(PERMISSIONS),
    };
    modalState.clear();
    h.fetchApi.mockReset();
    h.fetchApi.mockResolvedValue({ success: true });
    h.confirm.mockReset();
    h.confirm.mockResolvedValue(false);
    for (const fn of Object.values(h.toast)) fn.mockReset();
  });

  afterEach(() => {
    modalState.clear();
    __resetNavigationForTest();
  });

  it("hides the save bar when clean and reveals it with discard/reset semantics when dirty", async () => {
    const { target, cleanup } = await mountPage();
    try {
      expect(target.querySelector("[data-testid='access-mgmt-save-bar']")).not.toBeInTheDocument();
      expect(target.querySelector("[data-testid='access-mgmt-save']")).toBeDisabled();
      expect(target.querySelector("[data-testid='access-mgmt-reset']")).toBeDisabled();

      const writeBox = permissionCheckbox(target, "Editor", "Write Content");
      expect(writeBox.checked).toBe(false);

      await click(writeBox);
      await settle();

      const bar = target.querySelector<HTMLElement>("[data-testid='access-mgmt-save-bar']");
      expect(bar).toBeInTheDocument();
      expect(bar).toHaveAttribute("role", "region");
      expect(bar).toHaveAttribute("aria-live", "polite");

      const barSave = target.querySelector<HTMLButtonElement>(
        "[data-testid='access-mgmt-save-bar-save']",
      );
      const barDiscard = target.querySelector<HTMLButtonElement>(
        "[data-testid='access-mgmt-save-bar-discard']",
      );
      expect(barSave).toBeEnabled();
      expect(barSave?.textContent).toContain("1");
      expect(barDiscard).toBeEnabled();

      // Clicking Discard restores the baseline and hides the bar
      await click(barDiscard);
      await settle();

      expect(permissionCheckbox(target, "Editor", "Write Content").checked).toBe(false);
      expect(target.querySelector("[data-testid='access-mgmt-save-bar']")).not.toBeInTheDocument();
      expect(target.querySelector("[data-testid='access-mgmt-save']")).toBeDisabled();
    } finally {
      cleanup();
    }
  });

  it("saves via Ctrl+S / Cmd+S when dirty and ignores the shortcut when clean", async () => {
    const { target, cleanup } = await mountPage();
    try {
      // Clean state: shortcut must not fire save or prevent default
      const cleanEvent = new KeyboardEvent("keydown", {
        key: "s",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(cleanEvent);
      await settle();
      expect(cleanEvent.defaultPrevented).toBe(false);
      expect(h.fetchApi).not.toHaveBeenCalled();

      // Dirty via Ctrl+S
      await click(permissionCheckbox(target, "Editor", "Write Content"));
      await settle();

      const ctrlSave = new KeyboardEvent("keydown", {
        key: "s",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ctrlSave);
      await vi.waitFor(() => expect(h.fetchApi).toHaveBeenCalledTimes(1));

      expect(ctrlSave.defaultPrevented).toBe(true);
      expect(h.fetchApi).toHaveBeenCalledWith(
        "/api/user/update-roles",
        expect.objectContaining({ method: "POST" }),
      );
      await vi.waitFor(() =>
        expect(
          target.querySelector("[data-testid='access-mgmt-save-bar']"),
        ).not.toBeInTheDocument(),
      );

      // Dirty again and save via Cmd+S (Meta)
      await click(permissionCheckbox(target, "Editor", "Read Content"));
      await settle();

      const cmdSave = new KeyboardEvent("keydown", {
        key: "S",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(cmdSave);
      await vi.waitFor(() => expect(h.fetchApi).toHaveBeenCalledTimes(2));
      expect(cmdSave.defaultPrevented).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("renders an inline role=alert error banner when saving fails and clears it on retry", async () => {
    const { target, cleanup } = await mountPage();
    try {
      h.fetchApi.mockResolvedValueOnce({
        success: false,
        message: "At least one administrator role is required",
      });

      await click(permissionCheckbox(target, "Editor", "Write Content"));
      await settle();

      await click(target.querySelector("[data-testid='access-mgmt-save-bar-save']"));
      await vi.waitFor(() => {
        const alert = target.querySelector<HTMLElement>(
          "[data-testid='access-mgmt-save-bar-error']",
        );
        expect(alert).toBeInTheDocument();
        expect(alert).toHaveAttribute("role", "alert");
        expect(alert?.textContent).toContain("At least one administrator role is required");
      });

      // Draft remains dirty and Save re-enables once saving completes so the user can retry
      await vi.waitFor(() =>
        expect(target.querySelector("[data-testid='access-mgmt-save-bar-save']")).toBeEnabled(),
      );

      // Network failure also renders inline alert
      h.fetchApi.mockRejectedValueOnce(new Error("offline"));
      await click(target.querySelector("[data-testid='access-mgmt-save-bar-save']"));
      await vi.waitFor(() => {
        const alert = target.querySelector<HTMLElement>(
          "[data-testid='access-mgmt-save-bar-error']",
        );
        expect(alert?.textContent).toContain("Network error occurred");
      });
      await vi.waitFor(() =>
        expect(target.querySelector("[data-testid='access-mgmt-save-bar-save']")).toBeEnabled(),
      );

      // Successful retry clears the alert and hides the save bar
      h.fetchApi.mockResolvedValueOnce({ success: true });
      await click(target.querySelector("[data-testid='access-mgmt-save-bar-save']"));
      await vi.waitFor(() =>
        expect(
          target.querySelector("[data-testid='access-mgmt-save-bar']"),
        ).not.toBeInTheDocument(),
      );
      expect(target.querySelector("[role='alert']")).not.toBeInTheDocument();
    } finally {
      cleanup();
    }
  });

  it("guards browser beforeunload only while dirty and preserves modal-open navigation guard", async () => {
    const { target, cleanup } = await mountPage();
    try {
      const cleanUnload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(cleanUnload);
      expect(cleanUnload.defaultPrevented).toBe(false);

      await click(permissionCheckbox(target, "Editor", "Write Content"));
      await settle();

      const dirtyUnload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(dirtyUnload);
      expect(dirtyUnload.defaultPrevented).toBe(true);

      // While an edit modal is open, navigation is blocked with a warning toast instead of showConfirm
      modalState.trigger(AccessManagementPage);
      await settle();
      const proceeded = await __navigateForTest("/dashboard");
      expect(proceeded).toBe(false);
      expect(h.toast.warning).toHaveBeenCalledWith(
        "Please close the edit modal before navigating away.",
      );
      expect(h.confirm).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});
