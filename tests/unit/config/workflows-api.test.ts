/**
 * @file tests/unit/config/workflows-api.test.ts
 * @description Unit tests for workflow builder browser API client.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  listWorkflowCollections,
  loadWorkflow,
  saveWorkflowDefinition,
  deleteWorkflowDefinition,
} from "../../../src/routes/(app)/config/workflows/workflows-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  expectGetWithoutCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

describe("workflows-api mutations attach CSRF", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=wf-csrf" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("listWorkflowCollections is GET without CSRF", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, data: [{ _id: "c1", name: "Posts" }] }),
    );
    const cols = await listWorkflowCollections();
    expect(cols).toHaveLength(1);
    expectGetWithoutCsrf(fetchMock, "/api/collections");
  });

  it("loadWorkflow is GET with the collection query", async () => {
    await loadWorkflow("posts");
    expectGetWithoutCsrf(fetchMock, "/api/workflows?collectionId=posts");
  });

  it("saveWorkflowDefinition posts with CSRF", async () => {
    await saveWorkflowDefinition({
      collectionId: "posts",
      name: "Test Workflow",
      states: [],
      transitions: [],
    });
    expectMutationWithCsrf(fetchMock, "/api/workflows", "POST", "wf-csrf");
  });

  it("deleteWorkflowDefinition is DELETE with CSRF", async () => {
    await deleteWorkflowDefinition("wf1");
    expectMutationWithCsrf(fetchMock, "/api/workflows/wf1", "DELETE", "wf-csrf");
  });

  it("deleteWorkflowDefinition appends force=true when forced", async () => {
    await deleteWorkflowDefinition("wf1", true);
    expectMutationWithCsrf(fetchMock, "/api/workflows/wf1?force=true", "DELETE", "wf-csrf");
  });

  it("saveWorkflowDefinition surfaces a non-OK response as failure", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: false, message: "conflict" }, { ok: false, status: 409 }),
    );
    const result = await saveWorkflowDefinition({
      collectionId: "posts",
      name: "Test Workflow",
      states: [],
      transitions: [],
    });
    expect(result.success).toBe(false);
  });
});
