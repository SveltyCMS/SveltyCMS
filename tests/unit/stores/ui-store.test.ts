/**
 * @file tests/unit/stores/ui-store.test.ts
 * @description Unit tests for the UIStore singleton.
 *
 * Tests:
 * - UI element visibility toggling
 * - updateFromContext layout matrix (screen size × mode)
 * - Singleton identity
 */

import { describe, expect, it, beforeEach } from "vitest";
import { ScreenSize } from "@src/stores/screen-size-store.svelte";
import { ui } from "@src/stores/ui-store.svelte";

describe("UIStore", () => {
  beforeEach(() => {
    // Reset route context so the special-layout branches never leak into a case.
    ui.setRouteContext({
      isImageEditor: false,
      isCollectionBuilder: false,
      isSystemSettings: false,
    });
    ui.leftSidebarTouched = false;
    ui.rightSidebarTouched = false;
  });

  it("should have initial left sidebar state", () => {
    expect(ui.state.leftSidebar).toBe("full");
  });

  it("should toggle UI element visibility", () => {
    ui.toggle("leftSidebar", "hidden");
    expect(ui.state.leftSidebar).toBe("hidden");
    ui.toggle("leftSidebar", "full");
    expect(ui.state.leftSidebar).toBe("full");
  });

  it("opens the right sidebar and metadata footer for desktop edit mode", () => {
    ui.rightSidebarTouched = false;
    ui.updateFromContext(ScreenSize.LG, "edit");

    expect(ui.state.rightSidebar).toBe("full");
    expect(ui.state.pagefooter).toBe("full");
  });

  it("keeps the footer hidden in desktop view mode", () => {
    ui.updateFromContext(ScreenSize.LG, "view");

    expect(ui.state.rightSidebar).toBe("hidden");
    expect(ui.state.pagefooter).toBe("hidden");
  });

  describe("updateFromContext matrix (size × mode)", () => {
    // [size, mode, expectedRightSidebar, expectedPageHeader, expectedPageFooter]
    it.each<[ScreenSize, string, "hidden" | "full", "hidden" | "full", "hidden" | "full"]>([
      [ScreenSize.XS, "view", "hidden", "hidden", "hidden"],
      [ScreenSize.XS, "edit", "hidden", "full", "hidden"],
      [ScreenSize.SM, "view", "hidden", "hidden", "hidden"],
      [ScreenSize.MD, "view", "hidden", "hidden", "hidden"],
      [ScreenSize.MD, "edit", "hidden", "full", "hidden"],
      [ScreenSize.MD, "media", "hidden", "hidden", "hidden"],
      [ScreenSize.LG, "view", "hidden", "hidden", "hidden"],
      [ScreenSize.LG, "edit", "full", "full", "full"],
      [ScreenSize.LG, "create", "full", "full", "full"],
      [ScreenSize.LG, "modify", "full", "full", "full"],
      [ScreenSize.LG, "media", "hidden", "hidden", "hidden"],
      [ScreenSize.XL, "edit", "full", "full", "full"],
      [ScreenSize.XXL, "edit", "full", "full", "full"],
    ])("updateFromContext(%s, %s)", (size, mode, rightSidebar, pageHeader, pageFooter) => {
      ui.updateFromContext(size, mode);

      expect(ui.state.rightSidebar).toBe(rightSidebar);
      expect(ui.state.pageheader).toBe(pageHeader);
      expect(ui.state.pagefooter).toBe(pageFooter);
    });
  });

  it("marks rightSidebarTouched on a manual desktop toggle", () => {
    ui.rightSidebarTouched = false;
    ui.toggle("rightSidebar", "full");
    expect(ui.rightSidebarTouched).toBe(true);
  });

  it("updateFromContext recomputes rightSidebar from mode (the shell layout owns rightSidebarTouched)", () => {
    // Documented contract: the store method always derives the right sidebar from
    // the mode; `rightSidebarTouched` is consumed by the shell (+layout.svelte
    // rightSidebarState), not by updateFromContext.
    ui.rightSidebarTouched = true;

    ui.updateFromContext(ScreenSize.LG, "edit");
    expect(ui.state.rightSidebar).toBe("full");

    ui.updateFromContext(ScreenSize.LG, "view");
    expect(ui.state.rightSidebar).toBe("hidden");
  });

  it("should be a singleton across repeated imports", async () => {
    const first = await import("@src/stores/ui-store.svelte");
    const second = await import("@src/stores/ui-store.svelte");

    expect(first.ui).toBe(second.ui);
    expect(first.ui).toBe(ui);
  });
});
