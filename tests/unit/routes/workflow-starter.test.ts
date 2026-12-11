/**
 * @file tests/unit/routes/workflow-starter.test.ts
 * @description Pins the default workflow template (F-013): a fresh starter must
 * gate "Approve & Publish" on the Reviewer role so two Editors cannot sign off
 * each other's content through the template.
 */

import { describe, expect, it } from "vitest";
import { createStarterWorkflow } from "../../../src/routes/(app)/config/workflows/workflow-starter";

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
