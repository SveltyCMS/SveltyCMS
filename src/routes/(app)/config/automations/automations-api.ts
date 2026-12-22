/**
 * @file src/routes/(app)/config/automations/automations-api.ts
 * @description Browser API client for workflow automations (Testing 2026 pattern).
 *
 * Mutations go through fetchApi — CSRF is automatic. No raw fetch in Svelte pages.
 */

import { fetchApi, type ApiResponse } from "@utils/http-client";
import type { AutomationFlow } from "@src/services/background/automation/types";

export async function listAutomations(): Promise<ApiResponse<AutomationFlow[]>> {
  return fetchApi<AutomationFlow[]>("/api/automations");
}

export async function createAutomation(
  flow: Partial<AutomationFlow>,
): Promise<ApiResponse<AutomationFlow>> {
  return fetchApi<AutomationFlow>("/api/automations", {
    method: "POST",
    body: JSON.stringify(flow),
  });
}

export async function updateAutomation(
  id: string,
  patch: Partial<AutomationFlow>,
): Promise<ApiResponse<AutomationFlow>> {
  return fetchApi<AutomationFlow>(`/api/automations/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function deleteAutomation(id: string): Promise<ApiResponse<{ success?: boolean }>> {
  return fetchApi(`/api/automations/${id}`, { method: "DELETE" });
}

export async function testAutomation(
  id: string,
  payload: Record<string, unknown> = {},
): Promise<ApiResponse<unknown>> {
  return fetchApi(`/api/automations/${id}/test`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function testUnsavedAutomation(
  flow: Partial<AutomationFlow>,
  payload: Record<string, unknown> = {},
): Promise<ApiResponse<unknown>> {
  return fetchApi("/api/automations/test", {
    method: "POST",
    body: JSON.stringify({ flow, payload }),
  });
}

export async function saveAutomation(
  flow: Partial<AutomationFlow>,
  isNew: boolean,
): Promise<ApiResponse<AutomationFlow>> {
  if (isNew || !flow.id) {
    return createAutomation(flow);
  }
  return updateAutomation(flow.id, flow);
}
