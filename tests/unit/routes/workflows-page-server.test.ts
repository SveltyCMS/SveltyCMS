/**
 * @file tests/unit/routes/workflows-page-server.test.ts
 * @description Admin gate for /config/workflows page.server.
 */

import { describe, it, expect, vi } from "vitest";
import { expectAdminGate, makePageLocals } from "../utils/page-server-gate";

describe("workflows +page.server admin gate", () => {
  it("allows admin and rejects non-admin", async () => {
    const { load } = await import("../../../src/routes/(app)/config/workflows/+page.server");
    const result = await expectAdminGate(load, {
      adminLocals: { user: { _id: "a1", role: "admin" } },
      nonAdminLocals: { user: { _id: "e1", role: "editor" } },
    });
    // Contract: the page no longer shadows page.data.user (partial shapes broke
    // floatingNavStore.bindUser) — it only adds builder chrome for the workflow form.
    expect(result).toMatchObject({ isAdmin: true });
    expect(result).not.toHaveProperty("user");
    expect(Array.isArray((result as { collections: unknown[] }).collections)).toBe(true);
    expect(Array.isArray((result as { roles: unknown[] }).roles)).toBe(true);
  });

  it("still renders the builder when collections/roles lookups fail", async () => {
    // Regression: the chrome queries used to be awaited together, so a single
    // failure (demo/large/legacy install) turned the whole editor into a 500.
    vi.resetModules();
    vi.doMock("@src/content/index.server", () => ({
      contentSystem: {
        getCollections: () => {
          throw new Error("collections unavailable");
        },
      },
    }));
    vi.doMock("@src/databases/db", () => ({
      dbAdapter: {
        auth: {
          getAllRoles: async () => {
            throw new Error("roles unavailable");
          },
        },
      },
    }));

    try {
      const { load } = await import("../../../src/routes/(app)/config/workflows/+page.server");
      const result = await load({
        locals: makePageLocals({ user: { _id: "a1", role: "admin" } }),
      } as unknown as Parameters<typeof load>[0]);

      expect(result).toMatchObject({ isAdmin: true, collections: [], roles: [] });
    } finally {
      vi.doUnmock("@src/content/index.server");
      vi.doUnmock("@src/databases/db");
      vi.resetModules();
    }
  });
});
