/**
 * @file src/routes/(app)/config/workflows/workflow-starter.ts
 * @description Starter state machine shown by the Workflows editor before a
 * collection has a stored workflow.
 *
 * Features:
 * - Draft → In Review → Published with a Reject path
 * - "Approve & Publish" requires the Reviewer role (F-013): an Editor must not
 *   be able to sign off another Editor's content through the default template
 * - Built per call so the editor can assign it to `$state` without sharing nodes
 */

import type { WorkflowState, WorkflowTransition } from "@src/types/workflow-types";

export interface StarterWorkflow {
  states: WorkflowState[];
  transitions: WorkflowTransition[];
}

/** Fresh starter definition; call once per editor load. */
export function createStarterWorkflow(): StarterWorkflow {
  return {
    states: [
      { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
      { id: "review", label: "In Review", color: "#fbbf24" },
      { id: "published", label: "Published", color: "#22c55e", isFinal: true },
    ],
    transitions: [
      { id: "t1", from: "draft", to: "review", label: "Submit for Review" },
      {
        id: "t2",
        from: "review",
        to: "published",
        label: "Approve & Publish",
        requiredRole: ["reviewer"],
      },
      { id: "t3", from: "review", to: "draft", label: "Reject" },
    ],
  };
}
