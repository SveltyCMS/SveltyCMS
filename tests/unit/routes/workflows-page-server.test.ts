/**
 * @file tests/unit/routes/workflows-page-server.test.ts
 * @description Admin gate, soft-failing builder chrome, and starter template
 * contract for the `/config/workflows` route.
 *
 * Features:
 * - Admin gate with no shadowed `page.data.user`
 * - Resilient builder chrome when collections/roles lookups fail
 * - Default workflow template gates "Approve & Publish" on the Reviewer role
 * - Fresh starter graph per call (safe to assign to `$state`)
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectAdminGate, makePageLocals } from "../utils/page-server-gate";

const mocks = vi.hoisted(() => ({
  getCollections: vi.fn(() => [] as Array<{ _id?: string; name?: string }>),
  getAllRoles: vi.fn(
    async () =>
      ({ success: true, data: [] }) as {
        success: boolean;
        data?: Array<{ _id?: string; name?: string }>;
      },
  ),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    getCollections: mocks.getCollections,
  },
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    auth: {
      getAllRoles: mocks.getAllRoles,
    },
  },
}));

import { load } from "../../../src/routes/(app)/config/workflows/+page.server";
import { createStarterWorkflow } from "../../../src/routes/(app)/config/workflows/workflow-starter";

describe("workflows +page.server admin gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCollections.mockReturnValue([]);
    mocks.getAllRoles.mockResolvedValue({ success: true, data: [] });
  });

  it("allows admin and rejects non-admin", async () => {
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
    mocks.getCollections.mockImplementationOnce(() => {
      throw new Error("collections unavailable");
    });
    mocks.getAllRoles.mockRejectedValueOnce(new Error("roles unavailable"));

    const result = await load({
      locals: makePageLocals({ user: { _id: "a1", role: "admin" } }),
    } as unknown as Parameters<typeof load>[0]);

    expect(result).toMatchObject({ isAdmin: true, collections: [], roles: [] });
  });
});

describe("createStarterWorkflow (F-013)", () => {
  it("requires the reviewer role to approve and publish", () => {
    const { transitions } = createStarterWorkflow();
    const approve = transitions.find((transition) => transition.label === "Approve & Publish");

    expect(approve).toBeDefined();
    expect(approve?.from).toBe("review");
    expect(approve?.to).toBe("published");
    expect(approve?.requiredRole).toEqual(["reviewer"]);
  });

  it("does not leave the publish step open to every workflow:transition holder", () => {
    const { states, transitions } = createStarterWorkflow();
    const finalStateIds = new Set(states.filter((state) => state.isFinal).map((state) => state.id));
    const publishing = transitions.filter((transition) => finalStateIds.has(transition.to));

    expect(publishing.length).toBeGreaterThan(0);
    for (const transition of publishing) {
      expect(transition.requiredRole, `${transition.label} must require a role`).toBeTruthy();
    }
  });

  it("returns a fresh graph per call (safe to assign to $state)", () => {
    const first = createStarterWorkflow();
    const second = createStarterWorkflow();

    expect(first).not.toBe(second);
    expect(first.states[0]).not.toBe(second.states[0]);
    expect(first.transitions[0]).not.toBe(second.transitions[0]);
  });
});
