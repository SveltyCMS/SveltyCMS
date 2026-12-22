/**
 * @file tests/unit/routes/automations-page-server.test.ts
 * @description Admin gates + flow resolution for the automations list and editor pages.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { expectAdminGate, makePageLocals } from "../utils/page-server-gate";

const getFlow = vi.fn<(id?: string, tenantId?: string) => Promise<unknown>>();
const getLogs = vi.fn<(id?: string, tenantId?: string) => Promise<unknown[]>>(() =>
  Promise.resolve([]),
);

vi.mock("@src/services/background/automation/automation-service", () => ({
  automationService: {
    getFlows: vi.fn(() => Promise.resolve([])),
    getFlow: (...args: [string?, string?]) => getFlow(...args),
    getLogs: (...args: [string?, string?]) => getLogs(...args),
  },
}));

import { load } from "../../../src/routes/(app)/config/automations/+page.server";
import { load as loadEditor } from "../../../src/routes/(app)/config/automations/[id]/+page.server";

describe("automations +page.server load", () => {
  beforeEach(() => vi.clearAllMocks());

  it("allows admin and throws 403 for non-admin", async () => {
    await expectAdminGate(load, { expectAdmin: { isAdmin: true } });
  });
});

describe("automations/[id] +page.server load", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders a blank editor for the `new` param without reading the DB", async () => {
    const data = await loadEditor({
      locals: makePageLocals({ user: { _id: "u1" } }),
      params: { id: "new" },
    } as unknown as Parameters<typeof loadEditor>[0]);

    expect(data).toEqual({ isNew: true, flow: null, executionLogs: [] });
    expect(getFlow).not.toHaveBeenCalled();
  });

  it("loads a tenant-scoped flow", async () => {
    const flow = { _id: "f1", name: "Nightly sync" };
    getFlow.mockResolvedValueOnce(flow);
    getLogs.mockResolvedValueOnce([{ id: "r1", automationId: "f1" }]);

    const data = await loadEditor({
      locals: makePageLocals({ user: { _id: "u1" }, tenantId: "t1" }),
      params: { id: "f1" },
    } as unknown as Parameters<typeof loadEditor>[0]);

    expect(getFlow).toHaveBeenCalledWith("f1", "t1");
    expect(getLogs).toHaveBeenCalledWith("f1", "t1");
    expect(data).toEqual({
      isNew: false,
      flow,
      executionLogs: [{ id: "r1", automationId: "f1" }],
    });
  });

  it("404s for an unknown flow", async () => {
    getFlow.mockResolvedValueOnce(null);

    await expect(
      loadEditor({
        locals: makePageLocals({ user: { _id: "u1" } }),
        params: { id: "missing" },
      } as unknown as Parameters<typeof loadEditor>[0]),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("throws 403 for non-admin", async () => {
    await expect(
      loadEditor({
        locals: makePageLocals({ admin: false, user: { _id: "u2" } }),
        params: { id: "f1" },
      } as unknown as Parameters<typeof loadEditor>[0]),
    ).rejects.toMatchObject({ status: 403 });
  });
});
