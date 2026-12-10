/**
 * @file src/types/workflow-types.ts
 * @description Types for the Review Stage Finite State Machine (FSM)
 */

export interface WorkflowState {
  id: string;
  label: string;
  color: string;
  isInitial?: boolean;
  isFinal?: boolean;
  /** When true, entries in this state must be assigned to a reviewer before they can leave it. */
  requiresAssignee?: boolean;
  /** Canvas position (px) in the visual builder — persisted so layouts survive reloads. */
  x?: number;
  y?: number;
}

export interface WorkflowTransition {
  id: string;
  from: string;
  to: string;
  label: string;
  /**
   * RBAC enforcement: role(s) allowed to trigger this transition.
   * A single id/name or a list with OR semantics — `"editor"` or
   * `["editor", "reviewer"]` both accept either role. Any actor still needs the
   * base `workflow:transition` permission; admins keep their override.
   */
  requiredRole?: string | string[];
  /** When true, the transition only runs with a non-empty comment (e.g. rejections). */
  requireComment?: boolean;
  /**
   * Minimum number of distinct non-self approvers required to complete this
   * transition in the current review round. Defaults to `1`.
   */
  requiredApprovals?: number;
}

export interface WorkflowDefinition {
  _id?: string;
  tenantId?: string; // Multi-tenant isolation
  collectionId: string; // The collection this workflow applies to
  name: string;
  description?: string;
  /** When true, entries may only be published (status "publish") while their
   * workflow instance sits in a final state. Admins keep an explicit override. */
  gatePublication?: boolean;
  states: WorkflowState[];
  transitions: WorkflowTransition[];
  createdAt?: number;
  updatedAt?: number;
}

export interface WorkflowHistoryEntry {
  fromState: string;
  toState: string;
  userId: string;
  timestamp: number;
  comment?: string;
  /** Transition ID for tracking partial/quorum approvals within a round. */
  transitionId?: string;
  /** True when this entry records a partial approval toward a multi-approver quorum. */
  partialApproval?: boolean;
}

export interface WorkflowInstance {
  _id?: string; // Assigned by DB adapter
  tenantId?: string; // Multi-tenant isolation
  entryId: string; // The ID of the entry in the collection
  collectionId: string;
  currentState: string; // The ID of the current WorkflowState
  /** Reviewer assigned while the entry is in a `requiresAssignee` state. */
  assigneeId?: string;
  history: WorkflowHistoryEntry[];
  /** Per-actor options for the current state (attached by the REST handler). */
  allowedTransitions?: WorkflowTransitionOption[];
  /** Display names (`username || email || id`) for user IDs in `history` and `assigneeId`. */
  actorNames?: Record<string, string>;
}

/** One actionable review item returned by `GET /api/workflows?queue=mine`. */
export interface WorkflowQueueItem {
  entryId: string;
  collectionId: string;
  entryTitle: string;
  currentState: string;
  stateLabel: string;
  assigneeId?: string;
  updatedAt: number;
  editUrl: string;
}

/** One outbound step of the current state, with the actor's verdict. */
export interface WorkflowTransitionOption {
  id: string;
  from: string;
  to: string;
  label: string;
  requiredRole?: string | string[];
  requiresComment?: boolean;
  allowed: boolean;
  /** Why the option is blocked — shown as a tooltip instead of a failing click. */
  reason?: string;
}
