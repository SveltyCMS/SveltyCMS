/**
 * @file tests/unit/components/dom/plugin-workspace-access.test.ts
 * @description DOM contract for the plugin workspace overlay's access states.
 *
 * Restricted slots (Smart Importer requires admin/developer) are filtered out by
 * the slot renderer. Before this guard an Editor opening
 * `/config?plugin=smart-importer` saw an empty dialog shell with no explanation.
 *
 * ### Features:
 * - Editor sees an Access denied panel naming the plugin and required roles
 * - Unknown `?plugin=` ids see Workspace unavailable instead of a blank shell
 * - Denied workspace never mounts the migration wizard
 */

import { afterEach, describe, expect, it } from "vitest";
import PluginWorkspaceOverlay from "@components/system/plugin-workspace-overlay.svelte";
import { pluginWorkspace } from "@stores/plugin-workspace.svelte";
import { page } from "../../mocks/$app/state";
import { renderComponent, settle } from "./render";

function setLocation(path: string) {
  window.history.replaceState(null, "", path);
  page.url = new URL(window.location.href);
}

function resetOverlay() {
  pluginWorkspace.activePluginId = null;
  page.data = {};
  page.url = new URL("http://localhost/config");
  window.history.replaceState(null, "", "/");
}

describe("plugin workspace overlay access states", () => {
  afterEach(() => resetOverlay());

  it("shows an access-denied message instead of a blank workspace for an Editor", async () => {
    setLocation("/config?plugin=smart-importer");
    page.data = {
      isAdmin: false,
      user: { role: "editor", roleIds: ["editor"] },
      layoutUser: { role: "editor", roleIds: ["editor"] },
    };

    const rendered = renderComponent(PluginWorkspaceOverlay);
    try {
      await settle();
      expect(rendered.target.querySelector("[data-testid='plugin-workspace']")).not.toBeNull();

      const denied = rendered.target.querySelector(
        "[data-testid='plugin-workspace-access-denied']",
      );
      if (!denied) throw new Error("access-denied panel not rendered");
      expect(denied.textContent).toContain("Access denied");
      expect(denied.textContent).toContain("Smart AI-Driven Migration Pro");
      expect(denied.textContent).toContain("Admin or Developer");
      expect(denied.textContent).toContain("Ask an administrator");
      expect(rendered.target.querySelector("#migration-file-input")).toBeNull();

      const back = denied.querySelector<HTMLAnchorElement>("a[href='/config']");
      expect(back?.textContent).toContain("Back to Configuration");
    } finally {
      rendered.cleanup();
    }
  });

  it("shows a workspace-unavailable message for an unknown plugin id", async () => {
    setLocation("/config?plugin=missing-plugin");
    page.data = { isAdmin: true, user: { role: "admin" }, layoutUser: { role: "admin" } };

    const rendered = renderComponent(PluginWorkspaceOverlay);
    try {
      await settle();
      const unavailable = rendered.target.querySelector(
        "[data-testid='plugin-workspace-unavailable']",
      );
      if (!unavailable) throw new Error("unavailable panel not rendered");
      expect(unavailable.textContent).toContain("Workspace unavailable");
      expect(unavailable.textContent).toContain("missing-plugin");
      expect(
        rendered.target.querySelector("[data-testid='plugin-workspace-access-denied']"),
      ).toBeNull();
    } finally {
      rendered.cleanup();
    }
  });
});
