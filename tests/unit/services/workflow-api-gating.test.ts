/**
 * @file tests/unit/services/workflow-api-gating.test.ts
 * @description A workflow definition created through `POST /api/workflows` must
 * gate publishing by default. Gating was opt-in: an API client that omitted
 * `gatePublication` created a pipeline that gated nothing.
 *
 * Collections without a workflow definition remain ungated by design.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleWorkflowRoutes } from "@src/routes/api/[...path]/handlers/system/system-workflows";
import type { LocalCMS } from "@src/services/sdk";
import { createMockRequestEvent } from "../utils/mock-event";

const { saveWorkflow } = vi.hoisted(() => ({
  saveWorkflow: vi.fn().mockResolvedValue({ _id: "wf1", collectionId: "posts" }),
}));

vi.mock("@src/services/background/workflow-service", () => ({
  workflowService: {
    saveWorkflow,
    deleteWorkflow: vi.fn(),
    getWorkflowForCollection: vi.fn().mockResolvedValue(null),
    getWorkflowInstance: vi.fn().mockResolvedValue(null),
    transition: vi.fn(),
    assign: vi.fn(),
    getPendingQueue: vi.fn().mockResolvedValue([]),
    resolveActorNames: vi.fn(),
    resolveEntryAuthorId: vi.fn(),
    getTransitionOptions: vi.fn().mockReturnValue([]),
  },
}));

const DEFINITION = {
  collectionId: "posts",
  name: "Editorial review",
  states: [
    { id: "draft", label: "Draft", isInitial: true },
    { id: "published", label: "Published", isFinal: true },
  ],
  transitions: [{ id: "t1", from: "draft", to: "published" }],
};

function eventFor(body: Record<string, unknown>) {
  return createMockRequestEvent({ method: "POST", path: "workflows", body });
}

describe("workflow API publication gate", () => {
  beforeEach(() => {
    saveWorkflow.mockClear();
  });

  it("arms gatePublication for a new definition that omits it", async () => {
    await handleWorkflowRoutes(eventFor(DEFINITION), {} as LocalCMS, "t1" as never, ["workflows"]);

    const saved = saveWorkflow.mock.calls[0][0] as Record<string, unknown>;
    expect(saved.gatePublication).toBe(true);
  });

  it("honours an explicit disarm on create", async () => {
    await handleWorkflowRoutes(
      eventFor({ ...DEFINITION, gatePublication: false }),
      {} as LocalCMS,
      "t1" as never,
      ["workflows"],
    );

    const saved = saveWorkflow.mock.calls[0][0] as Record<string, unknown>;
    expect(saved.gatePublication).toBe(false);
  });

  it("does not inject the default on an update (stored value is preserved)", async () => {
    await handleWorkflowRoutes(
      eventFor({ ...DEFINITION, _id: "wf1" }),
      {} as LocalCMS,
      "t1" as never,
      ["workflows"],
    );

    const saved = saveWorkflow.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).not.toHaveProperty("gatePublication");
  });
});
