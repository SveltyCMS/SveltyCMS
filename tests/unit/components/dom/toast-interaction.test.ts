/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/toast-interaction.test.ts
 * @description Real DOM interaction tests for the Toast notification component.
 *
 * Features:
 * - `warning` variant applies dark-ink contrast classes (`text-surface-950`)
 * - `duration: Infinity` stays rendered when `reverseIndex >= 3` with no `.toast-progress`
 * - Finite non-persistent toasts hide when `reverseIndex >= 3` and show `.toast-progress` when visible
 * - ARIA role contract: `role="alert"` for `error`/`warning`, `role="status"` for `success`/`info`/`loading`
 */

import { describe, expect, it, vi } from "vitest";
import ToastComponent from "@src/components/ui/toast.svelte";
import type { Toast, ToastType } from "@src/stores/toast.svelte";
import { renderComponent } from "./render";

function makeToast(overrides: Partial<Toast> = {}): Toast {
  return {
    id: "toast-1",
    type: "info",
    message: "Notification body",
    duration: 4000,
    remainingTime: 4000,
    createdAt: Date.now(),
    persistent: false,
    ...overrides,
  };
}

describe("Toast (client interaction)", () => {
  it("applies dark-ink classes (text-surface-950) on warning toasts and their controls", () => {
    const { target, cleanup } = renderComponent(ToastComponent, {
      toast: makeToast({
        type: "warning",
        message: "Heads up",
        action: { label: "Review", onClick: vi.fn() },
        secondaryAction: { label: "Later", onClick: vi.fn() },
      }),
      index: 0,
      count: 1,
      onClose: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
    });

    try {
      const alert = target.querySelector<HTMLElement>('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.className).toContain("text-surface-950");

      const closeBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss notification"]',
      );
      expect(closeBtn?.className).toContain("text-surface-950");

      const buttons = Array.from(target.querySelectorAll<HTMLButtonElement>("button"));
      const reviewBtn = buttons.find((b) => b.textContent?.trim() === "Review");
      const laterBtn = buttons.find((b) => b.textContent?.trim() === "Later");
      expect(reviewBtn?.className).toContain("bg-black/85");
      expect(reviewBtn?.className).toContain("text-white");
      expect(laterBtn?.className).toContain("text-surface-950");
      expect(laterBtn?.className).toContain("bg-white/85");
    } finally {
      cleanup();
    }
  });

  it("keeps duration: Infinity toasts rendered at reverseIndex >= 3 without .toast-progress", () => {
    const { target, cleanup } = renderComponent(ToastComponent, {
      toast: makeToast({
        type: "error",
        message: "Persistent outage",
        duration: Infinity,
        remainingTime: Infinity,
      }),
      // reverseIndex = count - 1 - index = 5 - 1 - 0 = 4 (>= 3)
      index: 0,
      count: 5,
      onClose: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
    });

    try {
      const alert = target.querySelector<HTMLElement>('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert).toHaveTextContent("Persistent outage");
      expect(target.querySelector(".toast-progress")).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("hides finite non-persistent toasts at reverseIndex >= 3 and renders .toast-progress when visible", () => {
    const hidden = renderComponent(ToastComponent, {
      toast: makeToast({ duration: 4000, persistent: false }),
      index: 0,
      count: 5,
      onClose: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
    });

    try {
      expect(hidden.target.querySelector('[role="status"]')).toBeNull();
    } finally {
      hidden.cleanup();
    }

    const visible = renderComponent(ToastComponent, {
      toast: makeToast({ duration: 4000, remainingTime: 2500 }),
      index: 2,
      count: 3,
      onClose: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
    });

    try {
      expect(visible.target.querySelector('[role="status"]')).not.toBeNull();
      expect(visible.target.querySelector(".toast-progress")).not.toBeNull();
    } finally {
      visible.cleanup();
    }
  });

  it.each<[ToastType, "alert" | "status"]>([
    ["error", "alert"],
    ["warning", "alert"],
    ["success", "status"],
    ["info", "status"],
    ["loading", "status"],
  ])("uses role=%s for type=%s", (type, expectedRole) => {
    const { target, cleanup } = renderComponent(ToastComponent, {
      toast: makeToast({ type, message: `${type} message` }),
      index: 0,
      count: 1,
      onClose: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
    });

    try {
      const node = target.querySelector(`[role="${expectedRole}"]`);
      expect(node).not.toBeNull();
      expect(node).toHaveAttribute("aria-atomic", "true");
    } finally {
      cleanup();
    }
  });
});
