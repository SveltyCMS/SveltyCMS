/**
 * @file src/routes/(app)/config/workflows/workflows-api.ts
 * @description Browser API client for workflow builder (Testing 2026 pattern).
 *
 * Thin fetchApi wrappers so the Svelte page never uses raw fetch or manual CSRF.
 *
 * ### Features:
 * - list collections / roles for builder chrome
 * - load workflow by collectionId
 * - save workflow definition (answers with the instance-migration counts)
 * - delete workflow definition (409 while entries are enrolled)
 */

import { fetchApi, unwrapList, type ApiResponse } from "@utils/http-client";
import type { WorkflowDefinition } from "@src/types/workflow-types";

export interface WorkflowCollectionOption {
  _id: string;
  name?: string;
}

export interface WorkflowRoleOption {
  _id?: string;
  id?: string;
  name?: string;
}

/** One entry a definition save moved or flagged (server `DefinitionMigrationReport`). */
export interface WorkflowMigrationReport {
  collectionId: string;
  scanned: number;
  unchanged: number;
  migrated: number;
  flagged: number;
  alreadyFlagged: number;
  conflicts: number;
  details: Array<{
    entryId: string;
    collectionId: string;
    fromState: string;
    toState: string;
    reason: string;
  }>;
}

/** A saved definition, plus what the save did to the entries it governs. */
export type SavedWorkflowDefinition = WorkflowDefinition & {
  migration?: WorkflowMigrationReport | null;
};

/** `details` the server publishes on `409 WORKFLOW_HAS_ENROLLED_INSTANCES`. */
export interface WorkflowDeleteConflict {
  workflowId: string;
  collectionId?: string;
  enrolled: number;
}

export async function listWorkflowCollections(): Promise<WorkflowCollectionOption[]> {
  const result = await fetchApi<WorkflowCollectionOption[]>("/api/collections");
  return unwrapList<WorkflowCollectionOption>(result);
}

export async function listWorkflowRoles(): Promise<WorkflowRoleOption[]> {
  const result = await fetchApi<WorkflowRoleOption[]>("/api/user/roles");
  return unwrapList<WorkflowRoleOption>(result);
}

export async function loadWorkflow(
  collectionId: string,
): Promise<ApiResponse<WorkflowDefinition | null>> {
  return fetchApi<WorkflowDefinition | null>(
    `/api/workflows?collectionId=${encodeURIComponent(collectionId)}`,
  );
}

export async function saveWorkflowDefinition(
  definition: WorkflowDefinition,
): Promise<ApiResponse<SavedWorkflowDefinition>> {
  return fetchApi<SavedWorkflowDefinition>("/api/workflows", {
    method: "POST",
    body: JSON.stringify(definition),
  });
}

/**
 * Deletes a definition. Without `force` the server refuses with
 * `409 WORKFLOW_HAS_ENROLLED_INSTANCES` while entries are enrolled; with
 * `force` it deletes and marks those entries for migration (trail kept).
 */
export async function deleteWorkflowDefinition(
  workflowId: string,
  force = false,
): Promise<ApiResponse<{ success: boolean; deleted: string; enrolled: number; flagged: number }>> {
  const query = force ? "?force=true" : "";
  return fetchApi(`/api/workflows/${encodeURIComponent(workflowId)}${query}`, {
    method: "DELETE",
  });
}
