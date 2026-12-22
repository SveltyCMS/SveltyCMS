/**
 * @file tests/unit/services/automation-route-validation.test.ts
 * @description Automation writes must be validated and URL-addressed.
 *
 * Regression: POST/PATCH forwarded the raw body to `saveFlow`, so an object
 * `operations` was persisted (crashing the list page) and a body `id` could
 * redirect a PATCH at another flow.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleAutomationRoutes } from "@src/routes/api/[...path]/handlers/system/system-workflows";
import type { LocalCMS } from "@src/services/sdk";
import { createMockRequestEvent } from "../utils/mock-event";

const FLOW_A = {
  id: "flow-a",
  name: "Flow A",
  active: true,
  trigger: { type: "event", events: ["entry:create"] },
  operations: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  tenantId: "t1",
};

const FLOW_B = { ...FLOW_A, id: "flow-b", name: "Flow B" };

const { saveFlow, getFlow, executeFlow } = vi.hoisted(() => ({
  saveFlow: vi.fn().mockImplementation((flow: Record<string, unknown>) => ({
    ...flow,
    id: flow.id ?? "generated-id",
  })),
  getFlow: vi.fn(),
  executeFlow: vi.fn().mockResolvedValue({ status: "success" }),
}));

vi.mock("@src/services/background/automation/automation-service", () => ({
  automationService: {
    getFlow,
    getLogs: vi.fn().mockResolvedValue([]),
    saveFlow,
    deleteFlow: vi.fn().mockResolvedValue(undefined),
    executeFlow,
  },
}));

function segments(id?: string): string[] {
  return id ? ["automations", id] : ["automations"];
}

describe("automation write validation", () => {
  beforeEach(() => {
    saveFlow.mockClear();
    executeFlow.mockClear();
    getFlow.mockReset();
    getFlow.mockImplementation(async (id: string) => {
      if (id === "flow-a") return FLOW_A;
      if (id === "flow-b") return FLOW_B;
      return null;
    });
  });

  it("rejects a malformed operations payload on POST", async () => {
    const event = createMockRequestEvent({
      method: "POST",
      path: "automations",
      body: { name: "Broken", operations: { not: "an array" } },
    });

    await expect(
      handleAutomationRoutes(event, {} as LocalCMS, "t1" as never, segments()),
    ).rejects.toMatchObject({ status: 400 });
    expect(saveFlow).not.toHaveBeenCalled();
  });

  it("ignores a client-supplied id on POST and lets the service generate one", async () => {
    const event = createMockRequestEvent({
      method: "POST",
      path: "automations",
      body: { id: "client-chosen", name: "New flow", operations: [] },
    });

    await handleAutomationRoutes(event, {} as LocalCMS, "t1" as never, segments());

    expect(saveFlow).toHaveBeenCalledTimes(1);
    const saved = saveFlow.mock.calls[0][0] as Record<string, unknown>;
    expect(saved.id).toBeUndefined();
  });

  it("takes the id from the URL on PATCH, never from the body", async () => {
    const event = createMockRequestEvent({
      method: "PATCH",
      path: "automations/flow-a",
      body: { id: "flow-b", active: false },
    });

    await handleAutomationRoutes(event, {} as LocalCMS, "t1" as never, segments("flow-a"));

    const saved = saveFlow.mock.calls[0][0] as Record<string, unknown>;
    expect(saved.id).toBe("flow-a");
    // The other flow's fields must not leak into this update.
    expect(saved.name).toBe("Flow A");
    expect(saved.active).toBe(false);
  });

  it("rejects a malformed operations payload on PATCH", async () => {
    const event = createMockRequestEvent({
      method: "PATCH",
      path: "automations/flow-a",
      body: { operations: { bad: true } },
    });

    await expect(
      handleAutomationRoutes(event, {} as LocalCMS, "t1" as never, segments("flow-a")),
    ).rejects.toMatchObject({ status: 400 });
    expect(saveFlow).not.toHaveBeenCalled();
  });
});

describe("unsaved automation test", () => {
  beforeEach(() => {
    saveFlow.mockClear();
    executeFlow.mockClear();
  });

  it("runs a draft flow without persisting it", async () => {
    const event = createMockRequestEvent({
      method: "POST",
      path: "automations/test",
      body: {
        flow: {
          name: "Draft flow",
          trigger: { type: "manual" },
          operations: [{ id: "op-1", type: "log", config: { message: "Hello", level: "info" } }],
        },
        payload: { title: "Sample" },
      },
    });

    const response = await handleAutomationRoutes(
      event,
      {} as LocalCMS,
      "t1" as never,
      segments("test"),
    );

    expect(response).toBeInstanceOf(Response);
    expect(executeFlow).toHaveBeenCalledTimes(1);
    expect(saveFlow).not.toHaveBeenCalled();

    const [executedFlow] = executeFlow.mock.calls[0] as [Record<string, unknown>];
    expect(executedFlow.name).toBe("Draft flow");
    expect(Array.isArray(executedFlow.operations)).toBe(true);
  });

  it("rejects a draft flow with no operations", async () => {
    const event = createMockRequestEvent({
      method: "POST",
      path: "automations/test",
      body: { flow: { name: "Draft", trigger: { type: "manual" }, operations: [] } },
    });

    await expect(
      handleAutomationRoutes(event, {} as LocalCMS, "t1" as never, segments("test")),
    ).rejects.toMatchObject({ status: 400 });
    expect(executeFlow).not.toHaveBeenCalled();
  });
});
