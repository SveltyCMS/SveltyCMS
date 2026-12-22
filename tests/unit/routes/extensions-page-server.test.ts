/**
 * @file tests/unit/routes/extensions-page-server.test.ts
 * @description Admin gate for extensions load.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { expectAdminGate } from "../utils/page-server-gate";

vi.mock("@src/plugins", () => ({
  pluginRegistry: {
    getAll: vi.fn(() => [
      {
        metadata: {
          id: "demo-plugin",
          name: "Demo",
          version: "1.0.0",
          description: "d",
          author: "a",
          icon: "mdi:puzzle",
          enabled: true,
        },
      },
    ]),
    getPluginState: vi.fn(async () => ({ enabled: true })),
  },
}));

vi.mock("@utils/server/layout-caches.server", () => ({
  getLayoutPluginStates: vi.fn(async () => ({ "demo-plugin": true })),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn(() => null),
}));

import { load } from "../../../src/routes/(app)/config/extensions/+page.server";

describe("extensions +page.server load", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns plugins for admin and throws 403 for non-admin even if role string is admin-like", async () => {
    await expectAdminGate(load, {
      adminLocals: { user: { _id: "u1", role: "admin" } },
      nonAdminLocals: { user: { _id: "u2", role: "editor" } },
      checkAdmin: (result) => {
        const data = result as { isAdmin: boolean; plugins: Array<{ name: string }> };
        expect(data.isAdmin).toBe(true);
        expect(data.plugins).toHaveLength(1);
        expect(data.plugins[0].name).toBe("demo-plugin");
      },
    });
  });
});
