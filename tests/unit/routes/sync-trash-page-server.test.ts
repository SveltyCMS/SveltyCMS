/**
 * @file tests/unit/routes/sync-trash-page-server.test.ts
 * @description Admin gates for config sync + global trash.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { expectAdminGate } from "../utils/page-server-gate";

import { load as loadSync } from "../../../src/routes/(app)/config/sync/+page.server";
import { load as loadTrash } from "../../../src/routes/(app)/config/trash/+page.server";

describe("sync +page.server", () => {
  beforeEach(() => vi.clearAllMocks());

  it("allows admin and throws 403 for non-admin", async () => {
    const data = (await expectAdminGate(loadSync, {
      adminLocals: { user: { _id: "u1", email: "a@b.co" } },
      nonAdminLocals: { user: { _id: "u2", email: "e@b.co" } },
    })) as Record<string, unknown>;
    // Contract: the page no longer shadows page.data.user (partial shapes broke
    // floatingNavStore.bindUser) — admin access resolves with only the drift status.
    expect(data).not.toHaveProperty("user");
    expect(data).toHaveProperty("status");
  });
});

describe("trash +page.server", () => {
  it("allows admin / rejects non-admin", async () => {
    const data = await expectAdminGate(loadTrash, {
      adminLocals: { user: { _id: "u1" } },
      nonAdminLocals: { user: { _id: "u2" } },
    });
    expect(data).toMatchObject({ isAdmin: true });
  });
});
