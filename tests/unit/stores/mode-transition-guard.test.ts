/**
 * @file tests/unit/stores/mode-transition-guard.test.ts
 * @description Tests for the mode transition guard state machine.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Mode union is not exported from the module; mirror it for the table below.
type TestMode = "view" | "edit" | "create" | "modify" | "media";

// Mock the underlying collection-store mode
const mockMode = { value: "view" as string };
const mockSetMode = vi.fn();
const mockDataChangeStore = { hasChanges: false };

vi.mock("@src/stores/collection-store.svelte", () => ({
  setMode: mockSetMode,
  collections: {
    get mode() {
      return mockMode.value;
    },
    set mode(v: string) {
      mockMode.value = v;
    },
    get hasChanges() {
      return mockDataChangeStore.hasChanges;
    },
  },
}));

describe("ModeTransitionGuard", () => {
  let modeTransitionGuard: typeof import("@src/stores/mode-transition-guard.svelte").modeTransitionGuard;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockMode.value = "view";
    mockDataChangeStore.hasChanges = false;
    const mod = await import("@src/stores/mode-transition-guard.svelte");
    modeTransitionGuard = mod.modeTransitionGuard;
  });

  describe("setMode (instant, no validation)", () => {
    it("should set mode via setMode directly", () => {
      modeTransitionGuard.setMode("edit");
      expect(mockSetMode).toHaveBeenCalledWith("edit");
    });

    it("should allow any mode change without validation", () => {
      mockMode.value = "edit";
      mockDataChangeStore.hasChanges = true;
      modeTransitionGuard.setMode("view");
      expect(mockSetMode).toHaveBeenCalledWith("view");
    });
  });

  describe("transitionTo (validated)", () => {
    // [from, to, hasChanges, expectedOk, expectSetModeTo]
    // `setMode` is only expected when a real (non-no-op) transition is applied.
    it.each<[TestMode, TestMode, boolean, boolean, boolean]>([
      ["view", "edit", false, true, true],
      ["view", "create", false, true, true],
      ["view", "media", false, true, true],
      ["media", "view", false, true, true],
      ["edit", "view", false, true, true],
      ["create", "view", false, true, true],
      ["create", "edit", false, true, true],
      ["edit", "create", false, true, true],
      // Idempotent: same state short-circuits before writing the mode.
      ["view", "view", false, true, false],
      // Unsaved changes block the edit/create → view leave transition.
      ["edit", "view", true, false, false],
      ["create", "view", true, false, false],
      // Invalid (not in the allowlist) transition is rejected.
      ["view", "modify", false, false, false],
      // Forced reset from an unexpected state to 'view' is still allowed.
      ["modify", "view", false, true, true],
    ])(
      "transition %s → %s (hasChanges=%s)",
      async (from, to, hasChanges, expectedOk, expectSetModeTo) => {
        mockMode.value = from;
        mockDataChangeStore.hasChanges = hasChanges;

        const ok = await modeTransitionGuard.transitionTo(to);

        expect(ok).toBe(expectedOk);
        if (expectSetModeTo) {
          expect(mockSetMode).toHaveBeenCalledWith(to);
        } else {
          expect(mockSetMode).not.toHaveBeenCalled();
        }
      },
    );
  });

  /**
   * Leave-guard contract: `transitionTo` VALIDATES the edit/create → view leave
   * (it returns false and does NOT write the mode when there are unsaved
   * changes). `resetForNavigation` is the ONLY path that preserves a dirty mode:
   * sidebar/tree/floating-nav click handlers run before SvelteKit's
   * `beforeNavigate`, so pre-setting `view` on a dirty form made the editor's
   * leave guard early-return and drop edits without a draft or a prompt. It must
   * keep the dirty mode so the editor's own leave guard still fires.
   */
  describe("resetForNavigation (leave guard hand-off)", () => {
    it("resets to view when the form is clean", () => {
      mockMode.value = "edit";
      mockDataChangeStore.hasChanges = false;

      modeTransitionGuard.resetForNavigation();

      expect(mockSetMode).toHaveBeenCalledWith("view");
    });

    it("keeps the dirty mode so the editor's leave guard still fires", () => {
      mockMode.value = "edit";
      mockDataChangeStore.hasChanges = true;

      modeTransitionGuard.resetForNavigation();

      expect(mockSetMode).not.toHaveBeenCalled();
      expect(mockMode.value).toBe("edit");
    });
  });
});
