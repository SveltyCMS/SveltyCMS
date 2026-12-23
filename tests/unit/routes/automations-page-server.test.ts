/**
 * @file tests/unit/routes/automations-page-server.test.ts
 * @description Admin gates + flow resolution for the automations list and editor pages.
 *
 * Features:
 * - Admin gates for the automations list and editor pages
 * - New/unknown flow resolution and tenant scoping
 * - Editor step-guard reasons (trigger, name, operations, review)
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
import {
  automationBlockReason,
  type AutomationGuardInput,
} from "../../../src/routes/(app)/config/automations/automation-step-guard";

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

function guard(overrides: Partial<AutomationGuardInput> = {}): AutomationGuardInput {
  return {
    step: 1,
    name: "Notify editors",
    triggerType: "event",
    events: ["entry:publish"],
    cron: "",
    operationCount: 0,
    ...overrides,
  };
}

describe("automation step guard", () => {
  it("requires a name on step 1", () => {
    expect(automationBlockReason(guard({ name: "" }))).toBe("name");
    expect(automationBlockReason(guard({ name: "   " }))).toBe("name");
  });

  it("requires at least one event for an event trigger", () => {
    expect(automationBlockReason(guard({ events: [] }))).toBe("events");
    expect(automationBlockReason(guard({ events: undefined }))).toBe("events");
    expect(automationBlockReason(guard({ events: ["entry:update"] }))).toBeNull();
  });

  it("requires a cron expression for a schedule trigger", () => {
    expect(automationBlockReason(guard({ triggerType: "schedule", cron: "" }))).toBe("cron");
    expect(automationBlockReason(guard({ triggerType: "schedule", cron: "  " }))).toBe("cron");
    expect(
      automationBlockReason(guard({ triggerType: "schedule", cron: "0 9 * * 1-5" })),
    ).toBeNull();
  });

  it("lets a manual trigger continue with only a name", () => {
    expect(automationBlockReason(guard({ triggerType: "manual", events: [] }))).toBeNull();
  });

  it("requires one operation on step 2", () => {
    expect(automationBlockReason(guard({ step: 2, operationCount: 0 }))).toBe("operations");
    expect(automationBlockReason(guard({ step: 2, operationCount: 1 }))).toBeNull();
  });

  it("never blocks the review step", () => {
    expect(automationBlockReason(guard({ step: 3, operationCount: 0, events: [] }))).toBeNull();
  });
});
