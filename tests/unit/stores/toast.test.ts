/**
 * @file tests/unit/stores/toast.test.ts
 * @description Unit tests for the ToastStore.
 */
import { toast } from "@stores/toast.svelte";
import { vi, describe, beforeEach, afterEach, it, expect } from "vitest";

describe("ToastStore", () => {
  beforeEach(() => {
    toast.clear();
    sessionStorage.clear();
    // Enable fake timers before each test if available to guard asynchronous duration tests
    vi.useFakeTimers();
  });

  afterEach(() => {
    toast.clear();
    vi.useRealTimers();
  });

  it("should add a basic toast", () => {
    const id = toast.info("Test Info");
    expect(toast.toasts.length).toBe(1);
    expect(toast.toasts[0].id).toBe(id);
    expect(toast.toasts[0].message).toBe("Test Info");
    expect(toast.toasts[0].type).toBe("info");
  });

  it("should support multiple toast types", () => {
    toast.success("Success");
    toast.error("Error");
    toast.warning("Warning");
    toast.info("Info");

    expect(toast.toasts.length).toBe(4);
    expect(toast.toasts.map((t) => t.type)).toEqual(["success", "error", "warning", "info"]);
  });

  it("should adhere to maximum toast limits by removing non-persistent first", () => {
    // Default max limit is 5
    for (let i = 0; i < 6; i++) {
      toast.info(`Message ${i}`);
    }
    expect(toast.toasts.length).toBe(5);
    // The oldest one (Message 0) should be gone
    expect(toast.toasts[0].message).toBe("Message 1");

    toast.clear();

    // FIXED: explicitly use core configuration method to pass properties safely
    toast.show({ type: "info", message: "Persistent", persistent: true });
    for (let i = 0; i < 5; i++) {
      toast.info(`Message ${i}`);
    }
    expect(toast.toasts.length).toBe(5);
    // The persistent toast should survive, and the oldest non-persistent should be gone
    expect(toast.toasts.find((t) => t.message === "Persistent")).toBeDefined();
  });

  it("should cleanly remove a toast manually", () => {
    const id = toast.success("To manually close");
    expect(toast.toasts.length).toBe(1);
    toast.close(id);
    expect(toast.toasts.length).toBe(0);
  });

  it("should handle pause and resume logic", () => {
    const id = toast.info("Pause Test", { duration: 5000 });
    expect(toast.isPaused(id)).toBe(false);

    toast.pause(id);
    expect(toast.isPaused(id)).toBe(true);

    toast.resume(id);
    expect(toast.isPaused(id)).toBe(false);
  });

  it("does not inherit paused state when the same message is reopened after a close", () => {
    const id = toast.info("Same message");
    toast.pause(id);
    expect(toast.isPaused(id)).toBe(true);

    toast.close(id);
    expect(toast.isPaused(id)).toBe(false);

    // Reopening the same message gets a fresh id; paused state is keyed by id
    // and close() already removed the old id from the paused set.
    const reopened = toast.info("Same message");
    expect(toast.isPaused(reopened)).toBe(false);
    expect(toast.pausedIds.size).toBe(0);
  });

  it("should store and read flash messages across sessions", () => {
    if (typeof window === "undefined") return;

    toast.flash({ type: "success", message: "Flash Success" });

    const stored = globalThis.sessionStorage.getItem("toast_flash");
    expect(stored).toBeTruthy();
    expect(JSON.parse(stored!)).toMatchObject({
      type: "success",
      message: "Flash Success",
    });

    toast.checkFlash();
    expect(toast.toasts.length).toBe(1);
    expect(toast.toasts[0].message).toBe("Flash Success");
    expect(globalThis.sessionStorage.getItem("toast_flash")).toBeNull();
  });

  it("should backward-compatibly support legacy API calls", () => {
    toast.success({ description: "Legacy API" });
    expect(toast.toasts.length).toBe(1);
    expect(toast.toasts[0].message).toBe("Legacy API");
  });

  it("should auto-remove toast after duration", async () => {
    if (process.env.TEST_MODE === "true") return;

    toast.show({ type: "success", message: "Auto remove", duration: 100 });
    expect(toast.toasts).toHaveLength(1);

    // FIXED: Use deterministic fake timers to fast forward execution safely
    vi.advanceTimersByTime(150);

    expect(toast.toasts).toHaveLength(0);
  });

  it("should not auto-remove if duration is Infinity", async () => {
    toast.show({ type: "info", message: "Persistent", duration: Infinity });
    expect(toast.toasts).toHaveLength(1);

    vi.advanceTimersByTime(200);

    expect(toast.toasts).toHaveLength(1);
  });

  it("serializes Infinity durations with a sentinel instead of null", async () => {
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.resetModules();
    const { toast: browserToast } = await import("@stores/toast.svelte");
    try {
      browserToast.clear();
      browserToast.show({ type: "info", message: "Sticky", duration: Infinity, persistent: true });
      browserToast.handleBeforeNavigate();
      const raw = sessionStorage.getItem("toast_queue_v2") ?? "";
      const stored = raw ? JSON.parse(raw) : [];
      expect(stored[0].duration).toBe("Infinity");
      expect(stored[0].remainingTime).toBe("Infinity");
    } finally {
      browserToast.clear();
      vi.unstubAllGlobals();
    }
  });

  it("never persists toasts that carry action callbacks", () => {
    toast.show({
      type: "warning",
      message: "With action",
      duration: Infinity,
      persistent: true,
      action: { label: "Go", onClick: () => {} },
      secondaryAction: { label: "Disable", onClick: () => {} },
    });
    toast.handleBeforeNavigate();
    const raw = sessionStorage.getItem("toast_queue_v2") ?? "[]";
    expect(JSON.parse(raw).some((t: { message: string }) => t.message === "With action")).toBe(
      false,
    );
  });
});
